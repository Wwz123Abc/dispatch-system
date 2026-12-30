import { db } from './db.js';
import {
  dateToWeekCode,
  getLevelBenchmark,
  isValidIsoDate,
  isValidWeekCode,
  normalizeWeekCode,
  weekCodeToDateRange,
} from './helpers.js';
import {
  EXP_LEVEL_ORDER,
  getCurrentWeekCode,
  getIsoWeekDays,
  getWeekMonthOverlapRatio,
  normalizeExpLevel,
  type ExpLevel,
} from '../src/shared/domain.js';

export interface MasterPlanParams {
  granularity?: 'week' | 'month';
  startWeek?: string;
  horizon?: number;
  jobRole?: string;
  lifecycle?: 'all' | 'formal' | 'presales';
}

const EXP_RANK = EXP_LEVEL_ORDER;

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function addMonths(monthCode: string, offset: number): string {
  const [y, m] = monthCode.split('-').map(Number);
  const d = new Date(Date.UTC(y, (m || 1) - 1 + offset, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function buildMasterResourcePlan(params: MasterPlanParams) {
  const granularity: 'week' | 'month' = params.granularity === 'month' ? 'month' : 'week';
  const baseWeek = params.startWeek?.trim() || getCurrentWeekCode();
  const baseMonday = weekCodeToDateRange(baseWeek).start;
  const filterRole = params.jobRole?.trim() || '';
  const lifecycle: 'all' | 'formal' | 'presales' =
    params.lifecycle === 'formal' || params.lifecycle === 'presales' ? params.lifecycle : 'all';

  const horizon =
    granularity === 'week'
      ? Math.max(1, Math.min(24, Number(params.horizon || 4)))
      : Math.max(1, Math.min(12, Number(params.horizon || 3)));

  // 生成周次时间槽；月视图下覆盖对应月份范围内的全部周次，再按工作日比例聚合
  let weekBuckets: string[] = [];
  let monthBuckets: string[] = [];

  if (granularity === 'week') {
    for (let i = 0; i < horizon; i++) {
      weekBuckets.push(dateToWeekCode(addDays(baseMonday, i * 7)));
    }
  } else {
    const startMonth = addDays(baseMonday, 3).slice(0, 7);
    for (let i = 0; i < horizon; i++) {
      monthBuckets.push(addMonths(startMonth, i));
    }
    const endMonth = monthBuckets[monthBuckets.length - 1];
    let cursor = weekCodeToDateRange(dateToWeekCode(`${startMonth}-01`)).start;
    for (let i = 0; i < 64; i++) {
      const wc = dateToWeekCode(cursor);
      const mon = weekCodeToDateRange(wc).start.slice(0, 7);
      if (mon > endMonth) break;
      if (monthBuckets.some((mb) => getWeekMonthOverlapRatio(wc, mb) > 0) && !weekBuckets.includes(wc)) {
        weekBuckets.push(wc);
      }
      cursor = addDays(cursor, 7);
    }
    if (weekBuckets.length === 0) {
      weekBuckets = [baseWeek];
    }
  }

  const weekToBucket = (wc: string): string => {
    if (granularity === 'week') return wc;
    const matched = monthBuckets.find((mb) => getBucketWeight(wc, mb) > 0);
    return matched || weekCodeToDateRange(wc).start.slice(0, 7);
  };
  const getBucketWeight = (wc: string, bucket: string): number => {
    if (granularity === 'week') return wc === bucket ? 1 : 0;
    return getWeekMonthOverlapRatio(wc, bucket);
  };
  const getScopeWeight = (wc: string): number => {
    if (granularity === 'week') return weekBuckets.includes(wc) ? 1 : 0;
    return monthBuckets.reduce((sum, mb) => sum + getBucketWeight(wc, mb), 0);
  };
  const buckets = granularity === 'week' ? weekBuckets : monthBuckets;

  // 1. 读取所有「进行中」项目（按计划 D3 交付日升序：越紧急越优先）
  const lifecycleWhere =
    lifecycle === 'formal'
      ? 'AND COALESCE(p.is_presales, 0) = 0'
      : lifecycle === 'presales'
      ? 'AND COALESCE(p.is_presales, 0) = 1'
      : '';
  const activeProjects = db
    .prepare(
      `SELECT p.*, e.job_role as lead_job_role, e.exp_level as lead_exp_level
       FROM projects p
       LEFT JOIN engineers e ON e.id = p.lead_engineer_id
       WHERE p.status = '进行中' ${lifecycleWhere}
       ORDER BY p.plan_d3_date ASC, p.id ASC`
    )
    .all() as Record<string, any>[];

  // 2. 读取已批准的跨业务 Core 借用单
  const approvedBorrows = new Set<string>();
  const brwRows = db
    .prepare(`SELECT engineer_id, to_project_id FROM borrow_requests WHERE status = '通过'`)
    .all() as { engineer_id: number; to_project_id: number }[];
  for (const b of brwRows) {
    approvedBorrows.add(`${b.engineer_id}:${b.to_project_id}`);
  }

  // 3. 计算每个进行中项目在各周的需求切片
  interface WeeklyDemandSlice {
    projectId: number;
    projectCode: string;
    projectName: string;
    isPresales: boolean;
    customerBusiness: string;
    planD3Date: string;
    isOpenPool: number;
    weekCode: string;
    jobRole: string;
    expLevel: string;
    hours: number;
    isUrgent: boolean;
    isFallback: boolean;
  }

  const weeklySlices: WeeklyDemandSlice[] = [];

  for (const proj of activeProjects) {
    const completedStages = new Set(
      (
        db
          .prepare(`SELECT stage_name FROM project_stages WHERE project_id = ? AND stage_status = '已完成'`)
          .all(proj.id) as { stage_name: string }[]
      ).map((s) => String(s.stage_name || '').trim())
    );
    const demands = (
      db
        .prepare(`SELECT * FROM project_role_demands WHERE project_id = ? ORDER BY id ASC`)
        .all(proj.id) as Record<string, any>[]
    ).filter((d) => {
      const stName = String(d.stage_name || '').trim();
      return !stName || stName === '全周期' || !completedStages.has(stName);
    });

    const hasFullCycleDemands = demands.some((d) => {
      const stName = String(d.stage_name || '').trim();
      return !stName || stName === '全周期';
    });
    const completedStagesArr = Array.from(completedStages);
    const dispStageFilter =
      !hasFullCycleDemands && completedStagesArr.length > 0
        ? `AND COALESCE(NULLIF(TRIM(d.stage_name), ''), '') NOT IN (${completedStagesArr.map(() => '?').join(',')})`
        : '';
    const tsStageFilter =
      !hasFullCycleDemands && completedStagesArr.length > 0
        ? `AND COALESCE(NULLIF(TRIM(t.stage_name), ''), '') NOT IN (${completedStagesArr.map(() => '?').join(',')})`
        : '';

    // 按 (岗位, 等级) 统计已承诺工时（取派工工时与已通过报工的较大值，再加上无派工关联的已通过报工，避免已派工未报工被重复排班）
    const committedByRoleLevelRows = db
      .prepare(
        `SELECT d.job_role, COALESCE(e.exp_level, '工程师') as exp_level,
                COALESCE(SUM(MAX(d.dispatch_hours, COALESCE((
                  SELECT SUM(t.hours) FROM timesheets t
                  WHERE t.dispatch_id = d.id AND t.status = '通过' AND t.work_category = '项目有效工时'
                ), 0))), 0) as sum_h
         FROM dispatches d
         LEFT JOIN engineers e ON e.id = d.engineer_id
         WHERE d.project_id = ? AND d.dispatch_status NOT IN ('已撤销', '已顺延') ${dispStageFilter}
         GROUP BY d.job_role, COALESCE(e.exp_level, '工程师')`
      )
      .all(proj.id, ...(!hasFullCycleDemands ? completedStagesArr : [])) as { job_role: string; exp_level: string; sum_h: number }[];
    const unlinkedRepRows = db
      .prepare(
        `SELECT e.job_role, e.exp_level, COALESCE(SUM(t.hours), 0) as sum_h
         FROM timesheets t
         JOIN engineers e ON e.id = t.engineer_id
         WHERE t.project_id = ? AND t.dispatch_id IS NULL AND t.status = '通过' AND t.work_category = '项目有效工时' ${tsStageFilter}
         GROUP BY e.job_role, e.exp_level`
      )
      .all(proj.id, ...(!hasFullCycleDemands ? completedStagesArr : [])) as { job_role: string; exp_level: string; sum_h: number }[];
    const remainingByRoleLevel: Record<string, number> = {};
    let totalReportedAll = 0;
    for (const r of [...committedByRoleLevelRows, ...unlinkedRepRows]) {
      const h = Number(r.sum_h || 0);
      const normLvl = normalizeExpLevel(r.exp_level) || '工程师';
      const key = `${r.job_role}|${normLvl}`;
      remainingByRoleLevel[key] = Number(((remainingByRoleLevel[key] || 0) + h).toFixed(2));
      totalReportedAll += h;
    }

    const rawStart = String(proj.plan_start_date || '').slice(0, 10);
    const startWeek = isValidIsoDate(rawStart) ? dateToWeekCode(rawStart) : weekBuckets[0];
    const rawD3 = String(proj.plan_d3_date || '').slice(0, 10);
    const d3Week = isValidIsoDate(rawD3) ? dateToWeekCode(rawD3) : weekBuckets[weekBuckets.length - 1];
    const isUrgent = d3Week < weekBuckets[0];
    if (startWeek > weekBuckets[weekBuckets.length - 1]) {
      continue;
    }
    const spanStartWeek = startWeek > weekBuckets[0] ? startWeek : weekBuckets[0];
    const fullRemainingWeeks: string[] = [];
    if (isUrgent || d3Week < spanStartWeek) {
      fullRemainingWeeks.push(weekBuckets[0]);
    } else {
      let curMon = weekCodeToDateRange(spanStartWeek).start;
      for (let g = 0; g < 160; g++) {
        const wc = dateToWeekCode(curMon);
        fullRemainingWeeks.push(wc);
        if (wc >= d3Week) break;
        curMon = addDays(curMon, 7);
      }
    }
    const weekBucketSet = new Set(weekBuckets);

    const pushSpreadSlices = (jobRole: string, expLevel: string, remainH: number, isFallback: boolean) => {
      if (remainH <= 0.01) return;
      if (filterRole && jobRole !== filterRole) return;
      const normLvl = normalizeExpLevel(expLevel) || '工程师';
      const perWeek = Number((remainH / fullRemainingWeeks.length).toFixed(2));
      fullRemainingWeeks.forEach((wc, idx) => {
        if (!weekBucketSet.has(wc)) return;
        const h =
          idx === fullRemainingWeeks.length - 1
            ? Number(Math.max(0, remainH - perWeek * (fullRemainingWeeks.length - 1)).toFixed(2))
            : perWeek;
        if (h > 0) {
          weeklySlices.push({
            projectId: proj.id,
            projectCode: proj.project_code,
            projectName: proj.name,
            isPresales: Number(proj.is_presales || 0) === 1,
            customerBusiness: proj.customer_business || '',
            planD3Date: proj.plan_d3_date || '',
            isOpenPool: Number(proj.is_open_pool || 0),
            weekCode: wc,
            jobRole,
            expLevel: normLvl,
            hours: h,
            isUrgent,
            isFallback,
          });
        }
      });
    };

    if (demands.length > 0) {
      // 确定性排序：同岗位内优先抵扣高等级需求（专家 > 高级 > 中级 > 初级），再按 id 升序
      const sortedDemands = [...demands].sort((a, b) => {
        const roleCmp = String(a.job_role).localeCompare(String(b.job_role));
        if (roleCmp !== 0) return roleCmp;
        const rankCmp =
          (EXP_RANK[normalizeExpLevel(b.exp_level) || '工程师'] || 0) -
          (EXP_RANK[normalizeExpLevel(a.exp_level) || '工程师'] || 0);
        if (rankCmp !== 0) return rankCmp;
        return Number(a.id) - Number(b.id);
      });
      const remainPerDemand = sortedDemands.map((d) => Number(d.demand_hours || 0));

      // Pass 1: 同 (岗位, 等级) 精确抵扣
      sortedDemands.forEach((dem, idx) => {
        const normLvl = normalizeExpLevel(dem.exp_level) || '工程师';
        const key = `${dem.job_role}|${normLvl}`;
        const avail = remainingByRoleLevel[key] || 0;
        const used = Math.min(remainPerDemand[idx], avail);
        remainingByRoleLevel[key] = Number((avail - used).toFixed(2));
        remainPerDemand[idx] = Number((remainPerDemand[idx] - used).toFixed(2));
      });

      // Pass 2: 同岗位内仅允许高职级/同职级富余工时向下兼容抵扣，严禁低配充数
      const remainingByRoleEntries: Record<string, { level: string; rank: number; avail: number }[]> = {};
      for (const [k, v] of Object.entries(remainingByRoleLevel)) {
        if (v <= 0) continue;
        const [role, lvl] = k.split('|');
        const normLvl = normalizeExpLevel(lvl) || '工程师';
        if (!remainingByRoleEntries[role]) remainingByRoleEntries[role] = [];
        remainingByRoleEntries[role].push({
          level: normLvl,
          rank: EXP_RANK[normLvl] || 0,
          avail: v,
        });
      }
      // 按等级从低到高排序，刚好达标等级优先消耗，保留最高等级产能
      for (const arr of Object.values(remainingByRoleEntries)) {
        arr.sort((a, b) => a.rank - b.rank);
      }
      sortedDemands.forEach((dem, idx) => {
        const normLvl = normalizeExpLevel(dem.exp_level) || '工程师';
        let rem = remainPerDemand[idx];
        if (rem <= 0) {
          pushSpreadSlices(dem.job_role, normLvl, 0, false);
          return;
        }
        const reqRank = EXP_RANK[normLvl] || 0;
        const pool = remainingByRoleEntries[dem.job_role] || [];
        for (const slot of pool) {
          if (rem <= 0) break;
          if (slot.rank < reqRank || slot.avail <= 0) continue;
          const used = Math.min(rem, slot.avail);
          slot.avail = Number((slot.avail - used).toFixed(2));
          rem = Number((rem - used).toFixed(2));
        }
        const finalRemain = Number(Math.max(0, rem).toFixed(2));
        pushSpreadSlices(dem.job_role, dem.exp_level, finalRemain, false);
      });
    } else {
      const fallbackRole = proj.lead_job_role || '机械';
      const fallbackLevel = proj.lead_exp_level || '工程师';
      const remainH = Number(Math.max(0, Number(proj.budget_hours || 0) - totalReportedAll).toFixed(2));
      pushSpreadSlices(fallbackRole, fallbackLevel, remainH, true);
    }
  }

  // 4. 读取工程师并构建每周可用产能 & 已有正式派工
  const engineers = db
    .prepare(
      `SELECT * FROM engineers
       WHERE COALESCE(is_active, 1) = 1
       ${filterRole ? 'AND job_role = ?' : ''}
       ORDER BY CASE WHEN resource_type = 'CORE' THEN 0 ELSE 1 END, id ASC`
    )
    .all(...(filterRole ? [filterRole] : [])) as Record<string, any>[];

  interface EngWeekState {
    capacityHours: number;
    existingDispatchedHours: number;
    existingProjects: { projectCode: string; projectName: string; isPresales: boolean; hours: number }[];
    remainingCapacity: number;
    plannedAllocations: {
      projectId: number;
      projectCode: string;
      projectName: string;
      isPresales: boolean;
      hours: number;
      isOverqualified: boolean;
      isUrgent: boolean;
    }[];
  }

  const engWeekMap: Record<string, EngWeekState> = {};

  const weekPersonAdjs = db
    .prepare(`SELECT period_key, engineer_id, change_type, delta_base_hours FROM future_supply_adjustments WHERE scope_type = 'week_person'`)
    .all() as { period_key: string; engineer_id: number; change_type: string; delta_base_hours: number }[];

  for (const eng of engineers) {
    const normEngLvl = (normalizeExpLevel(eng.exp_level) || '工程师') as ExpLevel;
    const bench = getLevelBenchmark(normEngLvl);
    for (const wc of weekBuckets) {
      let weeklyCap = 0;
      if (eng.status !== '休假') {
        const personAdjs = weekPersonAdjs.filter(
          (a) => normalizeWeekCode(a.period_key) === wc && Number(a.engineer_id) === Number(eng.id)
        );
        if (!personAdjs.some((a) => a.change_type === '调出')) {
          const adjLeave = personAdjs
            .filter((a) => a.change_type === '请假')
            .reduce((s, a) => s + Math.max(0, Number(a.delta_base_hours || 0)), 0);
          const q = db
            .prepare(`SELECT * FROM weekly_quotas WHERE engineer_id = ? AND UPPER(TRIM(week_code)) = ?`)
            .get(eng.id, wc) as Record<string, any> | undefined;
          if (q) {
            const sat = q.sat_overtime_status === '已批准' ? Number(q.sat_overtime_hours || 0) : 0;
            const sun = q.sun_overtime_status === '已批准' ? Number(q.sun_overtime_hours || 0) : 0;
            const dedupedLeave = Math.max(Number(q.leave_hours || 0), adjLeave);
            const base = Math.max(0, Number(q.weekday_hours ?? 40) - dedupedLeave + sat + sun);
            weeklyCap = Number((base * bench.targetUtilization).toFixed(2));
          } else {
            const base = Math.max(0, 40 - adjLeave);
            weeklyCap = Number((base * bench.targetUtilization).toFixed(2));
          }
        }
      }

      const dispRows = db
        .prepare(
          `SELECT
             CASE
               WHEN p.status IN ('已终止', '归档') THEN COALESCE(ts_ok.approved_h, 0)
               ELSE d.dispatch_hours
             END as dispatch_hours,
             p.project_code, p.name as project_name, p.is_presales
           FROM dispatches d
           JOIN projects p ON p.id = d.project_id
           LEFT JOIN (
             SELECT dispatch_id, SUM(hours) as approved_h
             FROM timesheets
             WHERE work_category = '项目有效工时' AND status = '通过'
             GROUP BY dispatch_id
           ) ts_ok ON ts_ok.dispatch_id = d.id
           WHERE d.engineer_id = ? AND UPPER(TRIM(d.week_code)) = ?
             AND d.dispatch_status NOT IN ('已撤销', '已顺延')
             AND (
               p.status NOT IN ('已终止', '归档')
               OR COALESCE(ts_ok.approved_h, 0) > 0
             )`
        )
        .all(eng.id, wc) as { dispatch_hours: number; project_code: string; project_name: string; is_presales: number }[];

      const existingSum = Number(
        dispRows.reduce((s, r) => s + Number(r.dispatch_hours || 0), 0).toFixed(2)
      );
      engWeekMap[`${eng.id}:${wc}`] = {
        capacityHours: weeklyCap,
        existingDispatchedHours: existingSum,
        existingProjects: dispRows.map((r) => ({
          projectCode: r.project_code,
          projectName: r.project_name,
          isPresales: Number(r.is_presales || 0) === 1,
          hours: Number(r.dispatch_hours || 0),
        })),
        remainingCapacity: Number(Math.max(0, weeklyCap - existingSum).toFixed(2)),
        plannedAllocations: [],
      };
    }
  }

  // 5. 四级优先级匹配引擎（逐周分配）
  interface AllocationRecord {
    bucket: string;
    weekCode: string;
    projectId: number;
    projectCode: string;
    projectName: string;
    isPresales: boolean;
    planD3Date: string;
    jobRole: string;
    reqExpLevel: string;
    engineerId: number;
    engineerName: string;
    resourceType: string;
    hours: number;
    isOverqualified: boolean;
    isUrgent: boolean;
  }

  interface GapRecord {
    bucket: string;
    weekCode: string;
    projectId: number;
    projectCode: string;
    projectName: string;
    isPresales: boolean;
    planD3Date: string;
    jobRole: string;
    expLevel: string;
    gapHours: number;
    isUrgent: boolean;
    suggestion: string;
  }

  const allocations: AllocationRecord[] = [];
  const gaps: GapRecord[] = [];
  let overqualifiedCount = 0;

  for (const slice of weeklySlices) {
    let needed = slice.hours;
    const reqRank = EXP_RANK[normalizeExpLevel(slice.expLevel) || '工程师'] || 2;

    const candidates = engineers
      .filter((e) => {
        if (e.job_role !== slice.jobRole || e.status === '休假') return false;
        const st = engWeekMap[`${e.id}:${slice.weekCode}`];
        if (!st || st.remainingCapacity <= 0.01) return false;
        const engRank = EXP_RANK[normalizeExpLevel(e.exp_level) || '工程师'] || 2;
        if (engRank < reqRank) return false; // 不低配充数
        if (e.resource_type === 'CORE') {
          const sameBiz = String(e.home_business || '').trim() === slice.customerBusiness.trim();
          if (!sameBiz && !approvedBorrows.has(`${e.id}:${slice.projectId}`)) {
            return false; // 严格遵守 F01：未批跨业务 Core 不自动排班
          }
        }
        return true;
      })
      .sort((a, b) => {
        const aSameCore =
          a.resource_type === 'CORE' &&
          String(a.home_business || '').trim() === slice.customerBusiness.trim()
            ? 0
            : 1;
        const bSameCore =
          b.resource_type === 'CORE' &&
          String(b.home_business || '').trim() === slice.customerBusiness.trim()
            ? 0
            : 1;
        if (aSameCore !== bSameCore) return aSameCore - bSameCore;

        const aRankDiff = (EXP_RANK[normalizeExpLevel(a.exp_level) || '工程师'] || 2) - reqRank;
        const bRankDiff = (EXP_RANK[normalizeExpLevel(b.exp_level) || '工程师'] || 2) - reqRank;
        if (aRankDiff !== bRankDiff) return aRankDiff - bRankDiff;

        const aCap = engWeekMap[`${a.id}:${slice.weekCode}`].remainingCapacity;
        const bCap = engWeekMap[`${b.id}:${slice.weekCode}`].remainingCapacity;
        return bCap - aCap;
      });

    for (const cand of candidates) {
      if (needed <= 0.01) break;
      const st = engWeekMap[`${cand.id}:${slice.weekCode}`];
      const take = Number(Math.min(needed, st.remainingCapacity).toFixed(2));
      if (take <= 0) continue;
      const isOverqualified = (EXP_RANK[normalizeExpLevel(cand.exp_level) || '工程师'] || 2) > reqRank;
      if (isOverqualified) overqualifiedCount++;

      st.remainingCapacity = Number((st.remainingCapacity - take).toFixed(2));
      st.plannedAllocations.push({
        projectId: slice.projectId,
        projectCode: slice.projectCode,
        projectName: slice.projectName,
        isPresales: slice.isPresales,
        hours: take,
        isOverqualified,
        isUrgent: slice.isUrgent,
      });

      allocations.push({
        bucket: weekToBucket(slice.weekCode),
        weekCode: slice.weekCode,
        projectId: slice.projectId,
        projectCode: slice.projectCode,
        projectName: slice.projectName,
        isPresales: slice.isPresales,
        planD3Date: slice.planD3Date,
        jobRole: slice.jobRole,
        reqExpLevel: slice.expLevel,
        engineerId: cand.id,
        engineerName: cand.name,
        resourceType: cand.resource_type,
        hours: take,
        isOverqualified,
        isUrgent: slice.isUrgent,
      });

      needed = Number((needed - take).toFixed(2));
    }

    if (needed > 0.05) {
      const borrowableCore = engineers.filter((e) => {
        if (e.job_role !== slice.jobRole || e.resource_type !== 'CORE') return false;
        const sameBiz = String(e.home_business || '').trim() === slice.customerBusiness.trim();
        if (sameBiz) return false;
        const st = engWeekMap[`${e.id}:${slice.weekCode}`];
        return st && st.remainingCapacity >= 2 && (EXP_RANK[normalizeExpLevel(e.exp_level) || '工程师'] || 2) >= reqRank;
      });
      let suggestion = '建议跨周顺延、安排周末加班或协调外部补员';
      if (borrowableCore.length > 0) {
        suggestion = `建议发起 Core 跨业务借用审批（有余量：${borrowableCore
          .slice(0, 2)
          .map((c) => c.name)
          .join('、')}）`;
      } else if (!slice.isOpenPool) {
        suggestion = '建议开启项目「开放认领池」吸引浮动资源或审批周末加班';
      }

      gaps.push({
        bucket: weekToBucket(slice.weekCode),
        weekCode: slice.weekCode,
        projectId: slice.projectId,
        projectCode: slice.projectCode,
        projectName: slice.projectName,
        isPresales: slice.isPresales,
        planD3Date: slice.planD3Date,
        jobRole: slice.jobRole,
        expLevel: slice.expLevel,
        gapHours: needed,
        isUrgent: slice.isUrgent,
        suggestion,
      });
    }
  }

  // 6. 构建「岗位 × 等级」供需平衡热力表
  const roleKeys = new Set<string>();
  for (const s of weeklySlices) roleKeys.add(`${s.jobRole}::${normalizeExpLevel(s.expLevel) || '工程师'}`);
  for (const e of engineers) roleKeys.add(`${e.job_role}::${normalizeExpLevel(e.exp_level) || '工程师'}`);

  const roleBalanceMatrix = Array.from(roleKeys)
    .sort()
    .map((key) => {
      const [jobRole, expLevel] = key.split('::');
      const cells: Record<
        string,
        { demandHours: number; capacityHours: number; netHours: number; loadRate: number }
      > = {};
      for (const b of buckets) {
        const demandHours = Number(
          weeklySlices
            .filter(
              (s) =>
                s.jobRole === jobRole &&
                (normalizeExpLevel(s.expLevel) || '工程师') === expLevel &&
                getBucketWeight(s.weekCode, b) > 0
            )
            .reduce((sum, s) => sum + s.hours * getBucketWeight(s.weekCode, b), 0)
            .toFixed(1)
        );
        const capacityHours = Number(
          engineers
            .filter((e) => e.job_role === jobRole && (normalizeExpLevel(e.exp_level) || '工程师') === expLevel)
            .reduce((sum, e) => {
              return (
                sum +
                weekBuckets.reduce((ws, wc) => {
                  const wRatio = getBucketWeight(wc, b);
                  if (wRatio <= 0) return ws;
                  const st = engWeekMap[`${e.id}:${wc}`];
                  return ws + (st ? Math.max(0, st.capacityHours - st.existingDispatchedHours) * wRatio : 0);
                }, 0)
              );
            }, 0)
            .toFixed(1)
        );
        const netHours = Number((capacityHours - demandHours).toFixed(1));
        const loadRate =
          capacityHours > 0
            ? Number((demandHours / capacityHours).toFixed(3))
            : demandHours > 0
              ? 9.99
              : 0;
        cells[b] = { demandHours, capacityHours, netHours, loadRate };
      }
      return { jobRole, expLevel, cells };
    });

  // 7. 构建工程师排班负荷矩阵（按选择粒度聚合）
  const engineerMatrix = engineers.map((eng) => {
    const cells: Record<
      string,
      {
        capacityHours: number;
        existingDispatchedHours: number;
        plannedHours: number;
        totalLoadRate: number;
        existingProjects: { projectCode: string; projectName: string; isPresales: boolean; hours: number }[];
        plannedAllocations: {
          projectCode: string;
          projectName: string;
          isPresales: boolean;
          hours: number;
          isOverqualified: boolean;
          isUrgent: boolean;
        }[];
      }
    > = {};

      for (const b of buckets) {
        const bWeeks = weekBuckets.filter((wc) => weekToBucket(wc) === b);
        let cap = 0;
        let existing = 0;
        let planned = 0;
        const existMap: Record<string, { projectCode: string; projectName: string; isPresales: boolean; hours: number }> = {};
        const planMap: Record<
          string,
          { projectCode: string; projectName: string; isPresales: boolean; hours: number; isOverqualified: boolean; isUrgent: boolean }
        > = {};

        for (const wc of weekBuckets) {
          const wRatio = getBucketWeight(wc, b);
          if (wRatio <= 0) continue;
          const st = engWeekMap[`${eng.id}:${wc}`];
          if (!st) continue;
          cap += st.capacityHours * wRatio;
          existing += st.existingDispatchedHours * wRatio;
          for (const ep of st.existingProjects) {
            if (!existMap[ep.projectCode]) {
              existMap[ep.projectCode] = { ...ep, hours: Number((ep.hours * wRatio).toFixed(1)) };
            } else {
              existMap[ep.projectCode].hours = Number((existMap[ep.projectCode].hours + ep.hours * wRatio).toFixed(1));
            }
          }
          for (const pa of st.plannedAllocations) {
            planned += pa.hours * wRatio;
            if (!planMap[pa.projectCode]) {
              planMap[pa.projectCode] = {
                projectCode: pa.projectCode,
                projectName: pa.projectName,
                isPresales: pa.isPresales,
                hours: Number((pa.hours * wRatio).toFixed(1)),
                isOverqualified: pa.isOverqualified,
                isUrgent: pa.isUrgent,
              };
            } else {
              planMap[pa.projectCode].hours = Number((planMap[pa.projectCode].hours + pa.hours * wRatio).toFixed(1));
              planMap[pa.projectCode].isOverqualified =
                planMap[pa.projectCode].isOverqualified || pa.isOverqualified;
              planMap[pa.projectCode].isUrgent = planMap[pa.projectCode].isUrgent || pa.isUrgent;
            }
          }
        }
        void bWeeks;

        const capRound = Number(cap.toFixed(1));
        const totalUsed = existing + planned;
        cells[b] = {
          capacityHours: capRound,
          existingDispatchedHours: Number(existing.toFixed(1)),
          plannedHours: Number(planned.toFixed(1)),
          totalLoadRate: capRound > 0 ? Number((totalUsed / capRound).toFixed(3)) : totalUsed > 0 ? 9.99 : 0,
        existingProjects: Object.values(existMap),
        plannedAllocations: Object.values(planMap),
      };
    }

    return {
      engineerId: eng.id,
      engineerCode: eng.engineer_code,
      name: eng.name,
      jobRole: eng.job_role,
      expLevel: eng.exp_level,
      resourceType: eng.resource_type,
      homeBusiness: eng.home_business || '',
      status: eng.status,
      cells,
    };
  });

  // 8. 汇总 KPI
  const totalDemandHours = Number(
    weeklySlices.reduce((s, r) => s + r.hours * getScopeWeight(r.weekCode), 0).toFixed(1)
  );
  const totalCapacityHours = Number(
    Object.entries(engWeekMap)
      .reduce((s, [key, st]) => s + st.capacityHours * getScopeWeight(key.split(':')[1] || ''), 0)
      .toFixed(1)
  );
  const totalExistingDispatched = Number(
    Object.entries(engWeekMap)
      .reduce((s, [key, st]) => s + st.existingDispatchedHours * getScopeWeight(key.split(':')[1] || ''), 0)
      .toFixed(1)
  );
  const totalPlannedHours = Number(
    allocations.reduce((s, a) => s + a.hours * getScopeWeight(a.weekCode), 0).toFixed(1)
  );
  const totalGapHours = Number(
    gaps.reduce((s, g) => s + g.gapHours * getScopeWeight(g.weekCode), 0).toFixed(1)
  );
  const overallLoadRate =
    totalCapacityHours > 0
      ? Number(((totalExistingDispatched + totalPlannedHours) / totalCapacityHours).toFixed(3))
      : 0;

  return {
    granularity,
    startWeek: baseWeek,
    buckets,
    summary: {
      totalDemandHours,
      totalCapacityHours,
      totalExistingDispatched,
      totalPlannedHours,
      totalGapHours,
      overallLoadRate,
      gapCount: gaps.length,
      overqualifiedCount,
    },
    roleBalanceMatrix,
    engineerMatrix,
    allocations,
    gaps,
  };
}

export interface AnnualTrendParams {
  year?: number;
  period?: 'week' | 'month' | 'quarter' | 'year';
  jobRole?: string;
  seniorFilter?: 'all_senior' | '高级工程师' | '资深工程师' | '高级' | '专家';
  lifecycle?: 'all' | 'formal' | 'presales';
}

export function buildAnnualDemandActualTrend(params: AnnualTrendParams) {
  const year = Number(params.year || new Date().getFullYear());
  const period: 'week' | 'month' | 'quarter' | 'year' =
    params.period === 'week' || params.period === 'quarter' || params.period === 'year'
      ? params.period
      : 'month';
  const filterRole = params.jobRole?.trim() || '';
  const normSenior = normalizeExpLevel(params.seniorFilter);
  const seniorFilter: 'all_senior' | '高级工程师' | '资深工程师' =
    normSenior === '高级工程师' || normSenior === '资深工程师'
      ? normSenior
      : 'all_senior';
  const lifecycle: 'all' | 'formal' | 'presales' =
    params.lifecycle === 'formal' || params.lifecycle === 'presales' ? params.lifecycle : 'all';
  const lifecycleWhere =
    lifecycle === 'formal'
      ? 'AND COALESCE(p.is_presales, 0) = 0'
      : lifecycle === 'presales'
      ? 'AND COALESCE(p.is_presales, 0) = 1'
      : '';

  const matchesSenior = (level: string) => {
    const norm = normalizeExpLevel(level) || level;
    return seniorFilter === 'all_senior'
      ? norm === '高级工程师' || norm === '资深工程师'
      : norm === seniorFilter;
  };

  let bucketKeys: string[] = [];
  if (period === 'week') {
    const lastIsoWeek = Number(dateToWeekCode(`${year}-12-28`).split('-W')[1] || 52);
    for (let w = 1; w <= lastIsoWeek; w++) {
      bucketKeys.push(`${year}-W${String(w).padStart(2, '0')}`);
    }
  } else if (period === 'month') {
    for (let m = 1; m <= 12; m++) {
      bucketKeys.push(`${year}-${String(m).padStart(2, '0')}`);
    }
  } else if (period === 'quarter') {
    bucketKeys = [`${year}-Q1`, `${year}-Q2`, `${year}-Q3`, `${year}-Q4`];
  } else {
    bucketKeys = [String(year - 1), String(year), String(year + 1)];
  }

  const bucketSet = new Set(bucketKeys);

  const dateToBucket = (dateStr: string): string => {
    if (!dateStr || dateStr.length < 7) return '';
    if (period === 'week') return dateToWeekCode(dateStr);
    if (period === 'month') return dateStr.slice(0, 7);
    if (period === 'quarter') {
      const m = Number(dateStr.slice(5, 7));
      const q = Math.floor((Math.max(1, m) - 1) / 3) + 1;
      return `${dateStr.slice(0, 4)}-Q${q}`;
    }
    return dateStr.slice(0, 4);
  };

  interface PointAcc {
    demand: number;
    actual: number;
    dispatched: number;
    seniorDemand: number;
    seniorActual: number;
    seniorDispatched: number;
  }

  const accMap: Record<string, PointAcc> = {};
  for (const k of bucketKeys) {
    accMap[k] = {
      demand: 0,
      actual: 0,
      dispatched: 0,
      seniorDemand: 0,
      seniorActual: 0,
      seniorDispatched: 0,
    };
  }

  // 1. 全年人力需求（非终止项目，按 plan_start_date ~ plan_d3_date 周均摊）
  const projects = db
    .prepare(
      `SELECT p.*, e.job_role as lead_job_role, e.exp_level as lead_exp_level
       FROM projects p
       LEFT JOIN engineers e ON e.id = p.lead_engineer_id
       WHERE p.status NOT IN ('已终止', '暂停') ${lifecycleWhere}`
    )
    .all() as Record<string, any>[];

  for (const proj of projects) {
    const rawStart = String(proj.plan_start_date || '').slice(0, 10);
    const startDate = isValidIsoDate(rawStart) ? rawStart : `${year}-01-01`;
    const rawEnd = String(proj.plan_d3_date || '').slice(0, 10);
    const endDate = isValidIsoDate(rawEnd) && rawEnd >= startDate ? rawEnd : startDate;
    const startMonday = weekCodeToDateRange(dateToWeekCode(startDate)).start;
    const endWeek = dateToWeekCode(endDate);

    const spanWeeks: string[] = [];
    let cur = startMonday;
    for (let i = 0; i < 260; i++) {
      const wc = dateToWeekCode(cur);
      spanWeeks.push(wc);
      if (wc >= endWeek) break;
      cur = addDays(cur, 7);
    }
    if (spanWeeks.length === 0) spanWeeks.push(dateToWeekCode(startDate));

    const demands = db
      .prepare(`SELECT job_role, exp_level, demand_hours, stage_name FROM project_role_demands WHERE project_id = ?`)
      .all(proj.id) as { job_role: string; exp_level: string; demand_hours: number; stage_name?: string }[];

    const effectiveDemands = demands;

    const rows =
      effectiveDemands.length > 0
        ? effectiveDemands
        : [
            {
              job_role: proj.lead_job_role || '机械',
              exp_level: proj.lead_exp_level || '工程师',
              demand_hours: Number(proj.budget_hours || 0),
            },
          ];

    for (const r of rows) {
      if (filterRole && r.job_role !== filterRole) continue;
      const totalH = Number(r.demand_hours || 0);
      if (totalH <= 0) continue;
      const perWeek = totalH / spanWeeks.length;
      const isSenior = matchesSenior(r.exp_level);
      for (const wc of spanWeeks) {
        if (period === 'week') {
          if (bucketSet.has(wc)) {
            accMap[wc].demand += perWeek;
            if (isSenior) accMap[wc].seniorDemand += perWeek;
          }
        } else if (period === 'month') {
          for (const b of bucketSet) {
            const ratio = getWeekMonthOverlapRatio(wc, b);
            if (ratio > 0) {
              accMap[b].demand += perWeek * ratio;
              if (isSenior) accMap[b].seniorDemand += perWeek * ratio;
            }
          }
        } else {
          const wDays = getIsoWeekDays(wc).slice(0, 5);
          for (const wd of wDays) {
            const wb = dateToBucket(wd);
            if (bucketSet.has(wb)) {
              accMap[wb].demand += perWeek * 0.2;
              if (isSenior) accMap[wb].seniorDemand += perWeek * 0.2;
            }
          }
        }
      }
    }
  }

  // 2. 实际有效报工工时（已终审通过的项目有效工时，按派工岗位归集以与派工趋势口径一致）
  const tsRows = db
    .prepare(
      `SELECT t.work_date, t.hours, t.report_cycle_type, t.week_code, COALESCE(d.job_role, e.job_role) as job_role, COALESCE(NULLIF(TRIM(d.exp_level), ''), e.exp_level) as exp_level
       FROM timesheets t
       JOIN engineers e ON e.id = t.engineer_id
       LEFT JOIN dispatches d ON d.id = t.dispatch_id
       LEFT JOIN projects p ON p.id = t.project_id
       WHERE t.status = '通过' AND t.work_category = '项目有效工时'
       ${lifecycle !== 'all' ? `AND t.project_id IS NOT NULL ${lifecycleWhere}` : ''}
       ${filterRole ? 'AND COALESCE(d.job_role, e.job_role) = ?' : ''}`
    )
    .all(...(filterRole ? [filterRole] : [])) as {
    work_date: string;
    hours: number;
    report_cycle_type: string;
    week_code: string;
    job_role: string;
    exp_level: string;
  }[];

  for (const t of tsRows) {
    if (!isValidIsoDate(String(t.work_date || '').slice(0, 10))) continue;
    const h = Number(t.hours || 0);
    if (h <= 0) continue;
    const isSen = matchesSenior(t.exp_level);
    const normWc = normalizeWeekCode(String(t.week_code || ''));
    if (String(t.report_cycle_type || '') === '每周报工' && isValidWeekCode(normWc)) {
      let splitApplied = false;
      if (period === 'month') {
        for (const b of bucketSet) {
          const ratio = getWeekMonthOverlapRatio(normWc, b);
          if (ratio > 0) {
            splitApplied = true;
            accMap[b].actual += h * ratio;
            if (isSen) accMap[b].seniorActual += h * ratio;
          }
        }
      } else {
        const wDays = getIsoWeekDays(normWc).slice(0, 5);
        const bucketRatio: Record<string, number> = {};
        for (const wd of wDays) {
          const wb = dateToBucket(wd);
          if (bucketSet.has(wb)) {
            bucketRatio[wb] = (bucketRatio[wb] || 0) + 0.2;
          }
        }
        for (const [wb, ratio] of Object.entries(bucketRatio)) {
          if (ratio > 0) {
            splitApplied = true;
            accMap[wb].actual += h * ratio;
            if (isSen) accMap[wb].seniorActual += h * ratio;
          }
        }
      }
      continue;
    }
    const b = dateToBucket(t.work_date);
    if (!bucketSet.has(b)) continue;
    accMap[b].actual += h;
    if (isSen) accMap[b].seniorActual += h;
  }

  // 3. 已派工工时（与主计划已终止/归档结算口径一致）
  const dspRows = db
    .prepare(
      `SELECT d.week_code,
              CASE
                WHEN p.status IN ('已终止', '归档') THEN COALESCE(ts_ok.approved_h, 0)
                ELSE d.dispatch_hours
              END as dispatch_hours,
              d.job_role, d.exp_level, e.exp_level as eng_exp_level
       FROM dispatches d
       JOIN engineers e ON e.id = d.engineer_id
       JOIN projects p ON p.id = d.project_id
       LEFT JOIN (
         SELECT dispatch_id, SUM(hours) as approved_h
         FROM timesheets
         WHERE work_category = '项目有效工时' AND status = '通过'
         GROUP BY dispatch_id
       ) ts_ok ON ts_ok.dispatch_id = d.id
       WHERE d.dispatch_status NOT IN ('已撤销', '已顺延')
       AND (p.status NOT IN ('已终止', '归档') OR COALESCE(ts_ok.approved_h, 0) > 0)
       ${lifecycleWhere}
       ${filterRole ? 'AND d.job_role = ?' : ''}`
    )
    .all(...(filterRole ? [filterRole] : [])) as {
    week_code: string;
    dispatch_hours: number;
    job_role: string;
    exp_level: string;
    eng_exp_level: string;
  }[];

  for (const d of dspRows) {
    const wc = normalizeWeekCode(d.week_code);
    if (!isValidWeekCode(wc)) continue;
    const h = Number(d.dispatch_hours || 0);
    const isSen = matchesSenior(d.exp_level || d.eng_exp_level);
    if (period === 'week') {
      if (!bucketSet.has(wc)) continue;
      accMap[wc].dispatched += h;
      if (isSen) accMap[wc].seniorDispatched += h;
    } else if (period === 'month') {
      for (const b of bucketSet) {
        const ratio = getWeekMonthOverlapRatio(wc, b);
        if (ratio > 0) {
          accMap[b].dispatched += h * ratio;
          if (isSen) accMap[b].seniorDispatched += h * ratio;
        }
      }
    } else {
      const wDays = getIsoWeekDays(wc).slice(0, 5);
      for (const wd of wDays) {
        const wb = dateToBucket(wd);
        if (bucketSet.has(wb)) {
          accMap[wb].dispatched += h * 0.2;
          if (isSen) accMap[wb].seniorDispatched += h * 0.2;
        }
      }
    }
  }

  const points = bucketKeys.map((label) => {
    const p = accMap[label];
    return {
      label,
      demand: Number(p.demand.toFixed(1)),
      actual: Number(p.actual.toFixed(1)),
      dispatched: Number(p.dispatched.toFixed(1)),
      seniorDemand: Number(p.seniorDemand.toFixed(1)),
      seniorActual: Number(p.seniorActual.toFixed(1)),
      seniorDispatched: Number(p.seniorDispatched.toFixed(1)),
    };
  });

  const sumField = (k: keyof (typeof points)[0]) =>
    Number(points.reduce((s, p) => s + Number(p[k] || 0), 0).toFixed(1));

  const totalDemand = sumField('demand');
  const totalActual = sumField('actual');
  const totalDispatched = sumField('dispatched');
  const seniorTotalDemand = sumField('seniorDemand');
  const seniorTotalActual = sumField('seniorActual');
  const seniorTotalDispatched = sumField('seniorDispatched');

  return {
    year,
    period,
    jobRole: filterRole,
    seniorFilter,
    lifecycle,
    summary: {
      totalDemand,
      totalActual,
      totalDispatched,
      actualRate: totalDemand > 0 ? Number((totalActual / totalDemand).toFixed(3)) : 0,
      seniorTotalDemand,
      seniorTotalActual,
      seniorTotalDispatched,
      seniorActualRate:
        seniorTotalDemand > 0
          ? Number((seniorTotalActual / seniorTotalDemand).toFixed(3))
          : 0,
    },
    points,
  };
}
