import { db, writeAuditLog } from './db.js';
import {
  buildDemandSupplyPlan,
  resolveProjectStageWindows,
  safeParseOverrides,
  shiftManualWeeklyOverrides,
  type DemandSupplyPlanParams,
} from './masterPlanDemand.js';
import {
  countWeekdaysBetween,
  dateToWeekCode,
  extractDispatchMonths,
  getLockedMonthForEngineerMonths,
  isValidIsoDate,
  isValidWeekCode,
  nextCode,
  normalizeWeekCode,
  syncEngineerWeekOverDispatchStatus,
  weekCodeToDateRange,
} from './helpers.js';
import { getIsoWeekDays, getLocalDateStr, getLocalDateTimeStr, KEY_ROLE_TYPES, ROLE_SERIES } from '../src/shared/domain.js';
import type { AuthPayload } from './auth.js';
import { safeExternalJsonPost, validateExternalLlmBaseUrl } from './aiAssistant.js';

export interface StageAdjustmentInput {
  projectId: number;
  stageId: number;
  newStartDate: string;
  newEndDate: string;
  deltaWeeks?: number;
}

export interface ProjectStatusChangeInput {
  projectId: number;
  targetStatus: '进行中' | '暂停' | '已终止';
}

export interface ApplyProjectStatusDecisionItem {
  projectId: number;
  targetStatus: '进行中' | '暂停' | '已终止';
  decision: '采纳' | '驳回';
  reason: string;
}

export interface PlanMetricsSummary {
  sumAbsGapRate: number;
  tightWeeks: number;
  idleWeeks: number;
  totalOtStdHours: number;
  totalHardGapHours: number;
  totalDemandHours: number;
  totalEffectiveSupplyHours: number;
}

let adviceSeq = 0;

function diffDays(a: string, b: string): number {
  const ta = new Date(`${a}T00:00:00Z`).getTime();
  const tb = new Date(`${b}T00:00:00Z`).getTime();
  return Math.round((ta - tb) / 86400000);
}

