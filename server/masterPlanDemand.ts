import { db } from './db.js';
import {
  calcStandardRate,
  getCurrentWeekCode,
  getDefaultStandardRate,
  getKeyRoleLabel,
  getLocalDateStr,
  getRoleSeries,
  isDefaultKeyRole,
  JOB_ROLES,
  KEY_ROLE_TYPES,
  normalizeExpLevel,
  ROLE_SERIES,
  type ExpLevel,
  type KeyRoleType,
  type RoleSeries,
  type StageDistributionCurve,
} from '../src/shared/domain.js';
import {
  countWeekdaysBetween,
  dateToWeekCode,
  getLevelBenchmark,
  isValidIsoDate,
  isValidWeekCode,
  normalizeWeekCode,
  weekCodeToDateRange,
} from './helpers.js';

export interface DemandSupplyPlanParams {
  granularity?: 'week' | 'month';
  startWeek?: string;
  horizon?: number;
  series?: string;
  keyRoleOnly?: boolean;
  keyRoleType?: string;
  projectId?: number;
  lifecycle?: 'all' | 'formal' | 'presales';
  virtualStageOverrides?: Record<number, { planStartDate: string; planEndDate: string }>;
  virtualProjectStatusOverrides?: Record<number, '进行中' | '暂停' | '已终止'>;
}

export interface StageWindowResult {
  stageId: number;
  stageOrder: number;
  stageName: string;
  startDate: string;
  endDate: string;
  baseStartDate: string;
  baseEndDate: string;
  isAutoWindow: boolean;
  curve: StageDistributionCurve;
  manualOverrides: Record<string, number>;
}

export interface WeeklyAllocationPoint {
  weekCode: string;
  weekdays: number;
  hours: number;
  isManualOverride: boolean;
}

