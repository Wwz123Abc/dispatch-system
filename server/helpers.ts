import { db } from './db.js';
import { DEFAULT_LEVEL_CONFIG, getIsoWeekDays, normalizeExpLevel, type ExpLevel } from '../src/shared/domain.js';

export function nextCode(prefix: string, table: string, column: string): string {
  const row = db
    .prepare(`SELECT COALESCE(MAX(id), 0) as max_id FROM ${table}`)
    .get() as { max_id: number };
  const seq = String((row?.max_id || 0) + 1).padStart(4, '0');
  const checkStmt = db.prepare(`SELECT 1 FROM ${table} WHERE ${column} = ? LIMIT 1`);
  for (let attempt = 0; attempt < 20; attempt++) {
    const rand = Math.floor(100 + Math.random() * 900);
    const candidate = `${prefix}-${seq}-${rand}`;
    if (!checkStmt.get(candidate)) return candidate;
  }
  const tsTail = String(Date.now()).slice(-4);
  return `${prefix}-${seq}-${tsTail}`;
}

export function normalizeIsoDate(raw: unknown): string {
  return String(raw ?? '').trim();
}

export function normalizeWeekCode(raw: unknown): string {
  return String(raw ?? '').trim().toUpperCase();
}

export function isValidIsoDate(dateStr: string): boolean {
  if (typeof dateStr !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function getIsoWeeksInYear(year: number): number {
  const dec28 = new Date(Date.UTC(year, 11, 28));
  const dayNum = dec28.getUTCDay() || 7;
  dec28.setUTCDate(dec28.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(dec28.getUTCFullYear(), 0, 1));
  return Math.ceil(((dec28.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

export function isValidWeekCode(weekCode: string): boolean {
  if (typeof weekCode !== 'string') return false;
  const m = /^(\d{4})-W(\d{2})$/.exec(weekCode);
  if (!m) return false;
  const year = Number(m[1]);
  const week = Number(m[2]);
  if (year < 1970 || year > 2100) return false;
  return week >= 1 && week <= getIsoWeeksInYear(year);
}

export function dateToWeekCode(dateStr: string): string {
  if (!isValidIsoDate(dateStr)) {
    throw new Error(`无效日期：${dateStr}`);
  }
  const [y, m, d] = dateStr.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1, d));
  const dayNum = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((target.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${target.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function countWeekdaysBetween(startDate: string, endDate: string): number {
  if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate)) {
    return 0;
  }
  const s = new Date(`${startDate}T00:00:00Z`);
  const e = new Date(`${endDate}T00:00:00Z`);
  if (e < s) {
    return 0;
  }
  const totalDays = Math.floor((e.getTime() - s.getTime()) / 86400000) + 1;
  const fullWeeks = Math.floor(totalDays / 7);
  const rem = totalDays % 7;
  const startDow = s.getUTCDay();
  let extra = 0;
  for (let i = 0; i < rem; i++) {
    const dow = (startDow + i) % 7;
    if (dow >= 1 && dow <= 5) extra++;
  }
  return fullWeeks * 5 + extra;
}

export function escapeCsvCell(val: unknown): string {
  if (val === null || val === undefined) return '';
  let s = String(val);
  if (typeof val !== 'number' && /^[\s]*[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function weekCodeToDateRange(weekCode: string): { start: string; end: string } {
  if (!isValidWeekCode(weekCode)) {
    throw new Error(`无效周次：${weekCode}`);
  }
  const match = /^(\d{4})-W(\d{2})$/.exec(weekCode)!;
  const year = Number(match[1]);
  const week = Number(match[2]);
  const simple = new Date(Date.UTC(year, 0, 1 + (week - 1) * 7));
  const dow = simple.getUTCDay() || 7;
  const monday = new Date(simple);
  if (dow <= 4) {
    monday.setUTCDate(simple.getUTCDate() - dow + 1);
  } else {
    monday.setUTCDate(simple.getUTCDate() + 8 - dow);
  }
  const friday = new Date(monday);
  friday.setUTCDate(monday.getUTCDate() + 4);
  return {
    start: monday.toISOString().slice(0, 10),
    end: friday.toISOString().slice(0, 10),
  };
}

export function getLevelBenchmark(expLevel: string): {
  benchmarkRate: number;
  targetUtilization: number;
} {
  const normalized = normalizeExpLevel(expLevel) || '工程师';
  const row = db
    .prepare(
      `SELECT benchmark_rate, target_utilization FROM level_benchmarks WHERE exp_level = ?`
    )
    .get(normalized) as
    | { benchmark_rate: number; target_utilization: number }
    | undefined;
  if (row) {
    return {
      benchmarkRate: row.benchmark_rate,
      targetUtilization: row.target_utilization,
    };
  }
  const fallback =
    DEFAULT_LEVEL_CONFIG[normalized] || DEFAULT_LEVEL_CONFIG['工程师'];
  return fallback;
}

export interface QuotaSummary {
  quotaId: number;
  engineerId: number;
  engineerName: string;
  expLevel: string;
  weekCode: string;
  dutyStartDate: string;
  dutyEndDate: string;
  weekdayHours: number;
  leaveHours: number;
  satOvertimeHours: number;
  satOvertimeStatus: string;
  satOvertimeReason: string;
  satOvertimeApprover: string;
  satProjectId: number | null;
  satProjectName: string;
  satProjectPmUserId: number | null;
  satIsPmSelf: boolean;
  sunOvertimeHours: number;
  sunOvertimeStatus: string;
  sunOvertimeReason: string;
  sunOvertimeApprover: string;
  sunProjectId: number | null;
  sunProjectName: string;
  sunProjectPmUserId: number | null;
  sunIsPmSelf: boolean;
  approvedOvertimeHours: number;
  effectiveWeekdayHours: number;
  effectiveOvertimeHours: number;
  maxReportableHours: number;
  targetUtilization: number;
  recommendedQuota: number; // 即周可派工上限 & 周推荐报工额度
  dispatchedHours: number;
  dispatchRemainingCapacity: number;
  isOverDispatched: boolean;
  reportedHours: number;
  remainingReportQuota: number;
  nonProjectReservedHours: number;
  nonProjectReservedIsCustom: boolean;
  nonProjectDefaultReservedHours: number;
  nonProjectApprovedHours: number;
  nonProjectPendingHours: number;
  nonProjectReportedHours: number;
  nonProjectRemainingQuota: number;
  nonProjectExceedHours: number;
}

export function ensureWeeklyQuotaRow(engineerId: number, weekCode: string): number {
  const cleanWeek = normalizeWeekCode(weekCode);
  if (!isValidWeekCode(cleanWeek)) {
    throw new Error(`无效周次：${weekCode}`);
  }
  const existing = db
    .prepare(
      `SELECT id FROM weekly_quotas
       WHERE engineer_id = ? AND UPPER(TRIM(week_code)) = ?
       ORDER BY CASE WHEN week_code = ? THEN 0 ELSE 1 END, id DESC
       LIMIT 1`
    )
    .get(engineerId, cleanWeek, cleanWeek) as { id: number } | undefined;
  if (existing) return existing.id;

  const range = weekCodeToDateRange(cleanWeek);
  const res = db
    .prepare(
      `INSERT INTO weekly_quotas (engineer_id, week_code, duty_start_date, duty_end_date, weekday_hours, leave_hours)
       VALUES (?, ?, ?, ?, 40, 0)`
    )
    .run(engineerId, cleanWeek, range.start, range.end);
  return Number(res.lastInsertRowid);
}

export function getEngineerWeeklyQuotaSummary(
  engineerId: number,
  weekCode: string,
  opts?: { readonly?: boolean }
): QuotaSummary {
  const cleanWeek = normalizeWeekCode(weekCode);
  let row: Record<string, any> | undefined;
  if (opts?.readonly) {
    const existingRow = db
      .prepare(
        `SELECT q.*, e.name as engineer_name, e.exp_level,
                sp.name as sat_project_name, sp.pm_user_id as sat_project_pm_user_id, sp_pm.engineer_id as sat_pm_eng_id,
                sup.name as sun_project_name, sup.pm_user_id as sun_project_pm_user_id, sup_pm.engineer_id as sun_pm_eng_id
         FROM weekly_quotas q
         JOIN engineers e ON e.id = q.engineer_id
         LEFT JOIN projects sp ON sp.id = q.sat_project_id
         LEFT JOIN users sp_pm ON sp_pm.id = sp.pm_user_id
         LEFT JOIN projects sup ON sup.id = q.sun_project_id
         LEFT JOIN users sup_pm ON sup_pm.id = sup.pm_user_id
         WHERE q.engineer_id = ? AND UPPER(TRIM(q.week_code)) = ?
         ORDER BY CASE WHEN q.week_code = ? THEN 0 ELSE 1 END, q.id DESC
         LIMIT 1`
      )
      .get(engineerId, cleanWeek, cleanWeek) as Record<string, any> | undefined;
    if (existingRow) {
      row = existingRow;
    } else {
      const eng = db.prepare(`SELECT name, exp_level FROM engineers WHERE id = ?`).get(engineerId) as
        | { name: string; exp_level: string }
        | undefined;
      const range = weekCodeToDateRange(cleanWeek);
      row = {
        id: 0,
        engineer_id: engineerId,
        week_code: cleanWeek,
        duty_start_date: range.start,
        duty_end_date: range.end,
        weekday_hours: 40,
        leave_hours: 0,
        non_project_reserved_hours: null,
        sat_overtime_hours: 0,
        sat_overtime_reason: '',
        sat_overtime_approver: '',
        sat_overtime_status: '未申请',
        sat_project_id: null,
        sun_overtime_hours: 0,
        sun_overtime_reason: '',
        sun_overtime_approver: '',
        sun_overtime_status: '未申请',
        sun_project_id: null,
        engineer_name: eng?.name || '',
        exp_level: eng?.exp_level || '工程师',
        sat_project_name: null,
        sat_project_pm_user_id: null,
        sat_pm_eng_id: null,
        sun_project_name: null,
        sun_project_pm_user_id: null,
        sun_pm_eng_id: null,
      };
    }
  } else {
    const quotaId = ensureWeeklyQuotaRow(engineerId, cleanWeek);
    row = db
      .prepare(
        `SELECT q.*, e.name as engineer_name, e.exp_level,
                sp.name as sat_project_name, sp.pm_user_id as sat_project_pm_user_id, sp_pm.engineer_id as sat_pm_eng_id,
                sup.name as sun_project_name, sup.pm_user_id as sun_project_pm_user_id, sup_pm.engineer_id as sun_pm_eng_id
         FROM weekly_quotas q
         JOIN engineers e ON e.id = q.engineer_id
         LEFT JOIN projects sp ON sp.id = q.sat_project_id
         LEFT JOIN users sp_pm ON sp_pm.id = sp.pm_user_id
         LEFT JOIN projects sup ON sup.id = q.sun_project_id
         LEFT JOIN users sup_pm ON sup_pm.id = sup.pm_user_id
         WHERE q.id = ?`
      )
      .get(quotaId) as Record<string, any>;
  }

  const { targetUtilization } = getLevelBenchmark(row.exp_level);

  const approvedSat =
    row.sat_overtime_status === '已批准' ? Number(row.sat_overtime_hours || 0) : 0;
  const approvedSun =
    row.sun_overtime_status === '已批准' ? Number(row.sun_overtime_hours || 0) : 0;
  const approvedOvertimeHours = approvedSat + approvedSun;

  // 请假扣减顺序（指南 8.2）：先扣工作日 40h，再扣周六加班工时，最后扣周日例外工时
  let remLeave = Math.max(0, Number(row.leave_hours || 0));
  const weekdayBase = Math.max(0, Number(row.weekday_hours || 0));
  const deductWeekday = Math.min(weekdayBase, remLeave);
  const effectiveWeekdayHours = weekdayBase - deductWeekday;
  remLeave -= deductWeekday;

  const deductSat = Math.min(approvedSat, remLeave);
  const effSat = approvedSat - deductSat;
  remLeave -= deductSat;

  const deductSun = Math.min(approvedSun, remLeave);
  const effSun = approvedSun - deductSun;

  const effectiveOvertimeHours = effSat + effSun;
  const maxReportableHours = Number(
    (effectiveWeekdayHours + effectiveOvertimeHours).toFixed(2)
  );
  const recommendedQuota = Number(
    (maxReportableHours * targetUtilization).toFixed(2)
  );

  const dispAgg = db
    .prepare(
      `SELECT COALESCE(SUM(
         CASE
           WHEN p.status IN ('已终止', '归档') THEN COALESCE(ts_ok.approved_h, 0)
           ELSE d.dispatch_hours
         END
       ), 0) as total_disp
       FROM dispatches d
       JOIN projects p ON p.id = d.project_id
       LEFT JOIN (
         SELECT dispatch_id, SUM(hours) as approved_h
         FROM timesheets
         WHERE work_category = '项目有效工时' AND status = '通过'
         GROUP BY dispatch_id
       ) ts_ok ON ts_ok.dispatch_id = d.id
       WHERE d.engineer_id = ?
         AND UPPER(TRIM(d.week_code)) = ?
         AND d.dispatch_status != '已撤销'`
    )
    .get(engineerId, cleanWeek) as { total_disp: number };

  const repAgg = db
    .prepare(
      `SELECT COALESCE(SUM(hours), 0) as total_rep
       FROM timesheets
       WHERE engineer_id = ? AND UPPER(TRIM(week_code)) = ? AND work_category = '项目有效工时' AND status != '驳回'`
    )
    .get(engineerId, cleanWeek) as { total_rep: number };

  const nonProjAgg = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = '通过' THEN hours ELSE 0 END), 0) as approved_h,
         COALESCE(SUM(CASE WHEN status = '待审' THEN hours ELSE 0 END), 0) as pending_h,
         COALESCE(SUM(hours), 0) as total_h
       FROM timesheets
       WHERE engineer_id = ? AND UPPER(TRIM(week_code)) = ?
         AND work_category != '项目有效工时' AND status != '驳回'`
    )
    .get(engineerId, cleanWeek) as {
    approved_h: number;
    pending_h: number;
    total_h: number;
  };

  const dispatchedHours = Number((dispAgg?.total_disp || 0).toFixed(2));
  const reportedHours = Number((repAgg?.total_rep || 0).toFixed(2));
  const dispatchRemainingCapacity = Number(
    (recommendedQuota - dispatchedHours).toFixed(2)
  );
  const remainingReportQuota = Number(Math.max(0, recommendedQuota - reportedHours).toFixed(2));

  const nonProjectDefaultReservedHours = Number(
    Math.max(0, maxReportableHours - recommendedQuota).toFixed(2)
  );
  const hasCustomNonProj =
    row.non_project_reserved_hours !== null && row.non_project_reserved_hours !== undefined;
  const nonProjectReservedHours = hasCustomNonProj
    ? Number(Number(row.non_project_reserved_hours).toFixed(2))
    : nonProjectDefaultReservedHours;
  const nonProjectApprovedHours = Number((nonProjAgg?.approved_h || 0).toFixed(2));
  const nonProjectPendingHours = Number((nonProjAgg?.pending_h || 0).toFixed(2));
  const nonProjectReportedHours = Number((nonProjAgg?.total_h || 0).toFixed(2));
  const nonProjectRemainingQuota = Number(
    Math.max(0, nonProjectReservedHours - nonProjectReportedHours).toFixed(2)
  );
  const nonProjectExceedHours = Number(
    Math.max(0, nonProjectReportedHours - nonProjectReservedHours).toFixed(2)
  );

  return {
    quotaId: row.id,
    engineerId,
    engineerName: row.engineer_name,
    expLevel: row.exp_level,
    weekCode: cleanWeek,
    dutyStartDate: row.duty_start_date,
    dutyEndDate: row.duty_end_date,
    weekdayHours: weekdayBase,
    leaveHours: Number(row.leave_hours || 0),
    satOvertimeHours: Number(row.sat_overtime_hours || 0),
    satOvertimeStatus: row.sat_overtime_status,
    satOvertimeReason: row.sat_overtime_reason || '',
    satOvertimeApprover: row.sat_overtime_approver || '',
    satProjectId: row.sat_project_id ? Number(row.sat_project_id) : null,
    satProjectName: row.sat_project_name || '',
    satProjectPmUserId: row.sat_project_pm_user_id ? Number(row.sat_project_pm_user_id) : null,
    satIsPmSelf: Boolean(row.sat_pm_eng_id && Number(row.sat_pm_eng_id) === Number(engineerId)),
    sunOvertimeHours: Number(row.sun_overtime_hours || 0),
    sunOvertimeStatus: row.sun_overtime_status,
    sunOvertimeReason: row.sun_overtime_reason || '',
    sunOvertimeApprover: row.sun_overtime_approver || '',
    sunProjectId: row.sun_project_id ? Number(row.sun_project_id) : null,
    sunProjectName: row.sun_project_name || '',
    sunProjectPmUserId: row.sun_project_pm_user_id ? Number(row.sun_project_pm_user_id) : null,
    sunIsPmSelf: Boolean(row.sun_pm_eng_id && Number(row.sun_pm_eng_id) === Number(engineerId)),
    approvedOvertimeHours,
    effectiveWeekdayHours,
    effectiveOvertimeHours,
    maxReportableHours,
    targetUtilization,
    recommendedQuota,
    dispatchedHours,
    dispatchRemainingCapacity,
    isOverDispatched: dispatchedHours > recommendedQuota + 1e-6,
    reportedHours,
    remainingReportQuota,
    nonProjectReservedHours,
    nonProjectReservedIsCustom: hasCustomNonProj,
    nonProjectDefaultReservedHours,
    nonProjectApprovedHours,
    nonProjectPendingHours,
    nonProjectReportedHours,
    nonProjectRemainingQuota,
    nonProjectExceedHours,
  };
}

/**
 * 重新评估某工程师某周次的全部派工单容量状态：
 * 若周派工合计 > 周可派工上限，尚未完成协调确认的派工单自动标记为“超派工待协调”；
 * 若减派/调整后已恢复到上限以内，原处于“超派工待协调”的单据自动恢复为“已派工”。
 */
export function syncEngineerWeekOverDispatchStatus(
  engineerId: number,
  weekCode: string,
  operatorRole = 'pm'
): QuotaSummary {
  const cleanWeek = normalizeWeekCode(weekCode);
  const summary = getEngineerWeeklyQuotaSummary(engineerId, cleanWeek);
  const weekDisps = db
    .prepare(
      `SELECT d.id, d.dispatch_status, d.coord_status, d.dispatch_dates, d.plan_start_date, d.due_date, d.week_code
       FROM dispatches d
       JOIN projects p ON p.id = d.project_id
       WHERE d.engineer_id = ? AND UPPER(TRIM(d.week_code)) = ?
         AND p.status NOT IN ('已终止', '归档')`
    )
    .all(engineerId, cleanWeek) as {
      id: number;
      dispatch_status: string;
      coord_status: string;
      dispatch_dates: string;
      plan_start_date: string;
      due_date: string;
      week_code: string;
    }[];
  if (summary.isOverDispatched) {
    const updOver = db.prepare(
      `UPDATE dispatches
       SET dispatch_status = '超派工待协调',
           coord_status = CASE WHEN coord_status != '待PM确认' THEN '待PM确认' ELSE coord_status END
       WHERE id = ?`
    );
    for (const d of weekDisps) {
      if (!['待确认', '已派工'].includes(d.dispatch_status) || d.coord_status === '已确认放行') continue;
      if (getLockedMonthForEngineerMonths(engineerId, extractDispatchMonths(d), operatorRole)) continue;
      updOver.run(d.id);
    }
  } else {
    const updOk = db.prepare(
      `UPDATE dispatches
       SET dispatch_status = '已派工',
           coord_status = CASE WHEN coord_status = '待PM确认' THEN '无需协调' ELSE coord_status END
       WHERE id = ?`
    );
    for (const d of weekDisps) {
      if (d.dispatch_status !== '超派工待协调') continue;
      if (getLockedMonthForEngineerMonths(engineerId, extractDispatchMonths(d), operatorRole)) continue;
      updOk.run(d.id);
    }
  }
  return getEngineerWeeklyQuotaSummary(engineerId, cleanWeek);
}

export interface EngineerStageNodeMetrics {
  totalNodes: number;
  onTimeNodes: number;
  overdueNodes: number;
  avgNodeDevDays: number | null;
  nodeOnTimeRate: number | null;
}

/**
 * 方案 A：全节点阶段考核指标统计
 * 仅考核已维护计划结束日 (plan_end_date) 且已完成的正式非终止项目阶段；
 * 归属责任人优先取该阶段有「已通过项目有效工时」或「有效派工」的工程师，若无则回退至完成时在组/未退出成员。
 */
export function computeEngineerStageNodeMetrics(
  monthCode?: string
): Map<number, EngineerStageNodeMetrics> {
  const monthFilter = monthCode ? `AND substr(TRIM(ps.completed_at), 1, 7) = ?` : '';
  const stages = (
    monthCode
      ? db
          .prepare(
            `SELECT ps.project_id, ps.stage_name, ps.plan_end_date, ps.completed_at
             FROM project_stages ps
             JOIN projects p ON p.id = ps.project_id
             WHERE COALESCE(p.is_presales, 0) = 0
               AND p.status != '已终止'
               AND ps.stage_status = '已完成'
               AND TRIM(COALESCE(ps.plan_end_date, '')) != ''
               AND TRIM(COALESCE(ps.completed_at, '')) != ''
               ${monthFilter}`
          )
          .all(monthCode)
      : db
          .prepare(
            `SELECT ps.project_id, ps.stage_name, ps.plan_end_date, ps.completed_at
             FROM project_stages ps
             JOIN projects p ON p.id = ps.project_id
             WHERE COALESCE(p.is_presales, 0) = 0
               AND p.status != '已终止'
               AND ps.stage_status = '已完成'
               AND TRIM(COALESCE(ps.plan_end_date, '')) != ''
               AND TRIM(COALESCE(ps.completed_at, '')) != ''`
          )
          .all()
  ) as { project_id: number; stage_name: string; plan_end_date: string; completed_at: string }[];

  const tsParticipantsStmt = db.prepare(
    `SELECT DISTINCT engineer_id FROM timesheets
     WHERE project_id = ? AND stage_name = ? AND work_category = '项目有效工时' AND status = '通过'`
  );
  const dispParticipantsStmt = db.prepare(
    `SELECT DISTINCT engineer_id FROM dispatches
     WHERE project_id = ? AND stage_name = ? AND dispatch_status IN ('已派工', '已完成', '超派工待协调')`
  );
  const fallbackMembersStmt = db.prepare(
    `SELECT DISTINCT engineer_id FROM project_members
     WHERE project_id = ?
       AND (TRIM(COALESCE(join_date, '')) = '' OR substr(TRIM(join_date), 1, 7) <= ?)
       AND (member_status = '在组' OR (TRIM(COALESCE(exit_date, '')) != '' AND substr(TRIM(exit_date), 1, 7) >= ?))`
  );

  const acc = new Map<number, { total: number; onTime: number; overdue: number; devSum: number }>();

  for (const st of stages) {
    const planEnd = String(st.plan_end_date).trim().slice(0, 10);
    const compDate = String(st.completed_at).trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(planEnd) || !/^\d{4}-\d{2}-\d{2}$/.test(compDate)) {
      continue;
    }
    const compMonth = compDate.slice(0, 7);
    const isOnTime = compDate <= planEnd;
    const devDays = Math.round(
      (Date.parse(`${compDate}T00:00:00Z`) - Date.parse(`${planEnd}T00:00:00Z`)) / 86400000
    );

    const engIds = new Set<number>();
    for (const r of tsParticipantsStmt.all(st.project_id, st.stage_name) as { engineer_id: number }[]) {
      engIds.add(Number(r.engineer_id));
    }
    for (const r of dispParticipantsStmt.all(st.project_id, st.stage_name) as { engineer_id: number }[]) {
      engIds.add(Number(r.engineer_id));
    }
    if (engIds.size === 0) {
      for (const r of fallbackMembersStmt.all(st.project_id, compMonth, compMonth) as { engineer_id: number }[]) {
        engIds.add(Number(r.engineer_id));
      }
    }

    for (const eid of engIds) {
      const cur = acc.get(eid) || { total: 0, onTime: 0, overdue: 0, devSum: 0 };
      cur.total += 1;
      if (isOnTime) cur.onTime += 1;
      else cur.overdue += 1;
      cur.devSum += devDays;
      acc.set(eid, cur);
    }
  }

  const result = new Map<number, EngineerStageNodeMetrics>();
  for (const [eid, v] of acc.entries()) {
    result.set(eid, {
      totalNodes: v.total,
      onTimeNodes: v.onTime,
      overdueNodes: v.overdue,
      avgNodeDevDays: v.total > 0 ? Number((v.devSum / v.total).toFixed(1)) : null,
      nodeOnTimeRate: v.total > 0 ? Number((v.onTime / v.total).toFixed(4)) : null,
    });
  }
  return result;
}

export function extractDispatchMonths(disp: {
  dispatch_dates?: unknown;
  plan_start_date?: string | null;
  due_date?: string | null;
  week_code?: string | null;
}): string[] {
  const months = new Set<string>();
  let dates: string[] = [];
  if (Array.isArray(disp.dispatch_dates)) {
    dates = disp.dispatch_dates.map((d) => String(d || '').trim().slice(0, 10));
  } else if (typeof disp.dispatch_dates === 'string' && disp.dispatch_dates.trim()) {
    try {
      const parsed = JSON.parse(disp.dispatch_dates);
      if (Array.isArray(parsed)) {
        dates = parsed.map((d) => String(d || '').trim().slice(0, 10));
      }
    } catch {
      dates = [];
    }
  }
  for (const dt of dates) {
    if (isValidIsoDate(dt)) months.add(dt.slice(0, 7));
  }
  if (months.size === 0) {
    const start = String(disp.plan_start_date || '').trim().slice(0, 10);
    const due = String(disp.due_date || '').trim().slice(0, 10);
    if (isValidIsoDate(start)) months.add(start.slice(0, 7));
    if (isValidIsoDate(due)) months.add(due.slice(0, 7));
  }
  if (months.size === 0) {
    const cleanWeek = normalizeWeekCode(disp.week_code || '');
    if (isValidWeekCode(cleanWeek)) {
      for (const wd of getIsoWeekDays(cleanWeek).slice(0, 5)) {
        months.add(wd.slice(0, 7));
      }
    }
  }
  return Array.from(months).sort();
}

export function getLockedMonthForEngineerMonths(
  engineerId: number,
  months: string[],
  role: string
): { month: string; reason: 'confirmed' | 'settled' } | null {
  const uniq = Array.from(new Set(months.filter((m) => /^\d{4}-\d{2}$/.test(String(m || '').trim()))));
  for (const m of uniq) {
    const confM = db
      .prepare(`SELECT 1 FROM monthly_settlements WHERE engineer_id = ? AND month_code = ? AND is_confirmed = 1 LIMIT 1`)
      .get(Number(engineerId), m);
    if (confM) return { month: m, reason: 'confirmed' };
    if (role !== 'admin') {
      const lockM = db
        .prepare(`SELECT 1 FROM attendance_snapshots WHERE engineer_id = ? AND month_code = ? AND is_latest = 1 AND is_settled = 1 LIMIT 1`)
        .get(Number(engineerId), m);
      if (lockM) return { month: m, reason: 'settled' };
    }
  }
  return null;
}

export function isValidMonthCode(monthCode: unknown): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(monthCode ?? '').trim());
}

export function parseSafeInt(
  raw: unknown,
  fallback: number,
  min = Number.MIN_SAFE_INTEGER,
  max = Number.MAX_SAFE_INTEGER
): number {
  if (raw === undefined || raw === null) return fallback;
  const s = String(raw).trim();
  if (!s) return fallback;
  const n = Number(s);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function parseOptionalPositiveInt(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim();
  if (!s) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) return undefined;
  return n;
}

export function safeParseStringArray(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val.map((v) => String(v ?? '')).filter((v) => v !== '');
  }
  if (typeof val !== 'string' || !val.trim()) return [];
  try {
    const parsed = JSON.parse(val);
    return Array.isArray(parsed) ? parsed.map((v) => String(v ?? '')) : [];
  } catch {
    return [];
  }
}

export function parseCsvRow(line: string): string[] {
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

export function splitCsvRecords(raw: string): string[] {
  const text = String(raw || '').replace(/^\uFEFF/, '');
  const records: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      cur += ch;
      if (inQuotes && text[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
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

export function getTimesheetAffectedMonths(
  workDate: string,
  reportCycleType?: string | null,
  weekCode?: string | null
): string[] {
  const cleanDate = normalizeIsoDate(workDate);
  const months = new Set<string>();
  const primaryMonth = cleanDate.slice(0, 7);
  if (/^\d{4}-\d{2}$/.test(primaryMonth)) {
    months.add(primaryMonth);
  }
  if (String(reportCycleType || '每日报工').trim() === '每周报工') {
    const candidateWeeks = new Set<string>();
    const dateWeek = isValidIsoDate(cleanDate) ? dateToWeekCode(cleanDate) : '';
    if (isValidWeekCode(dateWeek)) candidateWeeks.add(dateWeek);
    const paramWeek = weekCode ? normalizeWeekCode(weekCode) : '';
    if (isValidWeekCode(paramWeek)) candidateWeeks.add(paramWeek);
    for (const normWeek of candidateWeeks) {
      const days = getIsoWeekDays(normWeek);
      for (let i = 0; i < 5 && i < days.length; i++) {
        const m = days[i].slice(0, 7);
        if (/^\d{4}-\d{2}$/.test(m)) months.add(m);
      }
    }
  }
  return Array.from(months);
}

export function runInTx<T>(fn: () => T): T {
  const ownTx = !db.isTransaction;
  if (ownTx) db.exec('BEGIN IMMEDIATE');
  try {
    const res = fn();
    if (ownTx) db.exec('COMMIT');
    return res;
  } catch (err) {
    if (ownTx && db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
    }
    throw err;
  }
}
