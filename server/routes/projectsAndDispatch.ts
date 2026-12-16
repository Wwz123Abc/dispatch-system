import { Router, type Response } from 'express';
import { db, writeAuditLog } from '../db.js';
import { requireAuth, requireRoles, type AuthPayload } from '../auth.js';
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
  syncEngineerWeekOverDispatchStatus,
  ensureWeeklyQuotaRow,
} from '../helpers.js';
import {
  calcStandardRate,
  DEFAULT_LEVEL_CONFIG,
  EXP_LEVEL_ORDER,
  getDefaultStandardRate,
  STAGE_CHAINS,
  TEMPLATE_SUMMARY,
  getCurrentWeekCode,
  getLocalDateStr,
  getLocalDateTimeStr,
  normalizeExpLevel,
  type ExpLevel,
  type ProjectCategory,
  type TemplateCategory,
} from '../../src/shared/domain.js';
import { buildMasterResourcePlan, buildAnnualDemandActualTrend } from '../masterPlan.js';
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
  if (user.role === 'pm' && proj.pm_user_id && Number(proj.pm_user_id) !== user.userId) {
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

  const chain = projectStages.length > 0 ? projectStages : STAGE_CHAINS[targetCategory] || [];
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

function syncProjectStageDemandHours(projectId: number): void {
  const proj = db
    .prepare(`SELECT project_category FROM projects WHERE id = ?`)
    .get(projectId) as { project_category: ProjectCategory } | undefined;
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

  const stageRows = db
    .prepare(
      `SELECT id, stage_name, hours_ratio, cost_ratio
       FROM project_stages
       WHERE project_id = ?
       ORDER BY stage_order ASC`
    )
    .all(projectId) as {
    id: number;
    stage_name: string;
    hours_ratio: number;
    cost_ratio: number;
  }[];

  if (stageRows.length === 0) return;

  const sumHoursRatio = stageRows.reduce((s, st) => s + Number(st.hours_ratio || 0), 0);
  const sumCostRatio = stageRows.reduce((s, st) => s + Number(st.cost_ratio || 0), 0);

  const updStmt = db.prepare(
    `UPDATE project_stages SET planned_hours = ?, planned_cost = ? WHERE id = ?`
  );

  if (sumHoursRatio > 0) {
    stageRows.forEach((st) => {
      const hr = Number(st.hours_ratio || 0);
      const cr = sumCostRatio > 0 ? Number(st.cost_ratio || 0) : hr;
      const denomCost = sumCostRatio > 0 ? sumCostRatio : sumHoursRatio;
      const allocatedH = (fullCycleHours * hr) / sumHoursRatio;
      const allocatedC = (fullCycleCost * cr) / denomCost;
      const finalH = Math.round((allocatedH + (stageExplicitHours.get(st.stage_name) || 0)) * 10) / 10;
      const finalC = Math.round(allocatedC + (stageExplicitCost.get(st.stage_name) || 0));
      updStmt.run(finalH, finalC, st.id);
    });
  } else {
    stageRows.forEach((st, idx) => {
      const baseH = idx === 0 ? fullCycleHours : 0;
      const baseC = idx === 0 ? fullCycleCost : 0;
      const finalH = Math.round((baseH + (stageExplicitHours.get(st.stage_name) || 0)) * 10) / 10;
      const finalC = Math.round(baseC + (stageExplicitCost.get(st.stage_name) || 0));
      updStmt.run(finalH, finalC, st.id);
    });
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
      `SELECT COALESCE(SUM(dispatch_hours), 0) as disp_hours,
              COALESCE(SUM(dispatch_hours * unit_rate * overtime_multiplier), 0) as disp_cost
       FROM dispatches WHERE project_id = ? AND dispatch_status != '已撤销'`
    )
    .get(p.id) as { disp_hours: number; disp_cost: number };

  const repAgg = db
    .prepare(
      `SELECT COALESCE(SUM(t.hours), 0) as rep_hours,
              COALESCE(SUM(t.hours * e.standard_rate), 0) as rep_cost
       FROM timesheets t
       JOIN engineers e ON e.id = t.engineer_id
       WHERE t.project_id = ? AND t.work_category = '项目有效工时' AND t.status = '通过'`
    )
    .get(p.id) as { rep_hours: number; rep_cost: number };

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
  const isD3Overdue =
    p.status === '进行中' && !p.actual_accept_date && p.plan_d3_date < today;

  // F18: 项目交付周期偏差（实际验收日 - 计划D3日，单位天；未验收且超期按今日计算）
  let deliveryCycleDeviationDays: number | null = null;
  if (p.plan_d3_date) {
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
    complaint_count: qualAgg.complaint_cnt || 0,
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
    dcn_material_cost,
    dcn_labor_cost,
    quality_total_cost,
    ...rest
  } = item;
  return rest;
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
  } else {
    rows = db
      .prepare(`SELECT * FROM projects ORDER BY id DESC`)
      .all() as Record<string, any>[];
  }
  const enriched = rows.map(enrichProjectRow).map((item) =>
    user.role === 'engineer' ? stripProjectFinancialFields(item as Record<string, any>) : item
  );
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
  const isEngineerViewer = req.user!.role === 'engineer';
  let isEngineerInTeam = true;
  if (isEngineerViewer) {
    const inTeam = db
      .prepare(
        `SELECT id FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
      )
      .get(id, req.user!.engineerId || -1);
    isEngineerInTeam = Boolean(inTeam);
    if (!isEngineerInTeam && !p.is_open_pool) {
      res.status(403).json({ error: '权限不足：您不在该项目组内' });
      return;
    }
  }
  const members = db
    .prepare(
      `SELECT pm.*, e.engineer_code, e.name as engineer_name, e.job_role as engineer_job_role,
              e.exp_level as engineer_exp_level,
              e.resource_type, e.home_business,
              ${isEngineerViewer ? '' : 'e.standard_rate,'}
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
              COALESCE((SELECT SUM(d.dispatch_hours * d.unit_rate * d.overtime_multiplier) FROM dispatches d WHERE d.project_id = ps.project_id AND d.stage_name = ps.stage_name AND d.dispatch_status != '已撤销'), 0) as dispatched_cost,
              COALESCE((SELECT SUM(t.hours) FROM timesheets t WHERE t.project_id = ps.project_id AND t.stage_name = ps.stage_name AND t.work_category = '项目有效工时' AND t.status = '通过'), 0) as reported_hours,
              COALESCE((SELECT SUM(t.hours * e.standard_rate) FROM timesheets t JOIN engineers e ON e.id = t.engineer_id WHERE t.project_id = ps.project_id AND t.stage_name = ps.stage_name AND t.work_category = '项目有效工时' AND t.status = '通过'), 0) as reported_cost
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
    if (isEngineerViewer) {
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
  const safeProject = isEngineerViewer
    ? stripProjectFinancialFields(enrichedProject as Record<string, any>)
    : enrichedProject;
  const safeQualityRecords = isEngineerViewer
    ? qualityRecords.map((qr: any) => {
        const { dcn_material_cost, dcn_labor_cost, ...rest } = qr;
        return rest;
      })
    : qualityRecords;
  const hideUnjoinedDetails = isEngineerViewer && !isEngineerInTeam;

  const { enrichedMembers, enrichedDemands, staffingSummary } =
    buildProjectStaffingComparison(p, members, demands, isEngineerViewer);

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
  templateCategory: string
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
      (project_id, stage_name, job_role, exp_level, demand_headcount, demand_hours, fulfill_status)
     VALUES (?, ?, ?, ?, ?, ?, '待到位')`
  );

  let totalHours = 0;

  for (const row of tplRows) {
    const mappedStage =
      row.stage_name === '全周期'
        ? '全周期'
        : mapStageToProjectCategory(row.stage_name, targetCategory, projectId);
    insertDemand.run(
      projectId,
      mappedStage,
      row.job_role,
      row.exp_level,
      row.standard_headcount,
      row.standard_hours
    );
    totalHours += Number(row.standard_hours || 0);
  }

  syncProjectStageDemandHours(projectId);

  return { insertedCount: tplRows.length, totalHours };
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
      isOpenPool,
      applyTemplate,
      demands: customDemands,
      stageAllocations,
      notes,
    } = req.body || {};

    const finalProjectType = String(projectType || '新方案').trim() || '新方案';
    const hasCustomDemands = Array.isArray(customDemands) && customDemands.length > 0;
    const finalTemplateCategory = String(templateCategory || (hasCustomDemands ? '自定义' : '')).trim();

    if (
      !name ||
      !customerBusiness ||
      !projectCategory ||
      !finalTemplateCategory ||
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
        const normLvl = normalizeExpLevel(row.expLevel);
        if (!normLvl) {
          res.status(400).json({ error: `岗位配置明细中的经验等级无效：${row.expLevel}` });
          return;
        }
        const hc = Number(row.demandHeadcount);
        const hrs =
          row.demandHours !== undefined
            ? Number(row.demandHours)
            : Number(row.perPersonHours || 0) * hc;
        if (!Number.isFinite(hc) || hc < 1 || !Number.isFinite(hrs) || hrs < 0) {
          res.status(400).json({ error: '岗位配置明细的人数须 >= 1，工时须 >= 0' });
          return;
        }
      }
    }
    const hasStageAllocations = Array.isArray(stageAllocations) && stageAllocations.length > 0;
    const allocMap = new Map<string, { hoursRatio: number; costRatio: number }>();
    if (hasStageAllocations) {
      let sumH = 0;
      let sumC = 0;
      for (const a of stageAllocations) {
        const sName = String(a?.stageName || '').trim();
        const hr = Number(a?.hoursRatio ?? 0);
        const cr = Number(a?.costRatio ?? hr);
        if (!sName || !Number.isFinite(hr) || hr < 0 || hr > 100 || !Number.isFinite(cr) || cr < 0 || cr > 100) {
          res.status(400).json({ error: '阶段节点占比数值不合法（每项须在 0% ~ 100% 之间）' });
          return;
        }
        sumH += hr;
        sumC += cr;
        allocMap.set(sName, { hoursRatio: hr, costRatio: cr });
      }
      if (Math.abs(sumH - 100) > 0.5 || Math.abs(sumC - 100) > 0.5) {
        res.status(400).json({ error: `各阶段工时占比合计（${sumH.toFixed(1)}%）与成本占比合计（${sumC.toFixed(1)}%）均须等于 100%` });
        return;
      }
    }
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

    const projCode = customCode || nextCode('PRJ', 'projects', 'project_code');
    const teamCode = nextCode('GRP', 'projects', 'team_code');
    const today = getLocalDateStr();

    // 解析项目经理归属（支持管理员/调度岗立项时指定实际 PM）
    let resolvedPmUserId = req.user!.userId;
    let resolvedPmName = pmName || req.user!.displayName;
    if (pmUserId !== undefined && pmUserId !== null && String(pmUserId).trim() !== '') {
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
      budgetHours !== undefined && Number(budgetHours) > 0
        ? Number(budgetHours)
        : hasCustomDemands
        ? customSumHours
        : tplMeta.hours;

    const resolvedOverviewRoles = hasCustomDemands
      ? customRoles
      : Array.isArray(overviewRoles)
      ? overviewRoles
      : [leadEng.job_role];
    const resolvedOverviewHeadcount = hasCustomDemands
      ? Math.max(1, customSumHeadcount)
      : Number(overviewHeadcount || tplMeta.headcount);

    try {
      db.exec('BEGIN');
      const r = db
        .prepare(
          `INSERT INTO projects
            (project_code, name, customer_business, project_category, project_type, template_category,
             current_stage, overview_roles, overview_headcount, overview_level,
             plan_start_date, plan_d3_date, budget_hours, template_hours, baseline_quote,
             lead_engineer_id, pm_user_id, pm_name, team_code, team_created_date, is_open_pool, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          projCode,
          String(name).trim(),
          String(customerBusiness).trim(),
          projectCategory,
          finalProjectType,
          finalTemplateCategory,
          stages[0],
          JSON.stringify(resolvedOverviewRoles),
          resolvedOverviewHeadcount,
          overviewLevel || leadEng.exp_level,
          planStartDate,
          planD3Date,
          finalBudgetHours,
          tplMeta.hours,
          Number(baselineQuote || 0),
          Number(leadEngineerId),
          resolvedPmUserId,
          resolvedPmName,
          teamCode,
          today,
          isOpenPool ? 1 : 0,
          notes || ''
        );

      const projectId = Number(r.lastInsertRowid);

      // 初始化阶段链
      const stageStmt = db.prepare(
        `INSERT INTO project_stages
          (project_id, stage_order, stage_name, planned_hours, hours_ratio, cost_ratio, entered_at, owner_name, stage_status)
         VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)`
      );
      stages.forEach((st, idx) => {
        const alloc = allocMap.get(st);
        stageStmt.run(
          projectId,
          idx + 1,
          st,
          alloc ? alloc.hoursRatio : 0,
          alloc ? alloc.costRatio : 0,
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
            (project_id, stage_name, job_role, exp_level, demand_headcount, demand_hours, fulfill_status)
           VALUES (?, '全周期', ?, ?, ?, ?, '待到位')`
        );
        for (const d of customDemands) {
          const hc = Number(d.demandHeadcount || 1);
          const hrs =
            d.demandHours !== undefined
              ? Number(d.demandHours)
              : Number(d.perPersonHours || 0) * hc;
          const normLvl = normalizeExpLevel(d.expLevel) || String(d.expLevel).trim();
          insDem.run(projectId, String(d.jobRole).trim(), normLvl, hc, hrs);
        }
        syncProjectStageDemandHours(projectId);
      } else if (applyTemplate !== false && finalTemplateCategory !== '自定义') {
        applyTemplateToProjectInternal(projectId, finalTemplateCategory);
      }

      // 自动为主责工程师匹配一条最吻合的岗位需求槽位
      const createdDemands = db
        .prepare(`SELECT id, job_role, exp_level FROM project_role_demands WHERE project_id = ? ORDER BY id ASC`)
        .all(projectId) as { id: number; job_role: string; exp_level: string }[];
      const matchedLeadDem =
        createdDemands.find(
          (d) => d.job_role === leadEng.job_role && d.exp_level === leadEng.exp_level
        ) || createdDemands.find((d) => d.job_role === leadEng.job_role);
      if (matchedLeadDem) {
        db.prepare(`UPDATE project_members SET demand_id = ? WHERE id = ?`).run(
          matchedLeadDem.id,
          leadMemberId
        );
      }

      writeAuditLog({
        module: '项目立项',
        action: '立项并同步建组',
        targetCode: projCode,
        detail: `新建项目 ${name}（项目组 ${teamCode}，主责：${leadEng.name}，预算 ${finalBudgetHours}h）`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });

      db.exec('COMMIT');
      res.status(201).json({
        id: projectId,
        projectCode: projCode,
        teamCode,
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
      budgetHours,
      baselineQuote,
      cbbMaterialAmount,
      totalMaterialAmount,
      pmUserId,
      notes,
    } = req.body || {};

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
    if (existing.status === '已终止' && status !== undefined && status !== '已终止') {
      res.status(400).json({ error: '已终止项目请使用「重新启动」功能恢复' });
      return;
    }
    if (actualAcceptDate !== undefined && String(actualAcceptDate).trim() !== '' && !isValidIsoDate(String(actualAcceptDate))) {
      res.status(400).json({ error: `无效的实际验收日期：${actualAcceptDate}` });
      return;
    }
    if (acceptScore !== undefined && acceptScore !== null && String(acceptScore).trim() !== '') {
      const sc = Number(acceptScore);
      if (!Number.isFinite(sc) || sc < 1 || sc > 10) {
        res.status(400).json({ error: '客户验收评分必须在 1 ~ 10 之间' });
        return;
      }
    }
    for (const [label, val] of [
      ['预算工时', budgetHours],
      ['基准报价', baselineQuote],
      ['CBB物料金额', cbbMaterialAmount],
      ['总物料金额', totalMaterialAmount],
    ] as const) {
      if (val !== undefined && (!Number.isFinite(Number(val)) || Number(val) < 0)) {
        res.status(400).json({ error: `${label}必须为非负数字` });
        return;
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
    const nextCbb =
      cbbMaterialAmount !== undefined
        ? Number(cbbMaterialAmount)
        : Number(existing.cbb_material_amount || 0);
    const nextTotalMat =
      totalMaterialAmount !== undefined
        ? Number(totalMaterialAmount)
        : Number(existing.total_material_amount || 0);
    const nextIsOpenPool =
      nextStatus === '归档'
        ? 0
        : isOpenPool !== undefined
        ? isOpenPool
          ? 1
          : 0
        : existing.is_open_pool;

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

    db.prepare(
      `UPDATE projects
       SET status = ?, is_open_pool = ?, actual_accept_date = ?, accept_score = ?,
           budget_hours = ?, baseline_quote = ?, cbb_material_amount = ?, total_material_amount = ?,
           pm_user_id = ?, pm_name = ?, notes = ?
       WHERE id = ?`
    ).run(
      nextStatus,
      nextIsOpenPool,
      nextActualAcceptDate,
      nextAcceptScore,
      budgetHours !== undefined ? Number(budgetHours) : existing.budget_hours,
      baselineQuote !== undefined ? Number(baselineQuote) : existing.baseline_quote,
      nextCbb,
      nextTotalMat,
      nextPmUserId,
      nextPmName,
      notes ?? existing.notes,
      id
    );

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
    if (existing.status === '已终止') {
      res.status(400).json({ error: '该项目已处于「已终止」状态' });
      return;
    }

    const today = getLocalDateStr();
    const affectedWeeks = new Set<string>();
    let revokedDispatches = 0;
    let settledDispatches = 0;
    let exitedMembers = 0;

    db.exec('BEGIN');
    try {
      // 先驳回该项目的待审报工，避免收口派工时把即将驳回的待审工时计入已报工时占用周容量
      db.prepare(
        `UPDATE timesheets SET status = '驳回', reject_reason = ? WHERE project_id = ? AND status = '待审'`
      ).run(`项目中止自动驳回：${reason}`, id);

      const openDispatches = db
        .prepare(
          `SELECT * FROM dispatches
           WHERE project_id = ? AND dispatch_status NOT IN ('已完成', '已撤销', '已顺延')`
        )
        .all(id) as Record<string, any>[];

      for (const disp of openDispatches) {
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
        affectedWeeks.add(`${disp.engineer_id}:${disp.week_code}`);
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
        `UPDATE projects SET status = '已终止', is_open_pool = 0, notes = ? WHERE id = ?`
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
               AND pm.change_reason LIKE '项目中止自动退出%'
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
          if (isCrossCore) {
            const approvedBrw = db
              .prepare(
                `SELECT id FROM borrow_requests
                 WHERE engineer_id = ? AND to_project_id = ? AND status = '通过'
                 ORDER BY id DESC LIMIT 1`
              )
              .get(m.engineer_id, id);
            if (!approvedBrw) {
              skippedCoreMembers.push(m.eng_name);
              continue;
            }
          }
          db.prepare(
            `UPDATE project_members
             SET member_status = '在组', exit_date = '', change_reason = ?
             WHERE id = ?`
          ).run(`项目重启自动恢复入组：${reason}`, m.id);
          restoredMembers++;
        }
      }

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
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
    if (proj.status === '已终止') {
      res.status(400).json({ error: '已终止项目不可推进阶段，请先重新启动项目' });
      return;
    }
    const stageRows = db
      .prepare(`SELECT stage_name FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`)
      .all(id) as { stage_name: string }[];
    const chain = stageRows.map((s) => s.stage_name);
    if (!chain.includes(toStage)) {
      res.status(400).json({ error: `阶段 ${toStage} 不属于本项目自定义阶段列表` });
      return;
    }

    const isArchiveStage = toStage.includes('归档') || toStage.includes('结项');
    if (isArchiveStage && proj.status !== '归档') {
      const pendingGuard = getProjectPendingTimesheetGuardError(id);
      if (pendingGuard) {
        res.status(400).json({ error: pendingGuard });
        return;
      }
    }

    const today = getLocalDateStr();
    db.prepare(
      `UPDATE project_stages SET stage_status = '已完成', completed_at = ?, deliverable = ? WHERE project_id = ? AND stage_name = ?`
    ).run(today, deliverableNote || '阶段交付物确认', id, proj.current_stage);

    db.prepare(
      `UPDATE project_stages SET stage_status = '进行中', entered_at = CASE WHEN entered_at = '' THEN ? ELSE entered_at END WHERE project_id = ? AND stage_name = ?`
    ).run(today, id, toStage);

    db.prepare(
      `UPDATE projects
       SET current_stage = ?,
           status = CASE WHEN ? = 1 THEN '归档' WHEN status = '归档' THEN '进行中' ELSE status END,
           is_open_pool = CASE WHEN ? = 1 THEN 0 ELSE is_open_pool END
       WHERE id = ?`
    ).run(toStage, isArchiveStage ? 1 : 0, isArchiveStage ? 1 : 0, id);

    db.prepare(
      `INSERT INTO project_stage_logs (project_id, from_stage, to_stage, operator_name, deliverable_note)
       VALUES (?, ?, ?, ?, ?)`
    ).run(id, proj.current_stage, toStage, req.user!.displayName, deliverableNote || '');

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
    const dup = db
      .prepare(`SELECT id FROM project_stages WHERE project_id = ? AND stage_name = ?`)
      .get(projectId, stageName);
    if (dup) {
      res.status(400).json({ error: `阶段「${stageName}」已存在` });
      return;
    }
    const maxOrd = (
      db
        .prepare(`SELECT COALESCE(MAX(stage_order), 0) as m FROM project_stages WHERE project_id = ?`)
        .get(projectId) as { m: number }
    ).m;
    const r = db
      .prepare(
        `INSERT INTO project_stages (project_id, stage_order, stage_name, planned_hours, owner_name, stage_status)
         VALUES (?, ?, ?, ?, ?, '未开始')`
      )
      .run(projectId, maxOrd + 1, stageName, plannedHours, req.user!.displayName);

    writeAuditLog({
      module: '阶段流转',
      action: '新增项目阶段',
      targetCode: proj.project_code,
      detail: `项目 ${proj.name} 新增阶段「${stageName}」（计划 ${plannedHours}h）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.status(201).json({ id: Number(r.lastInsertRowid) });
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
    db.exec('BEGIN');
    try {
      const upd = db.prepare(
        `UPDATE project_stages SET stage_order = ? WHERE id = ? AND project_id = ?`
      );
      stageIds.forEach((sid, idx) => upd.run(idx + 1, sid, projectId));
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

    const allocations = Array.isArray(req.body?.allocations) ? req.body.allocations : [];
    if (allocations.length === 0) {
      res.status(400).json({ error: '请提供阶段占比明细' });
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
      sumH += hr;
      sumC += cr;
      normalized.push({ stageId, stageName, hoursRatio: hr, costRatio: cr });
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
            `UPDATE project_stages SET hours_ratio = ?, cost_ratio = ? WHERE id = ? AND project_id = ?`
          ).run(item.hoursRatio, item.costRatio, item.stageId, projectId);
        } else {
          db.prepare(
            `UPDATE project_stages SET hours_ratio = ?, cost_ratio = ? WHERE project_id = ? AND stage_name = ?`
          ).run(item.hoursRatio, item.costRatio, projectId, item.stageName);
        }
      }
      syncProjectStageDemandHours(projectId);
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

    const nextName =
      req.body?.stageName !== undefined ? String(req.body.stageName).trim() : st.stage_name;
    const nextHours =
      req.body?.plannedHours !== undefined ? Number(req.body.plannedHours) : st.planned_hours;
    if (!nextName) {
      res.status(400).json({ error: '阶段名称不能为空' });
      return;
    }
    if (!Number.isFinite(nextHours) || nextHours < 0) {
      res.status(400).json({ error: '阶段计划工时必须为非负数字' });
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

    db.exec('BEGIN');
    try {
      db.prepare(`UPDATE project_stages SET stage_name = ?, planned_hours = ? WHERE id = ?`).run(
        nextName,
        nextHours,
        stageId
      );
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
  if (user.role === 'engineer') {
    const proj = db
      .prepare(`SELECT is_open_pool FROM projects WHERE id = ?`)
      .get(id) as { is_open_pool: number } | undefined;
    const inTeam = db
      .prepare(
        `SELECT id FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
      )
      .get(id, user.engineerId || -1);
    if (!proj || (!inTeam && !proj.is_open_pool)) {
      res.status(403).json({ error: '权限不足：您不在该项目组内' });
      return;
    }
    if (!inTeam) {
      res.json({ members: [] });
      return;
    }
    const rows = db
      .prepare(
        `SELECT pm.*, e.engineer_code, e.name as engineer_name, e.resource_type, e.home_business, e.status as engineer_status
         FROM project_members pm
         JOIN engineers e ON e.id = pm.engineer_id
         WHERE pm.project_id = ?
         ORDER BY CASE WHEN pm.member_status = '在组' THEN 0 ELSE 1 END, pm.id ASC`
      )
      .all(id);
    res.json({ members: rows });
    return;
  }

  const rows = db
    .prepare(
      `SELECT pm.*, e.engineer_code, e.name as engineer_name, e.resource_type, e.home_business, e.standard_rate, e.status as engineer_status
       FROM project_members pm
       JOIN engineers e ON e.id = pm.engineer_id
       WHERE pm.project_id = ?
       ORDER BY CASE WHEN pm.member_status = '在组' THEN 0 ELSE 1 END, pm.id ASC`
    )
    .all(id);
  res.json({ members: rows });
});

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
    if (['已终止', '归档'].includes(projCheck.status)) {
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

    if (borrowInfo.required && borrowInfo.approvalCode) {
      db.prepare(
        `UPDATE projects SET core_borrowed = 1, borrow_approval_code = CASE WHEN borrow_approval_code = '' THEN ? ELSE borrow_approval_code END WHERE id = ?`
      ).run(borrowInfo.approvalCode, projectId);
    }

    writeAuditLog({
      module: '项目组成员',
      action: '新增入组',
      targetCode: memCode,
      detail: `工程师 ${eng.name} 加入项目 #${projectId}（${memberRole} / ${assignedJobRole}），原因：${changeReason || '项目组新增成员'}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });

    res.status(201).json({ id: Number(r.lastInsertRowid), memberCode: memCode });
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
    if (!String(changeReason || '').trim()) {
      res.status(400).json({ error: '成员退出或角色调整必须填写变更原因（留痕要求）' });
      return;
    }

    const nextStatus = memberStatus ?? existing.member_status;
    if (!['在组', '已退出'].includes(nextStatus)) {
      res.status(400).json({ error: '成员状态必须为「在组」或「已退出」' });
      return;
    }

    if (existing.member_status === '已退出' && nextStatus === '在组') {
      if (projCheck && ['已终止', '归档'].includes(projCheck.status)) {
        res.status(400).json({ error: `项目「${projCheck.name}」当前状态为「${projCheck.status}」，不可恢复成员入组` });
        return;
      }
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
        requireApprovedCoreBorrow(existing.engineer_id, projectId);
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

    const exitAffectedWeeks = new Set<string>();
    db.exec('BEGIN');
    try {
      db.prepare(
        `UPDATE project_members
         SET member_role = ?, assigned_job_role = ?, member_status = ?, exit_date = ?, demand_id = ?, estimated_hours = ?, change_reason = ?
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

      if (existing.member_status === '在组' && nextStatus === '已退出') {
        const openDisps = db
          .prepare(
            `SELECT * FROM dispatches
             WHERE project_id = ? AND engineer_id = ? AND dispatch_status NOT IN ('已完成', '已撤销', '已顺延')`
          )
          .all(projectId, existing.engineer_id) as Record<string, any>[];
        for (const disp of openDisps) {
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
    if (proj.status === '已终止') {
      res.status(400).json({ error: '已终止项目不可套用岗位模板，请先重新启动项目' });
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
    const tplCat = req.body?.templateCategory || proj.template_category;
    const result = applyTemplateToProjectInternal(projectId, tplCat);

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
    } = req.body || {};

    if (!jobRole || !expLevel) {
      res.status(400).json({ error: '岗位和经验等级必须分开填写且不能为空' });
      return;
    }
    const normExpLevel = normalizeExpLevel(expLevel);
    if (!normExpLevel) {
      res.status(400).json({ error: `无效的经验等级：${expLevel}` });
      return;
    }
    const hcVal = demandHeadcount !== undefined ? Number(demandHeadcount) : 1;
    const hrVal = demandHours !== undefined ? Number(demandHours) : 0;
    if (!Number.isFinite(hcVal) || hcVal < 1) {
      res.status(400).json({ error: '需求人数必须为大于等于 1 的数字' });
      return;
    }
    if (!Number.isFinite(hrVal) || hrVal < 0) {
      res.status(400).json({ error: '需求工时必须为非负数字' });
      return;
    }
    const proj = db
      .prepare(`SELECT project_code, project_category, pm_user_id, status FROM projects WHERE id = ?`)
      .get(projectId) as
      | { project_code: string; project_category: ProjectCategory; pm_user_id: number | null; status: string }
      | undefined;
    if (!proj) {
      res.status(404).json({ error: '项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, proj, res)) return;
    if (proj.status === '已终止') {
      res.status(400).json({ error: '已终止项目不可新增岗位需求，请先重新启动项目' });
      return;
    }
    const cleanStageInput = String(stageName || '').trim();
    const validStage =
      !cleanStageInput || cleanStageInput === '全周期'
        ? '全周期'
        : mapStageToProjectCategory(cleanStageInput, proj.project_category, projectId);

    const r = db
      .prepare(
        `INSERT INTO project_role_demands
          (project_id, stage_name, job_role, exp_level, demand_headcount, demand_hours, fulfill_status, plan_onboard_date, special_requirements)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        projectId,
        validStage,
        jobRole,
        normExpLevel,
        Number(demandHeadcount || 1),
        Number(demandHours || 0),
        fulfillStatus || '待到位',
        planOnboardDate || '',
        specialRequirements || ''
      );
    syncProjectStageDemandHours(projectId);
    writeAuditLog({
      module: '岗位需求',
      action: '新增岗位需求',
      targetCode: proj?.project_code || `PRJ-${projectId}`,
      detail: `新增岗位需求 ${jobRole}-${expLevel}×${Number(demandHeadcount || 1)}（${Number(demandHours || 0)}h，阶段：${validStage || '未指定'}）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.status(201).json({ id: Number(r.lastInsertRowid) });
  }
);

projectsAndDispatchRouter.patch(
  '/projects/:id/demands/:demandId',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const projectId = Number(req.params.id);
    const demandId = Number(req.params.demandId);
    const { demandHeadcount, demandHours, fulfillStatus, expLevel, jobRole, stageName } =
      req.body || {};
    const existing = db
      .prepare(`SELECT * FROM project_role_demands WHERE id = ? AND project_id = ?`)
      .get(demandId, projectId) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '岗位需求记录不存在' });
      return;
    }
    const projDem = db
      .prepare(`SELECT pm_user_id FROM projects WHERE id = ?`)
      .get(existing.project_id) as Record<string, any> | undefined;
    if (projDem && !assertCanManageProject(req.user!, projDem, res)) return;
    if (demandHeadcount !== undefined && (!Number.isFinite(Number(demandHeadcount)) || Number(demandHeadcount) < 1)) {
      res.status(400).json({ error: '需求人数必须为大于等于 1 的数字' });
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
        res.status(400).json({ error: `无效的经验等级：${expLevel}` });
        return;
      }
      nextExpLevel = norm;
    }
    db.prepare(
      `UPDATE project_role_demands
       SET stage_name = ?, job_role = ?, exp_level = ?, demand_headcount = ?, demand_hours = ?, fulfill_status = ?
       WHERE id = ?`
    ).run(
      stageName !== undefined ? stageName : existing.stage_name,
      jobRole ?? existing.job_role,
      nextExpLevel,
      demandHeadcount !== undefined ? Number(demandHeadcount) : existing.demand_headcount,
      demandHours !== undefined ? Number(demandHours) : existing.demand_hours,
      fulfillStatus ?? existing.fulfill_status,
      demandId
    );
    syncProjectStageDemandHours(existing.project_id || projectId);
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
      .prepare(`SELECT pm_user_id FROM projects WHERE id = ?`)
      .get(existing.project_id) as Record<string, any> | undefined;
    if (projDem && !assertCanManageProject(req.user!, projDem, res)) return;
    db.prepare(`UPDATE project_members SET demand_id = NULL WHERE demand_id = ?`).run(demandId);
    db.prepare(`DELETE FROM project_role_demands WHERE id = ?`).run(demandId);
    syncProjectStageDemandHours(existing?.project_id || projectId);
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
  const rows = db
    .prepare(
      `SELECT * FROM projects WHERE is_open_pool = 1 AND status = '进行中' ORDER BY id DESC`
    )
    .all() as Record<string, any>[];
  const enriched = rows.map(enrichProjectRow).map((item) =>
    req.user!.role === 'engineer' ? stripProjectFinancialFields(item as Record<string, any>) : item
  );
  res.json({ projects: enriched });
});

projectsAndDispatchRouter.post(
  '/open-pool/:projectId/claim',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'engineer'),
  (req, res) => {
    const projectId = Number(req.params.projectId);
    const engId =
      req.user!.role === 'engineer'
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

    const r = db
      .prepare(
        `INSERT INTO project_claims (project_id, engineer_id, apply_job_role, available_hours_per_week, apply_note, status)
         VALUES (?, ?, ?, ?, ?, '待确认')`
      )
      .run(
        projectId,
        engId,
        req.body?.applyJobRole || eng.job_role,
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
            `SELECT c.*, p.name as project_name, p.project_code, p.customer_business, e.name as engineer_name, e.job_role, e.exp_level
             FROM project_claims c
             JOIN projects p ON p.id = c.project_id
             JOIN engineers e ON e.id = c.engineer_id
             WHERE c.engineer_id = ?
             ORDER BY c.id DESC`
          )
          .all(user.engineerId || -1)
      : db
          .prepare(
            `SELECT c.*, p.name as project_name, p.project_code, p.customer_business, e.name as engineer_name, e.job_role, e.exp_level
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
      .prepare(`SELECT id, pm_user_id, name, status FROM projects WHERE id = ?`)
      .get(claim.project_id) as Record<string, any> | undefined;
    if (!claimProj) {
      res.status(404).json({ error: '关联项目不存在' });
      return;
    }
    if (!assertCanManageProject(req.user!, claimProj, res)) return;
    if (decision === '已通过' && ['已终止', '归档'].includes(claimProj.status)) {
      res.status(400).json({ error: `项目「${claimProj.name}」当前状态为「${claimProj.status}」，不可同意入组` });
      return;
    }
    if (decision === '已通过') {
      try {
        requireApprovedCoreBorrow(claim.engineer_id, claim.project_id);
      } catch (err: any) {
        res.status(400).json({ error: err?.message || '跨业务 Core 成员尚未完成借用审批' });
        return;
      }
    }
    const now = getLocalDateTimeStr();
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
        db.prepare(
          `INSERT INTO project_members
            (member_code, project_id, engineer_id, member_role, assigned_job_role, exp_level, join_date, member_status, change_reason)
           VALUES (?, ?, ?, '协助工程师', ?, ?, ?, '在组', '开放项目池自主认领审批通过')`
        ).run(
          memCode,
          claim.project_id,
          claim.engineer_id,
          claim.apply_job_role,
          eng.exp_level,
          now.slice(0, 10)
        );
      }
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
           p.name as to_project_name, p.project_code as to_project_code, p.customer_business as to_business
    FROM borrow_requests b
    JOIN engineers e ON e.id = b.engineer_id
    JOIN projects p ON p.id = b.to_project_id
  `;
  const rows =
    user.role === 'engineer'
      ? db
          .prepare(`${baseQuery} WHERE b.engineer_id = ? ORDER BY b.id DESC`)
          .all(user.engineerId || -1)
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
    if (['已终止', '归档'].includes(toProj.status)) {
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
        assignedJobRole || eng.job_role,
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
    if ((decision === '通过' || decision === '驳回') && brw.status !== '待批') {
      res.status(400).json({ error: `当前借用单状态为「${brw.status}」，仅「待批」单据可执行审批通过/驳回` });
      return;
    }
    if (decision === '已归还' && brw.status !== '通过') {
      res.status(400).json({ error: `当前借用单状态为「${brw.status}」，仅已「通过」借出的单据可标记归还` });
      return;
    }
    if (decision === '通过') {
      const targetProj = db
        .prepare(`SELECT name, status FROM projects WHERE id = ?`)
        .get(brw.to_project_id) as { name: string; status: string } | undefined;
      if (!targetProj || ['已终止', '归档'].includes(targetProj.status)) {
        res.status(400).json({
          error: `目标项目「${targetProj?.name || brw.to_project_id}」已处于「${targetProj?.status || '无效'}」状态，不可审批通过借用`,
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
        const openDisps = db
          .prepare(
            `SELECT * FROM dispatches
             WHERE project_id = ? AND engineer_id = ? AND dispatch_status NOT IN ('已完成', '已撤销', '已顺延')`
          )
          .all(brw.to_project_id, brw.engineer_id) as Record<string, any>[];

        for (const disp of openDisps) {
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
          db.prepare(
            `INSERT INTO project_members
              (member_code, project_id, engineer_id, member_role, assigned_job_role, exp_level, join_date, member_status, borrow_request_id, change_reason)
             VALUES (?, ?, ?, '协助工程师', ?, ?, ?, '在组', ?, ?)`
          ).run(
            memCode,
            brw.to_project_id,
            brw.engineer_id,
            brw.assigned_job_role,
            eng.exp_level,
            now.slice(0, 10),
            id,
            `Core 借用审批 ${brw.approval_code} 通过入组`
          );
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
      : db.prepare(`SELECT id FROM engineers ORDER BY id ASC`).all()
  ) as { id: number }[];

  const memberProjectsStmt = db.prepare(
    `SELECT p.id, p.name, p.project_code, p.pm_name, p.pm_user_id
     FROM project_members pm
     JOIN projects p ON p.id = pm.project_id
     WHERE pm.engineer_id = ? AND pm.member_status = '在组' AND p.status NOT IN ('已终止', '归档')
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
  const engExists = db.prepare(`SELECT id FROM engineers WHERE id = ?`).get(targetEngId);
  if (!engExists) {
    res.status(404).json({ error: '工程师档案不存在' });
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
  if (req.user!.role === 'pm') {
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
  const canEditBaseQuota =
    req.user!.role === 'admin' || req.user!.role === 'dispatcher';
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

  let resolvedSatApprover = satOvertimeApprover ?? cur.sat_overtime_approver;
  let resolvedSunApprover = sunOvertimeApprover ?? cur.sun_overtime_approver;

  if (req.user!.role === 'pm') {
    if (
      cur.sat_overtime_status === '已批准' &&
      cur.sat_project_id &&
      (nextSatH !== cur.sat_overtime_hours || Number(nextSatProjectId || 0) !== Number(cur.sat_project_id))
    ) {
      const curSatProj = db
        .prepare(`SELECT pm_user_id FROM projects WHERE id = ?`)
        .get(cur.sat_project_id) as { pm_user_id: number | null } | undefined;
      if (!curSatProj || Number(curSatProj.pm_user_id) !== req.user!.userId) {
        res.status(403).json({ error: '权限不足：不可修改其他项目经理已批准的周六加班' });
        return;
      }
    }
    if (
      cur.sun_overtime_status === '已批准' &&
      cur.sun_project_id &&
      (nextSunH !== cur.sun_overtime_hours || Number(nextSunProjectId || 0) !== Number(cur.sun_project_id))
    ) {
      const curSunProj = db
        .prepare(`SELECT pm_user_id FROM projects WHERE id = ?`)
        .get(cur.sun_project_id) as { pm_user_id: number | null } | undefined;
      if (!curSunProj || Number(curSunProj.pm_user_id) !== req.user!.userId) {
        res.status(403).json({ error: '权限不足：不可修改其他项目经理已批准的周日加班' });
        return;
      }
    }
  }

  if (nextSatH > 0) {
    if (!String(satOvertimeReason ?? cur.sat_overtime_reason).trim()) {
      res.status(400).json({ error: '周六加班须填写加班事由' });
      return;
    }
    if (!nextSatProjectId) {
      res.status(400).json({ error: '周六加班须选择所属项目，以便路由对应项目经理（PM）审批' });
      return;
    }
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
    if (['已终止', '归档'].includes(satProj.status)) {
      res.status(400).json({ error: `周六加班所选项目「${satProj.name}」已处于「${satProj.status}」状态` });
      return;
    }
    if (req.user!.role === 'pm' && Number(satProj.pm_user_id) !== req.user!.userId) {
      res.status(403).json({ error: '权限不足：项目经理仅可申报本人负责项目的周六加班' });
      return;
    }
    resolvedSatApprover = satProj.pm_name || resolvedSatApprover;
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
    if (['已终止', '归档'].includes(sunProj.status)) {
      res.status(400).json({ error: `周日加班所选项目「${sunProj.name}」已处于「${sunProj.status}」状态` });
      return;
    }
    if (req.user!.role === 'pm' && Number(sunProj.pm_user_id) !== req.user!.userId) {
      res.status(403).json({ error: '权限不足：项目经理仅可申报本人负责项目的周日加班' });
      return;
    }
    resolvedSunApprover = sunProj.pm_name || resolvedSunApprover;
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

  const overtimeChanged =
    nextSatStatus !== cur.sat_overtime_status ||
    nextSunStatus !== cur.sun_overtime_status ||
    Number(nextSatProjectId || 0) !== Number(cur.sat_project_id || 0) ||
    Number(nextSunProjectId || 0) !== Number(cur.sun_project_id || 0);
  if (overtimeChanged) {
    recomputeEngineerWeekDispatchOvertime(targetEngId, cleanWeekCode);
  }
  const summary = syncEngineerWeekOverDispatchStatus(targetEngId, cleanWeekCode);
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
  requireRoles('admin', 'pm'),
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

    if (req.user!.role === 'pm') {
      const projId = dayType === 'sat' ? row.sat_project_id : row.sun_project_id;
      if (!projId) {
        res.status(403).json({ error: '权限不足：该加班申请未关联具体项目，请由系统管理员处理' });
        return;
      }
      const proj = db
        .prepare(`SELECT pm_user_id FROM projects WHERE id = ?`)
        .get(projId) as { pm_user_id: number } | undefined;
      if (!proj || proj.pm_user_id !== req.user!.userId) {
        res.status(403).json({ error: '权限不足：仅对应项目的项目经理（PM）可审批该周末加班申请' });
        return;
      }
    }

    if (dayType === 'sat') {
      db.prepare(
        `UPDATE weekly_quotas SET sat_overtime_status = ?, sat_overtime_approver = ? WHERE id = ?`
      ).run(decision, req.user!.displayName, id);
    } else {
      db.prepare(
        `UPDATE weekly_quotas SET sun_overtime_status = ?, sun_overtime_approver = ? WHERE id = ?`
      ).run(decision, req.user!.displayName, id);
    }
    recomputeEngineerWeekDispatchOvertime(row.engineer_id, row.week_code);

    const summary = syncEngineerWeekOverDispatchStatus(row.engineer_id, row.week_code);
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
              p.project_code, p.name as project_name, p.customer_business,
              e.engineer_code, e.name as engineer_name, e.resource_type, e.home_business,
              COALESCE((SELECT SUM(t.hours) FROM timesheets t WHERE t.dispatch_id = d.id AND t.work_category = '项目有效工时' AND t.status != '驳回'), 0) as cumulative_reported_hours
       FROM dispatches d
       JOIN projects p ON p.id = d.project_id
       JOIN engineers e ON e.id = d.engineer_id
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
         WHERE d2.engineer_id = ? AND UPPER(TRIM(d2.week_code)) = ? AND d2.project_id != ? AND d2.dispatch_status != '已撤销'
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
      r.dispatch_status !== '已完成' &&
      r.dispatch_status !== '已撤销' &&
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
    if (user.role === 'engineer') {
      const { unit_rate, ...safeRow } = baseRow;
      return safeRow;
    }
    return {
      ...baseRow,
      // F08: 已批准周末加班成本在派工成本基础上乘 1.5 系数
      planned_cost: Number(
        (
          Number(r.dispatch_hours) *
          Number(r.unit_rate) *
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
  return Boolean(satOk || sunOk);
}

function recomputeEngineerWeekDispatchOvertime(engineerId: number, weekCode: string): void {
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
      `SELECT id, project_id, date_type FROM dispatches
       WHERE engineer_id = ? AND UPPER(TRIM(week_code)) = ? AND dispatch_status NOT IN ('已撤销', '已完成') AND date_type != '工作日'`
    )
    .all(engineerId, cleanWeek) as { id: number; project_id: number; date_type: string }[];

  const updStmt = db.prepare(
    `UPDATE dispatches SET overtime_approved = ?, overtime_multiplier = ? WHERE id = ?`
  );
  for (const d of disps) {
    const dt = String(d.date_type || '');
    const hasSat = dt.includes('周六') || dt === '周末双休加班';
    const hasSun = dt.includes('周日') || dt === '周末双休加班';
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

  let hasSat = input.dateType === '周六加班' || input.dateType === '周末双休加班';
  let hasSun = input.dateType === '周日加班' || input.dateType === '周末双休加班';
  for (const d of dates) {
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (dow === 6) hasSat = true;
    if (dow === 0) hasSun = true;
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
  operatorName: string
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
  if (Number(dispatchHours) <= 0) {
    throw new Error('派工工时必须大于 0');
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

  let resolvedExpLevel = normalizeExpLevel(eng.exp_level) || eng.exp_level;
  if (expLevel !== undefined && String(expLevel).trim() !== '') {
    const norm = normalizeExpLevel(expLevel);
    if (!norm) {
      throw new Error(`无效的经验等级：${expLevel}`);
    }
    resolvedExpLevel = norm;
  }

  const code = nextCode('DSP', 'dispatches', 'dispatch_code');
  const r = db
    .prepare(
      `INSERT INTO dispatches
        (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level,
         dispatch_hours, dispatch_type, date_type, dispatch_dates, overtime_reason, overtime_approver, overtime_approved,
         plan_start_date, due_date, report_cycle, dispatch_status, coord_status,
         revision_flag, revision_reason, unit_rate, overtime_multiplier, created_by, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '已派工', '无需协调', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      code,
      cleanWeek,
      proj.id,
      stageName || proj.current_stage,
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
      res.status(400).json({ error: `项目「${proj.name}」当前状态为「${proj.status}」，不可新增派工` });
      return;
    }
    if (!proj.team_code) {
      res.status(400).json({ error: '该项目尚未完成立项建组，不得进入派工环节' });
      return;
    }

    db.exec('BEGIN');
    try {
      const inserted = insertSingleDispatchInTx(req.body, proj, req.user!.displayName);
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
            req.user!.displayName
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
    const { dispatchHours, dueDate, stageName, revisionReason, dispatchStatus } =
      req.body || {};
    if (dispatchStatus !== undefined && !['待确认', '已派工', '超派工待协调', '已完成', '已撤销'].includes(String(dispatchStatus))) {
      res.status(400).json({ error: `无效的派工状态：${dispatchStatus}` });
      return;
    }
    if (!String(revisionReason || '').trim()) {
      res.status(400).json({ error: '修改派工单必须填写修订原因（留痕要求）' });
      return;
    }
    const cleanDueDate = dueDate !== undefined ? normalizeIsoDate(dueDate) : undefined;
    if (cleanDueDate !== undefined && cleanDueDate !== '' && !isValidIsoDate(cleanDueDate)) {
      res.status(400).json({ error: `无效任务截止日期：${dueDate}` });
      return;
    }
    const repAggRev = db
      .prepare(
        `SELECT COALESCE(SUM(hours), 0) as cum FROM timesheets WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status != '驳回'`
      )
      .get(id) as { cum: number };
    const cumReportedRev = Number((repAggRev?.cum || 0).toFixed(2));
    if (
      dispatchHours !== undefined &&
      (!Number.isFinite(Number(dispatchHours)) || Number(dispatchHours) <= 0 || Number(dispatchHours) < cumReportedRev - 1e-6)
    ) {
      res.status(400).json({ error: `派工工时不可低于已报工时（${cumReportedRev}h）` });
      return;
    }
    if (dispatchStatus === '已撤销' && cumReportedRev > 0) {
      res.status(400).json({ error: `该派工单已有 ${cumReportedRev}h 报工记录，不可直接撤销` });
      return;
    }

    const nextDispatchStatus = dispatchStatus ?? existing.dispatch_status;
    db.prepare(
      `UPDATE dispatches
       SET dispatch_hours = ?, due_date = ?, stage_name = ?, dispatch_status = ?,
           is_auto_settled = CASE WHEN ? = '已完成' THEN 0 ELSE is_auto_settled END,
           revision_flag = '异常修订', revision_reason = ?
       WHERE id = ?`
    ).run(
      dispatchHours !== undefined ? Number(dispatchHours) : existing.dispatch_hours,
      cleanDueDate ?? existing.due_date,
      stageName ?? existing.stage_name,
      nextDispatchStatus,
      nextDispatchStatus,
      String(revisionReason).trim(),
      id
    );

    const quotaAfter = syncEngineerWeekOverDispatchStatus(
      existing.engineer_id,
      existing.week_code
    );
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

    const repAggAll = db
      .prepare(
        `SELECT COALESCE(SUM(hours), 0) as cum FROM timesheets WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status != '驳回'`
      )
      .get(id) as { cum: number };
    const cumReportedAll = Number((repAggAll?.cum || 0).toFixed(2));

    if (coordAction === '确认放行') {
      // F15: 标记为 '已确认放行'，后续重新保存周额度时不覆盖为待协调
      db.prepare(
        `UPDATE dispatches SET dispatch_status = '已派工', coord_status = '已确认放行', coord_note = ? WHERE id = ?`
      ).run(coordNote || '主管确认超派工放行', id);
    } else if (coordAction === '已减派') {
      if (!newHours || Number(newHours) <= 0) {
        res.status(400).json({ error: '减派必须填写调整后的正数工时' });
        return;
      }
      if (Number(newHours) < cumReportedAll - 1e-6) {
        res.status(400).json({ error: `减派后工时不可低于已报工时（${cumReportedAll}h）` });
        return;
      }
      db.prepare(
        `UPDATE dispatches SET dispatch_hours = ?, coord_status = '已减派', coord_note = ?, revision_flag = '异常修订', revision_reason = ? WHERE id = ?`
      ).run(
        Number(newHours),
        coordNote || '超派工减派调整',
        coordNote || '超派工减派调整',
        id
      );
      syncEngineerWeekOverDispatchStatus(existing.engineer_id, existing.week_code);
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

      const newResolved = resolveDispatchDatesAndOvertime(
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
               revision_flag, revision_reason, unit_rate, overtime_multiplier, created_by, notes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '已派工', '无需协调', '异常修订', ?, ?, ?, ?, ?)`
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
            newResolved.otMultiplier,
            req.user!.displayName,
            coordNote || `承接 ${existing.dispatch_code} 改派`
          );
        } else {
          db.prepare(
            `UPDATE dispatches
             SET engineer_id = ?, job_role = ?, exp_level = ?, unit_rate = ?, overtime_approved = ?, overtime_multiplier = ?,
                 coord_status = '已改派', dispatch_status = '已派工', revision_flag = '异常修订', coord_note = ?
             WHERE id = ?`
          ).run(
            newEng.id,
            inTeam.assigned_job_role || existing.job_role,
            newEng.exp_level,
            newEng.standard_rate,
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
      const nextRange = weekCodeToDateRange(cleanWeek);
      db.exec('BEGIN');
      try {
        db.prepare(
          `UPDATE dispatches
           SET week_code = ?, report_cycle = ?, plan_start_date = ?, due_date = ?,
               dispatch_dates = '[]', date_type = '工作日', overtime_approved = 0, overtime_multiplier = 1.0,
               coord_status = '已顺延', dispatch_status = '已派工', coord_note = ?
           WHERE id = ?`
        ).run(
          cleanWeek,
          cleanWeek,
          nextRange.start,
          nextRange.end,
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
      db.prepare(
        `UPDATE dispatches SET dispatch_status = '已撤销', coord_status = '已减派', coord_note = ? WHERE id = ?`
      ).run(coordNote || '撤销派工', id);
      syncEngineerWeekOverDispatchStatus(existing.engineer_id, existing.week_code);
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
    const plan = buildMasterResourcePlan({ granularity, startWeek, horizon, jobRole });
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
    const trend = buildAnnualDemandActualTrend({ year, period, jobRole, seniorFilter });
    res.json(trend);
  }
);
