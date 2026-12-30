import { Router, type Response } from 'express';
import { db, writeAuditLog } from '../db.js';
import { requireAuth, requireRoles, type AuthPayload } from '../auth.js';
import { validateExternalLlmBaseUrl } from '../aiAssistant.js';
import { notifyOvertimePendingReview, notifyOvertimeReviewed } from '../wecom.js';
import {
  nextCode,
  countWeekdaysBetween,
  normalizeIsoDate,
  normalizeWeekCode,
  isValidIsoDate,
  isValidWeekCode,
  dateToWeekCode,
  weekCodeToDateRange,
  getEngineerWeeklyQuotaSummary,
  getLevelBenchmark,
  syncEngineerWeekOverDispatchStatus,
  ensureWeeklyQuotaRow,
  escapeCsvCell,
  extractDispatchMonths,
  getLockedMonthForEngineerMonths,
  runInTx,
} from '../helpers.js';
import {
  buildDefaultStageAllocations,
  calcStandardRate,
  DEFAULT_LEVEL_CONFIG,
  EXP_LEVEL_ORDER,
  FUTURE_SUPPLY_CHANGE_TYPES,
  getDefaultStandardRate,
  getRoleSeries,
  isDefaultKeyRole,
  JOB_ROLES,
  MEMBER_ROLES,
  PROJECT_CYCLE_TAGS,
  PROJECT_IMPORTANCE_TAGS,
  STAGE_CHAINS,
  STAGE_DISTRIBUTION_CURVES,
  TEMPLATE_SUMMARY,
  getCurrentMonthCode,
  getCurrentWeekCode,
  getIsoWeekDays,
  getLocalDateStr,
  getLocalDateTimeStr,
  normalizeExpLevel,
  type ExpLevel,
  type ProjectCategory,
  type TemplateCategory,
} from '../../src/shared/domain.js';
import { buildMasterResourcePlan, buildAnnualDemandActualTrend } from '../masterPlan.js';
import {
  buildDemandSupplyPlan,
  resolveProjectStageWindows,
  safeParseOverrides,
  shiftManualWeeklyOverrides,
} from '../masterPlanDemand.js';
import {
  applyMasterPlanAdjustments,
  generateBalanceAdvice,
  simulateMasterPlan,
} from '../masterPlanBalance.js';
import {
  notifyBorrowReviewed,
  notifyBorrowSubmitted,
  notifyDispatchAssigned,
} from '../wecom.js';

export const projectsAndDispatchRouter = Router();

function assertCanManageProject(
  user: AuthPayload,
  proj: Record<string, any>,
  res: Response
): boolean {
  if (user.role === 'pm' && Number(proj.pm_user_id || 0) !== user.userId) {
    res.status(403).json({ error: '权限不足：项目经理仅可操作本人负责的项目' });
    return false;
  }
  return true;
}

function safeJsonArray(v: string | null | undefined): string[] {
  if (!v) return [];
  try {
    const p = JSON.parse(v);
    return Array.isArray(p) ? p : [];
  } catch {
    return [];
  }
}

/**
 * F01 严格校验：若工程师为 CORE 且归属业务 != 项目所属客户业务，必须先有审批通过（status='通过'）的借用审批单。
 */
function requireApprovedCoreBorrow(
  engineerId: number,
  projectId: number
): { required: boolean; borrowId?: number; approvalCode?: string } {
  const eng = db
    .prepare(`SELECT * FROM engineers WHERE id = ?`)
    .get(engineerId) as Record<string, any> | undefined;
  const proj = db
    .prepare(`SELECT * FROM projects WHERE id = ?`)
    .get(projectId) as Record<string, any> | undefined;

  if (!eng || !proj) return { required: false };
  if (eng.resource_type !== 'CORE') return { required: false };
  if ((eng.home_business || '').trim() === (proj.customer_business || '').trim()) {
    return { required: false };
  }

  const approved = db
    .prepare(
      `SELECT * FROM borrow_requests
       WHERE engineer_id = ? AND to_project_id = ? AND status = '通过'
       ORDER BY id DESC LIMIT 1`
    )
    .get(engineerId, projectId) as Record<string, any> | undefined;

  if (!approved) {
    throw new Error(
      `拦截：Core 工程师 ${eng.name}（归属：${eng.home_business}）跨业务进入项目「${proj.name}」（${proj.customer_business}），必须先在「Core 借用审批单」完成借用审批（状态为通过）`
    );
  }

  return {
    required: true,
    borrowId: approved.id,
    approvalCode: approved.approval_code,
  };
}

/**
 * F12/F13 辅助：将模板阶段映射到目标项目大类的合法阶段链，并实时同步 project_stages.planned_hours
 */
function mapStageToProjectCategory(
  stageName: string,
  targetCategory: ProjectCategory,
  projectId?: number
): string {
  let projectStages: string[] = [];
  if (projectId) {
    const rows = db
      .prepare(`SELECT stage_name FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`)
      .all(projectId) as { stage_name: string }[];
    projectStages = rows.map((r) => r.stage_name);
    if (projectStages.includes(stageName)) return stageName;
  }

  let chain = projectStages;
  if (chain.length === 0) {
    const tplRows = db
      .prepare(`SELECT stage_name FROM stage_templates WHERE project_category = ? ORDER BY stage_order ASC`)
      .all(targetCategory) as { stage_name: string }[];
    chain = tplRows.length > 0 ? tplRows.map((r) => r.stage_name) : STAGE_CHAINS[targetCategory] || [];
  }
  if (chain.includes(stageName)) return stageName;

  const toTech: Record<string, string> = {
    售前方案对接: '需求调研与方案设计',
    研发与设计: '样机设计与交付',
    生产制造与调试支持: '样机设计与交付',
    客户现场调试: '样机验证',
    项目验收交付: '样机验证',
    后期维保维修: '项目归档',
    项目闭环归档: '项目归档',
  };
  const toDesign: Record<string, string> = {
    需求调研与方案设计: '售前方案对接',
    项目立项与审批: '售前方案对接',
    方案验证: '研发与设计',
    样机设计与交付: '生产制造与调试支持',
    样机验证: '客户现场调试',
    项目归档: '项目闭环归档',
  };

  const mapped =
    targetCategory === '技术研发类' ? toTech[stageName] : toDesign[stageName];
  if (mapped && chain.includes(mapped)) return mapped;
  return chain[0] || stageName;
}

function syncProjectStageDemandHours(
  projectId: number,
  options?: { clearedStageName?: string; forceZeroUnallocated?: boolean }
): void {
  const proj = db
    .prepare(`SELECT project_category, budget_hours FROM projects WHERE id = ?`)
    .get(projectId) as { project_category: ProjectCategory; budget_hours: number } | undefined;
  if (!proj) return;

  const benchRows = db
    .prepare(`SELECT exp_level, benchmark_rate, target_utilization FROM level_benchmarks`)
    .all() as { exp_level: string; benchmark_rate: number; target_utilization: number }[];
  const benchRateMap = new Map<string, number>();
  for (const b of benchRows) {
    benchRateMap.set(b.exp_level, calcStandardRate(b.benchmark_rate || 350, b.target_utilization || 1));
  }

  const demandRows = db
    .prepare(
      `SELECT stage_name, exp_level, demand_hours
       FROM project_role_demands
       WHERE project_id = ? AND stage_name != ''`
    )
    .all(projectId) as { stage_name: string; exp_level: string; demand_hours: number }[];

  const stageRows = db
    .prepare(
      `SELECT id, stage_name, stage_status, hours_ratio, cost_ratio, planned_hours, planned_cost, manual_hours_locked
       FROM project_stages
       WHERE project_id = ?
       ORDER BY stage_order ASC`
    )
    .all(projectId) as {
    id: number;
    stage_name: string;
    stage_status: string;
    hours_ratio: number;
    cost_ratio: number;
    planned_hours: number;
    planned_cost: number;
    manual_hours_locked: number;
  }[];

  if (stageRows.length === 0) return;

  const updStmt = db.prepare(
    `UPDATE project_stages SET planned_hours = ?, planned_cost = ? WHERE id = ?`
  );

  if (demandRows.length === 0) {
    // 无任何需求行时，清零未锁定且未完成的阶段预算，保留已完成或手工锁定阶段
    for (const st of stageRows) {
      if (st.stage_status !== '已完成' && Number(st.manual_hours_locked || 0) !== 1) {
        updStmt.run(0, 0, st.id);
      }
    }
    return;
  }

  let fullCycleHours = 0;
  let fullCycleCost = 0;
  const stageExplicitHours = new Map<string, number>();
  const stageExplicitCost = new Map<string, number>();

  for (const r of demandRows) {
    const hrs = Number(r.demand_hours || 0);
    const normLvl = (normalizeExpLevel(r.exp_level) || '工程师') as ExpLevel;
    const rate = benchRateMap.get(normLvl) ?? getDefaultStandardRate(normLvl);
    const cost = hrs * rate;
    if (r.stage_name === '全周期') {
      fullCycleHours += hrs;
      fullCycleCost += cost;
    } else {
      const validStage = mapStageToProjectCategory(r.stage_name, proj.project_category, projectId);
      stageExplicitHours.set(validStage, (stageExplicitHours.get(validStage) || 0) + hrs);
      stageExplicitCost.set(validStage, (stageExplicitCost.get(validStage) || 0) + cost);
    }
  }

  // 从全周期需求总额中扣除「已完成」及「手工锁定」阶段已固化预算，防止转正或增删需求时双倍累加
  let fixedCompletedHours = 0;
  let fixedCompletedCost = 0;
  for (const st of stageRows) {
    if (st.stage_status === '已完成' || Number(st.manual_hours_locked || 0) === 1) {
      const explicitH = stageExplicitHours.get(st.stage_name) || 0;
      const explicitC = stageExplicitCost.get(st.stage_name) || 0;
      fixedCompletedHours += Math.max(0, Number(st.planned_hours || 0) - explicitH);
      fixedCompletedCost += Math.max(0, Number(st.planned_cost || 0) - explicitC);
    }
  }
  const distributableHours = Math.max(0, fullCycleHours - fixedCompletedHours);
  const distributableCost = Math.max(0, fullCycleCost - fixedCompletedCost);

  const activeUnlockedStages = stageRows.filter(
    (st) => st.stage_status !== '已完成' && Number(st.manual_hours_locked || 0) !== 1
  );
  const sumHoursRatio = activeUnlockedStages.reduce((s, st) => s + Number(st.hours_ratio || 0), 0);
  const sumCostRatio = activeUnlockedStages.reduce((s, st) => s + Number(st.cost_ratio || 0), 0);

  if (sumHoursRatio > 0) {
    stageRows.forEach((st) => {
      if (st.stage_status === '已完成') return;
      const explicitH = stageExplicitHours.get(st.stage_name) || 0;
      const explicitC = stageExplicitCost.get(st.stage_name) || 0;
      const existingH = Number(st.planned_hours || 0);
      const existingC = Number(st.planned_cost || 0);

      if (Number(st.manual_hours_locked || 0) === 1) {
        if (explicitH > existingH) {
          updStmt.run(Math.round(explicitH * 10) / 10, Math.round(Math.max(existingC, explicitC)), st.id);
        }
        return;
      }

      const hr = Number(st.hours_ratio || 0);
      const cr = sumCostRatio > 0 ? Number(st.cost_ratio || 0) : hr;
      const denomCost = sumCostRatio > 0 ? sumCostRatio : sumHoursRatio;
      const allocatedH = (distributableHours * hr) / sumHoursRatio;
      const allocatedC = (distributableCost * cr) / denomCost;
      const finalH = Math.round((allocatedH + explicitH) * 10) / 10;
      const finalC = Math.round(allocatedC + explicitC);
      if (hr === 0 && existingH > 0 && finalH === 0 && st.stage_name !== options?.clearedStageName && !options?.forceZeroUnallocated) {
        return;
      }
      updStmt.run(finalH, finalC, st.id);
    });
  } else {
    const firstUnlockedIdx = stageRows.findIndex(
      (st) => st.stage_status !== '已完成' && Number(st.manual_hours_locked || 0) !== 1
    );
    stageRows.forEach((st, idx) => {
      if (st.stage_status === '已完成') return;
      const explicitH = stageExplicitHours.get(st.stage_name) || 0;
      const explicitC = stageExplicitCost.get(st.stage_name) || 0;
      const existingH = Number(st.planned_hours || 0);
      const existingC = Number(st.planned_cost || 0);

      if (Number(st.manual_hours_locked || 0) === 1) {
        if (explicitH > existingH) {
          updStmt.run(Math.round(explicitH * 10) / 10, Math.round(Math.max(existingC, explicitC)), st.id);
        }
        return;
      }

      const baseH = idx === firstUnlockedIdx ? distributableHours : 0;
      const baseC = idx === firstUnlockedIdx ? distributableCost : 0;
      const finalH = Math.round((baseH + explicitH) * 10) / 10;
      const finalC = Math.round(baseC + explicitC);
      if (existingH > 0 && finalH === 0 && st.stage_name !== options?.clearedStageName && !options?.forceZeroUnallocated) {
        return;
      }
      updStmt.run(finalH, finalC, st.id);
    });
  }

  // 仅当存在已完成/手工锁定阶段或现有比例之和偏离 100% 时，按各阶段实际 planned_hours / planned_cost 归一化比例
  const updatedRows = db
    .prepare(`SELECT id, planned_hours, planned_cost FROM project_stages WHERE project_id = ?`)
    .all(projectId) as { id: number; planned_hours: number; planned_cost: number }[];
  const totalH = updatedRows.reduce((s, r) => s + Math.max(0, Number(r.planned_hours || 0)), 0);
  const totalC = updatedRows.reduce((s, r) => s + Math.max(0, Number(r.planned_cost || 0)), 0);
  const allCurHoursRatio = stageRows.reduce((s, st) => s + Number(st.hours_ratio || 0), 0);
  const allCurCostRatio = stageRows.reduce((s, st) => s + Number(st.cost_ratio || 0), 0);
  const hasLockedOrCompleted = stageRows.some(
    (st) => st.stage_status === '已完成' || Number(st.manual_hours_locked || 0) === 1
  );
  const ratiosOutOfBalance =
    Math.abs(allCurHoursRatio - 100) > 0.5 || Math.abs(allCurCostRatio - 100) > 0.5;
  if ((hasLockedOrCompleted || ratiosOutOfBalance) && (totalH > 0 || totalC > 0)) {
    const updRatio = db.prepare(`UPDATE project_stages SET hours_ratio = ?, cost_ratio = ? WHERE id = ?`);
    for (const r of updatedRows) {
      const hr = totalH > 0 ? Math.round((Math.max(0, Number(r.planned_hours || 0)) / totalH) * 1000) / 10 : 0;
      const cr = totalC > 0 ? Math.round((Math.max(0, Number(r.planned_cost || 0)) / totalC) * 1000) / 10 : 0;
      updRatio.run(hr, cr, r.id);
    }
  }
}

function syncProjectTotalBudgetFromStages(projectId: number): void {
  const agg = db
    .prepare(`SELECT COALESCE(SUM(planned_hours), 0) as total_h FROM project_stages WHERE project_id = ?`)
    .get(projectId) as { total_h: number } | undefined;
  const totalH = Math.round(Number(agg?.total_h || 0) * 10) / 10;
  db.prepare(`UPDATE projects SET budget_hours = ? WHERE id = ?`).run(totalH, projectId);
}

function syncProjectOverviewFromDemands(projectId: number): void {
  const rows = db
    .prepare(`SELECT job_role, demand_headcount FROM project_role_demands WHERE project_id = ?`)
    .all(projectId) as { job_role: string; demand_headcount: number }[];
  if (rows.length === 0) {
    db.prepare(`UPDATE projects SET overview_roles = '[]', overview_headcount = 0 WHERE id = ?`).run(
      projectId
    );
    return;
  }
  const roles = Array.from(new Set(rows.map((r) => String(r.job_role || '').trim()).filter(Boolean)));
  const totalHc = Math.max(1, rows.reduce((s, r) => s + Math.max(0, Number(r.demand_headcount || 0)), 0));
  db.prepare(`UPDATE projects SET overview_roles = ?, overview_headcount = ? WHERE id = ?`).run(
    JSON.stringify(roles),
    totalHc,
    projectId
  );
}

function recalcDemandFulfillStatus(projectId: number, demandId: number | null | undefined): void {
  const dId = Number(demandId || 0);
  if (!dId) return;
  const demRow = db
    .prepare(`SELECT id, demand_headcount FROM project_role_demands WHERE id = ? AND project_id = ?`)
    .get(dId, projectId) as { id: number; demand_headcount: number } | undefined;
  if (!demRow) return;
  const inCnt = (
    db
      .prepare(
        `SELECT COUNT(*) as c FROM project_members WHERE project_id = ? AND demand_id = ? AND member_status = '在组'`
      )
      .get(projectId, dId) as { c: number }
  ).c;
  const nextFulfill = inCnt >= demRow.demand_headcount ? '已到位' : inCnt > 0 ? '部分到位' : '待到位';
  db.prepare(`UPDATE project_role_demands SET fulfill_status = ? WHERE id = ?`).run(nextFulfill, dId);
}

function recalcAllProjectDemandFulfillStatuses(projectId: number): void {
  const demRows = db
    .prepare(`SELECT id FROM project_role_demands WHERE project_id = ?`)
    .all(projectId) as { id: number }[];
  for (const d of demRows) {
    recalcDemandFulfillStatus(projectId, d.id);
  }
}

function refreshProjectCoreBorrowed(projectId: number): void {
  const activeBorrow = db
    .prepare(
      `SELECT br.approval_code
       FROM project_members pm
       JOIN borrow_requests br ON br.id = pm.borrow_request_id
       WHERE pm.project_id = ? AND pm.member_status = '在组' AND br.status = '通过'
       ORDER BY pm.id DESC LIMIT 1`
    )
    .get(projectId) as { approval_code: string } | undefined;
  if (activeBorrow) {
    db.prepare(
      `UPDATE projects SET core_borrowed = 1, borrow_approval_code = CASE WHEN borrow_approval_code = '' THEN ? ELSE borrow_approval_code END WHERE id = ?`
    ).run(activeBorrow.approval_code, projectId);
  } else {
    db.prepare(`UPDATE projects SET core_borrowed = 0 WHERE id = ?`).run(projectId);
  }
}

function parseStrictNonNegNumber(val: unknown): number | null {
  if (val === undefined || val === null) return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  if (typeof val === 'boolean') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
}

function splitCsvRecords(rawText: string): string[] {
  const text = String(rawText || '').replace(/^\uFEFF/, '');
  const records: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        cur += '""';
        i++;
      } else {
        inQuotes = !inQuotes;
        cur += ch;
      }
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      if (cur.trim()) records.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) records.push(cur);
  return records;
}

function syncStagePlannedCostsFromHours(
  projectId: number,
  opts?: { preserveLocked?: boolean }
): void {
  const stages = db
    .prepare(
      `SELECT id, stage_name, stage_status, planned_hours, hours_ratio, planned_cost, manual_hours_locked
       FROM project_stages WHERE project_id = ?`
    )
    .all(projectId) as {
      id: number;
      stage_name: string;
      stage_status: string;
      planned_hours: number;
      hours_ratio: number;
      planned_cost: number;
      manual_hours_locked: number;
    }[];
  if (stages.length === 0) return;

  const { standardRateMap } = getLevelBenchmarkMaps();
  const benchRateMap = new Map<string, number>(Object.entries(standardRateMap));
  const demands = db
    .prepare(`SELECT stage_name, exp_level, demand_hours FROM project_role_demands WHERE project_id = ?`)
    .all(projectId) as { stage_name: string; exp_level: string; demand_hours: number }[];

  let totalDemH = 0;
  let totalDemC = 0;
  for (const d of demands) {
    const h = Math.max(0, Number(d.demand_hours || 0));
    const lvl = (normalizeExpLevel(d.exp_level) || '工程师') as ExpLevel;
    const rate = benchRateMap.get(lvl) ?? getDefaultStandardRate(lvl);
    totalDemH += h;
    totalDemC += h * rate;
  }
  const avgRate = totalDemH > 0 ? totalDemC / totalDemH : getDefaultStandardRate('工程师');

  const stageCostMap = new Map<number, number>();
  let totalCost = 0;
  for (const st of stages) {
    const isLockedStage =
      Boolean(opts?.preserveLocked) &&
      (st.stage_status === '已完成' || Number(st.manual_hours_locked || 0) === 1);
    const cost = isLockedStage
      ? Math.round(Math.max(0, Number(st.planned_cost || 0)))
      : Math.round(Math.max(0, Number(st.planned_hours || 0)) * avgRate);
    stageCostMap.set(st.id, cost);
    totalCost += cost;
  }
  const upd = db.prepare(`UPDATE project_stages SET planned_cost = ?, cost_ratio = ? WHERE id = ?`);
  for (const st of stages) {
    const cost = stageCostMap.get(st.id) || 0;
    const cr = totalCost > 0 ? Math.round((cost / totalCost) * 1000) / 10 : Number(st.hours_ratio || 0);
    upd.run(cost, cr, st.id);
  }
}

function enrichProjectRow(p: Record<string, any>) {
  const lead = db
    .prepare(`SELECT name, engineer_code, resource_type FROM engineers WHERE id = ?`)
    .get(p.lead_engineer_id) as Record<string, any> | undefined;

  const memberAgg = db
    .prepare(
      `SELECT COUNT(*) as cnt FROM project_members WHERE project_id = ? AND member_status = '在组'`
    )
    .get(p.id) as { cnt: number };

  const demandAgg = db
    .prepare(
      `SELECT COALESCE(SUM(demand_hours), 0) as demand_hours, COALESCE(SUM(demand_headcount), 0) as demand_headcount
       FROM project_role_demands WHERE project_id = ?`
    )
    .get(p.id) as { demand_hours: number; demand_headcount: number };

  const dispAgg = db
    .prepare(
      `SELECT COALESCE(SUM(d.dispatch_hours), 0) as disp_hours,
              COALESCE(SUM(d.dispatch_hours * ROUND(d.unit_rate / COALESCE(NULLIF(d.target_utilization, 0), NULLIF(lb.target_utilization, 0), 1), 2) * d.overtime_multiplier), 0) as disp_cost
       FROM dispatches d
       JOIN engineers e ON e.id = d.engineer_id
       LEFT JOIN level_benchmarks lb ON lb.exp_level = e.exp_level
       WHERE d.project_id = ? AND d.dispatch_status != '已撤销'`
    )
    .get(p.id) as { disp_hours: number; disp_cost: number };

  const repAgg = db
    .prepare(
      `SELECT COALESCE(SUM(t.hours), 0) as rep_hours,
              COALESCE(SUM(t.hours * ROUND(COALESCE(NULLIF(d.unit_rate, 0), e.standard_rate) / COALESCE(NULLIF(d.target_utilization, 0), NULLIF(lb.target_utilization, 0), 1), 2) * COALESCE(d.overtime_multiplier, 1.0)), 0) as rep_cost
       FROM timesheets t
       JOIN engineers e ON e.id = t.engineer_id
       LEFT JOIN dispatches d ON d.id = t.dispatch_id
       LEFT JOIN level_benchmarks lb ON lb.exp_level = e.exp_level
       WHERE t.project_id = ? AND t.work_category = '项目有效工时' AND t.status = '通过'`
    )
    .get(p.id) as { rep_hours: number; rep_cost: number };

  const mntComplaintAgg = db
    .prepare(`SELECT COALESCE(SUM(CASE WHEN has_complaint = 1 THEN 1 ELSE 0 END), 0) as cnt FROM maintenance_orders WHERE project_id = ?`)
    .get(p.id) as { cnt: number };

  const qualAgg = db
    .prepare(
      `SELECT
          COALESCE(SUM(CASE WHEN record_type = '客户投诉' THEN 1 ELSE 0 END), 0) as complaint_cnt,
          COALESCE(SUM(CASE WHEN record_type = '重复LOP' THEN 1 ELSE 0 END), 0) as repeat_lop_cnt,
          COALESCE(SUM(CASE WHEN record_type = '低级LOP' THEN 1 ELSE 0 END), 0) as low_lop_cnt,
          COALESCE(SUM(CASE WHEN record_type = 'DCN设计变更' THEN 1 ELSE 0 END), 0) as dcn_cnt,
          COALESCE(SUM(dcn_material_cost), 0) as dcn_material_cost,
          COALESCE(SUM(dcn_labor_cost), 0) as dcn_labor_cost
       FROM quality_records WHERE project_id = ?`
    )
    .get(p.id) as Record<string, number>;

  const cbbRatio =
    Number(p.total_material_amount || 0) > 0
      ? Number(
          (Number(p.cbb_material_amount || 0) / Number(p.total_material_amount)).toFixed(4)
        )
      : 0;

  const actualHours = Number((repAgg.rep_hours || 0).toFixed(2));
  const budgetHours = Number(p.budget_hours || 0);
  const hourVariance = Number((actualHours - budgetHours).toFixed(2));
  const today = getLocalDateStr();
  const isPresalesProj = Number(p.is_presales || 0) === 1;
  const isD3Overdue =
    !isPresalesProj && p.status === '进行中' && !p.actual_accept_date && p.plan_d3_date < today;

  // F18: 项目交付周期偏差（实际验收日 - 计划D3日，单位天；未验收且超期按今日计算；售前项目不计 D3 偏差）
  let deliveryCycleDeviationDays: number | null = null;
  if (!isPresalesProj && p.plan_d3_date) {
    if (p.actual_accept_date) {
      deliveryCycleDeviationDays = Math.round(
        (new Date(`${p.actual_accept_date}T00:00:00Z`).getTime() -
          new Date(`${p.plan_d3_date}T00:00:00Z`).getTime()) /
          86400000
      );
    } else if (p.status === '进行中' && p.plan_d3_date < today) {
      deliveryCycleDeviationDays = Math.round(
        (new Date(`${today}T00:00:00Z`).getTime() -
          new Date(`${p.plan_d3_date}T00:00:00Z`).getTime()) /
          86400000
      );
    }
  }

  // F18: 项目返修频次（故障返修维保单 + 返修异常质量记录）
  const reworkMnt = (
    db
      .prepare(
        `SELECT COUNT(*) as cnt FROM maintenance_orders WHERE project_id = ? AND maintenance_type = '故障返修'`
      )
      .get(p.id) as { cnt: number }
  ).cnt;
  const reworkQual = (
    db
      .prepare(
        `SELECT COUNT(*) as cnt FROM quality_records WHERE project_id = ? AND record_type = '返修异常'`
      )
      .get(p.id) as { cnt: number }
  ).cnt;
  const reworkCount = reworkMnt + reworkQual;

  // 阶段停滞预警（当前阶段进入超过 14 天且项目仍在进行中）
  const curStageRow = db
    .prepare(
      `SELECT entered_at FROM project_stages WHERE project_id = ? AND stage_name = ?`
    )
    .get(p.id, p.current_stage) as { entered_at: string } | undefined;
  let stageStagnantDays = 0;
  if (curStageRow?.entered_at && p.status === '进行中') {
    const diffMs =
      new Date(today).getTime() - new Date(curStageRow.entered_at.slice(0, 10)).getTime();
    stageStagnantDays = Math.max(0, Math.floor(diffMs / 86400000));
  }

  return {
    ...p,
    overview_roles: safeJsonArray(p.overview_roles),
    lead_engineer_name: lead?.name || '',
    lead_engineer_code: lead?.engineer_code || '',
    active_member_count: memberAgg?.cnt || 0,
    demand_hours: Number((demandAgg?.demand_hours || 0).toFixed(2)),
    demand_headcount: demandAgg?.demand_headcount || 0,
    dispatched_hours: Number((dispAgg?.disp_hours || 0).toFixed(2)),
    dispatched_cost: Number((dispAgg?.disp_cost || 0).toFixed(2)),
    composite_unit_rate:
      Number(dispAgg?.disp_hours || 0) > 0
        ? Number((Number(dispAgg?.disp_cost || 0) / Number(dispAgg?.disp_hours || 0)).toFixed(2))
        : 0,
    reported_hours: actualHours,
    reported_cost: Number((repAgg?.rep_cost || 0).toFixed(2)),
    hour_variance: hourVariance,
    hour_variance_rate:
      budgetHours > 0 ? Number((hourVariance / budgetHours).toFixed(4)) : 0,
    report_coverage_rate:
      budgetHours > 0 ? Number((actualHours / budgetHours).toFixed(4)) : 0,
    complaint_count: Number(qualAgg.complaint_cnt || 0) + Number(mntComplaintAgg?.cnt || 0),
    repeat_lop_count: qualAgg.repeat_lop_cnt || 0,
    low_lop_count: qualAgg.low_lop_cnt || 0,
    dcn_count: qualAgg.dcn_cnt || 0,
    dcn_material_cost: Number((qualAgg.dcn_material_cost || 0).toFixed(2)),
    dcn_labor_cost: Number((qualAgg.dcn_labor_cost || 0).toFixed(2)),
    quality_total_cost: Number(
      ((qualAgg.dcn_material_cost || 0) + (qualAgg.dcn_labor_cost || 0)).toFixed(2)
    ),
    cbb_ratio: cbbRatio,
    is_d3_overdue: isD3Overdue,
    delivery_cycle_deviation_days: deliveryCycleDeviationDays,
    rework_count: reworkCount,
    stage_stagnant_days: stageStagnantDays,
    is_stage_stagnant: stageStagnantDays >= 14,
  };
}

function stripProjectFinancialFields(item: Record<string, any>): Record<string, any> {
  const {
    dispatched_cost,
    reported_cost,
    composite_unit_rate,
    baseline_quote,
    cbb_material_amount,
    total_material_amount,
    cbb_ratio,
    dcn_material_cost,
    dcn_labor_cost,
    quality_total_cost,
    ...rest
  } = item;
  return rest;
}

function isActiveProjectMember(projectId: number, engineerId?: number | null): boolean {
  if (!engineerId) return false;
  return Boolean(
    db
      .prepare(
        `SELECT id FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
      )
      .get(projectId, engineerId)
  );
}

function resolveProjectViewerAccess(
  user: Express.Request['user'] & {},
  proj: Record<string, any>
): {
  allowed: boolean;
  isOwner: boolean;
  inTeam: boolean;
  stripFinancials: boolean;
  hideUnjoinedDetails: boolean;
} {
  if (user.role === 'engineer') {
    const inTeam = isActiveProjectMember(Number(proj.id), user.engineerId);
    const allowed = inTeam || Number(proj.is_open_pool || 0) === 1;
    return {
      allowed,
      isOwner: false,
      inTeam,
      stripFinancials: true,
      hideUnjoinedDetails: !inTeam,
    };
  }
  if (user.role === 'pm') {
    const isOwner = Number(proj.pm_user_id) === Number(user.userId);
    const inTeam = isActiveProjectMember(Number(proj.id), user.engineerId);
    const isPublicOpenPool = Number(proj.is_open_pool || 0) === 1 && proj.status === '进行中';
    const allowed = isOwner || inTeam || isPublicOpenPool;
    return {
      allowed,
      isOwner,
      inTeam,
      stripFinancials: !isOwner,
      hideUnjoinedDetails: !isOwner && !inTeam,
    };
  }
  return {
    allowed: true,
    isOwner: true,
    inTeam: true,
    stripFinancials: false,
    hideUnjoinedDetails: false,
  };
}

function getProjectPendingTimesheetGuardError(projectId: number): string | null {
  const pendingRows = db
    .prepare(
      `SELECT t.hours, e.name as engineer_name
       FROM timesheets t
       JOIN engineers e ON e.id = t.engineer_id
       WHERE t.project_id = ? AND t.status = '待审'`
    )
    .all(projectId) as { hours: number; engineer_name: string }[];
  if (pendingRows.length === 0) return null;
  const totalH = Number(
    pendingRows.reduce((s, r) => s + Number(r.hours || 0), 0).toFixed(2)
  );
  const uniqueNames = Array.from(new Set(pendingRows.map((r) => r.engineer_name)));
  const names = uniqueNames.slice(0, 5);
  return `该项目尚有 ${pendingRows.length} 条待审报工（合计 ${totalH}h，涉及：${names.join('、')}${uniqueNames.length > 5 ? ' 等' : ''}），请先完成审批或驳回后再执行归档`;
}

function closeProjectResourcesOnArchiveInTx(
  projectId: number,
  today: string,
  operatorRole = 'pm'
): { engineerId: number; weekCode: string }[] {
  const allNonRevokedDisps = db
    .prepare(
      `SELECT id, engineer_id, week_code, dispatch_status, dispatch_dates, plan_start_date, due_date
       FROM dispatches
       WHERE project_id = ? AND dispatch_status != '已撤销'`
    )
    .all(projectId) as {
      id: number;
      engineer_id: number;
      week_code: string;
      dispatch_status: string;
      dispatch_dates: string;
      plan_start_date: string;
      due_date: string;
    }[];
  const affectedPairs = new Map<string, { engineerId: number; weekCode: string }>();
  for (const d of allNonRevokedDisps) {
    if (getLockedMonthForEngineerMonths(d.engineer_id, extractDispatchMonths(d), operatorRole)) {
      continue;
    }
    if (['待确认', '已派工', '超派工待协调'].includes(d.dispatch_status)) {
      const repAgg = db
        .prepare(
          `SELECT COALESCE(SUM(hours), 0) as total_h
           FROM timesheets
           WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status = '通过'`
        )
        .get(d.id) as { total_h: number };
      const approvedH = Number(Number(repAgg?.total_h || 0).toFixed(2));
      if (approvedH > 0) {
        db.prepare(
          `UPDATE dispatches
           SET dispatch_hours = ?,
               dispatch_status = '已完成',
               is_auto_settled = 1,
               coord_note = CASE WHEN coord_note != '' THEN coord_note || '；项目归档自动结清' ELSE '项目归档自动结清' END
           WHERE id = ?`
        ).run(approvedH, d.id);
      } else {
        db.prepare(
          `UPDATE dispatches
           SET dispatch_status = '已撤销',
               coord_note = '项目归档自动撤销'
           WHERE id = ?`
        ).run(d.id);
      }
    }
    const normWeek = normalizeWeekCode(d.week_code);
    const pairKey = `${d.engineer_id}::${normWeek}`;
    if (!affectedPairs.has(pairKey)) {
      affectedPairs.set(pairKey, {
        engineerId: Number(d.engineer_id),
        weekCode: normWeek,
      });
    }
  }
  db.prepare(
    `UPDATE project_members
     SET member_status = '已退出', exit_date = ?, change_reason = '项目归档自动退出'
     WHERE project_id = ? AND member_status = '在组'`
  ).run(today, projectId);
  db.prepare(
    `UPDATE project_claims SET status = '已拒绝' WHERE project_id = ? AND status = '待确认'`
  ).run(projectId);
  db.prepare(
    `UPDATE borrow_requests SET status = '驳回', approval_comment = '项目归档自动驳回'
     WHERE to_project_id = ? AND status = '待批'`
  ).run(projectId);
  db.prepare(
    `UPDATE borrow_requests
     SET status = '已归还',
         actual_return_date = ?,
         approval_comment = CASE WHEN approval_comment != '' THEN approval_comment || '；项目归档自动归还' ELSE '项目归档自动归还' END
     WHERE to_project_id = ? AND status = '通过'`
  ).run(today, projectId);
  return Array.from(affectedPairs.values());
}

// ==================== 1. 项目主单与立项建组 ====================
projectsAndDispatchRouter.get('/projects', requireAuth, (req, res) => {
  const user = req.user!;
  let rows: Record<string, any>[];
  if (user.role === 'engineer') {
    if (!user.engineerId) {
      res.json({ projects: [] });
      return;
    }
    rows = db
      .prepare(
        `SELECT DISTINCT p.*,
                CASE WHEN pm.id IS NOT NULL THEN 1 ELSE 0 END AS is_current_member,
                pm.member_role AS my_member_role,
                pm.assigned_job_role AS my_assigned_job_role,
                (SELECT pc.status FROM project_claims pc
                 WHERE pc.project_id = p.id AND pc.engineer_id = ?
                 ORDER BY pc.id DESC LIMIT 1) AS my_claim_status
         FROM projects p
         LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.engineer_id = ? AND pm.member_status = '在组'
         WHERE pm.id IS NOT NULL OR p.is_open_pool = 1
         ORDER BY p.id DESC`
      )
      .all(user.engineerId, user.engineerId) as Record<string, any>[];
  } else if (user.role === 'pm') {
    const engId = user.engineerId || -1;
    rows = db
      .prepare(
        `SELECT DISTINCT p.*,
                CASE WHEN p.pm_user_id = ? THEN 1 ELSE 0 END AS is_pm_owner,
                CASE WHEN pm.id IS NOT NULL THEN 1 ELSE 0 END AS is_current_member,
                pm.member_role AS my_member_role,
                pm.assigned_job_role AS my_assigned_job_role,
                (SELECT pc.status FROM project_claims pc
                 WHERE pc.project_id = p.id AND pc.engineer_id = ?
                 ORDER BY pc.id DESC LIMIT 1) AS my_claim_status
         FROM projects p
         LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.engineer_id = ? AND pm.member_status = '在组'
         WHERE p.pm_user_id = ? OR pm.id IS NOT NULL OR (p.is_open_pool = 1 AND p.status = '进行中')
         ORDER BY p.id DESC`
      )
      .all(user.userId, engId, engId, user.userId) as Record<string, any>[];
  } else {
    rows = db
      .prepare(`SELECT * FROM projects ORDER BY id DESC`)
      .all() as Record<string, any>[];
  }
  const enriched = rows.map(enrichProjectRow).map((item) => {
    const mustStrip =
      user.role === 'engineer' ||
      (user.role === 'pm' && Number((item as Record<string, any>).pm_user_id) !== Number(user.userId));
    return mustStrip ? stripProjectFinancialFields(item as Record<string, any>) : item;
  });
  res.json({ projects: enriched });
});

function getLevelBenchmarkMaps(): {
  rawRateMap: Record<string, number>;
  utilMap: Record<string, number>;
  standardRateMap: Record<string, number>;
} {
  const rawRateMap: Record<string, number> = {
    助理工程师: DEFAULT_LEVEL_CONFIG.助理工程师.benchmarkRate,
    工程师: DEFAULT_LEVEL_CONFIG.工程师.benchmarkRate,
    高级工程师: DEFAULT_LEVEL_CONFIG.高级工程师.benchmarkRate,
    资深工程师: DEFAULT_LEVEL_CONFIG.资深工程师.benchmarkRate,
  };
  const utilMap: Record<string, number> = {
    助理工程师: DEFAULT_LEVEL_CONFIG.助理工程师.targetUtilization,
    工程师: DEFAULT_LEVEL_CONFIG.工程师.targetUtilization,
    高级工程师: DEFAULT_LEVEL_CONFIG.高级工程师.targetUtilization,
    资深工程师: DEFAULT_LEVEL_CONFIG.资深工程师.targetUtilization,
  };
  const rows = db
    .prepare(`SELECT exp_level, benchmark_rate, target_utilization FROM level_benchmarks`)
    .all() as {
    exp_level: string;
    benchmark_rate: number;
    target_utilization: number;
  }[];
  for (const r of rows) {
    if (Number(r.benchmark_rate) > 0) rawRateMap[r.exp_level] = Number(r.benchmark_rate);
    if (Number(r.target_utilization) > 0 && Number(r.target_utilization) <= 1) {
      utilMap[r.exp_level] = Number(r.target_utilization);
    }
  }
  const standardRateMap: Record<string, number> = {};
  for (const lvl of Object.keys(rawRateMap)) {
    standardRateMap[lvl] = calcStandardRate(rawRateMap[lvl], utilMap[lvl] ?? 1);
  }
  return { rawRateMap, utilMap, standardRateMap };
}

function buildProjectStaffingComparison(
  project: Record<string, any>,
  members: Record<string, any>[],
  demands: Record<string, any>[],
  hideFinancials: boolean
) {
  const { rawRateMap, utilMap, standardRateMap } = getLevelBenchmarkMaps();
  const demandMap = new Map<number, Record<string, any>>();
  for (const d of demands) {
    demandMap.set(Number(d.id), d);
  }

  // 记录每个槽位已入组人数（按 id 顺序前 demand_headcount 个为在编，超出为超编）
  const slotMemberCounters = new Map<number, number>();
  const slotAssignedRawCost = new Map<number, number>();

  let filledHeadcount = 0;
  let unplannedHeadcount = 0;
  let overQuotaHeadcount = 0;
  let mismatchCount = 0;
  let totalInTeamEstimatedRawCost = 0;
  let totalUnplannedRawCost = 0;

  const enrichedMembers = members.map((m) => {
    if (m.member_status !== '在组') {
      if (hideFinancials) {
        const { standard_rate: _sr, ...safeExited } = m;
        return {
          ...safeExited,
          match_status: '已退出',
          match_detail: '',
        };
      }
      return {
        ...m,
        match_status: '已退出',
        match_detail: '',
      };
    }

    const engRole = String(m.engineer_job_role || m.assigned_job_role || '');
    const engLevel = String(m.engineer_exp_level || m.exp_level || '工程师');
    const rawEngRate = Number(
      m.standard_rate || rawRateMap[engLevel] || DEFAULT_LEVEL_CONFIG.工程师.benchmarkRate
    );
    const engUtil = utilMap[engLevel] ?? DEFAULT_LEVEL_CONFIG.工程师.targetUtilization;
    const actualRate = calcStandardRate(rawEngRate, engUtil);
    const linkedDemand = m.demand_id ? demandMap.get(Number(m.demand_id)) : undefined;

    let matchStatus = '计划外';
    let matchDetail = '计划外增补';
    let slotHours = Number(m.estimated_hours || 0);
    let slotBudgetRawCost = 0;
    let memberRawCost = actualRate * slotHours;

    if (linkedDemand) {
      const dId = Number(linkedDemand.id);
      const prevCnt = slotMemberCounters.get(dId) || 0;
      const nextCnt = prevCnt + 1;
      slotMemberCounters.set(dId, nextCnt);

      const reqHc = Math.max(1, Number(linkedDemand.demand_headcount || 1));
      const reqRole = String(linkedDemand.job_role);
      const reqLevel = String(linkedDemand.exp_level);
      const reqRate = standardRateMap[reqLevel] ?? getDefaultStandardRate('工程师');
      const perPersonHrs = Number(linkedDemand.demand_hours || 0) / reqHc;

      if (nextCnt > reqHc) {
        matchStatus = '超编';
        matchDetail = `槽位 ${reqRole}·${reqLevel} 已满编 (${reqHc}人)，此人为超编增补`;
        mismatchCount += 1;
        unplannedHeadcount += 1;
        overQuotaHeadcount += 1;
        slotHours = Math.max(
          0,
          m.estimated_hours !== null && m.estimated_hours !== undefined && m.estimated_hours !== ''
            ? Number(m.estimated_hours)
            : perPersonHrs
        );
        slotBudgetRawCost = 0;
        memberRawCost = actualRate * slotHours;
        totalUnplannedRawCost += memberRawCost;
        slotAssignedRawCost.set(dId, (slotAssignedRawCost.get(dId) || 0) + memberRawCost);
      } else {
        filledHeadcount += 1;
        if (engRole !== reqRole) {
          matchStatus = '跨岗';
          matchDetail = `要求 ${reqRole}·${reqLevel} → 实选 ${engRole}·${engLevel}`;
          mismatchCount += 1;
        } else {
          const engOrd = EXP_LEVEL_ORDER[engLevel] ?? 2;
          const reqOrd = EXP_LEVEL_ORDER[reqLevel] ?? 2;
          if (engOrd === reqOrd) {
            matchStatus = '完全匹配';
            matchDetail = `符合 ${reqRole}·${reqLevel}`;
          } else if (engOrd > reqOrd) {
            matchStatus = '高配';
            matchDetail = `要求 ${reqRole}·${reqLevel} → 实选 ${engRole}·${engLevel}（高配）`;
            mismatchCount += 1;
          } else {
            matchStatus = '低配';
            matchDetail = `要求 ${reqRole}·${reqLevel} → 实选 ${engRole}·${engLevel}（低配）`;
            mismatchCount += 1;
          }
        }
        slotHours = perPersonHrs;
        slotBudgetRawCost = reqRate * perPersonHrs;
        memberRawCost = actualRate * perPersonHrs;
        slotAssignedRawCost.set(dId, (slotAssignedRawCost.get(dId) || 0) + memberRawCost);
      }
      totalInTeamEstimatedRawCost += memberRawCost;
    } else {
      unplannedHeadcount += 1;
      mismatchCount += 1;
      totalUnplannedRawCost += memberRawCost;
      totalInTeamEstimatedRawCost += memberRawCost;
    }

    if (hideFinancials) {
      const { standard_rate: _sr, ...safeM } = m;
      return {
        ...safeM,
        exp_level: engLevel,
        match_status: matchStatus,
        match_detail: matchDetail,
      };
    }

    const slotBudgetCost = Math.round(slotBudgetRawCost);
    const memberEstimatedCost = Math.round(memberRawCost);
    return {
      ...m,
      exp_level: engLevel,
      match_status: matchStatus,
      match_detail: matchDetail,
      slot_hours: Math.round(slotHours * 10) / 10,
      slot_budget_cost: slotBudgetCost,
      member_estimated_cost: memberEstimatedCost,
      cost_diff: memberEstimatedCost - slotBudgetCost,
    };
  });

  let totalDemandHeadcount = 0;
  let totalBudgetRawCost = 0;
  let totalVacancyBudgetRawCost = 0;

  const enrichedDemands = demands.map((d) => {
    const dId = Number(d.id);
    const reqHc = Math.max(1, Number(d.demand_headcount || 1));
    const reqHrs = Number(d.demand_hours || 0);
    const perPersonHrs = Math.round((reqHrs / reqHc) * 10) / 10;
    const assignedTotal = slotMemberCounters.get(dId) || 0;
    const inQuotaCount = Math.min(reqHc, assignedTotal);
    const reqRate = standardRateMap[String(d.exp_level)] ?? getDefaultStandardRate('工程师');
    const budgetRawCost = reqHrs * reqRate;
    const budgetCost = Math.round(budgetRawCost);
    const vacancyCount = Math.max(0, reqHc - inQuotaCount);
    const vacancyRawCost = vacancyCount * (reqHrs / reqHc) * reqRate;
    const assignedRawCost = slotAssignedRawCost.get(dId) || 0;
    const assignedCost = Math.round(assignedRawCost);
    const projectedSlotCost = Math.round(assignedRawCost + vacancyRawCost);

    totalDemandHeadcount += reqHc;
    totalBudgetRawCost += budgetRawCost;
    totalVacancyBudgetRawCost += vacancyRawCost;

    if (hideFinancials) {
      return {
        ...d,
        per_person_hours: perPersonHrs,
        assigned_count: assignedTotal,
      };
    }

    return {
      ...d,
      per_person_hours: perPersonHrs,
      standard_rate: reqRate,
      benchmark_rate: reqRate,
      budget_cost: budgetCost,
      assigned_count: assignedTotal,
      assigned_cost: assignedCost,
      projected_cost: projectedSlotCost,
      cost_diff: projectedSlotCost - budgetCost,
    };
  });

  const totalBudgetCost = Math.round(totalBudgetRawCost);
  const projectedLaborCost = Math.round(totalInTeamEstimatedRawCost + totalVacancyBudgetRawCost);
  const totalUnplannedCost = Math.round(totalUnplannedRawCost);
  const laborCostDiff = projectedLaborCost - totalBudgetCost;
  const baselineQuote = Number(project.baseline_quote || 0);

  const staffingSummary = hideFinancials
    ? {
        total_demand_headcount: totalDemandHeadcount,
        filled_headcount: filledHeadcount,
        unplanned_headcount: unplannedHeadcount,
        over_quota_headcount: overQuotaHeadcount,
        mismatch_count: mismatchCount,
      }
    : {
        total_demand_headcount: totalDemandHeadcount,
        filled_headcount: filledHeadcount,
        unplanned_headcount: unplannedHeadcount,
        over_quota_headcount: overQuotaHeadcount,
        mismatch_count: mismatchCount,
        budget_labor_cost: totalBudgetCost,
        projected_labor_cost: projectedLaborCost,
        unplanned_labor_cost: totalUnplannedCost,
        labor_cost_diff: laborCostDiff,
        labor_cost_diff_pct:
          totalBudgetCost > 0 ? Math.round((laborCostDiff / totalBudgetCost) * 1000) / 10 : 0,
        quote_ratio:
          baselineQuote > 0 ? Math.round((projectedLaborCost / baselineQuote) * 1000) / 10 : 0,
      };

  return { enrichedMembers, enrichedDemands, staffingSummary };
}

projectsAndDispatchRouter.get('/projects/:id', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const p = db
    .prepare(`SELECT * FROM projects WHERE id = ?`)
    .get(id) as Record<string, any> | undefined;
  if (!p) {
    res.status(404).json({ error: '项目不存在' });
    return;
  }
  const access = resolveProjectViewerAccess(req.user!, p);
  if (!access.allowed) {
    res.status(403).json({
      error: req.user!.role === 'pm' ? '权限不足：仅可查看本人负责、参与或开放认领池项目' : '权限不足：您不在该项目组内',
    });
    return;
  }
  const stripFinancials = access.stripFinancials;
  const members = db
    .prepare(
      `SELECT pm.*, e.engineer_code, e.name as engineer_name, e.job_role as engineer_job_role,
              e.exp_level as engineer_exp_level,
              e.resource_type, e.home_business,
              ${stripFinancials ? '' : 'e.standard_rate,'}
              e.status as engineer_status
       FROM project_members pm
       JOIN engineers e ON e.id = pm.engineer_id
       WHERE pm.project_id = ?
       ORDER BY CASE WHEN pm.member_status = '在组' THEN 0 ELSE 1 END, pm.id ASC`
    )
    .all(id) as Record<string, any>[];

  const rawStages = db
    .prepare(
      `SELECT ps.*,
              COALESCE((SELECT SUM(d.dispatch_hours) FROM dispatches d WHERE d.project_id = ps.project_id AND d.stage_name = ps.stage_name AND d.dispatch_status != '已撤销'), 0) as dispatched_hours,
              COALESCE((SELECT SUM(d.dispatch_hours * ROUND(d.unit_rate / COALESCE(NULLIF(d.target_utilization, 0), NULLIF(lb.target_utilization, 0), 1), 2) * d.overtime_multiplier) FROM dispatches d JOIN engineers e ON e.id = d.engineer_id LEFT JOIN level_benchmarks lb ON lb.exp_level = e.exp_level WHERE d.project_id = ps.project_id AND d.stage_name = ps.stage_name AND d.dispatch_status != '已撤销'), 0) as dispatched_cost,
              COALESCE((SELECT SUM(t.hours) FROM timesheets t WHERE t.project_id = ps.project_id AND t.stage_name = ps.stage_name AND t.work_category = '项目有效工时' AND t.status = '通过'), 0) as reported_hours,
              COALESCE((SELECT SUM(t.hours * ROUND(COALESCE(NULLIF(d.unit_rate, 0), e.standard_rate) / COALESCE(NULLIF(d.target_utilization, 0), NULLIF(lb.target_utilization, 0), 1), 2) * COALESCE(d.overtime_multiplier, 1.0)) FROM timesheets t JOIN engineers e ON e.id = t.engineer_id LEFT JOIN dispatches d ON d.id = t.dispatch_id LEFT JOIN level_benchmarks lb ON lb.exp_level = e.exp_level WHERE t.project_id = ps.project_id AND t.stage_name = ps.stage_name AND t.work_category = '项目有效工时' AND t.status = '通过'), 0) as reported_cost
       FROM project_stages ps
       WHERE ps.project_id = ?
       ORDER BY ps.stage_order ASC`
    )
    .all(id) as Record<string, any>[];

  const stages = rawStages.map((s) => {
    const plannedH = Number(s.planned_hours || 0);
    const dispH = Number(s.dispatched_hours || 0);
    const plannedC = Math.round(Number(s.planned_cost || 0));
    const dispC = Math.round(Number(s.dispatched_cost || 0));
    const repC = Math.round(Number(s.reported_cost || 0));
    if (stripFinancials) {
      const {
        planned_cost: _pc,
        dispatched_cost: _dc,
        reported_cost: _rc,
        cost_ratio: _cr,
        ...rest
      } = s;
      return {
        ...rest,
        hours_variance: Math.round((dispH - plannedH) * 10) / 10,
      };
    }
    return {
      ...s,
      planned_cost: plannedC,
      dispatched_cost: dispC,
      reported_cost: repC,
      hours_variance: Math.round((dispH - plannedH) * 10) / 10,
      cost_variance: dispC - plannedC,
    };
  });

  const stageLogs = db
    .prepare(
      `SELECT * FROM project_stage_logs WHERE project_id = ? ORDER BY id DESC`
    )
    .all(id);

  const demands = db
    .prepare(
      `SELECT * FROM project_role_demands WHERE project_id = ? ORDER BY id ASC`
    )
    .all(id) as Record<string, any>[];

  const qualityRecords = db
    .prepare(
      `SELECT q.*, e.name as engineer_name
       FROM quality_records q
       JOIN engineers e ON e.id = q.engineer_id
       WHERE q.project_id = ?
       ORDER BY q.occur_date DESC`
    )
    .all(id);

  const maintenanceOrders = db
    .prepare(
      `SELECT m.*, e.name as engineer_name
       FROM maintenance_orders m
       JOIN engineers e ON e.id = m.engineer_id
       WHERE m.project_id = ?
       ORDER BY m.start_date DESC`
    )
    .all(id);

  const enrichedProject = enrichProjectRow(p);
  const safeProject = stripFinancials
    ? stripProjectFinancialFields(enrichedProject as Record<string, any>)
    : enrichedProject;
  const safeQualityRecords = stripFinancials
    ? qualityRecords.map((qr: any) => {
        const { dcn_material_cost, dcn_labor_cost, ...rest } = qr;
        return rest;
      })
    : qualityRecords;
  const hideUnjoinedDetails = access.hideUnjoinedDetails;

  const { enrichedMembers, enrichedDemands, staffingSummary } =
    buildProjectStaffingComparison(p, members, demands, stripFinancials);

  res.json({
    project: safeProject,
    members: hideUnjoinedDetails ? [] : enrichedMembers,
    stages,
    stageLogs: hideUnjoinedDetails ? [] : stageLogs,
    demands: hideUnjoinedDetails ? [] : enrichedDemands,
    staffingSummary: hideUnjoinedDetails ? null : staffingSummary,
    qualityRecords: hideUnjoinedDetails ? [] : safeQualityRecords,
    maintenanceOrders: hideUnjoinedDetails ? [] : maintenanceOrders,
  });
});

function applyTemplateToProjectInternal(
  projectId: number,
  templateCategory: string,
  skipStageSync: boolean = false
): { insertedCount: number; totalHours: number } {
  const proj = db
    .prepare(`SELECT project_category FROM projects WHERE id = ?`)
    .get(projectId) as { project_category: ProjectCategory } | undefined;
  const targetCategory: ProjectCategory = proj?.project_category || '技术研发类';

  const tplRows = db
    .prepare(`SELECT * FROM role_templates WHERE template_category = ?`)
    .all(templateCategory) as Record<string, any>[];

  const insertDemand = db.prepare(
    `INSERT INTO project_role_demands
      (project_id, stage_name, job_role, exp_level, demand_headcount, demand_hours, series, is_key_role, fulfill_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, '待到位')`
  );

  let totalHours = 0;

  for (const row of tplRows) {
    const mappedStage =
      row.stage_name === '全周期'
        ? '全周期'
        : mapStageToProjectCategory(row.stage_name, targetCategory, projectId);
    const normLvl = normalizeExpLevel(row.exp_level) || String(row.exp_level || '工程师');
    insertDemand.run(
      projectId,
      mappedStage,
      row.job_role,
      normLvl,
      row.standard_headcount,
      row.standard_hours,
      getRoleSeries(row.job_role),
      isDefaultKeyRole(row.job_role, normLvl) ? 1 : 0
    );
    totalHours += Number(row.standard_hours || 0);
  }

  if (!skipStageSync) {
    syncProjectStageDemandHours(projectId, { forceZeroUnallocated: true });
    syncProjectOverviewFromDemands(projectId);
    syncProjectTotalBudgetFromStages(projectId);
  }

  return { insertedCount: tplRows.length, totalHours };
}

type ParsedStageAllocations = {
  isDirectStageMode: boolean;
  allocMap: Map<string, { hoursRatio: number; costRatio: number; plannedHours: number; plannedCost: number }>;
};

function parseStageAllocationsInput(
  stageAllocations: any,
  res: any
): ParsedStageAllocations | null {
  const hasStageAllocations = Array.isArray(stageAllocations) && stageAllocations.length > 0;
  const isDirectStageMode =
    hasStageAllocations &&
    stageAllocations.some((a: any) => a?.plannedHours !== undefined || a?.plannedCost !== undefined);
  const allocMap = new Map<
    string,
    { hoursRatio: number; costRatio: number; plannedHours: number; plannedCost: number }
  >();
  if (!hasStageAllocations) return { isDirectStageMode: false, allocMap };

    const cleanEntries: { stageName: string; hoursRatio: number; costRatio: number; plannedHours: number; plannedCost: number }[] = [];
    const seenNames = new Set<string>();
    for (const a of stageAllocations) {
      const sName = String(a?.stageName || '').trim();
      if (!sName) {
        res.status(400).json({ error: '阶段节点名称不能为空' });
        return null;
      }
      if (seenNames.has(sName)) {
        res.status(400).json({ error: `阶段节点「${sName}」存在重复分配条目` });
        return null;
      }
      seenNames.add(sName);
      if (isDirectStageMode) {
        const ph = Number(a?.plannedHours ?? 0);
        const pc = Number(a?.plannedCost ?? 0);
        if (!Number.isFinite(ph) || ph < 0 || !Number.isFinite(pc) || pc < 0) {
          res.status(400).json({ error: '阶段节点预计工时与预计成本必须为非负数字' });
          return null;
        }
        cleanEntries.push({
          stageName: sName,
          hoursRatio: 0,
          costRatio: 0,
          plannedHours: Math.round(ph * 10) / 10,
          plannedCost: Math.round(pc),
        });
      } else {
        const hr = Number(a?.hoursRatio ?? 0);
        const cr = Number(a?.costRatio ?? hr);
        if (!Number.isFinite(hr) || hr < 0 || hr > 100 || !Number.isFinite(cr) || cr < 0 || cr > 100) {
          res.status(400).json({ error: '阶段节点占比数值不合法（每项须在 0% ~ 100% 之间）' });
          return null;
        }
        cleanEntries.push({ stageName: sName, hoursRatio: hr, costRatio: cr, plannedHours: 0, plannedCost: 0 });
      }
    }
    if (isDirectStageMode) {
      const totalPlannedH = cleanEntries.reduce((s, x) => s + x.plannedHours, 0);
      const totalPlannedC = cleanEntries.reduce((s, x) => s + x.plannedCost, 0);
      for (const item of cleanEntries) {
        allocMap.set(item.stageName, {
          hoursRatio: totalPlannedH > 0 ? Math.round((item.plannedHours / totalPlannedH) * 1000) / 10 : 0,
          costRatio: totalPlannedC > 0 ? Math.round((item.plannedCost / totalPlannedC) * 1000) / 10 : 0,
          plannedHours: item.plannedHours,
          plannedCost: item.plannedCost,
        });
      }
    } else {
      const sumH = cleanEntries.reduce((s, x) => s + x.hoursRatio, 0);
      const sumC = cleanEntries.reduce((s, x) => s + x.costRatio, 0);
      if (Math.abs(sumH - 100) > 0.5 || Math.abs(sumC - 100) > 0.5) {
        res.status(400).json({ error: `各阶段工时占比合计（${sumH.toFixed(1)}%）与成本占比合计（${sumC.toFixed(1)}%）均须等于 100%` });
        return null;
      }
      for (const item of cleanEntries) {
        allocMap.set(item.stageName, item);
      }
    }
  return { isDirectStageMode, allocMap };
}

projectsAndDispatchRouter.post(
  '/projects',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const {
      projectCode,
      name,
      customerBusiness,
      customerName,
      departmentName,
      productName,
      bdName,
      buName,
      projectCategory,
      projectType,
      templateCategory,
      overviewRoles,
      overviewHeadcount,
      overviewLevel,
      planStartDate,
      planD3Date,
      budgetHours,
      baselineQuote,
      leadEngineerId,
      pmUserId,
      pmName,
      autoAddPmAsMember,
      isOpenPool,
      applyTemplate,
      isPresales: rawIsPresales,
      cycleTag: rawCycleTag,
      importanceTag: rawImportanceTag,
      demands: customDemands,
      stageAllocations,
      notes,
    } = req.body || {};

    const isPresales = Boolean(rawIsPresales);
    const cycleTag = String(rawCycleTag || '标准').trim() || '标准';
    const importanceTag = String(rawImportanceTag || '标准').trim() || '标准';
    if (!(PROJECT_CYCLE_TAGS as readonly string[]).includes(cycleTag)) {
      res.status(400).json({ error: `无效的周期标记：${cycleTag}` });
      return;
    }
    if (!(PROJECT_IMPORTANCE_TAGS as readonly string[]).includes(importanceTag)) {
      res.status(400).json({ error: `无效的重要度标记：${importanceTag}` });
      return;
    }
    const finalProjectType = String(projectType || '新方案').trim() || '新方案';
    const hasCustomDemands = Array.isArray(customDemands) && customDemands.length > 0;
    const finalTemplateCategory = String(
      templateCategory || (isPresales ? '售前暂定' : hasCustomDemands ? '自定义' : '')
    ).trim();

    if (
      !name ||
      !customerBusiness ||
      !projectCategory ||
      (!isPresales && !finalTemplateCategory) ||
      !planStartDate ||
      !planD3Date ||
      !leadEngineerId
    ) {
      res.status(400).json({ error: '请填写完整的项目立项必填字段' });
      return;
    }
    if (hasCustomDemands) {
      for (const row of customDemands) {
        if (!row?.jobRole || !row?.expLevel) {
          res.status(400).json({ error: '岗位配置明细中存在未选择的岗位或职级' });
          return;
        }
        if (!(JOB_ROLES as readonly string[]).includes(String(row.jobRole).trim())) {
          res.status(400).json({ error: `岗位配置明细中的岗位无效：${row.jobRole}` });
          return;
        }
        const normLvl = normalizeExpLevel(row.expLevel);
        if (!normLvl) {
          res.status(400).json({ error: `岗位配置明细中的职级无效：${row.expLevel}` });
          return;
        }
        const hc = Number(row.demandHeadcount);
        const hrs =
          row.demandHours !== undefined
            ? Number(row.demandHours)
            : Number(row.perPersonHours || 0) * hc;
        if (!Number.isFinite(hc) || !Number.isInteger(hc) || hc < 1 || !Number.isFinite(hrs) || hrs < 0) {
          res.status(400).json({ error: '岗位配置明细的人数须为 >= 1 的整数，工时须 >= 0' });
          return;
        }
      }
    }

    const parsedStageAlloc = parseStageAllocationsInput(stageAllocations, res);
    if (!parsedStageAlloc) return;
    const { isDirectStageMode, allocMap } = parsedStageAlloc;
    if (!isValidIsoDate(planStartDate) || !isValidIsoDate(planD3Date)) {
      res.status(400).json({ error: '计划启动日或计划交付日（D3）日期格式无效' });
      return;
    }
    if (String(planD3Date) < String(planStartDate)) {
      res.status(400).json({ error: '计划交付日（D3）不能早于计划启动日' });
      return;
    }

    const tplStagesRows = db
      .prepare(
        `SELECT stage_name FROM stage_templates WHERE project_category = ? ORDER BY stage_order ASC`
      )
      .all(projectCategory) as { stage_name: string }[];
    const stages =
      tplStagesRows.length > 0
        ? tplStagesRows.map((s) => s.stage_name)
        : STAGE_CHAINS[projectCategory as ProjectCategory];
    if (!stages || stages.length === 0) {
      res.status(400).json({ error: '无效的项目大类' });
      return;
    }

    const customCode = String(projectCode || '').trim();
    if (customCode) {
      const dupCode = db
        .prepare(`SELECT id FROM projects WHERE project_code = ?`)
        .get(customCode);
      if (dupCode) {
        res.status(400).json({ error: `项目唯一号「${customCode}」已存在，请更换唯一编号` });
        return;
      }
    }

    const leadEng = db
      .prepare(`SELECT * FROM engineers WHERE id = ?`)
      .get(Number(leadEngineerId)) as Record<string, any> | undefined;
    if (!leadEng) {
      res.status(400).json({ error: '主责工程师不存在' });
      return;
    }
    if (Number(leadEng.is_active ?? 1) === 0) {
      res.status(400).json({ error: `主责工程师「${leadEng.name}」账号已停用，无法担任新项目主责` });
      return;
    }

    // F01: 若主责工程师为跨业务 Core，立项前需先有借用审批（通常主责在本业务内；跨业务先立项后再借用或先选本业务主责）
    if (
      leadEng.resource_type === 'CORE' &&
      (leadEng.home_business || '').trim() !== String(customerBusiness).trim()
    ) {
      res.status(400).json({
        error: `拦截：主责工程师 ${leadEng.name} 为 Core 核心资源（归属：${leadEng.home_business}），跨业务担任项目主责须先完成借用审批`,
      });
      return;
    }

    const projCode = customCode || nextCode(isPresales ? 'PRE' : 'PRJ', 'projects', 'project_code');
    const teamCode = nextCode('GRP', 'projects', 'team_code');
    const today = getLocalDateStr();

    // 解析项目经理归属（支持管理员/调度岗立项时指定实际 PM；PM 角色禁止指定他人或伪造姓名）
    let resolvedPmUserId = req.user!.userId;
    let resolvedPmName = req.user!.displayName;
    if (pmUserId !== undefined && pmUserId !== null && String(pmUserId).trim() !== '') {
      if (req.user!.role === 'pm' && Number(pmUserId) !== Number(req.user!.userId)) {
        res.status(403).json({ error: '权限不足：PM 立项仅可归属本人，不可指定其他项目经理' });
        return;
      }
      const targetPm = db
        .prepare(`SELECT id, display_name, role, is_active FROM users WHERE id = ?`)
        .get(Number(pmUserId)) as
        | { id: number; display_name: string; role: string; is_active: number }
        | undefined;
      if (!targetPm || !targetPm.is_active || !['pm', 'admin'].includes(targetPm.role)) {
        res.status(400).json({ error: '所选负责项目经理无效或未启用（需为 PM 或管理员账号）' });
        return;
      }
      resolvedPmUserId = targetPm.id;
      resolvedPmName = targetPm.display_name;
    } else if (req.user!.role === 'dispatcher') {
      res.status(400).json({ error: '资源调度岗立项时必须明确指定负责项目经理（PM）' });
      return;
    } else if (req.user!.role !== 'pm' && pmName && String(pmName).trim()) {
      resolvedPmName = String(pmName).trim();
    }
    const resolvedPmUser = db
      .prepare(`SELECT id, display_name, role, engineer_id, is_active FROM users WHERE id = ?`)
      .get(resolvedPmUserId) as
      | { id: number; display_name: string; role: string; engineer_id: number | null; is_active: number }
      | undefined;
    let autoAddPmEng: Record<string, any> | null = null;
    if (
      Boolean(autoAddPmAsMember) &&
      resolvedPmUser?.engineer_id &&
      Number(resolvedPmUser.engineer_id) !== Number(leadEng.id)
    ) {
      const pmEng = db
        .prepare(`SELECT * FROM engineers WHERE id = ?`)
        .get(Number(resolvedPmUser.engineer_id)) as Record<string, any> | undefined;
      if (!pmEng || Number(pmEng.is_active ?? 1) === 0) {
        res.status(400).json({
          error: '负责 PM 关联的工程师档案已停用，无法自动加入项目组，请取消勾选“同步将负责 PM 加入项目组”',
        });
        return;
      }
      if (
        pmEng.resource_type === 'CORE' &&
        (pmEng.home_business || '').trim() !== String(customerBusiness).trim()
      ) {
        res.status(400).json({
          error: `拦截：负责 PM「${pmEng.name}」为 Core 核心资源（归属：${pmEng.home_business}），跨业务加入项目须立项后先完成「Core 借用审批单」；请取消勾选“同步将负责 PM 加入项目组”后先完成立项`,
        });
        return;
      }
      autoAddPmEng = pmEng;
    }
    const tplAgg = db
      .prepare(
        `SELECT COALESCE(SUM(standard_headcount), 0) as headcount,
                COALESCE(SUM(standard_hours), 0) as hours
         FROM role_templates WHERE template_category = ?`
      )
      .get(finalTemplateCategory) as { headcount: number; hours: number };
    const fallbackMeta =
      TEMPLATE_SUMMARY[finalTemplateCategory as TemplateCategory] || { headcount: 1, hours: 0 };
    const tplMeta = {
      headcount: Number(tplAgg?.headcount || 0) > 0 ? Number(tplAgg.headcount) : fallbackMeta.headcount,
      hours: Number(tplAgg?.hours || 0) > 0 ? Number(tplAgg.hours) : fallbackMeta.hours,
    };

    const customSumHeadcount = hasCustomDemands
      ? customDemands.reduce((s: number, d: any) => s + Number(d.demandHeadcount || 0), 0)
      : 0;
    const customSumHours = hasCustomDemands
      ? customDemands.reduce((s: number, d: any) => {
          const hc = Number(d.demandHeadcount || 1);
          const hrs =
            d.demandHours !== undefined
              ? Number(d.demandHours)
              : Number(d.perPersonHours || 0) * hc;
          return s + hrs;
        }, 0)
      : 0;
    const customRoles = hasCustomDemands
      ? Array.from(new Set(customDemands.map((d: any) => String(d.jobRole))))
      : [];

    if (baselineQuote !== undefined && (!Number.isFinite(Number(baselineQuote)) || Number(baselineQuote) < 0)) {
      res.status(400).json({ error: '基准报价必须为非负数字' });
      return;
    }
    if (budgetHours !== undefined && (!Number.isFinite(Number(budgetHours)) || Number(budgetHours) < 0)) {
      res.status(400).json({ error: '预算工时必须为非负数字' });
      return;
    }

    const finalBudgetHours =
      budgetHours !== undefined &&
      budgetHours !== '' &&
      Number.isFinite(Number(budgetHours)) &&
      Number(budgetHours) >= 0
        ? Number(budgetHours)
        : hasCustomDemands
        ? customSumHours
        : isPresales
        ? 40
        : tplMeta.hours;

    const resolvedOverviewRoles = hasCustomDemands
      ? customRoles
      : Array.isArray(overviewRoles)
      ? overviewRoles
      : [leadEng.job_role];
    if (!hasCustomDemands && !isPresales && applyTemplate !== false && finalTemplateCategory !== '自定义') {
      const tplRowCnt = (
        db
          .prepare(`SELECT COUNT(*) as cnt FROM role_templates WHERE template_category = ?`)
          .get(finalTemplateCategory) as { cnt: number }
      ).cnt;
      if (tplRowCnt === 0) {
        res.status(400).json({ error: `模板分类「${finalTemplateCategory}」不存在或未配置岗位需求明细` });
        return;
      }
    }
    const resolvedOverviewHeadcount = hasCustomDemands
      ? Math.max(1, customSumHeadcount)
      : overviewHeadcount !== undefined && String(overviewHeadcount).trim() !== ''
      ? Number(overviewHeadcount)
      : tplMeta.headcount;
    if (!Number.isFinite(resolvedOverviewHeadcount) || !Number.isInteger(resolvedOverviewHeadcount) || resolvedOverviewHeadcount < 1) {
      res.status(400).json({ error: '概览需求人数必须为大于等于 1 的整数' });
      return;
    }
    const resolvedOverviewLevel = overviewLevel
      ? normalizeExpLevel(overviewLevel)
      : leadEng.exp_level;
    if (!resolvedOverviewLevel) {
      res.status(400).json({ error: `无效的概览职级：${overviewLevel}` });
      return;
    }

    try {
      db.exec('BEGIN');
      const r = db
        .prepare(
          `INSERT INTO projects
            (project_code, name, customer_business, customer_name, department_name, product_name, bd_name, bu_name,
             project_category, project_type, template_category,
             current_stage, overview_roles, overview_headcount, overview_level,
             plan_start_date, plan_d3_date, budget_hours, template_hours, baseline_quote,
             lead_engineer_id, pm_user_id, pm_name, team_code, team_created_date, is_open_pool, is_presales, promoted_at, cycle_tag, importance_tag, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          projCode,
          String(name).trim(),
          String(customerBusiness).trim(),
          String(customerName || '').trim(),
          String(departmentName || '').trim(),
          String(productName || '').trim(),
          String(bdName || '').trim(),
          String(buName || '').trim(),
          projectCategory,
          finalProjectType,
          finalTemplateCategory,
          stages[0],
          JSON.stringify(resolvedOverviewRoles),
          resolvedOverviewHeadcount,
          resolvedOverviewLevel,
          planStartDate,
          planD3Date,
          finalBudgetHours,
          isPresales ? 0 : tplMeta.hours,
          isPresales ? 0 : Number(baselineQuote || 0),
          Number(leadEngineerId),
          resolvedPmUserId,
          resolvedPmName,
          teamCode,
          today,
          isOpenPool ? 1 : 0,
          isPresales ? 1 : 0,
          '',
          cycleTag,
          importanceTag,
          notes || ''
        );

      const projectId = Number(r.lastInsertRowid);

      // 初始化阶段链
      const stageStmt = db.prepare(
        `INSERT INTO project_stages
          (project_id, stage_order, stage_name, planned_hours, planned_cost, hours_ratio, cost_ratio, manual_hours_locked, entered_at, owner_name, stage_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      stages.forEach((st, idx) => {
        const alloc = allocMap.get(st);
        const presalesFallbackH = isPresales && allocMap.size === 0 && idx === 0 ? finalBudgetHours : 0;
        const presalesFallbackRatio = isPresales && allocMap.size === 0 && idx === 0 ? 100 : 0;
        stageStmt.run(
          projectId,
          idx + 1,
          st,
          isDirectStageMode && alloc ? alloc.plannedHours : presalesFallbackH,
          isDirectStageMode && alloc ? alloc.plannedCost : 0,
          alloc ? alloc.hoursRatio : presalesFallbackRatio,
          alloc ? alloc.costRatio : presalesFallbackRatio,
          isDirectStageMode && alloc ? 1 : 0,
          idx === 0 ? today : '',
          leadEng.name,
          idx === 0 ? '进行中' : '未开始'
        );
      });

      // 立项同步建组：自动将主责工程师写入项目组成员表
      const memCode = nextCode('MEM', 'project_members', 'member_code');
      const memRes = db.prepare(
        `INSERT INTO project_members
          (member_code, project_id, engineer_id, member_role, assigned_job_role, exp_level, join_date, member_status, change_reason)
         VALUES (?, ?, ?, '主责工程师', ?, ?, ?, '在组', '项目立项同步建组')`
      ).run(
        memCode,
        projectId,
        leadEng.id,
        leadEng.job_role,
        leadEng.exp_level,
        today
      );
      const leadMemberId = Number(memRes.lastInsertRowid);

      if (hasCustomDemands) {
        const insDem = db.prepare(
          `INSERT INTO project_role_demands
            (project_id, stage_name, job_role, exp_level, demand_headcount, demand_hours, series, is_key_role, fulfill_status)
           VALUES (?, '全周期', ?, ?, ?, ?, ?, ?, '待到位')`
        );
        for (const d of customDemands) {
          const hc = Number(d.demandHeadcount || 1);
          const hrs =
            d.demandHours !== undefined
              ? Number(d.demandHours)
              : Number(d.perPersonHours || 0) * hc;
          const jRole = String(d.jobRole).trim();
          const normLvl = normalizeExpLevel(d.expLevel) || String(d.expLevel).trim();
          const sTag = getRoleSeries(jRole);
          const isKey =
            d.isKeyRole !== undefined ? (d.isKeyRole ? 1 : 0) : isDefaultKeyRole(jRole, normLvl) ? 1 : 0;
          insDem.run(projectId, jRole, normLvl, hc, hrs, sTag, isKey);
        }
        if (!isDirectStageMode) {
          syncProjectStageDemandHours(projectId, { forceZeroUnallocated: true });
          syncProjectOverviewFromDemands(projectId);
          syncProjectTotalBudgetFromStages(projectId);
        } else {
          syncProjectTotalBudgetFromStages(projectId);
        }
      } else if (!isPresales && applyTemplate !== false && finalTemplateCategory !== '自定义') {
        applyTemplateToProjectInternal(projectId, finalTemplateCategory, isDirectStageMode);
        syncProjectTotalBudgetFromStages(projectId);
      } else if (isDirectStageMode) {
        syncProjectTotalBudgetFromStages(projectId);
      }

      // 自动为主责工程师匹配一条最吻合的岗位需求槽位
      const createdDemands = db
        .prepare(`SELECT id, job_role, exp_level, demand_headcount FROM project_role_demands WHERE project_id = ? ORDER BY id ASC`)
        .all(projectId) as { id: number; job_role: string; exp_level: string; demand_headcount: number }[];
      const demandAssignedCount = new Map<number, number>();
      const matchedLeadDem =
        createdDemands.find(
          (d) => d.job_role === leadEng.job_role && d.exp_level === leadEng.exp_level
        ) || createdDemands.find((d) => d.job_role === leadEng.job_role);
      if (matchedLeadDem) {
        db.prepare(`UPDATE project_members SET demand_id = ? WHERE id = ?`).run(
          matchedLeadDem.id,
          leadMemberId
        );
        demandAssignedCount.set(matchedLeadDem.id, 1);
      }

      let pmAutoAdded = false;
      if (autoAddPmEng) {
        const pmMemCode = nextCode('MEM', 'project_members', 'member_code');
        const hasCapacity = (d: { id: number; demand_headcount: number }) =>
          (demandAssignedCount.get(d.id) || 0) < Math.max(1, Number(d.demand_headcount || 1));
        const matchedPmDem =
          createdDemands.find(
            (d) =>
              hasCapacity(d) &&
              d.job_role === autoAddPmEng!.job_role &&
              d.exp_level === autoAddPmEng!.exp_level
          ) ||
          createdDemands.find(
            (d) => hasCapacity(d) && d.job_role === autoAddPmEng!.job_role
          );
        db.prepare(
          `INSERT INTO project_members
            (member_code, project_id, engineer_id, member_role, assigned_job_role, exp_level, demand_id, join_date, member_status, change_reason)
           VALUES (?, ?, ?, '一般成员', ?, ?, ?, ?, '在组', '项目立项同步将负责 PM（兼工程师）加入项目组')`
        ).run(
          pmMemCode,
          projectId,
          autoAddPmEng.id,
          autoAddPmEng.job_role,
          autoAddPmEng.exp_level,
          matchedPmDem ? matchedPmDem.id : null,
          today
        );
        if (matchedPmDem) {
          demandAssignedCount.set(matchedPmDem.id, (demandAssignedCount.get(matchedPmDem.id) || 0) + 1);
        }
        pmAutoAdded = true;
      }

      const updDemandFulfill = db.prepare(`UPDATE project_role_demands SET fulfill_status = ? WHERE id = ?`);
      for (const d of createdDemands) {
        const cnt = demandAssignedCount.get(d.id) || 0;
        if (cnt > 0) {
          const nextFulfill = cnt >= Math.max(1, Number(d.demand_headcount || 1)) ? '已到位' : '部分到位';
          updDemandFulfill.run(nextFulfill, d.id);
        }
      }

      writeAuditLog({
        module: '项目立项',
        action: isPresales ? '售前立项并同步建组' : '立项并同步建组',
        targetCode: projCode,
        detail: `${isPresales ? '新建售前项目' : '新建项目'} ${name}（项目组 ${teamCode}，主责：${leadEng.name}${pmAutoAdded && autoAddPmEng ? `，同步入组 PM：${autoAddPmEng.name}` : ''}，预算 ${finalBudgetHours}h）`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });

      db.exec('COMMIT');
      res.status(201).json({
        id: projectId,
        projectCode: projCode,
        teamCode,
        isPresales,
        pmAutoAdded,
      });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '项目立项失败（项目名称可能重复）' });
    }
  }
);

projectsAndDispatchRouter.patch(
  '/projects/:id',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, existing, res)) return;

    const {
      status,
      isOpenPool,
      actualAcceptDate,
      acceptScore,
      planD3Date,
      budgetHours,
      baselineQuote,
      cbbMaterialAmount,
      totalMaterialAmount,
      pmUserId,
      leadEngineerId,
      cycleTag,
      importanceTag,
      customerName,
      departmentName,
      productName,
      bdName,
      buName,
      notes,
    } = req.body || {};

    if (cycleTag !== undefined && !(PROJECT_CYCLE_TAGS as readonly string[]).includes(String(cycleTag))) {
      res.status(400).json({ error: `无效的周期标记：${cycleTag}` });
      return;
    }
    if (importanceTag !== undefined && !(PROJECT_IMPORTANCE_TAGS as readonly string[]).includes(String(importanceTag))) {
      res.status(400).json({ error: `无效的重要度标记：${importanceTag}` });
      return;
    }

    if (status !== undefined && !['进行中', '暂停', '已验收', '归档', '已终止'].includes(String(status))) {
      res.status(400).json({ error: `无效的项目状态：${status}` });
      return;
    }
    if (status === '已终止' && existing.status !== '已终止') {
      res.status(400).json({
        error: '请使用「一键中止」功能执行项目中止，以确保自动收口派工、退出成员并释放周容量',
      });
      return;
    }
    if (existing.status === '已终止') {
      res.status(400).json({ error: '已终止项目不可修改配置，请先使用「重新启动」功能恢复' });
      return;
    }
    if (existing.status === '归档') {
      res.status(400).json({ error: '已归档项目为终态档案，不可再修改配置或恢复活动状态' });
      return;
    }
    if (actualAcceptDate !== undefined && String(actualAcceptDate).trim() !== '' && !isValidIsoDate(String(actualAcceptDate))) {
      res.status(400).json({ error: `无效的实际验收日期：${actualAcceptDate}` });
      return;
    }
    const nextPlanD3Date =
      planD3Date !== undefined ? String(planD3Date || '').trim() : String(existing.plan_d3_date || '');
    if (planD3Date !== undefined) {
      if (!nextPlanD3Date || !isValidIsoDate(nextPlanD3Date)) {
        res.status(400).json({ error: `无效的计划交付日（D3）：${planD3Date}` });
        return;
      }
      if (existing.plan_start_date && nextPlanD3Date < String(existing.plan_start_date)) {
        res.status(400).json({ error: '计划交付日（D3）不能早于项目计划启动日' });
        return;
      }
      const conflictStage = db
        .prepare(
          `SELECT stage_name, plan_end_date FROM project_stages
           WHERE project_id = ? AND plan_end_date != '' AND plan_end_date > ?
           ORDER BY stage_order ASC LIMIT 1`
        )
        .get(id, nextPlanD3Date) as { stage_name: string; plan_end_date: string } | undefined;
      if (conflictStage) {
        res.status(400).json({
          error: `阶段「${conflictStage.stage_name}」结束日（${conflictStage.plan_end_date}）晚于目标 D3（${nextPlanD3Date}），请先调整该阶段排期`,
        });
        return;
      }
    }
    if (acceptScore !== undefined && acceptScore !== null && String(acceptScore).trim() !== '') {
      const sc = Number(acceptScore);
      if (!Number.isFinite(sc) || sc < 1 || sc > 10) {
        res.status(400).json({ error: '客户验收评分必须在 1 ~ 10 之间' });
        return;
      }
    }
    const parsedNumericFields: Record<string, number | undefined> = {};
    for (const [key, label, val] of [
      ['budgetHours', '预算工时', budgetHours],
      ['baselineQuote', '基准报价', baselineQuote],
      ['cbbMaterialAmount', 'CBB物料金额', cbbMaterialAmount],
      ['totalMaterialAmount', '总物料金额', totalMaterialAmount],
    ] as const) {
      if (val !== undefined) {
        const parsed = parseStrictNonNegNumber(val);
        if (parsed === null) {
          res.status(400).json({ error: `${label}必须为非负数字（不可为空）` });
          return;
        }
        parsedNumericFields[key] = parsed;
      }
    }

    const nextStatus = status ?? existing.status;
    const nextActualAcceptDate =
      actualAcceptDate !== undefined ? actualAcceptDate : existing.actual_accept_date;
    const nextAcceptScore =
      acceptScore !== undefined
        ? acceptScore === null || String(acceptScore).trim() === ''
          ? null
          : Number(acceptScore)
        : existing.accept_score;
    const nextBudgetHours =
      parsedNumericFields.budgetHours !== undefined
        ? parsedNumericFields.budgetHours
        : Number(existing.budget_hours || 0);
    const nextBaselineQuote =
      parsedNumericFields.baselineQuote !== undefined
        ? parsedNumericFields.baselineQuote
        : Number(existing.baseline_quote || 0);
    const nextCbb =
      parsedNumericFields.cbbMaterialAmount !== undefined
        ? parsedNumericFields.cbbMaterialAmount
        : Number(existing.cbb_material_amount || 0);
    const nextTotalMat =
      parsedNumericFields.totalMaterialAmount !== undefined
        ? parsedNumericFields.totalMaterialAmount
        : Number(existing.total_material_amount || 0);
    const nextIsOpenPool =
      nextStatus !== '进行中'
        ? 0
        : isOpenPool !== undefined
        ? isOpenPool
          ? 1
          : 0
        : existing.is_open_pool;

    if (Number(existing.is_presales || 0) === 1) {
      if (['已验收', '归档'].includes(nextStatus)) {
        res.status(400).json({ error: '售前项目不可直接验收或归档，请先「转为正式项目」或执行「一键中止」' });
        return;
      }
      if (String(nextActualAcceptDate || '').trim() !== '' || nextAcceptScore !== null) {
        res.status(400).json({ error: '售前项目不可填写实际验收日期或验收评分，请先「转为正式项目」' });
        return;
      }
      if (nextBaselineQuote > 0 || nextCbb > 0 || nextTotalMat > 0) {
        res.status(400).json({ error: '售前项目不可填写基准报价或物料/CBB金额，请先「转为正式项目」' });
        return;
      }
    }
    if (nextStatus === '已验收' && !String(nextActualAcceptDate || '').trim()) {
      res.status(400).json({ error: '项目状态设为「已验收」时必须填写实际验收日期（actualAcceptDate）' });
      return;
    }
    if (nextCbb > nextTotalMat) {
      res.status(400).json({ error: 'CBB 复用物料金额不可大于总物料金额' });
      return;
    }
    if (nextStatus === '归档' && existing.status !== '归档') {
      const pendingGuard = getProjectPendingTimesheetGuardError(id);
      if (pendingGuard) {
        res.status(400).json({ error: pendingGuard });
        return;
      }
    }

    let nextPmUserId = existing.pm_user_id;
    let nextPmName = existing.pm_name;
    let pmChangedNote = '';
    if (
      pmUserId !== undefined &&
      pmUserId !== null &&
      String(pmUserId).trim() !== '' &&
      Number(pmUserId) !== Number(existing.pm_user_id)
    ) {
      const targetPm = db
        .prepare(`SELECT id, display_name, role, is_active FROM users WHERE id = ?`)
        .get(Number(pmUserId)) as
        | { id: number; display_name: string; role: string; is_active: number }
        | undefined;
      if (!targetPm || !targetPm.is_active || !['pm', 'admin'].includes(targetPm.role)) {
        res.status(400).json({ error: '所选项目经理无效或未启用（需为 PM 或管理员账号）' });
        return;
      }
      nextPmUserId = targetPm.id;
      nextPmName = targetPm.display_name;
      pmChangedNote = `，PM 移交：${existing.pm_name} -> ${nextPmName}`;
    }

    let nextLeadEngId = existing.lead_engineer_id;
    let leadChangedEng: Record<string, any> | null = null;
    let leadBorrowInfo: { required: boolean; borrowId?: number; approvalCode?: string } = { required: false };
    if (leadEngineerId !== undefined) {
      if (leadEngineerId === null || String(leadEngineerId).trim() === '') {
        res.status(400).json({ error: '项目主责工程师不能为空' });
        return;
      }
      const targetLead = db
        .prepare(`SELECT * FROM engineers WHERE id = ?`)
        .get(Number(leadEngineerId)) as Record<string, any> | undefined;
      if (!targetLead || Number(targetLead.is_active ?? 1) === 0) {
        res.status(400).json({ error: '所选项目主责工程师无效或已停用' });
        return;
      }
      if (Number(targetLead.id) !== Number(existing.lead_engineer_id)) {
        if (['暂停', '已终止', '归档'].includes(nextStatus)) {
          res.status(400).json({
            error: `项目当前/目标状态为「${nextStatus}」，不可移交主责工程师（防止向非活跃项目重新写入在组成员）`,
          });
          return;
        }
        try {
          leadBorrowInfo = requireApprovedCoreBorrow(targetLead.id, id);
        } catch (err: any) {
          res.status(400).json({ error: err?.message || '跨业务 Core 主责工程师尚未完成借用审批' });
          return;
        }
        leadChangedEng = targetLead;
      }
      nextLeadEngId = targetLead.id;
    }

    const isArchivingNow = nextStatus === '归档' && existing.status !== '归档';
    const isResumingFromPause = existing.status === '暂停' && nextStatus === '进行中';
    let archiveAffectedPairs: { engineerId: number; weekCode: string }[] = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `UPDATE projects
         SET status = ?, is_open_pool = ?, actual_accept_date = ?, accept_score = ?, plan_d3_date = ?,
             budget_hours = ?, baseline_quote = ?, cbb_material_amount = ?, total_material_amount = ?,
             pm_user_id = ?, pm_name = ?, lead_engineer_id = ?, cycle_tag = ?, importance_tag = ?,
             customer_name = ?, department_name = ?, product_name = ?, bd_name = ?, bu_name = ?,
             notes = ?
         WHERE id = ?`
      ).run(
        nextStatus,
        nextIsOpenPool,
        nextActualAcceptDate,
        nextAcceptScore,
        nextPlanD3Date,
        nextBudgetHours,
        nextBaselineQuote,
        nextCbb,
        nextTotalMat,
        nextPmUserId,
        nextPmName,
        nextLeadEngId,
        cycleTag !== undefined ? String(cycleTag) : existing.cycle_tag || '标准',
        importanceTag !== undefined ? String(importanceTag) : existing.importance_tag || '标准',
        customerName !== undefined ? String(customerName).trim() : existing.customer_name || '',
        departmentName !== undefined ? String(departmentName).trim() : existing.department_name || '',
        productName !== undefined ? String(productName).trim() : existing.product_name || '',
        bdName !== undefined ? String(bdName).trim() : existing.bd_name || '',
        buName !== undefined ? String(buName).trim() : existing.bu_name || '',
        notes ?? existing.notes,
        id
      );
      if (parsedNumericFields.budgetHours !== undefined && Math.abs(nextBudgetHours - Number(existing.budget_hours || 0)) > 1e-6) {
        const projStages = db
          .prepare(`SELECT id, stage_status, planned_hours, hours_ratio, manual_hours_locked FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`)
          .all(id) as { id: number; stage_status: string; planned_hours: number; hours_ratio: number; manual_hours_locked: number }[];
        if (projStages.length > 0) {
          const fixedH = projStages
            .filter((s) => s.stage_status === '已完成' || Number(s.manual_hours_locked || 0) === 1)
            .reduce((acc, s) => acc + Math.max(0, Number(s.planned_hours || 0)), 0);
          const unlocked = projStages.filter(
            (s) => s.stage_status !== '已完成' && Number(s.manual_hours_locked || 0) !== 1
          );
          if (nextBudgetHours < fixedH - 0.01) {
            db.exec('ROLLBACK');
            res.status(400).json({ error: `项目总预算工时 (${nextBudgetHours}h) 不可低于已完成/锁定阶段合计 (${fixedH}h)` });
            return;
          }
          if (unlocked.length === 0 && Math.abs(nextBudgetHours - fixedH) > 0.01) {
            db.exec('ROLLBACK');
            res.status(400).json({ error: `全部阶段均已完成或锁定，项目总预算工时须等于各阶段合计 (${fixedH}h)` });
            return;
          }
          if (unlocked.length > 0) {
            const remBudget = Math.max(0, nextBudgetHours - fixedH);
            const sumRatio = unlocked.reduce((acc, s) => acc + Math.max(0, Number(s.hours_ratio || 0)), 0);
            const updSt = db.prepare(`UPDATE project_stages SET planned_hours = ? WHERE id = ?`);
            const nextHoursByStage = new Map<number, number>();
            for (const s of projStages) {
              nextHoursByStage.set(s.id, Math.max(0, Number(s.planned_hours || 0)));
            }
            unlocked.forEach((s, idx) => {
              const h =
                sumRatio > 0
                  ? Math.round(((remBudget * Math.max(0, Number(s.hours_ratio || 0))) / sumRatio) * 10) / 10
                  : idx === 0
                  ? Math.round(remBudget * 10) / 10
                  : 0;
              updSt.run(h, s.id);
              nextHoursByStage.set(s.id, h);
            });
            const sumAllH = Array.from(nextHoursByStage.values()).reduce((a, b) => a + b, 0);
            if (sumAllH > 0) {
              const updHr = db.prepare(`UPDATE project_stages SET hours_ratio = ? WHERE id = ?`);
              for (const s of projStages) {
                const sh = nextHoursByStage.get(s.id) || 0;
                updHr.run(Math.round((sh / sumAllH) * 1000) / 10, s.id);
              }
            }
            syncStagePlannedCostsFromHours(id, { preserveLocked: true });
          }
        }
      }
      if (Number(existing.is_open_pool || 0) === 1 && Number(nextIsOpenPool || 0) === 0 && !isArchivingNow) {
        db.prepare(
          `UPDATE project_claims
           SET status = '已拒绝', reviewer_name = ?, review_comment = '项目关闭开放池或暂停自动关闭', reviewed_at = ?
           WHERE project_id = ? AND status = '待确认'`
        ).run(req.user!.displayName, getLocalDateTimeStr(), id);
      }
      if (leadChangedEng) {
        const leadInTeam = db
          .prepare(
            `SELECT id, member_status, member_role, demand_id FROM project_members
             WHERE project_id = ? AND engineer_id = ?
             ORDER BY CASE WHEN member_status = '在组' THEN 0 ELSE 1 END, id DESC LIMIT 1`
          )
          .get(id, leadChangedEng.id) as { id: number; member_status: string; member_role: string; demand_id: number | null } | undefined;
        if (leadInTeam) {
          if (leadInTeam.member_status !== '在组') {
            const memCode = nextCode('MEM', 'project_members', 'member_code');
            db.prepare(
              `INSERT INTO project_members (member_code, project_id, engineer_id, member_role, assigned_job_role, exp_level, join_date, member_status, borrow_request_id, demand_id, estimated_hours, change_reason)
               SELECT ?, project_id, engineer_id, '主责工程师', assigned_job_role, exp_level, ?, '在组', COALESCE(?, borrow_request_id), demand_id, estimated_hours, '变更项目主责工程师自动入组'
               FROM project_members WHERE id = ?`
            ).run(memCode, getLocalDateStr(), leadBorrowInfo.borrowId || null, leadInTeam.id);
            if (leadInTeam.demand_id) {
              const demRow = db
                .prepare(`SELECT id, demand_headcount FROM project_role_demands WHERE id = ?`)
                .get(leadInTeam.demand_id) as { id: number; demand_headcount: number } | undefined;
              if (demRow) {
                const inCnt = (
                  db
                    .prepare(
                      `SELECT COUNT(*) as c FROM project_members WHERE project_id = ? AND demand_id = ? AND member_status = '在组'`
                    )
                    .get(id, demRow.id) as { c: number }
                ).c;
                const nextFulfill = inCnt >= demRow.demand_headcount ? '已到位' : inCnt > 0 ? '部分到位' : '待到位';
                db.prepare(`UPDATE project_role_demands SET fulfill_status = ? WHERE id = ?`).run(nextFulfill, demRow.id);
              }
            }
          } else if (leadInTeam.member_role !== '主责工程师') {
            db.prepare(
              `UPDATE project_members
               SET member_role = '主责工程师',
                   borrow_request_id = COALESCE(?, borrow_request_id),
                   change_reason = '变更项目主责工程师自动升任'
               WHERE id = ?`
            ).run(leadBorrowInfo.borrowId || null, leadInTeam.id);
          }
        } else {
          db.prepare(
            `INSERT INTO project_members (member_code, project_id, engineer_id, member_role, assigned_job_role, exp_level, join_date, member_status, borrow_request_id, change_reason)
             VALUES (?, ?, ?, '主责工程师', ?, ?, ?, '在组', ?, '变更项目主责工程师自动入组')`
          ).run(
            nextCode('MEM', 'project_members', 'member_code'),
            id,
            leadChangedEng.id,
            leadChangedEng.job_role,
            leadChangedEng.exp_level,
            getLocalDateStr(),
            leadBorrowInfo.borrowId || null
          );
        }
        if (leadBorrowInfo.required && leadBorrowInfo.approvalCode) {
          db.prepare(
            `UPDATE projects SET core_borrowed = 1, borrow_approval_code = CASE WHEN borrow_approval_code = '' THEN ? ELSE borrow_approval_code END WHERE id = ?`
          ).run(leadBorrowInfo.approvalCode, id);
        }
      }
      if (isResumingFromPause) {
        db.prepare(
          `UPDATE project_stages SET entered_at = ? WHERE project_id = ? AND stage_name = ? AND stage_status = '进行中'`
        ).run(getLocalDateStr(), id, existing.current_stage);
      }
      if (isArchivingNow) {
        archiveAffectedPairs = closeProjectResourcesOnArchiveInTx(id, getLocalDateStr(), req.user!.role);
        db.prepare(`UPDATE projects SET core_borrowed = 0 WHERE id = ?`).run(id);
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
    for (const pair of archiveAffectedPairs) {
      syncEngineerWeekOverDispatchStatus(pair.engineerId, pair.weekCode);
    }

    writeAuditLog({
      module: '项目管理',
      action: '更新项目信息',
      targetCode: existing.project_code,
      detail: `更新项目 ${existing.name} 状态/验收/物料信息${pmChangedNote}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

projectsAndDispatchRouter.post(
  '/projects/:id/terminate',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const id = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      res.status(400).json({ error: '请填写中止/关闭原因（如：售前未中标、客户暂停）' });
      return;
    }
    const existing = db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, existing, res)) return;
    if (!['进行中', '暂停'].includes(existing.status)) {
      res.status(400).json({ error: `项目当前状态为「${existing.status}」，仅「进行中」或「暂停」项目可执行中止` });
      return;
    }

    const today = getLocalDateStr();
    const affectedWeeks = new Set<string>();
    let revokedDispatches = 0;
    let settledDispatches = 0;
    let exitedMembers = 0;

    db.exec('BEGIN');
    try {
      // 若存在跨越已锁月份的待审批报工，拒绝直接终止项目（防止锁月+终态双锁导致次月月结死锁）
      const pendingProjTs = db
        .prepare(`SELECT id, engineer_id, work_date, report_cycle_type, week_code FROM timesheets WHERE project_id = ? AND status = '待审'`)
        .all(id) as { id: number; engineer_id: number; work_date: string; report_cycle_type?: string; week_code?: string }[];
      for (const pts of pendingProjTs) {
        const tsMonths =
          String(pts.report_cycle_type || '每日报工') === '每周报工' && isValidWeekCode(normalizeWeekCode(pts.week_code || ''))
            ? Array.from(new Set(getIsoWeekDays(normalizeWeekCode(pts.week_code || '')).slice(0, 5).map((d) => d.slice(0, 7))))
            : [String(pts.work_date || '').trim().slice(0, 7)].filter((m) => /^\d{4}-\d{2}$/.test(m));
        if (getLockedMonthForEngineerMonths(pts.engineer_id, tsMonths, req.user!.role)) {
          db.exec('ROLLBACK');
          res.status(400).json({ error: '该项目存在涉及已锁月份的待审批报工单，请先审批或驳回后再终止项目' });
          return;
        }
      }
      for (const pts of pendingProjTs) {
        db.prepare(`UPDATE timesheets SET status = '驳回', reject_reason = ? WHERE id = ?`).run(
          `项目中止自动驳回：${reason}`,
          pts.id
        );
      }

      const allNonRevokedDispatches = db
        .prepare(
          `SELECT * FROM dispatches
           WHERE project_id = ? AND dispatch_status != '已撤销'`
        )
        .all(id) as Record<string, any>[];

      for (const disp of allNonRevokedDispatches) {
        if (getLockedMonthForEngineerMonths(disp.engineer_id, extractDispatchMonths(disp), req.user!.role)) {
          continue;
        }
        if (!['已完成', '已撤销', '已顺延'].includes(disp.dispatch_status)) {
          const repAgg = db
            .prepare(
              `SELECT COALESCE(SUM(hours), 0) as cum FROM timesheets WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status != '驳回'`
            )
            .get(disp.id) as { cum: number };
          const cumReported = Number((repAgg?.cum || 0).toFixed(2));
          if (cumReported > 0) {
            db.prepare(
              `UPDATE dispatches
               SET dispatch_hours = ?, dispatch_status = '已完成', is_auto_settled = 1, coord_status = '无需协调',
                   coord_note = ?, revision_flag = '异常修订', revision_reason = ?
               WHERE id = ?`
            ).run(
              cumReported,
              `项目中止自动收口已报工时 ${cumReported}h`,
              `项目中止收口：${reason}`,
              disp.id
            );
            settledDispatches++;
          } else {
            db.prepare(
              `UPDATE dispatches
               SET dispatch_status = '已撤销', coord_status = '无需协调',
                   coord_note = '项目中止自动撤销', revision_flag = '异常修订', revision_reason = ?
               WHERE id = ?`
            ).run(`项目中止撤销：${reason}`, disp.id);
            revokedDispatches++;
          }
        } else if (disp.dispatch_status === '已完成' && Number(disp.is_auto_settled || 0) === 1) {
          const rAgg = db
            .prepare(
              `SELECT COALESCE(SUM(CASE WHEN status != '驳回' THEN hours ELSE 0 END), 0) as cum
               FROM timesheets WHERE dispatch_id = ? AND work_category = '项目有效工时'`
            )
            .get(disp.id) as { cum: number };
          const remCum = Number((rAgg?.cum || 0).toFixed(2));
          if (remCum === 0) {
            db.prepare(
              `UPDATE dispatches SET dispatch_status = '已撤销', coord_note = '项目中止驳回待审后自动撤销' WHERE id = ?`
            ).run(disp.id);
          } else if (remCum > 0 && remCum < Number(disp.dispatch_hours || 0) - 1e-6) {
            db.prepare(`UPDATE dispatches SET dispatch_hours = ? WHERE id = ?`).run(remCum, disp.id);
          }
        }
        affectedWeeks.add(`${disp.engineer_id}:${normalizeWeekCode(disp.week_code)}`);
      }

      const memRes = db
        .prepare(
          `UPDATE project_members
           SET member_status = '已退出', exit_date = ?, change_reason = ?
           WHERE project_id = ? AND member_status = '在组'`
        )
        .run(today, `项目中止自动退出：${reason}`, id);
      exitedMembers = Number(memRes.changes || 0);

      db.prepare(
        `UPDATE project_claims SET status = '已拒绝' WHERE project_id = ? AND status = '待确认'`
      ).run(id);

      db.prepare(
        `UPDATE borrow_requests SET status = '驳回', approval_comment = ? WHERE to_project_id = ? AND status = '待批'`
      ).run(`项目中止自动驳回：${reason}`, id);
      db.prepare(
        `UPDATE borrow_requests
         SET status = '已归还',
             actual_return_date = ?,
             approval_comment = CASE WHEN approval_comment != '' THEN approval_comment || '；项目中止自动归还' ELSE '项目中止自动归还' END
         WHERE to_project_id = ? AND status = '通过'`
      ).run(today, id);

      const newNotes = [existing.notes, `[中止 ${today}] ${reason}`].filter(Boolean).join('\n');
      db.prepare(
        `UPDATE projects SET status = '已终止', is_open_pool = 0, core_borrowed = 0, notes = ? WHERE id = ?`
      ).run(newNotes, id);

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }


    for (const key of affectedWeeks) {
      const [engIdStr, weekCode] = key.split(':');
      syncEngineerWeekOverDispatchStatus(Number(engIdStr), weekCode);
    }

    writeAuditLog({
      module: '项目与项目组',
      action: '一键中止关闭项目',
      targetCode: existing.project_code,
      detail: `中止项目 ${existing.name}（原因：${reason}），撤销派工 ${revokedDispatches} 条、收口派工 ${settledDispatches} 条、退出成员 ${exitedMembers} 人`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });

    res.json({ ok: true, revokedDispatches, settledDispatches, exitedMembers });
  }
);

projectsAndDispatchRouter.post(
  '/projects/:id/restart',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const id = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim();
    const restoreMembers = req.body?.restoreMembers !== false;
    const newPlanD3Date = String(req.body?.newPlanD3Date || '').trim();
    if (!reason) {
      res.status(400).json({ error: '请填写项目重新启动原因' });
      return;
    }
    const existing = db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, existing, res)) return;
    if (!['已终止', '暂停'].includes(existing.status)) {
      res.status(400).json({ error: '仅支持对「已终止」或「暂停」状态的项目执行重新启动' });
      return;
    }
    if (newPlanD3Date) {
      if (!isValidIsoDate(newPlanD3Date)) {
        res.status(400).json({ error: `无效的新计划交付日：${newPlanD3Date}` });
        return;
      }
      if (existing.plan_start_date && newPlanD3Date < String(existing.plan_start_date)) {
        res.status(400).json({ error: '新计划交付日（D3）不能早于项目计划启动日' });
        return;
      }
      const conflictStage = db
        .prepare(
          `SELECT stage_name, plan_end_date FROM project_stages
           WHERE project_id = ? AND plan_end_date != '' AND plan_end_date > ?
           ORDER BY stage_order ASC LIMIT 1`
        )
        .get(id, newPlanD3Date) as { stage_name: string; plan_end_date: string } | undefined;
      if (conflictStage) {
        res.status(400).json({
          error: `阶段「${conflictStage.stage_name}」结束日（${conflictStage.plan_end_date}）晚于新 D3（${newPlanD3Date}），请先调整该阶段排期`,
        });
        return;
      }
    }

    if (existing.lead_engineer_id) {
      const leadRow = db
        .prepare(`SELECT id, name, is_active FROM engineers WHERE id = ?`)
        .get(existing.lead_engineer_id) as { id: number; name: string; is_active?: number } | undefined;
      if (!leadRow || Number(leadRow.is_active ?? 1) === 0) {
        res.status(400).json({
          error: `原主责工程师「${leadRow?.name || existing.lead_engineer_id}」档案已停用，不可直接重启，请先联系管理员调整主责人`,
        });
        return;
      }
    }
    const today = getLocalDateStr();
    let restoredMembers = 0;
    const skippedCoreMembers: string[] = [];

    db.exec('BEGIN');
    try {
      const nextD3 = newPlanD3Date || existing.plan_d3_date;
      const newNotes = [existing.notes, `[重启 ${today}] ${reason}`].filter(Boolean).join('\n');
      db.prepare(
        `UPDATE projects SET status = '进行中', plan_d3_date = ?, notes = ? WHERE id = ?`
      ).run(nextD3, newNotes, id);

      db.prepare(
        `UPDATE project_stages SET entered_at = ? WHERE project_id = ? AND stage_name = ?`
      ).run(today, id, existing.current_stage);

      if (restoreMembers) {
        const exitedRows = db
          .prepare(
            `SELECT pm.*, e.name as eng_name, e.resource_type, e.home_business
             FROM project_members pm
             JOIN engineers e ON e.id = pm.engineer_id
             WHERE pm.project_id = ? AND pm.member_status = '已退出'
               AND COALESCE(e.is_active, 1) = 1
               AND (pm.change_reason LIKE '项目中止自动退出%' OR pm.change_reason LIKE '主计划中止自动退出%')
             ORDER BY pm.id DESC`
          )
          .all(id) as Record<string, any>[];

        const seenEngIds = new Set<number>();
        for (const m of exitedRows) {
          if (seenEngIds.has(m.engineer_id)) continue;
          seenEngIds.add(m.engineer_id);
          const alreadyActive = db
            .prepare(
              `SELECT id FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
            )
            .get(id, m.engineer_id);
          if (alreadyActive) continue;
          const isCrossCore =
            m.resource_type === 'CORE' &&
            String(m.home_business || '').trim() !== String(existing.customer_business || '').trim();
          let brwIdToWrite: number | null = m.borrow_request_id ?? null;
          if (isCrossCore) {
            const approvedBrw = db
              .prepare(
                `SELECT id FROM borrow_requests
                 WHERE engineer_id = ? AND to_project_id = ? AND status = '通过'
                 ORDER BY id DESC LIMIT 1`
              )
              .get(m.engineer_id, id) as { id: number } | undefined;
            if (!approvedBrw) {
              skippedCoreMembers.push(m.eng_name);
              continue;
            }
            brwIdToWrite = approvedBrw.id;
          }
          const memCode = nextCode('MEM', 'project_members', 'member_code');
          db.prepare(
            `INSERT INTO project_members
               (member_code, project_id, engineer_id, member_role, assigned_job_role, exp_level, join_date, exit_date, member_status, borrow_request_id, demand_id, estimated_hours, change_reason)
             SELECT ?, project_id, engineer_id, member_role, assigned_job_role, exp_level, ?, '', '在组', ?, demand_id, estimated_hours, ?
             FROM project_members WHERE id = ?`
          ).run(memCode, getLocalDateStr(), brwIdToWrite, `项目重启自动恢复入组：${reason}`, m.id);
          restoredMembers++;
        }
      }
      refreshProjectCoreBorrowed(id);
      recalcAllProjectDemandFulfillStatuses(id);

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }


    const restartAffectedDisps = db
      .prepare(
        `SELECT DISTINCT engineer_id, week_code FROM dispatches
         WHERE project_id = ? AND dispatch_status != '已撤销'`
      )
      .all(id) as { engineer_id: number; week_code: string }[];
    for (const d of restartAffectedDisps) {
      const nw = normalizeWeekCode(d.week_code);
      if (isValidWeekCode(nw)) {
        syncEngineerWeekOverDispatchStatus(Number(d.engineer_id), nw);
      }
    }

    writeAuditLog({
      module: '项目与项目组',
      action: '重新启动项目',
      targetCode: existing.project_code,
      detail: `重启项目 ${existing.name}（原因：${reason}），恢复成员 ${restoredMembers} 人${skippedCoreMembers.length ? `，需重批跨业务Core：${skippedCoreMembers.join('、')}` : ''}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });

    res.json({ ok: true, restoredMembers, skippedCoreMembers });
  }
);

projectsAndDispatchRouter.post(
  '/projects/:id/promote',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) as
      | Record<string, any>
      | undefined;
    if (!existing) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, existing, res)) return;
    if (Number(existing.is_presales || 0) !== 1) {
      res.status(400).json({ error: '该项目已是正式项目，无需重复转正' });
      return;
    }
    if (existing.status === '已终止') {
      res.status(400).json({ error: '已终止的售前项目请先「重新启动」后再转为正式项目' });
      return;
    }
    if (existing.status === '暂停') {
      res.status(400).json({ error: '暂停状态下的售前项目请先恢复进行后再转为正式项目' });
      return;
    }

    const {
      projectCode,
      templateCategory,
      planD3Date,
      budgetHours,
      baselineQuote,
      applyTemplate,
      demands: customDemands,
      stageAllocations,
      notes,
    } = req.body || {};

    const hasCustomDemands = Array.isArray(customDemands) && customDemands.length > 0;
    const finalTemplateCategory = String(
      templateCategory || (hasCustomDemands ? '自定义' : '')
    ).trim();
    if (!finalTemplateCategory || !planD3Date) {
      res.status(400).json({ error: '转正时请填写套用岗位模板及计划交付日（D3）' });
      return;
    }
    if (!isValidIsoDate(String(planD3Date))) {
      res.status(400).json({ error: `无效的计划交付日（D3）：${planD3Date}` });
      return;
    }
    if (String(planD3Date) < String(existing.plan_start_date)) {
      res.status(400).json({ error: '计划交付日（D3）不能早于项目计划启动日' });
      return;
    }
    const promoteConflict = db
      .prepare(
        `SELECT stage_name, plan_end_date FROM project_stages
         WHERE project_id = ? AND plan_end_date != '' AND plan_end_date > ?
         ORDER BY stage_order ASC LIMIT 1`
      )
      .get(id, String(planD3Date)) as { stage_name: string; plan_end_date: string } | undefined;
    if (promoteConflict) {
      res.status(400).json({
        error: `阶段「${promoteConflict.stage_name}」结束日（${promoteConflict.plan_end_date}）晚于目标 D3（${planD3Date}），请先调整该阶段排期`,
      });
      return;
    }
    if (baselineQuote !== undefined && (!Number.isFinite(Number(baselineQuote)) || Number(baselineQuote) < 0)) {
      res.status(400).json({ error: '基准报价必须为非负数字' });
      return;
    }
    if (budgetHours !== undefined && (!Number.isFinite(Number(budgetHours)) || Number(budgetHours) < 0)) {
      res.status(400).json({ error: '预算工时必须为非负数字' });
      return;
    }

    if (hasCustomDemands) {
      for (const row of customDemands) {
        if (!row?.jobRole || !row?.expLevel) {
          res.status(400).json({ error: '岗位配置明细中存在未选择的岗位或职级' });
          return;
        }
        if (!(JOB_ROLES as readonly string[]).includes(String(row.jobRole).trim())) {
          res.status(400).json({ error: `岗位配置明细中的岗位无效：${row.jobRole}` });
          return;
        }
        const normLvl = normalizeExpLevel(row.expLevel);
        if (!normLvl) {
          res.status(400).json({ error: `岗位配置明细中的职级无效：${row.expLevel}` });
          return;
        }
        const hc = Number(row.demandHeadcount);
        const hrs =
          row.demandHours !== undefined
            ? Number(row.demandHours)
            : Number(row.perPersonHours || 0) * hc;
        if (!Number.isFinite(hc) || !Number.isInteger(hc) || hc < 1 || !Number.isFinite(hrs) || hrs < 0) {
          res.status(400).json({ error: '岗位配置明细的人数须为 >= 1 的整数，工时须 >= 0' });
          return;
        }
      }
    }

    const hasTemplateRows =
      !hasCustomDemands &&
      applyTemplate !== false &&
      finalTemplateCategory !== '自定义' &&
      Number(
        (
          db
            .prepare(`SELECT COUNT(*) as cnt FROM role_templates WHERE template_category = ?`)
            .get(finalTemplateCategory) as { cnt: number }
        ).cnt
      ) > 0;

    const parsedStageAlloc = parseStageAllocationsInput(stageAllocations, res);
    if (!parsedStageAlloc) return;
    const { isDirectStageMode, allocMap } = parsedStageAlloc;

    const requestedCode = String(projectCode || '').trim();
    const nextProjectCode = requestedCode || String(existing.project_code);
    if (nextProjectCode !== String(existing.project_code)) {
      const dupCode = db
        .prepare(`SELECT id FROM projects WHERE project_code = ? AND id != ?`)
        .get(nextProjectCode, id);
      if (dupCode) {
        res.status(400).json({ error: `项目唯一号「${nextProjectCode}」已存在，请更换唯一编号` });
        return;
      }
    }

    const tplAgg = db
      .prepare(
        `SELECT COALESCE(SUM(standard_headcount), 0) as headcount,
                COALESCE(SUM(standard_hours), 0) as hours
         FROM role_templates WHERE template_category = ?`
      )
      .get(finalTemplateCategory) as { headcount: number; hours: number };
    const fallbackMeta =
      TEMPLATE_SUMMARY[finalTemplateCategory as TemplateCategory] || { headcount: 1, hours: 0 };
    const tplMeta = {
      headcount: Number(tplAgg?.headcount || 0) > 0 ? Number(tplAgg.headcount) : fallbackMeta.headcount,
      hours: Number(tplAgg?.hours || 0) > 0 ? Number(tplAgg.hours) : fallbackMeta.hours,
    };

    const customSumHeadcount = hasCustomDemands
      ? customDemands.reduce((s: number, d: any) => s + Number(d.demandHeadcount || 0), 0)
      : 0;
    const customSumHours = hasCustomDemands
      ? customDemands.reduce((s: number, d: any) => {
          const hc = Number(d.demandHeadcount || 1);
          const hrs =
            d.demandHours !== undefined
              ? Number(d.demandHours)
              : Number(d.perPersonHours || 0) * hc;
          return s + hrs;
        }, 0)
      : 0;
    const customRoles = hasCustomDemands
      ? Array.from(new Set(customDemands.map((d: any) => String(d.jobRole))))
      : [];

    const finalBudgetHours =
      budgetHours !== undefined && String(budgetHours).trim() !== '' && Number.isFinite(Number(budgetHours)) && Number(budgetHours) >= 0
        ? Number(budgetHours)
        : hasCustomDemands
        ? customSumHours
        : tplMeta.hours > 0
        ? tplMeta.hours
        : Number(existing.budget_hours || 0);

    const promotedAt = getLocalDateTimeStr();
    const nextNotes = notes !== undefined ? String(notes) : String(existing.notes || '');

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `UPDATE projects
         SET is_presales = 0,
             promoted_at = ?,
             project_code = ?,
             template_category = ?,
             plan_d3_date = ?,
             budget_hours = ?,
             template_hours = ?,
             baseline_quote = ?,
             overview_roles = ?,
             overview_headcount = ?,
             notes = ?
         WHERE id = ?`
      ).run(
        promotedAt,
        nextProjectCode,
        finalTemplateCategory,
        String(planD3Date),
        finalBudgetHours,
        tplMeta.hours,
        Number(baselineQuote ?? existing.baseline_quote ?? 0),
        hasCustomDemands ? JSON.stringify(customRoles) : existing.overview_roles,
        hasCustomDemands ? Math.max(1, customSumHeadcount) : Math.max(1, Number(existing.overview_headcount || tplMeta.headcount)),
        nextNotes,
        id
      );

      // 重建正式岗位需求（100% 保留既有成员、派工单与报工，仅重连 demand_id）
      if (hasCustomDemands || hasTemplateRows) {
        db.prepare(`UPDATE project_members SET demand_id = NULL WHERE project_id = ?`).run(id);
        db.prepare(`DELETE FROM project_role_demands WHERE project_id = ?`).run(id);

        if (hasCustomDemands) {
          const insDem = db.prepare(
            `INSERT INTO project_role_demands
              (project_id, stage_name, job_role, exp_level, demand_headcount, demand_hours, series, is_key_role, fulfill_status)
             VALUES (?, '全周期', ?, ?, ?, ?, ?, ?, '待到位')`
          );
          for (const d of customDemands) {
            const hc = Number(d.demandHeadcount || 1);
            const hrs =
              d.demandHours !== undefined
                ? Number(d.demandHours)
                : Number(d.perPersonHours || 0) * hc;
            const jRole = String(d.jobRole).trim();
            const normLvl = normalizeExpLevel(d.expLevel) || String(d.expLevel).trim();
            const sTag = getRoleSeries(jRole);
            const isKey =
              d.isKeyRole !== undefined ? (d.isKeyRole ? 1 : 0) : isDefaultKeyRole(jRole, normLvl) ? 1 : 0;
            insDem.run(id, jRole, normLvl, hc, hrs, sTag, isKey);
          }
        } else {
          applyTemplateToProjectInternal(id, finalTemplateCategory, true);
        }

        // 将现有「在组」成员自动匹配挂接到新的正式需求槽位
        const newDemands = db
          .prepare(`SELECT id, job_role, exp_level, demand_headcount FROM project_role_demands WHERE project_id = ? ORDER BY id ASC`)
          .all(id) as { id: number; job_role: string; exp_level: string; demand_headcount: number }[];
        const slotUsed = new Map<number, number>();
        const activeMembers = db
          .prepare(`SELECT id, assigned_job_role, exp_level FROM project_members WHERE project_id = ? AND member_status = '在组' ORDER BY id ASC`)
          .all(id) as { id: number; assigned_job_role: string; exp_level: string }[];
        for (const m of activeMembers) {
          const mRole = String(m.assigned_job_role || '').trim();
          const mLvl = normalizeExpLevel(m.exp_level) || String(m.exp_level || '').trim();
          const match =
            newDemands.find((d) => d.job_role === mRole && d.exp_level === mLvl && (slotUsed.get(d.id) || 0) < d.demand_headcount) ||
            newDemands.find((d) => d.job_role === mRole && (slotUsed.get(d.id) || 0) < d.demand_headcount) ||
            newDemands.find((d) => d.job_role === mRole && d.exp_level === mLvl) ||
            newDemands.find((d) => d.job_role === mRole);
          if (match) {
            slotUsed.set(match.id, (slotUsed.get(match.id) || 0) + 1);
            db.prepare(`UPDATE project_members SET demand_id = ? WHERE id = ?`).run(match.id, m.id);
          }
        }
        const updFulfillStmt = db.prepare(`UPDATE project_role_demands SET fulfill_status = ? WHERE id = ?`);
        for (const d of newDemands) {
          const used = slotUsed.get(d.id) || 0;
          const nextFulfill = used >= d.demand_headcount ? '已到位' : used > 0 ? '部分到位' : '待到位';
          updFulfillStmt.run(nextFulfill, d.id);
        }
        if (!hasCustomDemands && newDemands.length > 0) {
          const tplRoles = Array.from(new Set(newDemands.map((d) => d.job_role)));
          const tplSumHc = newDemands.reduce((s, d) => s + Number(d.demand_headcount || 0), 0);
          db.prepare(`UPDATE projects SET overview_roles = ?, overview_headcount = ? WHERE id = ?`).run(
            JSON.stringify(tplRoles),
            Math.max(1, tplSumHc),
            id
          );
        }
      }

      // 原地更新阶段预算（完整保留既有 stage_status / entered_at / completed_at / deliverable）
      if (allocMap.size > 0) {
        if (isDirectStageMode) {
          const updStage = db.prepare(
            `UPDATE project_stages SET planned_hours = ?, planned_cost = ?, hours_ratio = ?, cost_ratio = ?, manual_hours_locked = 1 WHERE project_id = ? AND stage_name = ? AND stage_status != '已完成'`
          );
          for (const [sName, alloc] of allocMap.entries()) {
            updStage.run(alloc.plannedHours, alloc.plannedCost, alloc.hoursRatio, alloc.costRatio, id, sName);
          }
          const allPromoStages = db
            .prepare(`SELECT id, planned_hours, planned_cost FROM project_stages WHERE project_id = ?`)
            .all(id) as { id: number; planned_hours: number; planned_cost: number }[];
          const sumPromoH = allPromoStages.reduce((s, r) => s + Math.max(0, Number(r.planned_hours || 0)), 0);
          const sumPromoC = allPromoStages.reduce((s, r) => s + Math.max(0, Number(r.planned_cost || 0)), 0);
          if (sumPromoH > 0 || sumPromoC > 0) {
            const updPromoRatio = db.prepare(`UPDATE project_stages SET hours_ratio = ?, cost_ratio = ? WHERE id = ?`);
            for (const st of allPromoStages) {
              const hr = sumPromoH > 0 ? Math.round((Math.max(0, Number(st.planned_hours || 0)) / sumPromoH) * 1000) / 10 : 0;
              const cr = sumPromoC > 0 ? Math.round((Math.max(0, Number(st.planned_cost || 0)) / sumPromoC) * 1000) / 10 : 0;
              updPromoRatio.run(hr, cr, st.id);
            }
          }
          syncProjectTotalBudgetFromStages(id);
        } else {
          const updStageRatio = db.prepare(
            `UPDATE project_stages SET hours_ratio = ?, cost_ratio = ?, manual_hours_locked = 0 WHERE project_id = ? AND stage_name = ? AND stage_status != '已完成'`
          );
          for (const [sName, alloc] of allocMap.entries()) {
            updStageRatio.run(alloc.hoursRatio, alloc.costRatio, id, sName);
          }
          syncProjectStageDemandHours(id, { forceZeroUnallocated: true });
          syncProjectTotalBudgetFromStages(id);
        }
      } else {
        const existingStages = db
          .prepare(`SELECT id, stage_name, stage_status FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`)
          .all(id) as { id: number; stage_name: string; stage_status: string }[];
        const defaultAllocs = buildDefaultStageAllocations(existingStages.map((s) => s.stage_name));
        const updStageRatioById = db.prepare(
          `UPDATE project_stages SET hours_ratio = ?, cost_ratio = ?, manual_hours_locked = 0 WHERE id = ? AND stage_status != '已完成'`
        );
        existingStages.forEach((st, i) => {
          const def = defaultAllocs[i];
          if (def && st.stage_status !== '已完成') {
            updStageRatioById.run(def.hoursRatio, def.costRatio, st.id);
          }
        });
        const totalDemCountAfterPromote = (
          db.prepare(`SELECT COUNT(*) as c FROM project_role_demands WHERE project_id = ?`).get(id) as { c: number }
        ).c;
        if (totalDemCountAfterPromote > 0) {
          syncProjectStageDemandHours(id, { forceZeroUnallocated: true });
          syncProjectTotalBudgetFromStages(id);
        } else if (finalBudgetHours > 0) {
          const unlocked = existingStages.filter((s) => s.stage_status !== '已完成');
          const updSt = db.prepare(`UPDATE project_stages SET planned_hours = ? WHERE id = ?`);
          unlocked.forEach((st, idx) => {
            const def = defaultAllocs[existingStages.findIndex((x) => x.id === st.id)];
            const ratio = def ? def.hoursRatio : idx === 0 ? 100 : 0;
            updSt.run(Math.round((finalBudgetHours * ratio / 100) * 10) / 10, st.id);
          });
          syncStagePlannedCostsFromHours(id);
          syncProjectTotalBudgetFromStages(id);
        }
      }

      const memCnt = (
        db.prepare(`SELECT COUNT(*) as c FROM project_members WHERE project_id = ? AND member_status = '在组'`).get(id) as { c: number }
      ).c;
      const dispCnt = (
        db.prepare(`SELECT COUNT(*) as c FROM dispatches WHERE project_id = ? AND dispatch_status != '已撤销'`).get(id) as { c: number }
      ).c;
      const repHrs = (
        db.prepare(`SELECT COALESCE(SUM(hours), 0) as h FROM timesheets WHERE project_id = ? AND status = '通过'`).get(id) as { h: number }
      ).h;

      const updatedProjRow = db.prepare(`SELECT budget_hours FROM projects WHERE id = ?`).get(id) as
        | { budget_hours: number }
        | undefined;
      const loggedBudgetHours = Number(updatedProjRow?.budget_hours ?? finalBudgetHours);

      writeAuditLog({
        module: '项目立项',
        action: '售前转正式项目',
        targetCode: nextProjectCode,
        detail: `售前项目 ${existing.name}（原编号 ${existing.project_code}）转为正式项目（${nextProjectCode}），报价 ¥${Number(baselineQuote ?? existing.baseline_quote ?? 0)}，预算 ${loggedBudgetHours}h；完整继承在组成员 ${memCnt} 人、派工 ${dispCnt} 条、已通过报工 ${repHrs}h`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });

      db.exec('COMMIT');
      res.json({
        ok: true,
        id,
        projectCode: nextProjectCode,
        promotedAt,
        inherited: {
          membersCount: memCnt,
          dispatchesCount: dispCnt,
          approvedHours: repHrs,
        },
      });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '售前转正式项目失败' });
    }
  }
);

projectsAndDispatchRouter.post(
  '/projects/:id/transition-stage',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const id = Number(req.params.id);
    const { toStage, deliverableNote } = req.body || {};
    const proj = db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!proj) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, proj, res)) return;
    if (['已终止', '归档', '暂停'].includes(proj.status)) {
      res.status(400).json({ error: `项目「${proj.name}」当前状态为「${proj.status}」，不可推进阶段` });
      return;
    }
    if (toStage === proj.current_stage) {
      res.status(400).json({ error: `项目当前已处于「${toStage}」阶段，无需重复流转` });
      return;
    }
    const stageRows = db
      .prepare(`SELECT stage_name, stage_status FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`)
      .all(id) as { stage_name: string; stage_status: string }[];
    const targetStageRow = stageRows.find((s) => s.stage_name === toStage);
    if (!targetStageRow) {
      res.status(400).json({ error: `阶段 ${toStage} 不属于本项目自定义阶段列表` });
      return;
    }
    if (targetStageRow.stage_status === '已完成') {
      res.status(400).json({ error: `阶段「${toStage}」已完成并锁定，不可逆向流转回该阶段` });
      return;
    }

    const isArchiveStage = toStage.includes('归档') || toStage.includes('结项');
    if (
      Number(proj.is_presales || 0) === 1 &&
      (isArchiveStage || toStage.includes('验收') || toStage.includes('维保'))
    ) {
      res.status(400).json({ error: `售前项目不可直接流转至「${toStage}」阶段，请先「转为正式项目」或执行「一键中止」` });
      return;
    }
    if (isArchiveStage && proj.status !== '归档') {
      const pendingGuard = getProjectPendingTimesheetGuardError(id);
      if (pendingGuard) {
        res.status(400).json({ error: pendingGuard });
        return;
      }
    }

    const today = getLocalDateStr();
    let archiveStageAffectedPairs: { engineerId: number; weekCode: string }[] = [];
    db.exec('BEGIN');
    try {
      db.prepare(
        `UPDATE project_stages SET stage_status = '已完成', completed_at = ?, deliverable = ? WHERE project_id = ? AND stage_name = ?`
      ).run(today, deliverableNote || '阶段交付物确认', id, proj.current_stage);

      db.prepare(
        `UPDATE project_stages SET stage_status = ?, completed_at = ?, entered_at = ? WHERE project_id = ? AND stage_name = ?`
      ).run(isArchiveStage ? '已完成' : '进行中', isArchiveStage ? today : '', today, id, toStage);

      db.prepare(
        `UPDATE projects
         SET current_stage = ?,
             status = CASE WHEN ? = 1 THEN '归档' WHEN status = '归档' THEN '进行中' ELSE status END,
             is_open_pool = CASE WHEN ? = 1 THEN 0 ELSE is_open_pool END,
             core_borrowed = CASE WHEN ? = 1 THEN 0 ELSE core_borrowed END
         WHERE id = ?`
      ).run(toStage, isArchiveStage ? 1 : 0, isArchiveStage ? 1 : 0, isArchiveStage ? 1 : 0, id);

      if (isArchiveStage) {
        archiveStageAffectedPairs = closeProjectResourcesOnArchiveInTx(id, today, req.user!.role);
      }

      db.prepare(
        `INSERT INTO project_stage_logs (project_id, from_stage, to_stage, operator_name, deliverable_note)
         VALUES (?, ?, ?, ?, ?)`
      ).run(id, proj.current_stage, toStage, req.user!.displayName, deliverableNote || '');
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore if already committed
      }
      throw err;
    }
    for (const pair of archiveStageAffectedPairs) {
      syncEngineerWeekOverDispatchStatus(pair.engineerId, pair.weekCode);
    }

    writeAuditLog({
      module: '阶段流转',
      action: '阶段推进',
      targetCode: proj.project_code,
      detail: `项目 ${proj.name} 阶段由 [${proj.current_stage}] 流转至 [${toStage}]`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true, currentStage: toStage });
  }
);

projectsAndDispatchRouter.post(
  '/projects/:id/stages',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const stageName = String(req.body?.stageName || '').trim();
    const plannedHours = req.body?.plannedHours !== undefined ? Number(req.body.plannedHours) : 0;
    if (!stageName) {
      res.status(400).json({ error: '请填写阶段名称' });
      return;
    }
    if (!Number.isFinite(plannedHours) || plannedHours < 0) {
      res.status(400).json({ error: '阶段计划工时必须为非负数字' });
      return;
    }
    const proj = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId) as
      | Record<string, any>
      | undefined;
    if (!proj) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, proj, res)) return;
    if (['已终止', '归档'].includes(proj.status)) {
      res.status(400).json({ error: `项目「${proj.name}」当前状态为「${proj.status}」，不可新增阶段` });
      return;
    }
    const dup = db
      .prepare(`SELECT id FROM project_stages WHERE project_id = ? AND stage_name = ?`)
      .get(projectId, stageName);
    if (dup) {
      res.status(400).json({ error: `阶段「${stageName}」已存在` });
      return;
    }
    let insertedStageId = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      const maxOrd = (
        db
          .prepare(`SELECT COALESCE(MAX(stage_order), 0) as m FROM project_stages WHERE project_id = ?`)
          .get(projectId) as { m: number }
      ).m;
      const r = db
        .prepare(
          `INSERT INTO project_stages (project_id, stage_order, stage_name, planned_hours, manual_hours_locked, owner_name, stage_status)
           VALUES (?, ?, ?, ?, ?, ?, '未开始')`
        )
        .run(projectId, maxOrd + 1, stageName, plannedHours, plannedHours > 0 ? 1 : 0, req.user!.displayName);
      insertedStageId = Number(r.lastInsertRowid);
      if (plannedHours > 0) {
        syncStagePlannedCostsFromHours(projectId);
      }
      syncProjectTotalBudgetFromStages(projectId);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }

    writeAuditLog({
      module: '阶段流转',
      action: '新增项目阶段',
      targetCode: proj.project_code,
      detail: `项目 ${proj.name} 新增阶段「${stageName}」（计划 ${plannedHours}h）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.status(201).json({ id: insertedStageId });
  }
);

projectsAndDispatchRouter.put(
  '/projects/:id/stages/reorder',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const stageIds: number[] = Array.isArray(req.body?.stageIds)
      ? req.body.stageIds.map(Number)
      : [];
    if (stageIds.length === 0) {
      res.status(400).json({ error: '请提供排序后的阶段 ID 列表' });
      return;
    }
    const proj = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId) as
      | Record<string, any>
      | undefined;
    if (!proj) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, proj, res)) return;
    if (['已终止', '归档'].includes(proj.status)) {
      res.status(400).json({ error: `项目「${proj.name}」当前状态为「${proj.status}」，不可修改配置或排期` });
      return;
    }
    const existingStages = db
      .prepare(
        `SELECT id, stage_name, stage_status, plan_start_date, plan_end_date FROM project_stages WHERE project_id = ?`
      )
      .all(projectId) as {
      id: number;
      stage_name: string;
      stage_status: string;
      plan_start_date: string;
      plan_end_date: string;
    }[];
    const stageById = new Map(existingStages.map((s) => [Number(s.id), s]));
    const uniqueStageIds = Array.from(new Set(stageIds.filter((n) => Number.isInteger(n) && stageById.has(n))));
    if (uniqueStageIds.length !== stageById.size || uniqueStageIds.length !== stageIds.length) {
      res.status(400).json({ error: '阶段排序 ID 列表不完整或包含无效/重复阶段 ID' });
      return;
    }
    let seenInProgress = false;
    let seenNotStarted = false;
    let lastEndDate = '';
    for (const sid of uniqueStageIds) {
      const st = stageById.get(sid)!;
      if (st.stage_status === '已完成' && (seenInProgress || seenNotStarted)) {
        res.status(400).json({ error: `已完成阶段「${st.stage_name}」不可排在未完成阶段之后` });
        return;
      }
      if (st.stage_status === '进行中' && seenNotStarted) {
        res.status(400).json({ error: `进行中阶段「${st.stage_name}」不可排在未开始阶段之后` });
        return;
      }
      if (st.stage_status === '进行中') seenInProgress = true;
      if (st.stage_status === '未开始') seenNotStarted = true;
      const stStart = String(st.plan_start_date || '').trim();
      const stEnd = String(st.plan_end_date || '').trim();
      if (lastEndDate && stStart && stStart < lastEndDate) {
        res.status(400).json({
          error: `阶段「${st.stage_name}」计划开始日（${stStart}）早于前一阶段结束日（${lastEndDate}），不可倒置排期顺序`,
        });
        return;
      }
      if (stEnd && (!lastEndDate || stEnd > lastEndDate)) {
        lastEndDate = stEnd;
      }
    }
    db.exec('BEGIN');
    try {
      const upd = db.prepare(
        `UPDATE project_stages SET stage_order = ? WHERE id = ? AND project_id = ?`
      );
      uniqueStageIds.forEach((sid, idx) => upd.run(idx + 1, sid, projectId));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    writeAuditLog({
      module: '阶段流转',
      action: '调整项目阶段顺序',
      targetCode: proj.project_code,
      detail: `调整项目 ${proj.name} 阶段顺序`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

projectsAndDispatchRouter.patch(
  '/projects/:id/stages/allocations',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const proj = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId) as
      | Record<string, any>
      | undefined;
    if (!proj) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, proj, res)) return;
    if (['已终止', '归档'].includes(proj.status)) {
      res.status(400).json({ error: `项目已处于「${proj.status}」状态，不可调整阶段占比` });
      return;
    }

    if (req.body?.unlockAllStages === true) {
      db.exec('BEGIN');
      try {
        db.prepare(
          `UPDATE project_stages SET manual_hours_locked = 0 WHERE project_id = ? AND stage_status != '已完成'`
        ).run(projectId);
        syncProjectStageDemandHours(projectId, { forceZeroUnallocated: true });
        syncProjectOverviewFromDemands(projectId);
        syncProjectTotalBudgetFromStages(projectId);
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
      writeAuditLog({
        module: '阶段流转',
        action: '解锁阶段预算并重算',
        targetCode: proj.project_code,
        detail: `解锁项目 ${proj.name} 未完成阶段手工锁并按比例自动重算`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      res.json({ ok: true });
      return;
    }

    const allocations = Array.isArray(req.body?.allocations) ? req.body.allocations : [];
    if (allocations.length === 0) {
      res.status(400).json({ error: '请提供阶段预算明细' });
      return;
    }

    const isDirectStageMode = allocations.some(
      (a: any) => a?.plannedHours !== undefined || a?.plannedCost !== undefined
    );

    const projStagesList = db
      .prepare(`SELECT id, stage_name, stage_status, hours_ratio, cost_ratio, planned_hours, planned_cost FROM project_stages WHERE project_id = ?`)
      .all(projectId) as { id: number; stage_name: string; stage_status: string; hours_ratio: number; cost_ratio: number; planned_hours: number; planned_cost: number }[];
    const stageByIdAlloc = new Map(projStagesList.map((s) => [Number(s.id), s]));
    const stageByNameAlloc = new Map(projStagesList.map((s) => [s.stage_name, s]));
    const seenAllocStageIds = new Set<number>();
    const validateAllocStage = (stageId?: number, stageName?: string): typeof projStagesList[number] | null => {
      const target = stageId ? stageByIdAlloc.get(stageId) : stageName ? stageByNameAlloc.get(stageName) : undefined;
      if (!target) {
        res.status(400).json({ error: `阶段「${stageName || stageId}」不属于当前项目` });
        return null;
      }
      if (seenAllocStageIds.has(target.id)) {
        res.status(400).json({ error: `阶段「${target.stage_name}」存在重复分配条目` });
        return null;
      }
      seenAllocStageIds.add(target.id);
      return target;
    };

    if (isDirectStageMode) {
      let totalPlannedH = 0;
      let totalPlannedC = 0;
      const directItems: { stageId?: number; stageName: string; plannedHours: number; plannedCost: number }[] = [];
      for (const a of allocations) {
        const stageId = a?.stageId ? Number(a.stageId) : undefined;
        const stageName = String(a?.stageName || '').trim();
        const ph = Number(a?.plannedHours ?? 0);
        const pc = Number(a?.plannedCost ?? 0);
        if ((!stageId && !stageName) || !Number.isFinite(ph) || ph < 0 || !Number.isFinite(pc) || pc < 0) {
          res.status(400).json({ error: '阶段预计工时与预计成本必须为非负数字' });
          return;
        }
        const matched = validateAllocStage(stageId, stageName);
        if (!matched) return;
        const cleanH = Math.round(ph * 10) / 10;
        const cleanC = Math.round(pc);
        if (matched.stage_status === '已完成' && (Math.abs(cleanH - Number(matched.planned_hours || 0)) > 0.05 || Math.abs(cleanC - Number(matched.planned_cost || 0)) > 1)) {
          res.status(400).json({ error: `阶段「${matched.stage_name}」已完成，不可修改预计工时或成本` });
          return;
        }
        totalPlannedH += cleanH;
        totalPlannedC += cleanC;
        directItems.push({ stageId: matched.id, stageName: matched.stage_name, plannedHours: cleanH, plannedCost: cleanC });
      }

      db.exec('BEGIN');
      try {
        for (const item of directItems) {
          const lockedFlag = 1;
          if (item.stageId) {
            db.prepare(
              `UPDATE project_stages SET planned_hours = ?, planned_cost = ?, manual_hours_locked = ? WHERE id = ? AND project_id = ? AND stage_status != '已完成'`
            ).run(item.plannedHours, item.plannedCost, lockedFlag, item.stageId, projectId);
          } else {
            db.prepare(
              `UPDATE project_stages SET planned_hours = ?, planned_cost = ?, manual_hours_locked = ? WHERE project_id = ? AND stage_name = ? AND stage_status != '已完成'`
            ).run(item.plannedHours, item.plannedCost, lockedFlag, projectId, item.stageName);
          }
        }
        const allStageRows = db
          .prepare(`SELECT id, planned_hours, planned_cost FROM project_stages WHERE project_id = ?`)
          .all(projectId) as { id: number; planned_hours: number; planned_cost: number }[];
        const fullH = allStageRows.reduce((s, r) => s + Math.max(0, Number(r.planned_hours || 0)), 0);
        const fullC = allStageRows.reduce((s, r) => s + Math.max(0, Number(r.planned_cost || 0)), 0);
        const updRatio = db.prepare(`UPDATE project_stages SET hours_ratio = ?, cost_ratio = ? WHERE id = ?`);
        for (const sr of allStageRows) {
          const hr = fullH > 0 ? Math.round((Math.max(0, Number(sr.planned_hours || 0)) / fullH) * 1000) / 10 : 0;
          const cr = fullC > 0 ? Math.round((Math.max(0, Number(sr.planned_cost || 0)) / fullC) * 1000) / 10 : 0;
          updRatio.run(hr, cr, sr.id);
        }
        totalPlannedH = fullH;
        totalPlannedC = fullC;
        syncProjectTotalBudgetFromStages(projectId);
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }

      writeAuditLog({
        module: '阶段流转',
        action: '调整阶段预计工时与成本',
        targetCode: proj.project_code,
        detail: `更新项目 ${proj.name} 各阶段预计工时（合计 ${Math.round(totalPlannedH * 10) / 10}h）与预计成本（合计 ¥${Math.round(totalPlannedC)}）`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      res.json({ ok: true });
      return;
    }

    let sumH = 0;
    let sumC = 0;
    const normalized: { stageId?: number; stageName: string; hoursRatio: number; costRatio: number }[] = [];
    for (const a of allocations) {
      const stageId = a?.stageId ? Number(a.stageId) : undefined;
      const stageName = String(a?.stageName || '').trim();
      const hr = Number(a?.hoursRatio ?? 0);
      const cr = Number(a?.costRatio ?? hr);
      if ((!stageId && !stageName) || !Number.isFinite(hr) || hr < 0 || hr > 100 || !Number.isFinite(cr) || cr < 0 || cr > 100) {
        res.status(400).json({ error: '阶段占比须在 0% ~ 100% 之间' });
        return;
      }
      const matched = validateAllocStage(stageId, stageName);
      if (!matched) return;
      if (matched.stage_status === '已完成' && (Math.abs(hr - Number(matched.hours_ratio || 0)) > 0.1 || Math.abs(cr - Number(matched.cost_ratio || 0)) > 0.1)) {
        res.status(400).json({ error: `阶段「${matched.stage_name}」已完成，不可调整其占比` });
        return;
      }
      sumH += hr;
      sumC += cr;
      normalized.push({ stageId: matched.id, stageName: matched.stage_name, hoursRatio: hr, costRatio: cr });
    }
    if (Math.abs(sumH - 100) > 0.5 || Math.abs(sumC - 100) > 0.5) {
      res.status(400).json({
        error: `工时占比合计（${sumH.toFixed(1)}%）与成本占比合计（${sumC.toFixed(1)}%）均须等于 100%`,
      });
      return;
    }

    db.exec('BEGIN');
    try {
      for (const item of normalized) {
        if (item.stageId) {
          db.prepare(
            `UPDATE project_stages SET hours_ratio = ?, cost_ratio = ?, manual_hours_locked = 0 WHERE id = ? AND project_id = ? AND stage_status != '已完成'`
          ).run(item.hoursRatio, item.costRatio, item.stageId, projectId);
        } else {
          db.prepare(
            `UPDATE project_stages SET hours_ratio = ?, cost_ratio = ?, manual_hours_locked = 0 WHERE project_id = ? AND stage_name = ? AND stage_status != '已完成'`
          ).run(item.hoursRatio, item.costRatio, projectId, item.stageName);
        }
      }
      syncProjectStageDemandHours(projectId, { forceZeroUnallocated: true });
    syncProjectOverviewFromDemands(projectId);
    syncProjectTotalBudgetFromStages(projectId);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }

    writeAuditLog({
      module: '阶段流转',
      action: '调整阶段工时与成本占比',
      targetCode: proj.project_code,
      detail: `更新项目 ${proj.name} 各阶段工时与成本分配比例`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

projectsAndDispatchRouter.patch(
  '/projects/:id/stages/:stageId/schedule',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const stageId = Number(req.params.stageId);
    const proj = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId) as
      | Record<string, any>
      | undefined;
    if (!proj) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, proj, res)) return;
    if (['暂停', '已验收', '已终止', '归档'].includes(proj.status)) {
      res.status(400).json({ error: `${proj.status}项目不可修改阶段排期` });
      return;
    }
    const stage = db
      .prepare(`SELECT * FROM project_stages WHERE id = ? AND project_id = ?`)
      .get(stageId, projectId) as Record<string, any> | undefined;
    if (!stage) {
      res.status(404).json({ error: '阶段不存在' });
      return;
    }
    if (stage.stage_status === '已完成') {
      res.status(400).json({ error: '已完成阶段不可修改排期或手工周工时覆盖' });
      return;
    }

    const { planStartDate, planEndDate, distributionCurve, manualWeeklyOverrides } = req.body || {};
    const nextStart =
      planStartDate !== undefined ? String(planStartDate || '').trim() : String(stage.plan_start_date || '');
    const nextEnd =
      planEndDate !== undefined ? String(planEndDate || '').trim() : String(stage.plan_end_date || '');

    if (nextStart && !isValidIsoDate(nextStart)) {
      res.status(400).json({ error: `无效的阶段开始日期：${nextStart}` });
      return;
    }
    if (nextEnd && !isValidIsoDate(nextEnd)) {
      res.status(400).json({ error: `无效的阶段结束日期：${nextEnd}` });
      return;
    }
    if ((nextStart && !nextEnd) || (!nextStart && nextEnd)) {
      res.status(400).json({ error: '阶段计划开始日与结束日须同时填写或同时清空' });
      return;
    }
    if (nextStart && nextEnd && nextEnd < nextStart) {
      res.status(400).json({ error: '阶段计划结束日不能早于开始日' });
      return;
    }
    if (nextStart && nextEnd && countWeekdaysBetween(nextStart, nextEnd) <= 0) {
      res.status(400).json({ error: `阶段排期窗口（${nextStart} ~ ${nextEnd}）内必须包含至少 1 个工作日` });
      return;
    }

    const orderedStagesForSchedule = db
      .prepare(`SELECT * FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`)
      .all(projectId) as Record<string, any>[];
    const resolvedWinsForSchedule = resolveProjectStageWindows(proj, orderedStagesForSchedule);
    const curIdxForSchedule = orderedStagesForSchedule.findIndex((s) => Number(s.id) === stageId);
    const resolvedCurWin = curIdxForSchedule >= 0 ? resolvedWinsForSchedule[curIdxForSchedule] : undefined;
    const todayIso = getLocalDateStr();

    if (!nextStart && !nextEnd && resolvedCurWin && resolvedCurWin.startDate < todayIso) {
      res.status(400).json({ error: '已开工阶段不可清空排期日期' });
      return;
    }
    if (nextStart && nextEnd && resolvedCurWin) {
      if (resolvedCurWin.endDate < todayIso) {
        res.status(400).json({ error: `历史阶段「${stage.stage_name}」已于 ${resolvedCurWin.endDate} 结束，不可修改排期` });
        return;
      }
      if (resolvedCurWin.startDate < todayIso && nextStart !== resolvedCurWin.startDate) {
        res.status(400).json({
          error: `进行中阶段「${stage.stage_name}」已于 ${resolvedCurWin.startDate} 开工，历史起点不可改写（仅允许调整尚未结束的结束日期）`,
        });
        return;
      }
      if (resolvedCurWin.startDate >= todayIso && nextStart < todayIso) {
        res.status(400).json({ error: `未来阶段「${stage.stage_name}」不可调整至今天（${todayIso}）之前的过去日期` });
        return;
      }
    }
    if (nextStart && proj.plan_start_date && isValidIsoDate(proj.plan_start_date) && nextStart < proj.plan_start_date) {
      res.status(400).json({
        error: `阶段计划开始日（${nextStart}）不能早于项目计划启动日（${proj.plan_start_date}）`,
      });
      return;
    }
    if (nextEnd && proj.plan_d3_date && isValidIsoDate(proj.plan_d3_date) && nextEnd > proj.plan_d3_date) {
      res.status(400).json({
        error: `阶段计划结束日（${nextEnd}）不能超过项目 D3 交付日（${proj.plan_d3_date}），如需延后请先在项目设置调整 D3 交付日`,
      });
      return;
    }

    if (nextStart && nextEnd) {
      const orderedStages = orderedStagesForSchedule;
      const resolvedWins = resolvedWinsForSchedule;
      const curIdx = curIdxForSchedule;
      for (let i = 0; i < curIdx; i++) {
        const prev = orderedStages[i];
        const prevWin = resolvedWins[i];
        const hasPrevExplicit =
          isValidIsoDate(String(prev.plan_start_date || '')) && isValidIsoDate(String(prev.plan_end_date || ''));
        const refStart = hasPrevExplicit ? String(prev.plan_start_date) : prevWin.startDate;
        const refEnd = hasPrevExplicit ? String(prev.plan_end_date) : prevWin.endDate;
        if (nextStart < refStart || nextEnd < refEnd) {
          res.status(400).json({
            error: `阶段「${stage.stage_name}」（${nextStart}~${nextEnd}）不能早于前置阶段「${prev.stage_name}」（${refStart}~${refEnd}）`,
          });
          return;
        }
        if (nextStart <= refEnd) {
          res.status(400).json({
            error: `阶段「${stage.stage_name}」（${nextStart}~${nextEnd}）与前置阶段「${prev.stage_name}」（${refStart}~${refEnd}）日期重叠，项目各阶段需串联执行，开始日必须晚于前置阶段结束日`,
          });
          return;
        }
      }
      for (let i = curIdx + 1; i < orderedStages.length; i++) {
        const nextSt = orderedStages[i];
        const nextWin = resolvedWins[i];
        const hasNextExplicit =
          isValidIsoDate(String(nextSt.plan_start_date || '')) && isValidIsoDate(String(nextSt.plan_end_date || ''));
        const refNextStart = hasNextExplicit ? String(nextSt.plan_start_date) : nextWin.startDate;
        const refNextEnd = hasNextExplicit ? String(nextSt.plan_end_date) : nextWin.endDate;
        if (nextStart > refNextStart || nextEnd > refNextEnd) {
          res.status(400).json({
            error: `阶段「${stage.stage_name}」（${nextStart}~${nextEnd}）不能晚于后续阶段「${nextSt.stage_name}」（${refNextStart}~${refNextEnd}）`,
          });
          return;
        }
        if (nextEnd >= refNextStart) {
          res.status(400).json({
            error: `阶段「${stage.stage_name}」（${nextStart}~${nextEnd}）与后续阶段「${nextSt.stage_name}」（${refNextStart}~${refNextEnd}）日期重叠，项目各阶段需串联执行，结束日必须早于后续阶段开始日`,
          });
          return;
        }
      }

      const dispRange = db
        .prepare(
          `SELECT MIN(plan_start_date) as min_d,
                  MAX(CASE WHEN due_date != '' THEN due_date ELSE plan_start_date END) as max_d
           FROM dispatches
           WHERE project_id = ? AND stage_name = ? AND dispatch_status != '已撤销' AND plan_start_date != ''`
        )
        .get(projectId, stage.stage_name) as { min_d: string | null; max_d: string | null } | undefined;
      const tsRange = db
        .prepare(
          `SELECT MIN(work_date) as min_d, MAX(work_date) as max_d
           FROM timesheets
           WHERE project_id = ? AND stage_name = ? AND status != '驳回' AND work_date != ''`
        )
        .get(projectId, stage.stage_name) as { min_d: string | null; max_d: string | null } | undefined;
      const earliestDates = [dispRange?.min_d, tsRange?.min_d].filter((d): d is string => Boolean(d && isValidIsoDate(d)));
      const latestDates = [dispRange?.max_d, tsRange?.max_d].filter((d): d is string => Boolean(d && isValidIsoDate(d)));
      if (earliestDates.length > 0 && nextStart > earliestDates.sort()[0]) {
        res.status(400).json({
          error: `阶段「${stage.stage_name}」在 ${earliestDates[0]} 已有已派工/已报工记录，开始日不可晚于该日期`,
        });
        return;
      }
      if (latestDates.length > 0 && nextEnd < latestDates.sort().reverse()[0]) {
        res.status(400).json({
          error: `阶段「${stage.stage_name}」在 ${latestDates[0]} 已有已派工/已报工记录，结束日不可早于该日期`,
        });
        return;
      }
    }

    const nextCurve =
      distributionCurve !== undefined
        ? String(distributionCurve).trim()
        : String(stage.distribution_curve || '均布');
    if (!(STAGE_DISTRIBUTION_CURVES as readonly string[]).includes(nextCurve)) {
      res.status(400).json({ error: `无效的摊分权重曲线：${nextCurve}` });
      return;
    }

    let nextOverridesJson = String(stage.manual_weekly_overrides || '{}');
    if (manualWeeklyOverrides !== undefined) {
      if (
        !manualWeeklyOverrides ||
        typeof manualWeeklyOverrides !== 'object' ||
        Array.isArray(manualWeeklyOverrides)
      ) {
        res.status(400).json({ error: '手工周工时覆盖参数格式无效' });
        return;
      }
      let cleanMap: Record<string, number> = {};
      for (const [rawWc, rawVal] of Object.entries(manualWeeklyOverrides as Record<string, unknown>)) {
        const wc = normalizeWeekCode(rawWc);
        const val = Number(rawVal);
        if (!isValidWeekCode(wc) || !Number.isFinite(val) || val < 0) {
          res.status(400).json({ error: `无效的手工周覆盖项：${rawWc} = ${rawVal}` });
          return;
        }
        cleanMap[wc] = Math.round(val * 10) / 10;
      }
      const refOldStart =
        stage.plan_start_date && isValidIsoDate(stage.plan_start_date)
          ? String(stage.plan_start_date)
          : resolvedCurWin?.startDate || '';
      if (
        Object.keys(cleanMap).length > 0 &&
        nextStart &&
        isValidIsoDate(nextStart) &&
        refOldStart &&
        isValidIsoDate(refOldStart) &&
        nextStart !== refOldStart
      ) {
        const parsedOld = safeParseOverrides(nextOverridesJson);
        const oldKeys = Object.keys(parsedOld).sort();
        const newKeys = Object.keys(cleanMap).sort();
        const isSameAsStored =
          oldKeys.length === newKeys.length &&
          oldKeys.every((k, idx) => k === newKeys[idx] && Number(parsedOld[k]) === Number(cleanMap[k]));
        if (isSameAsStored) {
          const nextMon = weekCodeToDateRange(dateToWeekCode(nextStart)).start;
          const oldMon = weekCodeToDateRange(dateToWeekCode(refOldStart)).start;
          const deltaWeeks = Math.round(
            (new Date(`${nextMon}T00:00:00Z`).getTime() - new Date(`${oldMon}T00:00:00Z`).getTime()) /
              (7 * 24 * 60 * 60 * 1000)
          );
          if (deltaWeeks !== 0) {
            cleanMap = shiftManualWeeklyOverrides(cleanMap, deltaWeeks);
          }
        }
      }
      if (Object.keys(cleanMap).length > 0) {
        const allStages = db
          .prepare(`SELECT id, planned_hours FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`)
          .all(projectId) as { id: number; planned_hours: number }[];
        const totalStagePlanned = allStages.reduce((s, x) => s + Math.max(0, Number(x.planned_hours || 0)), 0);
        const isFirstStage = allStages.length > 0 && Number(allStages[0].id) === stageId;
        let stageBudgetHours = Math.max(0, Number(stage.planned_hours || 0));
        if (totalStagePlanned <= 0 && isFirstStage && Number(proj.budget_hours || 0) > 0) {
          stageBudgetHours = Number(proj.budget_hours || 0);
        }
        const explicitAgg = db
          .prepare(
            `SELECT COALESCE(SUM(demand_hours), 0) as h
             FROM project_role_demands
             WHERE project_id = ? AND stage_name = ? AND stage_name != '全周期'
               AND (plan_start_date != '' AND plan_end_date != '' AND NOT (plan_start_date = ? AND plan_end_date = ?))`
          )
          .get(projectId, stage.stage_name, String(stage.plan_start_date || ''), String(stage.plan_end_date || '')) as { h: number };
        const explicitCovered = Math.max(0, Number(explicitAgg?.h || 0));
        const allocatableHours = Math.max(0, Math.round((stageBudgetHours - explicitCovered) * 10) / 10);
        const overrideSum = Math.round(Object.values(cleanMap).reduce((s, v) => s + v, 0) * 10) / 10;
        if (overrideSum > allocatableHours + 0.05) {
          res.status(400).json({
            error: `手工周工时覆盖合计（${overrideSum}h）不能超过阶段可摊分计划工时（${allocatableHours}h）`,
          });
          return;
        }
        const boundStart = nextStart || String(proj.plan_start_date || '').trim();
        const boundEnd = nextEnd || String(proj.plan_d3_date || '').trim();
        if (boundStart && boundEnd && isValidIsoDate(boundStart) && isValidIsoDate(boundEnd)) {
          const minWk = dateToWeekCode(boundStart);
          const maxWk = dateToWeekCode(boundEnd);
          const outOfRangeWk = Object.keys(cleanMap).find((wk) => wk < minWk || wk > maxWk);
          if (outOfRangeWk) {
            res.status(400).json({
              error: `手工周工时覆盖周次 ${outOfRangeWk} 超出阶段/项目时间窗口（${minWk} ~ ${maxWk}）`,
            });
            return;
          }
        }
      }
      nextOverridesJson = JSON.stringify(cleanMap);
    } else {
      const refOldStart = isValidIsoDate(stage.plan_start_date)
        ? String(stage.plan_start_date)
        : resolvedCurWin?.startDate || '';
      if (nextStart && isValidIsoDate(nextStart) && refOldStart && isValidIsoDate(refOldStart) && nextStart !== refOldStart) {
        const nextMon = weekCodeToDateRange(dateToWeekCode(nextStart)).start;
        const oldMon = weekCodeToDateRange(dateToWeekCode(refOldStart)).start;
        const deltaWeeks = Math.round(
          (new Date(`${nextMon}T00:00:00Z`).getTime() - new Date(`${oldMon}T00:00:00Z`).getTime()) /
            (7 * 24 * 60 * 60 * 1000)
        );
        if (deltaWeeks !== 0) {
          const parsedOld = safeParseOverrides(nextOverridesJson);
          nextOverridesJson = JSON.stringify(shiftManualWeeklyOverrides(parsedOld, deltaWeeks));
        }
      }
    }

    const oldStageStart = String(stage.plan_start_date || '').trim();
    const oldStageEnd = String(stage.plan_end_date || '').trim();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `UPDATE project_stages
         SET plan_start_date = ?, plan_end_date = ?, distribution_curve = ?, manual_weekly_overrides = ?
         WHERE id = ? AND project_id = ?`
      ).run(nextStart, nextEnd, nextCurve, nextOverridesJson, stageId, projectId);

      if (nextStart && nextEnd) {
        db.prepare(
          `UPDATE project_role_demands
           SET plan_start_date = ?, plan_end_date = ?, plan_onboard_date = ?
           WHERE project_id = ? AND stage_name = ? AND fulfill_status != '已到位'
             AND ((plan_start_date = '' AND plan_end_date = '') OR (plan_start_date = ? AND plan_end_date = ?))`
        ).run(nextStart, nextEnd, nextStart, projectId, stage.stage_name, oldStageStart, oldStageEnd);
      } else if (oldStageStart || oldStageEnd) {
        const updatedStages = db
          .prepare(`SELECT * FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`)
          .all(projectId) as Record<string, any>[];
        const restoredWin = resolveProjectStageWindows(proj, updatedStages).find((w) => w.stageId === stageId);
        db.prepare(
          `UPDATE project_role_demands
           SET plan_start_date = '',
               plan_end_date = '',
               plan_onboard_date = CASE WHEN ? != '' AND plan_onboard_date = ? THEN ? ELSE plan_onboard_date END
           WHERE project_id = ? AND stage_name = ? AND fulfill_status != '已到位'
             AND ((plan_start_date = '' AND plan_end_date = '') OR (plan_start_date = ? AND plan_end_date = ?))`
        ).run(
          oldStageStart,
          oldStageStart,
          restoredWin?.startDate || '',
          projectId,
          stage.stage_name,
          oldStageStart,
          oldStageEnd
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }

    writeAuditLog({
      module: '阶段流转',
      action: '维护阶段排期与摊分曲线',
      targetCode: proj.project_code,
      detail: `更新项目 ${proj.name} 阶段「${stage.stage_name}」排期 ${nextStart || '自动'}~${nextEnd || '自动'}（曲线：${nextCurve}）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

projectsAndDispatchRouter.patch(
  '/projects/:id/stages/:stageId',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const stageId = Number(req.params.stageId);
    const proj = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId) as
      | Record<string, any>
      | undefined;
    const st = db
      .prepare(`SELECT * FROM project_stages WHERE id = ? AND project_id = ?`)
      .get(stageId, projectId) as Record<string, any> | undefined;
    if (!proj || !st) {
      res.status(404).json({ error: '项目或阶段不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, proj, res)) return;
    if (['已终止', '归档'].includes(proj.status)) {
      res.status(400).json({ error: `项目「${proj.name}」当前状态为「${proj.status}」，不可修改配置或排期` });
      return;
    }
    if (st.stage_status === '已完成') {
      res.status(400).json({ error: `阶段「${st.stage_name}」已完成并锁定，不可修改名称或计划工时` });
      return;
    }

    const nextName =
      req.body?.stageName !== undefined ? String(req.body.stageName).trim() : st.stage_name;
    let nextHours = Number(st.planned_hours || 0);
    if (req.body?.plannedHours !== undefined) {
      const parsedH = parseStrictNonNegNumber(req.body.plannedHours);
      if (parsedH === null) {
        res.status(400).json({ error: '阶段计划工时必须为非负数字（不可为空）' });
        return;
      }
      nextHours = parsedH;
    }
    if (!nextName) {
      res.status(400).json({ error: '阶段名称不能为空' });
      return;
    }
    if (nextName !== st.stage_name) {
      const dup = db
        .prepare(`SELECT id FROM project_stages WHERE project_id = ? AND stage_name = ? AND id != ?`)
        .get(projectId, nextName, stageId);
      if (dup) {
        res.status(400).json({ error: `阶段「${nextName}」已存在` });
        return;
      }
    }

    const nextManualLocked =
      req.body?.plannedHours !== undefined ? (nextHours > 0 ? 1 : 0) : Number(st.manual_hours_locked || 0);
    db.exec('BEGIN');
    try {
      db.prepare(`UPDATE project_stages SET stage_name = ?, planned_hours = ?, manual_hours_locked = ? WHERE id = ?`).run(
        nextName,
        nextHours,
        nextManualLocked,
        stageId
      );
      if (req.body?.plannedHours !== undefined) {
        const allStageRows = db
          .prepare(`SELECT id, planned_hours FROM project_stages WHERE project_id = ?`)
          .all(projectId) as { id: number; planned_hours: number }[];
        const totalH = allStageRows.reduce((s, r) => s + Math.max(0, Number(r.planned_hours || 0)), 0);
        const updRatio = db.prepare(`UPDATE project_stages SET hours_ratio = ? WHERE id = ?`);
        for (const sr of allStageRows) {
          const hr = totalH > 0 ? Math.round((Math.max(0, Number(sr.planned_hours || 0)) / totalH) * 1000) / 10 : 0;
          updRatio.run(hr, sr.id);
        }
        syncStagePlannedCostsFromHours(projectId);
        syncProjectTotalBudgetFromStages(projectId);
      }
      if (nextName !== st.stage_name) {
        if (proj.current_stage === st.stage_name) {
          db.prepare(`UPDATE projects SET current_stage = ? WHERE id = ?`).run(nextName, projectId);
        }
        db.prepare(
          `UPDATE project_role_demands SET stage_name = ? WHERE project_id = ? AND stage_name = ?`
        ).run(nextName, projectId, st.stage_name);
        db.prepare(
          `UPDATE dispatches SET stage_name = ? WHERE project_id = ? AND stage_name = ?`
        ).run(nextName, projectId, st.stage_name);
        db.prepare(
          `UPDATE timesheets SET stage_name = ? WHERE project_id = ? AND stage_name = ?`
        ).run(nextName, projectId, st.stage_name);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }


    writeAuditLog({
      module: '阶段流转',
      action: '编辑项目阶段',
      targetCode: proj.project_code,
      detail: `项目 ${proj.name} 阶段「${st.stage_name}」更新为「${nextName}」（计划 ${nextHours}h）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

projectsAndDispatchRouter.delete(
  '/projects/:id/stages/:stageId',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const stageId = Number(req.params.stageId);
    const proj = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId) as
      | Record<string, any>
      | undefined;
    const st = db
      .prepare(`SELECT * FROM project_stages WHERE id = ? AND project_id = ?`)
      .get(stageId, projectId) as Record<string, any> | undefined;
    if (!proj || !st) {
      res.status(404).json({ error: '项目或阶段不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, proj, res)) return;
    if (['已终止', '归档'].includes(proj.status)) {
      res.status(400).json({ error: `项目「${proj.name}」当前状态为「${proj.status}」，不可删除阶段` });
      return;
    }
    if (st.stage_status === '已完成') {
      res.status(400).json({ error: `阶段「${st.stage_name}」已完成，不可删除` });
      return;
    }
    const totalStages = (
      db.prepare(`SELECT COUNT(*) as cnt FROM project_stages WHERE project_id = ?`).get(projectId) as {
        cnt: number;
      }
    ).cnt;
    if (totalStages <= 1) {
      res.status(400).json({ error: '至少保留 1 个阶段，无法删除' });
      return;
    }
    if (proj.current_stage === st.stage_name) {
      res.status(400).json({ error: '不能删除当前所处阶段，请先流转至其他阶段' });
      return;
    }
    const usedDisp = (
      db
        .prepare(`SELECT COUNT(*) as cnt FROM dispatches WHERE project_id = ? AND stage_name = ?`)
        .get(projectId, st.stage_name) as { cnt: number }
    ).cnt;
    const usedTs = (
      db
        .prepare(`SELECT COUNT(*) as cnt FROM timesheets WHERE project_id = ? AND stage_name = ?`)
        .get(projectId, st.stage_name) as { cnt: number }
    ).cnt;
    const usedDemands = (
      db
        .prepare(`SELECT COUNT(*) as cnt FROM project_role_demands WHERE project_id = ? AND stage_name = ?`)
        .get(projectId, st.stage_name) as { cnt: number }
    ).cnt;
    if (usedDisp > 0 || usedTs > 0 || usedDemands > 0) {
      res.status(400).json({
        error: `阶段「${st.stage_name}」已有 ${usedDemands} 条岗位需求 / ${usedDisp} 条派工 / ${usedTs} 条报工记录，禁止删除`,
      });
      return;
    }

    db.exec('BEGIN');
    try {
      db.prepare(`DELETE FROM project_stages WHERE id = ?`).run(stageId);
      const remain = db
        .prepare(`SELECT id FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`)
        .all(projectId) as { id: number }[];
      remain.forEach((r, idx) => {
        db.prepare(`UPDATE project_stages SET stage_order = ? WHERE id = ?`).run(idx + 1, r.id);
      });
      const remainDetails = db
        .prepare(`SELECT id, hours_ratio, cost_ratio FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`)
        .all(projectId) as { id: number; hours_ratio: number; cost_ratio: number }[];
      const sumRemH = remainDetails.reduce((s, x) => s + Math.max(0, Number(x.hours_ratio || 0)), 0);
      const sumRemC = remainDetails.reduce((s, x) => s + Math.max(0, Number(x.cost_ratio || 0)), 0);
      if (sumRemH > 0 && Math.abs(sumRemH - 100) > 0.5) {
        const updRem = db.prepare(`UPDATE project_stages SET hours_ratio = ?, cost_ratio = ? WHERE id = ?`);
        for (const x of remainDetails) {
          const hr = Math.round((Math.max(0, Number(x.hours_ratio || 0)) / sumRemH) * 1000) / 10;
          const cr = sumRemC > 0 ? Math.round((Math.max(0, Number(x.cost_ratio || 0)) / sumRemC) * 1000) / 10 : hr;
          updRem.run(hr, cr, x.id);
        }
      }
      syncProjectStageDemandHours(projectId);
      syncProjectTotalBudgetFromStages(projectId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }


    writeAuditLog({
      module: '阶段流转',
      action: '删除项目阶段',
      targetCode: proj.project_code,
      detail: `删除项目 ${proj.name} 阶段「${st.stage_name}」`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

// ==================== 2. 项目组成员管理（立项建组 + Core 软预警） ====================
projectsAndDispatchRouter.get('/projects/:id/members', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const user = req.user!;
  const proj = db
    .prepare(`SELECT id, pm_user_id, is_open_pool, status FROM projects WHERE id = ?`)
    .get(id) as Record<string, any> | undefined;
  if (!proj) {
    res.status(404).json({ error: '项目不存在' });
    return;
  }
  const access = resolveProjectViewerAccess(user, proj);
  if (!access.allowed) {
    res.status(403).json({
      error: user.role === 'pm' ? '权限不足：仅可查看本人负责、参与或开放认领池项目' : '权限不足：您不在该项目组内',
    });
    return;
  }
  if (access.hideUnjoinedDetails) {
    res.json({ members: [] });
    return;
  }
  const rows = db
    .prepare(
      `SELECT pm.*, e.engineer_code, e.name as engineer_name, e.resource_type, e.home_business,
              ${access.stripFinancials ? '' : 'e.standard_rate,'}
              e.status as engineer_status
       FROM project_members pm
       JOIN engineers e ON e.id = pm.engineer_id
       WHERE pm.project_id = ?
       ORDER BY CASE WHEN pm.member_status = '在组' THEN 0 ELSE 1 END, pm.id ASC`
    )
    .all(id);
  res.json({ members: rows });
});

function parseCsvRow(line: string): string[] {
  const result: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  result.push(cur.trim());
  return result;
}

function pickAutoDemandSlotForBatch(
  projectId: number,
  jobRole: string,
  expLevel: string
): number | null {
  const demands = db
    .prepare(
      `SELECT d.id, d.job_role, d.exp_level, d.demand_headcount,
              (SELECT COUNT(*) FROM project_members pm
               WHERE pm.project_id = d.project_id AND pm.demand_id = d.id AND pm.member_status = '在组') AS assigned_count
       FROM project_role_demands d
       WHERE d.project_id = ?
       ORDER BY d.id ASC`
    )
    .all(projectId) as Array<{
    id: number;
    job_role: string;
    exp_level: string;
    demand_headcount: number;
    assigned_count: number;
  }>;

  const available = demands.filter(
    (d) => Number(d.assigned_count || 0) < Number(d.demand_headcount || 1)
  );
  if (available.length === 0) return null;

  const exact = available.find((d) => d.job_role === jobRole && d.exp_level === expLevel);
  if (exact) return exact.id;
  const sameRole = available.find((d) => d.job_role === jobRole);
  if (sameRole) return sameRole.id;
  return null;
}

function validateAndInsertMemberInTx(params: {
  projectId: number;
  eng: Record<string, any>;
  memberRole: string;
  assignedJobRole: string;
  demandId?: number | null;
  autoMatchDemand?: boolean;
  estimatedHours?: number | null;
  changeReason: string;
  notes?: string;
}): { id: number; memberCode: string; demandId: number | null } {
  const {
    projectId,
    eng,
    memberRole,
    assignedJobRole,
    demandId,
    autoMatchDemand = false,
    estimatedHours,
    changeReason,
    notes,
  } = params;

  if (Number(eng.is_active ?? 1) === 0) {
    throw new Error(`工程师「${eng.name}」账号已停用，不可加入项目组`);
  }
  if (!(MEMBER_ROLES as readonly string[]).includes(memberRole)) {
    throw new Error(`无效的组内角色：${memberRole}（允许：${MEMBER_ROLES.join('/')}）`);
  }
  if (!(JOB_ROLES as readonly string[]).includes(assignedJobRole)) {
    throw new Error(`无效的承担岗位：${assignedJobRole}（允许：${JOB_ROLES.join('/')}）`);
  }

  let resolvedDemandId: number | null = null;
  if (demandId !== undefined && demandId !== null) {
    const demCheck = db
      .prepare(`SELECT id FROM project_role_demands WHERE id = ? AND project_id = ?`)
      .get(demandId, projectId);
    if (!demCheck) {
      throw new Error('所选岗位需求槽位不属于当前项目');
    }
    resolvedDemandId = demandId;
  }

  let resolvedEstHours: number | null = null;
  if (estimatedHours !== undefined && estimatedHours !== null) {
    if (!Number.isFinite(estimatedHours) || estimatedHours < 0) {
      throw new Error('预估投入工时必须为非负数字');
    }
    resolvedEstHours = estimatedHours;
  }

  const activeDup = db
    .prepare(
      `SELECT id FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
    )
    .get(projectId, Number(eng.id));
  if (activeDup) {
    throw new Error(`${eng.name} 已在当前项目组中（在组状态）`);
  }

  // F01 严格校验：Core 跨业务成员必须先完成借用审批（状态='通过'）才可入组
  const borrowInfo = requireApprovedCoreBorrow(Number(eng.id), projectId);

  // 全部前置校验通过后再自动匹配未满槽位，避免失败行吞槽位或事务内双重计数
  if (resolvedDemandId === null && autoMatchDemand) {
    resolvedDemandId = pickAutoDemandSlotForBatch(projectId, assignedJobRole, eng.exp_level);
  }

  const today = getLocalDateStr();
  const memCode = nextCode('MEM', 'project_members', 'member_code');

  const r = db
    .prepare(
      `INSERT INTO project_members
        (member_code, project_id, engineer_id, member_role, assigned_job_role, exp_level, join_date, member_status, borrow_request_id, demand_id, estimated_hours, change_reason, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, '在组', ?, ?, ?, ?, ?)`
    )
    .run(
      memCode,
      projectId,
      Number(eng.id),
      memberRole,
      assignedJobRole,
      eng.exp_level,
      today,
      borrowInfo.borrowId || null,
      resolvedDemandId,
      resolvedEstHours,
      changeReason ||
        (borrowInfo.approvalCode ? `借用审批 ${borrowInfo.approvalCode} 通过入组` : '项目组新增成员'),
      notes || ''
    );

  if (borrowInfo.required && borrowInfo.approvalCode) {
    db.prepare(
      `UPDATE projects SET core_borrowed = 1, borrow_approval_code = CASE WHEN borrow_approval_code = '' THEN ? ELSE borrow_approval_code END WHERE id = ?`
    ).run(borrowInfo.approvalCode, projectId);
  }

  if (resolvedDemandId) {
    const demRow = db
      .prepare(`SELECT id, demand_headcount FROM project_role_demands WHERE id = ?`)
      .get(resolvedDemandId) as { id: number; demand_headcount: number } | undefined;
    if (demRow) {
      const inCnt = (
        db
          .prepare(
            `SELECT COUNT(*) as c FROM project_members WHERE project_id = ? AND demand_id = ? AND member_status = '在组'`
          )
          .get(projectId, demRow.id) as { c: number }
      ).c;
      const nextFulfill = inCnt >= demRow.demand_headcount ? '已到位' : inCnt > 0 ? '部分到位' : '待到位';
      db.prepare(`UPDATE project_role_demands SET fulfill_status = ? WHERE id = ?`).run(nextFulfill, demRow.id);
    }
  }

  return { id: Number(r.lastInsertRowid), memberCode: memCode, demandId: resolvedDemandId };
}

projectsAndDispatchRouter.post(
  '/projects/:id/members',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const { engineerId, memberRole, assignedJobRole, demandId, estimatedHours, changeReason, notes } =
      req.body || {};
    if (!engineerId || !memberRole || !assignedJobRole) {
      res.status(400).json({ error: '工程师、组内角色、承担岗位为必填项' });
      return;
    }
    if (!(MEMBER_ROLES as readonly string[]).includes(String(memberRole))) {
      res.status(400).json({ error: `无效的组内角色：${memberRole}` });
      return;
    }
    if (!(JOB_ROLES as readonly string[]).includes(String(assignedJobRole))) {
      res.status(400).json({ error: `无效的承担岗位：${assignedJobRole}` });
      return;
    }
    let resolvedDemandId: number | null = null;
    if (demandId !== undefined && demandId !== null && String(demandId).trim() !== '') {
      const dIdNum = Number(demandId);
      const demCheck = db
        .prepare(`SELECT id FROM project_role_demands WHERE id = ? AND project_id = ?`)
        .get(dIdNum, projectId);
      if (!demCheck) {
        res.status(400).json({ error: '所选岗位需求槽位不属于当前项目' });
        return;
      }
      resolvedDemandId = dIdNum;
    }
    let resolvedEstHours: number | null = null;
    if (estimatedHours !== undefined && estimatedHours !== null && String(estimatedHours).trim() !== '') {
      const estNum = Number(estimatedHours);
      if (!Number.isFinite(estNum) || estNum < 0) {
        res.status(400).json({ error: '预估投入工时必须为非负数字' });
        return;
      }
      resolvedEstHours = estNum;
    }
    const projCheck = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId) as
      | Record<string, any>
      | undefined;
    if (!projCheck) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, projCheck, res)) return;
    if (['暂停', '已终止', '归档'].includes(projCheck.status)) {
      res.status(400).json({ error: `项目「${projCheck.name}」当前状态为「${projCheck.status}」，不可新增项目组成员` });
      return;
    }

    const eng = db
      .prepare(`SELECT * FROM engineers WHERE id = ?`)
      .get(Number(engineerId)) as Record<string, any> | undefined;
    if (!eng) {
      res.status(404).json({ error: '工程师不存在' });
      return;
    }
    if (Number(eng.is_active ?? 1) === 0) {
      res.status(400).json({ error: `工程师「${eng.name}」账号已停用，不可加入项目组` });
      return;
    }

    const activeDup = db
      .prepare(
        `SELECT id FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
      )
      .get(projectId, Number(engineerId));
    if (activeDup) {
      res.status(400).json({ error: `${eng.name} 已在当前项目组中（在组状态）` });
      return;
    }

    const today = getLocalDateStr();
    const memCode = nextCode('MEM', 'project_members', 'member_code');

    // F01 严格校验：Core 跨业务成员必须先完成借用审批（状态='通过'）才可入组
    let borrowInfo: { required: boolean; borrowId?: number; approvalCode?: string };
    try {
      borrowInfo = requireApprovedCoreBorrow(Number(engineerId), projectId);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Core 跨业务借用未审批' });
      return;
    }

    let insertedMemberId = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = db
        .prepare(
          `INSERT INTO project_members
            (member_code, project_id, engineer_id, member_role, assigned_job_role, exp_level, join_date, member_status, borrow_request_id, demand_id, estimated_hours, change_reason, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, '在组', ?, ?, ?, ?, ?)`
        )
        .run(
          memCode,
          projectId,
          Number(engineerId),
          memberRole,
          assignedJobRole,
          eng.exp_level,
          today,
          borrowInfo.borrowId || null,
          resolvedDemandId,
          resolvedEstHours,
          changeReason ||
            (borrowInfo.approvalCode
              ? `借用审批 ${borrowInfo.approvalCode} 通过入组`
              : '项目组新增成员'),
          notes || ''
        );
      insertedMemberId = Number(r.lastInsertRowid);

      refreshProjectCoreBorrowed(projectId);
      if (resolvedDemandId) {
        recalcDemandFulfillStatus(projectId, resolvedDemandId);
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }

    writeAuditLog({
      module: '项目组成员',
      action: '新增入组',
      targetCode: memCode,
      detail: `工程师 ${eng.name} 加入项目 #${projectId}（${memberRole} / ${assignedJobRole}），原因：${changeReason || '项目组新增成员'}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });

    res.status(201).json({ id: insertedMemberId, memberCode: memCode });
  }
);

projectsAndDispatchRouter.post(
  '/projects/:id/members/batch',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const {
      items,
      engineerIds,
      memberRole: bodyMemberRole,
      defaultMemberRole,
      changeReason: bodyReason,
      notes: bodyNotes,
      autoMatchDemand = true,
    } = req.body || {};

    const cleanReason = String(bodyReason || '').trim();
    if (!cleanReason) {
      res.status(400).json({ error: '请填写统一的入组原因' });
      return;
    }

    const projCheck = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId) as
      | Record<string, any>
      | undefined;
    if (!projCheck) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, projCheck, res)) return;
    if (['暂停', '已终止', '归档'].includes(projCheck.status)) {
      res
        .status(400)
        .json({ error: `项目「${projCheck.name}」当前状态为「${projCheck.status}」，不可批量新增项目组成员` });
      return;
    }

    const rawItems: Array<{
      engineerId: number;
      memberRole?: string;
      assignedJobRole?: string;
      demandId?: number | null;
      estimatedHours?: number | null;
      changeReason?: string;
      notes?: string;
    }> = Array.isArray(items)
      ? items.map((it: any) => ({
          engineerId: Number(it?.engineerId),
          memberRole: it?.memberRole,
          assignedJobRole: it?.assignedJobRole,
          demandId: it?.demandId != null && String(it.demandId).trim() !== '' ? Number(it.demandId) : null,
          estimatedHours:
            it?.estimatedHours != null && String(it.estimatedHours).trim() !== ''
              ? Number(it.estimatedHours)
              : null,
          changeReason: it?.changeReason,
          notes: it?.notes,
        }))
      : Array.isArray(engineerIds)
      ? engineerIds.map((id: any) => ({ engineerId: Number(id) }))
      : [];

    if (rawItems.length === 0) {
      res.status(400).json({ error: '请至少选择 1 名工程师' });
      return;
    }
    if (rawItems.length > 200) {
      res.status(400).json({ error: '单次批量加入项目组最多支持 200 名工程师' });
      return;
    }

    const fallbackMemberRole = String(defaultMemberRole || bodyMemberRole || '协助工程师').trim() || '协助工程师';
    const added: Array<{
      id: number;
      memberCode: string;
      engineerId: number;
      engineerCode: string;
      engineerName: string;
      assignedJobRole: string;
      memberRole: string;
      demandId: number | null;
    }> = [];
    const failed: Array<{
      engineerId: number;
      engineerCode?: string;
      engineerName?: string;
      reason: string;
    }> = [];

    db.exec('BEGIN IMMEDIATE');
    try {
      const seenEngIds = new Set<number>();
      for (const item of rawItems) {
        const eid = Number(item.engineerId);
        if (!Number.isInteger(eid) || eid <= 0) {
          failed.push({ engineerId: eid || 0, reason: '无效的工程师 ID' });
          continue;
        }
        const eng = db.prepare(`SELECT * FROM engineers WHERE id = ?`).get(eid) as
          | Record<string, any>
          | undefined;
        if (!eng) {
          failed.push({ engineerId: eid, reason: `工程师 ID=${eid} 不存在` });
          continue;
        }
        if (seenEngIds.has(eid)) {
          failed.push({
            engineerId: eid,
            engineerCode: eng.engineer_code,
            engineerName: eng.name,
            reason: `${eng.name}（${eng.engineer_code}）在本次提交中重复选择，已跳过`,
          });
          continue;
        }
        seenEngIds.add(eid);

        const roleToUse = String(item.memberRole || fallbackMemberRole).trim();
        const jobToUse = String(item.assignedJobRole || eng.job_role || '').trim();
        const reasonToUse = String(item.changeReason || cleanReason).trim() || cleanReason;
        const notesToUse = String(item.notes ?? bodyNotes ?? '').trim();

        try {
          const inserted = validateAndInsertMemberInTx({
            projectId,
            eng,
            memberRole: roleToUse,
            assignedJobRole: jobToUse,
            demandId: item.demandId ?? null,
            autoMatchDemand: Boolean(autoMatchDemand),
            estimatedHours: item.estimatedHours ?? null,
            changeReason: reasonToUse,
            notes: notesToUse,
          });
          added.push({
            id: inserted.id,
            memberCode: inserted.memberCode,
            engineerId: eid,
            engineerCode: eng.engineer_code,
            engineerName: eng.name,
            assignedJobRole: jobToUse,
            memberRole: roleToUse,
            demandId: inserted.demandId,
          });
        } catch (err: any) {
          failed.push({
            engineerId: eid,
            engineerCode: eng.engineer_code,
            engineerName: eng.name,
            reason: err?.message || '入组校验失败',
          });
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }

    if (added.length === 0) {
      res.status(400).json({
        error: failed[0]?.reason || '没有可加入项目组的有效工程师',
        addedCount: 0,
        failedCount: failed.length,
        added: [],
        failed,
      });
      return;
    }

    writeAuditLog({
      module: '项目组成员',
      action: '批量新增入组',
      targetCode: projCheck.project_code,
      detail: `项目 ${projCheck.name} 批量新增入组 ${added.length} 人（${added
        .map((a) => `${a.engineerName}[${a.engineerCode}]`)
        .join('、')}）${failed.length > 0 ? `；跳过 ${failed.length} 人` : ''}，原因：${cleanReason}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });

    res.json({
      addedCount: added.length,
      failedCount: failed.length,
      added,
      failed,
    });
  }
);

projectsAndDispatchRouter.get(
  '/projects/:id/members/import-template',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const projCheck = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId) as
      | Record<string, any>
      | undefined;
    if (!projCheck) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, projCheck, res)) return;

    const headers = [
      '工程师工号*(必填)',
      '姓名(参考·可选)',
      `组内角色(${MEMBER_ROLES.join('/')}·默认协助工程师)`,
      `承担岗位(留空默认取档案主岗位:${JOB_ROLES.join('/')})`,
      '入组原因(留空默认批量导入入组)',
      '预估工时(h·计划外可选)',
      '备注(可选)',
    ];
    const sample1 = [
      'EXAMPLE-001',
      '示例工程师甲(导入自动跳过)',
      '协助工程师',
      '机械',
      '阶段启动批量入组',
      '',
      '示例行可删除或保留',
    ];
    const sample2 = [
      'EXAMPLE-002',
      '示例工程师乙(导入自动跳过)',
      '主责工程师',
      '',
      '电气调试支援',
      '40',
      '',
    ];
    const csvLines = [headers, sample1, sample2]
      .map((row) => row.map((c) => escapeCsvCell(c)).join(','))
      .join('\r\n');

    const asciiCode =
      String(projCheck.project_code || projectId).replace(/[^A-Za-z0-9._-]/g, '_') ||
      String(projectId);
    const utf8Name = encodeURIComponent(`project_${projCheck.project_code}_members_template.csv`);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="project_${asciiCode}_members_template.csv"; filename*=UTF-8''${utf8Name}`
    );
    res.send('\uFEFF' + csvLines);
  }
);

projectsAndDispatchRouter.post(
  '/projects/:id/members/import-csv',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const {
      csvText,
      defaultChangeReason = 'CSV批量导入入组',
      autoMatchDemand = true,
    } = req.body || {};

    if (!csvText || !String(csvText).trim()) {
      res.status(400).json({ error: '请先选择或粘贴 CSV 文件内容' });
      return;
    }

    const projCheck = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId) as
      | Record<string, any>
      | undefined;
    if (!projCheck) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, projCheck, res)) return;
    if (['暂停', '已终止', '归档'].includes(projCheck.status)) {
      res
        .status(400)
        .json({ error: `项目「${projCheck.name}」当前状态为「${projCheck.status}」，不可批量导入项目组成员` });
      return;
    }

    const lines = splitCsvRecords(String(csvText));
    if (lines.length < 2) {
      res.status(400).json({ error: 'CSV 至少需要表头行和 1 行数据' });
      return;
    }
    if (lines.length - 1 > 200) {
      res.status(400).json({ error: `单次 CSV 导入最多支持 200 条明细行（当前 ${lines.length - 1} 行），请分批导入` });
      return;
    }

    const headers = parseCsvRow(lines[0]).map((h) => h.replace(/\*/g, '').trim());
    const findCol = (kws: string[]) => {
      for (const k of kws) {
        const idx = headers.findIndex((h) => h.toLowerCase().includes(k.toLowerCase()));
        if (idx >= 0) return idx;
      }
      return -1;
    };

    const idxCode = findCol(['工程师工号', '工号', 'engineer_code', 'code']);
    const idxName = findCol(['姓名', 'name']);
    const idxMemberRole = findCol(['组内角色', '成员角色', 'member_role']);
    const idxJobRole = findCol(['承担岗位', '岗位', 'job_role']);
    const idxReason = findCol(['入组原因', '原因', 'reason']);
    const idxEstHours = findCol(['预估工时', '工时', 'estimated_hours']);
    const idxNotes = findCol(['备注', 'notes']);

    if (idxCode < 0) {
      res.status(400).json({ error: 'CSV 缺少必填表头「工程师工号」，请先下载最新模板' });
      return;
    }

    const fallbackReason = String(defaultChangeReason || 'CSV批量导入入组').trim() || 'CSV批量导入入组';
    let skippedExamples = 0;
    const added: Array<{
      id: number;
      memberCode: string;
      engineerId: number;
      engineerCode: string;
      engineerName: string;
      assignedJobRole: string;
      memberRole: string;
      demandId: number | null;
    }> = [];
    const failed: Array<{
      row: number;
      engineerCode: string;
      engineerName: string;
      reason: string;
    }> = [];

    db.exec('BEGIN IMMEDIATE');
    try {
      const seenCodes = new Set<string>();
      const findEngByCodeStmt = db.prepare(
        `SELECT * FROM engineers WHERE LOWER(TRIM(engineer_code)) = LOWER(TRIM(?)) LIMIT 1`
      );

      for (let i = 1; i < lines.length; i++) {
        const cols = parseCsvRow(lines[i]);
        const rowNum = i + 1;
        const empCode = String(cols[idxCode] || '').trim();
        const refName = idxName >= 0 ? String(cols[idxName] || '').trim() : '';

        if (!empCode && cols.every((c) => !String(c || '').trim())) continue;
        if (empCode.toUpperCase().startsWith('EXAMPLE-')) {
          skippedExamples += 1;
          continue;
        }
        if (!empCode) {
          failed.push({
            row: rowNum,
            engineerCode: '',
            engineerName: refName,
            reason: `第 ${rowNum} 行缺少必填项「工程师工号」`,
          });
          continue;
        }

        const codeKey = empCode.toLowerCase();
        if (seenCodes.has(codeKey)) {
          failed.push({
            row: rowNum,
            engineerCode: empCode,
            engineerName: refName,
            reason: `第 ${rowNum} 行工号 ${empCode} 在 CSV 中重复出现，已跳过`,
          });
          continue;
        }
        seenCodes.add(codeKey);

        const eng = findEngByCodeStmt.get(empCode) as Record<string, any> | undefined;
        if (!eng) {
          failed.push({
            row: rowNum,
            engineerCode: empCode,
            engineerName: refName,
            reason: `第 ${rowNum} 行未找到工号为「${empCode}」的工程师档案`,
          });
          continue;
        }
        if (refName && refName !== String(eng.name || '').trim()) {
          failed.push({
            row: rowNum,
            engineerCode: empCode,
            engineerName: refName,
            reason: `第 ${rowNum} 行工号「${empCode}」对应工程师「${eng.name}」，与所填姓名「${refName}」不一致，请核对工号`,
          });
          continue;
        }

        const memberRole =
          (idxMemberRole >= 0 ? String(cols[idxMemberRole] || '').trim() : '') || '协助工程师';
        const assignedJobRole =
          (idxJobRole >= 0 ? String(cols[idxJobRole] || '').trim() : '') || String(eng.job_role || '').trim();
        const reason =
          (idxReason >= 0 ? String(cols[idxReason] || '').trim() : '') || fallbackReason;
        const estRaw = idxEstHours >= 0 ? String(cols[idxEstHours] || '').trim() : '';
        let estNum: number | null = null;
        if (estRaw !== '') {
          const parsedEst = Number(estRaw);
          if (!Number.isFinite(parsedEst) || parsedEst < 0) {
            failed.push({
              row: rowNum,
              engineerCode: empCode,
              engineerName: eng.name,
              reason: `第 ${rowNum} 行预估工时「${estRaw}」无效，必须为非负数字`,
            });
            continue;
          }
          estNum = parsedEst;
        }
        const notes = idxNotes >= 0 ? String(cols[idxNotes] || '').trim() : '';

        try {
          const inserted = validateAndInsertMemberInTx({
            projectId,
            eng,
            memberRole,
            assignedJobRole,
            demandId: null,
            autoMatchDemand: Boolean(autoMatchDemand),
            estimatedHours: estNum,
            changeReason: reason,
            notes,
          });
          added.push({
            id: inserted.id,
            memberCode: inserted.memberCode,
            engineerId: Number(eng.id),
            engineerCode: eng.engineer_code,
            engineerName: eng.name,
            assignedJobRole,
            memberRole,
            demandId: inserted.demandId,
          });
        } catch (err: any) {
          failed.push({
            row: rowNum,
            engineerCode: empCode,
            engineerName: eng.name,
            reason: `第 ${rowNum} 行（${eng.name}）：${err?.message || '入组校验失败'}`,
          });
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }

    if (added.length === 0) {
      if (failed.length === 0) {
        res.status(400).json({ error: '未检测到可导入的工程师数据行（示例行已自动跳过）' });
        return;
      }
      res.status(400).json({
        error: failed[0].reason,
        addedCount: 0,
        failedCount: failed.length,
        skippedExamples,
        added: [],
        failed,
      });
      return;
    }

    writeAuditLog({
      module: '项目组成员',
      action: 'CSV批量导入入组',
      targetCode: projCheck.project_code,
      detail: `项目 ${projCheck.name} CSV 批量导入成员 ${added.length} 人（${added
        .map((a) => `${a.engineerName}[${a.engineerCode}]`)
        .join('、')}）${failed.length > 0 ? `；跳过异常 ${failed.length} 行` : ''}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });

    res.json({
      addedCount: added.length,
      failedCount: failed.length,
      skippedExamples,
      added,
      failed,
    });
  }
);

projectsAndDispatchRouter.patch(
  '/projects/:id/members/:memberId',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const memberId = Number(req.params.memberId);
    const { memberRole, assignedJobRole, memberStatus, demandId, estimatedHours, changeReason } = req.body || {};

    const existing = db
      .prepare(`SELECT * FROM project_members WHERE id = ? AND project_id = ?`)
      .get(memberId, projectId) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '项目组成员记录不存在' });
      return;
    }
    const projCheck = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId) as
      | Record<string, any>
      | undefined;
    if (projCheck && !assertCanManageProject(req.user!, projCheck, res)) return;
    if (projCheck && ['暂停', '已终止', '归档'].includes(projCheck.status)) {
      res.status(400).json({ error: `项目「${projCheck.name}」当前状态为「${projCheck.status}」，不可变更项目组成员状态` });
      return;
    }
    if (!String(changeReason || '').trim()) {
      res.status(400).json({ error: '成员退出或角色调整必须填写变更原因（留痕要求）' });
      return;
    }

    const nextStatus = memberStatus ?? existing.member_status;
    if (!['在组', '已退出'].includes(nextStatus)) {
      res.status(400).json({ error: '成员状态必须为「在组」或「已退出」' });
      return;
    }

    let restoreBorrowInfo: { required: boolean; borrowId?: number; approvalCode?: string } = { required: false };
    let restoredEngExpLevel = existing.exp_level;
    if (existing.member_status === '已退出' && nextStatus === '在组') {
      if (projCheck && ['已终止', '归档'].includes(projCheck.status)) {
        res.status(400).json({ error: `项目「${projCheck.name}」当前状态为「${projCheck.status}」，不可恢复成员入组` });
        return;
      }
      const restoreEng = db
        .prepare(`SELECT id, name, exp_level, is_active FROM engineers WHERE id = ?`)
        .get(existing.engineer_id) as { id: number; name: string; exp_level: string; is_active?: number } | undefined;
      if (!restoreEng || Number(restoreEng.is_active ?? 1) === 0) {
        res.status(400).json({ error: `工程师「${restoreEng?.name || existing.engineer_id}」档案已停用，不可恢复入组` });
        return;
      }
      restoredEngExpLevel = restoreEng.exp_level;
      const dupActive = db
        .prepare(
          `SELECT id FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组' AND id != ?`
        )
        .get(projectId, existing.engineer_id, memberId);
      if (dupActive) {
        res.status(400).json({ error: '该工程师已在当前项目组中（在组状态）' });
        return;
      }
      try {
        restoreBorrowInfo = requireApprovedCoreBorrow(existing.engineer_id, projectId);
      } catch (err: any) {
        res.status(400).json({ error: err?.message || 'Core 跨业务借用未审批，不可恢复入组' });
        return;
      }
    }

    const todayLocal = getLocalDateStr();
    const exitDate =
      nextStatus === '已退出'
        ? existing.exit_date || todayLocal
        : '';
    const isRestoringMember = existing.member_status === '已退出' && nextStatus === '在组';

    let nextDemandId: number | null = existing.demand_id ?? null;
    if (demandId !== undefined) {
      if (demandId === null || String(demandId).trim() === '') {
        nextDemandId = null;
      } else {
        const dIdNum = Number(demandId);
        const demCheck = db
          .prepare(`SELECT id FROM project_role_demands WHERE id = ? AND project_id = ?`)
          .get(dIdNum, projectId);
        if (!demCheck) {
          res.status(400).json({ error: '所选岗位需求槽位不属于当前项目' });
          return;
        }
        nextDemandId = dIdNum;
      }
    }
    let nextEstHours: number | null = existing.estimated_hours ?? null;
    if (estimatedHours !== undefined) {
      if (estimatedHours === null || String(estimatedHours).trim() === '') {
        nextEstHours = null;
      } else {
        const estNum = Number(estimatedHours);
        if (!Number.isFinite(estNum) || estNum < 0) {
          res.status(400).json({ error: '预估投入工时必须为非负数字' });
          return;
        }
        nextEstHours = estNum;
      }
    }

    if (memberRole !== undefined && !(MEMBER_ROLES as readonly string[]).includes(String(memberRole))) {
      res.status(400).json({ error: `无效的组内角色：${memberRole}` });
      return;
    }
    if (assignedJobRole !== undefined && !(JOB_ROLES as readonly string[]).includes(String(assignedJobRole))) {
      res.status(400).json({ error: `无效的承担岗位：${assignedJobRole}` });
      return;
    }

    const exitAffectedWeeks = new Set<string>();
    db.exec('BEGIN');
    try {
      if (isRestoringMember) {
        const memCode = nextCode('MEM', 'project_members', 'member_code');
        db.prepare(
          `INSERT INTO project_members
             (member_code, project_id, engineer_id, member_role, assigned_job_role, exp_level, join_date, exit_date, member_status, borrow_request_id, demand_id, estimated_hours, change_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, '', '在组', ?, ?, ?, ?)`
        ).run(
          memCode,
          projectId,
          existing.engineer_id,
          memberRole ?? existing.member_role,
          assignedJobRole ?? existing.assigned_job_role,
          restoredEngExpLevel,
          todayLocal,
          restoreBorrowInfo.borrowId || null,
          nextDemandId,
          nextEstHours,
          String(changeReason).trim()
        );
      } else {
        db.prepare(
          `UPDATE project_members
           SET member_role = ?, assigned_job_role = ?, member_status = ?,
               exit_date = ?,
               demand_id = ?, estimated_hours = ?, change_reason = ?
           WHERE id = ?`
        ).run(
          memberRole ?? existing.member_role,
          assignedJobRole ?? existing.assigned_job_role,
          nextStatus,
          exitDate,
          nextDemandId,
          nextEstHours,
          String(changeReason).trim(),
          memberId
        );
      }

      if (existing.member_status === '在组' && nextStatus === '已退出') {
        const nowStr = getLocalDateTimeStr();
        const pendingExitTs = db
          .prepare(
            `SELECT id, engineer_id, work_date, report_cycle_type, week_code FROM timesheets
             WHERE project_id = ? AND engineer_id = ? AND status = '待审'`
          )
          .all(projectId, existing.engineer_id) as { id: number; engineer_id: number; work_date: string; report_cycle_type?: string; week_code?: string }[];
        for (const pts of pendingExitTs) {
          const tsMonths =
            String(pts.report_cycle_type || '每日报工') === '每周报工' && isValidWeekCode(normalizeWeekCode(pts.week_code || ''))
              ? Array.from(new Set(getIsoWeekDays(normalizeWeekCode(pts.week_code || '')).slice(0, 5).map((d) => d.slice(0, 7))))
              : [String(pts.work_date || '').trim().slice(0, 7)].filter((m) => /^\d{4}-\d{2}$/.test(m));
          if (getLockedMonthForEngineerMonths(pts.engineer_id, tsMonths, req.user!.role)) continue;
          db.prepare(
            `UPDATE timesheets SET status = '驳回', approver_name = ?, approved_at = ?, reject_reason = ? WHERE id = ?`
          ).run(
            req.user!.displayName,
            nowStr,
            `成员退组自动驳回待审报工：${String(changeReason).trim()}`,
            pts.id
          );
        }
        const openDisps = db
          .prepare(
            `SELECT * FROM dispatches
             WHERE project_id = ? AND engineer_id = ? AND dispatch_status NOT IN ('已完成', '已撤销', '已顺延')`
          )
          .all(projectId, existing.engineer_id) as Record<string, any>[];
        for (const disp of openDisps) {
          if (getLockedMonthForEngineerMonths(disp.engineer_id, extractDispatchMonths(disp), req.user!.role)) continue;
          const repAgg = db
            .prepare(
              `SELECT COALESCE(SUM(hours), 0) as cum FROM timesheets WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status != '驳回'`
            )
            .get(disp.id) as { cum: number };
          const cumReported = Number((repAgg?.cum || 0).toFixed(2));
          if (cumReported > 0) {
            db.prepare(
              `UPDATE dispatches
               SET dispatch_hours = ?, dispatch_status = '已完成', is_auto_settled = 1, coord_status = '无需协调',
                   coord_note = ?, revision_flag = '异常修订', revision_reason = ?
               WHERE id = ?`
            ).run(
              cumReported,
              `成员退组自动收口已报工时 ${cumReported}h`,
              `成员退组收口：${String(changeReason).trim()}`,
              disp.id
            );
          } else {
            db.prepare(
              `UPDATE dispatches
               SET dispatch_status = '已撤销', coord_status = '无需协调',
                   coord_note = '成员退组自动撤销', revision_flag = '异常修订', revision_reason = ?
               WHERE id = ?`
            ).run(`成员退组撤销：${String(changeReason).trim()}`, disp.id);
          }
          exitAffectedWeeks.add(disp.week_code);
        }
        const autoSettledWithPend = db
          .prepare(
            `SELECT id, engineer_id, week_code, dispatch_hours, dispatch_dates, plan_start_date, due_date FROM dispatches
             WHERE project_id = ? AND engineer_id = ? AND dispatch_status = '已完成' AND COALESCE(is_auto_settled, 0) = 1`
          )
          .all(projectId, existing.engineer_id) as Record<string, any>[];
        for (const ad of autoSettledWithPend) {
          if (getLockedMonthForEngineerMonths(ad.engineer_id, extractDispatchMonths(ad), req.user!.role)) continue;
          const rAgg = db
            .prepare(
              `SELECT COALESCE(SUM(CASE WHEN status != '驳回' THEN hours ELSE 0 END), 0) as cum,
                      SUM(CASE WHEN status = '驳回' AND COALESCE(reject_reason, '') NOT LIKE '%自动驳回%' THEN 1 ELSE 0 END) as manual_rej_cnt,
                      COALESCE(SUM(CASE WHEN status = '驳回' AND COALESCE(reject_reason, '') NOT LIKE '%自动驳回%' THEN hours ELSE 0 END), 0) as manual_rej_h
               FROM timesheets WHERE dispatch_id = ? AND work_category = '项目有效工时'`
            )
            .get(ad.id) as { cum: number; manual_rej_cnt: number; manual_rej_h: number };
          const remCum = Number(Number(rAgg?.cum || 0).toFixed(2));
          const manualRejCnt = Number(rAgg?.manual_rej_cnt || 0);
          const manualRejH = Number(Number(rAgg?.manual_rej_h || 0).toFixed(2));
          if (remCum === 0 && manualRejCnt === 0) {
            db.prepare(
              `UPDATE dispatches SET dispatch_status = '已撤销', coord_note = '成员退组驳回待审后自动撤销' WHERE id = ?`
            ).run(ad.id);
          } else {
            const targetH = Number((remCum + manualRejH).toFixed(2));
            if (targetH > 0 && targetH < Number(ad.dispatch_hours || 0) - 1e-6) {
              db.prepare(`UPDATE dispatches SET dispatch_hours = ? WHERE id = ?`).run(targetH, ad.id);
            }
          }
          exitAffectedWeeks.add(ad.week_code);
        }
      }
      refreshProjectCoreBorrowed(projectId);
      for (const dId of Array.from(new Set([existing.demand_id, nextDemandId].filter(Boolean)))) {
        recalcDemandFulfillStatus(projectId, Number(dId));
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    for (const wk of exitAffectedWeeks) {
      syncEngineerWeekOverDispatchStatus(existing.engineer_id, wk);
    }

    writeAuditLog({
      module: '项目组成员',
      action: nextStatus === '已退出' ? '成员退出' : '角色调整',
      targetCode: existing.member_code,
      detail: `成员记录 ${existing.member_code} 变更为 ${nextStatus} / ${memberRole ?? existing.member_role}，原因：${changeReason}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

// ==================== 3. 岗位等级需求与模板套用 ====================
projectsAndDispatchRouter.post(
  '/projects/:id/apply-template',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const proj = db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(projectId) as Record<string, any> | undefined;
    if (!proj) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, proj, res)) return;
    if (['已终止', '归档'].includes(proj.status)) {
      res.status(400).json({ error: `项目「${proj.name}」当前状态为「${proj.status}」，不可套用岗位模板` });
      return;
    }
    const existCnt = (
      db
        .prepare(`SELECT COUNT(*) as cnt FROM project_role_demands WHERE project_id = ?`)
        .get(projectId) as { cnt: number }
    ).cnt;
    if (existCnt > 0 && req.body?.force !== true) {
      res.status(400).json({
        error: `该项目已存在 ${existCnt} 条岗位需求，为防止重复叠加已拦截套用`,
      });
      return;
    }
    const tplCat = String(req.body?.templateCategory || proj.template_category || '').trim();
    const tplCnt = (
      db
        .prepare(`SELECT COUNT(*) as cnt FROM role_templates WHERE template_category = ?`)
        .get(tplCat) as { cnt: number }
    ).cnt;
    if (tplCnt === 0) {
      res.status(400).json({ error: `模板分类「${tplCat || '空'}」不存在或包含 0 条岗位需求，无法套用` });
      return;
    }

    let result: { insertedCount: number; totalHours: number };
    db.exec('BEGIN IMMEDIATE');
    try {
      if (req.body?.force === true && existCnt > 0) {
        db.prepare(`UPDATE project_members SET demand_id = NULL WHERE project_id = ?`).run(projectId);
        db.prepare(`DELETE FROM project_role_demands WHERE project_id = ?`).run(projectId);
      }
      result = applyTemplateToProjectInternal(projectId, tplCat);
      db.prepare(`UPDATE projects SET template_category = ?, template_hours = ? WHERE id = ?`).run(
        tplCat,
        result.totalHours,
        projectId
      );
      if (req.body?.force === true && existCnt > 0) {
        const newDems = db
          .prepare(`SELECT id, job_role, exp_level, demand_headcount FROM project_role_demands WHERE project_id = ? ORDER BY id ASC`)
          .all(projectId) as { id: number; job_role: string; exp_level: string; demand_headcount: number }[];
        const slotUsed = new Map<number, number>();
        const activeMems = db
          .prepare(`SELECT id, assigned_job_role, exp_level FROM project_members WHERE project_id = ? AND member_status = '在组' ORDER BY id ASC`)
          .all(projectId) as { id: number; assigned_job_role: string; exp_level: string }[];
        for (const m of activeMems) {
          const mRole = String(m.assigned_job_role || '').trim();
          const mLvl = normalizeExpLevel(m.exp_level) || String(m.exp_level || '').trim();
          const match =
            newDems.find((d) => d.job_role === mRole && d.exp_level === mLvl && (slotUsed.get(d.id) || 0) < d.demand_headcount) ||
            newDems.find((d) => d.job_role === mRole && (slotUsed.get(d.id) || 0) < d.demand_headcount) ||
            newDems.find((d) => d.job_role === mRole && d.exp_level === mLvl) ||
            newDems.find((d) => d.job_role === mRole);
          if (match) {
            slotUsed.set(match.id, (slotUsed.get(match.id) || 0) + 1);
            db.prepare(`UPDATE project_members SET demand_id = ? WHERE id = ?`).run(match.id, m.id);
          }
        }
        recalcAllProjectDemandFulfillStatuses(projectId);
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }

    writeAuditLog({
      module: '岗位需求',
      action: '套用标准模板',
      targetCode: proj.project_code,
      detail: `项目 ${proj.name} 套用 ${tplCat} 模板，新增 ${result.insertedCount} 条岗位需求（合计 ${result.totalHours}h）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json(result);
  }
);

projectsAndDispatchRouter.post(
  '/projects/:id/demands',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const {
      stageName,
      jobRole,
      expLevel,
      demandHeadcount,
      demandHours,
      fulfillStatus,
      planOnboardDate,
      specialRequirements,
      isKeyRole,
      planStartDate,
      planEndDate,
    } = req.body || {};

    if (!jobRole || !expLevel) {
      res.status(400).json({ error: '岗位和职级必须分开填写且不能为空' });
      return;
    }
    if (!(JOB_ROLES as readonly string[]).includes(String(jobRole))) {
      res.status(400).json({ error: `无效的岗位名称：${jobRole}` });
      return;
    }
    const cleanStart = String(planStartDate || '').trim();
    const cleanEnd = String(planEndDate || '').trim();
    const cleanOnboard = String(planOnboardDate || '').trim();
    if ((cleanStart && !cleanEnd) || (!cleanStart && cleanEnd)) {
      res.status(400).json({ error: '岗位需求独立起止日期必须成对填写或同时留空' });
      return;
    }
    if ((cleanStart && !isValidIsoDate(cleanStart)) || (cleanEnd && !isValidIsoDate(cleanEnd))) {
      res.status(400).json({ error: '岗位需求计划起止日期格式无效' });
      return;
    }
    if (cleanStart && cleanEnd && cleanEnd < cleanStart) {
      res.status(400).json({ error: '岗位需求计划结束日不能早于开始日' });
      return;
    }
    if (cleanOnboard && !isValidIsoDate(cleanOnboard)) {
      res.status(400).json({ error: '岗位需求计划到岗日期格式无效' });
      return;
    }
    if (fulfillStatus !== undefined && !['待到位', '部分到位', '已到位'].includes(String(fulfillStatus))) {
      res.status(400).json({ error: `无效的到位状态：${fulfillStatus}（仅允许：待到位 / 部分到位 / 已到位）` });
      return;
    }
    const normExpLevel = normalizeExpLevel(expLevel);
    if (!normExpLevel) {
      res.status(400).json({ error: `无效的职级：${expLevel}` });
      return;
    }
    const hcVal = demandHeadcount !== undefined ? Number(demandHeadcount) : 1;
    const hrVal = demandHours !== undefined ? Number(demandHours) : 0;
    if (!Number.isFinite(hcVal) || !Number.isInteger(hcVal) || hcVal < 1) {
      res.status(400).json({ error: '需求人数必须为大于等于 1 的整数' });
      return;
    }
    if (!Number.isFinite(hrVal) || hrVal < 0) {
      res.status(400).json({ error: '需求工时必须为非负数字' });
      return;
    }
    const proj = db
      .prepare(`SELECT name, project_code, project_category, pm_user_id, status FROM projects WHERE id = ?`)
      .get(projectId) as
      | { name: string; project_code: string; project_category: ProjectCategory; pm_user_id: number | null; status: string }
      | undefined;
    if (!proj) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, proj, res)) return;
    if (['已终止', '归档'].includes(proj.status)) {
      res.status(400).json({ error: '已终止或已归档项目不可新增岗位需求' });
      return;
    }
    const cleanStageInput = String(stageName || '').trim();
    let validStage = '全周期';
    if (cleanStageInput && cleanStageInput !== '全周期') {
      const stageRow = db
        .prepare(`SELECT stage_name, stage_status FROM project_stages WHERE project_id = ? AND stage_name = ?`)
        .get(projectId, cleanStageInput) as { stage_name: string; stage_status: string } | undefined;
      if (!stageRow) {
        res.status(400).json({ error: `阶段「${cleanStageInput}」不属于当前项目，无法绑定岗位需求` });
        return;
      }
      if (stageRow.stage_status === '已完成') {
        res.status(400).json({ error: `阶段「${cleanStageInput}」已完成，不可新增需求` });
        return;
      }
      validStage = stageRow.stage_name;
    }

    const sTag = getRoleSeries(jobRole);
    const keyFlag =
      isKeyRole !== undefined
        ? isKeyRole
          ? 1
          : 0
        : isDefaultKeyRole(jobRole, normExpLevel)
        ? 1
        : 0;

    let insertedDemId = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = db
        .prepare(
          `INSERT INTO project_role_demands
            (project_id, stage_name, job_role, exp_level, demand_headcount, demand_hours, series, is_key_role, plan_start_date, plan_end_date, fulfill_status, plan_onboard_date, special_requirements)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          projectId,
          validStage,
          jobRole,
          normExpLevel,
          hcVal,
          hrVal,
          sTag,
          keyFlag,
          cleanStart,
          cleanEnd,
          fulfillStatus || '待到位',
          cleanOnboard,
          specialRequirements || ''
        );
      insertedDemId = Number(r.lastInsertRowid);
      syncProjectStageDemandHours(projectId);
      syncProjectOverviewFromDemands(projectId);
      syncProjectTotalBudgetFromStages(projectId);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
    writeAuditLog({
      module: '岗位需求',
      action: '新增岗位需求',
      targetCode: proj?.project_code || `PRJ-${projectId}`,
      detail: `新增岗位需求 ${jobRole}-${expLevel}×${hcVal}（${hrVal}h，阶段：${validStage || '未指定'}）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.status(201).json({ id: insertedDemId });
  }
);

projectsAndDispatchRouter.patch(
  '/projects/:id/demands/:demandId',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const demandId = Number(req.params.demandId);
    const {
      demandHeadcount,
      demandHours,
      fulfillStatus,
      expLevel,
      jobRole,
      stageName,
      isKeyRole,
      planStartDate,
      planEndDate,
    } = req.body || {};
    const existing = db
      .prepare(`SELECT * FROM project_role_demands WHERE id = ? AND project_id = ?`)
      .get(demandId, projectId) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '岗位需求记录不存在' });
      return;
    }
    const projDem = db
      .prepare(`SELECT pm_user_id, name, status, project_category FROM projects WHERE id = ?`)
      .get(existing.project_id) as Record<string, any> | undefined;
    if (!projDem) {
      res.status(404).json({ error: '关联项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, projDem, res)) return;
    if (['已终止', '归档'].includes(projDem.status)) {
      res.status(400).json({ error: `项目「${projDem.name}」当前状态为「${projDem.status}」，不可修改岗位需求` });
      return;
    }
    if (demandHeadcount !== undefined && (!Number.isFinite(Number(demandHeadcount)) || !Number.isInteger(Number(demandHeadcount)) || Number(demandHeadcount) < 1)) {
      res.status(400).json({ error: '需求人数必须为大于等于 1 的整数' });
      return;
    }
    if (demandHours !== undefined && (!Number.isFinite(Number(demandHours)) || Number(demandHours) < 0)) {
      res.status(400).json({ error: '需求工时必须为非负数字' });
      return;
    }
    let nextExpLevel = existing.exp_level;
    if (expLevel !== undefined) {
      const norm = normalizeExpLevel(expLevel);
      if (!norm) {
        res.status(400).json({ error: `无效的职级：${expLevel}` });
        return;
      }
      nextExpLevel = norm;
    }
    const nextJobRole = String(jobRole ?? existing.job_role).trim();
    if (!nextJobRole || !JOB_ROLES.includes(nextJobRole as any)) {
      res.status(400).json({ error: `无效的岗位名称：${jobRole}` });
      return;
    }
    let nextStageName = existing.stage_name;
    if (stageName !== undefined) {
      const cleanSt = String(stageName).trim();
      if (!cleanSt || cleanSt === '全周期') {
        nextStageName = '全周期';
      } else {
        const stRow = db
          .prepare(`SELECT stage_name, stage_status FROM project_stages WHERE project_id = ? AND stage_name = ?`)
          .get(existing.project_id, cleanSt) as { stage_name: string; stage_status: string } | undefined;
        if (!stRow) {
          res.status(400).json({ error: `阶段「${cleanSt}」不属于当前项目` });
          return;
        }
        if (stRow.stage_status === '已完成') {
          res.status(400).json({ error: `阶段「${cleanSt}」已完成，不可归属岗位需求` });
          return;
        }
        nextStageName = stRow.stage_name;
      }
    }
    const nextSeries = getRoleSeries(nextJobRole);
    const nextIsKeyRole =
      isKeyRole !== undefined
        ? isKeyRole
          ? 1
          : 0
        : jobRole !== undefined || expLevel !== undefined
        ? isDefaultKeyRole(nextJobRole, nextExpLevel)
          ? 1
          : 0
        : Number(existing.is_key_role || 0);
    const nextDemStart =
      planStartDate !== undefined ? String(planStartDate || '').trim() : String(existing.plan_start_date || '');
    const nextDemEnd =
      planEndDate !== undefined ? String(planEndDate || '').trim() : String(existing.plan_end_date || '');
    if ((nextDemStart && !nextDemEnd) || (!nextDemStart && nextDemEnd)) {
      res.status(400).json({ error: '岗位需求独立起止日期必须成对填写或同时留空' });
      return;
    }
    if ((nextDemStart && !isValidIsoDate(nextDemStart)) || (nextDemEnd && !isValidIsoDate(nextDemEnd))) {
      res.status(400).json({ error: '岗位需求计划起止日期格式无效' });
      return;
    }
    if (nextDemStart && nextDemEnd && nextDemEnd < nextDemStart) {
      res.status(400).json({ error: '岗位需求计划结束日不能早于开始日' });
      return;
    }
    if (fulfillStatus !== undefined && !['待到位', '部分到位', '已到位'].includes(String(fulfillStatus))) {
      res.status(400).json({ error: `无效的到位状态：${fulfillStatus}（仅允许：待到位 / 部分到位 / 已到位）` });
      return;
    }

    const targetPid = existing.project_id || projectId;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `UPDATE project_role_demands
         SET stage_name = ?, job_role = ?, exp_level = ?, demand_headcount = ?, demand_hours = ?,
             series = ?, is_key_role = ?, plan_start_date = ?, plan_end_date = ?, fulfill_status = ?
         WHERE id = ?`
      ).run(
        nextStageName,
        nextJobRole,
        nextExpLevel,
        demandHeadcount !== undefined ? Number(demandHeadcount) : existing.demand_headcount,
        demandHours !== undefined ? Number(demandHours) : existing.demand_hours,
        nextSeries,
        nextIsKeyRole,
        nextDemStart,
        nextDemEnd,
        fulfillStatus ?? existing.fulfill_status,
        demandId
      );
      if (demandHeadcount !== undefined && fulfillStatus === undefined) {
        recalcDemandFulfillStatus(targetPid, demandId);
      }
      // 仅在工时、等级或阶段发生实质变更时同步阶段预算；切换关键岗位等元数据不覆盖手工阶段预算
      if (demandHours !== undefined || expLevel !== undefined || stageName !== undefined) {
        syncProjectStageDemandHours(
          targetPid,
          nextStageName !== existing.stage_name
            ? { clearedStageName: existing.stage_name }
            : undefined
        );
        syncProjectTotalBudgetFromStages(targetPid);
      }
      syncProjectOverviewFromDemands(targetPid);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
    writeAuditLog({
      module: '岗位需求',
      action: '修改岗位需求',
      targetCode: `DEM-${demandId}`,
      detail: `修改需求行 #${demandId}（工时：${demandHours ?? existing.demand_hours}h，人数：${demandHeadcount ?? existing.demand_headcount}）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

projectsAndDispatchRouter.delete(
  '/projects/:id/demands/:demandId',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const demandId = Number(req.params.demandId);
    const existing = db
      .prepare(`SELECT * FROM project_role_demands WHERE id = ? AND project_id = ?`)
      .get(demandId, projectId) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '岗位需求记录不存在' });
      return;
    }
    const projDem = db
      .prepare(`SELECT pm_user_id, name, status FROM projects WHERE id = ?`)
      .get(existing.project_id) as Record<string, any> | undefined;
    if (!projDem) {
      res.status(404).json({ error: '关联项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, projDem, res)) return;
    if (['已终止', '归档'].includes(projDem.status)) {
      res.status(400).json({ error: `项目「${projDem.name}」当前状态为「${projDem.status}」，不可删除岗位需求` });
      return;
    }
    const targetDelPid = existing?.project_id || projectId;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE project_members SET demand_id = NULL WHERE demand_id = ?`).run(demandId);
      db.prepare(`DELETE FROM project_role_demands WHERE id = ?`).run(demandId);
      syncProjectStageDemandHours(targetDelPid, {
        clearedStageName: existing.stage_name,
      });
      syncProjectOverviewFromDemands(targetDelPid);
      syncProjectTotalBudgetFromStages(targetDelPid);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
    writeAuditLog({
      module: '岗位需求',
      action: '删除岗位需求',
      targetCode: `DEM-${demandId}`,
      detail: `删除岗位需求行 #${demandId}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

// ==================== 4. 开放项目池与浮动工程师自主认领 ====================
projectsAndDispatchRouter.get('/open-pool', requireAuth, (req, res) => {
  const user = req.user!;
  const rows = db
    .prepare(
      `SELECT * FROM projects WHERE is_open_pool = 1 AND status = '进行中' ORDER BY id DESC`
    )
    .all() as Record<string, any>[];
  const enriched = rows.map(enrichProjectRow).map((item) => {
    const mustStrip =
      user.role === 'engineer' ||
      (user.role === 'pm' && Number((item as Record<string, any>).pm_user_id) !== Number(user.userId));
    return mustStrip ? stripProjectFinancialFields(item as Record<string, any>) : item;
  });
  res.json({ projects: enriched });
});

projectsAndDispatchRouter.post(
  '/open-pool/:projectId/claim',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'engineer'),
  (req, res) => {
    const projectId = Number(req.params.projectId);
    const engId =
      req.user!.role === 'engineer' || req.user!.role === 'pm'
        ? req.user!.engineerId
        : req.user!.engineerId || Number(req.body?.engineerId);
    if (!engId) {
      res.status(400).json({ error: '未绑定工程师档案，无法自主报名认领' });
      return;
    }
    const eng = db
      .prepare(`SELECT * FROM engineers WHERE id = ?`)
      .get(engId) as Record<string, any> | undefined;
    if (!eng) {
      res.status(404).json({ error: '工程师档案不存在' });
      return;
    }
    if (Number(eng.is_active ?? 1) === 0) {
      res.status(400).json({ error: `工程师「${eng.name}」档案已停用，不可报名认领项目` });
      return;
    }
    if (eng.resource_type !== 'FLOAT') {
      res.status(403).json({
        error: '仅浮动（弹性）工程师可自主报名认领开放项目，Core 工程师请通过资源借用审批',
      });
      return;
    }

    const proj = db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(projectId) as Record<string, any> | undefined;
    if (!proj || !proj.is_open_pool || proj.status !== '进行中') {
      res.status(400).json({ error: '该项目未开放自主认领或当前不在「进行中」状态' });
      return;
    }

    const alreadyMember = db
      .prepare(
        `SELECT id FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
      )
      .get(projectId, engId);
    if (alreadyMember) {
      res.status(400).json({ error: '您已在该项目组中，无需重复认领' });
      return;
    }

    const pendingClaim = db
      .prepare(
        `SELECT id FROM project_claims WHERE project_id = ? AND engineer_id = ? AND status = '待确认'`
      )
      .get(projectId, engId);
    if (pendingClaim) {
      res.status(400).json({ error: '您已提交过该项目的认领申请，请等待审批' });
      return;
    }

    const weeklyHours =
      req.body?.availableHoursPerWeek !== undefined
        ? Number(req.body.availableHoursPerWeek)
        : 24;
    if (!Number.isFinite(weeklyHours) || !Number.isInteger(weeklyHours) || weeklyHours < 1 || weeklyHours > 168) {
      res.status(400).json({ error: '每周可投入工时必须为 1 ~ 168 之间的正整数小时' });
      return;
    }

    const applyJobRole = String(req.body?.applyJobRole || eng.job_role || '').trim();
    if (!(JOB_ROLES as readonly string[]).includes(applyJobRole)) {
      res.status(400).json({ error: `无效的申请岗位：${applyJobRole}` });
      return;
    }

    const r = db
      .prepare(
        `INSERT INTO project_claims (project_id, engineer_id, apply_job_role, available_hours_per_week, apply_note, status)
         VALUES (?, ?, ?, ?, ?, '待确认')`
      )
      .run(
        projectId,
        engId,
        applyJobRole,
        weeklyHours,
        req.body?.applyNote || ''
      );

    writeAuditLog({
      module: '开放项目池',
      action: '浮动自主认领',
      targetCode: proj.project_code,
      detail: `浮动工程师 ${eng.name} 报名认领项目 ${proj.name}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.status(201).json({ id: Number(r.lastInsertRowid) });
  }
);

projectsAndDispatchRouter.get('/claims', requireAuth, (req, res) => {
  const user = req.user!;
  const rows =
    user.role === 'engineer'
      ? db
          .prepare(
            `SELECT c.*, p.name as project_name, p.project_code, p.customer_business, p.is_presales, e.name as engineer_name, e.job_role, e.exp_level
             FROM project_claims c
             JOIN projects p ON p.id = c.project_id
             JOIN engineers e ON e.id = c.engineer_id
             WHERE c.engineer_id = ?
             ORDER BY c.id DESC`
          )
          .all(user.engineerId || -1)
      : user.role === 'pm'
      ? db
          .prepare(
            `SELECT c.*, p.name as project_name, p.project_code, p.customer_business, p.is_presales, e.name as engineer_name, e.job_role, e.exp_level
             FROM project_claims c
             JOIN projects p ON p.id = c.project_id
             JOIN engineers e ON e.id = c.engineer_id
             WHERE p.pm_user_id = ? ${user.engineerId ? 'OR c.engineer_id = ?' : ''}
             ORDER BY c.id DESC`
          )
          .all(...(user.engineerId ? [user.userId, user.engineerId] : [user.userId]))
      : db
          .prepare(
            `SELECT c.*, p.name as project_name, p.project_code, p.customer_business, p.is_presales, e.name as engineer_name, e.job_role, e.exp_level
             FROM project_claims c
             JOIN projects p ON p.id = c.project_id
             JOIN engineers e ON e.id = c.engineer_id
             ORDER BY c.id DESC`
          )
          .all();
  res.json({ claims: rows });
});

projectsAndDispatchRouter.post(
  '/claims/:id/review',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const id = Number(req.params.id);
    const { decision, reviewComment } = req.body || {};
    if (!['已通过', '已拒绝'].includes(decision)) {
      res.status(400).json({ error: '审批决定必须为 已通过 或 已拒绝' });
      return;
    }
    const claim = db
      .prepare(`SELECT * FROM project_claims WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!claim) {
      res.status(404).json({ error: '认领记录不存在' });
      return;
    }
    if (claim.status !== '待确认') {
      res.status(400).json({ error: `该认领单当前状态为「${claim.status}」，仅「待确认」单据可审批` });
      return;
    }
    const claimProj = db
      .prepare(`SELECT id, pm_user_id, name, status, is_open_pool FROM projects WHERE id = ?`)
      .get(claim.project_id) as Record<string, any> | undefined;
    if (!claimProj) {
      res.status(404).json({ error: '关联项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, claimProj, res)) return;
    if (req.user!.role !== 'admin' && req.user!.engineerId && Number(claim.engineer_id) === Number(req.user!.engineerId)) {
      res.status(403).json({
        error: '权限不足：非管理员不可自批本人的开放池认领申请，请由其他审批人或系统管理员处理',
      });
      return;
    }
    if (decision === '已通过' && Number(claimProj.is_open_pool || 0) !== 1) {
      res.status(400).json({ error: `项目「${claimProj.name}」已关闭开放认领池，不可同意认领入组` });
      return;
    }
    if (decision === '已通过' && ['已终止', '归档', '暂停'].includes(claimProj.status)) {
      res.status(400).json({ error: `项目「${claimProj.name}」当前状态为「${claimProj.status}」，不可同意入组` });
      return;
    }
    let claimBorrowInfo: { required: boolean; borrowId?: number; approvalCode?: string } = { required: false };
    if (decision === '已通过') {
      const claimEng = db
        .prepare(`SELECT id, name, exp_level, is_active FROM engineers WHERE id = ?`)
        .get(claim.engineer_id) as Record<string, any> | undefined;
      if (!claimEng) {
        res.status(404).json({ error: '关联工程师档案不存在' });
        return;
      }
      if (Number(claimEng.is_active ?? 1) === 0) {
        res.status(400).json({ error: `工程师「${claimEng.name}」档案已停用，不可审核通过入组` });
        return;
      }
      try {
        claimBorrowInfo = requireApprovedCoreBorrow(claim.engineer_id, claim.project_id);
      } catch (err: any) {
        res.status(400).json({ error: err?.message || '跨业务 Core 成员尚未完成借用审批' });
        return;
      }
    }
    const now = getLocalDateTimeStr();
    db.exec('BEGIN');
    try {
      db.prepare(
        `UPDATE project_claims SET status = ?, reviewer_name = ?, review_comment = ?, reviewed_at = ? WHERE id = ?`
      ).run(decision, req.user!.displayName, reviewComment || '', now, id);

      if (decision === '已通过') {
        const inTeam = db
          .prepare(
            `SELECT id FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
          )
          .get(claim.project_id, claim.engineer_id);
        if (!inTeam) {
          const eng = db
            .prepare(`SELECT * FROM engineers WHERE id = ?`)
            .get(claim.engineer_id) as Record<string, any>;
          const memCode = nextCode('MEM', 'project_members', 'member_code');
          const matchedDemandId = pickAutoDemandSlotForBatch(
            claim.project_id,
            claim.apply_job_role,
            eng.exp_level
          );
          db.prepare(
            `INSERT INTO project_members
              (member_code, project_id, engineer_id, demand_id, member_role, assigned_job_role, exp_level, join_date, member_status, borrow_request_id, change_reason)
             VALUES (?, ?, ?, ?, '协助工程师', ?, ?, ?, '在组', ?, '开放项目池自主认领审批通过')`
          ).run(
            memCode,
            claim.project_id,
            claim.engineer_id,
            matchedDemandId,
            claim.apply_job_role,
            eng.exp_level,
            now.slice(0, 10),
            claimBorrowInfo.borrowId || null
          );
          refreshProjectCoreBorrowed(claim.project_id);
          if (matchedDemandId) {
            recalcDemandFulfillStatus(claim.project_id, matchedDemandId);
          }
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }


    writeAuditLog({
      module: '开放项目池',
      action: `认领${decision}`,
      targetCode: `CLM-${id}`,
      detail: `认领单 #${id} 审批结果：${decision}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

// ==================== 5. Core 跨业务借用审批 ====================
projectsAndDispatchRouter.get('/borrow-requests', requireAuth, (req, res) => {
  const user = req.user!;
  const baseQuery = `
    SELECT b.*, e.name as engineer_name, e.engineer_code, e.job_role, e.exp_level,
           p.name as to_project_name, p.project_code as to_project_code, p.customer_business as to_business,
           p.is_presales as to_project_is_presales
    FROM borrow_requests b
    JOIN engineers e ON e.id = b.engineer_id
    JOIN projects p ON p.id = b.to_project_id
  `;
  const rows =
    user.role === 'engineer'
      ? db
          .prepare(`${baseQuery} WHERE b.engineer_id = ? ORDER BY b.id DESC`)
          .all(user.engineerId || -1)
      : user.role === 'pm'
      ? db
          .prepare(
            `${baseQuery} WHERE p.pm_user_id = ? ${user.engineerId ? 'OR b.engineer_id = ?' : ''} ORDER BY b.id DESC`
          )
          .all(...(user.engineerId ? [user.userId, user.engineerId] : [user.userId]))
      : db.prepare(`${baseQuery} ORDER BY b.id DESC`).all();
  res.json({ requests: rows });
});

projectsAndDispatchRouter.post(
  '/borrow-requests',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const {
      engineerId,
      toProjectId,
      startDate,
      expectedReturnDate,
      assignedJobRole,
      riskAssessment,
    } = req.body || {};
    if (!engineerId || !toProjectId || !startDate || !expectedReturnDate || !riskAssessment) {
      res.status(400).json({ error: '请填写完整的借用信息与主业风险评估' });
      return;
    }
    if (!isValidIsoDate(startDate) || !isValidIsoDate(expectedReturnDate)) {
      res.status(400).json({ error: '借用开始日期或预计归还日格式无效' });
      return;
    }
    if (String(expectedReturnDate) < String(startDate)) {
      res.status(400).json({ error: '预计归还日不能早于借用开始日期' });
      return;
    }
    const eng = db
      .prepare(`SELECT * FROM engineers WHERE id = ?`)
      .get(Number(engineerId)) as Record<string, any> | undefined;
    if (!eng) {
      res.status(404).json({ error: '工程师不存在' });
      return;
    }
    if (Number(eng.is_active ?? 1) === 0) {
      res.status(400).json({ error: `工程师「${eng.name}」账号已停用，不可发起借用` });
      return;
    }
    if (eng.resource_type !== 'CORE') {
      res.status(400).json({ error: '仅 Core 核心资源需要发起跨业务借用审批，浮动资源可直接入组' });
      return;
    }
    const toProj = db
      .prepare(`SELECT id, name, customer_business, pm_user_id, status FROM projects WHERE id = ?`)
      .get(Number(toProjectId)) as
      | { id: number; name: string; customer_business: string; pm_user_id: number | null; status: string }
      | undefined;
    if (!toProj) {
      res.status(404).json({ error: '目标项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, toProj, res)) return;
    if (['已终止', '归档', '暂停'].includes(toProj.status)) {
      res.status(400).json({ error: `项目「${toProj.name}」当前状态为「${toProj.status}」，不可发起借用申请` });
      return;
    }
    if ((eng.home_business || '').trim() === (toProj.customer_business || '').trim()) {
      res.status(400).json({ error: '该 Core 工程师与目标项目属于同一业务线，无需跨业务借用审批' });
      return;
    }
    const dupBorrow = db
      .prepare(
        `SELECT id, status FROM borrow_requests WHERE engineer_id = ? AND to_project_id = ? AND status IN ('待批', '通过') LIMIT 1`
      )
      .get(Number(engineerId), Number(toProjectId)) as { id: number; status: string } | undefined;
    if (dupBorrow) {
      res.status(400).json({
        error: `该工程师在本项目已存在状态为「${dupBorrow.status}」的借用单，不可重复发起`,
      });
      return;
    }
    const code = nextCode('BRW', 'borrow_requests', 'approval_code');
    if (assignedJobRole !== undefined && String(assignedJobRole).trim() !== '' && !(JOB_ROLES as readonly string[]).includes(String(assignedJobRole).trim())) {
      res.status(400).json({ error: `无效的借用承担岗位：${assignedJobRole}` });
      return;
    }
    const r = db
      .prepare(
        `INSERT INTO borrow_requests
          (approval_code, engineer_id, from_business, to_project_id, start_date, expected_return_date, assigned_job_role, risk_assessment, status, applicant_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '待批', ?)`
      )
      .run(
        code,
        Number(engineerId),
        eng.home_business || '内部业务',
        Number(toProjectId),
        startDate,
        expectedReturnDate,
        String(assignedJobRole || '').trim() || eng.job_role,
        riskAssessment,
        req.user!.displayName
      );
    writeAuditLog({
      module: 'Core跨业务借用',
      action: '发起借用申请',
      targetCode: code,
      detail: `申请借用 Core 工程师 ${eng.name}(${eng.home_business}) 至项目 #${toProjectId}（${startDate}~${expectedReturnDate}）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    const brwToProj = db
      .prepare(`SELECT name FROM projects WHERE id = ?`)
      .get(Number(toProjectId)) as { name: string } | undefined;
    notifyBorrowSubmitted({
      approvalCode: code,
      engineerId: eng.id,
      engineerName: eng.name,
      fromBusiness: eng.home_business || '内部业务',
      toProjectName: brwToProj?.name || `项目 #${toProjectId}`,
      startDate,
      expectedReturnDate,
    });
    res.status(201).json({ id: Number(r.lastInsertRowid), approvalCode: code });
  }
);

projectsAndDispatchRouter.post(
  '/borrow-requests/:id/review',
  requireAuth,
  requireRoles('admin', 'dispatcher'),
  (req, res) => {
    const id = Number(req.params.id);
    const { decision, comment } = req.body || {};
    if (!['通过', '驳回', '已归还'].includes(decision)) {
      res.status(400).json({ error: '审批状态必须为 通过 / 驳回 / 已归还' });
      return;
    }
    const brw = db
      .prepare(`SELECT * FROM borrow_requests WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!brw) {
      res.status(404).json({ error: '借用审批单不存在' });
      return;
    }
    if (req.user!.role === 'dispatcher' && req.user!.engineerId && Number(brw.engineer_id) === Number(req.user!.engineerId)) {
      res.status(403).json({
        error: '权限不足：资源调度岗不可自行审批或操作本人的 Core 跨业务借用申请，请由系统管理员处理',
      });
      return;
    }
    if ((decision === '通过' || decision === '驳回') && brw.status !== '待批') {
      res.status(400).json({ error: `当前借用单状态为「${brw.status}」，仅「待批」单据可执行审批通过/驳回` });
      return;
    }
    if (decision === '已归还' && brw.status !== '通过') {
      res.status(400).json({ error: `当前借用单状态为「${brw.status}」，仅已「通过」借出的单据可标记归还` });
      return;
    }
    if (decision === '通过') {
      const targetEng = db
        .prepare(`SELECT id, name, is_active FROM engineers WHERE id = ?`)
        .get(brw.engineer_id) as { id: number; name: string; is_active?: number } | undefined;
      if (!targetEng) {
        res.status(404).json({ error: '被借工程师档案不存在' });
        return;
      }
      if (Number(targetEng.is_active ?? 1) === 0) {
        res.status(400).json({ error: `工程师「${targetEng.name}」档案已停用，不可审批通过借用` });
        return;
      }
      const targetProj = db
        .prepare(`SELECT name, status FROM projects WHERE id = ?`)
        .get(brw.to_project_id) as { name: string; status: string } | undefined;
      if (!targetProj || ['暂停', '已终止', '归档'].includes(targetProj.status)) {
        res.status(400).json({
          error: `目标项目「${targetProj?.name || brw.to_project_id}」当前状态为「${targetProj?.status || '无效'}」，不可审批通过借用`,
        });
        return;
      }
    }
    const now = getLocalDateTimeStr();
    const returnedAffectedWeeks = new Set<string>();
    db.exec('BEGIN');
    try {
      db.prepare(
        `UPDATE borrow_requests
         SET status = ?, approver_name = ?, approval_comment = ?, approved_at = ?,
             actual_return_date = CASE WHEN ? = '已归还' THEN ? ELSE actual_return_date END
         WHERE id = ?`
      ).run(
        decision,
        req.user!.displayName,
        comment || '',
        now,
        decision,
        now.slice(0, 10),
        id
      );

      if (decision === '已归还') {
        const pendingRetTs = db
          .prepare(
            `SELECT id, engineer_id, work_date, report_cycle_type, week_code FROM timesheets
             WHERE project_id = ? AND engineer_id = ? AND status = '待审'`
          )
          .all(brw.to_project_id, brw.engineer_id) as { id: number; engineer_id: number; work_date: string; report_cycle_type?: string; week_code?: string }[];
        for (const pts of pendingRetTs) {
          const tsMonths =
            String(pts.report_cycle_type || '每日报工') === '每周报工' && isValidWeekCode(normalizeWeekCode(pts.week_code || ''))
              ? Array.from(new Set(getIsoWeekDays(normalizeWeekCode(pts.week_code || '')).slice(0, 5).map((d) => d.slice(0, 7))))
              : [String(pts.work_date || '').trim().slice(0, 7)].filter((m) => /^\d{4}-\d{2}$/.test(m));
          if (getLockedMonthForEngineerMonths(pts.engineer_id, tsMonths, req.user!.role)) continue;
          db.prepare(
            `UPDATE timesheets SET status = '驳回', approver_name = ?, approved_at = ?, reject_reason = ? WHERE id = ?`
          ).run(
            req.user!.displayName,
            now,
            `Core 借用 ${brw.approval_code} 已归还自动驳回待审报工`,
            pts.id
          );
        }
        const openDisps = db
          .prepare(
            `SELECT * FROM dispatches
             WHERE project_id = ? AND engineer_id = ? AND dispatch_status NOT IN ('已完成', '已撤销', '已顺延')`
          )
          .all(brw.to_project_id, brw.engineer_id) as Record<string, any>[];

        for (const disp of openDisps) {
          if (getLockedMonthForEngineerMonths(disp.engineer_id, extractDispatchMonths(disp), req.user!.role)) continue;
          const repAgg = db
            .prepare(
              `SELECT COALESCE(SUM(hours), 0) as cum FROM timesheets WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status != '驳回'`
            )
            .get(disp.id) as { cum: number };
          const cumReported = Number((repAgg?.cum || 0).toFixed(2));
          if (cumReported > 0) {
            db.prepare(
              `UPDATE dispatches
               SET dispatch_hours = ?, dispatch_status = '已完成', is_auto_settled = 1, coord_status = '无需协调',
                   coord_note = ?, revision_flag = '异常修订', revision_reason = ?
               WHERE id = ?`
            ).run(
              cumReported,
              `Core借用归还自动收口已报工时 ${cumReported}h`,
              `Core借用 ${brw.approval_code} 已归还收口`,
              disp.id
            );
          } else {
            db.prepare(
              `UPDATE dispatches
               SET dispatch_status = '已撤销', coord_status = '无需协调',
                   coord_note = 'Core借用归还自动撤销', revision_flag = '异常修订', revision_reason = ?
               WHERE id = ?`
            ).run(`Core借用 ${brw.approval_code} 已归还撤销`, disp.id);
          }
          returnedAffectedWeeks.add(disp.week_code);
        }

        const autoSettledWithPend = db
          .prepare(
            `SELECT id, engineer_id, week_code, dispatch_hours, dispatch_dates, plan_start_date, due_date FROM dispatches
             WHERE project_id = ? AND engineer_id = ? AND dispatch_status = '已完成' AND COALESCE(is_auto_settled, 0) = 1`
          )
          .all(brw.to_project_id, brw.engineer_id) as Record<string, any>[];
        for (const ad of autoSettledWithPend) {
          if (getLockedMonthForEngineerMonths(ad.engineer_id, extractDispatchMonths(ad), req.user!.role)) continue;
          const rAgg = db
            .prepare(
              `SELECT COALESCE(SUM(CASE WHEN status != '驳回' THEN hours ELSE 0 END), 0) as cum,
                      SUM(CASE WHEN status = '驳回' AND COALESCE(reject_reason, '') NOT LIKE '%自动驳回%' THEN 1 ELSE 0 END) as manual_rej_cnt,
                      COALESCE(SUM(CASE WHEN status = '驳回' AND COALESCE(reject_reason, '') NOT LIKE '%自动驳回%' THEN hours ELSE 0 END), 0) as manual_rej_h
               FROM timesheets WHERE dispatch_id = ? AND work_category = '项目有效工时'`
            )
            .get(ad.id) as { cum: number; manual_rej_cnt: number; manual_rej_h: number };
          const remCum = Number(Number(rAgg?.cum || 0).toFixed(2));
          const manualRejCnt = Number(rAgg?.manual_rej_cnt || 0);
          const manualRejH = Number(Number(rAgg?.manual_rej_h || 0).toFixed(2));
          if (remCum === 0 && manualRejCnt === 0) {
            db.prepare(
              `UPDATE dispatches SET dispatch_status = '已撤销', coord_note = 'Core借用归还驳回待审后自动撤销' WHERE id = ?`
            ).run(ad.id);
          } else {
            const targetH = Number((remCum + manualRejH).toFixed(2));
            if (targetH > 0 && targetH < Number(ad.dispatch_hours || 0) - 1e-6) {
              db.prepare(`UPDATE dispatches SET dispatch_hours = ? WHERE id = ?`).run(targetH, ad.id);
            }
          }
          returnedAffectedWeeks.add(ad.week_code);
        }

        const activeExitedMems = db
          .prepare(
            `SELECT demand_id FROM project_members
             WHERE project_id = ? AND engineer_id = ? AND member_status = '在组' AND demand_id IS NOT NULL`
          )
          .all(brw.to_project_id, brw.engineer_id) as { demand_id: number }[];
        db.prepare(
          `UPDATE project_members
           SET member_status = '已退出', exit_date = ?, change_reason = ?
           WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
        ).run(
          now.slice(0, 10),
          `Core 借用审批 ${brw.approval_code} 已归还退出`,
          brw.to_project_id,
          brw.engineer_id
        );
        for (const row of activeExitedMems) {
          recalcDemandFulfillStatus(brw.to_project_id, row.demand_id);
        }
        refreshProjectCoreBorrowed(brw.to_project_id);
      }

      if (decision === '通过') {
        db.prepare(
          `UPDATE projects SET core_borrowed = 1, borrow_approval_code = ? WHERE id = ?`
        ).run(brw.approval_code, brw.to_project_id);

        const inTeam = db
          .prepare(
            `SELECT id FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
          )
          .get(brw.to_project_id, brw.engineer_id);
        if (!inTeam) {
          const eng = db
            .prepare(`SELECT * FROM engineers WHERE id = ?`)
            .get(brw.engineer_id) as Record<string, any>;
          const memCode = nextCode('MEM', 'project_members', 'member_code');
          const matchedDemId = pickAutoDemandSlotForBatch(
            brw.to_project_id,
            brw.assigned_job_role,
            eng.exp_level
          );
          db.prepare(
            `INSERT INTO project_members
              (member_code, project_id, engineer_id, demand_id, member_role, assigned_job_role, exp_level, join_date, member_status, borrow_request_id, change_reason)
             VALUES (?, ?, ?, ?, '协助工程师', ?, ?, ?, '在组', ?, ?)`
          ).run(
            memCode,
            brw.to_project_id,
            brw.engineer_id,
            matchedDemId,
            brw.assigned_job_role,
            eng.exp_level,
            now.slice(0, 10),
            id,
            `Core 借用审批 ${brw.approval_code} 通过入组`
          );
          if (matchedDemId) {
            const demRow = db
              .prepare(`SELECT id, demand_headcount FROM project_role_demands WHERE id = ?`)
              .get(matchedDemId) as { id: number; demand_headcount: number } | undefined;
            if (demRow) {
              const inCnt = (
                db
                  .prepare(
                    `SELECT COUNT(*) as c FROM project_members WHERE project_id = ? AND demand_id = ? AND member_status = '在组'`
                  )
                  .get(brw.to_project_id, matchedDemId) as { c: number }
              ).c;
              const nextFulfill =
                inCnt >= demRow.demand_headcount ? '已到位' : inCnt > 0 ? '部分到位' : '待到位';
              db.prepare(`UPDATE project_role_demands SET fulfill_status = ? WHERE id = ?`).run(
                nextFulfill,
                matchedDemId
              );
            }
          }
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }


    for (const wk of returnedAffectedWeeks) {
      syncEngineerWeekOverDispatchStatus(brw.engineer_id, wk);
    }

    const brwEng = db
      .prepare(`SELECT name FROM engineers WHERE id = ?`)
      .get(brw.engineer_id) as { name: string } | undefined;
    const brwProj = db
      .prepare(`SELECT name FROM projects WHERE id = ?`)
      .get(brw.to_project_id) as { name: string } | undefined;
    notifyBorrowReviewed({
      approvalCode: brw.approval_code,
      engineerId: Number(brw.engineer_id),
      engineerName: brwEng?.name || `工程师 #${brw.engineer_id}`,
      toProjectName: brwProj?.name || `项目 #${brw.to_project_id}`,
      decision,
      reviewerName: req.user!.displayName,
    });

    writeAuditLog({
      module: 'Core跨业务借用',
      action: `借用审批-${decision}`,
      targetCode: brw.approval_code,
      detail: `借用单 ${brw.approval_code} 审批：${decision}，意见：${comment || '无'}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

// ==================== 6. 周报工额度与周末加班审批 ====================
projectsAndDispatchRouter.get('/weekly-quotas', requireAuth, (req, res) => {
  const weekCode = normalizeWeekCode(req.query.weekCode || getCurrentWeekCode());
  if (!isValidWeekCode(weekCode)) {
    res.status(400).json({ error: `无效周次：${weekCode}` });
    return;
  }
  const user = req.user!;
  const engList = (
    user.role === 'engineer'
      ? db.prepare(`SELECT id FROM engineers WHERE id = ?`).all(user.engineerId || -1)
      : db.prepare(`SELECT id FROM engineers WHERE COALESCE(is_active, 1) = 1 ORDER BY id ASC`).all()
  ) as { id: number }[];

  const memberProjectsStmt = db.prepare(
    `SELECT p.id, p.name, p.project_code, p.pm_name, p.pm_user_id, p.is_presales
     FROM project_members pm
     JOIN projects p ON p.id = pm.project_id
     WHERE pm.engineer_id = ? AND pm.member_status = '在组' AND p.status NOT IN ('暂停', '已终止', '归档')
     ORDER BY p.id ASC`
  );

  const quotas = engList.map((e) => ({
    ...getEngineerWeeklyQuotaSummary(e.id, weekCode),
    activeProjects: memberProjectsStmt.all(e.id),
  }));
  res.json({ weekCode, quotas });
});

projectsAndDispatchRouter.put(
  '/weekly-quotas',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'engineer'),
  (req, res) => {
  const {
    engineerId,
    weekCode,
    dutyStartDate,
    dutyEndDate,
    weekdayHours,
    leaveHours,
    nonProjectReservedHours,
    satOvertimeHours,
    satOvertimeReason,
    satOvertimeApprover,
    satProjectId,
    sunOvertimeHours,
    sunOvertimeReason,
    sunOvertimeApprover,
    sunProjectId,
  } = req.body || {};

  const targetEngId =
    req.user!.role === 'engineer' ? req.user!.engineerId : Number(engineerId);
  const cleanWeekCode = normalizeWeekCode(weekCode);
  const cleanDutyStart = dutyStartDate !== undefined ? normalizeIsoDate(dutyStartDate) : undefined;
  const cleanDutyEnd = dutyEndDate !== undefined ? normalizeIsoDate(dutyEndDate) : undefined;
  if (!targetEngId || !cleanWeekCode) {
    res.status(400).json({ error: '缺少工程师或派工周次参数' });
    return;
  }
  const engExists = db
    .prepare(`SELECT id, name, is_active FROM engineers WHERE id = ?`)
    .get(targetEngId) as { id: number; name: string; is_active?: number } | undefined;
  if (!engExists) {
    res.status(404).json({ error: '工程师档案不存在' });
    return;
  }
  if (Number(engExists.is_active ?? 1) === 0) {
    res.status(400).json({ error: `工程师「${engExists.name}」已停用，不可维护周报工额度` });
    return;
  }
  if (!isValidWeekCode(cleanWeekCode)) {
    res.status(400).json({ error: `无效周次：${weekCode}` });
    return;
  }
  if (cleanDutyStart !== undefined && !isValidIsoDate(cleanDutyStart)) {
    res.status(400).json({ error: `无效在岗开始日期：${dutyStartDate}` });
    return;
  }
  if (cleanDutyEnd !== undefined && !isValidIsoDate(cleanDutyEnd)) {
    res.status(400).json({ error: `无效在岗结束日期：${dutyEndDate}` });
    return;
  }
  if (req.user!.role === 'pm' && Number(targetEngId) !== Number(req.user!.engineerId || -1)) {
    const pmHasEng = db
      .prepare(
        `SELECT pm.id FROM project_members pm
         JOIN projects p ON p.id = pm.project_id
         WHERE pm.engineer_id = ? AND pm.member_status = '在组' AND p.pm_user_id = ?
         LIMIT 1`
      )
      .get(targetEngId, req.user!.userId);
    if (!pmHasEng) {
      res.status(403).json({ error: '权限不足：项目经理仅可维护本人负责项目在组工程师的周额度' });
      return;
    }
  }

  const quotaId = ensureWeeklyQuotaRow(targetEngId, cleanWeekCode);
  const cur = db
    .prepare(`SELECT * FROM weekly_quotas WHERE id = ?`)
    .get(quotaId) as Record<string, any>;

  const nextSatH =
    satOvertimeHours !== undefined ? Number(satOvertimeHours) : cur.sat_overtime_hours;
  const nextSunH =
    sunOvertimeHours !== undefined ? Number(sunOvertimeHours) : cur.sun_overtime_hours;

  if (!Number.isFinite(nextSatH) || nextSatH < 0 || nextSatH > 16) {
    res.status(400).json({ error: '周六加班工时必须在 0 ~ 16h 之间' });
    return;
  }
  if (!Number.isFinite(nextSunH) || nextSunH < 0 || nextSunH > 16) {
    res.status(400).json({ error: '周日加班工时必须在 0 ~ 16h 之间' });
    return;
  }
  if (leaveHours !== undefined && (!Number.isFinite(Number(leaveHours)) || Number(leaveHours) < 0 || Number(leaveHours) > 56)) {
    res.status(400).json({ error: '请假工时必须在 0 ~ 56h 之间' });
    return;
  }
  if (weekdayHours !== undefined && (!Number.isFinite(Number(weekdayHours)) || Number(weekdayHours) < 0 || Number(weekdayHours) > 40)) {
    res.status(400).json({ error: '工作日基准工时必须在 0 ~ 40h 之间' });
    return;
  }
  const isSelfBaseQuota =
    req.user!.role !== 'admin' &&
    Boolean(req.user!.engineerId) &&
    Number(req.user!.engineerId) === Number(targetEngId);
  const canEditBaseQuota =
    req.user!.role === 'admin' || (req.user!.role === 'dispatcher' && !isSelfBaseQuota);
  let nextNonProjReserved: number | null =
    cur.non_project_reserved_hours !== null && cur.non_project_reserved_hours !== undefined
      ? Number(cur.non_project_reserved_hours)
      : null;
  if (canEditBaseQuota && nonProjectReservedHours !== undefined) {
    if (nonProjectReservedHours === null || String(nonProjectReservedHours).trim() === '') {
      nextNonProjReserved = null;
    } else {
      const val = Number(nonProjectReservedHours);
      if (!Number.isFinite(val) || val < 0 || val > 40) {
        res.status(400).json({ error: '每周非项目预留免审额度必须在 0 ~ 40h 之间' });
        return;
      }
      nextNonProjReserved = Number(val.toFixed(2));
    }
  }

  let nextSatProjectId: number | null =
    nextSatH > 0
      ? satProjectId !== undefined
        ? satProjectId
          ? Number(satProjectId)
          : null
        : cur.sat_project_id
        ? Number(cur.sat_project_id)
        : null
      : null;
  let nextSunProjectId: number | null =
    nextSunH > 0
      ? sunProjectId !== undefined
        ? sunProjectId
          ? Number(sunProjectId)
          : null
        : cur.sun_project_id
        ? Number(cur.sun_project_id)
        : null
      : null;

  let resolvedSatApprover = nextSatH > 0 ? (satOvertimeApprover ?? cur.sat_overtime_approver) : '';
  let resolvedSunApprover = nextSunH > 0 ? (sunOvertimeApprover ?? cur.sun_overtime_approver) : '';

  if (req.user!.role === 'pm' && Number(targetEngId) !== Number(req.user!.engineerId || -1)) {
    if (
      ['已批准', '待批'].includes(String(cur.sat_overtime_status || '')) &&
      cur.sat_project_id &&
      (nextSatH !== cur.sat_overtime_hours || Number(nextSatProjectId || 0) !== Number(cur.sat_project_id))
    ) {
      const curSatProj = db
        .prepare(`SELECT pm_user_id FROM projects WHERE id = ?`)
        .get(cur.sat_project_id) as { pm_user_id: number | null } | undefined;
      if (!curSatProj || Number(curSatProj.pm_user_id) !== req.user!.userId) {
        res.status(403).json({ error: '权限不足：不可修改其他项目经理的周六加班申请或已批记录' });
        return;
      }
    }
    if (
      ['已批准', '待批'].includes(String(cur.sun_overtime_status || '')) &&
      cur.sun_project_id &&
      (nextSunH !== cur.sun_overtime_hours || Number(nextSunProjectId || 0) !== Number(cur.sun_project_id))
    ) {
      const curSunProj = db
        .prepare(`SELECT pm_user_id FROM projects WHERE id = ?`)
        .get(cur.sun_project_id) as { pm_user_id: number | null } | undefined;
      if (!curSunProj || Number(curSunProj.pm_user_id) !== req.user!.userId) {
        res.status(403).json({ error: '权限不足：不可修改其他项目经理的周日加班申请或已批记录' });
        return;
      }
    }
  }

  const satChanged =
    nextSatH !== cur.sat_overtime_hours ||
    Number(nextSatProjectId || 0) !== Number(cur.sat_project_id || 0) ||
    (satOvertimeReason !== undefined && satOvertimeReason !== cur.sat_overtime_reason);
  const sunChanged =
    nextSunH !== cur.sun_overtime_hours ||
    Number(nextSunProjectId || 0) !== Number(cur.sun_project_id || 0) ||
    (sunOvertimeReason !== undefined && sunOvertimeReason !== cur.sun_overtime_reason);

  if (nextSatH > 0) {
    if (!String(satOvertimeReason ?? cur.sat_overtime_reason).trim()) {
      res.status(400).json({ error: '周六加班须填写加班事由' });
      return;
    }
    if (!nextSatProjectId) {
      res.status(400).json({ error: '周六加班须选择所属项目，以便路由对应项目经理（PM）审批' });
      return;
    }
    if (satChanged) {
      const satProj = db
        .prepare(
          `SELECT p.id, p.name, p.pm_name, p.pm_user_id, p.status FROM project_members pm JOIN projects p ON p.id = pm.project_id
           WHERE pm.engineer_id = ? AND pm.project_id = ? AND pm.member_status = '在组'`
        )
        .get(targetEngId, nextSatProjectId) as
        | { id: number; name: string; pm_name: string; pm_user_id: number | null; status: string }
        | undefined;
      if (!satProj) {
        res.status(400).json({ error: '周六加班所选项目无效：该工程师不是该项目组的在组成员' });
        return;
      }
      if (['暂停', '已终止', '归档'].includes(satProj.status)) {
        res.status(400).json({ error: `周六加班所选项目「${satProj.name}」当前状态为「${satProj.status}」` });
        return;
      }
      if (req.user!.role === 'pm' && Number(targetEngId) !== Number(req.user!.engineerId || -1) && Number(satProj.pm_user_id) !== req.user!.userId) {
        res.status(403).json({ error: '权限不足：项目经理仅可为组员申报本人负责项目的周六加班' });
        return;
      }
      const satPmRow = satProj.pm_user_id
        ? (db.prepare(`SELECT engineer_id FROM users WHERE id = ?`).get(satProj.pm_user_id) as
            | { engineer_id: number | null }
            | undefined)
        : undefined;
      const isSatPmSelf = Boolean(satPmRow?.engineer_id && Number(satPmRow.engineer_id) === Number(targetEngId));
      resolvedSatApprover = isSatPmSelf ? '调度岗/管理员' : satProj.pm_name || resolvedSatApprover;
    }
  }

  if (nextSunH > 0) {
    if (!String(sunOvertimeReason ?? cur.sun_overtime_reason).trim()) {
      res.status(400).json({ error: '周日加班为例外加班，须填写加班事由' });
      return;
    }
    if (!nextSunProjectId) {
      res.status(400).json({ error: '周日加班须选择所属项目，以便路由对应项目经理（PM）审批' });
      return;
    }
    if (sunChanged) {
      const sunProj = db
        .prepare(
          `SELECT p.id, p.name, p.pm_name, p.pm_user_id, p.status FROM project_members pm JOIN projects p ON p.id = pm.project_id
           WHERE pm.engineer_id = ? AND pm.project_id = ? AND pm.member_status = '在组'`
        )
        .get(targetEngId, nextSunProjectId) as
        | { id: number; name: string; pm_name: string; pm_user_id: number | null; status: string }
        | undefined;
      if (!sunProj) {
        res.status(400).json({ error: '周日加班所选项目无效：该工程师不是该项目组的在组成员' });
        return;
      }
      if (['暂停', '已终止', '归档'].includes(sunProj.status)) {
        res.status(400).json({ error: `周日加班所选项目「${sunProj.name}」当前状态为「${sunProj.status}」` });
        return;
      }
      if (req.user!.role === 'pm' && Number(targetEngId) !== Number(req.user!.engineerId || -1) && Number(sunProj.pm_user_id) !== req.user!.userId) {
        res.status(403).json({ error: '权限不足：项目经理仅可为组员申报本人负责项目的周日加班' });
        return;
      }
      const sunPmRow = sunProj.pm_user_id
        ? (db.prepare(`SELECT engineer_id FROM users WHERE id = ?`).get(sunProj.pm_user_id) as
            | { engineer_id: number | null }
            | undefined)
        : undefined;
      const isSunPmSelf = Boolean(sunPmRow?.engineer_id && Number(sunPmRow.engineer_id) === Number(targetEngId));
      resolvedSunApprover = isSunPmSelf ? '调度岗/管理员' : sunProj.pm_name || resolvedSunApprover;
    }
  }

  const nextSatStatus =
    nextSatH > 0
      ? nextSatH !== cur.sat_overtime_hours ||
        nextSatProjectId !== cur.sat_project_id ||
        cur.sat_overtime_status === '未申请' ||
        cur.sat_overtime_status === '驳回'
        ? '待批'
        : cur.sat_overtime_status
      : '未申请';

  const nextSunStatus =
    nextSunH > 0
      ? nextSunH !== cur.sun_overtime_hours ||
        nextSunProjectId !== cur.sun_project_id ||
        cur.sun_overtime_status === '未申请' ||
        cur.sun_overtime_status === '驳回'
        ? '待批'
        : cur.sun_overtime_status
      : '未申请';

  const qDays = getIsoWeekDays(cleanWeekCode);
  const satMutated = satChanged || nextSatStatus !== cur.sat_overtime_status;
  const sunMutated = sunChanged || nextSunStatus !== cur.sun_overtime_status;
  if (satMutated && qDays[5]) {
    const lockSat = getLockedMonthForEngineerMonths(Number(targetEngId), [qDays[5].slice(0, 7)], req.user!.role);
    if (lockSat) {
      res.status(400).json({
        error:
          lockSat.reason === 'confirmed'
            ? `该工程师在 ${lockSat.month} 月份的月度结算已确认归档，不可变更周六加班申请`
            : `该工程师在 ${lockSat.month} 月份的考勤快照已结算锁定，不可变更周六加班申请`,
      });
      return;
    }
  }
  if (sunMutated && qDays[6]) {
    const lockSun = getLockedMonthForEngineerMonths(Number(targetEngId), [qDays[6].slice(0, 7)], req.user!.role);
    if (lockSun) {
      res.status(400).json({
        error:
          lockSun.reason === 'confirmed'
            ? `该工程师在 ${lockSun.month} 月份的月度结算已确认归档，不可变更周日加班申请`
            : `该工程师在 ${lockSun.month} 月份的考勤快照已结算锁定，不可变更周日加班申请`,
      });
      return;
    }
  }

  const nextDutyStart = canEditBaseQuota
    ? cleanDutyStart ?? cur.duty_start_date
    : cur.duty_start_date;
  const nextDutyEnd = canEditBaseQuota
    ? cleanDutyEnd ?? cur.duty_end_date
    : cur.duty_end_date;
  if (canEditBaseQuota && nextDutyEnd < nextDutyStart) {
    res.status(400).json({ error: '在岗结束日期不能早于在岗开始日期' });
    return;
  }

  // F11: 若管理角色更新了个人在岗起止日期，自动按起止日期内的工作日天数 × 8h 计算在岗基准工时
  let nextWeekdayHours = cur.weekday_hours;
  if (canEditBaseQuota) {
    const datesChanged =
      (cleanDutyStart !== undefined && cleanDutyStart !== cur.duty_start_date) ||
      (cleanDutyEnd !== undefined && cleanDutyEnd !== cur.duty_end_date);
    if (datesChanged) {
      const workdays = countWeekdaysBetween(nextDutyStart, nextDutyEnd);
      nextWeekdayHours = Math.max(0, Math.min(40, workdays * 8));
    } else if (weekdayHours !== undefined) {
      nextWeekdayHours = Math.max(0, Math.min(40, Number(weekdayHours)));
    }
  }
  const nextLeaveHours = !canEditBaseQuota
    ? cur.leave_hours
    : leaveHours !== undefined
    ? Math.max(0, Number(leaveHours))
    : cur.leave_hours;

  const curNonProjReserved =
    cur.non_project_reserved_hours !== null && cur.non_project_reserved_hours !== undefined
      ? Number(cur.non_project_reserved_hours)
      : null;
  const nonProjReservedChanged =
    (nextNonProjReserved === null) !== (curNonProjReserved === null) ||
    (nextNonProjReserved !== null && curNonProjReserved !== null && Number(nextNonProjReserved) !== curNonProjReserved);
  const baseQuotaChanged =
    nextDutyStart !== cur.duty_start_date ||
    nextDutyEnd !== cur.duty_end_date ||
    Number(nextWeekdayHours) !== Number(cur.weekday_hours) ||
    Number(nextLeaveHours) !== Number(cur.leave_hours) ||
    nonProjReservedChanged;
  if (baseQuotaChanged) {
    const baseMonths = qDays.slice(0, 5).map((d: string) => d.slice(0, 7));
    const lockBase = getLockedMonthForEngineerMonths(Number(targetEngId), baseMonths, req.user!.role);
    if (lockBase) {
      res.status(400).json({
        error:
          lockBase.reason === 'confirmed'
            ? `该工程师在 ${lockBase.month} 月份的月度结算已确认归档，不可变更周基础额度或请假工时`
            : `该工程师在 ${lockBase.month} 月份的考勤快照已结算锁定，不可变更周基础额度或请假工时`,
      });
      return;
    }
  }

  const overtimeChanged =
    nextSatStatus !== cur.sat_overtime_status ||
    nextSunStatus !== cur.sun_overtime_status ||
    Number(nextSatProjectId || 0) !== Number(cur.sat_project_id || 0) ||
    Number(nextSunProjectId || 0) !== Number(cur.sun_project_id || 0);
  const summary = runInTx(() => {
    db.prepare(
      `UPDATE weekly_quotas
       SET week_code = ?, duty_start_date = ?, duty_end_date = ?, weekday_hours = ?, leave_hours = ?,
           non_project_reserved_hours = ?,
           sat_overtime_hours = ?, sat_overtime_reason = ?, sat_overtime_approver = ?, sat_overtime_status = ?, sat_project_id = ?,
           sun_overtime_hours = ?, sun_overtime_reason = ?, sun_overtime_approver = ?, sun_overtime_status = ?, sun_project_id = ?,
           updated_at = datetime('now', 'localtime')
       WHERE id = ?`
    ).run(
      cleanWeekCode,
      nextDutyStart,
      nextDutyEnd,
      nextWeekdayHours,
      nextLeaveHours,
      nextNonProjReserved,
      nextSatH,
      satOvertimeReason ?? cur.sat_overtime_reason,
      resolvedSatApprover,
      nextSatStatus,
      nextSatProjectId,
      nextSunH,
      sunOvertimeReason ?? cur.sun_overtime_reason,
      resolvedSunApprover,
      nextSunStatus,
      nextSunProjectId,
      quotaId
    );

    if (overtimeChanged) {
      recomputeEngineerWeekDispatchOvertime(targetEngId, cleanWeekCode, req.user!.role);
    }
    return syncEngineerWeekOverDispatchStatus(targetEngId, cleanWeekCode, req.user!.role);
  });
  if (nextSatStatus === '待批' && (satChanged || cur.sat_overtime_status !== '待批') && nextSatProjectId) {
    notifyOvertimePendingReview({
      quotaId,
      engineerId: targetEngId,
      engineerName: summary.engineerName,
      weekCode: cleanWeekCode,
      dayType: 'sat',
      hours: nextSatH,
      projectId: nextSatProjectId,
      reason: String(satOvertimeReason ?? cur.sat_overtime_reason ?? ''),
    });
  }
  if (nextSunStatus === '待批' && (sunChanged || cur.sun_overtime_status !== '待批') && nextSunProjectId) {
    notifyOvertimePendingReview({
      quotaId,
      engineerId: targetEngId,
      engineerName: summary.engineerName,
      weekCode: cleanWeekCode,
      dayType: 'sun',
      hours: nextSunH,
      projectId: nextSunProjectId,
      reason: String(sunOvertimeReason ?? cur.sun_overtime_reason ?? ''),
    });
  }
  writeAuditLog({
    module: '周报工额度',
    action: '更新周额度/加班申请',
    targetCode: cleanWeekCode,
    detail: `工程师 #${targetEngId} ${cleanWeekCode} 在岗 ${nextDutyStart}~${nextDutyEnd}（${nextWeekdayHours}h），请假 ${nextLeaveHours}h，周六加班 ${nextSatH}h，周日加班 ${nextSunH}h`,
    operatorName: req.user!.displayName,
    operatorRole: req.user!.role,
  });
  res.json({ quota: summary });
});

projectsAndDispatchRouter.post(
  '/weekly-quotas/:id/approve-overtime',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const id = Number(req.params.id);
    const { dayType, decision } = req.body || {}; // dayType: 'sat' | 'sun', decision: '已批准' | '驳回'
    if (!['sat', 'sun'].includes(dayType) || !['已批准', '驳回'].includes(decision)) {
      res.status(400).json({ error: '参数错误：dayType 需为 sat/sun，decision 需为 已批准/驳回' });
      return;
    }
    const row = db
      .prepare(`SELECT * FROM weekly_quotas WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!row) {
      res.status(404).json({ error: '周额度记录不存在' });
      return;
    }

    const curDayHours = dayType === 'sat' ? Number(row.sat_overtime_hours || 0) : Number(row.sun_overtime_hours || 0);
    const curDayStatus = dayType === 'sat' ? row.sat_overtime_status : row.sun_overtime_status;
    if (curDayStatus === '未申请' || curDayHours <= 0) {
      res.status(400).json({ error: '该工程师本周未提交对应周末加班申请，不可审批' });
      return;
    }
    const wkDaysOt = getIsoWeekDays(normalizeWeekCode(String(row.week_code || '')));
    const targetOtDate = wkDaysOt[dayType === 'sat' ? 5 : 6];
    const otMonths = targetOtDate ? [targetOtDate.slice(0, 7)] : Array.from(new Set(wkDaysOt.map((d: string) => d.slice(0, 7))));
    const lockOt = getLockedMonthForEngineerMonths(Number(row.engineer_id), otMonths, req.user!.role);
    if (lockOt) {
      res.status(400).json({
        error:
          lockOt.reason === 'confirmed'
            ? `该工程师在 ${lockOt.month} 月份的月度结算已确认归档，不可再审批或变更该周加班状态`
            : `该工程师在 ${lockOt.month} 月份的考勤快照已结算锁定，不可再审批或变更该周加班状态`,
      });
      return;
    }

    const projId = dayType === 'sat' ? row.sat_project_id : row.sun_project_id;
    const isPmSelfOvertime = projId
      ? Boolean(
          db
            .prepare(
              `SELECT 1 FROM projects p JOIN users u ON u.id = p.pm_user_id WHERE p.id = ? AND u.engineer_id = ? LIMIT 1`
            )
            .get(projId, row.engineer_id)
        )
      : false;

    if (req.user!.role !== 'admin' && req.user!.engineerId && Number(row.engineer_id) === Number(req.user!.engineerId)) {
      res.status(403).json({
        error: '权限不足：非管理员不可自行审批本人的周末加班申请，请由其他审批人或系统管理员处理',
      });
      return;
    }
    if (req.user!.role === 'pm') {
      if (!projId) {
        res.status(403).json({ error: '权限不足：该加班申请未关联具体项目，请由系统管理员处理' });
        return;
      }
      const proj = db
        .prepare(`SELECT pm_user_id, status, name FROM projects WHERE id = ?`)
        .get(projId) as { pm_user_id: number; status: string; name: string } | undefined;
      if (!proj || proj.pm_user_id !== req.user!.userId) {
        res.status(403).json({ error: '权限不足：仅对应项目的项目经理（PM）可审批该周末加班申请' });
        return;
      }
      if (['已终止', '归档', '暂停'].includes(proj.status)) {
        res.status(400).json({ error: `所属项目「${proj.name}」当前状态为「${proj.status}」，不可审批加班` });
        return;
      }
    } else if (req.user!.role === 'dispatcher') {
      if (!isPmSelfOvertime) {
        res.status(403).json({
          error: '权限不足：普通工程师的周末加班由所属项目经理（PM）或系统管理员审批；资源调度岗仅审批 PM 本人的周末加班申请',
        });
        return;
      }
      if (decision === '已批准' && projId) {
        const proj = db
          .prepare(`SELECT status, name FROM projects WHERE id = ?`)
          .get(projId) as { status: string; name: string } | undefined;
        if (proj && ['已终止', '归档', '暂停'].includes(proj.status)) {
          res.status(400).json({ error: `所属项目「${proj.name}」当前状态为「${proj.status}」，不可审批通过加班` });
          return;
        }
      }
    } else if (decision === '已批准') {
      if (projId) {
        const proj = db
          .prepare(`SELECT status, name FROM projects WHERE id = ?`)
          .get(projId) as { status: string; name: string } | undefined;
        if (proj && ['已终止', '归档', '暂停'].includes(proj.status)) {
          res.status(400).json({ error: `所属项目「${proj.name}」当前状态为「${proj.status}」，不可审批通过加班` });
          return;
        }
      }
    }

    const summary = runInTx(() => {
      if (dayType === 'sat') {
        db.prepare(
          `UPDATE weekly_quotas SET sat_overtime_status = ?, sat_overtime_approver = ? WHERE id = ?`
        ).run(decision, req.user!.displayName, id);
      } else {
        db.prepare(
          `UPDATE weekly_quotas SET sun_overtime_status = ?, sun_overtime_approver = ? WHERE id = ?`
        ).run(decision, req.user!.displayName, id);
      }
      recomputeEngineerWeekDispatchOvertime(row.engineer_id, row.week_code, req.user!.role);
      return syncEngineerWeekOverDispatchStatus(row.engineer_id, row.week_code, req.user!.role);
    });
    notifyOvertimeReviewed({
      quotaId: id,
      engineerId: Number(row.engineer_id),
      weekCode: row.week_code,
      dayType,
      decision,
      reviewerName: req.user!.displayName,
    });
    writeAuditLog({
      module: '加班审批',
      action: `${dayType === 'sat' ? '周六' : '周日'}加班-${decision}`,
      targetCode: row.week_code,
      detail: `工程师 #${row.engineer_id} ${row.week_code} ${dayType === 'sat' ? '周六' : '周日'}加班审批结果：${decision}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ quota: summary });
  }
);

// ==================== 7. 周派工记录与跨项目协调看板 ====================
projectsAndDispatchRouter.get('/dispatches', requireAuth, (req, res) => {
  const weekCode = req.query.weekCode ? normalizeWeekCode(req.query.weekCode) : '';
  if (weekCode && !isValidWeekCode(weekCode)) {
    res.status(400).json({ error: `无效周次：${weekCode}` });
    return;
  }
  const projectId = req.query.projectId ? Number(req.query.projectId) : null;
  const user = req.user!;

  const conds: string[] = [];
  const params: any[] = [];
  if (weekCode) {
    conds.push(`UPPER(TRIM(d.week_code)) = ?`);
    params.push(weekCode);
  }
  if (projectId) {
    conds.push(`d.project_id = ?`);
    params.push(projectId);
  }
  if (user.role === 'engineer') {
    conds.push(`d.engineer_id = ?`);
    params.push(user.engineerId || -1);
  }

  const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT d.*,
              p.project_code, p.name as project_name, p.customer_business, p.is_presales, p.status as project_status, p.pm_user_id,
              e.engineer_code, e.name as engineer_name, e.resource_type, e.home_business,
              COALESCE(NULLIF(d.target_utilization, 0), NULLIF(lb.target_utilization, 0), 1) as target_utilization,
              COALESCE((SELECT SUM(t.hours) FROM timesheets t WHERE t.dispatch_id = d.id AND t.work_category = '项目有效工时' AND t.status != '驳回'), 0) as cumulative_reported_hours
       FROM dispatches d
       JOIN projects p ON p.id = d.project_id
       JOIN engineers e ON e.id = d.engineer_id
       LEFT JOIN level_benchmarks lb ON lb.exp_level = e.exp_level
       ${whereSql}
       ORDER BY d.week_code DESC, d.id DESC`
    )
    .all(...params) as Record<string, any>[];

  // 缓存按 engineerId + weekCode 的周容量摘要，避免重复计算
  const quotaCache = new Map<string, ReturnType<typeof getEngineerWeeklyQuotaSummary>>();
  const today = getLocalDateStr();

  const enriched = rows.map((r) => {
    const normWeek = normalizeWeekCode(r.week_code);
    const key = `${r.engineer_id}::${normWeek}`;
    let q = quotaCache.get(key);
    if (!q) {
      q = getEngineerWeeklyQuotaSummary(r.engineer_id, normWeek);
      quotaCache.set(key, q);
    }

    // 跨项目冲突清单：剔除本项目后的同工程师同周次其他项目派工
    const conflicts = db
      .prepare(
        `SELECT p.name as project_name, p.project_code, SUM(d2.dispatch_hours) as hours
         FROM dispatches d2
         JOIN projects p ON p.id = d2.project_id
         WHERE d2.engineer_id = ? AND UPPER(TRIM(d2.week_code)) = ? AND d2.project_id != ? AND d2.dispatch_status != '已撤销' AND p.status NOT IN ('已终止', '归档')
         GROUP BY d2.project_id`
      )
      .all(r.engineer_id, normWeek, r.project_id) as {
      project_name: string;
      project_code: string;
      hours: number;
    }[];

    const cumRep = Number((r.cumulative_reported_hours || 0).toFixed(2));
    const remainingReportable = Number(
      Math.max(0, Number(r.dispatch_hours) - cumRep).toFixed(2)
    );
    const isOverdue =
      r.dispatch_status === '已派工' &&
      !['暂停', '已终止', '归档'].includes(String(r.project_status || '')) &&
      r.due_date < today &&
      remainingReportable > 0;

    const baseRow: Record<string, any> = {
      ...r,
      dispatch_dates: safeJsonArray(r.dispatch_dates),
      cumulative_reported_hours: cumRep,
      remaining_reportable_hours: remainingReportable,
      week_dispatched_total: q.dispatchedHours,
      week_dispatch_limit: q.recommendedQuota,
      week_dispatch_remaining: q.dispatchRemainingCapacity,
      is_over_dispatched: q.isOverDispatched,
      cross_project_conflicts: conflicts,
      is_overdue: isOverdue,
    };
    const hideCostForViewer =
      user.role === 'engineer' ||
      (user.role === 'pm' && Number(r.pm_user_id || 0) !== Number(user.userId));
    if (hideCostForViewer) {
      const { unit_rate: _ur, target_utilization: _tu, ...safeRow } = baseRow;
      return safeRow;
    }
    return {
      ...baseRow,
      // F08 / P1-3: 按派工时快照等级的标准单价（个人单价 / 目标利用率）× 加班系数计算计划成本
      planned_cost: Number(
        (
          Number(r.dispatch_hours) *
          calcStandardRate(Number(r.unit_rate), Number(r.target_utilization || 1)) *
          Number(r.overtime_multiplier || 1.0)
        ).toFixed(2)
      ),
    };
  });

  res.json({ dispatches: enriched });
});

function isWeekendOvertimeApprovedForProject(
  qRow: Record<string, any> | undefined,
  hasSat: boolean,
  hasSun: boolean,
  projectId?: number | null
): boolean {
  if (!qRow) return false;
  const satOk =
    hasSat &&
    Number(qRow.sat_overtime_hours || 0) > 0 &&
    qRow.sat_overtime_status === '已批准' &&
    (!qRow.sat_project_id || !projectId || Number(qRow.sat_project_id) === Number(projectId));
  const sunOk =
    hasSun &&
    Number(qRow.sun_overtime_hours || 0) > 0 &&
    qRow.sun_overtime_status === '已批准' &&
    (!qRow.sun_project_id || !projectId || Number(qRow.sun_project_id) === Number(projectId));
  return Boolean((!hasSat || satOk) && (!hasSun || sunOk) && (hasSat || hasSun));
}

function recomputeEngineerWeekDispatchOvertime(
  engineerId: number,
  weekCode: string,
  operatorRole = 'pm'
): void {
  const cleanWeek = normalizeWeekCode(weekCode);
  const qRow = db
    .prepare(
      `SELECT sat_overtime_hours, sat_overtime_status, sat_project_id, sun_overtime_hours, sun_overtime_status, sun_project_id
       FROM weekly_quotas WHERE engineer_id = ? AND UPPER(TRIM(week_code)) = ?
       ORDER BY CASE WHEN week_code = ? THEN 0 ELSE 1 END, id DESC LIMIT 1`
    )
    .get(engineerId, cleanWeek, cleanWeek) as Record<string, any> | undefined;

  const disps = db
    .prepare(
      `SELECT d.id, d.project_id, d.date_type, d.dispatch_dates, d.plan_start_date, d.due_date, d.week_code, p.status as project_status
       FROM dispatches d
       JOIN projects p ON p.id = d.project_id
       WHERE d.engineer_id = ? AND UPPER(TRIM(d.week_code)) = ? AND d.dispatch_status != '已撤销' AND d.date_type != '工作日'`
    )
    .all(engineerId, cleanWeek) as {
      id: number;
      project_id: number;
      date_type: string;
      dispatch_dates: string;
      plan_start_date: string;
      due_date: string;
      week_code: string;
      project_status: string;
    }[];

  const updStmt = db.prepare(
    `UPDATE dispatches SET overtime_approved = ?, overtime_multiplier = ? WHERE id = ?`
  );
  for (const d of disps) {
    if (['已终止', '归档'].includes(d.project_status)) continue;
    if (getLockedMonthForEngineerMonths(engineerId, extractDispatchMonths(d), operatorRole)) continue;
    const dt = String(d.date_type || '');
    const hasSat = dt.includes('周六') || dt.includes('双休');
    const hasSun = dt.includes('周日') || dt.includes('双休');
    const approved = isWeekendOvertimeApprovedForProject(qRow, hasSat, hasSun, d.project_id);
    updStmt.run(approved ? 1 : 0, approved ? 1.5 : 1.0, d.id);
  }
}

function resolveDispatchDatesAndOvertime(
  input: {
    dispatchDates?: unknown;
    planStartDate?: string;
    dueDate?: string;
    dateType?: string;
  },
  engineerId: number,
  weekCode: string,
  projectId?: number | null
) {
  const cleanWeek = normalizeWeekCode(weekCode);
  if (!isValidWeekCode(cleanWeek)) {
    throw new Error(`无效派工周次：${weekCode}`);
  }
  let dates: string[] = [];
  if (Array.isArray(input.dispatchDates)) {
    const cleaned: string[] = [];
    for (const d of input.dispatchDates) {
      const raw = String(d || '').trim().slice(0, 10);
      if (!raw) continue;
      if (!isValidIsoDate(raw)) {
        throw new Error(`无效派工日期：${d}`);
      }
      cleaned.push(raw);
    }
    dates = Array.from(new Set(cleaned)).sort();
  }
  const startRaw = String(input.planStartDate || '').trim().slice(0, 10);
  const dueRaw = String(input.dueDate || '').trim().slice(0, 10);
  if (startRaw && !isValidIsoDate(startRaw)) {
    throw new Error(`无效计划开始日期：${input.planStartDate}`);
  }
  if (dueRaw && !isValidIsoDate(dueRaw)) {
    throw new Error(`无效任务截止日期：${input.dueDate}`);
  }

  if (dates.length === 0) {
    if (startRaw && dueRaw && dueRaw >= startRaw) {
      const s = new Date(`${startRaw}T00:00:00Z`);
      const e = new Date(`${dueRaw}T00:00:00Z`);
      const cur = new Date(s);
      for (let i = 0; i < 31 && cur <= e; i++) {
        dates.push(cur.toISOString().slice(0, 10));
        cur.setUTCDate(cur.getUTCDate() + 1);
      }
    } else if (dueRaw) {
      dates = [dueRaw];
    } else if (startRaw) {
      dates = [startRaw];
    }
  }

  const finalStart = dates[0] || startRaw || dueRaw;
  const finalDue = dates[dates.length - 1] || dueRaw || startRaw;

  let hasWorkday = false;
  let hasSat = input.dateType === '周六加班' || input.dateType === '周末双休加班';
  let hasSun = input.dateType === '周日加班' || input.dateType === '周末双休加班';
  for (const d of dates) {
    if (dateToWeekCode(d) !== cleanWeek) {
      throw new Error(`所选派工日期 ${d} 属于 ${dateToWeekCode(d)}，与派工周次 ${cleanWeek} 不一致`);
    }
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (dow >= 1 && dow <= 5) hasWorkday = true;
    if (dow === 6) hasSat = true;
    if (dow === 0) hasSun = true;
  }
  if (dueRaw && Array.isArray(input.dispatchDates) && dates.length > 0) {
    const dueDow = new Date(`${dueRaw}T00:00:00Z`).getUTCDay();
    const dueIsWeekend = dueDow === 0 || dueDow === 6;
    if (hasWorkday && dueIsWeekend) {
      throw new Error('工作日派工单的截止日期不可落在周六或周日，请拆分为周末加班派工单');
    }
  }
  if (hasWorkday && (hasSat || hasSun)) {
    throw new Error(
      '工作日派工与周末加班派工不可混在同一张派工单中（避免工作日工时被放大 1.5 倍成本），请拆分为两行分别下发'
    );
  }

  const effDateType =
    hasSat && hasSun
      ? '周末双休加班'
      : hasSat
        ? '周六加班'
        : hasSun
          ? '周日加班'
          : '工作日';

  let otApproved = 0;
  let otMultiplier = 1.0;
  if (hasSat || hasSun) {
    ensureWeeklyQuotaRow(engineerId, cleanWeek);
    const qRow = db
      .prepare(
        `SELECT sat_overtime_hours, sat_overtime_status, sat_project_id, sun_overtime_hours, sun_overtime_status, sun_project_id
         FROM weekly_quotas WHERE engineer_id = ? AND UPPER(TRIM(week_code)) = ?
         ORDER BY CASE WHEN week_code = ? THEN 0 ELSE 1 END, id DESC LIMIT 1`
      )
      .get(engineerId, cleanWeek, cleanWeek) as Record<string, any> | undefined;
    if (isWeekendOvertimeApprovedForProject(qRow, hasSat, hasSun, projectId)) {
      otApproved = 1;
      otMultiplier = 1.5;
    }
  }

  return {
    dates,
    finalStart,
    finalDue,
    effDateType,
    otApproved,
    otMultiplier,
  };
}

function insertSingleDispatchInTx(
  input: Record<string, any>,
  proj: Record<string, any>,
  operatorName: string,
  operatorRole = 'admin'
) {
  const {
    weekCode,
    stageName,
    engineerId,
    jobRole,
    headcount,
    expLevel,
    dispatchHours,
    dispatchType,
    dateType,
    dispatchDates,
    overtimeReason,
    overtimeApprover,
    planStartDate,
    dueDate,
    revisionFlag,
    revisionReason,
    notes,
  } = input;

  if (!weekCode || !engineerId || !dispatchHours) {
    throw new Error('派工周次、工程师、派工工时为必填项');
  }
  const dispHoursNum = Number(dispatchHours);
  if (!Number.isInteger(dispHoursNum) || dispHoursNum < 1) {
    throw new Error('派工工时必须为 >= 1 的整数小时（与报工整小时口径一致）');
  }

  const resolvedStageName = String(stageName || proj.current_stage || '').trim();
  const stageCheck = db
    .prepare(`SELECT stage_status FROM project_stages WHERE project_id = ? AND stage_name = ?`)
    .get(proj.id, resolvedStageName) as { stage_status: string } | undefined;
  if (!stageCheck) {
    throw new Error(`项目「${proj.name}」不存在阶段「${resolvedStageName}」`);
  }
  if (stageCheck.stage_status === '已完成') {
    throw new Error(`阶段「${resolvedStageName}」已完成，不可向已完成阶段下发新派工`);
  }

  const member = db
    .prepare(
      `SELECT * FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
    )
    .get(proj.id, Number(engineerId)) as Record<string, any> | undefined;
  if (!member) {
    throw new Error('所选工程师不在该项目组的“在组”成员列表中，请先在项目组管理中添加成员');
  }

  const eng = db
    .prepare(`SELECT * FROM engineers WHERE id = ?`)
    .get(Number(engineerId)) as Record<string, any>;
  if (!eng || Number(eng.is_active ?? 1) === 0) {
    throw new Error(`工程师「${eng?.name || engineerId}」账号已停用，不可派工`);
  }
  if (eng.status === '休假') {
    throw new Error(`工程师「${eng.name}」当前状态为「休假」，不可下发派工`);
  }

  const effectiveRevFlag = dispatchType === '临时增补' ? '异常修订' : revisionFlag || '正常';
  if (effectiveRevFlag === '异常修订' && !String(revisionReason || '').trim()) {
    throw new Error('临时增补或异常修订必须填写修订原因');
  }

  requireApprovedCoreBorrow(eng.id, proj.id);

  const cleanWeek = normalizeWeekCode(weekCode);
  if (!isValidWeekCode(cleanWeek)) {
    throw new Error(`无效派工周次：${weekCode}`);
  }
  const resolved = resolveDispatchDatesAndOvertime(
    { dispatchDates, planStartDate, dueDate, dateType },
    eng.id,
    cleanWeek,
    proj.id
  );
  if (!resolved.finalDue) {
    throw new Error('请至少选择一个派工日期或填写任务截止日');
  }
  for (const dt of resolved.dates) {
    if (dateToWeekCode(dt) !== cleanWeek) {
      throw new Error(`所选派工日期 ${dt} 属于 ${dateToWeekCode(dt)}，与派工周次 ${cleanWeek} 不一致`);
    }
  }

  const lockDisp = getLockedMonthForEngineerMonths(
    eng.id,
    extractDispatchMonths({
      dispatch_dates: resolved.dates,
      plan_start_date: resolved.finalStart,
      due_date: resolved.finalDue,
      week_code: cleanWeek,
    }),
    operatorRole
  );
  if (lockDisp) {
    throw new Error(
      lockDisp.reason === 'confirmed'
        ? `工程师「${eng.name}」在 ${lockDisp.month} 月份的月度结算已确认归档，不可新增该月派工`
        : `工程师「${eng.name}」在 ${lockDisp.month} 月份的考勤快照已结算锁定，不可新增该月派工`
    );
  }

  let resolvedExpLevel = normalizeExpLevel(eng.exp_level) || eng.exp_level;
  if (expLevel !== undefined && String(expLevel).trim() !== '') {
    const norm = normalizeExpLevel(expLevel);
    if (!norm) {
      throw new Error(`无效的职级：${expLevel}`);
    }
    resolvedExpLevel = norm;
  }
  const engTargetUtil = getLevelBenchmark(normalizeExpLevel(eng.exp_level) || eng.exp_level).targetUtilization;

  const code = nextCode('DSP', 'dispatches', 'dispatch_code');
  const r = db
    .prepare(
      `INSERT INTO dispatches
        (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level,
         dispatch_hours, dispatch_type, date_type, dispatch_dates, overtime_reason, overtime_approver, overtime_approved,
         plan_start_date, due_date, report_cycle, dispatch_status, coord_status,
         revision_flag, revision_reason, unit_rate, target_utilization, overtime_multiplier, created_by, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '已派工', '无需协调', ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      code,
      cleanWeek,
      proj.id,
      resolvedStageName,
      eng.id,
      jobRole || member.assigned_job_role,
      Number(headcount || 1),
      resolvedExpLevel,
      Number(dispatchHours),
      dispatchType || '周计划',
      resolved.effDateType,
      JSON.stringify(resolved.dates),
      overtimeReason || '',
      overtimeApprover || '',
      resolved.otApproved,
      resolved.finalStart,
      resolved.finalDue,
      cleanWeek,
      effectiveRevFlag,
      revisionReason || '',
      eng.standard_rate,
      engTargetUtil,
      resolved.otMultiplier,
      operatorName,
      notes || ''
    );

  return {
    id: Number(r.lastInsertRowid),
    dispatchCode: code,
    weekCode: cleanWeek,
    eng,
    otMultiplier: resolved.otMultiplier,
  };
}

projectsAndDispatchRouter.post(
  '/dispatches',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const { weekCode, projectId, dispatchHours, dispatchType } = req.body || {};
    if (!projectId) {
      res.status(400).json({ error: '请选择派工项目' });
      return;
    }
    const proj = db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(Number(projectId)) as Record<string, any> | undefined;
    if (!proj) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, proj, res)) return;
    if (['已终止', '归档'].includes(proj.status)) {
      res.status(400).json({ error: `项目「${proj.name}」当前状态为「${proj.status}」，不可修改配置或排期` });
      return;
    }
    if (['已终止', '归档', '暂停'].includes(proj.status)) {
      res.status(400).json({ error: `项目「${proj.name}」当前状态为「${proj.status}」，不可新增派工` });
      return;
    }
    if (!proj.team_code) {
      res.status(400).json({ error: '该项目尚未完成立项建组，不得进入派工环节' });
      return;
    }

    db.exec('BEGIN');
    try {
      const inserted = insertSingleDispatchInTx(req.body, proj, req.user!.displayName, req.user!.role);
      const quotaAfter = syncEngineerWeekOverDispatchStatus(inserted.eng.id, inserted.weekCode);
      db.exec('COMMIT');

      writeAuditLog({
        module: '周派工',
        action: '新增派工',
        targetCode: inserted.dispatchCode,
        detail: `向 ${inserted.eng.name} 派工 ${proj.name}（${inserted.weekCode}，${dispatchHours}h，类型：${dispatchType || '周计划'}，系数：${inserted.otMultiplier}x）${quotaAfter.isOverDispatched ? ' [触发超派工待协调]' : ''}`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });

      notifyDispatchAssigned({
        dispatchCode: inserted.dispatchCode,
        engineerId: inserted.eng.id,
        projectName: proj.name,
        weekCode: inserted.weekCode,
        hours: Number(dispatchHours),
        jobRole: String(req.body?.jobRole || inserted.eng.job_role || ''),
        stageName: String(req.body?.stageName || ''),
      });

      res.status(201).json({
        id: inserted.id,
        dispatchCode: inserted.dispatchCode,
        quotaSummary: quotaAfter,
      });
    } catch (err: any) {
      db.exec('ROLLBACK');
      res.status(400).json({ error: err?.message || '派工失败' });
    }
  }
);

projectsAndDispatchRouter.post(
  '/dispatches/batch',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const { weekCode, projectId, dispatchType, revisionReason, items } = req.body || {};
    if (!weekCode || !projectId || !Array.isArray(items) || items.length === 0) {
      res.status(400).json({ error: '请填写派工周次、派工项目并至少添加 1 行派工明细' });
      return;
    }
    const proj = db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(Number(projectId)) as Record<string, any> | undefined;
    if (!proj) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, proj, res)) return;
    if (['已终止', '归档'].includes(proj.status)) {
      res.status(400).json({ error: `项目「${proj.name}」当前状态为「${proj.status}」，不可修改配置或排期` });
      return;
    }
    if (['已终止', '归档', '暂停'].includes(proj.status)) {
      res.status(400).json({ error: `项目「${proj.name}」当前状态为「${proj.status}」，不可新增派工` });
      return;
    }
    if (!proj.team_code) {
      res.status(400).json({ error: '该项目尚未完成立项建组，不得进入派工环节' });
      return;
    }

    const created: { id: number; dispatchCode: string; weekCode: string; engineerId: number; engineerName: string }[] = [];
    let overCount = 0;
    db.exec('BEGIN');
    try {
      for (let i = 0; i < items.length; i++) {
        const row = items[i] || {};
        try {
          const ins = insertSingleDispatchInTx(
            {
              ...row,
              weekCode: row.weekCode || weekCode,
              dispatchType: row.dispatchType || dispatchType || '周计划',
              revisionReason: row.revisionReason || revisionReason || '',
            },
            proj,
            req.user!.displayName,
            req.user!.role
          );
          created.push({
            id: ins.id,
            dispatchCode: ins.dispatchCode,
            weekCode: ins.weekCode,
            engineerId: ins.eng.id,
            engineerName: ins.eng.name,
          });
        } catch (rowErr: any) {
          throw new Error(`第 ${i + 1} 行失败：${rowErr?.message || '校验未通过'}`);
        }
      }
      const uniqPairs = Array.from(
        new Set(created.map((c) => `${c.engineerId}::${c.weekCode}`))
      );
      for (const pair of uniqPairs) {
        const [eidStr, wc] = pair.split('::');
        const q = syncEngineerWeekOverDispatchStatus(Number(eidStr), wc);
        if (q.isOverDispatched) overCount++;
      }
      db.exec('COMMIT');
    } catch (err: any) {
      db.exec('ROLLBACK');
      res.status(400).json({ error: err?.message || '批量派工失败，已整批回滚' });
      return;
    }

    const batchWeekLabel = normalizeWeekCode(weekCode);
    writeAuditLog({
      module: '周派工',
      action: '多人批量派工',
      targetCode: proj.project_code,
      detail: `项目 ${proj.name}（${batchWeekLabel}）一次性批量派工 ${created.length} 条（${created.map((c) => c.engineerName).join('、')}）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });

    for (let i = 0; i < created.length; i++) {
      const c = created[i];
      const row = items[i] || {};
      notifyDispatchAssigned({
        dispatchCode: c.dispatchCode,
        engineerId: c.engineerId,
        projectName: proj.name,
        weekCode: c.weekCode,
        hours: Number(row.dispatchHours || 0),
        jobRole: String(row.jobRole || ''),
        stageName: String(row.stageName || ''),
      });
    }

    res.status(201).json({
      count: created.length,
      ids: created.map((c) => c.id),
      dispatches: created,
      overDispatchedCount: overCount,
    });
  }
);

projectsAndDispatchRouter.patch(
  '/dispatches/:id',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(`SELECT * FROM dispatches WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '派工单不存在' });
      return;
    }
    const dispProj = db
      .prepare(`SELECT pm_user_id, name, status FROM projects WHERE id = ?`)
      .get(existing.project_id) as Record<string, any> | undefined;
    if (dispProj && !assertCanManageProject(req.user!, dispProj, res)) return;
    if (['已撤销', '已完成'].includes(existing.dispatch_status)) {
      res.status(400).json({ error: `当前派工单状态为「${existing.dispatch_status}」，终态单据不可修订` });
      return;
    }
    if (dispProj && ['已终止', '归档'].includes(dispProj.status)) {
      res.status(400).json({ error: `所属项目「${dispProj.name}」当前状态为「${dispProj.status}」，不可修订派工` });
      return;
    }
    const { dispatchHours, dueDate, dispatchDates, stageName, revisionReason, dispatchStatus } =
      req.body || {};
    const cleanDueDate = dueDate !== undefined ? normalizeIsoDate(dueDate) : undefined;
    if (dispProj && dispProj.status === '暂停') {
      const isCancelOnly = dispatchStatus === '已撤销';
      const isPureReduce =
        dispatchHours !== undefined &&
        Number(dispatchHours) < Number(existing.dispatch_hours || 0) &&
        (dispatchStatus === undefined || dispatchStatus === existing.dispatch_status) &&
        (stageName === undefined || String(stageName).trim() === String(existing.stage_name || '')) &&
        (cleanDueDate === undefined || cleanDueDate === '' || cleanDueDate === String(existing.due_date || '')) &&
        dispatchDates === undefined;
      if (!isCancelOnly && !isPureReduce) {
        res.status(400).json({
          error: `所属项目「${dispProj.name}」当前为「暂停」状态，仅允许减派工时或撤销派工以释放产能`,
        });
        return;
      }
    }
    if (dispatchStatus !== undefined && !['待确认', '已派工', '超派工待协调', '已完成', '已撤销'].includes(String(dispatchStatus))) {
      res.status(400).json({ error: `无效的派工状态：${dispatchStatus}` });
      return;
    }
    if (!String(revisionReason || '').trim()) {
      res.status(400).json({ error: '修改派工单必须填写修订原因（留痕要求）' });
      return;
    }
    if (cleanDueDate !== undefined && cleanDueDate !== '' && !isValidIsoDate(cleanDueDate)) {
      res.status(400).json({ error: `无效任务截止日期：${dueDate}` });
      return;
    }
    if (cleanDueDate) {
      if (dateToWeekCode(cleanDueDate) !== normalizeWeekCode(existing.week_code)) {
        res.status(400).json({ error: `截止日期 ${cleanDueDate} 必须属于派工周次 ${existing.week_code}` });
        return;
      }
      if (existing.plan_start_date && cleanDueDate < String(existing.plan_start_date)) {
        res.status(400).json({ error: `截止日期 ${cleanDueDate} 不能早于任务开始日期 ${existing.plan_start_date}` });
        return;
      }
    }
    if (stageName !== undefined) {
      const cleanStage = String(stageName).trim();
      if (!cleanStage) {
        res.status(400).json({ error: '阶段名称不能为空' });
        return;
      }
      if (dispProj) {
        const stageExists = db
          .prepare(`SELECT id, stage_status FROM project_stages WHERE project_id = ? AND stage_name = ?`)
          .get(existing.project_id, cleanStage) as { id: number; stage_status: string } | undefined;
        if (!stageExists) {
          res.status(400).json({ error: `项目不存在阶段「${cleanStage}」` });
          return;
        }
        if (stageExists.stage_status === '已完成') {
          res.status(400).json({ error: `阶段「${cleanStage}」已完成，不可将派工转入已完成阶段` });
          return;
        }
      }
    }
    const repAggRev = db
      .prepare(
        `SELECT COALESCE(SUM(hours), 0) as cum FROM timesheets WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status != '驳回'`
      )
      .get(id) as { cum: number };
    const cumReportedRev = Number((repAggRev?.cum || 0).toFixed(2));
    if (
      dispatchHours !== undefined &&
      (!Number.isInteger(Number(dispatchHours)) || Number(dispatchHours) < 1 || Number(dispatchHours) < cumReportedRev - 1e-6)
    ) {
      res.status(400).json({ error: `派工工时必须为 >= 1 的整数小时，且不可低于已报工时（${cumReportedRev}h）` });
      return;
    }
    if (dispatchStatus === '已撤销' && cumReportedRev > 0) {
      res.status(400).json({ error: `该派工单已有 ${cumReportedRev}h 报工记录，不可直接撤销` });
      return;
    }

    const nextDispatchStatus = dispatchStatus ?? existing.dispatch_status;
    const nextStageName = stageName !== undefined ? String(stageName).trim() : existing.stage_name;
    const hoursIncreased =
      dispatchHours !== undefined && Number(dispatchHours) > Number(existing.dispatch_hours || 0);

    let nextDatesJson = existing.dispatch_dates;
    let nextStart = existing.plan_start_date;
    let nextDue = cleanDueDate ?? existing.due_date;
    let nextDateType = existing.date_type;
    let nextOtApproved = existing.overtime_approved;
    let nextOtMultiplier = existing.overtime_multiplier;

    const dueChanged = Boolean(cleanDueDate && cleanDueDate !== String(existing.due_date || ''));
    if (Array.isArray(dispatchDates) || dueChanged) {
      let baseDates: string[] = [];
      if (Array.isArray(dispatchDates)) {
        baseDates = dispatchDates.map((d: any) => String(d || '').trim().slice(0, 10)).filter(Boolean);
      } else {
        try {
          const parsed = JSON.parse(String(existing.dispatch_dates || '[]'));
          if (Array.isArray(parsed)) baseDates = parsed.map((d: any) => String(d || '').trim().slice(0, 10)).filter(Boolean);
        } catch {
          baseDates = [];
        }
        if (cleanDueDate) {
          baseDates = baseDates.filter((d) => d <= cleanDueDate).sort();
          if (baseDates.length > 0 && cleanDueDate > baseDates[baseDates.length - 1]) {
            const cur = new Date(`${baseDates[baseDates.length - 1]}T00:00:00Z`);
            const endDt = new Date(`${cleanDueDate}T00:00:00Z`);
            cur.setUTCDate(cur.getUTCDate() + 1);
            for (let step = 0; step < 7 && cur <= endDt; step++) {
              baseDates.push(cur.toISOString().slice(0, 10));
              cur.setUTCDate(cur.getUTCDate() + 1);
            }
          }
          if (baseDates.length === 0) baseDates = [cleanDueDate];
        }
      }
      try {
        const resolved = resolveDispatchDatesAndOvertime(
          {
            dispatchDates: baseDates,
            planStartDate: existing.plan_start_date,
            dueDate: nextDue,
          },
          existing.engineer_id,
          existing.week_code,
          existing.project_id
        );
        nextDatesJson = JSON.stringify(resolved.dates);
        nextStart = resolved.finalStart || existing.plan_start_date;
        nextDue = cleanDueDate || resolved.finalDue || existing.due_date;
        if (nextStart && nextDue && nextDue < nextStart) {
          res.status(400).json({ error: `任务截止日期 ${nextDue} 不能早于开始日期 ${nextStart}` });
          return;
        }
        nextDateType = resolved.effDateType;
        nextOtApproved = resolved.otApproved;
        nextOtMultiplier = resolved.otMultiplier;
      } catch (revErr: any) {
        res.status(400).json({ error: revErr?.message || '修订派工日期无效' });
        return;
      }
    }

    const revMonths = Array.from(
      new Set([
        ...getIsoWeekDays(existing.week_code).map((d) => d.slice(0, 7)),
        ...extractDispatchMonths(existing),
        ...extractDispatchMonths({
          dispatch_dates: nextDatesJson,
          plan_start_date: nextStart,
          due_date: nextDue,
          week_code: existing.week_code,
        }),
      ])
    );
    const lockRev = getLockedMonthForEngineerMonths(existing.engineer_id, revMonths, req.user!.role);
    if (lockRev) {
      res.status(400).json({
        error:
          lockRev.reason === 'confirmed'
            ? `该工程师在 ${lockRev.month} 月份的月度结算已确认归档，不可修订该周派工单`
            : `该工程师在 ${lockRev.month} 月份的考勤快照已结算锁定，不可修订该周派工单`,
      });
      return;
    }

    if (nextDateType !== existing.date_type) {
      const anyTsCnt = (
        db
          .prepare(`SELECT COUNT(*) as c FROM timesheets WHERE dispatch_id = ?`)
          .get(id) as { c: number }
      ).c;
      if (anyTsCnt > 0) {
        res.status(400).json({
          error: `该派工单名下已有 ${anyTsCnt} 条报工记录（含已驳回记录），禁止跨「${existing.date_type} ↔ ${nextDateType}」变更派工日期类型`,
        });
        return;
      }
    }

    const quotaAfter = runInTx(() => {
      db.prepare(
        `UPDATE dispatches
         SET dispatch_hours = ?, plan_start_date = ?, due_date = ?, dispatch_dates = ?,
             date_type = ?, overtime_approved = ?, overtime_multiplier = ?,
             stage_name = ?, dispatch_status = ?,
             coord_status = CASE WHEN ? = 1 THEN '无需协调' ELSE coord_status END,
             is_auto_settled = CASE WHEN ? = '已完成' THEN 0 ELSE is_auto_settled END,
             revision_flag = '异常修订', revision_reason = ?
         WHERE id = ?`
      ).run(
        dispatchHours !== undefined ? Number(dispatchHours) : existing.dispatch_hours,
        nextStart,
        nextDue,
        nextDatesJson,
        nextDateType,
        nextOtApproved,
        nextOtMultiplier,
        nextStageName,
        nextDispatchStatus,
        hoursIncreased ? 1 : 0,
        nextDispatchStatus,
        String(revisionReason).trim(),
        id
      );

      if (stageName !== undefined && nextStageName !== existing.stage_name) {
        db.prepare(`UPDATE timesheets SET stage_name = ? WHERE dispatch_id = ?`).run(nextStageName, id);
      }

      return syncEngineerWeekOverDispatchStatus(existing.engineer_id, existing.week_code, req.user!.role);
    });
    writeAuditLog({
      module: '周派工',
      action: '修订派工',
      targetCode: existing.dispatch_code,
      detail: `修订派工 ${existing.dispatch_code}，原因：${revisionReason}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true, quotaSummary: quotaAfter });
  }
);

projectsAndDispatchRouter.post(
  '/dispatches/:id/coordinate',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const id = Number(req.params.id);
    const { coordAction, newHours, newEngineerId, newWeekCode, coordNote } =
      req.body || {};
    const existing = db
      .prepare(`SELECT * FROM dispatches WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '派工单不存在' });
      return;
    }
    const dispProj = db
      .prepare(`SELECT pm_user_id, name, status FROM projects WHERE id = ?`)
      .get(existing.project_id) as Record<string, any> | undefined;
    if (dispProj && !assertCanManageProject(req.user!, dispProj, res)) return;
    if (['已撤销', '已完成'].includes(existing.dispatch_status)) {
      res.status(400).json({ error: `当前派工单状态为「${existing.dispatch_status}」，终态单据不可执行协调操作` });
      return;
    }
    if (dispProj && ['已终止', '归档'].includes(dispProj.status)) {
      res.status(400).json({ error: `所属项目「${dispProj.name}」当前状态为「${dispProj.status}」，不可协调派工` });
      return;
    }
    if (dispProj && dispProj.status === '暂停' && !['已撤销', '已减派', '已顺延'].includes(String(coordAction || ''))) {
      res.status(400).json({
        error: `所属项目「${dispProj.name}」当前处于「暂停」状态，仅允许执行撤销/减派/顺延以释放周容量，不可放行继续执行`,
      });
      return;
    }

    const srcMonths = extractDispatchMonths(existing);
    const lockCoordSrc = getLockedMonthForEngineerMonths(existing.engineer_id, srcMonths, req.user!.role);
    if (lockCoordSrc) {
      res.status(400).json({
        error:
          lockCoordSrc.reason === 'confirmed'
            ? `该工程师在 ${lockCoordSrc.month} 月份的月度结算已确认归档，不可协调该月派工单`
            : `该工程师在 ${lockCoordSrc.month} 月份的考勤快照已结算锁定，不可协调该月派工单`,
      });
      return;
    }

    const repAggAll = db
      .prepare(
        `SELECT COALESCE(SUM(hours), 0) as cum FROM timesheets WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status != '驳回'`
      )
      .get(id) as { cum: number };
    const cumReportedAll = Number((repAggAll?.cum || 0).toFixed(2));

    if (coordAction === '确认放行') {
      if (existing.dispatch_status !== '超派工待协调') {
        res.status(400).json({ error: `仅「超派工待协调」状态的派工单可执行确认放行（当前状态：${existing.dispatch_status}）` });
        return;
      }
      if (req.user!.role !== 'admin' && req.user!.engineerId && Number(existing.engineer_id) === Number(req.user!.engineerId)) {
        res.status(403).json({
          error: '权限不足：非管理员不可对本人的超派工单执行「确认放行」，请改用减派/顺延/撤销自纠，或由其他调度岗/系统管理员审批放行',
        });
        return;
      }
      if (req.user!.role === 'pm') {
        const crossPmConflict = db
          .prepare(
            `SELECT p.name, p.pm_user_id
             FROM dispatches d
             JOIN projects p ON p.id = d.project_id
             WHERE d.engineer_id = ? AND UPPER(TRIM(d.week_code)) = ?
               AND d.dispatch_status NOT IN ('已撤销', '已顺延')
               AND p.status NOT IN ('已终止', '归档')
               AND COALESCE(p.pm_user_id, 0) != ?
             LIMIT 1`
          )
          .get(existing.engineer_id, normalizeWeekCode(existing.week_code), req.user!.userId) as
          | { name: string; pm_user_id: number }
          | undefined;
        if (crossPmConflict) {
          res.status(403).json({
            error: `权限不足：该工程师本周存在跨 PM 派工冲突（涉及项目「${crossPmConflict.name}」），超容量「确认放行」须由资源调度岗或系统管理员仲裁`,
          });
          return;
        }
      }
      // F15: 标记为 '已确认放行'，后续重新保存周额度时不覆盖为待协调
      db.prepare(
        `UPDATE dispatches SET dispatch_status = '已派工', coord_status = '已确认放行', coord_note = ? WHERE id = ?`
      ).run(coordNote || 'PM/调度确认超派工放行', id);
    } else if (coordAction === '已减派') {
      const nextH = Number(newHours);
      if (!Number.isInteger(nextH) || nextH < 1) {
        res.status(400).json({ error: '减派工时必须为 >= 1 的整数小时' });
        return;
      }
      if (nextH >= Number(existing.dispatch_hours)) {
        res.status(400).json({ error: `减派后工时（${nextH}h）必须小于原派工工时（${existing.dispatch_hours}h）` });
        return;
      }
      if (nextH < cumReportedAll - 1e-6) {
        res.status(400).json({ error: `减派后工时不可低于已报工时（${cumReportedAll}h）` });
        return;
      }
      runInTx(() => {
        db.prepare(
          `UPDATE dispatches SET dispatch_hours = ?, coord_status = '已减派', coord_note = ?, revision_flag = '异常修订', revision_reason = ? WHERE id = ?`
        ).run(
          nextH,
          coordNote || '超派工减派调整',
          coordNote || '超派工减派调整',
          id
        );
        syncEngineerWeekOverDispatchStatus(existing.engineer_id, existing.week_code);
      });
    } else if (coordAction === '已改派') {
      if (!newEngineerId) {
        res.status(400).json({ error: '改派必须选择同项目组内的目标工程师' });
        return;
      }
      if (Number(newEngineerId) === Number(existing.engineer_id)) {
        res.status(400).json({ error: '改派目标工程师不能与原派工工程师相同' });
        return;
      }
      const inTeam = db
        .prepare(
          `SELECT * FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
        )
        .get(existing.project_id, Number(newEngineerId)) as Record<string, any> | undefined;
      if (!inTeam) {
        res.status(400).json({ error: '改派目标工程师必须为该项目组的在组成员' });
        return;
      }
      const newEng = db
        .prepare(`SELECT * FROM engineers WHERE id = ?`)
        .get(Number(newEngineerId)) as Record<string, any>;
      if (!newEng || Number(newEng.is_active ?? 1) === 0) {
        res.status(400).json({ error: `改派目标工程师「${newEng?.name || newEngineerId}」账号已停用` });
        return;
      }
      if (newEng.status === '休假') {
        res.status(400).json({ error: `改派目标工程师「${newEng.name}」当前状态为「休假」，不可改派` });
        return;
      }

      try {
        requireApprovedCoreBorrow(newEng.id, existing.project_id);
      } catch (err: any) {
        res.status(400).json({ error: err?.message || '改派目标工程师跨业务借用未审批' });
        return;
      }

      // F07: 若原派工单已有非驳回报工记录，保留原派工单及原执行工程师归属不改写，将剩余工时拆单给新工程师
      const cumReported = cumReportedAll;
      const remainHours = Number((Number(existing.dispatch_hours) - cumReported).toFixed(2));
      if (cumReported > 0 && remainHours <= 0) {
        res.status(400).json({
          error: `改派失败：该派工单已全部报满（${cumReported}h），无可转出的剩余工时`,
        });
        return;
      }

      let newResolved: ReturnType<typeof resolveDispatchDatesAndOvertime>;
      try {
        newResolved = resolveDispatchDatesAndOvertime(
          {
            dispatchDates: safeJsonArray(existing.dispatch_dates),
            planStartDate: existing.plan_start_date,
            dueDate: existing.due_date,
            dateType: existing.date_type,
          },
          newEng.id,
          existing.week_code,
          existing.project_id
        );
      } catch (reassignErr: any) {
        res.status(400).json({ error: reassignErr?.message || '改派派工日期校验失败' });
        return;
      }

      const lockTargetEng = getLockedMonthForEngineerMonths(newEng.id, srcMonths, req.user!.role);
      if (lockTargetEng) {
        res.status(400).json({
          error:
            lockTargetEng.reason === 'confirmed'
              ? `改派目标工程师「${newEng.name}」在 ${lockTargetEng.month} 月份的月度结算已确认归档，不可转入该月派工`
              : `改派目标工程师「${newEng.name}」在 ${lockTargetEng.month} 月份的考勤快照已结算锁定，不可转入该月派工`,
        });
        return;
      }
      const newEngTargetUtil = getLevelBenchmark(normalizeExpLevel(newEng.exp_level) || newEng.exp_level).targetUtilization;

      db.exec('BEGIN');
      try {
        if (cumReported > 0) {
          db.prepare(
            `UPDATE dispatches
             SET dispatch_hours = ?, dispatch_status = '已完成', is_auto_settled = 1, coord_status = '已改派',
                 coord_note = ?, revision_flag = '异常修订', revision_reason = ?
             WHERE id = ?`
          ).run(
            cumReported,
            coordNote || `已报 ${cumReported}h 保留归属，剩余 ${remainHours}h 拆单改派给 ${newEng.name}`,
            `改派拆单：原派工保留已报 ${cumReported}h`,
            id
          );
          const splitCode = nextCode('DSP', 'dispatches', 'dispatch_code');
          db.prepare(
            `INSERT INTO dispatches
              (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level,
               dispatch_hours, dispatch_type, date_type, dispatch_dates, overtime_reason, overtime_approver, overtime_approved,
               plan_start_date, due_date, report_cycle, dispatch_status, coord_status,
               revision_flag, revision_reason, unit_rate, target_utilization, overtime_multiplier, created_by, notes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '已派工', '无需协调', '异常修订', ?, ?, ?, ?, ?, ?)`
          ).run(
            splitCode,
            normalizeWeekCode(existing.week_code),
            existing.project_id,
            existing.stage_name,
            newEng.id,
            inTeam.assigned_job_role || existing.job_role,
            existing.headcount,
            newEng.exp_level,
            remainHours,
            existing.dispatch_type,
            newResolved.effDateType,
            JSON.stringify(newResolved.dates),
            existing.overtime_reason,
            existing.overtime_approver,
            newResolved.otApproved,
            newResolved.finalStart || existing.plan_start_date,
            newResolved.finalDue || existing.due_date,
            normalizeWeekCode(existing.report_cycle || existing.week_code),
            `由 ${existing.dispatch_code} 改派转入剩余 ${remainHours}h`,
            newEng.standard_rate,
            newEngTargetUtil,
            newResolved.otMultiplier,
            req.user!.displayName,
            coordNote || `承接 ${existing.dispatch_code} 改派`
          );
        } else {
          db.prepare(
            `UPDATE dispatches
             SET engineer_id = ?, job_role = ?, exp_level = ?, unit_rate = ?, target_utilization = ?, overtime_approved = ?, overtime_multiplier = ?,
                 coord_status = '已改派', dispatch_status = '已派工', revision_flag = '异常修订', coord_note = ?
             WHERE id = ?`
          ).run(
            newEng.id,
            inTeam.assigned_job_role || existing.job_role,
            newEng.exp_level,
            newEng.standard_rate,
            newEngTargetUtil,
            newResolved.otApproved,
            newResolved.otMultiplier,
            coordNote || `改派给 ${newEng.name}`,
            id
          );
        }
        syncEngineerWeekOverDispatchStatus(existing.engineer_id, existing.week_code);
        syncEngineerWeekOverDispatchStatus(newEng.id, existing.week_code);
        db.exec('COMMIT');
      } catch (err: any) {
        db.exec('ROLLBACK');
        res.status(400).json({ error: err?.message || '改派操作失败，已回滚' });
        return;
      }
    } else if (coordAction === '已顺延') {
      if (cumReportedAll > 0) {
        res.status(400).json({ error: `该派工单已有 ${cumReportedAll}h 报工记录，禁止整单顺延，请改用「改派/减派」并新开下周派工` });
        return;
      }
      const cleanWeek = normalizeWeekCode(newWeekCode);
      if (!isValidWeekCode(cleanWeek)) {
        res.status(400).json({ error: `无效目标周次：${newWeekCode}（需为合法的 YYYY-W##，如 2026-W51）` });
        return;
      }
      if (cleanWeek <= normalizeWeekCode(existing.week_code)) {
        res.status(400).json({ error: `顺延目标周次（${cleanWeek}）必须晚于原派工周次（${existing.week_code}）` });
        return;
      }
      const nextRange = weekCodeToDateRange(cleanWeek);
      const nextWeekdays: string[] = [];
      for (let di = 0; di < 5; di++) {
        const dt = new Date(`${nextRange.start}T00:00:00Z`);
        dt.setUTCDate(dt.getUTCDate() + di);
        nextWeekdays.push(dt.toISOString().slice(0, 10));
      }
      const lockDeferTarget = getLockedMonthForEngineerMonths(
        existing.engineer_id,
        nextWeekdays.map((d) => d.slice(0, 7)),
        req.user!.role
      );
      if (lockDeferTarget) {
        res.status(400).json({
          error:
            lockDeferTarget.reason === 'confirmed'
              ? `该工程师在顺延目标月份（${lockDeferTarget.month}）的月度结算已确认归档，不可顺延至该周`
              : `该工程师在顺延目标月份（${lockDeferTarget.month}）的考勤快照已结算锁定，不可顺延至该周`,
        });
        return;
      }
      db.exec('BEGIN');
      try {
        db.prepare(
          `UPDATE dispatches
           SET week_code = ?, report_cycle = ?, plan_start_date = ?, due_date = ?,
               dispatch_dates = ?, date_type = '工作日', overtime_approved = 0, overtime_multiplier = 1.0,
               coord_status = '已顺延', dispatch_status = '已派工', coord_note = ?
           WHERE id = ?`
        ).run(
          cleanWeek,
          cleanWeek,
          nextRange.start,
          nextWeekdays[4],
          JSON.stringify(nextWeekdays),
          coordNote || `顺延至 ${cleanWeek}`,
          id
        );
        syncEngineerWeekOverDispatchStatus(existing.engineer_id, existing.week_code);
        syncEngineerWeekOverDispatchStatus(existing.engineer_id, cleanWeek);
        db.exec('COMMIT');
      } catch (err: any) {
        db.exec('ROLLBACK');
        res.status(400).json({ error: err?.message || '顺延操作失败，已回滚' });
        return;
      }
    } else if (coordAction === '已撤销') {
      if (cumReportedAll > 0) {
        res.status(400).json({ error: `该派工单已有 ${cumReportedAll}h 报工记录，不可撤销，如需收口请改用减派` });
        return;
      }
      runInTx(() => {
        db.prepare(
          `UPDATE dispatches SET dispatch_status = '已撤销', coord_status = '已撤销', coord_note = ? WHERE id = ?`
        ).run(coordNote || '撤销派工', id);
        syncEngineerWeekOverDispatchStatus(existing.engineer_id, existing.week_code);
      });
    } else {
      res.status(400).json({ error: '无效的协调动作' });
      return;
    }

    writeAuditLog({
      module: '跨项目协调',
      action: coordAction,
      targetCode: existing.dispatch_code,
      detail: `派工单 ${existing.dispatch_code} 协调动作：${coordAction}（${coordNote || ''}）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

// ==================== 8. 人力资源主计划（只读测算与派工指引） ====================
projectsAndDispatchRouter.get(
  '/master-plan',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'hr'),
  (req, res) => {
    const granularity = req.query.granularity === 'month' ? 'month' : 'week';
    const startWeek = req.query.startWeek ? normalizeWeekCode(req.query.startWeek) : '';
    if (startWeek && !isValidWeekCode(startWeek)) {
      res.status(400).json({ error: `无效起始周次：${startWeek}` });
      return;
    }
    const horizon = req.query.horizon ? Number(req.query.horizon) : undefined;
    const jobRole = String(req.query.jobRole || '');
    const rawLifecycle = String(req.query.lifecycle || 'all');
    const lifecycle = rawLifecycle === 'formal' || rawLifecycle === 'presales' ? rawLifecycle : 'all';
    const plan = buildMasterResourcePlan({ granularity, startWeek, horizon, jobRole, lifecycle });
    res.json(plan);
  }
);

projectsAndDispatchRouter.get(
  '/master-plan/trend',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'hr'),
  (req, res) => {
    const year = req.query.year ? Number(req.query.year) : undefined;
    if (year !== undefined && (!Number.isInteger(year) || year < 1970 || year > 2100)) {
      res.status(400).json({ error: `无效年份：${req.query.year}（需为 1970 ~ 2100 之间的整数）` });
      return;
    }
    const periodRaw = String(req.query.period || 'month');
    const period =
      periodRaw === 'week' || periodRaw === 'quarter' || periodRaw === 'year'
        ? periodRaw
        : 'month';
    const jobRole = String(req.query.jobRole || '');
    const sfNorm = normalizeExpLevel(req.query.seniorFilter);
    const seniorFilter =
      sfNorm === '高级工程师' || sfNorm === '资深工程师' ? sfNorm : 'all_senior';
    const rawLifecycle = String(req.query.lifecycle || 'all');
    const lifecycle = rawLifecycle === 'formal' || rawLifecycle === 'presales' ? rawLifecycle : 'all';
    const trend = buildAnnualDemandActualTrend({ year, period, jobRole, seniorFilter, lifecycle });
    res.json(trend);
  }
);

// ==================== 9. 阶段一增强：按周需求摊分看板 & HR 未来供给维护 ====================
function sanitizePlanForRole(plan: any, user: { userId: number; role: string }) {
  if (!plan || user.role !== 'pm') return plan;
  const buckets = Array.isArray(plan.buckets)
    ? plan.buckets.map((b: any) => {
        const drilldownStages = Array.isArray(b.drilldownStages)
          ? b.drilldownStages.map((ds: any) =>
              Number(ds.pmUserId) === Number(user.userId) ? ds : { ...ds, standardCost: 0 }
            )
          : [];
        const ownDemandCost = drilldownStages.reduce(
          (s: number, ds: any) => s + Number(ds.standardCost || 0),
          0
        );
        return {
          ...b,
          demandCost: Math.round(ownDemandCost),
          drilldownStages,
        };
      })
    : plan.buckets;
  const totalDemandCost = Array.isArray(buckets)
    ? Math.round(buckets.reduce((s: number, b: any) => s + Number(b.demandCost || 0), 0))
    : 0;
  const overtimeBySeries = Array.isArray(plan.overtimeBySeries)
    ? plan.overtimeBySeries.map((r: any) => ({ ...r, demandCost: 0 }))
    : plan.overtimeBySeries;
  const overtimeByRole = Array.isArray(plan.overtimeByRole)
    ? plan.overtimeByRole.map((r: any) => ({ ...r, demandCost: 0 }))
    : plan.overtimeByRole;
  return {
    ...plan,
    buckets,
    overtimeBySeries,
    overtimeByRole,
    summary: plan.summary ? { ...plan.summary, totalDemandCost } : plan.summary,
  };
}

projectsAndDispatchRouter.get(
  '/master-plan/demand-by-week',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'hr'),
  (req, res) => {
    const granularity = req.query.granularity === 'month' ? 'month' : 'week';
    const startWeek = req.query.startWeek ? normalizeWeekCode(req.query.startWeek) : '';
    if (startWeek && !isValidWeekCode(startWeek)) {
      res.status(400).json({ error: `无效起始周次：${startWeek}` });
      return;
    }
    const horizon = req.query.horizon ? Number(req.query.horizon) : undefined;
    const series = String(req.query.series || '');
    const keyRoleOnly = req.query.keyRoleOnly === 'true' || req.query.keyRoleOnly === '1';
    const keyRoleType = String(req.query.keyRoleType || '');
    const projectId = req.query.projectId ? Number(req.query.projectId) : undefined;
    const rawLifecycle = String(req.query.lifecycle || 'all');
    const lifecycle = rawLifecycle === 'formal' || rawLifecycle === 'presales' ? rawLifecycle : 'all';
    const plan = buildDemandSupplyPlan({
      granularity,
      startWeek,
      horizon,
      series,
      keyRoleOnly,
      keyRoleType,
      projectId,
      lifecycle,
    });
    res.json(sanitizePlanForRole(plan, req.user!));
  }
);

projectsAndDispatchRouter.get(
  '/future-supply',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'hr'),
  (req, res) => {
    const scopeType = req.query.scopeType ? String(req.query.scopeType) : '';
    const rows = scopeType
      ? db
          .prepare(
            `SELECT f.*, e.name as engineer_name, e.engineer_code
             FROM future_supply_adjustments f
             LEFT JOIN engineers e ON e.id = f.engineer_id
             WHERE f.scope_type = ?
             ORDER BY f.period_key ASC, f.id DESC`
          )
          .all(scopeType)
      : db
          .prepare(
            `SELECT f.*, e.name as engineer_name, e.engineer_code
             FROM future_supply_adjustments f
             LEFT JOIN engineers e ON e.id = f.engineer_id
             ORDER BY f.scope_type ASC, f.period_key ASC, f.id DESC`
          )
          .all();
    res.json({ adjustments: rows });
  }
);

projectsAndDispatchRouter.post(
  '/future-supply',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'hr'),
  (req, res) => {
    const {
      scopeType,
      periodKey,
      changeType,
      engineerId,
      personName,
      jobRole,
      expLevel,
      isKeyRole,
      deltaHeadcount,
      deltaBaseHours,
      notes,
    } = req.body || {};

    if (!['week_person', 'month_role'].includes(String(scopeType))) {
      res.status(400).json({ error: '无效的供给调整粒度（应为 week_person 或 month_role）' });
      return;
    }
    if (!(FUTURE_SUPPLY_CHANGE_TYPES as readonly string[]).includes(String(changeType))) {
      res.status(400).json({ error: `无效的供给变动类型：${changeType}` });
      return;
    }

    let cleanPeriod = String(periodKey || '').trim();
    if (scopeType === 'week_person') {
      cleanPeriod = normalizeWeekCode(cleanPeriod);
      if (!isValidWeekCode(cleanPeriod)) {
        res.status(400).json({ error: `短期调整周期须为合法 ISO 周次（如 2026-W51）：${periodKey}` });
        return;
      }
      if (!['请假', '调出', '新入职'].includes(String(changeType))) {
        res.status(400).json({ error: '短期按周/人调整仅支持：请假 / 调出 / 新入职' });
        return;
      }
    } else {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(cleanPeriod)) {
        res.status(400).json({ error: `中长期调整周期须为 YYYY-MM 月份格式：${periodKey}` });
        return;
      }
      if (!['增员', '减员'].includes(String(changeType))) {
        res.status(400).json({ error: '中长期按月调整仅支持：增员 / 减员' });
        return;
      }
    }

    let resolvedEngId: number | null = engineerId ? Number(engineerId) : null;
    let resolvedPersonName = String(personName || '').trim();
    let resolvedRole = String(jobRole || '').trim();
    let resolvedExp = expLevel ? normalizeExpLevel(expLevel) || String(expLevel).trim() : '工程师';

    if (resolvedEngId) {
      if (scopeType === 'week_person' && changeType === '新入职') {
        res.status(400).json({ error: '新入职占位无需绑定既有在职工程师，请直接填写姓名/岗位/职级' });
        return;
      }
      const eng = db.prepare(`SELECT * FROM engineers WHERE id = ?`).get(resolvedEngId) as
        | Record<string, any>
        | undefined;
      if (!eng) {
        res.status(404).json({ error: '所选工程师不存在' });
        return;
      }
      if (Number(eng.is_active ?? 1) !== 1) {
        res.status(400).json({ error: `工程师「${eng.name}」已停用，不可对其创建未来供给调整` });
        return;
      }
      resolvedPersonName = eng.name;
      resolvedRole = eng.job_role;
      resolvedExp = eng.exp_level;
    } else if (scopeType === 'week_person' && ['请假', '调出'].includes(String(changeType))) {
      res.status(400).json({ error: '请假或调出必须选择具体工程师' });
      return;
    } else if (scopeType === 'week_person' && changeType === '新入职' && !resolvedPersonName) {
      res.status(400).json({ error: '新入职占位请填写姓名或备注标识' });
      return;
    }

    if (!(JOB_ROLES as readonly string[]).includes(resolvedRole)) {
      res.status(400).json({ error: `无效的岗位：${resolvedRole}` });
      return;
    }
    const normExp = normalizeExpLevel(resolvedExp);
    if (!normExp) {
      res.status(400).json({ error: `无效的职级：${resolvedExp}` });
      return;
    }

    const hcNum = Number(deltaHeadcount ?? (scopeType === 'week_person' ? 1 : 1));
    let hrsNum = Number(deltaBaseHours ?? 0);
    if (!Number.isFinite(hcNum) || hcNum < 0 || !Number.isFinite(hrsNum) || hrsNum < 0) {
      res.status(400).json({ error: '调整人数与工时必须为非负数字' });
      return;
    }
    if (scopeType === 'week_person' && changeType === '新入职' && hcNum < 1) {
      res.status(400).json({ error: '新入职人数须至少为 1 人' });
      return;
    }
    if (scopeType === 'week_person' && changeType === '新入职' && hrsNum <= 0) {
      hrsNum = 40 * Math.max(1, hcNum);
    }
    if (scopeType === 'week_person' && changeType === '请假' && hrsNum <= 0) {
      res.status(400).json({ error: '请假调整请填写请假工时（小时数 > 0）' });
      return;
    }
    if (scopeType === 'month_role' && hcNum <= 0) {
      res.status(400).json({ error: '按月增减员请填写人数（> 0）' });
      return;
    }

    const sTag = getRoleSeries(resolvedRole);
    const keyFlag =
      isKeyRole !== undefined
        ? isKeyRole
          ? 1
          : 0
        : isDefaultKeyRole(resolvedRole, normExp)
        ? 1
        : 0;

    const r = db
      .prepare(
        `INSERT INTO future_supply_adjustments
          (scope_type, period_key, change_type, engineer_id, person_name, job_role, exp_level, series, is_key_role, delta_headcount, delta_base_hours, notes, operator_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        scopeType,
        cleanPeriod,
        changeType,
        resolvedEngId,
        resolvedPersonName,
        resolvedRole,
        normExp,
        sTag,
        keyFlag,
        hcNum,
        hrsNum,
        String(notes || '').trim(),
        req.user!.displayName
      );

    writeAuditLog({
      module: '主计划未来供给',
      action: '新增未来供给调整',
      targetCode: cleanPeriod,
      detail: `[${cleanPeriod}] ${changeType} ${resolvedPersonName || `${resolvedRole}·${normExp}`}（人数：${hcNum}，基准工时：${hrsNum}h）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.status(201).json({ id: Number(r.lastInsertRowid) });
  }
);

projectsAndDispatchRouter.patch(
  '/future-supply/:id',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'hr'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(`SELECT * FROM future_supply_adjustments WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '未来供给调整记录不存在' });
      return;
    }
    const { deltaHeadcount, deltaBaseHours, notes } = req.body || {};
    const nextHc = deltaHeadcount !== undefined ? Number(deltaHeadcount) : Number(existing.delta_headcount);
    let nextHrs = deltaBaseHours !== undefined ? Number(deltaBaseHours) : Number(existing.delta_base_hours);
    if (!Number.isFinite(nextHc) || nextHc < 0 || !Number.isFinite(nextHrs) || nextHrs < 0) {
      res.status(400).json({ error: '人数与工时必须为非负数字' });
      return;
    }
    if (['新入职', '增员', '减员'].includes(String(existing.change_type)) && nextHc < 1) {
      res.status(400).json({ error: `${existing.change_type}人数必须至少为 1` });
      return;
    }
    if (existing.change_type === '新入职' && deltaHeadcount !== undefined && deltaBaseHours === undefined) {
      nextHrs = 40 * nextHc;
    }
    if (existing.scope_type === 'week_person' && existing.change_type === '请假' && nextHrs <= 0) {
      res.status(400).json({ error: '请假工时必须大于 0' });
      return;
    }
    db.prepare(
      `UPDATE future_supply_adjustments
       SET delta_headcount = ?, delta_base_hours = ?, notes = ?, updated_at = datetime('now', 'localtime')
       WHERE id = ?`
    ).run(nextHc, nextHrs, notes !== undefined ? String(notes).trim() : existing.notes, id);
    writeAuditLog({
      module: '主计划未来供给',
      action: '修改未来供给调整',
      targetCode: existing.period_key,
      detail: `修改 [${existing.period_key}] ${existing.change_type} ${existing.person_name || existing.job_role}（人数：${nextHc}，基准工时：${nextHrs}h）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

projectsAndDispatchRouter.delete(
  '/future-supply/:id',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'hr'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(`SELECT * FROM future_supply_adjustments WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '未来供给调整记录不存在' });
      return;
    }
    db.prepare(`DELETE FROM future_supply_adjustments WHERE id = ?`).run(id);
    writeAuditLog({
      module: '主计划未来供给',
      action: '删除未来供给调整',
      targetCode: existing.period_key,
      detail: `删除 [${existing.period_key}] ${existing.change_type} ${existing.person_name || existing.job_role}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

// ==================== 10. 阶段二/三：AI平衡建议、拖拽模拟、多方案草稿与确认回写 ====================
projectsAndDispatchRouter.post(
  '/master-plan/simulate',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'hr'),
  (req, res) => {
    const body = req.body || {};
    const params = body.params || {};
    const items = Array.isArray(body.items) ? body.items : [];
    const projectStatusChanges = Array.isArray(body.projectStatusChanges)
      ? body.projectStatusChanges
      : [];
    const startWeek = params.startWeek ? normalizeWeekCode(params.startWeek) : '';
    if (startWeek && !isValidWeekCode(startWeek)) {
      res.status(400).json({ error: `无效起始周次：${startWeek}` });
      return;
    }
    const result = simulateMasterPlan(
      {
        granularity: params.granularity === 'month' ? 'month' : 'week',
        startWeek,
        horizon: params.horizon ? Number(params.horizon) : undefined,
        series: String(params.series || ''),
        keyRoleOnly: Boolean(params.keyRoleOnly),
        keyRoleType: String(params.keyRoleType || ''),
        projectId: params.projectId ? Number(params.projectId) : undefined,
        lifecycle:
          params.lifecycle === 'formal' || params.lifecycle === 'presales' ? params.lifecycle : 'all',
      },
      items,
      projectStatusChanges
    );
    if (!result.valid) {
      res.status(400).json({ error: result.errors.join('；'), errors: result.errors });
      return;
    }
    res.json({
      ...result,
      baseline: sanitizePlanForRole((result as any).baseline, req.user!),
      simulated: sanitizePlanForRole((result as any).simulated, req.user!),
    });
  }
);

projectsAndDispatchRouter.post(
  '/master-plan/balance/advise',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'hr'),
  async (req, res, next) => {
    try {
      const body = req.body || {};
      const startWeek = body.startWeek ? normalizeWeekCode(body.startWeek) : '';
      if (startWeek && !isValidWeekCode(startWeek)) {
        res.status(400).json({ error: `无效起始周次：${startWeek}` });
        return;
      }
      const advice = await generateBalanceAdvice({
        granularity: 'week',
        startWeek,
        horizon: body.horizon ? Number(body.horizon) : 8,
        series: String(body.series || ''),
        keyRoleOnly: Boolean(body.keyRoleOnly),
        keyRoleType: String(body.keyRoleType || ''),
        projectId: body.projectId ? Number(body.projectId) : undefined,
        lifecycle:
          body.lifecycle === 'formal' || body.lifecycle === 'presales' ? body.lifecycle : 'all',
      });
      res.json({
        ...advice,
        baseline: sanitizePlanForRole((advice as any).baseline, req.user!),
        simulated: sanitizePlanForRole((advice as any).simulated, req.user!),
      });
    } catch (err) {
      next(err);
    }
  }
);

projectsAndDispatchRouter.get(
  '/master-plan/scenarios',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'hr'),
  (req, res) => {
    const rows = (
      req.user!.role === 'pm'
        ? db
            .prepare(
              `SELECT * FROM master_plan_scenarios
               WHERE created_by_user_id = ? OR (created_by_user_id IS NULL AND created_by = ?)
               ORDER BY id DESC LIMIT 30`
            )
            .all(req.user!.userId, req.user!.displayName)
        : db.prepare(`SELECT * FROM master_plan_scenarios ORDER BY id DESC LIMIT 30`).all()
    ) as Record<string, any>[];
    res.json({
      scenarios: rows.map((r) => {
        let parsedItems: any[] = [];
        try {
          const p = JSON.parse(r.items_json || '[]');
          if (Array.isArray(p)) parsedItems = p;
        } catch {
          parsedItems = [];
        }
        let parsedStatuses: any[] = [];
        try {
          const s = JSON.parse(r.project_status_changes_json || '[]');
          if (Array.isArray(s)) parsedStatuses = s;
        } catch {
          parsedStatuses = [];
        }
        let isStale = false;
        if (r.status === '草稿') {
          const projCache = new Map<number, { proj: any; wins: any[] }>();
          const getProjWins = (pid: number) => {
            if (!projCache.has(pid)) {
              const proj = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(pid) as Record<string, any> | undefined;
              const stages = proj
                ? (db
                    .prepare(`SELECT * FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC, id ASC`)
                    .all(pid) as Record<string, any>[])
                : [];
              const wins = proj ? resolveProjectStageWindows(proj, stages) : [];
              projCache.set(pid, { proj, wins });
            }
            return projCache.get(pid)!;
          };
          for (const it of parsedItems) {
            const pid = Number(it?.projectId);
            const sid = Number(it?.stageId);
            const bs = String(it?.beforeStartDate || '').trim();
            const be = String(it?.beforeEndDate || '').trim();
            if (pid > 0 && sid > 0 && bs && be) {
              const { wins } = getProjWins(pid);
              const cur = wins.find((w) => w.stageId === sid);
              if (!cur || cur.startDate !== bs || cur.endDate !== be) {
                isStale = true;
                break;
              }
            }
          }
          if (!isStale) {
            for (const st of parsedStatuses) {
              const pid = Number(st?.projectId);
              const bst = String(st?.beforeStatus || '').trim();
              if (pid > 0 && bst) {
                const { proj } = getProjWins(pid);
                if (!proj || proj.status !== bst) {
                  isStale = true;
                  break;
                }
              }
            }
          }
        }
        return {
          ...r,
          isStale,
          params: (() => {
            try {
              return JSON.parse(r.params_json || '{}');
            } catch {
              return {};
            }
          })(),
          items: parsedItems,
          projectStatusChanges: parsedStatuses,
          supplementary: (() => {
            try {
              return JSON.parse(r.supplementary_json || '[]');
            } catch {
              return [];
            }
          })(),
        };
      }),
    });
  }
);

projectsAndDispatchRouter.post(
  '/master-plan/scenarios',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm'),
  (req, res) => {
    const {
      name,
      sourceType,
      params,
      items,
      projectStatusChanges,
      explanation,
      supplementaryAdvice,
    } = req.body || {};
    const cleanName = String(name || '').trim();
    if (!cleanName) {
      res.status(400).json({ error: '请填写候选方案名称' });
      return;
    }
    const itemsArr = Array.isArray(items) ? items : [];
    const statusArr = Array.isArray(projectStatusChanges) ? projectStatusChanges : [];
    if (itemsArr.length === 0 && statusArr.length === 0) {
      res.status(400).json({ error: '请至少包含一条阶段调整或项目状态变更后再保存候选方案' });
      return;
    }
    if (req.user!.role === 'pm') {
      const touchedProjIds = Array.from(
        new Set([
          ...itemsArr.map((it: any) => Number(it?.projectId)).filter((x: number) => Number.isFinite(x) && x > 0),
          ...statusArr.map((st: any) => Number(st?.projectId)).filter((x: number) => Number.isFinite(x) && x > 0),
        ])
      );
      if (touchedProjIds.length > 0) {
        const placeholders = touchedProjIds.map(() => '?').join(', ');
        const foreignProj = db
          .prepare(
            `SELECT id, name FROM projects WHERE id IN (${placeholders}) AND COALESCE(pm_user_id, -1) != ? LIMIT 1`
          )
          .get(...touchedProjIds, req.user!.userId) as { id: number; name: string } | undefined;
        if (foreignProj) {
          res.status(403).json({
            error: `权限不足：项目经理仅可保存本人负责项目的主计划候选方案（含非本人项目「${foreignProj.name}」）`,
          });
          return;
        }
      }
    }
    const cleanSource = ['AI建议', '手工拖拽', '混合模拟'].includes(String(sourceType))
      ? String(sourceType)
      : '混合模拟';
    const rawParams = params && typeof params === 'object' ? params : {};
    const cleanStartWeek = rawParams.startWeek ? normalizeWeekCode(String(rawParams.startWeek)) : '';
    if (cleanStartWeek && !isValidWeekCode(cleanStartWeek)) {
      res.status(400).json({ error: `无效起始周次：${rawParams.startWeek}` });
      return;
    }
    const cleanParams: Record<string, any> = {
      granularity: 'week',
      horizon: Math.max(1, Math.min(24, Number(rawParams.horizon || 8) || 8)),
      lifecycle:
        rawParams.lifecycle === 'formal' || rawParams.lifecycle === 'presales' ? rawParams.lifecycle : 'all',
    };
    if (cleanStartWeek) cleanParams.startWeek = cleanStartWeek;
    if (rawParams.series) cleanParams.series = String(rawParams.series);
    if (rawParams.keyRoleOnly) cleanParams.keyRoleOnly = true;
    if (rawParams.keyRoleType) cleanParams.keyRoleType = String(rawParams.keyRoleType);
    if (rawParams.projectId) cleanParams.projectId = Number(rawParams.projectId);

    const sim = simulateMasterPlan(cleanParams, itemsArr, statusArr);
    if (!sim.valid) {
      res.status(400).json({ error: sim.errors.join('；'), errors: sim.errors });
      return;
    }

    const code = nextCode('SCN', 'master_plan_scenarios', 'scenario_code');
    const r = db
      .prepare(
        `INSERT INTO master_plan_scenarios
          (scenario_code, name, source_type, status, params_json, items_json, project_status_changes_json,
           before_sum_abs_gap_rate, after_sum_abs_gap_rate,
           before_tight_weeks, after_tight_weeks,
           before_ot_hours, after_ot_hours,
           before_hard_gap_hours, after_hard_gap_hours,
           explanation, supplementary_json, created_by, created_by_user_id, created_role)
         VALUES (?, ?, ?, '草稿', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        code,
        cleanName,
        cleanSource,
        JSON.stringify(cleanParams),
        JSON.stringify(sim.items || []),
        JSON.stringify(
          (sim.projectStatusChanges || []).map((c: any) => ({
            projectId: c.projectId,
            beforeStatus: c.beforeStatus,
            targetStatus: c.afterStatus,
          }))
        ),
        sim.beforeMetrics!.sumAbsGapRate,
        sim.afterMetrics!.sumAbsGapRate,
        sim.beforeMetrics!.tightWeeks,
        sim.afterMetrics!.tightWeeks,
        sim.beforeMetrics!.totalOtStdHours,
        sim.afterMetrics!.totalOtStdHours,
        sim.beforeMetrics!.totalHardGapHours,
        sim.afterMetrics!.totalHardGapHours,
        String(explanation || ''),
        JSON.stringify(Array.isArray(supplementaryAdvice) ? supplementaryAdvice : []),
        req.user!.displayName,
        req.user!.userId,
        req.user!.role
      );

    writeAuditLog({
      module: '主计划模拟',
      action: '保存候选方案草稿',
      targetCode: code,
      detail: `保存主计划候选方案「${cleanName}」（${cleanSource}，包含 ${sim.items?.length || 0} 项调整，Σ|缺口率| ${sim.beforeMetrics!.sumAbsGapRate.toFixed(2)} → ${sim.afterMetrics!.sumAbsGapRate.toFixed(2)}）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.status(201).json({ id: Number(r.lastInsertRowid), scenarioCode: code });
  }
);

projectsAndDispatchRouter.delete(
  '/master-plan/scenarios/:id',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(
        `SELECT scenario_code, name, status, created_by, created_by_user_id, created_role FROM master_plan_scenarios WHERE id = ?`
      )
      .get(id) as
      | {
          scenario_code: string;
          name: string;
          status: string;
          created_by: string;
          created_by_user_id: number | null;
          created_role: string;
        }
      | undefined;
    if (!existing) {
      res.status(404).json({ error: '候选方案不存在' });
      return;
    }
    const isOwnerPm =
      existing.created_by_user_id != null
        ? Number(existing.created_by_user_id) === Number(req.user!.userId)
        : existing.created_by === req.user!.displayName;
    if (req.user!.role === 'pm' && !isOwnerPm) {
      res.status(403).json({ error: '权限不足：PM 仅可删除本人保存的主计划草稿方案' });
      return;
    }
    if (existing.status !== '草稿') {
      res.status(400).json({
        error: `候选方案「${existing.name}」当前状态为「${existing.status}」，仅草稿方案允许删除，已回写或部分回写方案需保留审计追溯`,
      });
      return;
    }
    db.prepare(`DELETE FROM master_plan_scenarios WHERE id = ?`).run(id);
    writeAuditLog({
      module: '主计划模拟',
      action: '删除候选方案',
      targetCode: existing.scenario_code,
      detail: `删除主计划候选方案「${existing.name}」（${existing.scenario_code}）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

projectsAndDispatchRouter.post(
  '/master-plan/apply',
  requireAuth,
  requireRoles('admin', 'dispatcher'),
  (req, res) => {
    try {
      const { scenarioId, sourceType, sourceRef, items, projectStatusChanges, params } = req.body || {};
      const cleanSource = ['AI建议', '手工拖拽', '混合模拟'].includes(String(sourceType))
        ? (String(sourceType) as 'AI建议' | '手工拖拽' | '混合模拟')
        : 'AI建议';
      const result = applyMasterPlanAdjustments(
        {
          scenarioId: scenarioId ? Number(scenarioId) : undefined,
          sourceType: cleanSource,
          sourceRef,
          items,
          projectStatusChanges,
          params,
        },
        req.user!
      );
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || '主计划回写失败' });
    }
  }
);

projectsAndDispatchRouter.get(
  '/master-plan/adjustments',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'hr'),
  (req, res) => {
    const projectId = req.query.projectId ? Number(req.query.projectId) : 0;
    const sourceType = req.query.sourceType ? String(req.query.sourceType) : '';
    const decision = req.query.decision ? String(req.query.decision) : '';
    const isPmScoped = req.user!.role === 'pm';
    const conds: string[] = [];
    const args: any[] = [];
    if (isPmScoped) {
      conds.push('p.pm_user_id = ?');
      args.push(req.user!.userId);
    }
    if (projectId > 0) {
      conds.push('a.project_id = ?');
      args.push(projectId);
    }
    if (sourceType) {
      conds.push('a.source_type = ?');
      args.push(sourceType);
    }
    if (decision) {
      conds.push('a.decision = ?');
      args.push(decision);
    }
    const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT a.*
         FROM master_plan_adjustments a
         JOIN projects p ON p.id = a.project_id
         ${whereSql}
         ORDER BY a.id DESC LIMIT 200`
      )
      .all(...args);
    const projectOptions = isPmScoped
      ? db
          .prepare(
            `SELECT DISTINCT a.project_id as id, a.project_code as projectCode, a.project_name as name
             FROM master_plan_adjustments a
             JOIN projects p ON p.id = a.project_id
             WHERE p.pm_user_id = ?
             ORDER BY a.project_id DESC`
          )
          .all(req.user!.userId)
      : db
          .prepare(
            `SELECT DISTINCT project_id as id, project_code as projectCode, project_name as name
             FROM master_plan_adjustments
             ORDER BY project_id DESC`
          )
          .all();
    res.json({ adjustments: rows, projectOptions });
  }
);

// 可选 AI 大模型配置（仅管理员可读写，读取时脱敏 api_key）
projectsAndDispatchRouter.get(
  '/ai-llm/config',
  requireAuth,
  requireRoles('admin'),
  (_req, res) => {
    const cfg = db.prepare(`SELECT * FROM ai_llm_config WHERE id = 1`).get() as
      | Record<string, any>
      | undefined;
    const rawKey = String(cfg?.api_key || '');
    const masked =
      rawKey.length > 8
        ? `${rawKey.slice(0, 4)}****${rawKey.slice(-4)}`
        : rawKey.length > 0
        ? '****'
        : '';
    res.json({
      config: {
        enabled: Number(cfg?.enabled || 0) === 1,
        apiBaseUrl: cfg?.api_base_url || 'https://api.deepseek.com/v1',
        hasApiKey: rawKey.length > 0,
        apiKeyMasked: masked,
        modelName: cfg?.model_name || 'deepseek-chat',
        timeoutMs: Number(cfg?.timeout_ms || 15000),
      },
    });
  }
);

projectsAndDispatchRouter.put(
  '/ai-llm/config',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const { enabled, apiBaseUrl, apiKey, modelName, timeoutMs } = req.body || {};
    const existing = db.prepare(`SELECT * FROM ai_llm_config WHERE id = 1`).get() as
      | Record<string, any>
      | undefined;
    const nextEnabled = enabled ? 1 : 0;
    const rawBaseUrl = String(apiBaseUrl || existing?.api_base_url || 'https://api.deepseek.com/v1').trim();
    const urlCheck = validateExternalLlmBaseUrl(rawBaseUrl);
    if (!urlCheck.ok) {
      res.status(400).json({ error: urlCheck.error });
      return;
    }
    const nextBaseUrl = urlCheck.normalizedUrl;
    const existingBaseUrl = String(existing?.api_base_url || '').trim().replace(/\/+$/, '');
    const rawInputKey = apiKey !== undefined ? String(apiKey).trim() : '';
    const hasNewPlainKey = Boolean(rawInputKey && !rawInputKey.includes('****'));
    if (
      String(existing?.api_key || '').trim() &&
      existingBaseUrl &&
      nextBaseUrl !== existingBaseUrl &&
      !hasNewPlainKey
    ) {
      res.status(400).json({
        error: '安全限制：修改 AI 接口地址时请重新填写明文 API Key，不可将已保存密钥复用至新地址',
      });
      return;
    }
    const nextModel = String(modelName || existing?.model_name || 'deepseek-chat').trim();
    if (!nextModel) {
      res.status(400).json({ error: '模型名称不能为空' });
      return;
    }
    if (timeoutMs !== undefined && timeoutMs !== '' && !Number.isFinite(Number(timeoutMs))) {
      res.status(400).json({ error: '请求超时时间必须为有效数字（毫秒）' });
      return;
    }
    const rawTimeout = timeoutMs !== undefined && timeoutMs !== '' ? Number(timeoutMs) : Number(existing?.timeout_ms || 15000);
    const nextTimeout = Math.min(60000, Math.max(3000, rawTimeout));
    const nextKey =
      apiKey !== undefined && String(apiKey).trim() !== '' && !String(apiKey).includes('****')
        ? String(apiKey).trim()
        : String(existing?.api_key || '');

    db.prepare(
      `UPDATE ai_llm_config
       SET enabled = ?, api_base_url = ?, api_key = ?, model_name = ?, timeout_ms = ?, updated_at = datetime('now', 'localtime')
       WHERE id = 1`
    ).run(nextEnabled, nextBaseUrl, nextKey, nextModel, nextTimeout);

    writeAuditLog({
      module: '系统配置',
      action: '更新AI大模型解释配置',
      targetCode: 'AI-LLM',
      detail: `AI 大模型解释${nextEnabled ? '已启用' : '已关闭'}（模型：${nextModel}）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);