function addDaysIso(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function computePlanMetrics(plan: ReturnType<typeof buildDemandSupplyPlan>): PlanMetricsSummary {
  const buckets = plan.buckets || [];
  const sumAbsGapRate =
    Math.round(
      buckets.reduce((s: number, b: any) => s + Math.abs(Number(b.normalGapRate || 0)), 0) * 10000
    ) / 10000;
  const tightWeeks = buckets.filter((b: any) => b.tensionStatus === '紧张').length;
  const idleWeeks = buckets.filter((b: any) => b.tensionStatus === '闲置').length;
  const totalOtStdHours =
    Math.round(
      buckets.reduce(
        (s: number, b: any) => s + Number(b.satOtStdHours || 0) + Number(b.sunOtStdHours || 0),
        0
      ) * 10
    ) / 10;
  const totalHardGapHours =
    Math.round(
      buckets.reduce((s: number, b: any) => s + Number(b.remainingHardGapHours || 0), 0) * 10
    ) / 10;
  return {
    sumAbsGapRate,
    tightWeeks,
    idleWeeks,
    totalOtStdHours,
    totalHardGapHours,
    totalDemandHours: plan.summary?.totalDemandHours ?? 0,
    totalEffectiveSupplyHours: plan.summary?.totalEffectiveSupplyHours ?? 0,
  };
}

export function validateStageAdjustments(
  items: StageAdjustmentInput[],
  options?: {
    enforceTwoWeekLimit?: boolean;
    pausedOrTerminatedProjectIds?: Set<number>;
    virtualProjectStatusOverrides?: Record<number, '进行中' | '暂停' | '已终止'>;
  }
): {
  valid: boolean;
  errors: string[];
  normalizedItems: {
    projectId: number;
    projectCode: string;
    projectName: string;
    stageId: number;
    stageName: string;
    beforeStartDate: string;
    beforeEndDate: string;
    afterStartDate: string;
    afterEndDate: string;
    deltaWeeks: number;
  }[];
} {
  const errors: string[] = [];
  const normalizedItems: {
    projectId: number;
    projectCode: string;
    projectName: string;
    stageId: number;
    stageName: string;
    beforeStartDate: string;
    beforeEndDate: string;
    afterStartDate: string;
    afterEndDate: string;
    deltaWeeks: number;
  }[] = [];

  if (!Array.isArray(items) || items.length === 0) {
    return { valid: true, errors: [], normalizedItems: [] };
  }

  // Group items by projectId so we can check full-chain stage dependency order
  const byProject = new Map<number, StageAdjustmentInput[]>();
  const seenStageIds = new Set<number>();
  for (const it of items) {
    const pid = Number(it.projectId);
    const sid = Number(it.stageId);
    if (!pid || !sid) {
      errors.push('调整项缺少有效的 projectId 或 stageId');
      continue;
    }
    if (seenStageIds.has(sid)) {
      errors.push(`同一请求中存在重复调整的阶段 #${sid}，请合并后再提交`);
      continue;
    }
    seenStageIds.add(sid);
    if (!byProject.has(pid)) byProject.set(pid, []);
    byProject.get(pid)!.push(it);
  }
  const today = getLocalDateStr();

  for (const [projectId, projItems] of byProject.entries()) {
    if (options?.pausedOrTerminatedProjectIds?.has(projectId)) {
      continue;
    }
    const proj = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId) as
      | Record<string, any>
      | undefined;
    if (!proj) {
      errors.push(`项目 #${projectId} 不存在`);
      continue;
    }
    const effectiveStatus = options?.virtualProjectStatusOverrides?.[projectId] || String(proj.status);
    if (effectiveStatus !== '进行中') {
      errors.push(`违反硬约束⑤：项目「${proj.name}」状态为「${effectiveStatus}」，不可调整`);
      continue;
    }

    const stages = db
      .prepare(`SELECT * FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`)
      .all(projectId) as Record<string, any>[];
    const resolvedWindows = resolveProjectStageWindows(proj, stages);
    const winById = new Map(resolvedWindows.map((w) => [w.stageId, w]));
    const stageById = new Map(stages.map((s) => [Number(s.id), s]));

    // Effective windows after applying all proposed items for this project
    const effectiveMap = new Map<number, { startDate: string; endDate: string }>();
    for (const w of resolvedWindows) {
      effectiveMap.set(w.stageId, { startDate: w.startDate, endDate: w.endDate });
    }

    for (const it of projItems) {
      const stageId = Number(it.stageId);
      const st = stageById.get(stageId);
      const curWin = winById.get(stageId);
      if (!st || !curWin) {
        errors.push(`项目「${proj.name}」不存在阶段 #${stageId}`);
        continue;
      }
      if (st.stage_status === '已完成') {
        errors.push(
          `违反硬约束⑤：项目「${proj.name}」阶段「${st.stage_name}」已完成，不可移动历史阶段`
        );
        continue;
      }
      if (curWin.endDate < today) {
        errors.push(
          `违反硬约束⑤：项目「${proj.name}」阶段「${st.stage_name}」已于 ${curWin.endDate} 结束，不可修改历史阶段`
        );
        continue;
      }

      const nextStart = String(it.newStartDate || (it as any).afterStartDate || '').trim();
      const nextEnd = String(it.newEndDate || (it as any).afterEndDate || '').trim();
      if (!isValidIsoDate(nextStart) || !isValidIsoDate(nextEnd) || nextEnd < nextStart) {
        errors.push(`阶段「${st.stage_name}」起止日期无效：${nextStart} ~ ${nextEnd}`);
        continue;
      }

      if (curWin.startDate >= today && nextStart < today) {
        errors.push(
          `违反硬约束⑤：未来阶段「${st.stage_name}」不可调整至今天（${today}）之前的过去日期`
        );
        continue;
      }
      if (curWin.startDate < today && nextStart !== curWin.startDate) {
        errors.push(
          `违反硬约束⑤：进行中阶段「${st.stage_name}」已于 ${curWin.startDate} 开工，历史起点不可改写（仅允许调整尚未结束的结束日期）`
        );
        continue;
      }
      if (curWin.startDate < today && nextEnd < today) {
        errors.push(
          `违反硬约束⑤：进行中阶段「${st.stage_name}」结束日不可早于今天（${today}）`
        );
        continue;
      }

      // 硬约束④：阶段有效工作日数不可缩水
      const beforeWeekdays = countWeekdaysBetween(curWin.startDate, curWin.endDate);
      const afterWeekdays = countWeekdaysBetween(nextStart, nextEnd);
      if (afterWeekdays <= 0 || (beforeWeekdays > 0 && afterWeekdays < beforeWeekdays)) {
        errors.push(
          `违反硬约束④：阶段「${st.stage_name}」调整后有效工作日不能缩水（原 ${beforeWeekdays} 个工作日，调整后 ${afterWeekdays} 个工作日）`
        );
        continue;
      }

      // 硬约束③：仅 AI 自动平衡限制单次 <= 2 周 (14 天)；人工拖拽/调整不限周数
      const shiftStartDays = diffDays(nextStart, curWin.startDate);
      const shiftEndDays = diffDays(nextEnd, curWin.endDate);
      if (
        options?.enforceTwoWeekLimit &&
        (Math.abs(shiftStartDays) > 14 || Math.abs(shiftEndDays) > 14)
      ) {
        errors.push(
          `违反硬约束③：AI 建议单次调整不可超过 2 周（当前移动 ${Math.max(Math.abs(shiftStartDays), Math.abs(shiftEndDays))} 天）`
        );
        continue;
      }

      // 硬约束①：D3 交付日为硬约束，不可超越
      if (proj.plan_d3_date && isValidIsoDate(proj.plan_d3_date) && nextEnd > proj.plan_d3_date) {
        errors.push(
          `违反硬约束①：项目「${proj.name}」阶段「${st.stage_name}」结束日（${nextEnd}）超过 D3 交付日（${proj.plan_d3_date}），如需修改 D3 请回到项目计划模块`
        );
        continue;
      }

      // 不早于项目启动日（若原阶段本就在启动日之后）
      if (
        shiftStartDays < 0 &&
        proj.plan_start_date &&
        isValidIsoDate(proj.plan_start_date) &&
        nextStart < proj.plan_start_date
      ) {
        errors.push(
          `违反约束：阶段「${st.stage_name}」开始日（${nextStart}）不能早于项目启动日（${proj.plan_start_date}）`
        );
        continue;
      }

      // 硬约束⑤：不改写已派工 / 已报工历史周期（双向校验起止边界）
      const dispRange = db
        .prepare(
          `SELECT MIN(COALESCE(NULLIF(TRIM(plan_start_date), ''), due_date)) as min_d,
                  MAX(CASE WHEN TRIM(COALESCE(due_date, '')) != '' THEN due_date ELSE plan_start_date END) as max_d
           FROM dispatches
           WHERE project_id = ? AND stage_name = ? AND dispatch_status NOT IN ('已撤销', '已顺延')
             AND COALESCE(NULLIF(TRIM(plan_start_date), ''), due_date) != ''`
        )
        .get(projectId, st.stage_name) as { min_d: string | null; max_d: string | null } | undefined;
      const tsRange = db
        .prepare(
          `SELECT MIN(work_date) as min_d, MAX(work_date) as max_d
           FROM timesheets
           WHERE project_id = ? AND stage_name = ? AND status != '驳回' AND work_date != ''`
        )
        .get(projectId, st.stage_name) as { min_d: string | null; max_d: string | null } | undefined;
      const earliestDates = [dispRange?.min_d, tsRange?.min_d].filter(
        (d): d is string => Boolean(d && isValidIsoDate(d))
      );
      const latestDates = [dispRange?.max_d, tsRange?.max_d].filter(
        (d): d is string => Boolean(d && isValidIsoDate(d))
      );
      if (earliestDates.length > 0) {
        const earliest = earliestDates.sort()[0];
        if (nextStart > earliest) {
          errors.push(
            `违反硬约束⑤：阶段「${st.stage_name}」在 ${earliest} 已有已派工/已报工记录，不可将阶段起点后移覆盖历史周期`
          );
          continue;
        }
      }
      if (latestDates.length > 0) {
        const latest = latestDates.sort().reverse()[0];
        if (nextEnd < latest) {
          errors.push(
            `违反硬约束⑤：阶段「${st.stage_name}」在 ${latest} 已有已派工/已报工记录，不可将阶段终点前移遗漏历史周期`
          );
          continue;
        }
      }

      const afterMon = weekCodeToDateRange(dateToWeekCode(nextStart)).start;
      const beforeMon = weekCodeToDateRange(dateToWeekCode(curWin.startDate)).start;
      const computedDeltaWeeks = Math.round(diffDays(afterMon, beforeMon) / 7);
      effectiveMap.set(stageId, { startDate: nextStart, endDate: nextEnd });
      normalizedItems.push({
        projectId,
        projectCode: String(proj.project_code),
        projectName: String(proj.name),
        stageId,
        stageName: String(st.stage_name),
        beforeStartDate: curWin.startDate,
        beforeEndDate: curWin.endDate,
        afterStartDate: nextStart,
        afterEndDate: nextEnd,
        deltaWeeks: computedDeltaWeeks,
      });
    }

    // 硬约束②：校验全阶段前后依赖顺序与串联不重叠（只要相邻两阶段中任一被调整，严格禁止并行重叠）
    const adjustedStageIds = new Set(projItems.map((it) => Number(it.stageId)));
    for (let i = 0; i < resolvedWindows.length - 1; i++) {
      const cur = resolvedWindows[i];
      const nxt = resolvedWindows[i + 1];
      const curEff = effectiveMap.get(cur.stageId)!;
      const nxtEff = effectiveMap.get(nxt.stageId)!;
      if (curEff.startDate > nxtEff.startDate || curEff.endDate > nxtEff.endDate) {
        errors.push(
          `违反硬约束②：项目「${proj.name}」阶段「${cur.stageName}」（${curEff.startDate}~${curEff.endDate}）不能晚于后续阶段「${nxt.stageName}」（${nxtEff.startDate}~${nxtEff.endDate}）`
        );
      } else if (
        (adjustedStageIds.has(cur.stageId) || adjustedStageIds.has(nxt.stageId)) &&
        curEff.endDate >= nxtEff.startDate
      ) {
        errors.push(
          `违反硬约束②：项目「${proj.name}」阶段为串联执行，不可并行重叠（阶段「${cur.stageName}」结束日 ${curEff.endDate} 不得晚于或等于后续阶段「${nxt.stageName}」开始日 ${nxtEff.startDate}）`
        );
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    normalizedItems,
  };
}

export function validateProjectStatusChanges(changes: ProjectStatusChangeInput[]): {
  valid: boolean;
  errors: string[];
  normalizedChanges: {
    projectId: number;
    projectCode: string;
    projectName: string;
    beforeStatus: string;
    afterStatus: '进行中' | '暂停' | '已终止';
  }[];
} {
  const errors: string[] = [];
  const normalizedChanges: {
    projectId: number;
    projectCode: string;
    projectName: string;
    beforeStatus: string;
    afterStatus: '进行中' | '暂停' | '已终止';
  }[] = [];
  if (!Array.isArray(changes) || changes.length === 0) {
    return { valid: true, errors: [], normalizedChanges: [] };
  }
  const seen = new Set<number>();
  for (const ch of changes) {
    const pid = Number(ch.projectId);
    const target = String(ch.targetStatus || '') as '进行中' | '暂停' | '已终止';
    if (!pid || !['进行中', '暂停', '已终止'].includes(target)) {
      errors.push(`项目状态变更项无效（projectId=${ch.projectId}, targetStatus=${ch.targetStatus}）`);
      continue;
    }
    if (seen.has(pid)) {
      errors.push(`同一请求中存在重复的项目状态变更 #${pid}`);
      continue;
    }
    seen.add(pid);
    const proj = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(pid) as Record<string, any> | undefined;
    if (!proj) {
      errors.push(`项目 #${pid} 不存在`);
      continue;
    }
    if (['已验收', '归档', '已终止'].includes(String(proj.status))) {
      errors.push(`项目「${proj.name}」当前状态为「${proj.status}」，不可在主计划中变更状态`);
      continue;
    }
    if (String(proj.status) === target) {
      errors.push(`项目「${proj.name}」已处于「${target}」状态，无需变更`);
      continue;
    }
    normalizedChanges.push({
      projectId: pid,
      projectCode: String(proj.project_code),
      projectName: String(proj.name),
      beforeStatus: String(proj.status),
      afterStatus: target,
    });
  }
  return { valid: errors.length === 0, errors, normalizedChanges };
}

export function buildGanttProjects(
  params: DemandSupplyPlanParams,
  virtualStageOverrides: Record<number, { planStartDate: string; planEndDate: string }> = {},
  virtualProjectStatusOverrides: Record<number, '进行中' | '暂停' | '已终止'> = {}
) {
  const lifecycleWhere =
    params.lifecycle === 'formal'
      ? 'AND COALESCE(p.is_presales, 0) = 0'
      : params.lifecycle === 'presales'
      ? 'AND COALESCE(p.is_presales, 0) = 1'
      : '';
  const projectWhere = params.projectId ? 'AND p.id = ?' : '';
  const projects = db
    .prepare(
      `SELECT p.* FROM projects p
       WHERE p.status IN ('进行中', '暂停') ${lifecycleWhere} ${projectWhere}
       ORDER BY CASE p.status WHEN '进行中' THEN 0 ELSE 1 END,
                CASE p.cycle_tag WHEN '紧急' THEN 0 WHEN '标准' THEN 1 ELSE 2 END,
                p.plan_d3_date ASC, p.id ASC`
    )
    .all(...(params.projectId ? [Number(params.projectId)] : [])) as Record<string, any>[];

  return projects.map((p) => {
    const pid = Number(p.id);
    const baseStatus = String(p.status || '进行中');
    const simStatus = virtualProjectStatusOverrides[pid] || baseStatus;
    const stages = db
      .prepare(`SELECT * FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`)
      .all(p.id) as Record<string, any>[];
    const baseWins = resolveProjectStageWindows(p, stages);
    const simWins = resolveProjectStageWindows(p, stages, virtualStageOverrides);
    return {
      projectId: pid,
      projectCode: String(p.project_code),
      projectName: String(p.name),
      baseStatus,
      simStatus,
      isStatusChanged: baseStatus !== simStatus,
      customerName: String(p.customer_name || ''),
      departmentName: String(p.department_name || ''),
      productName: String(p.product_name || ''),
      customerBusiness: String(p.customer_business || ''),
      bdName: String(p.bd_name || ''),
      buName: String(p.bu_name || ''),
      isPresales: Number(p.is_presales || 0) === 1,
      cycleTag: String(p.cycle_tag || '标准'),
      importanceTag: String(p.importance_tag || '标准'),
      planStartDate: String(p.plan_start_date),
      planD3Date: String(p.plan_d3_date),
      stages: stages.map((st, idx) => {
        const bw = baseWins[idx];
        const sw = simWins[idx];
        const todayStr = getLocalDateStr();
        const isPastStage = bw.endDate < todayStr;
        const isStartedStage = bw.startDate < todayStr;
        const isLocked = st.stage_status === '已完成' || isPastStage || isStartedStage || simStatus !== '进行中';
        return {
          stageId: Number(st.id),
          stageOrder: Number(st.stage_order),
          stageName: String(st.stage_name),
          stageStatus: String(st.stage_status),
          plannedHours: Number(st.planned_hours || 0),
          baseStartDate: bw.startDate,
          baseEndDate: bw.endDate,
          simStartDate: sw.startDate,
          simEndDate: sw.endDate,
          isChanged: bw.startDate !== sw.startDate || bw.endDate !== sw.endDate,
          isLocked,
          lockedReason:
            simStatus !== '进行中'
              ? `项目已模拟${simStatus}，阶段不可单独移动`
              : st.stage_status === '已完成'
              ? '阶段已完成，不可移动'
              : isPastStage
              ? '历史阶段已结束，不可移动'
              : isStartedStage
              ? '进行中阶段已开工，历史起点不可整段平移'
              : '',
        };
      }),
    };
  });
}

export function simulateMasterPlan(
  params: DemandSupplyPlanParams,
  items: StageAdjustmentInput[],
  projectStatusChanges: ProjectStatusChangeInput[] = []
) {
  const statusVal = validateProjectStatusChanges(projectStatusChanges);
  if (!statusVal.valid) {
    return {
      valid: false,
      errors: statusVal.errors,
    };
  }
  const virtualProjectStatusOverrides: Record<number, '进行中' | '暂停' | '已终止'> = {};
  const pausedOrTerminatedIds = new Set<number>();
  for (const ch of statusVal.normalizedChanges) {
    virtualProjectStatusOverrides[ch.projectId] = ch.afterStatus;
    if (ch.afterStatus !== '进行中') {
      pausedOrTerminatedIds.add(ch.projectId);
    }
  }

  const validation = validateStageAdjustments(items, {
    enforceTwoWeekLimit: false,
    pausedOrTerminatedProjectIds: pausedOrTerminatedIds,
    virtualProjectStatusOverrides,
  });
  if (!validation.valid) {
    return {
      valid: false,
      errors: validation.errors,
    };
  }

  const virtualStageOverrides: Record<number, { planStartDate: string; planEndDate: string }> = {};
  for (const it of validation.normalizedItems) {
    virtualStageOverrides[it.stageId] = {
      planStartDate: it.afterStartDate,
      planEndDate: it.afterEndDate,
    };
  }

  const baseline = buildDemandSupplyPlan({ ...params, virtualStageOverrides: undefined, virtualProjectStatusOverrides: undefined });
  const simulated = buildDemandSupplyPlan({ ...params, virtualStageOverrides, virtualProjectStatusOverrides });
  const beforeMetrics = computePlanMetrics(baseline);
  const afterMetrics = computePlanMetrics(simulated);
  const ganttProjects = buildGanttProjects(params, virtualStageOverrides, virtualProjectStatusOverrides);

  return {
    valid: true,
    errors: [],
    items: validation.normalizedItems,
    projectStatusChanges: statusVal.normalizedChanges,
    beforeMetrics,
    afterMetrics,
    gapRateDelta: Math.round((afterMetrics.sumAbsGapRate - beforeMetrics.sumAbsGapRate) * 10000) / 10000,
    baseline,
    simulated,
    ganttProjects,
  };
}

async function generateOptionalLlmExplanation(
  ruleExplanation: string,
  contextPayload: Record<string, any>
): Promise<{ explanation: string; source: '规则引擎内置解释' | '大模型增强解释' }> {
  const cfg = db.prepare(`SELECT * FROM ai_llm_config WHERE id = 1`).get() as
    | Record<string, any>
    | undefined;
  if (!cfg || Number(cfg.enabled || 0) !== 1 || !String(cfg.api_key || '').trim()) {
    return { explanation: ruleExplanation, source: '规则引擎内置解释' };
  }

  const baseUrl = String(cfg.api_base_url || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  const rawTimeout = Number(cfg.timeout_ms ?? 15000);
  const timeoutMs = Math.min(60000, Math.max(3000, Number.isFinite(rawTimeout) ? rawTimeout : 15000));
  try {
    const urlCheck = validateExternalLlmBaseUrl(baseUrl);
    if (!urlCheck.ok) {
      return { explanation: ruleExplanation, source: '规则引擎内置解释' };
    }
    const resp = await safeExternalJsonPost(`${urlCheck.normalizedUrl}/chat/completions`, {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${String(cfg.api_key).trim()}`,
      },
      body: JSON.stringify({
        model: String(cfg.model_name || 'deepseek-chat'),
        temperature: 0.3,
        max_tokens: 500,
        messages: [
          {
            role: 'system',
            content:
              '你是制造业研发资源调度专家。请基于给定主计划供需平衡结果，用简洁清晰的中文输出一段调度决策解释与风险提示（不超过250字，禁止编造未提供的数字）。',
          },
          {
            role: 'user',
            content: JSON.stringify(contextPayload),
          },
        ],
      }),
      timeoutMs,
    });
    if (!resp.ok) {
      return { explanation: ruleExplanation, source: '规则引擎内置解释' };
    }
    const json = (await resp.json()) as any;
    const text = String(json?.choices?.[0]?.message?.content || '').trim();
    if (!text) {
      return { explanation: ruleExplanation, source: '规则引擎内置解释' };
    }
    return { explanation: text, source: '大模型增强解释' };
  } catch {
    return { explanation: ruleExplanation, source: '规则引擎内置解释' };
  }
}

export async function generateBalanceAdvice(params: DemandSupplyPlanParams) {
  const weekParams: DemandSupplyPlanParams = {
    ...params,
    granularity: 'week',
  };
  const baseline = buildDemandSupplyPlan(weekParams);
  const beforeMetrics = computePlanMetrics(baseline);

  const lifecycleWhere =
    params.lifecycle === 'formal'
      ? 'AND COALESCE(p.is_presales, 0) = 0'
      : params.lifecycle === 'presales'
      ? 'AND COALESCE(p.is_presales, 0) = 1'
      : '';
  const projectWhere = params.projectId ? 'AND p.id = ?' : '';

  // 按「长周期优先、标准重要度优先」，绝不主动挪动「紧急」项目
  const candidateProjects = db
    .prepare(
      `SELECT p.* FROM projects p
       WHERE p.status = '进行中' ${lifecycleWhere} ${projectWhere}
       ORDER BY
         CASE p.cycle_tag WHEN '长周期' THEN 0 WHEN '标准' THEN 1 ELSE 2 END,
         CASE p.importance_tag WHEN '标准' THEN 0 ELSE 1 END,
         p.plan_d3_date DESC`
    )
    .all(...(params.projectId ? [Number(params.projectId)] : [])) as Record<string, any>[];

  const chosenAdjustments = new Map<number, StageAdjustmentInput>();
  let currentOverrides: Record<number, { planStartDate: string; planEndDate: string }> = {};
  let currentPlan = baseline;
  let currentSumAbs = beforeMetrics.sumAbsGapRate;

  const projectMetaMap = new Map<number, Record<string, any>>();
  const projectStagesMap = new Map<number, Record<string, any>[]>();
  const projectBaseWinMap = new Map<number, ReturnType<typeof resolveProjectStageWindows>>();
  for (const p of candidateProjects) {
    projectMetaMap.set(Number(p.id), p);
    const stList = db
      .prepare(`SELECT * FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`)
      .all(p.id) as Record<string, any>[];
    projectStagesMap.set(Number(p.id), stList);
    projectBaseWinMap.set(Number(p.id), resolveProjectStageWindows(p, stList));
  }

  // Greedy search up to 6 stage moves that strictly reduce Σ|缺口率| (with overlap pruning)
  for (let step = 0; step < 6; step++) {
    const tightWeeks = currentPlan.buckets
      .filter((b: any) => b.tensionStatus === '紧张')
      .map((b: any) => String(b.weekCode));
    const idleWeeks = currentPlan.buckets
      .filter((b: any) => b.tensionStatus === '闲置')
      .map((b: any) => String(b.weekCode));

    if (tightWeeks.length === 0 && idleWeeks.length === 0) break;

    const tightRanges = tightWeeks.map((wc) => weekCodeToDateRange(wc));
    const idleRanges = idleWeeks.map((wc) => weekCodeToDateRange(wc));

    let bestMove: {
      items: StageAdjustmentInput[];
      newSumAbs: number;
      nextPlan: ReturnType<typeof buildDemandSupplyPlan>;
    } | null = null;
    let evalCount = 0;

    for (const p of candidateProjects) {
      if (evalCount >= 40) break;
      if (p.cycle_tag === '紧急') continue; // 保护紧急项目
      const pid = Number(p.id);
      const stages = projectStagesMap.get(pid) || [];
      const baseWins = projectBaseWinMap.get(pid) || [];
      const todayStr = getLocalDateStr();
      const totalStagePlanned = stages.reduce((s, x) => s + Math.max(0, Number(x.planned_hours || 0)), 0);
      const firstActiveIdx = stages.findIndex((x) => String(x.stage_status || '') !== '已完成');
      const explicitStageNames = new Set(
        (
          db
            .prepare(`SELECT DISTINCT stage_name FROM project_role_demands WHERE project_id = ? AND demand_hours > 0`)
            .all(pid) as { stage_name: string }[]
        ).map((r) => String(r.stage_name || ''))
      );

      for (let i = 0; i < stages.length; i++) {
        if (evalCount >= 40) break;
        const st = stages[i];
        const bw = baseWins[i];
        const hasBudgetFallback = totalStagePlanned <= 0 && i === firstActiveIdx && Number(p.budget_hours || 0) > 0;
        const hasExplicitStageDemand = explicitStageNames.has(String(st.stage_name));
        if (
          st.stage_status === '已完成' ||
          (Number(st.planned_hours || 0) <= 0 && !hasBudgetFallback && !hasExplicitStageDemand)
        ) {
          continue;
        }
        if (bw.startDate < todayStr) continue; // 已开工阶段历史起点锁定，不参与整段平移建议
        if (chosenAdjustments.has(bw.stageId)) continue;

        const overlapsTight = tightRanges.some((r) => bw.startDate <= r.end && bw.endDate >= r.start);
        const nearIdleAfter = idleRanges.some(
          (r) => addDaysIso(bw.startDate, -14) <= r.end && bw.endDate >= r.start
        );
        const shiftCandidates: number[] = [];
        if (overlapsTight) shiftCandidates.push(1, 2, -1, -2); // 紧张周支持后移或前拉 1-2 周错峰
        if (nearIdleAfter) {
          if (!shiftCandidates.includes(-1)) shiftCandidates.push(-1);
          if (!shiftCandidates.includes(-2)) shiftCandidates.push(-2);
        }
        if (shiftCandidates.length === 0) continue;

        for (const deltaW of shiftCandidates) {
          if (evalCount >= 40) break;
          const newStartDate = addDaysIso(bw.startDate, deltaW * 7);
          const newEndDate = addDaysIso(bw.endDate, deltaW * 7);
          const candidateItems: StageAdjustmentInput[] = [
            {
              projectId: pid,
              stageId: bw.stageId,
              newStartDate,
              newEndDate,
              deltaWeeks: deltaW,
            },
          ];

          // 串联顺推/前拉：若当前阶段移动后与相邻阶段重叠，连带顺推后续或前拉前序阶段
          let cascadeValid = true;
          if (deltaW > 0) {
            let prevEnd = newEndDate;
            for (let j = i + 1; j < stages.length; j++) {
              const nSt = stages[j];
              const nBw = baseWins[j];
              const curN = currentOverrides[nBw.stageId] || {
                planStartDate: nBw.startDate,
                planEndDate: nBw.endDate,
              };
              if (curN.planStartDate > prevEnd) break;
              if (nSt.stage_status === '已完成' || nBw.startDate < todayStr || chosenAdjustments.has(nBw.stageId)) {
                cascadeValid = false;
                break;
              }
              const overlapDays = diffDays(prevEnd, curN.planStartDate) + 1;
              const pushWeeks = Math.ceil(overlapDays / 7);
              if (pushWeeks > 2) {
                cascadeValid = false;
                break;
              }
              const nStart = addDaysIso(curN.planStartDate, pushWeeks * 7);
              const nEnd = addDaysIso(curN.planEndDate, pushWeeks * 7);
              candidateItems.push({
                projectId: pid,
                stageId: nBw.stageId,
                newStartDate: nStart,
                newEndDate: nEnd,
                deltaWeeks: pushWeeks,
              });
              prevEnd = nEnd;
            }
          } else if (deltaW < 0) {
            let nextStart = newStartDate;
            for (let j = i - 1; j >= 0; j--) {
              const pSt = stages[j];
              const pBw = baseWins[j];
              const curP = currentOverrides[pBw.stageId] || {
                planStartDate: pBw.startDate,
                planEndDate: pBw.endDate,
              };
              if (curP.planEndDate < nextStart) break;
              if (pSt.stage_status === '已完成' || pBw.startDate < todayStr || chosenAdjustments.has(pBw.stageId)) {
                cascadeValid = false;
                break;
              }
              const overlapDays = diffDays(curP.planEndDate, nextStart) + 1;
              const pullWeeks = Math.ceil(overlapDays / 7);
              if (pullWeeks > 2) {
                cascadeValid = false;
                break;
              }
              const pStart = addDaysIso(curP.planStartDate, -pullWeeks * 7);
              const pEnd = addDaysIso(curP.planEndDate, -pullWeeks * 7);
              candidateItems.push({
                projectId: pid,
                stageId: pBw.stageId,
                newStartDate: pStart,
                newEndDate: pEnd,
                deltaWeeks: -pullWeeks,
              });
              nextStart = pStart;
            }
          }
          if (!cascadeValid) continue;

          const trialItems = [...Array.from(chosenAdjustments.values()), ...candidateItems];
          const val = validateStageAdjustments(trialItems, { enforceTwoWeekLimit: true });
          if (!val.valid) continue;

          const trialOverrides = { ...currentOverrides };
          for (const ci of candidateItems) {
            trialOverrides[ci.stageId] = { planStartDate: ci.newStartDate, planEndDate: ci.newEndDate };
          }
          evalCount += 1;
          const trialPlan = buildDemandSupplyPlan({
            ...weekParams,
            virtualStageOverrides: trialOverrides,
          });
          const trialSumAbs = computePlanMetrics(trialPlan).sumAbsGapRate;
          if (trialSumAbs < currentSumAbs - 0.0001) {
            if (!bestMove || trialSumAbs < bestMove.newSumAbs) {
              bestMove = { items: candidateItems, newSumAbs: trialSumAbs, nextPlan: trialPlan };
            }
          }
        }
      }
    }

    if (!bestMove) break;
    for (const mi of bestMove.items) {
      chosenAdjustments.set(mi.stageId, mi);
      currentOverrides[mi.stageId] = {
        planStartDate: mi.newStartDate,
        planEndDate: mi.newEndDate,
      };
    }
    currentPlan = bestMove.nextPlan;
    currentSumAbs = bestMove.newSumAbs;
  }

  const finalItems = Array.from(chosenAdjustments.values());
  const validation = validateStageAdjustments(finalItems, { enforceTwoWeekLimit: true });
  const afterMetrics = computePlanMetrics(currentPlan);
  const ganttProjects = buildGanttProjects(weekParams, currentOverrides);

  // Build supplementary advice (key role stagger, cross-project borrow, weekend OT, outsourcing/client window)
  const supplementaryAdvice: { type: string; title: string; detail: string }[] = [];
  const tightWeekCodes = currentPlan.buckets
    .filter((b: any) => b.tensionStatus === '紧张')
    .map((b: any) => b.weekCode);
  const urgentProjects = candidateProjects
    .filter((p) => p.cycle_tag === '紧急')
    .map((p) => p.name);

  if (afterMetrics.totalOtStdHours > 0) {
    supplementaryAdvice.push({
      type: '周末加班(HR参考)',
      title: '紧张周启用周六/周日加班产能',
      detail: `平衡后仍有 ${afterMetrics.tightWeeks} 个紧张周（${tightWeekCodes.join('、')}），预计需安排周末加班标准工时 ${afterMetrics.totalOtStdHours}h，已在「周末加班参考(HR)」单列供排班准备。`,
    });
  }

  if (afterMetrics.totalHardGapHours > 0) {
    supplementaryAdvice.push({
      type: '外包与协商交付',
      title: `存在 ${afterMetrics.totalHardGapHours}h 超 56h/周 极限硬缺口`,
      detail: `已优先保护紧急项目${urgentProjects.length > 0 ? `（${urgentProjects.slice(0, 3).join('、')}）` : ''}与 D3 硬约束（重要项目仅作软优先级排序，必要时仍可参与错峰）；剩余硬缺口建议通过跨项目借调、非核心模块外包或与客户协商调整交付窗口解决。`,
    });
  }

  // Key role bottleneck notice across all 5 key role types
  const hasAnyKeyDemand = (currentPlan.buckets || []).some((b: any) => Number(b.keyRoleDemandHours || 0) > 0);
  const keyRoleToInspect = !hasAnyKeyDemand
    ? []
    : params.keyRoleType
    ? KEY_ROLE_TYPES.filter((kr) => kr === params.keyRoleType)
    : [...KEY_ROLE_TYPES];
  const tightKeyRoles: string[] = [];
  const tightKeyWeeks = new Set<string>();
  for (const kr of keyRoleToInspect) {
    const krPlan = buildDemandSupplyPlan({
      ...weekParams,
      keyRoleType: kr,
      virtualStageOverrides: currentOverrides,
    });
    const krTight = (krPlan.buckets || []).filter((b: any) => b.tensionStatus === '紧张');
    if (krTight.length > 0) {
      tightKeyRoles.push(kr);
      krTight.forEach((b: any) => tightKeyWeeks.add(String(b.weekCode)));
    }
  }
  if (tightKeyRoles.length > 0) {
    supplementaryAdvice.push({
      type: '关键岗位错峰',
      title: '关键岗位高峰提醒',
      detail: `检测到关键岗位（${tightKeyRoles.join('、')}）在 ${Array.from(tightKeyWeeks).slice(0, 4).join('、')} 负荷偏高，建议协调评审与架构设计窗口错峰。`,
    });
  }

  const moveDesc = validation.normalizedItems
    .map(
      (m) =>
        `「${m.projectName} - ${m.stageName}」${m.deltaWeeks > 0 ? `后移 ${m.deltaWeeks} 周` : `前移 ${Math.abs(m.deltaWeeks)} 周`}（${m.beforeStartDate}~${m.beforeEndDate} → ${m.afterStartDate}~${m.afterEndDate}）`
    )
    .join('；');

  const ruleExplanation =
    validation.normalizedItems.length > 0
      ? `规则引擎基于「优先挪动长周期/标准项目、严守 D3 交付日与阶段顺序」原则生成 ${validation.normalizedItems.length} 项错峰建议：${moveDesc}。调整后 Σ|缺口率| 由 ${beforeMetrics.sumAbsGapRate.toFixed(2)} 降至 ${afterMetrics.sumAbsGapRate.toFixed(2)}，紧张周由 ${beforeMetrics.tightWeeks} 周变化为 ${afterMetrics.tightWeeks} 周，周末加班标准工时由 ${beforeMetrics.totalOtStdHours}h 变化为 ${afterMetrics.totalOtStdHours}h。`
      : `当前规划期内未发现可在硬约束（不超 D3、单次 ≤2 周、不破坏阶段顺序、不改写历史周期）内进一步降低 Σ|缺口率|（${beforeMetrics.sumAbsGapRate.toFixed(2)}）的阶段挪动方案，建议结合下方补充建议（周末加班 / 借调 / 外包）处置紧张周期。`;

  const llmOut = await generateOptionalLlmExplanation(ruleExplanation, {
    beforeMetrics,
    afterMetrics,
    moves: validation.normalizedItems,
    supplementaryAdvice,
  });

  adviceSeq += 1;
  const adviceDate = getLocalDateTimeStr().replace(/[-:\s]/g, '').slice(0, 14);
  const adviceId = `ADV-${adviceDate}-${String(adviceSeq).padStart(3, '0')}`;

  return {
    adviceId,
    beforeMetrics,
    afterMetrics,
    baseline,
    simulated: currentPlan,
    proposedItems: validation.normalizedItems,
    ganttProjects,
    explanation: llmOut.explanation,
    explanationSource: llmOut.source,
    supplementaryAdvice,
  };
}

export interface ApplyAdjustmentDecisionItem {
  projectId: number;
  stageId: number;
  decision: '采纳' | '驳回' | '修改后采纳';
  afterStartDate: string;
  afterEndDate: string;
  deltaWeeks?: number;
  reason: string;
}

export function applyMasterPlanAdjustments(
  payload: {
    scenarioId?: number;
    sourceType: 'AI建议' | '手工拖拽' | '混合模拟';
    sourceRef?: string;
    items?: ApplyAdjustmentDecisionItem[];
    projectStatusChanges?: ApplyProjectStatusDecisionItem[];
    params?: DemandSupplyPlanParams;
  },
  user: AuthPayload
) {
  const items = Array.isArray(payload.items) ? payload.items : [];
  const statusChanges = Array.isArray(payload.projectStatusChanges) ? payload.projectStatusChanges : [];
  if (items.length === 0 && statusChanges.length === 0) {
    throw new Error('请至少提供一条待确认的阶段调整或项目状态变更项');
  }

  const seenApplyStageIds = new Set<number>();
  for (const it of items) {
    if (!['采纳', '驳回', '修改后采纳'].includes(String(it.decision))) {
      throw new Error(`无效的确认结论：${it.decision}`);
    }
    if (!String(it.reason || '').trim()) {
      throw new Error('请为每条调整项填写采纳或驳回理由');
    }
    const sid = Number(it.stageId);
    if (!sid || !Number(it.projectId)) {
      throw new Error('调整项缺少有效的 projectId 或 stageId');
    }
    if (seenApplyStageIds.has(sid)) {
      throw new Error(`同一回写请求中存在重复阶段 #${sid}，请合并后再提交`);
    }
    seenApplyStageIds.add(sid);
    if (it.decision === '驳回') {
      const s = String(it.afterStartDate || '').trim();
      const e = String(it.afterEndDate || '').trim();
      if ((Boolean(s) !== Boolean(e)) || (s && !isValidIsoDate(s)) || (e && !isValidIsoDate(e)) || (s && e && e < s)) {
        throw new Error(`驳回项阶段 #${sid} 携带的起止日期格式无效`);
      }
    }
  }

  const seenStatusProjIds = new Set<number>();
  for (const sc of statusChanges) {
    if (!['采纳', '驳回'].includes(String(sc.decision))) {
      throw new Error(`无效的项目状态确认结论：${sc.decision}`);
    }
    if (!String(sc.reason || '').trim()) {
      throw new Error('请为每条项目状态变更填写采纳或驳回理由');
    }
    const pid = Number(sc.projectId);
    if (!pid || !['进行中', '暂停', '已终止'].includes(String(sc.targetStatus))) {
      throw new Error('项目状态变更项参数无效');
    }
    if (seenStatusProjIds.has(pid)) {
      throw new Error(`同一回写请求中存在重复的项目状态变更 #${pid}`);
    }
    seenStatusProjIds.add(pid);
  }

  db.exec('BEGIN IMMEDIATE');
  try {
  const adoptedStatusInputs: ProjectStatusChangeInput[] = statusChanges
    .filter((s) => s.decision === '采纳')
    .map((s) => ({
      projectId: Number(s.projectId),
      targetStatus: s.targetStatus,
    }));
  const statusVal = validateProjectStatusChanges(adoptedStatusInputs);
  if (!statusVal.valid) {
    throw new Error(statusVal.errors.join('；'));
  }

  const virtualProjectStatusOverrides: Record<number, '进行中' | '暂停' | '已终止'> = {};
  const pausedOrTerminatedIds = new Set<number>();
  for (const ch of statusVal.normalizedChanges) {
    virtualProjectStatusOverrides[ch.projectId] = ch.afterStatus;
    if (ch.afterStatus !== '进行中') {
      pausedOrTerminatedIds.add(ch.projectId);
    }
  }

  const adoptedInputs: StageAdjustmentInput[] = items
    .filter((i) => i.decision === '采纳' || i.decision === '修改后采纳')
    .map((i) => ({
      projectId: Number(i.projectId),
      stageId: Number(i.stageId),
      newStartDate: String(i.afterStartDate),
      newEndDate: String(i.afterEndDate),
      deltaWeeks: i.deltaWeeks,
    }));

  for (const ad of adoptedInputs) {
    if (pausedOrTerminatedIds.has(ad.projectId)) {
      const pName =
        statusVal.normalizedChanges.find((c) => c.projectId === ad.projectId)?.projectName ||
        `#${ad.projectId}`;
      throw new Error(
        `项目「${pName}」已同步采纳暂停或终止，请先取消或驳回该项目的阶段排期调整项`
      );
    }
  }

  const validation = validateStageAdjustments(adoptedInputs, {
    enforceTwoWeekLimit: false,
    pausedOrTerminatedProjectIds: pausedOrTerminatedIds,
    virtualProjectStatusOverrides,
  });
  if (!validation.valid) {
    throw new Error(validation.errors.join('；'));
  }

  const nowStr = getLocalDateTimeStr();
  const todayDateStr = nowStr.slice(0, 10);
  let scenarioCode = '';
  let scenarioDefaultParams: DemandSupplyPlanParams = {};
  if (payload.scenarioId) {
    const sc = db
      .prepare(
        `SELECT id, scenario_code, status, params_json, items_json, project_status_changes_json
         FROM master_plan_scenarios WHERE id = ?`
      )
      .get(Number(payload.scenarioId)) as
      | {
          id: number;
          scenario_code: string;
          status: string;
          params_json: string;
          items_json: string;
          project_status_changes_json: string;
        }
      | undefined;
    if (!sc) {
      throw new Error(`候选方案 #${payload.scenarioId} 不存在`);
    }
    if (sc.status !== '草稿') {
      throw new Error(`候选方案 ${sc.scenario_code} 当前状态为「${sc.status}」，不可重复回写`);
    }
    scenarioCode = sc.scenario_code;
    try {
      const parsedP = JSON.parse(sc.params_json || '{}');
      if (parsedP && typeof parsedP === 'object') scenarioDefaultParams = parsedP;
    } catch {
      scenarioDefaultParams = {};
    }

    let savedStages: any[] = [];
    let savedStatuses: any[] = [];
    try {
      const parsedItems = JSON.parse(sc.items_json || '[]');
      if (Array.isArray(parsedItems)) savedStages = parsedItems;
    } catch {
      savedStages = [];
    }
    try {
      const parsedStatuses = JSON.parse(sc.project_status_changes_json || '[]');
      if (Array.isArray(parsedStatuses)) savedStatuses = parsedStatuses;
    } catch {
      savedStatuses = [];
    }

    const expectedStageMap = new Map<
      number,
      { afterStartDate: string; afterEndDate: string; beforeStartDate: string; beforeEndDate: string }
    >();
    for (const sItem of savedStages) {
      const sid = Number(sItem?.stageId);
      if (sid > 0) {
        expectedStageMap.set(sid, {
          afterStartDate: String(sItem.afterStartDate || sItem.newStartDate || '').trim(),
          afterEndDate: String(sItem.afterEndDate || sItem.newEndDate || '').trim(),
          beforeStartDate: String(sItem.beforeStartDate || '').trim(),
          beforeEndDate: String(sItem.beforeEndDate || '').trim(),
        });
      }
    }
    const expectedStatusMap = new Map<number, { targetStatus: string; beforeStatus: string }>();
    for (const stItem of savedStatuses) {
      const pid = Number(stItem?.projectId);
      const tgt = String(stItem?.targetStatus || stItem?.afterStatus || '').trim();
      if (pid > 0 && tgt) {
        expectedStatusMap.set(pid, {
          targetStatus: tgt,
          beforeStatus: String(stItem?.beforeStatus || '').trim(),
        });
      }
    }

    const mismatchErr = () =>
      new Error(`提交的调整项与候选方案 ${sc.scenario_code} 不一致，请重新载入该方案后再回写`);
    const staleErr = () =>
      new Error(`候选方案 ${sc.scenario_code} 对应的底层项目排期或状态在保存草稿后已发生变化，请重新载入方案确认后再回写`);

    const submittedStageIds = new Set<number>();
    for (const it of items) {
      const sid = Number(it.stageId);
      submittedStageIds.add(sid);
      const expected = expectedStageMap.get(sid);
      if (it.decision === '采纳' || it.decision === '修改后采纳') {
        if (!expected) throw mismatchErr();
        if (
          it.decision === '采纳' &&
          (String(it.afterStartDate || '').trim() !== expected.afterStartDate ||
            String(it.afterEndDate || '').trim() !== expected.afterEndDate)
        ) {
          throw mismatchErr();
        }
        if (expected.beforeStartDate && expected.beforeEndDate) {
          const curProj = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(Number(it.projectId)) as Record<string, any> | undefined;
          if (curProj) {
            const curStages = db
              .prepare(`SELECT * FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC, id ASC`)
              .all(Number(it.projectId)) as Record<string, any>[];
            const curWins = resolveProjectStageWindows(curProj, curStages);
            const curWin = curWins.find((w) => w.stageId === sid);
            if (!curWin || curWin.startDate !== expected.beforeStartDate || curWin.endDate !== expected.beforeEndDate) {
              throw staleErr();
            }
          }
        }
      }
    }
    for (const sid of expectedStageMap.keys()) {
      if (!submittedStageIds.has(sid)) throw mismatchErr();
    }

    const submittedStatusProjIds = new Set<number>();
    for (const scItem of statusChanges) {
      const pid = Number(scItem.projectId);
      submittedStatusProjIds.add(pid);
      const expectedSt = expectedStatusMap.get(pid);
      if (scItem.decision === '采纳') {
        if (!expectedSt || String(scItem.targetStatus) !== expectedSt.targetStatus) {
          throw mismatchErr();
        }
        if (expectedSt.beforeStatus) {
          const curProj = db.prepare(`SELECT status FROM projects WHERE id = ?`).get(pid) as { status: string } | undefined;
          if (!curProj || curProj.status !== expectedSt.beforeStatus) {
            throw staleErr();
          }
        }
      }
    }
    for (const pid of expectedStatusMap.keys()) {
      if (!submittedStatusProjIds.has(pid)) throw mismatchErr();
    }
  }

  const evalParams: DemandSupplyPlanParams = {
    ...scenarioDefaultParams,
    ...(payload.params && Object.keys(payload.params).length > 0 ? payload.params : {}),
    granularity: 'week',
  };
  const beforeMetric = computePlanMetrics(buildDemandSupplyPlan(evalParams)).sumAbsGapRate;
  const virtualOverrides: Record<number, { planStartDate: string; planEndDate: string }> = {};
  for (const v of validation.normalizedItems) {
    virtualOverrides[v.stageId] = {
      planStartDate: v.afterStartDate,
      planEndDate: v.afterEndDate,
    };
  }
  const afterMetric = computePlanMetrics(
    buildDemandSupplyPlan({
      ...evalParams,
      virtualStageOverrides: virtualOverrides,
      virtualProjectStatusOverrides,
    })
  ).sumAbsGapRate;

  // Snapshot all project/stage baselines BEFORE any UPDATE so before_start/end never collapse
  const projRowMap = new Map<number, Record<string, any>>();
  const stageRowMap = new Map<number, Record<string, any>>();
  const beforeWinMap = new Map<number, { startDate: string; endDate: string }>();
  const distinctProjIds = Array.from(
    new Set([
      ...items.map((i) => Number(i.projectId)),
      ...statusChanges.map((s) => Number(s.projectId)),
    ])
  );
  for (const pid of distinctProjIds) {
    const proj = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(pid) as
      | Record<string, any>
      | undefined;
    if (!proj) throw new Error(`项目 #${pid} 不存在`);
    projRowMap.set(pid, proj);
    const allStages = db
      .prepare(`SELECT * FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`)
      .all(pid) as Record<string, any>[];
    const wins = resolveProjectStageWindows(proj, allStages);
    allStages.forEach((st, idx) => {
      const sid = Number(st.id);
      stageRowMap.set(sid, st);
      if (wins[idx]) {
        beforeWinMap.set(sid, { startDate: wins[idx].startDate, endDate: wins[idx].endDate });
      }
    });
  }

  const createdOrders: any[] = [];
  const affectedWeeks = new Set<string>();
  let statusAdoptedCount = 0;
  let statusRejectedCount = 0;

  if (payload.scenarioId) {
    const scLock = db
      .prepare(`SELECT status, scenario_code FROM master_plan_scenarios WHERE id = ?`)
      .get(Number(payload.scenarioId)) as { status: string; scenario_code: string } | undefined;
    if (!scLock || scLock.status !== '草稿') {
      throw new Error(`候选方案 ${scLock?.scenario_code || `#${payload.scenarioId}`} 当前状态不可回写（可能已被并发回写）`);
    }
  }
  const updStage = db.prepare(
    `UPDATE project_stages SET plan_start_date = ?, plan_end_date = ?, manual_weekly_overrides = ? WHERE id = ? AND project_id = ?`
  );
  const updDemandDates = db.prepare(
    `UPDATE project_role_demands
     SET plan_start_date = ?, plan_end_date = ?, plan_onboard_date = ?
     WHERE project_id = ? AND stage_name = ? AND fulfill_status != '已到位'
       AND (
         plan_start_date IS NULL OR TRIM(plan_start_date) = '' OR
         plan_end_date IS NULL OR TRIM(plan_end_date) = '' OR
         (plan_start_date = ? AND plan_end_date = ?)
       )`
  );
    const insAdj = db.prepare(
      `INSERT INTO master_plan_adjustments
        (adjustment_code, scenario_id, scenario_code, source_type, source_ref,
         project_id, project_code, project_name, stage_id, stage_name,
         before_start_date, before_end_date, after_start_date, after_end_date,
         delta_weeks, change_type, before_status, after_status,
         decision, reason, before_gap_metric, after_gap_metric,
         operator_name, operator_role, applied_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const rawIt of items) {
      const pid = Number(rawIt.projectId);
      const sid = Number(rawIt.stageId);
      const proj = projRowMap.get(pid);
      const targetStage = stageRowMap.get(sid);
      const curWin = beforeWinMap.get(sid);
      if (!proj || !targetStage || !curWin || Number(targetStage.project_id) !== pid) {
        throw new Error(`项目 #${pid} 或阶段 #${sid} 不存在`);
      }
      const isAdopted = rawIt.decision === '采纳' || rawIt.decision === '修改后采纳';
      const afterStart = String(rawIt.afterStartDate || curWin.startDate).trim();
      const afterEnd = String(rawIt.afterEndDate || curWin.endDate).trim();
      const afterMon = weekCodeToDateRange(dateToWeekCode(afterStart)).start;
      const beforeMon = weekCodeToDateRange(dateToWeekCode(curWin.startDate)).start;
      const deltaW = isAdopted ? Math.round(diffDays(afterMon, beforeMon) / 7) : 0;

      if (isAdopted && !pausedOrTerminatedIds.has(pid)) {
        const baseOverrides = safeParseOverrides(targetStage.manual_weekly_overrides);
        const nextOverridesJson = JSON.stringify(shiftManualWeeklyOverrides(baseOverrides, deltaW));
        updStage.run(afterStart, afterEnd, nextOverridesJson, sid, pid);
        updDemandDates.run(afterStart, afterEnd, afterStart, pid, targetStage.stage_name, curWin.startDate, curWin.endDate);
      }

      const adjCode = nextCode('ADJ', 'master_plan_adjustments', 'adjustment_code');
      insAdj.run(
        adjCode,
        payload.scenarioId ? Number(payload.scenarioId) : null,
        scenarioCode,
        payload.sourceType,
        String(payload.sourceRef || scenarioCode || ''),
        pid,
        String(proj.project_code),
        String(proj.name),
        sid,
        String(targetStage.stage_name),
        curWin.startDate,
        curWin.endDate,
        afterStart,
        afterEnd,
        deltaW,
        '阶段排期',
        String(proj.status),
        String(proj.status),
        rawIt.decision,
        String(rawIt.reason).trim(),
        beforeMetric,
        afterMetric,
        user.displayName,
        user.role,
        nowStr
      );
      createdOrders.push({
        adjustmentCode: adjCode,
        projectName: proj.name,
        stageName: targetStage.stage_name,
        decision: rawIt.decision,
      });
    }

    for (const sc of statusChanges) {
      const pid = Number(sc.projectId);
      const proj = projRowMap.get(pid);
      if (!proj) throw new Error(`项目 #${pid} 不存在`);
      const beforeStatus = String(proj.status);
      const targetStatus = sc.targetStatus;
      const reasonClean = String(sc.reason).trim();

      if (sc.decision === '采纳') {
        statusAdoptedCount++;
        const newNotes = [proj.notes, `[主计划${targetStatus} ${todayDateStr}] ${reasonClean}`]
          .filter(Boolean)
          .join('\n');

        if (targetStatus === '暂停') {
          db.prepare(
            `UPDATE projects SET status = '暂停', is_open_pool = 0, notes = ? WHERE id = ?`
          ).run(newNotes, pid);
          db.prepare(
            `UPDATE project_claims
             SET status = '已拒绝', reviewer_name = ?, review_comment = '主计划暂停项目自动关闭开放池认领', reviewed_at = ?
             WHERE project_id = ? AND status = '待确认'`
          ).run(user.displayName, getLocalDateTimeStr(), pid);
        } else if (targetStatus === '进行中') {
          db.prepare(`UPDATE projects SET status = '进行中', notes = ? WHERE id = ?`).run(
            newNotes,
            pid
          );
          db.prepare(
            `UPDATE project_stages SET entered_at = ? WHERE project_id = ? AND stage_name = ? AND stage_status = '进行中'`
          ).run(todayDateStr, pid, proj.current_stage);
        } else if (targetStatus === '已终止') {
          // 若存在跨越已锁月份的待审批报工，拒绝直接终止项目（防止锁月+终态双锁导致次月月结死锁）
          const pendingMpTs = db
            .prepare(`SELECT id, engineer_id, work_date, report_cycle_type, week_code FROM timesheets WHERE project_id = ? AND status = '待审'`)
            .all(pid) as { id: number; engineer_id: number; work_date: string; report_cycle_type?: string; week_code?: string }[];
          for (const pts of pendingMpTs) {
            const tsMonths =
              String(pts.report_cycle_type || '每日报工') === '每周报工' && isValidWeekCode(normalizeWeekCode(pts.week_code || ''))
                ? Array.from(new Set(getIsoWeekDays(normalizeWeekCode(pts.week_code || '')).slice(0, 5).map((d) => d.slice(0, 7))))
                : [String(pts.work_date || '').trim().slice(0, 7)].filter((m) => /^\d{4}-\d{2}$/.test(m));
            if (getLockedMonthForEngineerMonths(pts.engineer_id, tsMonths, user.role)) {
              throw new Error(`项目「${proj.name}」存在涉及已锁月份的待审批报工单，请先处理后再终止项目`);
            }
          }
          for (const pts of pendingMpTs) {
            db.prepare(`UPDATE timesheets SET status = '驳回', reject_reason = ? WHERE id = ?`).run(
              `主计划中止自动驳回：${reasonClean}`,
              pts.id
            );
          }

          const allNonRevokedDispatches = db
            .prepare(
              `SELECT * FROM dispatches
               WHERE project_id = ? AND dispatch_status != '已撤销'`
            )
            .all(pid) as Record<string, any>[];

          for (const disp of allNonRevokedDispatches) {
            if (getLockedMonthForEngineerMonths(disp.engineer_id, extractDispatchMonths(disp), user.role)) {
              continue;
            }
            if (!['已完成', '已撤销', '已顺延'].includes(disp.dispatch_status)) {
              const repAgg = db
                .prepare(
                  `SELECT COALESCE(SUM(hours), 0) as cum
                   FROM timesheets
                   WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status != '驳回'`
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
                  `主计划中止自动收口已报工时 ${cumReported}h`,
                  `主计划中止收口：${reasonClean}`,
                  disp.id
                );
              } else {
                db.prepare(
                  `UPDATE dispatches
                   SET dispatch_status = '已撤销', coord_status = '无需协调',
                       coord_note = '主计划中止自动撤销', revision_flag = '异常修订', revision_reason = ?
                   WHERE id = ?`
                ).run(`主计划中止撤销：${reasonClean}`, disp.id);
              }
            } else if (disp.dispatch_status === '已完成' && Number(disp.is_auto_settled || 0) === 1) {
              const rAgg = db
                .prepare(
                  `SELECT COALESCE(SUM(CASE WHEN status != '驳回' THEN hours ELSE 0 END), 0) as cum
                   FROM timesheets
                   WHERE dispatch_id = ? AND work_category = '项目有效工时'`
                )
                .get(disp.id) as { cum: number };
              const remCum = Number((rAgg?.cum || 0).toFixed(2));
              if (remCum === 0) {
                db.prepare(
                  `UPDATE dispatches SET dispatch_status = '已撤销', coord_note = '主计划中止驳回待审后自动撤销' WHERE id = ?`
                ).run(disp.id);
              } else if (remCum > 0 && remCum < Number(disp.dispatch_hours || 0) - 1e-6) {
                db.prepare(`UPDATE dispatches SET dispatch_hours = ? WHERE id = ?`).run(remCum, disp.id);
              }
            }
            affectedWeeks.add(`${disp.engineer_id}:${String(disp.week_code || '').trim().toUpperCase()}`);
          }

          db.prepare(
            `UPDATE project_members
             SET member_status = '已退出', exit_date = ?, change_reason = ?
             WHERE project_id = ? AND member_status = '在组'`
          ).run(todayDateStr, `主计划中止自动退出：${reasonClean}`, pid);

          db.prepare(
            `UPDATE project_claims SET status = '已拒绝' WHERE project_id = ? AND status = '待确认'`
          ).run(pid);

          db.prepare(
            `UPDATE borrow_requests SET status = '驳回', approval_comment = ? WHERE to_project_id = ? AND status = '待批'`
          ).run(`主计划中止自动驳回：${reasonClean}`, pid);

          db.prepare(
            `UPDATE borrow_requests
             SET status = '已归还',
                 actual_return_date = ?,
                 approval_comment = CASE WHEN approval_comment != '' THEN approval_comment || '；主计划中止自动归还' ELSE '主计划中止自动归还' END
             WHERE to_project_id = ? AND status = '通过'`
          ).run(todayDateStr, pid);

          db.prepare(
            `UPDATE projects SET status = '已终止', is_open_pool = 0, core_borrowed = 0, notes = ? WHERE id = ?`
          ).run(newNotes, pid);
        }
      } else {
        statusRejectedCount++;
      }

      const adjCode = nextCode('ADJ', 'master_plan_adjustments', 'adjustment_code');
      insAdj.run(
        adjCode,
        payload.scenarioId ? Number(payload.scenarioId) : null,
        scenarioCode,
        payload.sourceType,
        String(payload.sourceRef || scenarioCode || ''),
        pid,
        String(proj.project_code),
        String(proj.name),
        0,
        '整项目状态',
        '',
        '',
        '',
        '',
        0,
        '项目状态',
        beforeStatus,
        sc.decision === '采纳' ? targetStatus : beforeStatus,
        sc.decision,
        reasonClean,
        beforeMetric,
        afterMetric,
        user.displayName,
        user.role,
        nowStr
      );
      createdOrders.push({
        adjustmentCode: adjCode,
        projectName: proj.name,
        stageName: `整项目状态 (${beforeStatus}→${targetStatus})`,
        decision: sc.decision,
      });
    }

    if (payload.scenarioId) {
      const totalItems = items.length + statusChanges.length;
      const adoptedCnt =
        items.filter((i) => i.decision !== '驳回').length + statusAdoptedCount;
      const nextStatus =
        adoptedCnt === totalItems ? '已回写' : adoptedCnt > 0 ? '部分回写' : '已作废';
      const updSc = db
        .prepare(
          `UPDATE master_plan_scenarios
           SET status = ?, applied_by = ?, applied_at = ?, updated_at = datetime('now', 'localtime')
           WHERE id = ? AND status = '草稿'`
        )
        .run(nextStatus, user.displayName, nowStr, Number(payload.scenarioId));
      if (updSc.changes !== 1) {
        throw new Error(`候选方案 ${scenarioCode || `#${payload.scenarioId}`} 状态已变更，请刷新后重试`);
      }
    }

    writeAuditLog({
      module: '主计划调整回写',
      action: '确认回写主计划',
      targetCode: scenarioCode || createdOrders[0]?.adjustmentCode || 'MP-APPLY',
      detail: `回写主计划（阶段采纳 ${adoptedInputs.length} 项 / 驳回 ${items.length - adoptedInputs.length} 项；状态变更采纳 ${statusAdoptedCount} 项 / 驳回 ${statusRejectedCount} 项），Σ|缺口率| ${beforeMetric.toFixed(2)} → ${afterMetric.toFixed(2)}`,
      operatorName: user.displayName,
      operatorRole: user.role,
    });

    db.exec('COMMIT');

    for (const key of affectedWeeks) {
      const [engIdStr, weekCode] = key.split(':');
      const engIdNum = Number(engIdStr);
      if (engIdNum > 0 && weekCode && /^\d{4}-W\d{2}$/.test(weekCode)) {
        try {
          syncEngineerWeekOverDispatchStatus(engIdNum, weekCode);
        } catch {
          // post-commit best-effort sync
        }
      }
    }

    return {
      ok: true,
      adoptedCount: adoptedInputs.length + statusAdoptedCount,
      rejectedCount: items.length - adoptedInputs.length + statusRejectedCount,
      statusAdoptedCount,
      beforeGapMetric: beforeMetric,
      afterGapMetric: afterMetric,
      orders: createdOrders,
    };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }
}