function addDaysIso(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function diffDaysInclusive(startDate: string, endDate: string): number {
  const s = new Date(`${startDate}T00:00:00Z`);
  const e = new Date(`${endDate}T00:00:00Z`);
  return Math.max(1, Math.floor((e.getTime() - s.getTime()) / 86400000) + 1);
}

export function safeParseOverrides(raw: unknown): Record<string, number> {
  if (!raw) return {};
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const wc = normalizeWeekCode(k);
      const num = Number(v);
      if (isValidWeekCode(wc) && Number.isFinite(num) && num >= 0) {
        out[wc] = Math.round(num * 10) / 10;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function shiftManualWeeklyOverrides(
  overrides: Record<string, number>,
  deltaWeeks: number
): Record<string, number> {
  if (!deltaWeeks) return { ...overrides };
  const shifted: Record<string, number> = {};
  for (const [wc, val] of Object.entries(overrides)) {
    const range = weekCodeToDateRange(wc);
    const targetWc = range?.start ? dateToWeekCode(addDaysIso(range.start, deltaWeeks * 7)) : wc;
    shifted[targetWc] = Math.round(((shifted[targetWc] || 0) + Number(val || 0)) * 10) / 10;
  }
  return shifted;
}

export function resolveProjectStageWindows(
  project: Record<string, any>,
  stages: Record<string, any>[],
  virtualStageOverrides?: Record<number, { planStartDate: string; planEndDate: string }>
): StageWindowResult[] {
  if (stages.length === 0) return [];
  const today = getLocalDateStr();
  const projStart = isValidIsoDate(String(project.plan_start_date || ''))
    ? String(project.plan_start_date)
    : today;
  const rawEnd = String(project.plan_d3_date || '');
  const projEnd = isValidIsoDate(rawEnd) && rawEnd >= projStart ? rawEnd : addDaysIso(projStart, 30);

  const totalDays = diffDaysInclusive(projStart, projEnd);
  const weights = stages.map((st) => {
    const ph = Number(st.planned_hours || 0);
    const hr = Number(st.hours_ratio || 0);
    return ph > 0 ? ph : hr > 0 ? hr : 1;
  });
  const totalWeight = weights.reduce((s, w) => s + w, 0) || stages.length;

  let cursorDayOffset = 0;
  let prevBaseEndDate = '';
  return stages.map((st, idx) => {
    const stageId = Number(st.id);
    const vOv = virtualStageOverrides?.[stageId];
    const curveRaw = String(st.distribution_curve || '均布');
    const curve: StageDistributionCurve =
      curveRaw === '前紧' || curveRaw === '后紧' ? curveRaw : '均布';
    const manualOverrides = safeParseOverrides(st.manual_weekly_overrides);

    // Always advance baseline cursor so explicit/virtual dates on earlier stages never collapse later auto-windows
    const spanDays =
      idx === stages.length - 1
        ? Math.max(1, totalDays - cursorDayOffset)
        : Math.max(1, Math.round((totalDays * weights[idx]) / totalWeight));
    const startOff = Math.min(cursorDayOffset, totalDays - 1);
    const endOff =
      idx === stages.length - 1
        ? totalDays - 1
        : Math.min(totalDays - 1, Math.max(startOff, startOff + spanDays - 1));
    cursorDayOffset = Math.min(totalDays - 1, endOff + 1);

    const rawStStart = String(st.plan_start_date || '').trim();
    const rawStEnd = String(st.plan_end_date || '').trim();
    const hasExplicitDbWindow =
      isValidIsoDate(rawStStart) && isValidIsoDate(rawStEnd) && rawStEnd >= rawStStart;
    let autoStartDate = addDaysIso(projStart, startOff);
    let autoEndDate = addDaysIso(projStart, endOff);
    if (!hasExplicitDbWindow && prevBaseEndDate && autoStartDate <= prevBaseEndDate) {
      autoStartDate = addDaysIso(prevBaseEndDate, 1);
      autoEndDate = autoStartDate > projEnd ? autoStartDate : addDaysIso(autoStartDate, Math.max(0, spanDays - 1));
      if (autoEndDate > projEnd && autoStartDate <= projEnd) {
        autoEndDate = projEnd;
      }
    }
    const baseStartDate = hasExplicitDbWindow ? rawStStart : autoStartDate;
    const baseEndDate = hasExplicitDbWindow ? rawStEnd : autoEndDate;
    prevBaseEndDate = baseEndDate;

    if (
      vOv &&
      isValidIsoDate(vOv.planStartDate) &&
      isValidIsoDate(vOv.planEndDate) &&
      vOv.planEndDate >= vOv.planStartDate
    ) {
      const vStartMon = weekCodeToDateRange(dateToWeekCode(vOv.planStartDate)).start;
      const bStartMon = weekCodeToDateRange(dateToWeekCode(baseStartDate)).start;
      const deltaDays = Math.round(
        (new Date(`${vStartMon}T00:00:00Z`).getTime() -
          new Date(`${bStartMon}T00:00:00Z`).getTime()) /
          86400000
      );
      const deltaWeeks = Math.round(deltaDays / 7);
      return {
        stageId,
        stageOrder: Number(st.stage_order || idx + 1),
        stageName: String(st.stage_name),
        startDate: vOv.planStartDate,
        endDate: vOv.planEndDate,
        baseStartDate,
        baseEndDate,
        isAutoWindow: false,
        curve,
        manualOverrides: shiftManualWeeklyOverrides(manualOverrides, deltaWeeks),
      };
    }

    if (hasExplicitDbWindow) {
      return {
        stageId,
        stageOrder: Number(st.stage_order || idx + 1),
        stageName: String(st.stage_name),
        startDate: baseStartDate,
        endDate: baseEndDate,
        baseStartDate,
        baseEndDate,
        isAutoWindow: false,
        curve,
        manualOverrides,
      };
    }

    return {
      stageId,
      stageOrder: Number(st.stage_order || idx + 1),
      stageName: String(st.stage_name),
      startDate: baseStartDate,
      endDate: baseEndDate,
      baseStartDate,
      baseEndDate,
      isAutoWindow: true,
      curve,
      manualOverrides,
    };
  });
}

export function allocateHoursAcrossWeeks(
  totalHours: number,
  startDate: string,
  endDate: string,
  curve: StageDistributionCurve = '均布',
  manualOverrides: Record<string, number> = {}
): WeeklyAllocationPoint[] {
  const cleanTotal = Math.round(Number(totalHours || 0) * 10) / 10;
  if (cleanTotal <= 0 || !isValidIsoDate(startDate) || !isValidIsoDate(endDate) || endDate < startDate) {
    return [];
  }

  const startWk = dateToWeekCode(startDate);
  const endWk = dateToWeekCode(endDate);
  const startMon = weekCodeToDateRange(startWk).start;
  const endMon = weekCodeToDateRange(endWk).start;

  const rawWeeks: { weekCode: string; weekdays: number }[] = [];
  let curMon = startMon;
  for (let guard = 0; guard < 160; guard++) {
    const wc = dateToWeekCode(curMon);
    const fri = addDaysIso(curMon, 4);
    const overlapStart = startDate > curMon ? startDate : curMon;
    const overlapEnd = endDate < fri ? endDate : fri;
    const weekdays = overlapEnd >= overlapStart ? countWeekdaysBetween(overlapStart, overlapEnd) : 0;
    if (weekdays > 0 || wc in manualOverrides) {
      rawWeeks.push({ weekCode: wc, weekdays });
    }
    if (curMon >= endMon) break;
    curMon = addDaysIso(curMon, 7);
  }

  // Also include manual overrides that might sit just outside the window
  for (const wc of Object.keys(manualOverrides)) {
    if (!rawWeeks.some((w) => w.weekCode === wc)) {
      rawWeeks.push({ weekCode: wc, weekdays: 0 });
    }
  }
  rawWeeks.sort((a, b) => a.weekCode.localeCompare(b.weekCode));

  if (rawWeeks.length === 0) {
    return [{ weekCode: startWk, weekdays: 0, hours: cleanTotal, isManualOverride: false }];
  }

  const n = rawWeeks.length;
  const curveWeight = (idx: number): number => {
    if (n <= 1 || curve === '均布') return 1;
    if (curve === '前紧') return 1.4 - 0.8 * (idx / (n - 1));
    return 0.6 + 0.8 * (idx / (n - 1));
  };

  let manualSum = 0;
  const unlockedIndices: number[] = [];
  const manualIndices: number[] = [];
  const results: WeeklyAllocationPoint[] = rawWeeks.map((w, idx) => {
    if (Object.prototype.hasOwnProperty.call(manualOverrides, w.weekCode)) {
      const h = Math.round(Number(manualOverrides[w.weekCode] || 0) * 10) / 10;
      manualSum = Math.round((manualSum + h) * 10) / 10;
      manualIndices.push(idx);
      return { weekCode: w.weekCode, weekdays: w.weekdays, hours: h, isManualOverride: true };
    }
    unlockedIndices.push(idx);
    return { weekCode: w.weekCode, weekdays: w.weekdays, hours: 0, isManualOverride: false };
  });

  if (manualSum > cleanTotal + 0.05 && manualIndices.length > 0) {
    const scale = cleanTotal / manualSum;
    let lastPosIdx = -1;
    for (const idx of manualIndices) {
      if (results[idx].hours > 0) lastPosIdx = idx;
    }
    if (lastPosIdx < 0) lastPosIdx = manualIndices[manualIndices.length - 1];
    let scaledSoFar = 0;
    for (const idx of manualIndices) {
      if (idx === lastPosIdx) continue;
      const h = Math.round(results[idx].hours * scale * 10) / 10;
      results[idx].hours = h;
      scaledSoFar = Math.round((scaledSoFar + h) * 10) / 10;
    }
    results[lastPosIdx].hours = Math.max(0, Math.round((cleanTotal - scaledSoFar) * 10) / 10);
    return results;
  }

  if (unlockedIndices.length === 0) {
    if (manualSum < cleanTotal - 0.1 && results.length > 0) {
      const shortfall = Math.round((cleanTotal - manualSum) * 10) / 10;
      results[results.length - 1].hours = Math.round((results[results.length - 1].hours + shortfall) * 10) / 10;
    }
    return results;
  }

  const remainToDistribute = Math.max(0, Math.round((cleanTotal - manualSum) * 10) / 10);
  const weightedList = unlockedIndices.map((idx) => ({
    idx,
    weight: Math.max(0.01, rawWeeks[idx].weekdays) * curveWeight(idx),
  }));
  const sumWeight = weightedList.reduce((s, item) => s + item.weight, 0) || 1;

  let distributedSum = 0;
  weightedList.forEach((item, pos) => {
    if (pos === weightedList.length - 1) {
      results[item.idx].hours = Math.max(
        0,
        Math.round((remainToDistribute - distributedSum) * 10) / 10
      );
    } else {
      const h = Math.round(((remainToDistribute * item.weight) / sumWeight) * 10) / 10;
      results[item.idx].hours = h;
      distributedSum = Math.round((distributedSum + h) * 10) / 10;
    }
  });

  return results;
}

function getIsoWeekMonthWeekdayBreakdown(weekCode: string): { month: string; weekdays: number }[] {
  const { start } = weekCodeToDateRange(weekCode);
  const map = new Map<string, number>();
  for (let i = 0; i < 5; i++) {
    const d = addDaysIso(start, i);
    const m = d.slice(0, 7);
    map.set(m, (map.get(m) || 0) + 1);
  }
  return Array.from(map.entries()).map(([month, weekdays]) => ({ month, weekdays }));
}

function getMonthWeekdaysCount(monthCode: string): number {
  const [y, m] = monthCode.split('-').map(Number);
  const start = `${monthCode}-01`;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const end = `${monthCode}-${String(lastDay).padStart(2, '0')}`;
  return countWeekdaysBetween(start, end);
}

interface RoleShareItem {
  jobRole: string;
  expLevel: string;
  series: RoleSeries;
  isKeyRole: boolean;
  keyRoleType: KeyRoleType | '';
  share: number;
  standardRate: number;
}

interface DemandSliceContrib {
  projectId: number;
  projectCode: string;
  projectName: string;
  pmUserId: number | null;
  isPresales: boolean;
  cycleTag: string;
  importanceTag: string;
  stageId: number;
  stageName: string;
  startDate: string;
  endDate: string;
  allocStartDate?: string;
  allocEndDate?: string;
  isAutoWindow: boolean;
  curve: StageDistributionCurve;
  hasManualOverride: boolean;
  manualOverrides?: Record<string, number>;
  series: RoleSeries;
  jobRole: string;
  expLevel: string;
  isKeyRole: boolean;
  keyRoleType: KeyRoleType | '';
  hours: number;
  standardCost: number;
}

interface SupplyPoolUnit {
  series: RoleSeries;
  jobRole: string;
  expLevel: string;
  isKeyRole: boolean;
  keyRoleType: KeyRoleType | '';
  targetUtilization: number;
  baseWeekdayHours: number;
  satBaseHours: number;
  sunBaseHours: number;
}

export function buildDemandSupplyPlan(params: DemandSupplyPlanParams) {
  const granularity: 'week' | 'month' = params.granularity === 'month' ? 'month' : 'week';
  const rawStartWeek = params.startWeek ? normalizeWeekCode(params.startWeek) : getCurrentWeekCode();
  const startWeek = isValidWeekCode(rawStartWeek) ? rawStartWeek : getCurrentWeekCode();
  const horizon =
    granularity === 'week'
      ? Math.min(24, Math.max(4, Number(params.horizon || 8)))
      : Math.min(12, Math.max(1, Number(params.horizon || 6)));
  const filterSeries = (ROLE_SERIES as readonly string[]).includes(String(params.series || ''))
    ? (String(params.series) as RoleSeries)
    : '';
  const filterKeyRoleType = (KEY_ROLE_TYPES as readonly string[]).includes(
    String(params.keyRoleType || '')
  )
    ? (String(params.keyRoleType) as KeyRoleType)
    : '';
  const keyRoleOnly = Boolean(params.keyRoleOnly) || Boolean(filterKeyRoleType);
  const filterProjectId =
    params.projectId && Number.isFinite(Number(params.projectId)) ? Number(params.projectId) : 0;
  const lifecycle: 'all' | 'formal' | 'presales' =
    params.lifecycle === 'formal' || params.lifecycle === 'presales' ? params.lifecycle : 'all';

  // 1. Build target bucket keys and covering ISO week list
  const startMonday = weekCodeToDateRange(startWeek).start;
  let displayBuckets: string[] = [];
  let coverWeeks: string[] = [];

  if (granularity === 'week') {
    for (let i = 0; i < horizon; i++) {
      const wc = dateToWeekCode(addDaysIso(startMonday, i * 7));
      displayBuckets.push(wc);
      coverWeeks.push(wc);
    }
  } else {
    const [sy, sm] = addDaysIso(startMonday, 3).slice(0, 7).split('-').map(Number);
    for (let i = 0; i < horizon; i++) {
      const d = new Date(Date.UTC(sy, sm - 1 + i, 1));
      displayBuckets.push(d.toISOString().slice(0, 7));
    }
    const displayMonthSet = new Set(displayBuckets);
    const firstMonthStart = `${displayBuckets[0]}-01`;
    const lastMonth = displayBuckets[displayBuckets.length - 1];
    const [ly, lm] = lastMonth.split('-').map(Number);
    const lastMonthEnd = `${lastMonth}-${String(new Date(Date.UTC(ly, lm, 0)).getUTCDate()).padStart(2, '0')}`;
    let curMon = weekCodeToDateRange(dateToWeekCode(firstMonthStart)).start;
    const endMon = weekCodeToDateRange(dateToWeekCode(lastMonthEnd)).start;
    for (let guard = 0; guard < 80; guard++) {
      const wc = dateToWeekCode(curMon);
      const hasOverlap = getIsoWeekMonthWeekdayBreakdown(wc).some(
        (b) => displayMonthSet.has(b.month) && b.weekdays > 0
      );
      if (hasOverlap) {
        coverWeeks.push(wc);
      }
      if (curMon >= endMon) break;
      curMon = addDaysIso(curMon, 7);
    }
  }
  const coverWeekSet = new Set(coverWeeks);

  // 2. Load level benchmarks -> standard rate lookup
  const benchRows = db
    .prepare(`SELECT exp_level, benchmark_rate, target_utilization FROM level_benchmarks`)
    .all() as { exp_level: string; benchmark_rate: number; target_utilization: number }[];
  const benchMap = new Map<string, { benchmarkRate: number; targetUtilization: number; standardRate: number }>();
  for (const r of benchRows) {
    const norm = normalizeExpLevel(r.exp_level) || r.exp_level;
    const br = Number(r.benchmark_rate || 350);
    const util = Number(r.target_utilization || 0.8);
    benchMap.set(norm, {
      benchmarkRate: br,
      targetUtilization: util,
      standardRate: calcStandardRate(br, util),
    });
  }
  const getRateAndUtil = (expLevel: string) => {
    const norm = (normalizeExpLevel(expLevel) || '工程师') as ExpLevel;
    const found = benchMap.get(norm);
    if (found) return found;
    const def = getLevelBenchmark(norm);
    return {
      benchmarkRate: def.benchmarkRate,
      targetUtilization: def.targetUtilization,
      standardRate: getDefaultStandardRate(norm),
    };
  };

  // 3. Query active projects and allocate stage/demand hours across ISO weeks
  const lifecycleWhere =
    lifecycle === 'formal'
      ? 'AND COALESCE(p.is_presales, 0) = 0'
      : lifecycle === 'presales'
      ? 'AND COALESCE(p.is_presales, 0) = 1'
      : '';
  const projectWhere = filterProjectId > 0 ? 'AND p.id = ?' : '';
  const activeProjectsRaw = db
    .prepare(
      `SELECT p.*, e.job_role as lead_job_role, e.exp_level as lead_exp_level
       FROM projects p
       LEFT JOIN engineers e ON e.id = p.lead_engineer_id
       WHERE p.status IN ('进行中', '暂停') ${lifecycleWhere} ${projectWhere}
       ORDER BY p.plan_d3_date ASC, p.id ASC`
    )
    .all(...(filterProjectId > 0 ? [filterProjectId] : [])) as Record<string, any>[];
  const activeProjects = activeProjectsRaw.filter((p) => {
    const effStatus = params.virtualProjectStatusOverrides?.[Number(p.id)] || String(p.status);
    return effStatus === '进行中';
  });

  const allProjectsForDropdown = db
    .prepare(
      `SELECT id, project_code, name, is_presales, cycle_tag, importance_tag,
              customer_name, department_name, product_name, customer_business, bd_name, bu_name
       FROM projects WHERE status IN ('进行中', '暂停') ${lifecycleWhere}
       ORDER BY id DESC`
    )
    .all() as Record<string, any>[];

  // weekCode -> list of DemandSliceContrib
  const weekDemandContribs = new Map<string, DemandSliceContrib[]>();
  for (const wc of coverWeeks) weekDemandContribs.set(wc, []);

  for (const proj of activeProjects) {
    const stages = db
      .prepare(`SELECT * FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`)
      .all(proj.id) as Record<string, any>[];
    const demands = db
      .prepare(`SELECT * FROM project_role_demands WHERE project_id = ? ORDER BY id ASC`)
      .all(proj.id) as Record<string, any>[];

    const stageWindows = resolveProjectStageWindows(proj, stages, params.virtualStageOverrides);
    const windowByStageName = new Map<string, StageWindowResult>();
    stageWindows.forEach((w) => windowByStageName.set(w.stageName, w));

    // Build full-cycle role share distribution (for splitting stage planned_hours)
    const fullCycleDemands = demands.filter((d) => !d.stage_name || d.stage_name === '全周期');
    const shareSource = fullCycleDemands.length > 0 ? fullCycleDemands : demands;
    const rawShares: RoleShareItem[] = [];
    const totalShareHours = shareSource.reduce((s, d) => s + Math.max(0, Number(d.demand_hours || 0)), 0);

    if (shareSource.length > 0 && totalShareHours > 0) {
      for (const d of shareSource) {
        const hrs = Math.max(0, Number(d.demand_hours || 0));
        if (hrs <= 0) continue;
        const jobRole = String(d.job_role || '机械');
        const expLevel = normalizeExpLevel(d.exp_level) || String(d.exp_level || '工程师');
        const sTag = (ROLE_SERIES as readonly string[]).includes(String(d.series || ''))
          ? (String(d.series) as RoleSeries)
          : getRoleSeries(jobRole);
        const isKey =
          d.is_key_role !== undefined && d.is_key_role !== null
            ? Number(d.is_key_role) === 1
            : isDefaultKeyRole(jobRole, expLevel);
        const keyLabel = getKeyRoleLabel(jobRole, expLevel, isKey);
        const { standardRate } = getRateAndUtil(expLevel);
        rawShares.push({
          jobRole,
          expLevel,
          series: sTag,
          isKeyRole: isKey,
          keyRoleType: keyLabel,
          share: hrs / totalShareHours,
          standardRate,
        });
      }
    } else {
      const fallbackRole = String(proj.lead_job_role || '机械');
      const fallbackLevel = normalizeExpLevel(proj.lead_exp_level) || '工程师';
      const isKey = isDefaultKeyRole(fallbackRole, fallbackLevel);
      const { standardRate } = getRateAndUtil(fallbackLevel);
      rawShares.push({
        jobRole: fallbackRole,
        expLevel: fallbackLevel,
        series: getRoleSeries(fallbackRole),
        isKeyRole: isKey,
        keyRoleType: getKeyRoleLabel(fallbackRole, fallbackLevel, isKey),
        share: 1,
        standardRate,
      });
    }

    // Track demand rows explicitly bound to a specific project stage (never double-count 全周期 rows, and skip completed stages)
    const completedStageNames = new Set(
      stages
        .filter((st) => String(st.stage_status || '') === '已完成')
        .map((st) => String(st.stage_name))
    );
    const stageExplicitHoursMap = new Map<string, number>();
    const stageNonIndepExplicitHoursMap = new Map<string, number>();
    const explicitDemands: Record<string, any>[] = [];
    for (const d of demands) {
      const boundStage = d.stage_name && d.stage_name !== '全周期' ? windowByStageName.get(String(d.stage_name)) : undefined;
      if (boundStage && !completedStageNames.has(boundStage.stageName)) {
        explicitDemands.push(d);
        const hVal = Math.max(0, Number(d.demand_hours || 0));
        stageExplicitHoursMap.set(
          boundStage.stageName,
          (stageExplicitHoursMap.get(boundStage.stageName) || 0) + hVal
        );
        const hasIndepDates =
          isValidIsoDate(String(d.plan_start_date || '')) &&
          isValidIsoDate(String(d.plan_end_date || '')) &&
          String(d.plan_end_date) >= String(d.plan_start_date) &&
          !(String(d.plan_start_date) === boundStage.baseStartDate && String(d.plan_end_date) === boundStage.baseEndDate);
        if (!hasIndepDates) {
          stageNonIndepExplicitHoursMap.set(
            boundStage.stageName,
            (stageNonIndepExplicitHoursMap.get(boundStage.stageName) || 0) + hVal
          );
        }
      }
    }

    const totalStagePlanned = stages.reduce((s, st) => s + Math.max(0, Number(st.planned_hours || 0)), 0);
    const firstActiveStageIdx = stages.findIndex((st) => String(st.stage_status || '') !== '已完成');
    const stageRemainHoursMap = new Map<string, number>();
    for (let sIdx = 0; sIdx < stages.length; sIdx++) {
      const st = stages[sIdx];
      if (st.stage_status === '已完成') continue;
      const win = stageWindows[sIdx];
      let stH = Math.max(0, Number(st.planned_hours || 0));
      if (totalStagePlanned <= 0 && sIdx === firstActiveStageIdx && Number(proj.budget_hours || 0) > 0) {
        stH = Number(proj.budget_hours || 0);
      }
      const expH = stageExplicitHoursMap.get(win.stageName) || 0;
      stageRemainHoursMap.set(win.stageName, Math.max(0, Math.round((stH - expH) * 10) / 10));
    }
    const scaleStageOverrides = (overrides: Record<string, number>, ratio: number): Record<string, number> => {
      if (ratio <= 0 || Object.keys(overrides).length === 0) return {};
      if (Math.abs(ratio - 1) < 1e-6) return overrides;
      const out: Record<string, number> = {};
      for (const [wc, v] of Object.entries(overrides)) {
        out[wc] = Math.round(Number(v || 0) * ratio * 10) / 10;
      }
      return out;
    };

    // 3a. Allocate explicit-window or stage-bound demands directly
    for (const d of explicitDemands) {
      const hrs = Math.max(0, Number(d.demand_hours || 0));
      if (hrs <= 0) continue;
      const boundStage = d.stage_name && d.stage_name !== '全周期' ? windowByStageName.get(String(d.stage_name)) : undefined;
      const hasExplicitDates =
        isValidIsoDate(String(d.plan_start_date || '')) &&
        isValidIsoDate(String(d.plan_end_date || '')) &&
        String(d.plan_end_date) >= String(d.plan_start_date);
      const isVirtuallyOverridden = Boolean(
        boundStage && params.virtualStageOverrides && params.virtualStageOverrides[boundStage.stageId]
      );
      const isFulfilledLocked = String(d.fulfill_status || '') === '已到位';
      const hasIndepDates =
        hasExplicitDates &&
        !(
          boundStage &&
          String(d.plan_start_date) === boundStage.baseStartDate &&
          String(d.plan_end_date) === boundStage.baseEndDate
        );
      const shouldFollowVirtualStage = isVirtuallyOverridden && !isFulfilledLocked && !hasIndepDates;
      const wStart = shouldFollowVirtualStage
        ? boundStage!.startDate
        : hasExplicitDates
        ? String(d.plan_start_date)
        : boundStage!.startDate;
      const wEnd = shouldFollowVirtualStage
        ? boundStage!.endDate
        : hasExplicitDates
        ? String(d.plan_end_date)
        : boundStage!.endDate;
      const curve = boundStage ? boundStage.curve : '均布';
      const jobRole = String(d.job_role || '机械');
      const expLevel = normalizeExpLevel(d.exp_level) || String(d.exp_level || '工程师');
      const sTag = (ROLE_SERIES as readonly string[]).includes(String(d.series || ''))
        ? (String(d.series) as RoleSeries)
        : getRoleSeries(jobRole);
      const isKey = Number(d.is_key_role || 0) === 1;
      const keyLabel = getKeyRoleLabel(jobRole, expLevel, isKey);
      const { standardRate } = getRateAndUtil(expLevel);

      const followsStageWindow = Boolean(
        boundStage &&
          (shouldFollowVirtualStage ||
            !hasExplicitDates ||
            (String(d.plan_start_date) === boundStage.startDate && String(d.plan_end_date) === boundStage.endDate))
      );
      const totalSharedInStage = boundStage
        ? (stageNonIndepExplicitHoursMap.get(boundStage.stageName) || 0) + (stageRemainHoursMap.get(boundStage.stageName) || 0)
        : 0;
      const demManualOverrides =
        followsStageWindow && boundStage && totalSharedInStage > 0
          ? scaleStageOverrides(boundStage.manualOverrides, hrs / totalSharedInStage)
          : {};
      const pts = allocateHoursAcrossWeeks(hrs, wStart, wEnd, curve, demManualOverrides);
      for (const pt of pts) {
        if (!coverWeekSet.has(pt.weekCode) || pt.hours <= 0) continue;
        weekDemandContribs.get(pt.weekCode)!.push({
          projectId: Number(proj.id),
          projectCode: String(proj.project_code),
          projectName: String(proj.name),
          pmUserId: proj.pm_user_id ? Number(proj.pm_user_id) : null,
          isPresales: Number(proj.is_presales || 0) === 1,
          cycleTag: String(proj.cycle_tag || '标准'),
          importanceTag: String(proj.importance_tag || '标准'),
          stageId: boundStage ? boundStage.stageId : 0,
          stageName: boundStage ? boundStage.stageName : String(d.stage_name || '专项需求'),
          startDate: boundStage ? boundStage.startDate : wStart,
          endDate: boundStage ? boundStage.endDate : wEnd,
          allocStartDate: wStart,
          allocEndDate: wEnd,
          isAutoWindow: boundStage ? boundStage.isAutoWindow && !hasExplicitDates && !shouldFollowVirtualStage : false,
          curve,
          hasManualOverride: pt.isManualOverride,
          manualOverrides: boundStage ? boundStage.manualOverrides : {},
          series: sTag,
          jobRole,
          expLevel,
          isKeyRole: isKey,
          keyRoleType: keyLabel,
          hours: pt.hours,
          standardCost: Math.round(pt.hours * standardRate),
        });
      }
    }

    if (stages.length === 0 && explicitDemands.length === 0 && Number(proj.budget_hours || 0) > 0) {
      const fallbackStart = isValidIsoDate(String(proj.plan_start_date || ''))
        ? String(proj.plan_start_date)
        : getLocalDateStr();
      const rawFallbackEnd = String(proj.plan_d3_date || '');
      const fallbackEnd =
        isValidIsoDate(rawFallbackEnd) && rawFallbackEnd >= fallbackStart
          ? rawFallbackEnd
          : addDaysIso(fallbackStart, 30);
      const pts = allocateHoursAcrossWeeks(Number(proj.budget_hours || 0), fallbackStart, fallbackEnd, '均布');
      for (const pt of pts) {
        if (!coverWeekSet.has(pt.weekCode) || pt.hours <= 0) continue;
        let allocatedSoFar = 0;
        rawShares.forEach((sh, rIdx) => {
          const sliceH =
            rIdx === rawShares.length - 1
              ? Math.max(0, Math.round((pt.hours - allocatedSoFar) * 10) / 10)
              : Math.round(pt.hours * sh.share * 10) / 10;
          allocatedSoFar = Math.round((allocatedSoFar + sliceH) * 10) / 10;
          if (sliceH <= 0) return;
          weekDemandContribs.get(pt.weekCode)!.push({
            projectId: Number(proj.id),
            projectCode: String(proj.project_code),
            projectName: String(proj.name),
            pmUserId: proj.pm_user_id ? Number(proj.pm_user_id) : null,
            isPresales: Number(proj.is_presales || 0) === 1,
            cycleTag: String(proj.cycle_tag || '标准'),
            importanceTag: String(proj.importance_tag || '标准'),
            stageId: 0,
            stageName: '项目预算工时',
            startDate: fallbackStart,
            endDate: fallbackEnd,
            isAutoWindow: true,
            curve: '均布',
            hasManualOverride: false,
            manualOverrides: {},
            series: sh.series,
            jobRole: sh.jobRole,
            expLevel: sh.expLevel,
            isKeyRole: sh.isKeyRole,
            keyRoleType: sh.keyRoleType,
            hours: sliceH,
            standardCost: Math.round(sliceH * sh.standardRate),
          });
        });
      }
    }

    // 3b. Allocate remaining planned_hours of each project stage via role share distribution
    for (let sIdx = 0; sIdx < stages.length; sIdx++) {
      const st = stages[sIdx];
      if (st.stage_status === '已完成') continue;
      const win = stageWindows[sIdx];
      const remainStageHours = stageRemainHoursMap.get(win.stageName) || 0;
      if (remainStageHours <= 0) continue;

      const totalSharedInStage =
        (stageNonIndepExplicitHoursMap.get(win.stageName) || 0) + remainStageHours;
      const remainOverrides =
        totalSharedInStage > 0
          ? scaleStageOverrides(win.manualOverrides, remainStageHours / totalSharedInStage)
          : win.manualOverrides;
      const pts = allocateHoursAcrossWeeks(
        remainStageHours,
        win.startDate,
        win.endDate,
        win.curve,
        remainOverrides
      );

      for (const pt of pts) {
        if (!coverWeekSet.has(pt.weekCode) || pt.hours <= 0) continue;
        let allocatedSoFar = 0;
        rawShares.forEach((sh, rIdx) => {
          const sliceH =
            rIdx === rawShares.length - 1
              ? Math.max(0, Math.round((pt.hours - allocatedSoFar) * 10) / 10)
              : Math.round(pt.hours * sh.share * 10) / 10;
          allocatedSoFar = Math.round((allocatedSoFar + sliceH) * 10) / 10;
          if (sliceH <= 0) return;
          weekDemandContribs.get(pt.weekCode)!.push({
            projectId: Number(proj.id),
            projectCode: String(proj.project_code),
            projectName: String(proj.name),
            pmUserId: proj.pm_user_id ? Number(proj.pm_user_id) : null,
            isPresales: Number(proj.is_presales || 0) === 1,
            cycleTag: String(proj.cycle_tag || '标准'),
            importanceTag: String(proj.importance_tag || '标准'),
            stageId: win.stageId,
            stageName: win.stageName,
            startDate: win.startDate,
            endDate: win.endDate,
            isAutoWindow: win.isAutoWindow,
            curve: win.curve,
            hasManualOverride: pt.isManualOverride,
            manualOverrides: win.manualOverrides,
            series: sh.series,
            jobRole: sh.jobRole,
            expLevel: sh.expLevel,
            isKeyRole: sh.isKeyRole,
            keyRoleType: sh.keyRoleType,
            hours: sliceH,
            standardCost: Math.round(sliceH * sh.standardRate),
          });
        });
      }
    }
  }

  // 4. Load Engineers, Weekly Quotas, and HR Future Supply Adjustments
  const engineers = db.prepare(`SELECT * FROM engineers WHERE COALESCE(is_active, 1) = 1 ORDER BY id ASC`).all() as Record<string, any>[];
  const quotaRows = db
    .prepare(`SELECT * FROM weekly_quotas`)
    .all() as Record<string, any>[];
  const quotaByEngWeek = new Map<string, Record<string, any>>();
  for (const q of quotaRows) {
    quotaByEngWeek.set(`${q.engineer_id}:${normalizeWeekCode(q.week_code)}`, q);
  }

  const futureRows = db
    .prepare(`SELECT * FROM future_supply_adjustments ORDER BY id ASC`)
    .all() as Record<string, any>[];

  const weekPersonRows = futureRows.filter((r) => r.scope_type === 'week_person');
  const monthRoleRows = futureRows.filter((r) => r.scope_type === 'month_role');

  const matchesFilter = (item: {
    series: RoleSeries;
    isKeyRole: boolean;
    keyRoleType: KeyRoleType | '';
  }): boolean => {
    if (filterSeries && item.series !== filterSeries) return false;
    if (filterKeyRoleType && item.keyRoleType !== filterKeyRoleType) return false;
    if (keyRoleOnly && !item.isKeyRole) return false;
    return true;
  };

  interface WeekSupplyDemandStats {
    weekCode: string;
    demandHours: number;
    demandCost: number;
    demandHeadcount: number;
    normalSupplyHours: number;
    effectiveSupplyHours: number;
    supplyHeadcount: number;
    normalGapHours: number;
    normalGapRate: number;
    effectiveGapHours: number;
    tensionStatus: '紧张' | '正常' | '闲置';
    overtimeMode: '正常40h' | '周六48h' | '周日56h';
    satOtStdHours: number;
    satOtHeadcount: number;
    satOtBaseHours: number;
    sunOtStdHours: number;
    sunOtHeadcount: number;
    sunOtBaseHours: number;
    remainingHardGapHours: number;
    avgPersonWeekStdHours: number;
    seriesDemand: Record<RoleSeries, number>;
    keyRoleDemandHours: number;
    drilldownStages: any[];
  }

  const buildSupplyPoolForWeek = (wc: string, includeMonthRole = true): SupplyPoolUnit[] => {
    const units: SupplyPoolUnit[] = [];
    const wcMonthBreakdown = getIsoWeekMonthWeekdayBreakdown(wc);

    for (const eng of engineers) {
      if (eng.status === '休假') continue;
      const role = String(eng.job_role || '机械');
      const expLvl = normalizeExpLevel(eng.exp_level) || String(eng.exp_level || '工程师');
      const sTag = getRoleSeries(role);
      const isKey = isDefaultKeyRole(role, expLvl);
      const kLabel = getKeyRoleLabel(role, expLvl, isKey);
      const { targetUtilization } = getRateAndUtil(expLvl);

      const q = quotaByEngWeek.get(`${eng.id}:${wc}`);
      const personAdjs = weekPersonRows.filter(
        (r) => normalizeWeekCode(r.period_key) === wc && Number(r.engineer_id) === Number(eng.id)
      );
      if (personAdjs.some((a) => a.change_type === '调出')) {
        continue;
      }

      const adjLeave = personAdjs
        .filter((a) => a.change_type === '请假')
        .reduce((s, a) => s + Math.max(0, Number(a.delta_base_hours || 0)), 0);
      const quotaLeave = Number(q?.leave_hours || 0);
      const dedupedLeave = Math.max(quotaLeave, adjLeave);
      const weekdayBase = q ? Number(q.weekday_hours ?? 40) : 40;
      const netBase = Math.max(0, weekdayBase - dedupedLeave);

      units.push({
        series: sTag,
        jobRole: role,
        expLevel: expLvl,
        isKeyRole: isKey,
        keyRoleType: kLabel,
        targetUtilization,
        baseWeekdayHours: netBase,
        satBaseHours: netBase > 0 ? 8 : 0,
        sunBaseHours: netBase > 0 ? 8 : 0,
      });
    }

    // 短期未来入职占位
    for (const adj of weekPersonRows) {
      if (normalizeWeekCode(adj.period_key) !== wc || adj.change_type !== '新入职') continue;
      const role = String(adj.job_role || '机械');
      const expLvl = normalizeExpLevel(adj.exp_level) || String(adj.exp_level || '工程师');
      const sTag = getRoleSeries(role);
      const isKey = Number(adj.is_key_role || 0) === 1;
      const kLabel = getKeyRoleLabel(role, expLvl, isKey);
      const { targetUtilization } = getRateAndUtil(expLvl);
      const hc = Math.max(1, Number(adj.delta_headcount || 1));
      const baseH = Number(adj.delta_base_hours || 0) > 0 ? Number(adj.delta_base_hours) : 40 * hc;
      units.push({
        series: sTag,
        jobRole: role,
        expLevel: expLvl,
        isKeyRole: isKey,
        keyRoleType: kLabel,
        targetUtilization,
        baseWeekdayHours: baseH,
        satBaseHours: 8 * hc,
        sunBaseHours: 8 * hc,
      });
    }

    // 中长期按月增减员按工作日比例映射至该周（月视图聚合时改由目标月份直接一次计入，避免双重折算）
    if (includeMonthRole) {
      for (const { month, weekdays } of wcMonthBreakdown) {
        const mRatio = weekdays / 5;
        for (const adj of monthRoleRows) {
          if (String(adj.period_key).trim() !== month) continue;
          const role = String(adj.job_role || '机械');
          const expLvl = normalizeExpLevel(adj.exp_level) || String(adj.exp_level || '工程师');
          const sTag = getRoleSeries(role);
          const isKey = Number(adj.is_key_role || 0) === 1;
          const kLabel = getKeyRoleLabel(role, expLvl, isKey);
          const { targetUtilization } = getRateAndUtil(expLvl);
          const signedHc =
            adj.change_type === '减员'
              ? -Math.abs(Number(adj.delta_headcount || 0))
              : Number(adj.delta_headcount || 0);
          units.push({
            series: sTag,
            jobRole: role,
            expLevel: expLvl,
            isKeyRole: isKey,
            keyRoleType: kLabel,
            targetUtilization,
            baseWeekdayHours: signedHc * 40 * mRatio,
            satBaseHours: signedHc * 8 * mRatio,
            sunBaseHours: signedHc * 8 * mRatio,
          });
        }
      }
    }

    return units;
  };

  const computeTensionMetrics = (
    demandHours: number,
    demandCost: number,
    supplyUnits: SupplyPoolUnit[],
    fallbackUtil: number
  ) => {
    const roleSums = new Map<string, { base: number; std: number; sat: number; sun: number }>();
    for (const u of supplyUnits) {
      const k = u.jobRole || '其他';
      const cur = roleSums.get(k) || { base: 0, std: 0, sat: 0, sun: 0 };
      cur.base += u.baseWeekdayHours;
      cur.std += u.baseWeekdayHours * u.targetUtilization;
      cur.sat += u.satBaseHours * u.targetUtilization;
      cur.sun += u.sunBaseHours * u.targetUtilization;
      roleSums.set(k, cur);
    }
    let rawBaseSum = 0;
    let normalSum = 0;
    let satSum = 0;
    let sunSum = 0;
    for (const rs of roleSums.values()) {
      rawBaseSum += Math.max(0, rs.base);
      normalSum += Math.max(0, rs.std);
      satSum += Math.max(0, rs.sat);
      sunSum += Math.max(0, rs.sun);
    }
    const normalSupply = Math.round(normalSum * 10) / 10;
    const satCap = Math.round(satSum * 10) / 10;
    const sunCap = Math.round(sunSum * 10) / 10;

    const posUnits = supplyUnits.filter((u) => u.baseWeekdayHours > 0);
    const posBaseSum = posUnits.reduce((s, u) => s + u.baseWeekdayHours, 0);
    const posStdSum = posUnits.reduce((s, u) => s + u.baseWeekdayHours * u.targetUtilization, 0);
    const rawAvgUtil =
      posBaseSum > 0
        ? posStdSum / posBaseSum
        : posUnits.length > 0
        ? posUnits.reduce((s, u) => s + u.targetUtilization, 0) / posUnits.length
        : fallbackUtil;
    const avgUtil = Math.min(1.0, Math.max(0.4, rawAvgUtil));

    // 单人周标准工时（按 FTE 满勤 40h × 加权利用率口径，避免跨月折算或多人占位导致人头失真）
    const avgPersonWeekStdHours =
      Math.round(40 * (avgUtil > 0 ? avgUtil : fallbackUtil || 0.8) * 100) / 100 || 32;

    const normalGap = Math.round((demandHours - normalSupply) * 10) / 10;
    const normalGapRate =
      normalSupply > 0 ? Math.round((normalGap / normalSupply) * 1000) / 1000 : demandHours > 0 ? 1 : 0;

    const tensionStatus: '紧张' | '正常' | '闲置' =
      normalGapRate > 0.15 || (normalSupply === 0 && demandHours > 0)
        ? '紧张'
        : normalGapRate < -0.2
        ? '闲置'
        : '正常';

    let overtimeMode: '正常40h' | '周六48h' | '周日56h' = '正常40h';
    let effectiveSupply = normalSupply;
    let satOtStdHours = 0;
    let sunOtStdHours = 0;

    if (tensionStatus === '紧张') {
      const deficit = Math.max(0, demandHours - normalSupply);
      if (satCap > 0) {
        satOtStdHours = Math.round(Math.min(deficit, satCap) * 10) / 10;
        effectiveSupply = Math.round((normalSupply + satCap) * 10) / 10;
        overtimeMode = '周六48h';
      }

      if (demandHours > effectiveSupply && sunCap > 0) {
        const deficitAfterSat = Math.max(0, demandHours - effectiveSupply);
        sunOtStdHours = Math.round(Math.min(deficitAfterSat, sunCap) * 10) / 10;
        effectiveSupply = Math.round((effectiveSupply + sunCap) * 10) / 10;
        overtimeMode = '周日56h';
      }
    }

    const dayStdPerPerson = Math.max(1, 8 * (avgUtil || 0.8));
    const satOtHeadcount = satOtStdHours > 0 ? Math.ceil(satOtStdHours / dayStdPerPerson) : 0;
    const sunOtHeadcount = sunOtStdHours > 0 ? Math.ceil(sunOtStdHours / dayStdPerPerson) : 0;
    const satOtBaseHours = satOtHeadcount * 8;
    const sunOtBaseHours = sunOtHeadcount * 8;

    const effectiveGap = Math.round((demandHours - effectiveSupply) * 10) / 10;
    const maxSupply56h = Math.round((normalSupply + satCap + sunCap) * 10) / 10;
    const remainingHardGap = Math.max(0, Math.round((demandHours - maxSupply56h) * 10) / 10);

    return {
      demandHours: Math.round(demandHours * 10) / 10,
      demandCost: Math.round(demandCost),
      demandHeadcount: Math.round((demandHours / avgPersonWeekStdHours) * 100) / 100,
      normalSupplyHours: normalSupply,
      effectiveSupplyHours: effectiveSupply,
      supplyHeadcount: Math.round((effectiveSupply / avgPersonWeekStdHours) * 100) / 100,
      normalGapHours: normalGap,
      normalGapRate,
      effectiveGapHours: effectiveGap,
      tensionStatus,
      overtimeMode,
      satOtStdHours,
      satOtHeadcount,
      satOtBaseHours,
      sunOtStdHours,
      sunOtHeadcount,
      sunOtBaseHours,
      remainingHardGapHours: remainingHardGap,
      avgPersonWeekStdHours,
    };
  };

  // Compute weekly metrics + overtime tables by series and by role
  const weekStatsList: WeekSupplyDemandStats[] = [];
  const overtimeBySeries: any[] = [];
  const overtimeByRole: any[] = [];

  for (const wc of coverWeeks) {
    const allContribs = weekDemandContribs.get(wc) || [];
    const filteredContribs = allContribs.filter(matchesFilter);
    const supplyPoolAll = buildSupplyPoolForWeek(wc);
    const filteredSupply = supplyPoolAll.filter(matchesFilter);

    const demandHours = filteredContribs.reduce((s, c) => s + c.hours, 0);
    const demandCost = filteredContribs.reduce((s, c) => s + c.standardCost, 0);

    // Fallback util weighted by demand if supply pool is empty
    const demandUtilWeighted =
      demandHours > 0
        ? filteredContribs.reduce((s, c) => s + c.hours * getRateAndUtil(c.expLevel).targetUtilization, 0) /
          demandHours
        : 0.8;

    const metrics = computeTensionMetrics(demandHours, demandCost, filteredSupply, demandUtilWeighted);

    const seriesDemand: Record<RoleSeries, number> = {
      机械系列: 0,
      电气系列: 0,
      软件系列: 0,
      其他系列: 0,
    };
    let keyRoleDemandHours = 0;
    for (const c of filteredContribs) {
      seriesDemand[c.series] = Math.round((seriesDemand[c.series] + c.hours) * 10) / 10;
      if (c.isKeyRole) {
        keyRoleDemandHours = Math.round((keyRoleDemandHours + c.hours) * 10) / 10;
      }
    }

    // Aggregate stage drilldown entries per (projectId, stageName)
    const stageMap = new Map<string, any>();
    for (const c of filteredContribs) {
      const k = `${c.projectId}:${c.stageName}`;
      if (!stageMap.has(k)) {
        stageMap.set(k, {
          projectId: c.projectId,
          projectCode: c.projectCode,
          projectName: c.projectName,
          pmUserId: c.pmUserId,
          isPresales: c.isPresales,
          cycleTag: c.cycleTag,
          importanceTag: c.importanceTag,
          stageId: c.stageId,
          stageName: c.stageName,
          startDate: c.startDate,
          endDate: c.endDate,
          isAutoWindow: c.isAutoWindow,
          curve: c.curve,
          hasManualOverride: c.hasManualOverride,
          manualOverrides: c.manualOverrides || {},
          hours: 0,
          standardCost: 0,
          keyRoleHours: 0,
          seriesHours: { 机械系列: 0, 电气系列: 0, 软件系列: 0, 其他系列: 0 } as Record<RoleSeries, number>,
        });
      }
      const entry = stageMap.get(k)!;
      entry.hours = Math.round((entry.hours + c.hours) * 10) / 10;
      entry.standardCost = Math.round(entry.standardCost + c.standardCost);
      entry.seriesHours[c.series] = Math.round((entry.seriesHours[c.series] + c.hours) * 10) / 10;
      if (c.isKeyRole) {
        entry.keyRoleHours = Math.round((entry.keyRoleHours + c.hours) * 10) / 10;
      }
      if (c.hasManualOverride) entry.hasManualOverride = true;
    }

    weekStatsList.push({
      weekCode: wc,
      ...metrics,
      seriesDemand,
      keyRoleDemandHours,
      drilldownStages: Array.from(stageMap.values()).sort((a, b) => b.hours - a.hours),
    });

    // Overtime reference rows per Series (for HR)
    for (const sName of ROLE_SERIES) {
      if (filterSeries && sName !== filterSeries) continue;
      const sContribs = allContribs.filter(
        (c) => c.series === sName && (!keyRoleOnly || c.isKeyRole) && (!filterKeyRoleType || c.keyRoleType === filterKeyRoleType)
      );
      const sSupply = supplyPoolAll.filter(
        (u) => u.series === sName && (!keyRoleOnly || u.isKeyRole) && (!filterKeyRoleType || u.keyRoleType === filterKeyRoleType)
      );
      const sDemandH = sContribs.reduce((s, c) => s + c.hours, 0);
      const sDemandC = sContribs.reduce((s, c) => s + c.standardCost, 0);
      const sM = computeTensionMetrics(sDemandH, sDemandC, sSupply, 0.8);
      overtimeBySeries.push({
        weekCode: wc,
        category: sName,
        ...sM,
      });
    }

    // Overtime reference rows per JobRole (for HR)
    for (const roleName of JOB_ROLES) {
      const roleSeries = getRoleSeries(roleName);
      if (filterSeries && roleSeries !== filterSeries) continue;
      const rContribs = allContribs.filter(
        (c) => c.jobRole === roleName && (!keyRoleOnly || c.isKeyRole) && (!filterKeyRoleType || c.keyRoleType === filterKeyRoleType)
      );
      const rSupply = supplyPoolAll.filter(
        (u) => u.jobRole === roleName && (!keyRoleOnly || u.isKeyRole) && (!filterKeyRoleType || u.keyRoleType === filterKeyRoleType)
      );
      const rDemandH = rContribs.reduce((s, c) => s + c.hours, 0);
      const rDemandC = rContribs.reduce((s, c) => s + c.standardCost, 0);
      if (rDemandH <= 0 && rSupply.length === 0) continue;
      const rM = computeTensionMetrics(rDemandH, rDemandC, rSupply, 0.8);
      overtimeByRole.push({
        weekCode: wc,
        category: roleName,
        series: roleSeries,
        ...rM,
      });
    }
  }

  // 5. Build final buckets (week or month aggregated by exact stage overlap & monthly supply)
  let finalBuckets: any[];
  if (granularity === 'week') {
    finalBuckets = weekStatsList;
  } else {
    const monthBucketSet = new Set(displayBuckets);
    const monthAcc = new Map<string, any>();
    for (const m of displayBuckets) {
      monthAcc.set(m, {
        weekCode: m,
        demandHours: 0,
        demandCost: 0,
        normalSupplyHours: 0,
        satCapHours: 0,
        sunCapHours: 0,
        roleSupply: new Map<string, { normal: number; sat: number; sun: number }>(),
        avgPersonWeekStdWeighted: 0,
        weightSum: 0,
        utilWeightSum: 0,
        utilBaseSum: 0,
        seriesDemand: { 机械系列: 0, 电气系列: 0, 软件系列: 0, 其他系列: 0 },
        keyRoleDemandHours: 0,
        drillMap: new Map<string, any>(),
      });
    }

    const computeContribMonthWeights = (wc: string, startD: string, endD: string) => {
      const range = weekCodeToDateRange(wc);
      const ovStart = range.start > startD ? range.start : startD;
      const ovEnd = range.end < endD ? range.end : endD;
      const monthDays = new Map<string, number>();
      if (ovStart <= ovEnd) {
        const cur = new Date(`${ovStart}T00:00:00Z`);
        const endObj = new Date(`${ovEnd}T00:00:00Z`);
        while (cur <= endObj) {
          const dow = cur.getUTCDay();
          if (dow >= 1 && dow <= 5) {
            const m = cur.toISOString().slice(0, 7);
            monthDays.set(m, (monthDays.get(m) || 0) + 1);
          }
          cur.setUTCDate(cur.getUTCDate() + 1);
        }
      }
      const totalOvDays = Array.from(monthDays.values()).reduce((s, v) => s + v, 0);
      if (totalOvDays > 0) {
        return Array.from(monthDays.entries()).map(([month, days]) => ({ month, ratio: days / totalOvDays }));
      }
      const fallback = getIsoWeekMonthWeekdayBreakdown(wc);
      const totalFb = fallback.reduce((s, x) => s + x.weekdays, 0) || 1;
      return fallback.map((x) => ({ month: x.month, ratio: x.weekdays / totalFb }));
    };

    for (const ws of weekStatsList) {
      const breakdown = getIsoWeekMonthWeekdayBreakdown(ws.weekCode);
      const basePoolNoMonth = buildSupplyPoolForWeek(ws.weekCode, false).filter(matchesFilter);

      for (const { month, weekdays } of breakdown) {
        if (!monthBucketSet.has(month)) continue;
        const ratio = weekdays / 5;
        const mAcc = monthAcc.get(month)!;
        for (const u of basePoolNoMonth) {
          const rKey = u.jobRole || '其他';
          const cur = mAcc.roleSupply.get(rKey) || { normal: 0, sat: 0, sun: 0 };
          cur.normal += u.baseWeekdayHours * u.targetUtilization * ratio;
          cur.sat += u.satBaseHours * u.targetUtilization * ratio;
          cur.sun += u.sunBaseHours * u.targetUtilization * ratio;
          mAcc.roleSupply.set(rKey, cur);
        }
        mAcc.avgPersonWeekStdWeighted += ws.avgPersonWeekStdHours * ratio;
        mAcc.weightSum += ratio;
      }

      // Allocate each contribution by actual stage-weekday overlap within each month (prevents cross-month leakage)
      const filteredContribs = (weekDemandContribs.get(ws.weekCode) || []).filter(matchesFilter);
      for (const c of filteredContribs) {
        const shares = computeContribMonthWeights(
          ws.weekCode,
          c.allocStartDate || c.startDate,
          c.allocEndDate || c.endDate
        );
        for (const { month, ratio } of shares) {
          if (!monthBucketSet.has(month) || ratio <= 0) continue;
          const mAcc = monthAcc.get(month)!;
          const hPart = c.hours * ratio;
          const cPart = c.standardCost * ratio;
          mAcc.demandHours += hPart;
          mAcc.demandCost += cPart;
          mAcc.seriesDemand[c.series] += hPart;
          if (c.isKeyRole) mAcc.keyRoleDemandHours += hPart;

          const dk = `${c.projectId}:${c.stageName}`;
          if (!mAcc.drillMap.has(dk)) {
            mAcc.drillMap.set(dk, {
              projectId: c.projectId,
              projectCode: c.projectCode,
              projectName: c.projectName,
              pmUserId: c.pmUserId,
              isPresales: c.isPresales,
              cycleTag: c.cycleTag,
              importanceTag: c.importanceTag,
              stageId: c.stageId,
              stageName: c.stageName,
              startDate: c.startDate,
              endDate: c.endDate,
              isAutoWindow: c.isAutoWindow,
              curve: c.curve,
              hasManualOverride: c.hasManualOverride,
              manualOverrides: c.manualOverrides || {},
              hours: 0,
              standardCost: 0,
              keyRoleHours: 0,
              seriesHours: { 机械系列: 0, 电气系列: 0, 软件系列: 0, 其他系列: 0 },
            });
          }
          const md = mAcc.drillMap.get(dk)!;
          if (c.hasManualOverride) md.hasManualOverride = true;
          md.hours = Math.round((md.hours + hPart) * 10) / 10;
          md.standardCost = Math.round(md.standardCost + cPart);
          if (c.isKeyRole) md.keyRoleHours = Math.round((md.keyRoleHours + hPart) * 10) / 10;
          md.seriesHours[c.series] = Math.round((md.seriesHours[c.series] + hPart) * 10) / 10;
        }
      }
    }

    // Apply month_role adjustments ONCE directly to their target month (no double attenuation)
    for (const m of displayBuckets) {
      const mAcc = monthAcc.get(m)!;
      const monthWeekdays = getMonthWeekdaysCount(m) || 20;
      const monthFteWeeks = monthWeekdays / 5;
      for (const adj of monthRoleRows) {
        if (String(adj.period_key).trim() !== m) continue;
        const role = String(adj.job_role || '机械');
        const expLvl = normalizeExpLevel(adj.exp_level) || String(adj.exp_level || '工程师');
        const sTag = getRoleSeries(role);
        const isKey = Number(adj.is_key_role || 0) === 1;
        const kLabel = getKeyRoleLabel(role, expLvl, isKey);
        if (!matchesFilter({ series: sTag, isKeyRole: isKey, keyRoleType: kLabel })) continue;
        const { targetUtilization } = getRateAndUtil(expLvl);
        const signedHc =
          adj.change_type === '减员'
            ? -Math.abs(Number(adj.delta_headcount || 0))
            : Number(adj.delta_headcount || 0);
        const rKey = role || '其他';
        const cur = mAcc.roleSupply.get(rKey) || { normal: 0, sat: 0, sun: 0 };
        cur.normal += signedHc * 40 * monthFteWeeks * targetUtilization;
        cur.sat += signedHc * 8 * monthFteWeeks * targetUtilization;
        cur.sun += signedHc * 8 * monthFteWeeks * targetUtilization;
        mAcc.roleSupply.set(rKey, cur);
      }
    }

    finalBuckets = displayBuckets.map((m) => {
      const a = monthAcc.get(m)!;
      const dH = Math.round(a.demandHours * 10) / 10;
      let rawNSup = 0;
      let rawSatCap = 0;
      let rawSunCap = 0;
      for (const rs of (a.roleSupply as Map<string, { normal: number; sat: number; sun: number }>).values()) {
        rawNSup += Math.max(0, rs.normal);
        rawSatCap += Math.max(0, rs.sat);
        rawSunCap += Math.max(0, rs.sun);
      }
      const nSup = Math.round(rawNSup * 10) / 10;
      const satCap = Math.round(rawSatCap * 10) / 10;
      const sunCap = Math.round(rawSunCap * 10) / 10;
      const nGap = Math.round((dH - nSup) * 10) / 10;
      const nGapRate = nSup > 0 ? Math.round((nGap / nSup) * 1000) / 1000 : dH > 0 ? 1 : 0;
      const tensionStatus: '紧张' | '正常' | '闲置' =
        nGapRate > 0.15 || (nSup === 0 && dH > 0) ? '紧张' : nGapRate < -0.2 ? '闲置' : '正常';

      let overtimeMode: '正常40h' | '周六48h' | '周日56h' = '正常40h';
      let eSup = nSup;
      let satOtStdHours = 0;
      let sunOtStdHours = 0;
      if (tensionStatus === '紧张') {
        const deficit = Math.max(0, dH - nSup);
        if (satCap > 0) {
          satOtStdHours = Math.round(Math.min(deficit, satCap) * 10) / 10;
          eSup = Math.round((nSup + satCap) * 10) / 10;
          overtimeMode = '周六48h';
        }
        if (dH > eSup && sunCap > 0) {
          const deficitAfterSat = Math.max(0, dH - eSup);
          sunOtStdHours = Math.round(Math.min(deficitAfterSat, sunCap) * 10) / 10;
          eSup = Math.round((eSup + sunCap) * 10) / 10;
          overtimeMode = '周日56h';
        }
      }

      const monthWeekdays = getMonthWeekdaysCount(m) || 20;
      const avgWeekStd = a.weightSum > 0 ? a.avgPersonWeekStdWeighted / a.weightSum : 32;
      const avgUtil = Math.min(1.0, Math.max(0.4, avgWeekStd / 40));
      const dayStdPerPerson = Math.max(1, 8 * avgUtil);
      const satOtHeadcount = satOtStdHours > 0 ? Math.ceil(satOtStdHours / dayStdPerPerson) : 0;
      const sunOtHeadcount = sunOtStdHours > 0 ? Math.ceil(sunOtStdHours / dayStdPerPerson) : 0;
      const personMonthStd = Math.max(1, (avgWeekStd * monthWeekdays) / 5);
      const maxSupply56h = Math.round((nSup + satCap + sunCap) * 10) / 10;

      return {
        weekCode: m,
        demandHours: dH,
        demandCost: Math.round(a.demandCost),
        demandHeadcount: Math.round((dH / personMonthStd) * 100) / 100,
        normalSupplyHours: nSup,
        effectiveSupplyHours: eSup,
        supplyHeadcount: Math.round((eSup / personMonthStd) * 100) / 100,
        normalGapHours: nGap,
        normalGapRate: nGapRate,
        effectiveGapHours: Math.round((dH - eSup) * 10) / 10,
        tensionStatus,
        overtimeMode,
        satOtStdHours,
        satOtHeadcount,
        satOtBaseHours: satOtHeadcount * 8,
        sunOtStdHours,
        sunOtHeadcount,
        sunOtBaseHours: sunOtHeadcount * 8,
        remainingHardGapHours: Math.max(0, Math.round((dH - maxSupply56h) * 10) / 10),
        avgPersonWeekStdHours: Math.round(avgWeekStd * 100) / 100,
        seriesDemand: {
          机械系列: Math.round(a.seriesDemand.机械系列 * 10) / 10,
          电气系列: Math.round(a.seriesDemand.电气系列 * 10) / 10,
          软件系列: Math.round(a.seriesDemand.软件系列 * 10) / 10,
          其他系列: Math.round(a.seriesDemand.其他系列 * 10) / 10,
        },
        keyRoleDemandHours: Math.round(a.keyRoleDemandHours * 10) / 10,
        drilldownStages: Array.from(a.drillMap.values()).sort((x: any, y: any) => y.hours - x.hours),
      };
    });
  }

  // 6. Summary & 4-series conservation verification
  const totalDemandHours = Math.round(finalBuckets.reduce((s, b) => s + b.demandHours, 0) * 10) / 10;
  const totalDemandCost = Math.round(finalBuckets.reduce((s, b) => s + b.demandCost, 0));
  const totalNormalSupplyHours = Math.round(finalBuckets.reduce((s, b) => s + b.normalSupplyHours, 0) * 10) / 10;
  const totalEffectiveSupplyHours = Math.round(finalBuckets.reduce((s, b) => s + b.effectiveSupplyHours, 0) * 10) / 10;
  const totalHardGapHours = Math.round(finalBuckets.reduce((s, b) => s + b.remainingHardGapHours, 0) * 10) / 10;
  const tightCount = finalBuckets.filter((b) => b.tensionStatus === '紧张').length;
  const idleCount = finalBuckets.filter((b) => b.tensionStatus === '闲置').length;

  const seriesTotals: Record<RoleSeries, number> = {
    机械系列: Math.round(finalBuckets.reduce((s, b) => s + b.seriesDemand.机械系列, 0) * 10) / 10,
    电气系列: Math.round(finalBuckets.reduce((s, b) => s + b.seriesDemand.电气系列, 0) * 10) / 10,
    软件系列: Math.round(finalBuckets.reduce((s, b) => s + b.seriesDemand.软件系列, 0) * 10) / 10,
    其他系列: Math.round(finalBuckets.reduce((s, b) => s + b.seriesDemand.其他系列, 0) * 10) / 10,
  };
  const fourSeriesSum =
    Math.round(
      (seriesTotals.机械系列 + seriesTotals.电气系列 + seriesTotals.软件系列 + seriesTotals.其他系列) *
        10
    ) / 10;
  const keyRoleTotalHours = Math.round(finalBuckets.reduce((s, b) => s + b.keyRoleDemandHours, 0) * 10) / 10;

  return {
    granularity,
    startWeek,
    horizon,
    filters: {
      series: filterSeries,
      keyRoleOnly,
      keyRoleType: filterKeyRoleType,
      projectId: filterProjectId || null,
      lifecycle,
    },
    summary: {
      totalDemandHours,
      totalDemandCost,
      totalNormalSupplyHours,
      totalEffectiveSupplyHours,
      totalHardGapHours,
      tightCount,
      idleCount,
      avgDemandHeadcount:
        finalBuckets.length > 0
          ? Math.round((finalBuckets.reduce((s, b) => s + b.demandHeadcount, 0) / finalBuckets.length) * 100) / 100
          : 0,
      avgSupplyHeadcount:
        finalBuckets.length > 0
          ? Math.round((finalBuckets.reduce((s, b) => s + b.supplyHeadcount, 0) / finalBuckets.length) * 100) / 100
          : 0,
    },
    seriesVerification: {
      seriesTotals,
      fourSeriesSum,
      totalDemandHours,
      diff: Math.round((fourSeriesSum - totalDemandHours) * 10) / 10,
      keyRoleTotalHours,
    },
    buckets: finalBuckets,
    overtimeBySeries: overtimeBySeries.filter((r) => coverWeekSet.has(r.weekCode)),
    overtimeByRole: overtimeByRole.filter((r) => coverWeekSet.has(r.weekCode)),
    projectOptions: allProjectsForDropdown.map((p) => ({
      id: p.id,
      projectCode: p.project_code,
      name: p.name,
      isPresales: Number(p.is_presales || 0) === 1,
      cycleTag: p.cycle_tag || '标准',
      importanceTag: p.importance_tag || '标准',
      customerName: p.customer_name || '',
      departmentName: p.department_name || '',
      productName: p.product_name || '',
      customerBusiness: p.customer_business || '',
      bdName: p.bd_name || '',
      buName: p.bu_name || '',
    })),
  };
}
