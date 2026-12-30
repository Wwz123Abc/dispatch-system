import { Router } from 'express';
import { db, writeAuditLog } from '../db.js';
import { requireAuth, requireRoles, type AuthPayload } from '../auth.js';
import { notifyTimesheetPendingReview, notifyTimesheetReviewed } from '../wecom.js';
import {
  nextCode,
  normalizeIsoDate,
  normalizeWeekCode,
  isValidIsoDate,
  isValidWeekCode,
  dateToWeekCode,
  escapeCsvCell,
  getEngineerWeeklyQuotaSummary,
  getLevelBenchmark,
  syncEngineerWeekOverDispatchStatus,
  computeEngineerStageNodeMetrics,
  runInTx,
} from '../helpers.js';
import {
  WORK_CATEGORIES,
  MAINTENANCE_TYPES,
  QUALITY_RECORD_TYPES,
  calcStandardRate,
  getCurrentMonthCode,
  getCurrentWeekCode,
  getIsoWeekDays,
  getLocalDateStr,
  getLocalDateTimeStr,
  getMonthOverlappingWeeks,
  getWeekMonthOverlapRatio,
} from '../../src/shared/domain.js';
import { buildMasterResourcePlan } from '../masterPlan.js';
import { buildDemandSupplyPlan } from '../masterPlanDemand.js';

export const timesheetsAndSettlementRouter = Router();

function isValidMonthCode(monthCode: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(monthCode || '').trim());
}

function getTimesheetAffectedMonths(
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

function getConfirmedLockedMonth(
  engineerId: number,
  workDate: string,
  reportCycleType?: string | null,
  weekCode?: string | null
): string | null {
  const months = getTimesheetAffectedMonths(workDate, reportCycleType, weekCode);
  if (months.length === 0) return null;
  const stmt = db.prepare(
    `SELECT id FROM monthly_settlements WHERE engineer_id = ? AND month_code = ? AND is_confirmed = 1 LIMIT 1`
  );
  for (const m of months) {
    if (stmt.get(engineerId, m)) return m;
  }
  return null;
}

function getSettledLockedMonth(
  engineerId: number,
  workDate: string,
  reportCycleType?: string | null,
  weekCode?: string | null
): string | null {
  const months = getTimesheetAffectedMonths(workDate, reportCycleType, weekCode);
  if (months.length === 0) return null;
  const attStmt = db.prepare(
    `SELECT id FROM attendance_snapshots WHERE engineer_id = ? AND month_code = ? AND is_latest = 1 AND is_settled = 1 LIMIT 1`
  );
  for (const m of months) {
    if (attStmt.get(engineerId, m)) return m;
  }
  return getConfirmedLockedMonth(engineerId, workDate, reportCycleType, weekCode);
}

function hasConfirmedMonthlySettlement(
  engineerId: number,
  workDate: string,
  reportCycleType?: string | null,
  weekCode?: string | null
): boolean {
  return Boolean(getConfirmedLockedMonth(engineerId, workDate, reportCycleType, weekCode));
}

function isMonthSettledLocked(
  engineerId: number,
  workDate: string,
  reportCycleType?: string | null,
  weekCode?: string | null
): boolean {
  return Boolean(getSettledLockedMonth(engineerId, workDate, reportCycleType, weekCode));
}

function buildCrossMonthWeeklyLockMsg(
  actionLabel: string,
  lockedMonth: string,
  reportCycleType?: string | null,
  weekCode?: string | null,
  workDate?: string | null
): string {
  const isWeekly = String(reportCycleType || '每日报工').trim() === '每周报工';
  const normWorkDate = normalizeIsoDate(workDate);
  const wk = normalizeWeekCode(
    weekCode || (normWorkDate && isValidIsoDate(normWorkDate) ? dateToWeekCode(normWorkDate) : '')
  );
  const affectedMonths = isWeekly ? getTimesheetAffectedMonths(workDate || '', reportCycleType, wk) : [];
  if (isWeekly && affectedMonths.length > 1) {
    return `该跨月周（${wk}）涉及已锁定/已归档月份（${lockedMonth}），不可整周${actionLabel}；未锁定月份的工时请改按具体日期使用「每日报工」填报`;
  }
  return `该工程师在 ${lockedMonth} 月份的考勤快照或月度结算已锁定/归档，不可${actionLabel}`;
}

function syncAutoSettledDispatchHours(dispatchId: number | null | undefined): void {
  if (!dispatchId) return;
  const disp = db
    .prepare(`SELECT * FROM dispatches WHERE id = ?`)
    .get(Number(dispatchId)) as Record<string, any> | undefined;
  if (!disp || disp.dispatch_status !== '已完成') return;
  // 仅联动真正由系统自动收口（退组/借用归还/项目中止）生成的已完成派工，绝不误伤手动完成单
  if (Number(disp.is_auto_settled || 0) !== 1) return;

  const repAgg = db
    .prepare(
      `SELECT COALESCE(SUM(hours), 0) as cum FROM timesheets WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status != '驳回'`
    )
    .get(disp.id) as { cum: number };
  const newCum = Number((repAgg?.cum || 0).toFixed(2));
  const curHours = Number(disp.dispatch_hours || 0);
  const cleanWeek = normalizeWeekCode(disp.week_code);
  const rejCnt = (
    db
      .prepare(
        `SELECT COUNT(*) as c FROM timesheets WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status = '驳回'`
      )
      .get(disp.id) as { c: number }
  ).c;
  if (newCum > 0) {
    // 严禁向上扩增已收口上限；含待重批驳回单时保留原上限，仅在无驳回单且有效工时减少时向下收缩
    if (rejCnt === 0 && newCum < curHours - 1e-6) {
      db.prepare(
        `UPDATE dispatches SET dispatch_hours = ?, coord_note = ? WHERE id = ?`
      ).run(newCum, `自动收口工时随报工变更收缩为 ${newCum}h`, disp.id);
      if (isValidWeekCode(cleanWeek)) {
        syncEngineerWeekOverDispatchStatus(disp.engineer_id, cleanWeek);
      }
    }
  } else {
    if (rejCnt > 0) {
      // 含待重批驳回单时保留原收口上限，禁止清零导致后续校验失真
      db.prepare(
        `UPDATE dispatches SET coord_note = ? WHERE id = ?`
      ).run(`含待重批驳回单，保留原收口上限 ${curHours}h 待复核`, disp.id);
    } else {
      db.prepare(
        `UPDATE dispatches SET dispatch_status = '已撤销', coord_note = '待审报工全部驳回/撤回后自动撤销' WHERE id = ?`
      ).run(disp.id);
    }
    if (isValidWeekCode(cleanWeek)) {
      syncEngineerWeekOverDispatchStatus(disp.engineer_id, cleanWeek);
    }
  }
}

// ==================== 1. 工时报工（仅填小时数 + 双拦截 + 非项目工时不占周项目额度） ====================
timesheetsAndSettlementRouter.get('/timesheets/reportable-dispatches', requireAuth, (req, res) => {
  const user = req.user!;
  const weekCode = normalizeWeekCode(req.query.weekCode || getCurrentWeekCode());
  if (!isValidWeekCode(weekCode)) {
    res.status(400).json({ error: `无效周次：${weekCode}` });
    return;
  }
  const targetEngId =
    user.role === 'engineer'
      ? user.engineerId
      : req.query.engineerId
      ? Number(req.query.engineerId)
      : user.engineerId;

  if (!targetEngId) {
    res.json({ quota: null, dispatches: [], activeProjects: [] });
    return;
  }
  const engExists = db.prepare(`SELECT id FROM engineers WHERE id = ?`).get(targetEngId);
  if (!engExists) {
    res.status(404).json({ error: '工程师档案不存在' });
    return;
  }

  const pmOnly = user.role === 'pm' && Number(targetEngId) !== Number(user.engineerId || -1);
  if (pmOnly) {
    const isInPmProject = db
      .prepare(
        `SELECT 1 FROM project_members pm
         JOIN projects p ON p.id = pm.project_id
         WHERE pm.engineer_id = ? AND pm.member_status = '在组' AND p.pm_user_id = ? LIMIT 1`
      )
      .get(targetEngId, user.userId);
    if (!isInPmProject) {
      res.status(403).json({ error: '权限不足：项目经理仅可查看本人所负责项目在组成员的可报派工单' });
      return;
    }
  }
  const rawQuota = getEngineerWeeklyQuotaSummary(targetEngId, weekCode, { readonly: true });
  const satOwned = Boolean(rawQuota.satProjectId && Number(rawQuota.satProjectPmUserId) === user.userId);
  const sunOwned = Boolean(rawQuota.sunProjectId && Number(rawQuota.sunProjectPmUserId) === user.userId);
  const quota = pmOnly
    ? {
        ...rawQuota,
        satProjectId: satOwned ? rawQuota.satProjectId : null,
        satProjectPmUserId: satOwned ? rawQuota.satProjectPmUserId : null,
        satProjectName: satOwned ? rawQuota.satProjectName : rawQuota.satProjectName ? '其他项目' : '',
        satOvertimeReason: satOwned ? rawQuota.satOvertimeReason : '',
        satOvertimeApprover: satOwned ? rawQuota.satOvertimeApprover : '',
        sunProjectId: sunOwned ? rawQuota.sunProjectId : null,
        sunProjectPmUserId: sunOwned ? rawQuota.sunProjectPmUserId : null,
        sunProjectName: sunOwned ? rawQuota.sunProjectName : rawQuota.sunProjectName ? '其他项目' : '',
        sunOvertimeReason: sunOwned ? rawQuota.sunOvertimeReason : '',
        sunOvertimeApprover: sunOwned ? rawQuota.sunOvertimeApprover : '',
      }
    : rawQuota;
  const activeProjects = (
    pmOnly
      ? db
          .prepare(
            `SELECT p.id, p.name, p.project_code, p.pm_name, p.pm_user_id, p.is_presales
             FROM project_members pm
             JOIN projects p ON p.id = pm.project_id
             WHERE pm.engineer_id = ? AND pm.member_status = '在组' AND p.status NOT IN ('暂停', '已终止', '归档') AND p.pm_user_id = ?
             ORDER BY p.id ASC`
          )
          .all(targetEngId, user.userId)
      : db
          .prepare(
            `SELECT p.id, p.name, p.project_code, p.pm_name, p.pm_user_id, p.is_presales
             FROM project_members pm
             JOIN projects p ON p.id = pm.project_id
             WHERE pm.engineer_id = ? AND pm.member_status = '在组' AND p.status NOT IN ('暂停', '已终止', '归档')
             ORDER BY p.id ASC`
          )
          .all(targetEngId)
  );
  const dispatches = (
    pmOnly
      ? db
          .prepare(
            `SELECT d.*, p.name as project_name, p.project_code, p.is_presales, p.pm_user_id,
                    COALESCE((SELECT SUM(t.hours) FROM timesheets t WHERE t.dispatch_id = d.id AND t.work_category = '项目有效工时' AND t.status != '驳回'), 0) as cumulative_reported_hours
             FROM dispatches d
             JOIN projects p ON p.id = d.project_id
             WHERE d.engineer_id = ? AND d.dispatch_status != '已撤销' AND UPPER(TRIM(d.week_code)) = ? AND p.status NOT IN ('暂停', '已终止', '归档') AND p.pm_user_id = ?
             ORDER BY d.due_date ASC, d.id ASC`
          )
          .all(targetEngId, weekCode, user.userId)
      : db
          .prepare(
            `SELECT d.*, p.name as project_name, p.project_code, p.is_presales, p.pm_user_id,
                    COALESCE((SELECT SUM(t.hours) FROM timesheets t WHERE t.dispatch_id = d.id AND t.work_category = '项目有效工时' AND t.status != '驳回'), 0) as cumulative_reported_hours
             FROM dispatches d
             JOIN projects p ON p.id = d.project_id
             WHERE d.engineer_id = ? AND d.dispatch_status != '已撤销' AND UPPER(TRIM(d.week_code)) = ? AND p.status NOT IN ('暂停', '已终止', '归档')
             ORDER BY d.due_date ASC, d.id ASC`
          )
          .all(targetEngId, weekCode)
  ) as Record<string, any>[];

  const mapped = dispatches.map((d) => {
    const cum = Number((d.cumulative_reported_hours || 0).toFixed(2));
    const rem = Number(Math.max(0, Number(d.dispatch_hours) - cum).toFixed(2));
    const { pm_user_id: dPmUid, ...restDisp } = d;
    const base: Record<string, any> = {
      ...restDisp,
      cumulative_reported_hours: cum,
      remaining_reportable_hours: rem,
    };
    if (user.role === 'engineer' || (user.role === 'pm' && Number(dPmUid || 0) !== Number(user.userId))) {
      const { unit_rate, target_utilization, overtime_multiplier, ...safeDisp } = base;
      return safeDisp;
    }
    return base;
  });

  const dailyRows = db
    .prepare(
      `SELECT TRIM(work_date) as wd, COALESCE(SUM(hours), 0) as h
       FROM timesheets
       WHERE engineer_id = ? AND UPPER(TRIM(week_code)) = ? AND status != '驳回'
         AND COALESCE(report_cycle_type, '每日报工') != '每周报工'
       GROUP BY TRIM(work_date)`
    )
    .all(targetEngId, weekCode) as { wd: string; h: number }[];
  const dailyReportedByDate: Record<string, number> = {};
  for (const dr of dailyRows) {
    if (dr.wd) dailyReportedByDate[dr.wd] = Number((dr.h || 0).toFixed(2));
  }
  const weekTotalRow = db
    .prepare(
      `SELECT COALESCE(SUM(hours), 0) as h FROM timesheets
       WHERE engineer_id = ? AND UPPER(TRIM(week_code)) = ? AND status != '驳回'`
    )
    .get(targetEngId, weekCode) as { h: number };

  res.json({
    quota,
    dispatches: mapped,
    activeProjects,
    dailyReportedByDate,
    weekTotalReportedHours: Number((weekTotalRow?.h || 0).toFixed(2)),
  });
});

timesheetsAndSettlementRouter.get('/timesheets', requireAuth, (req, res) => {
  const user = req.user!;
  const weekCode = req.query.weekCode ? normalizeWeekCode(req.query.weekCode) : '';
  if (weekCode && !isValidWeekCode(weekCode)) {
    res.status(400).json({ error: `无效周次：${weekCode}` });
    return;
  }
  const status = req.query.status ? String(req.query.status) : '';
  const monthCode = req.query.monthCode ? String(req.query.monthCode).trim() : '';
  if (monthCode && !isValidMonthCode(monthCode)) {
    res.status(400).json({ error: `无效月份格式：${monthCode}（应为 YYYY-MM）` });
    return;
  }
  const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 0;
  const rawOffset = req.query.offset !== undefined ? Number(req.query.offset) : 0;
  const limitVal = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(2000, Math.floor(rawLimit)) : 0;
  const offsetVal = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;

  const conds: string[] = [];
  const params: any[] = [];
  if (user.role === 'engineer') {
    conds.push(`t.engineer_id = ?`);
    params.push(user.engineerId || -1);
  } else if (user.role === 'pm') {
    if (user.engineerId) {
      conds.push(`(p.pm_user_id = ? OR t.engineer_id = ?)`);
      params.push(user.userId, user.engineerId);
    } else {
      conds.push(`p.pm_user_id = ?`);
      params.push(user.userId);
    }
  }
  if (weekCode) {
    conds.push(`UPPER(TRIM(t.week_code)) = ?`);
    params.push(weekCode);
  }
  if (monthCode) {
    const overlapWks = getMonthOverlappingWeeks(monthCode).map((w) => w.weekCode);
    if (overlapWks.length > 0) {
      conds.push(
        `((COALESCE(t.report_cycle_type, '每日报工') != '每周报工' AND substr(TRIM(t.work_date), 1, 7) = ?)
          OR (COALESCE(t.report_cycle_type, '每日报工') = '每周报工' AND (substr(TRIM(t.work_date), 1, 7) = ? OR UPPER(TRIM(t.week_code)) IN (${overlapWks.map(() => '?').join(',')}))))`
      );
      params.push(monthCode, monthCode, ...overlapWks);
    } else {
      conds.push(`substr(TRIM(t.work_date), 1, 7) = ?`);
      params.push(monthCode);
    }
  }
  if (status) {
    conds.push(`t.status = ?`);
    params.push(status);
  }
  const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const limitSql = limitVal > 0 ? `LIMIT ? OFFSET ?` : '';
  if (limitVal > 0) {
    params.push(limitVal, offsetVal);
  }
  const rateCol = user.role === 'engineer' ? '' : 'e.standard_rate,';

  const rows = db
    .prepare(
      `SELECT t.*,
              e.name as engineer_name, e.engineer_code, ${rateCol}
              p.name as project_name, p.project_code, p.pm_user_id, p.is_presales,
              CASE WHEN p.id IS NOT NULL AND pmu.engineer_id IS NOT NULL AND pmu.engineer_id = t.engineer_id THEN 1 ELSE 0 END as is_pm_self_timesheet,
              d.dispatch_code, d.dispatch_hours, d.due_date, d.dispatch_status
       FROM timesheets t
       JOIN engineers e ON e.id = t.engineer_id
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN users pmu ON pmu.id = p.pm_user_id
       LEFT JOIN dispatches d ON d.id = t.dispatch_id
       ${whereSql}
       ORDER BY t.id DESC
       ${limitSql}`
    )
    .all(...params) as Record<string, any>[];

  const nonProjQuotaCache = new Map<string, ReturnType<typeof getEngineerWeeklyQuotaSummary>>();
  const enriched = rows.map((r) => {
    if (r.work_category === '项目有效工时') return r;
    const normWeek = normalizeWeekCode(r.week_code);
    if (!isValidWeekCode(normWeek)) return r;
    const key = `${r.engineer_id}::${normWeek}`;
    let q = nonProjQuotaCache.get(key);
    if (!q) {
      q = getEngineerWeeklyQuotaSummary(Number(r.engineer_id), normWeek);
      nonProjQuotaCache.set(key, q);
    }
    return {
      ...r,
      week_non_project_reserved: q.nonProjectReservedHours,
      week_non_project_used: q.nonProjectReportedHours,
      week_non_project_approved: q.nonProjectApprovedHours,
      week_non_project_pending: q.nonProjectPendingHours,
      week_non_project_remaining: q.nonProjectRemainingQuota,
      week_non_project_exceed: q.nonProjectExceedHours,
    };
  });

  res.json({ timesheets: enriched });
});

const MAX_DAILY_HOURS = 24;
const MAX_WEEKLY_HOURS = 84;

function isProjectPmSelfApplicant(projectId: number | null | undefined, engineerId: number): boolean {
  if (!projectId || !engineerId) return false;
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM projects p JOIN users u ON u.id = p.pm_user_id WHERE p.id = ? AND u.engineer_id = ? LIMIT 1`
      )
      .get(Number(projectId), Number(engineerId))
  );
}

function validateAndInsertTimesheet(params: {
  engineerId: number;
  reportCycleType: string;
  workDate: string;
  weekCode?: string;
  dispatchId?: number | null;
  workCategory: string;
  hours: number;
  workContent: string;
  isOvertime?: boolean;
  maintenanceOrderId?: number | null;
  notes?: string;
  submittedByName: string;
  isProxySubmit: boolean;
  forceDirectApprove?: boolean;
}): { id: number; timesheetCode: string; status: string; approvalTriggerReason: string } {
  const cleanWorkDate = normalizeIsoDate(params.workDate);
  const cleanWeekParam = params.weekCode ? normalizeWeekCode(params.weekCode) : undefined;
  const cleanCycle = String(params.reportCycleType || '每日报工').trim() || '每日报工';
  if (!['每日报工', '每周报工'].includes(cleanCycle)) {
    throw new Error(`无效的报工周期「${cleanCycle}」，仅允许：每日报工 / 每周报工`);
  }
  const isWeeklyCycle = cleanCycle === '每周报工';
  const maxSingleHours = isWeeklyCycle ? MAX_WEEKLY_HOURS : MAX_DAILY_HOURS;
  const hours = Number(params.hours);
  if (!Number.isFinite(hours) || !Number.isInteger(hours) || hours < 1 || hours > maxSingleHours) {
    throw new Error(
      `${cleanCycle}填报工时必须为 1 ~ ${maxSingleHours} 之间的正整数小时（按每小时计，不可填小数）`
    );
  }
  if (!isValidIsoDate(cleanWorkDate)) {
    throw new Error(`无效工作日期：${params.workDate}`);
  }
  if (cleanWeekParam && !isValidWeekCode(cleanWeekParam)) {
    throw new Error(`无效周次：${params.weekCode}`);
  }
  if (!String(params.workContent || '').trim()) {
    throw new Error('请填写工作内容简述');
  }
  // F14: 固化四类工时分类
  if (!WORK_CATEGORIES.includes(params.workCategory as any)) {
    throw new Error(`无效的工时分类「${params.workCategory}」，仅允许：${WORK_CATEGORIES.join(' / ')}`);
  }
  const targetEng = db
    .prepare(`SELECT id, name, is_active FROM engineers WHERE id = ?`)
    .get(params.engineerId) as { id: number; name: string; is_active?: number } | undefined;
  if (!targetEng) {
    throw new Error('关联工程师不存在');
  }
  if (Number(targetEng.is_active ?? 1) === 0) {
    throw new Error(`工程师「${targetEng.name}」档案已停用，不可提交工时报工`);
  }
  let mntRowForProjCheck: { id: number; engineer_id: number; project_id: number; status: string } | undefined;
  if (params.maintenanceOrderId) {
    const mntRow = db
      .prepare(`SELECT id, engineer_id, project_id, status FROM maintenance_orders WHERE id = ?`)
      .get(Number(params.maintenanceOrderId)) as
      | { id: number; engineer_id: number; project_id: number; status: string }
      | undefined;
    if (!mntRow) {
      throw new Error('关联维保工单不存在');
    }
    if (Number(mntRow.engineer_id) !== Number(params.engineerId)) {
      throw new Error('关联维保工单不属于该报工工程师');
    }
    if (mntRow.status === '闭环') {
      throw new Error('关联维保工单已闭环，不可继续关联填报工时');
    }
    mntRowForProjCheck = mntRow;
  }

  let effectiveWeekCode = dateToWeekCode(cleanWorkDate);
  let projectId: number | null = null;
  let stageName = '';
  const effectiveDispatchId =
    params.workCategory === '项目有效工时' && params.dispatchId
      ? Number(params.dispatchId)
      : null;
  const triggerReasons: string[] = [];

  if (params.isOvertime) {
    triggerReasons.push('勾选加班申请');
  }

  const weekAgg = db
    .prepare(
      `SELECT COALESCE(SUM(hours), 0) as week_sum
       FROM timesheets
       WHERE engineer_id = ? AND UPPER(TRIM(week_code)) = ? AND status != '驳回'`
    )
    .get(params.engineerId, effectiveWeekCode) as { week_sum: number };
  const weekTotal = Number(((weekAgg?.week_sum || 0) + hours).toFixed(2));
  if (weekTotal > MAX_WEEKLY_HOURS + 1e-6) {
    throw new Error(
      `周次 ${effectiveWeekCode} 累计填报工时（${weekTotal}h）不可超过 ${MAX_WEEKLY_HOURS} 小时`
    );
  }

  if (!isWeeklyCycle) {
    const parsedDay = new Date(`${cleanWorkDate}T00:00:00Z`).getUTCDay();
    if (parsedDay === 0 || parsedDay === 6) {
      triggerReasons.push('周末报工');
    }
    const dayAgg = db
      .prepare(
        `SELECT COALESCE(SUM(hours), 0) as day_sum
         FROM timesheets
         WHERE engineer_id = ? AND TRIM(work_date) = ? AND status != '驳回'
           AND COALESCE(report_cycle_type, '每日报工') != '每周报工'`
      )
      .get(params.engineerId, cleanWorkDate) as { day_sum: number };
    const dayTotal = Number(((dayAgg?.day_sum || 0) + hours).toFixed(2));
    if (dayTotal > MAX_DAILY_HOURS + 1e-6) {
      throw new Error(`单日累计填报工时（${dayTotal}h）不可超过 ${MAX_DAILY_HOURS} 小时`);
    }
    if (dayTotal > 8 + 1e-6) {
      triggerReasons.push(`单日累计 ${dayTotal}h 超出 8h`);
    }
  }

  if (params.workCategory === '项目有效工时') {
    if (!params.dispatchId) {
      throw new Error('项目有效工时必须选择关联的派工单');
    }
    const disp = db
      .prepare(`SELECT * FROM dispatches WHERE id = ?`)
      .get(Number(params.dispatchId)) as Record<string, any> | undefined;
    if (!disp) {
      throw new Error('关联的派工单不存在');
    }
    // F02: 超派工待协调、待确认、已撤销、已完成均不允许继续执行报工
    if (disp.dispatch_status !== '已派工') {
      throw new Error(
        `拦截：该派工单当前状态为「${disp.dispatch_status}」，须经主管/调度岗确认生效（状态为“已派工”）后方可报工`
      );
    }
    if (disp.engineer_id !== params.engineerId) {
      throw new Error('只能填报本人名下的派工单');
    }

    // F05: 报工发生日期所属周次必须与派工周次一致，且工作日/周末加班派工类型须匹配
    const workWeekCode = dateToWeekCode(cleanWorkDate);
    const normDispWeek = normalizeWeekCode(disp.week_code);
    if (workWeekCode !== normDispWeek) {
      throw new Error(
        `拦截：工作日期 ${cleanWorkDate} 属于 ${workWeekCode}，与关联派工单周次（${normDispWeek}）不一致`
      );
    }
    const dispDateType = String(disp.date_type || '工作日');
    const workDow = new Date(`${cleanWorkDate}T00:00:00Z`).getUTCDay();
    if (dispDateType === '工作日') {
      if (workDow === 0 || workDow === 6) {
        throw new Error('拦截：工作日派工单不可填报在周六/周日，周末请使用周末加班派工单（每周报工请选周一至周五日期）');
      }
    } else if (dispDateType === '周六加班') {
      if (isWeeklyCycle || workDow !== 6) {
        throw new Error('拦截：周六加班派工单仅允许使用「每日报工」填报在对应周六日期');
      }
    } else if (dispDateType === '周日加班') {
      if (isWeeklyCycle || workDow !== 0) {
        throw new Error('拦截：周日加班派工单仅允许使用「每日报工」填报在对应周日日期');
      }
    } else if (dispDateType === '周末双休加班' || dispDateType === '双休加班') {
      if (isWeeklyCycle || (workDow !== 0 && workDow !== 6)) {
        throw new Error('拦截：周末双休加班派工单仅允许使用「每日报工」填报在对应周六或周日日期');
      }
    } else {
      throw new Error(`拦截：未知派工日期类型「${dispDateType}」，请使用合规派工单填报`);
    }

    if (mntRowForProjCheck && Number(mntRowForProjCheck.project_id) !== Number(disp.project_id)) {
      throw new Error('关联维保工单所属项目与当前派工单不一致');
    }

    // 检查是否在组
    const inTeam = db
      .prepare(
        `SELECT id FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
      )
      .get(disp.project_id, params.engineerId);
    if (!inTeam) {
      throw new Error('您当前不是该项目组的在组成员，无法报工');
    }

    // F01: 若工程师为跨业务 Core，必须存在已审批通过的借用单
    const eng = db
      .prepare(`SELECT * FROM engineers WHERE id = ?`)
      .get(params.engineerId) as Record<string, any>;
    const proj = db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(disp.project_id) as Record<string, any> | undefined;
    if (!proj) {
      throw new Error('关联项目不存在');
    }
    if (['暂停', '已终止', '归档'].includes(String(proj.status))) {
      throw new Error(`拦截：项目「${proj.name}」当前状态为「${proj.status}」，禁止提交新报工`);
    }
    if (
      eng?.resource_type === 'CORE' &&
      (eng.home_business || '').trim() !== (proj?.customer_business || '').trim()
    ) {
      const brwOk = db
        .prepare(
          `SELECT id FROM borrow_requests WHERE engineer_id = ? AND to_project_id = ? AND status = '通过' LIMIT 1`
        )
        .get(params.engineerId, disp.project_id);
      if (!brwOk) {
        throw new Error('拦截：跨业务 Core 成员尚未完成借用审批（或借用已被驳回），不可报工');
      }
    }

    effectiveWeekCode = normDispWeek;
    projectId = disp.project_id;
    stageName = disp.stage_name || '';

    // 派工剩余可报工时检测：超出不再硬拦截，改为转 PM 待审
    const cumAgg = db
      .prepare(
        `SELECT COALESCE(SUM(hours), 0) as cum FROM timesheets WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status != '驳回'`
      )
      .get(disp.id) as { cum: number };
    const remainingDisp = Number(
      (Number(disp.dispatch_hours) - Number(cumAgg.cum || 0)).toFixed(2)
    );
    if (hours > remainingDisp + 1e-6) {
      const overDisp = Number((hours - Math.max(0, remainingDisp)).toFixed(2));
      triggerReasons.push(`超出派工剩余 ${overDisp}h`);
    }

    // 周推荐报工额度检测：超出不再硬拦截，改为转 PM 待审
    const quota = getEngineerWeeklyQuotaSummary(params.engineerId, effectiveWeekCode);
    if (quota.reportedHours + hours > quota.recommendedQuota + 1e-6) {
      const overQuota = Number(
        (quota.reportedHours + hours - quota.recommendedQuota).toFixed(2)
      );
      triggerReasons.push(`超出本周可用额度 ${overQuota}h`);
    }
  } else {
    // 非项目工时（培训 / 内部支持 / 待派闲置）共用每周预留免审额度：刚好用完仍可免审，超过整笔送审调度/管理员
    const quota = getEngineerWeeklyQuotaSummary(params.engineerId, effectiveWeekCode);
    const afterNonProj = Number((quota.nonProjectReportedHours + hours).toFixed(2));
    if (afterNonProj > quota.nonProjectReservedHours + 1e-6) {
      const exceed = Number((afterNonProj - quota.nonProjectReservedHours).toFixed(2));
      triggerReasons.push(
        `本周非项目工时累计 ${afterNonProj} 小时，超出预留 ${exceed} 小时`
      );
    }
  }

  const code = nextCode('TS', 'timesheets', 'timesheet_code');
  const now = getLocalDateTimeStr();
  let status: '通过' | '待审' = '通过';
  let approverName = '系统自动通过';
  let approvedAt = now;
  let approvalTriggerReason = '合理工时免审直通';

  if (params.forceDirectApprove && params.workCategory === '项目有效工时') {
    status = '通过';
    approverName = params.submittedByName;
    approvedAt = now;
    approvalTriggerReason =
      triggerReasons.length > 0
        ? `批量代报免审直通（含：${triggerReasons.join('；')}）`
        : '批量代报免审直通';
  } else if (triggerReasons.length > 0) {
    status = '待审';
    approverName = '';
    approvedAt = '';
    approvalTriggerReason = triggerReasons.join('；');
  }

  const r = db
    .prepare(
      `INSERT INTO timesheets
        (timesheet_code, report_cycle_type, week_code, dispatch_id, engineer_id, project_id, stage_name,
         work_date, hours, work_category, work_content, is_overtime, maintenance_order_id,
         status, first_approver_name, first_approved_at, approver_name, approved_at, submitted_by_name, is_proxy_submit, approval_trigger_reason, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      code,
      cleanCycle,
      effectiveWeekCode,
      effectiveDispatchId,
      params.engineerId,
      projectId,
      stageName,
      cleanWorkDate,
      hours,
      params.workCategory,
      String(params.workContent).trim(),
      params.isOvertime ? 1 : 0,
      params.maintenanceOrderId || null,
      status,
      status === '通过' ? approverName : '',
      status === '通过' ? approvedAt : '',
      approverName,
      approvedAt,
      params.submittedByName,
      params.isProxySubmit ? 1 : 0,
      approvalTriggerReason,
      params.notes || ''
    );

  return { id: Number(r.lastInsertRowid), timesheetCode: code, status, approvalTriggerReason };
}

timesheetsAndSettlementRouter.post(
  '/timesheets',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'engineer'),
  (req, res) => {
    const user = req.user!;
    const {
      engineerId,
      reportCycleType,
      workDate,
      weekCode,
      dispatchId,
      workCategory,
      hours,
      workContent,
      isOvertime,
      maintenanceOrderId,
      notes,
    } = req.body || {};

    // 严格 RBAC：工程师仅可为自己报工
    const targetEngId =
      user.role === 'engineer' ? user.engineerId : Number(engineerId || user.engineerId);
    if (!targetEngId) {
      res.status(400).json({ error: '缺少报工工程师标识' });
      return;
    }

    const effectiveWorkDate = workDate ? normalizeIsoDate(workDate) : getLocalDateStr();
    const derivedWeekCode = isValidIsoDate(effectiveWorkDate) ? dateToWeekCode(effectiveWorkDate) : '';
    const effectiveWeekForLock = derivedWeekCode || weekCode;
    const effectiveCategory = workCategory || '项目有效工时';
    const effectiveDispatchId =
      effectiveCategory === '项目有效工时' && dispatchId ? Number(dispatchId) : null;

    if (
      user.role === 'dispatcher' &&
      effectiveCategory === '项目有效工时' &&
      Number(targetEngId) !== Number(user.engineerId || -1)
    ) {
      res.status(403).json({
        error: '权限不足：资源调度岗不可代报项目有效工时，仅所属项目经理（PM）或系统管理员可操作',
      });
      return;
    }
    if (user.role === 'pm' && Number(targetEngId) !== Number(user.engineerId || -1)) {
      if (effectiveDispatchId) {
        const dProj = db
          .prepare(
            `SELECT p.pm_user_id FROM dispatches d JOIN projects p ON p.id = d.project_id WHERE d.id = ?`
          )
          .get(effectiveDispatchId) as { pm_user_id: number | null } | undefined;
        if (!dProj || Number(dProj.pm_user_id) !== user.userId) {
          res.status(403).json({ error: '权限不足：项目经理仅可为本人负责项目的派工单代报工时' });
          return;
        }
      } else {
        res.status(403).json({ error: '权限不足：项目经理不可为他人代报非项目工时' });
        return;
      }
    }
    const confirmedLockM = getConfirmedLockedMonth(targetEngId, effectiveWorkDate, reportCycleType || '每日报工', effectiveWeekForLock);
    if (confirmedLockM) {
      res.status(400).json({
        error: buildCrossMonthWeeklyLockMsg('补报或改动工时', confirmedLockM, reportCycleType || '每日报工', effectiveWeekForLock, effectiveWorkDate),
      });
      return;
    }
    const settledLockM = getSettledLockedMonth(targetEngId, effectiveWorkDate, reportCycleType || '每日报工', effectiveWeekForLock);
    if (user.role !== 'admin' && settledLockM) {
      res.status(400).json({
        error: buildCrossMonthWeeklyLockMsg('补报或改动工时', settledLockM, reportCycleType || '每日报工', effectiveWeekForLock, effectiveWorkDate),
      });
      return;
    }

    try {
      const created = validateAndInsertTimesheet({
        engineerId: targetEngId,
        reportCycleType: reportCycleType || '每日报工',
        workDate: effectiveWorkDate,
        weekCode,
        dispatchId: effectiveDispatchId,
        workCategory: effectiveCategory,
        hours: Number(hours),
        workContent,
        isOvertime: Boolean(isOvertime),
        maintenanceOrderId: maintenanceOrderId ? Number(maintenanceOrderId) : null,
        notes: notes || '',
        submittedByName: user.displayName,
        isProxySubmit: user.role !== 'engineer' && targetEngId !== user.engineerId,
      });

      writeAuditLog({
        module: '工时报工',
        action: '提交报工',
        targetCode: created.timesheetCode,
        detail: `${user.displayName} 提交报工 ${hours}h（${effectiveCategory}）`,
        operatorName: user.displayName,
        operatorRole: user.role,
      });

      let isPmSelfSubmitted = false;
      if (effectiveDispatchId) {
        const dpCheck = db
          .prepare(`SELECT p.id, p.name, p.pm_user_id FROM dispatches d JOIN projects p ON p.id = d.project_id WHERE d.id = ?`)
          .get(effectiveDispatchId) as { id: number; name: string; pm_user_id: number | null } | undefined;
        if (dpCheck) {
          isPmSelfSubmitted = isProjectPmSelfApplicant(dpCheck.id, targetEngId);
        }
      }

      if (created.status === '待审') {
        try {
          const engRow = db
            .prepare(`SELECT name FROM engineers WHERE id = ?`)
            .get(targetEngId) as { name: string } | undefined;
          let projId: number | null = null;
          let projName = '';
          if (effectiveDispatchId) {
            const dp = db
              .prepare(
                `SELECT p.id, p.name FROM dispatches d JOIN projects p ON p.id = d.project_id WHERE d.id = ?`
              )
              .get(effectiveDispatchId) as { id: number; name: string } | undefined;
            if (dp) {
              projId = dp.id;
              projName = dp.name;
            }
          }
          notifyTimesheetPendingReview({
            timesheetId: created.id,
            engineerId: targetEngId,
            engineerName: engRow?.name || user.displayName,
            projectId: projId,
            projectName: projName,
            workDate: effectiveWorkDate,
            hours: Number(hours),
            reason: created.approvalTriggerReason || '触发审批规则',
          });
        } catch (notifyErr) {
          console.error('[WeCom Notify Error]', notifyErr);
        }
      }

      res.status(201).json({ ...created, isPmSelfTimesheet: isPmSelfSubmitted });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || '报工提交失败' });
    }
});

// 主管/PM 项目内批量代报（F03 校验 PM 负责项目，F09 初审通过待部门复核）
timesheetsAndSettlementRouter.post(
  '/timesheets/batch-proxy',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const { items } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      res.status(400).json({ error: '请提供批量代报明细' });
      return;
    }

    const results: { timesheetCode: string; status: string; approvalTriggerReason: string }[] = [];
    const pendingNotifyItems: {
      timesheetId: number;
      engineerId: number;
      workDate: string;
      hours: number;
      reason: string;
    }[] = [];
    try {
      db.exec('BEGIN');
      for (const item of items) {
        const effWorkDate = item.workDate ? normalizeIsoDate(item.workDate) : getLocalDateStr();
        const effCategory = item.workCategory || '项目有效工时';
        const effDispatchId =
          effCategory === '项目有效工时' && item.dispatchId ? Number(item.dispatchId) : null;
        if (req.user!.role === 'dispatcher' && effCategory === '项目有效工时') {
          throw new Error('权限不足：资源调度岗不可代报或免审直通项目有效工时，仅所属项目经理或管理员可操作');
        }
        if (req.user!.role === 'pm') {
          if (effCategory !== '项目有效工时') {
            throw new Error('权限不足：项目负责人批量代报仅限项目有效工时');
          }
          if (!effDispatchId) {
            throw new Error('权限不足：项目负责人批量代报必须关联本人负责项目的派工单');
          }
          const dRow = db
            .prepare(
              `SELECT p.pm_user_id FROM dispatches d JOIN projects p ON p.id = d.project_id WHERE d.id = ?`
            )
            .get(effDispatchId) as { pm_user_id: number | null } | undefined;
          if (!dRow || Number(dRow.pm_user_id) !== req.user!.userId) {
            throw new Error('权限不足：项目负责人仅可代报本人负责项目的工时');
          }
        }
        const effCycle = item.reportCycleType || '每周报工';
        const derivedBatchWeek = isValidIsoDate(effWorkDate) ? dateToWeekCode(effWorkDate) : '';
        const effWeekForLock = derivedBatchWeek || item.weekCode;
        const batchConfirmedM = getConfirmedLockedMonth(Number(item.engineerId), effWorkDate, effCycle, effWeekForLock);
        if (batchConfirmedM) {
          throw new Error(
            buildCrossMonthWeeklyLockMsg('批量代报', batchConfirmedM, effCycle, effWeekForLock, effWorkDate)
          );
        }
        const batchSettledM = getSettledLockedMonth(Number(item.engineerId), effWorkDate, effCycle, effWeekForLock);
        if (req.user!.role !== 'admin' && batchSettledM) {
          throw new Error(
            buildCrossMonthWeeklyLockMsg('批量代报', batchSettledM, effCycle, effWeekForLock, effWorkDate)
          );
        }
        const isPmSelfBatch =
          req.user!.role === 'pm' && Number(item.engineerId) === Number(req.user!.engineerId || -1);
        const created = validateAndInsertTimesheet({
          engineerId: Number(item.engineerId),
          reportCycleType: item.reportCycleType || '每周报工',
          workDate: effWorkDate,
          weekCode: item.weekCode,
          dispatchId: effDispatchId,
          workCategory: effCategory,
          hours: Number(item.hours),
          workContent: item.workContent || '项目内批量代报',
          isOvertime: Boolean(item.isOvertime),
          notes: item.notes || '',
          submittedByName: req.user!.displayName,
          isProxySubmit: true,
          forceDirectApprove: effCategory === '项目有效工时' && !isPmSelfBatch,
        });
        results.push({
          timesheetCode: created.timesheetCode,
          status: created.status,
          approvalTriggerReason: created.approvalTriggerReason,
        });
        if (created.status === '待审') {
          pendingNotifyItems.push({
            timesheetId: created.id,
            engineerId: Number(item.engineerId),
            workDate: effWorkDate,
            hours: Number(item.hours),
            reason: created.approvalTriggerReason || '触发审批规则',
          });
        }
      }
      const approvedCnt = results.filter((r) => r.status === '通过').length;
      const pendingCnt = results.length - approvedCnt;
      writeAuditLog({
        module: '工时报工',
        action: '项目内批量代报',
        detail: `批量代报 ${results.length} 条工时记录（通过 ${approvedCnt} 条，待审 ${pendingCnt} 条）`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      db.exec('COMMIT');

      for (const pn of pendingNotifyItems) {
        try {
          const engRow = db
            .prepare(`SELECT name FROM engineers WHERE id = ?`)
            .get(pn.engineerId) as { name: string } | undefined;
          const tsProjRow = db
            .prepare(
              `SELECT t.project_id, p.name as project_name
               FROM timesheets t
               LEFT JOIN projects p ON p.id = t.project_id
               WHERE t.id = ?`
            )
            .get(pn.timesheetId) as { project_id: number | null; project_name: string | null } | undefined;
          notifyTimesheetPendingReview({
            timesheetId: pn.timesheetId,
            engineerId: pn.engineerId,
            engineerName: engRow?.name || `工程师 #${pn.engineerId}`,
            projectId: tsProjRow?.project_id ?? null,
            projectName: tsProjRow?.project_name || '',
            workDate: pn.workDate,
            hours: pn.hours,
            reason: pn.reason,
          });
        } catch (notifyErr) {
          console.error('[WeCom Notify Error]', notifyErr);
        }
      }

      res.status(201).json({ count: results.length, results });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      const status = String(err?.message || '').includes('权限不足') ? 403 : 400;
      res.status(status).json({ error: err?.message || '批量代报存在不符合校验的记录' });
    }
  }
);

// 主管直接修改报工工时（防止正负冲抵）
timesheetsAndSettlementRouter.patch(
  '/timesheets/:id',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const id = Number(req.params.id);
    const { hours, workContent } = req.body || {};
    const existing = db
      .prepare(`SELECT * FROM timesheets WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '报工单不存在' });
      return;
    }
    if (existing.status === '通过') {
      res.status(400).json({
        error: '已通过的报工单不可直接修改工时（防止沿用原审批结果）；如需更正请先驳回或重新提报',
      });
      return;
    }
    const isPmSelfPatch = isProjectPmSelfApplicant(existing.project_id, Number(existing.engineer_id));
    if (req.user!.role === 'dispatcher') {
      if (req.user!.engineerId && Number(existing.engineer_id) === Number(req.user!.engineerId)) {
        res.status(403).json({
          error: '权限不足：资源调度岗不可自行修改本人的待审/驳回报工，请由系统管理员处理（或撤回后重提）',
        });
        return;
      }
      if (existing.project_id && !isPmSelfPatch) {
        res.status(403).json({ error: '权限不足：普通工程师项目工时仅可由所属项目经理（PM）或系统管理员更正' });
        return;
      }
    }
    // F03: 项目负责人不可自行修改本人待审/驳回报工，且仅可修改自己负责项目的他人报工
    if (req.user!.role === 'pm') {
      if (Number(existing.engineer_id) === Number(req.user!.engineerId || -1)) {
        res.status(403).json({
          error: '权限不足：PM 不可自行修改本人的待审/驳回报工，请由资源调度岗或系统管理员处理（或撤回后重提）',
        });
        return;
      }
      if (!existing.project_id) {
        res.status(403).json({ error: '权限不足：非项目工时仅可由系统管理员或资源调度岗更正' });
        return;
      }
      const proj = db
        .prepare(`SELECT pm_user_id FROM projects WHERE id = ?`)
        .get(existing.project_id) as { pm_user_id: number | null } | undefined;
      if (!proj || Number(proj.pm_user_id) !== req.user!.userId) {
        res.status(403).json({ error: '权限不足：项目负责人仅可处理本人负责项目的报工' });
        return;
      }
    }
    if (existing.project_id) {
      const pRow = db.prepare(`SELECT name, status FROM projects WHERE id = ?`).get(existing.project_id) as
        | { name: string; status: string }
        | undefined;
      if (pRow && ['已终止', '归档'].includes(pRow.status)) {
        res.status(400).json({ error: `项目「${pRow.name}」当前状态为「${pRow.status}」，不可修改历史报工工时` });
        return;
      }
    }
    const patchEngRow = db.prepare(`SELECT name, is_active FROM engineers WHERE id = ?`).get(existing.engineer_id) as
      | { name: string; is_active?: number }
      | undefined;
    if (!patchEngRow || Number(patchEngRow.is_active ?? 1) === 0) {
      res.status(400).json({ error: `工程师「${patchEngRow?.name || existing.engineer_id}」档案已停用，不可修改报工工时` });
      return;
    }
    const patchConfirmedM = getConfirmedLockedMonth(existing.engineer_id, existing.work_date, existing.report_cycle_type, existing.week_code);
    if (patchConfirmedM) {
      res.status(400).json({
        error: buildCrossMonthWeeklyLockMsg('修改工时', patchConfirmedM, existing.report_cycle_type, existing.week_code, existing.work_date),
      });
      return;
    }
    const patchSettledM = getSettledLockedMonth(existing.engineer_id, existing.work_date, existing.report_cycle_type, existing.week_code);
    if (req.user!.role !== 'admin' && patchSettledM) {
      res.status(400).json({
        error: buildCrossMonthWeeklyLockMsg('修改工时', patchSettledM, existing.report_cycle_type, existing.week_code, existing.work_date),
      });
      return;
    }
    const isWeeklyCycle = String(existing.report_cycle_type || '每日报工') === '每周报工';
    const maxSingleHours = isWeeklyCycle ? MAX_WEEKLY_HOURS : MAX_DAILY_HOURS;
    const nextHours = hours !== undefined ? Number(hours) : Number(existing.hours);
    if (!Number.isFinite(nextHours) || !Number.isInteger(nextHours) || nextHours < 1 || nextHours > maxSingleHours) {
      res.status(400).json({
        error: `修改后的工时必须为 1 ~ ${maxSingleHours} 之间的正整数小时（按每小时计，不可填小数）`,
      });
      return;
    }
    const otherWeekAgg = db
      .prepare(
        `SELECT COALESCE(SUM(hours), 0) as week_sum FROM timesheets
         WHERE engineer_id = ? AND UPPER(TRIM(week_code)) = ? AND status != '驳回' AND id != ?`
      )
      .get(existing.engineer_id, normalizeWeekCode(existing.week_code), id) as { week_sum: number };
    const nextWeekTotal = Number(((otherWeekAgg?.week_sum || 0) + nextHours).toFixed(2));
    if (nextWeekTotal > MAX_WEEKLY_HOURS + 1e-6) {
      res.status(400).json({
        error: `修改后周次 ${normalizeWeekCode(existing.week_code)} 累计工时（${nextWeekTotal}h）不可超过 ${MAX_WEEKLY_HOURS} 小时`,
      });
      return;
    }
    if (!isWeeklyCycle) {
      const otherDayAgg = db
        .prepare(
          `SELECT COALESCE(SUM(hours), 0) as day_sum FROM timesheets
           WHERE engineer_id = ? AND TRIM(work_date) = ? AND status != '驳回' AND id != ?
             AND COALESCE(report_cycle_type, '每日报工') != '每周报工'`
        )
        .get(existing.engineer_id, normalizeIsoDate(existing.work_date), id) as { day_sum: number };
      const nextDayTotal = Number(((otherDayAgg?.day_sum || 0) + nextHours).toFixed(2));
      if (nextDayTotal > MAX_DAILY_HOURS + 1e-6) {
        res.status(400).json({ error: `修改后单日累计工时（${nextDayTotal}h）不可超过 ${MAX_DAILY_HOURS} 小时` });
        return;
      }
    }

    if (
      (existing.status === '待审' || existing.status === '驳回') &&
      existing.dispatch_id
    ) {
      const disp = db
        .prepare(`SELECT * FROM dispatches WHERE id = ?`)
        .get(existing.dispatch_id) as Record<string, any> | undefined;
      if (disp && (disp.dispatch_status === '已完成' || Number(disp.is_auto_settled || 0) === 1)) {
        const otherAgg = db
          .prepare(
            `SELECT COALESCE(SUM(hours), 0) as cum FROM timesheets
             WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status != '驳回' AND id != ?`
          )
          .get(disp.id, id) as { cum: number };
        const nextDispTotal = Number(((otherAgg?.cum || 0) + nextHours).toFixed(2));
        if (nextDispTotal > Number(disp.dispatch_hours) + 1e-6) {
          res.status(400).json({ error: '已完结/自动收口派工单的报工修改不可超出当前派工工时上限' });
          return;
        }
      }
    }

    const existingReason = String(existing.approval_trigger_reason || '').replace(/（已更正为\s*\d+(?:\.\d+)?h）/g, '').trim();
    const nextReason =
      nextHours !== Number(existing.hours)
        ? existingReason
          ? `${existingReason}（已更正为 ${nextHours}h）`
          : `已更正为 ${nextHours}h`
        : existing.approval_trigger_reason;

    runInTx(() => {
      db.prepare(`UPDATE timesheets SET hours = ?, work_content = ?, approval_trigger_reason = ? WHERE id = ?`).run(
        nextHours,
        workContent ?? existing.work_content,
        nextReason,
        id
      );
      syncAutoSettledDispatchHours(existing.dispatch_id);
    });

    writeAuditLog({
      module: '工时报工',
      action: '主管更正工时',
      targetCode: existing.timesheet_code,
      detail: `报工单 ${existing.timesheet_code} 工时由 ${existing.hours}h 修正为 ${nextHours}h`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

// 简化一审终结：项目类由所属项目 PM（或管理员兜底）直接一审通过/驳回；非项目类由管理员/调度岗兜底
timesheetsAndSettlementRouter.post(
  '/timesheets/:id/review',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const id = Number(req.params.id);
    const { decision, rejectReason } = req.body || {};
    const normalizedDecision = decision === '初审通过' ? '通过' : decision;
    if (!['通过', '驳回'].includes(normalizedDecision)) {
      res.status(400).json({ error: '审批结果必须为 通过 / 驳回' });
      return;
    }
    if (normalizedDecision === '驳回' && !String(rejectReason || '').trim()) {
      res.status(400).json({ error: '驳回时请填写驳回原因' });
      return;
    }
    const existing = db
      .prepare(`SELECT * FROM timesheets WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '报工单不存在' });
      return;
    }
    if (existing.status === normalizedDecision) {
      res.status(400).json({ error: `该报工单当前已处于「${existing.status}」状态，无需重复操作` });
      return;
    }

    const user = req.user!;
    const revConfirmedM = getConfirmedLockedMonth(existing.engineer_id, existing.work_date, existing.report_cycle_type, existing.week_code);
    if (revConfirmedM) {
      res.status(400).json({
        error: buildCrossMonthWeeklyLockMsg('审批或退回历史报工', revConfirmedM, existing.report_cycle_type, existing.week_code, existing.work_date),
      });
      return;
    }
    const revSettledM = getSettledLockedMonth(existing.engineer_id, existing.work_date, existing.report_cycle_type, existing.week_code);
    if (user.role !== 'admin' && revSettledM) {
      res.status(400).json({
        error: buildCrossMonthWeeklyLockMsg('审批或退回历史报工', revSettledM, existing.report_cycle_type, existing.week_code, existing.work_date),
      });
      return;
    }
    if (user.role === 'dispatcher' && user.engineerId && Number(existing.engineer_id) === Number(user.engineerId)) {
      res.status(403).json({
        error: '权限不足：资源调度岗不可自批或退回本人的报工单，请由系统管理员审批',
      });
      return;
    }
    if (existing.project_id) {
      const isPmSelfReview = isProjectPmSelfApplicant(existing.project_id, Number(existing.engineer_id));
      // 项目类报工：普通工程师限所属 PM 或管理员审批；PM 本人异常/加班待审报工强制转由调度岗或管理员审批
      if (user.role === 'dispatcher' && !isPmSelfReview) {
        res.status(403).json({
          error: '权限不足：普通工程师项目工时审批仅限所属项目经理（PM）或系统管理员，调度岗仅审批非项目工时及 PM 本人待审单',
        });
        return;
      }
      if (user.role === 'pm') {
        if (Number(existing.engineer_id) === Number(user.engineerId || -1)) {
          res.status(403).json({
            error: '权限不足：PM 不可自行审批或退回本人的报工，请由资源调度岗或系统管理员审批',
          });
          return;
        }
        const proj = db
          .prepare(`SELECT pm_user_id FROM projects WHERE id = ?`)
          .get(existing.project_id) as { pm_user_id: number } | undefined;
        if (!proj || proj.pm_user_id !== user.userId) {
          res.status(403).json({ error: '权限不足：项目负责人仅可审批本人负责项目的报工' });
          return;
        }
      }
    } else {
      // 非项目类工时（如内部支持/培训/待派闲置超 8h）：由管理员或调度岗兜底审批
      if (user.role === 'pm') {
        res.status(403).json({ error: '权限不足：非项目工时请由系统管理员或资源调度岗审批' });
        return;
      }
    }

    // 审批通过（含驳回后重新批准）时，复核当日 24h 上限、派工归属/周次/状态、在组/借用资格以及剩余派工与周额度
    let cleanWorkDate = normalizeIsoDate(existing.work_date);
    let expectedWeek = normalizeWeekCode(existing.week_code);
    if (existing.project_id) {
      const projStatusRow = db
        .prepare(`SELECT name, status FROM projects WHERE id = ?`)
        .get(existing.project_id) as { name: string; status: string } | undefined;
      if (projStatusRow && ['已终止', '归档'].includes(projStatusRow.status)) {
        res.status(400).json({
          error: `审批拦截：项目「${projStatusRow.name}」当前状态为「${projStatusRow.status}」，不可通过或驳回历史报工`,
        });
        return;
      }
      if (normalizedDecision === '通过' && projStatusRow && projStatusRow.status === '暂停') {
        res.status(400).json({
          error: `审批拦截：项目「${projStatusRow.name}」当前处于「暂停」状态，不可审批通过报工`,
        });
        return;
      }
    }
    if (normalizedDecision === '通过') {
      const engActiveRow = db
        .prepare(`SELECT id, name, is_active FROM engineers WHERE id = ?`)
        .get(existing.engineer_id) as { id: number; name: string; is_active?: number } | undefined;
      if (!engActiveRow || Number(engActiveRow.is_active ?? 1) === 0) {
        res.status(400).json({ error: `审批拦截：工程师「${engActiveRow?.name || existing.engineer_id}」档案已停用，不可审批通过` });
        return;
      }
      if (!isValidIsoDate(cleanWorkDate)) {
        res.status(400).json({
          error: `审批拦截：该报工单工作日期无效（${existing.work_date}），请驳回后重新填报`,
        });
        return;
      }
      expectedWeek = dateToWeekCode(cleanWorkDate);

      if (existing.work_category === '项目有效工时' && existing.dispatch_id) {
        const disp = db
          .prepare(`SELECT * FROM dispatches WHERE id = ?`)
          .get(existing.dispatch_id) as Record<string, any> | undefined;
        if (!disp) {
          res.status(400).json({ error: '审批拦截：关联派工单不存在' });
          return;
        }
        if (Number(disp.engineer_id) !== Number(existing.engineer_id)) {
          res.status(400).json({ error: '审批拦截：关联派工单已改派给其他工程师，不可通过/恢复' });
          return;
        }
        const normDispWeek = normalizeWeekCode(disp.week_code);
        if (!isValidWeekCode(normDispWeek)) {
          res.status(400).json({
            error: `审批拦截：关联派工单周次无效（${disp.week_code}），不可通过/恢复`,
          });
          return;
        }
        if (normDispWeek !== expectedWeek || normDispWeek !== normalizeWeekCode(existing.week_code)) {
          res.status(400).json({
            error: `审批拦截：关联派工单周次（${normDispWeek}）与报工日期所属周次（${expectedWeek}）不一致（派工可能已顺延），不可通过/恢复`,
          });
          return;
        }
        const isWeeklyCycle = String(existing.report_cycle_type || '每日报工').trim() === '每周报工';
        const dispDateType = String(disp.date_type || '工作日');
        const workDow = new Date(`${cleanWorkDate}T00:00:00Z`).getUTCDay();
        if (dispDateType === '工作日') {
          if (workDow === 0 || workDow === 6) {
            res.status(400).json({
              error: '审批拦截：工作日派工单不可通过/恢复在周六或周日，周末请使用周末加班派工单',
            });
            return;
          }
        } else if (dispDateType === '周六加班') {
          if (isWeeklyCycle || workDow !== 6) {
            res.status(400).json({
              error: '审批拦截：周六加班派工单仅允许「每日报工」填报在对应周六日期，不可通过/恢复',
            });
            return;
          }
        } else if (dispDateType === '周日加班') {
          if (isWeeklyCycle || workDow !== 0) {
            res.status(400).json({
              error: '审批拦截：周日加班派工单仅允许「每日报工」填报在对应周日日期，不可通过/恢复',
            });
            return;
          }
        } else if (dispDateType === '周末双休加班' || dispDateType === '双休加班') {
          if (isWeeklyCycle || (workDow !== 0 && workDow !== 6)) {
            res.status(400).json({
              error: '审批拦截：周末双休加班派工单仅允许「每日报工」填报在对应周六或周日日期，不可通过/恢复',
            });
            return;
          }
        } else {
          res.status(400).json({ error: `审批拦截：未知派工日期类型「${dispDateType}」，不可通过/恢复` });
          return;
        }
        const isAutoSettledCompleted =
          (existing.status === '待审' || existing.status === '驳回') &&
          disp.dispatch_status === '已完成' &&
          Number(disp.is_auto_settled || 0) === 1;
        if (existing.status === '驳回' && disp.dispatch_status !== '已派工' && !isAutoSettledCompleted) {
          res.status(400).json({
            error: `重新审核拦截：关联派工单当前状态为「${disp.dispatch_status}」，不可恢复通过`,
          });
          return;
        }
        if (
          existing.status === '待审' &&
          ['已撤销', '待确认', '超派工待协调'].includes(disp.dispatch_status)
        ) {
          res.status(400).json({
            error: `审批拦截：关联派工单当前状态为「${disp.dispatch_status}」，不可直接审批通过`,
          });
          return;
        }
        const isAutoRejectedOnExit = String(existing.reject_reason || '').includes('自动驳回');
        if (!isAutoSettledCompleted || isAutoRejectedOnExit) {
          const inTeamCheck = db
            .prepare(
              `SELECT id FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
            )
            .get(disp.project_id, existing.engineer_id);
          if (!inTeamCheck) {
            res.status(400).json({ error: '审批拦截：该工程师当前不在所属项目组中，不可审批通过' });
            return;
          }
          const engRow = db.prepare(`SELECT * FROM engineers WHERE id = ?`).get(existing.engineer_id) as Record<string, any> | undefined;
          const projRow = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(disp.project_id) as Record<string, any> | undefined;
          if (
            engRow?.resource_type === 'CORE' &&
            (engRow.home_business || '').trim() !== (projRow?.customer_business || '').trim()
          ) {
            const brwOk = db
              .prepare(`SELECT id FROM borrow_requests WHERE engineer_id = ? AND to_project_id = ? AND status = '通过' LIMIT 1`)
              .get(existing.engineer_id, disp.project_id);
            if (!brwOk) {
              res.status(400).json({ error: '审批拦截：跨业务 Core 借用已归还或未通过，不可审批通过' });
              return;
            }
          }
        } else {
          // 自动收口已完成派工单恢复通过：严禁超原收口上限，且报工日期必须落在该工程师历史在组期与借用有效期内
          const otherAgg = db
            .prepare(
              `SELECT COALESCE(SUM(hours), 0) as cum FROM timesheets
               WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status != '驳回' AND id != ?`
            )
            .get(disp.id, id) as { cum: number };
          const nextDispTotal = Number(((otherAgg?.cum || 0) + Number(existing.hours || 0)).toFixed(2));
          if (nextDispTotal > Number(disp.dispatch_hours || 0) + 1e-6) {
            res.status(400).json({
              error: `审批拦截：自动收口派工单恢复通过后累计（${nextDispTotal}h）不可超过原收口上限 ${disp.dispatch_hours}h`,
            });
            return;
          }
          const histMember = db
            .prepare(
              `SELECT id FROM project_members
               WHERE project_id = ? AND engineer_id = ?
                 AND (TRIM(COALESCE(join_date, '')) = '' OR TRIM(join_date) <= ?)
                 AND (TRIM(COALESCE(exit_date, '')) = '' OR ? <= TRIM(exit_date))
               LIMIT 1`
            )
            .get(disp.project_id, existing.engineer_id, cleanWorkDate, cleanWorkDate);
          if (!histMember) {
            res.status(400).json({
              error: `审批拦截：报工日期 ${cleanWorkDate} 不在该工程师的历史在组期间内，不可恢复通过`,
            });
            return;
          }
          const engRow = db.prepare(`SELECT * FROM engineers WHERE id = ?`).get(existing.engineer_id) as Record<string, any> | undefined;
          const projRow = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(disp.project_id) as Record<string, any> | undefined;
          if (
            engRow?.resource_type === 'CORE' &&
            (engRow.home_business || '').trim() !== (projRow?.customer_business || '').trim()
          ) {
            const histBorrow = db
              .prepare(
                `SELECT id FROM borrow_requests
                 WHERE engineer_id = ? AND to_project_id = ? AND status IN ('通过', '已归还')
                   AND (TRIM(COALESCE(start_date, '')) = '' OR TRIM(start_date) <= ?)
                   AND (
                     CASE
                       WHEN TRIM(COALESCE(actual_return_date, '')) != '' THEN ? <= TRIM(actual_return_date)
                       WHEN TRIM(COALESCE(expected_return_date, '')) != '' THEN ? <= TRIM(expected_return_date)
                       ELSE 1
                     END
                   )
                 LIMIT 1`
              )
              .get(existing.engineer_id, disp.project_id, cleanWorkDate, cleanWorkDate, cleanWorkDate);
            if (!histBorrow) {
              res.status(400).json({
                error: `审批拦截：报工日期 ${cleanWorkDate} 不在跨业务 Core 借用有效期内，不可恢复通过`,
              });
              return;
            }
          }
        }
      }
      if (existing.status === '驳回') {
        const weekOtherAgg = db
          .prepare(
            `SELECT COALESCE(SUM(hours), 0) as week_sum FROM timesheets
             WHERE engineer_id = ? AND UPPER(TRIM(week_code)) = ? AND status != '驳回' AND id != ?`
          )
          .get(existing.engineer_id, expectedWeek, id) as { week_sum: number };
        const restoredWeekTotal = Number(((weekOtherAgg?.week_sum || 0) + Number(existing.hours)).toFixed(2));
        if (restoredWeekTotal > MAX_WEEKLY_HOURS + 1e-6) {
          res.status(400).json({
            error: `恢复通过拦截：周次 ${expectedWeek} 累计工时（${restoredWeekTotal}h）超出 ${MAX_WEEKLY_HOURS} 小时上限`,
          });
          return;
        }
        if (String(existing.report_cycle_type || '每日报工') !== '每周报工') {
          const dayOtherAgg = db
            .prepare(
              `SELECT COALESCE(SUM(hours), 0) as day_sum FROM timesheets
               WHERE engineer_id = ? AND TRIM(work_date) = ? AND status != '驳回'
                 AND COALESCE(report_cycle_type, '每日报工') != '每周报工' AND id != ?`
            )
            .get(existing.engineer_id, cleanWorkDate, id) as { day_sum: number };
          const restoredDayTotal = Number(((dayOtherAgg?.day_sum || 0) + Number(existing.hours)).toFixed(2));
          if (restoredDayTotal > MAX_DAILY_HOURS + 1e-6) {
            res.status(400).json({ error: `恢复通过拦截：当日累计工时（${restoredDayTotal}h）超出 ${MAX_DAILY_HOURS} 小时上限` });
            return;
          }
        }
      }
    }

    const targetStatus = normalizedDecision;
    const now = getLocalDateTimeStr();
    if (targetStatus === '通过') {
      let nextTriggerReason = String(existing.approval_trigger_reason || '');
      if (existing.status === '驳回' && existing.work_category === '项目有效工时' && existing.dispatch_id) {
        const disp = db
          .prepare(`SELECT dispatch_hours, dispatch_status FROM dispatches WHERE id = ?`)
          .get(existing.dispatch_id) as { dispatch_hours: number; dispatch_status: string } | undefined;
        if (disp && disp.dispatch_status === '已派工') {
          const otherAgg = db
            .prepare(
              `SELECT COALESCE(SUM(hours), 0) as cum FROM timesheets
               WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status != '驳回' AND id != ?`
            )
            .get(existing.dispatch_id, id) as { cum: number };
          const cumAfter = Number(((otherAgg?.cum || 0) + Number(existing.hours || 0)).toFixed(2));
          if (cumAfter > Number(disp.dispatch_hours || 0) + 1e-6) {
            const trace = `PM特批恢复：累计 ${cumAfter}h 超原派工 ${disp.dispatch_hours}h`;
            nextTriggerReason = nextTriggerReason ? `${nextTriggerReason}；${trace}` : trace;
          }
        }
      }
      runInTx(() => {
        db.prepare(
          `UPDATE timesheets
           SET status = '通过',
               work_date = ?, week_code = ?,
               first_approver_name = ?, first_approved_at = ?,
               second_approver_name = '', second_approved_at = '',
               approver_name = ?, approved_at = ?, reject_reason = '',
               approval_trigger_reason = ?
           WHERE id = ?`
        ).run(cleanWorkDate, expectedWeek, user.displayName, now, user.displayName, now, nextTriggerReason, id);
        syncAutoSettledDispatchHours(existing.dispatch_id);
      });
    } else {
      runInTx(() => {
        db.prepare(
          `UPDATE timesheets
           SET status = '驳回', approver_name = ?, approved_at = ?, reject_reason = ?
           WHERE id = ?`
        ).run(user.displayName, now, String(rejectReason).trim(), id);
        syncAutoSettledDispatchHours(existing.dispatch_id);
      });
    }

    writeAuditLog({
      module: '工时审批',
      action: `报工${targetStatus}`,
      targetCode: existing.timesheet_code,
      detail: `报工单 ${existing.timesheet_code}（${existing.hours}h）审批：${targetStatus}`,
      operatorName: user.displayName,
      operatorRole: user.role,
    });
    notifyTimesheetReviewed({
      timesheetId: id,
      engineerId: Number(existing.engineer_id),
      decision: targetStatus,
      workDate: cleanWorkDate,
      hours: Number(existing.hours || 0),
      reviewerName: user.displayName,
      comment: targetStatus === '驳回' ? String(rejectReason || '') : '',
    });
    res.json({ ok: true, status: targetStatus });
  }
);

// 撤回待审/已驳回的报工单（本人或管理员）
timesheetsAndSettlementRouter.delete('/timesheets/:id', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const existing = db
    .prepare(`SELECT * FROM timesheets WHERE id = ?`)
    .get(id) as Record<string, any> | undefined;
  if (!existing) {
    res.status(404).json({ error: '报工单不存在' });
    return;
  }
  const user = req.user!;
  const isOwner = Boolean(user.engineerId) && Number(existing.engineer_id) === Number(user.engineerId);
  if (user.role !== 'admin' && !isOwner) {
    res.status(403).json({ error: '权限不足：仅本人或系统管理员可撤回报工单' });
    return;
  }
  if (!['待审', '驳回'].includes(existing.status)) {
    res.status(400).json({ error: `当前报工单状态为「${existing.status}」，已通过记录不可直接撤回` });
    return;
  }
  if (existing.project_id) {
    const pRow = db.prepare(`SELECT name, status FROM projects WHERE id = ?`).get(existing.project_id) as
      | { name: string; status: string }
      | undefined;
    if (pRow && ['已终止', '归档'].includes(pRow.status)) {
      res.status(400).json({ error: `项目「${pRow.name}」当前状态为「${pRow.status}」，不可撤回历史报工` });
      return;
    }
  }
  const delConfirmedM = getConfirmedLockedMonth(existing.engineer_id, existing.work_date, existing.report_cycle_type, existing.week_code);
  if (delConfirmedM) {
    res.status(400).json({
      error: buildCrossMonthWeeklyLockMsg('撤回历史报工', delConfirmedM, existing.report_cycle_type, existing.week_code, existing.work_date),
    });
    return;
  }
  const delSettledM = getSettledLockedMonth(existing.engineer_id, existing.work_date, existing.report_cycle_type, existing.week_code);
  if (user.role !== 'admin' && delSettledM) {
    res.status(400).json({
      error: buildCrossMonthWeeklyLockMsg('撤回历史报工', delSettledM, existing.report_cycle_type, existing.week_code, existing.work_date),
    });
    return;
  }

  runInTx(() => {
    db.prepare(`DELETE FROM timesheets WHERE id = ?`).run(id);
    syncAutoSettledDispatchHours(existing.dispatch_id);
  });
  writeAuditLog({
    module: '工时报工',
    action: '撤回报工',
    targetCode: existing.timesheet_code,
    detail: `撤回报工单 ${existing.timesheet_code}（${existing.work_date}，${existing.hours}h，原状态：${existing.status}）`,
    operatorName: user.displayName,
    operatorRole: user.role,
  });
  res.json({ ok: true });
});

// ==================== 2. 维保工单与投诉质量记录 ====================
timesheetsAndSettlementRouter.get('/maintenance-orders', requireAuth, (req, res) => {
  const user = req.user!;
  const rows =
    user.role === 'engineer'
      ? db
          .prepare(
            `SELECT m.*, p.name as project_name, p.project_code, e.name as engineer_name
             FROM maintenance_orders m
             JOIN projects p ON p.id = m.project_id
             JOIN engineers e ON e.id = m.engineer_id
             WHERE m.engineer_id = ?
             ORDER BY m.id DESC`
          )
          .all(user.engineerId || -1)
      : user.role === 'pm'
      ? db
          .prepare(
            `SELECT m.*, p.name as project_name, p.project_code, e.name as engineer_name
             FROM maintenance_orders m
             JOIN projects p ON p.id = m.project_id
             JOIN engineers e ON e.id = m.engineer_id
             WHERE p.pm_user_id = ? OR m.engineer_id = ?
             ORDER BY m.id DESC`
          )
          .all(user.userId, user.engineerId || -1)
      : db
          .prepare(
            `SELECT m.*, p.name as project_name, p.project_code, e.name as engineer_name
             FROM maintenance_orders m
             JOIN projects p ON p.id = m.project_id
             JOIN engineers e ON e.id = m.engineer_id
             ORDER BY m.id DESC`
          )
          .all();
  res.json({ orders: rows });
});

timesheetsAndSettlementRouter.post(
  '/maintenance-orders',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const {
      projectId,
      maintenanceType,
      engineerId,
      startDate,
      endDate,
      description,
      plannedHours,
      hasComplaint,
      customerFeedback,
    } = req.body || {};
    if (!projectId || !maintenanceType || !engineerId || !startDate || !description) {
      res.status(400).json({ error: '请填写完整的维保工单信息' });
      return;
    }
    if (!isValidIsoDate(startDate)) {
      res.status(400).json({ error: `无效的开始日期：${startDate}` });
      return;
    }
    if (endDate && !isValidIsoDate(endDate)) {
      res.status(400).json({ error: `无效的结束日期：${endDate}` });
      return;
    }
    if (endDate && String(endDate) < String(startDate)) {
      res.status(400).json({ error: '结束日期不能早于开始日期' });
      return;
    }
    const planH = plannedHours !== undefined ? Number(plannedHours) : 0;
    if (!Number.isFinite(planH) || planH < 0) {
      res.status(400).json({ error: '计划工时必须为非负数字' });
      return;
    }
    const proj = db
      .prepare(`SELECT id, name, pm_user_id, status, is_presales FROM projects WHERE id = ?`)
      .get(Number(projectId)) as
      | { id: number; name: string; pm_user_id: number | null; status: string; is_presales: number }
      | undefined;
    if (!proj) {
      res.status(404).json({ error: '关联项目不存在' });
      return;
    }
    if (Number(proj.is_presales || 0) === 1) {
      res.status(400).json({ error: '售前项目不可创建售后维保工单' });
      return;
    }
    if (['已终止', '归档'].includes(proj.status)) {
      res.status(400).json({ error: `项目「${proj.name}」当前状态为「${proj.status}」，不可新建维保工单` });
      return;
    }
    if (req.user!.role === 'pm' && Number(proj.pm_user_id) !== req.user!.userId) {
      res.status(403).json({ error: '权限不足：项目经理仅可为本人负责项目创建维保工单' });
      return;
    }
    if (!MAINTENANCE_TYPES.includes(String(maintenanceType) as any)) {
      res.status(400).json({ error: `无效的维保类型：${maintenanceType}（仅允许：${MAINTENANCE_TYPES.join(' / ')}）` });
      return;
    }
    const eng = db.prepare(`SELECT id, name, is_active FROM engineers WHERE id = ?`).get(Number(engineerId)) as { id: number; name: string; is_active?: number } | undefined;
    if (!eng) {
      res.status(404).json({ error: '关联工程师不存在' });
      return;
    }
    if (Number(eng.is_active ?? 1) === 0) {
      res.status(400).json({ error: `工程师「${eng.name}」已停用，不可新建维保工单` });
      return;
    }
    if (hasConfirmedMonthlySettlement(Number(engineerId), String(startDate))) {
      res.status(400).json({ error: '该工程师当月月度结算已确认归档，不可新增影响绩效的维保工单' });
      return;
    }
    const code = nextCode('MNT', 'maintenance_orders', 'order_code');
    const r = db
      .prepare(
        `INSERT INTO maintenance_orders
          (order_code, project_id, maintenance_type, engineer_id, start_date, end_date, description, planned_hours, has_complaint, status, customer_feedback)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '待处理', ?)`
      )
      .run(
        code,
        Number(projectId),
        maintenanceType,
        Number(engineerId),
        startDate,
        endDate || '',
        description,
        planH,
        hasComplaint ? 1 : 0,
        customerFeedback || ''
      );
    writeAuditLog({
      module: '维保工单',
      action: '新建维保工单',
      targetCode: code,
      detail: `项目 #${projectId} 新建 ${maintenanceType} 工单 ${code}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.status(201).json({ id: Number(r.lastInsertRowid), orderCode: code });
  }
);

timesheetsAndSettlementRouter.patch(
  '/maintenance-orders/:id',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher'),
  (req, res) => {
    const id = Number(req.params.id);
    const { status, endDate, hasComplaint, customerFeedback } = req.body || {};
    const existing = db
      .prepare(`SELECT * FROM maintenance_orders WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '维保工单不存在' });
      return;
    }
    const proj = db
      .prepare(`SELECT pm_user_id, status FROM projects WHERE id = ?`)
      .get(existing.project_id) as { pm_user_id: number | null; status: string } | undefined;
    if (req.user!.role !== 'admin' && req.user!.engineerId && Number(existing.engineer_id) === Number(req.user!.engineerId)) {
      res.status(403).json({
        error: '权限不足：非管理员不可自行修改或闭环责任人为本人的维保工单（含客诉标记），请由其他调度岗或系统管理员处理',
      });
      return;
    }
    if (req.user!.role === 'pm') {
      if (!proj || Number(proj.pm_user_id) !== req.user!.userId) {
        res.status(403).json({ error: '权限不足：项目经理仅可更新本人负责项目的维保工单' });
        return;
      }
    }
    if (proj && ['已终止', '归档'].includes(proj.status)) {
      res.status(400).json({ error: `项目当前状态为「${proj.status}」，不可修改维保工单` });
      return;
    }
    const nextComplaintFlag = hasComplaint !== undefined ? (hasComplaint ? 1 : 0) : Number(existing.has_complaint || 0);
    if (
      nextComplaintFlag !== Number(existing.has_complaint || 0) &&
      hasConfirmedMonthlySettlement(Number(existing.engineer_id), String(existing.start_date))
    ) {
      res.status(400).json({ error: '该工程师当月月度结算已确认归档，不可更改影响绩效的投诉标记（但可正常更新结束日期/反馈并闭环）' });
      return;
    }
    if (status !== undefined && !['待处理', '完成', '闭环'].includes(String(status))) {
      res.status(400).json({ error: `无效的维保工单状态：${status}` });
      return;
    }
    if (existing.status === '闭环' && status !== undefined && status !== '闭环') {
      res.status(400).json({ error: '已闭环维保工单不可重新开启' });
      return;
    }
    if (endDate !== undefined && String(endDate).trim() !== '' && !isValidIsoDate(String(endDate))) {
      res.status(400).json({ error: `无效的结束日期：${endDate}` });
      return;
    }
    if (endDate && existing.start_date && String(endDate) < String(existing.start_date)) {
      res.status(400).json({ error: '结束日期不能早于开始日期' });
      return;
    }
    const nextStatus = status ?? existing.status;
    let nextEndDate = endDate ?? existing.end_date;
    if (nextStatus === '闭环' && !String(nextEndDate || '').trim()) {
      const today = getLocalDateStr();
      nextEndDate = existing.start_date && today < String(existing.start_date) ? String(existing.start_date) : today;
    }
    db.prepare(
      `UPDATE maintenance_orders SET status = ?, end_date = ?, has_complaint = ?, customer_feedback = ? WHERE id = ?`
    ).run(
      nextStatus,
      nextEndDate,
      hasComplaint !== undefined ? (hasComplaint ? 1 : 0) : existing.has_complaint,
      customerFeedback ?? existing.customer_feedback,
      id
    );
    writeAuditLog({
      module: '维保工单',
      action: '更新/闭环维保工单',
      targetCode: existing.order_code,
      detail: `维保工单 ${existing.order_code} 状态更新为 ${status ?? existing.status}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

timesheetsAndSettlementRouter.get('/quality-records', requireAuth, (req, res) => {
  const user = req.user!;
  const rows =
    user.role === 'engineer'
      ? (db
          .prepare(
            `SELECT q.*, p.name as project_name, p.project_code, e.name as engineer_name
             FROM quality_records q
             JOIN projects p ON p.id = q.project_id
             JOIN engineers e ON e.id = q.engineer_id
             WHERE q.engineer_id = ?
             ORDER BY q.id DESC`
          )
          .all(user.engineerId || -1) as Record<string, any>[]).map(
          ({ dcn_material_cost: _mc, dcn_labor_cost: _lc, ...rest }) => rest
        )
      : user.role === 'pm'
      ? (db
          .prepare(
            `SELECT q.*, p.name as project_name, p.project_code, p.pm_user_id, e.name as engineer_name
             FROM quality_records q
             JOIN projects p ON p.id = q.project_id
             JOIN engineers e ON e.id = q.engineer_id
             WHERE p.pm_user_id = ? OR q.engineer_id = ?
             ORDER BY q.id DESC`
          )
          .all(user.userId, user.engineerId || -1) as Record<string, any>[]).map((r) => {
          const { pm_user_id: pmUid, ...rest } = r;
          if (Number(pmUid || 0) !== Number(user.userId)) {
            const { dcn_material_cost: _mc, dcn_labor_cost: _lc, ...safe } = rest;
            return safe;
          }
          return rest;
        })
      : db
          .prepare(
            `SELECT q.*, p.name as project_name, p.project_code, e.name as engineer_name
             FROM quality_records q
             JOIN projects p ON p.id = q.project_id
             JOIN engineers e ON e.id = q.engineer_id
             ORDER BY q.id DESC`
          )
          .all();
  res.json({ records: rows });
});

timesheetsAndSettlementRouter.post(
  '/quality-records',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher', 'hr'),
  (req, res) => {
    const {
      projectId,
      engineerId,
      recordType,
      occurDate,
      category,
      description,
      dcnMaterialCost,
      dcnLaborCost,
      resolution,
      isClosed,
      penaltyPoints,
    } = req.body || {};
    if (!projectId || !engineerId || !recordType || !occurDate || !description) {
      res.status(400).json({ error: '请填写完整的投诉与设计质量记录信息' });
      return;
    }
    if (!isValidIsoDate(occurDate)) {
      res.status(400).json({ error: `无效的发生日期：${occurDate}` });
      return;
    }
    const cleanCategory = category !== undefined && String(category).trim() !== '' ? String(category).trim() : '质量';
    const matCost = dcnMaterialCost !== undefined ? Number(dcnMaterialCost) : 0;
    const labCost = dcnLaborCost !== undefined ? Number(dcnLaborCost) : 0;
    const penPts = penaltyPoints !== undefined ? Number(penaltyPoints) : 0;
    if (!Number.isFinite(matCost) || matCost < 0 || !Number.isFinite(labCost) || labCost < 0 || !Number.isFinite(penPts) || penPts < 0) {
      res.status(400).json({ error: 'DCN 物料/人工成本与质量扣分必须为非负数字' });
      return;
    }
    const proj = db
      .prepare(`SELECT id, name, pm_user_id, status, is_presales FROM projects WHERE id = ?`)
      .get(Number(projectId)) as
      | { id: number; name: string; pm_user_id: number | null; status: string; is_presales: number }
      | undefined;
    if (!proj) {
      res.status(404).json({ error: '关联项目不存在' });
      return;
    }
    if (Number(proj.is_presales || 0) === 1) {
      res.status(400).json({ error: '售前项目不可登记质量/投诉记录' });
      return;
    }
    if (['已终止', '归档'].includes(proj.status)) {
      res.status(400).json({ error: `项目「${proj.name}」当前状态为「${proj.status}」，不可登记质量/投诉记录` });
      return;
    }
    if (req.user!.role === 'pm' && Number(proj.pm_user_id) !== req.user!.userId) {
      res.status(403).json({ error: '权限不足：项目经理仅可为本人负责项目登记质量/投诉记录' });
      return;
    }
    if (!QUALITY_RECORD_TYPES.includes(String(recordType) as any)) {
      res.status(400).json({ error: `无效的质量记录类型：${recordType}（仅允许：${QUALITY_RECORD_TYPES.join(' / ')}）` });
      return;
    }
    const eng = db.prepare(`SELECT id, name, is_active FROM engineers WHERE id = ?`).get(Number(engineerId)) as { id: number; name: string; is_active?: number } | undefined;
    if (!eng) {
      res.status(404).json({ error: '关联工程师不存在' });
      return;
    }
    if (Number(eng.is_active ?? 1) === 0) {
      res.status(400).json({ error: `工程师「${eng.name}」已停用，不可登记质量/投诉记录` });
      return;
    }
    if (hasConfirmedMonthlySettlement(Number(engineerId), String(occurDate))) {
      res.status(400).json({ error: '该工程师当月月度结算已确认归档，不可新增影响绩效的质量/投诉记录' });
      return;
    }
    const code = nextCode('QLT', 'quality_records', 'record_code');
    const r = db
      .prepare(
        `INSERT INTO quality_records
          (record_code, project_id, engineer_id, record_type, occur_date, category, description, dcn_material_cost, dcn_labor_cost, resolution, is_closed, penalty_points)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        code,
        Number(projectId),
        Number(engineerId),
        recordType,
        occurDate,
        cleanCategory,
        description,
        matCost,
        labCost,
        resolution || '',
        isClosed ? 1 : 0,
        penPts
      );

    writeAuditLog({
      module: '质量与投诉',
      action: '登记质量/投诉记录',
      targetCode: code,
      detail: `登记 ${recordType}（工程师 #${engineerId}，DCN成本 ¥${Number(dcnMaterialCost || 0) + Number(dcnLaborCost || 0)}）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.status(201).json({ id: Number(r.lastInsertRowid), recordCode: code });
  }
);

timesheetsAndSettlementRouter.patch(
  '/quality-records/:id',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher', 'hr'),
  (req, res) => {
    const id = Number(req.params.id);
    const { resolution, isClosed, penaltyPoints } = req.body || {};
    const existing = db
      .prepare(`SELECT * FROM quality_records WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '记录不存在' });
      return;
    }
    const proj = db
      .prepare(`SELECT pm_user_id, status FROM projects WHERE id = ?`)
      .get(existing.project_id) as { pm_user_id: number | null; status: string } | undefined;
    if (req.user!.role !== 'admin' && req.user!.engineerId && Number(existing.engineer_id) === Number(req.user!.engineerId)) {
      res.status(403).json({
        error: '权限不足：非管理员不可自行修改扣分或闭环责任人为本人的质量/投诉记录，请由其他 HR 或系统管理员处理',
      });
      return;
    }
    if (req.user!.role === 'pm') {
      if (!proj || Number(proj.pm_user_id) !== req.user!.userId) {
        res.status(403).json({ error: '权限不足：项目经理仅可更新本人负责项目的质量记录' });
        return;
      }
    }
    if (proj && ['已终止', '归档'].includes(proj.status)) {
      res.status(400).json({ error: `项目当前状态为「${proj.status}」，不可修改质量记录` });
      return;
    }
    if (
      penaltyPoints !== undefined &&
      Number(penaltyPoints) !== Number(existing.penalty_points || 0) &&
      hasConfirmedMonthlySettlement(Number(existing.engineer_id), String(existing.occur_date))
    ) {
      res.status(400).json({ error: '该工程师当月月度结算已确认归档，不可更改质量扣分（但可正常补充处理措施并闭环）' });
      return;
    }
    if (penaltyPoints !== undefined && (!Number.isFinite(Number(penaltyPoints)) || Number(penaltyPoints) < 0)) {
      res.status(400).json({ error: '质量扣分必须为非负数字' });
      return;
    }
    const nextClosed = isClosed !== undefined ? (isClosed ? 1 : 0) : existing.is_closed;
    let nextResolution = resolution ?? existing.resolution;
    if (Number(nextClosed) === 1 && !String(nextResolution || '').trim()) {
      nextResolution = '已处理闭环';
    }
    db.prepare(
      `UPDATE quality_records SET resolution = ?, is_closed = ?, penalty_points = ? WHERE id = ?`
    ).run(
      nextResolution,
      nextClosed,
      penaltyPoints !== undefined ? Number(penaltyPoints) : existing.penalty_points,
      id
    );
    writeAuditLog({
      module: '质量与投诉',
      action: '更新/闭环质量记录',
      targetCode: existing.record_code,
      detail: `质量记录 ${existing.record_code} 闭环状态=${isClosed ?? existing.is_closed}，扣分=${penaltyPoints ?? existing.penalty_points}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

// ==================== 3. 月度考勤快照（CSV 模板/导入/结算锁定/管理员解锁重刷） ====================
function buildPmMemberMonthScopeSql(engineerIdExpr: string, monthCodeExpr: string): string {
  return `EXISTS (
    SELECT 1
    FROM project_members pm
    JOIN projects p ON p.id = pm.project_id
    WHERE pm.engineer_id = ${engineerIdExpr}
      AND p.pm_user_id = ?
      AND (TRIM(COALESCE(pm.join_date, '')) = '' OR substr(TRIM(pm.join_date), 1, 7) <= ${monthCodeExpr})
      AND (
        pm.member_status = '在组'
        OR (
          pm.member_status = '已退出'
          AND TRIM(COALESCE(pm.exit_date, '')) != ''
          AND substr(TRIM(pm.exit_date), 1, 7) >= ${monthCodeExpr}
        )
      )
  )`;
}

timesheetsAndSettlementRouter.get(
  '/attendance-snapshots',
  requireAuth,
  requireRoles('admin', 'hr', 'pm', 'engineer'),
  (req, res) => {
  const monthCode = req.query.monthCode ? String(req.query.monthCode).trim() : '';
  if (monthCode && !isValidMonthCode(monthCode)) {
    res.status(400).json({ error: `无效月份格式：${monthCode}（应为 YYYY-MM）` });
    return;
  }
  const user = req.user!;
  const conds: string[] = [];
  const params: any[] = [];
  if (monthCode) {
    conds.push(`a.month_code = ?`);
    params.push(monthCode);
  }
  if (user.role === 'engineer') {
    conds.push(`a.engineer_id = ?`);
    params.push(user.engineerId || -1);
  } else if (user.role === 'pm') {
    if (user.engineerId) {
      conds.push(`(${buildPmMemberMonthScopeSql('a.engineer_id', 'a.month_code')} OR a.engineer_id = ?)`);
      params.push(user.userId, user.engineerId);
    } else {
      conds.push(buildPmMemberMonthScopeSql('a.engineer_id', 'a.month_code'));
      params.push(user.userId);
    }
  }
  const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT a.*, e.engineer_code, e.name as engineer_name, e.job_role, e.exp_level, e.resource_type
       FROM attendance_snapshots a
       JOIN engineers e ON e.id = a.engineer_id
       ${whereSql}
       ORDER BY a.month_code DESC, a.engineer_id ASC, a.version_no DESC`
    )
    .all(...params);
  res.json({ snapshots: rows });
});

timesheetsAndSettlementRouter.get(
  '/attendance-snapshots/template.csv',
  requireAuth,
  requireRoles('admin', 'hr'),
  (req, res) => {
    const reqMonth = req.query.monthCode ? String(req.query.monthCode).trim() : '';
    if (reqMonth && !isValidMonthCode(reqMonth)) {
      res.status(400).json({ error: `无效月份格式：${reqMonth}（应为 YYYY-MM）` });
      return;
    }
    const engineers = db
      .prepare(`SELECT engineer_code, name FROM engineers WHERE COALESCE(is_active, 1) = 1 ORDER BY id ASC`)
      .all() as { engineer_code: string; name: string }[];
    const lines = ['工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源'];
    const curMonth = reqMonth || getCurrentMonthCode();
    for (const eng of engineers) {
      lines.push(
        [eng.engineer_code, eng.name, curMonth, 176, 176, 0, '人事考勤系统']
          .map(escapeCsvCell)
          .join(',')
      );
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="attendance_import_template.csv"'
    );
    res.send('\uFEFF' + lines.join('\r\n'));
  }
);

timesheetsAndSettlementRouter.post(
  '/attendance-snapshots/import-csv',
  requireAuth,
  requireRoles('admin', 'hr'),
  (req, res) => {
    const { csvText, monthCode } = req.body || {};
    if (!csvText || typeof csvText !== 'string') {
      res.status(400).json({ error: '请上传或粘贴考勤 CSV 内容' });
      return;
    }
    const selectedMonth = String(monthCode || '').trim();
    if (selectedMonth && !isValidMonthCode(selectedMonth)) {
      res.status(400).json({ error: `无效月份格式：${selectedMonth}（应为 YYYY-MM）` });
      return;
    }

    const lines = csvText
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    if (lines.length < 2) {
      res.status(400).json({ error: 'CSV 至少包含表头和一条数据行' });
      return;
    }

    let imported = 0;
    let skippedSettled = 0;
    const errors: string[] = [];
    const seenKeys = new Set<string>();
    const checkConfirmedSettlementStmt = db.prepare(
      `SELECT 1 FROM monthly_settlements WHERE engineer_id = ? AND month_code = ? AND is_confirmed = 1 LIMIT 1`
    );

    const parseAttCsvRow = (line: string): string[] => {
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
    };

    try {
      db.exec('BEGIN');
      for (let i = 1; i < lines.length; i++) {
        const cols = parseAttCsvRow(lines[i]);
        if (cols.length < 6) {
          errors.push(`第 ${i + 1} 行列数不足`);
          continue;
        }
        const [engCode, engName, rowMonth, shouldStr, actualStr, leaveStr, sourceStr] = cols;
        const cleanRowMonth = String(rowMonth || '').trim();
        let targetMonth = '';
        if (cleanRowMonth) {
          if (!isValidMonthCode(cleanRowMonth)) {
            errors.push(`第 ${i + 1} 行考勤月份格式无效（${cleanRowMonth}）`);
            continue;
          }
          if (selectedMonth && cleanRowMonth !== selectedMonth) {
            errors.push(
              `第 ${i + 1} 行考勤月份（${cleanRowMonth}）与当前选定导入月份（${selectedMonth}）不一致，已拒绝导入`
            );
            continue;
          }
          targetMonth = cleanRowMonth;
        } else {
          targetMonth = selectedMonth;
          if (!isValidMonthCode(targetMonth)) {
            errors.push(`第 ${i + 1} 行月份格式无效（${targetMonth}）`);
            continue;
          }
        }
        let eng = engCode
          ? (db
              .prepare(`SELECT id, name FROM engineers WHERE engineer_code = ?`)
              .get(engCode) as { id: number; name: string } | undefined)
          : undefined;
        if (!eng && engName) {
          const nameMatches = db
            .prepare(`SELECT id, name FROM engineers WHERE name = ?`)
            .all(engName) as { id: number; name: string }[];
          if (nameMatches.length > 1) {
            errors.push(`第 ${i + 1} 行工程师姓名「${engName}」存在重名，请改用工程师编号匹配`);
            continue;
          }
          eng = nameMatches[0];
        }
        if (!eng) {
          errors.push(`第 ${i + 1} 行未找到工程师（编号 ${engCode} / 姓名 ${engName}）`);
          continue;
        }

        const dupKey = `${eng.id}:${targetMonth}`;
        if (seenKeys.has(dupKey)) {
          errors.push(`第 ${i + 1} 行：工程师「${eng.name}」在 ${targetMonth} 月存在重复考勤行`);
          continue;
        }
        seenKeys.add(dupKey);

        const shouldRaw = String(shouldStr ?? '').trim();
        const actualRaw = String(actualStr ?? '').trim();
        const leaveRaw = String(leaveStr ?? '').trim();
        if (shouldRaw === '' || actualRaw === '') {
          errors.push(`第 ${i + 1} 行应出勤工时与实际出勤工时不能为空`);
          continue;
        }
        const shouldH = Number(shouldRaw);
        const actualH = Number(actualRaw);
        const leaveH = leaveRaw === '' ? 0 : Number(leaveRaw);
        if (
          !Number.isFinite(shouldH) ||
          shouldH < 0 ||
          shouldH > 744 ||
          !Number.isFinite(actualH) ||
          actualH < 0 ||
          actualH > 744 ||
          !Number.isFinite(leaveH) ||
          leaveH < 0 ||
          leaveH > 744
        ) {
          errors.push(`第 ${i + 1} 行工时数值无效（应出勤/实际出勤/请假须为 0~744 之间的数字）`);
          continue;
        }
        const isDingtalkRow = String(sourceStr || '').includes('钉钉');
        if (!isDingtalkRow && actualH > 0 && leaveH > actualH) {
          errors.push(`第 ${i + 1} 行请假工时（${leaveH}h）不能大于实际出勤工时（${actualH}h）`);
          continue;
        }
        const availH = isDingtalkRow
          ? Number(Math.max(0, actualH).toFixed(2))
          : Number(Math.max(0, actualH - leaveH).toFixed(2));

        const existing = db
          .prepare(
            `SELECT * FROM attendance_snapshots WHERE engineer_id = ? AND month_code = ? AND is_latest = 1`
          )
          .get(eng.id, targetMonth) as Record<string, any> | undefined;

        if (
          (existing && existing.is_settled) ||
          Boolean(checkConfirmedSettlementStmt.get(eng.id, targetMonth))
        ) {
          skippedSettled++;
          continue;
        }

      if (existing) {
          db.prepare(
            `UPDATE attendance_snapshots
             SET should_attend_hours = ?, actual_attend_hours = ?, leave_hours = ?, available_cost_hours = ?,
                 import_source = ?, checker_name = ?, updated_by = ?
             WHERE id = ?`
          ).run(
            shouldH,
            actualH,
            leaveH,
            availH,
            sourceStr || 'CSV批量导入',
            req.user!.displayName,
            req.user!.displayName,
            existing.id
          );
          db.prepare(
            `UPDATE monthly_settlements SET snapshot_id = NULL WHERE engineer_id = ? AND month_code = ? AND is_confirmed = 0`
          ).run(eng.id, targetMonth);
        } else {
          const snapCode = nextCode('ATT', 'attendance_snapshots', 'snapshot_code');
          db.prepare(
            `INSERT INTO attendance_snapshots
              (snapshot_code, engineer_id, month_code, version_no, version_label, is_latest,
               should_attend_hours, actual_attend_hours, leave_hours, available_cost_hours,
               import_source, checker_name, is_settled, updated_by)
             VALUES (?, ?, ?, 1, '正式版', 1, ?, ?, ?, ?, ?, ?, 0, ?)`
          ).run(
            snapCode,
            eng.id,
            targetMonth,
            shouldH,
            actualH,
            leaveH,
            availH,
            sourceStr || 'CSV批量导入',
            req.user!.displayName,
            req.user!.displayName
          );
        }
        imported++;
      }

      writeAuditLog({
        module: '考勤快照',
        action: 'CSV批量导入',
        targetCode: monthCode || 'MULTI',
        detail: `导入 ${imported} 条考勤快照，跳过已结算 ${skippedSettled} 条`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      db.exec('COMMIT');
      res.json({ imported, skippedSettled, errors });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '考勤 CSV 导入失败' });
    }
  }
);

timesheetsAndSettlementRouter.post(
  '/attendance-snapshots/settle-month',
  requireAuth,
  requireRoles('admin', 'hr'),
  (req, res) => {
    const { monthCode } = req.body || {};
    const cleanMonth = String(monthCode || '').trim();
    if (!isValidMonthCode(cleanMonth)) {
      res.status(400).json({ error: '请指定有效的月份（如 2026-12）' });
      return;
    }
    const settleOverlapWks = getMonthOverlappingWeeks(cleanMonth).map((w) => w.weekCode);
    const settleWeeklyCond =
      settleOverlapWks.length > 0
        ? `(COALESCE(t.report_cycle_type, '每日报工') = '每周报工' AND (substr(TRIM(t.work_date), 1, 7) = ? OR UPPER(TRIM(t.week_code)) IN (${settleOverlapWks.map(() => '?').join(',')})))`
        : `(COALESCE(t.report_cycle_type, '每日报工') = '每周报工' AND substr(TRIM(t.work_date), 1, 7) = ?)`;
    const pendingRows = db
      .prepare(
        `SELECT t.id, e.name as engineer_name
         FROM timesheets t
         JOIN engineers e ON e.id = t.engineer_id
         WHERE t.status = '待审'
           AND (
             (COALESCE(t.report_cycle_type, '每日报工') != '每周报工' AND substr(TRIM(t.work_date), 1, 7) = ?)
             OR ${settleWeeklyCond}
           )
           AND EXISTS (
             SELECT 1 FROM attendance_snapshots a
             WHERE a.engineer_id = t.engineer_id AND a.month_code = ? AND a.is_latest = 1
           )`
      )
      .all(cleanMonth, cleanMonth, ...settleOverlapWks, cleanMonth) as { id: number; engineer_name: string }[];
    if (pendingRows.length > 0) {
      const uniqueNames = Array.from(new Set(pendingRows.map((x) => x.engineer_name)));
      const names = uniqueNames.slice(0, 5);
      res.status(400).json({
        error: `${cleanMonth} 月仍有 ${pendingRows.length} 条待审报工（涉及：${names.join('、')}${uniqueNames.length > 5 ? ' 等' : ''}），请全部完成审批或驳回后再锁定考勤快照`,
      });
      return;
    }
    const latestCount = (
      db
        .prepare(`SELECT COUNT(*) as cnt FROM attendance_snapshots WHERE month_code = ? AND is_latest = 1`)
        .get(cleanMonth) as { cnt: number }
    ).cnt;
    if (latestCount === 0) {
      res.status(400).json({ error: `${cleanMonth} 月暂无可锁定的考勤快照，请先导入考勤数据` });
      return;
    }
    const r = db
      .prepare(
        `UPDATE attendance_snapshots SET is_settled = 1, checker_name = ? WHERE month_code = ? AND is_latest = 1 AND is_settled = 0`
      )
      .run(req.user!.displayName, cleanMonth);

    writeAuditLog({
      module: '考勤快照',
      action: '月末锁定快照',
      targetCode: cleanMonth,
      detail: `锁定 ${cleanMonth} 月度考勤快照（共 ${r.changes} 条）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ lockedCount: r.changes });
  }
);

// 仅管理员可解锁重刷或另存更正版（保留旧版）
timesheetsAndSettlementRouter.post(
  '/attendance-snapshots/:id/unlock-rerun',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const id = Number(req.params.id);
    const {
      mode, // 'unlock' | 'new_version'
      actualAttendHours,
      leaveHours,
      correctionReason,
    } = req.body || {};

    if (!String(correctionReason || '').trim()) {
      res.status(400).json({ error: '解锁或更正已结算快照必须填写更正原因' });
      return;
    }

    const cur = db
      .prepare(`SELECT * FROM attendance_snapshots WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!cur) {
      res.status(404).json({ error: '考勤快照不存在' });
      return;
    }
    if (Number(cur.is_latest) !== 1) {
      res.status(400).json({ error: '仅可基于当前最新版本的考勤快照操作，请刷新页面后重试' });
      return;
    }

    const nextActual =
      actualAttendHours !== undefined && actualAttendHours !== null && String(actualAttendHours).trim() !== ''
        ? Number(actualAttendHours)
        : Number(cur.actual_attend_hours);
    const nextLeave =
      leaveHours !== undefined && leaveHours !== null && String(leaveHours).trim() !== ''
        ? Number(leaveHours)
        : Number(cur.leave_hours);
    if (
      !Number.isFinite(nextActual) ||
      nextActual < 0 ||
      nextActual > 744 ||
      !Number.isFinite(nextLeave) ||
      nextLeave < 0 ||
      nextLeave > 744
    ) {
      res.status(400).json({ error: '实际出勤工时与请假工时必须为 0~744 之间的数字' });
      return;
    }
    const isDingtalkSource = String(cur.import_source || '').includes('钉钉');
    if (!isDingtalkSource && nextActual > 0 && nextLeave > nextActual + 1e-6) {
      res.status(400).json({ error: `请假工时 (${nextLeave}h) 不能大于实际出勤工时 (${nextActual}h)` });
      return;
    }
    const nextAvail = isDingtalkSource
      ? Number(Math.max(0, nextActual).toFixed(2))
      : Number(Math.max(0, nextActual - nextLeave).toFixed(2));

    if (mode === 'new_version') {
      runInTx(() => {
        const maxVerRow = db
          .prepare(
            `SELECT COALESCE(MAX(version_no), 0) as max_v FROM attendance_snapshots WHERE engineer_id = ? AND month_code = ?`
          )
          .get(cur.engineer_id, cur.month_code) as { max_v: number };
        const nextVer = Number(maxVerRow?.max_v || cur.version_no || 1) + 1;
        db.prepare(
          `UPDATE attendance_snapshots SET is_latest = 0 WHERE engineer_id = ? AND month_code = ? AND is_latest = 1`
        ).run(cur.engineer_id, cur.month_code);
        const newCode = nextCode('ATT', 'attendance_snapshots', 'snapshot_code');
        const nextSettled = Number(cur.is_settled) === 1 ? 1 : 0;
        db.prepare(
          `INSERT INTO attendance_snapshots
            (snapshot_code, engineer_id, month_code, version_no, version_label, is_latest,
             should_attend_hours, actual_attend_hours, leave_hours, available_cost_hours,
             import_source, checker_name, is_settled, correction_reason, updated_by)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          newCode,
          cur.engineer_id,
          cur.month_code,
          nextVer,
          `V${nextVer}-更正版`,
          cur.should_attend_hours,
          nextActual,
          nextLeave,
          nextAvail,
          cur.import_source,
          req.user!.displayName,
          nextSettled,
          String(correctionReason).trim(),
          req.user!.displayName
        );
        db.prepare(
          `UPDATE monthly_settlements
           SET is_confirmed = 0, updated_at = datetime('now', 'localtime')
           WHERE engineer_id = ? AND month_code = ? AND is_confirmed = 1`
        ).run(cur.engineer_id, cur.month_code);
      });
    } else {
      runInTx(() => {
        db.prepare(
          `UPDATE attendance_snapshots
           SET is_settled = 0, actual_attend_hours = ?, leave_hours = ?, available_cost_hours = ?,
               correction_reason = ?, updated_by = ?
           WHERE id = ?`
        ).run(
          nextActual,
          nextLeave,
          nextAvail,
          String(correctionReason).trim(),
          req.user!.displayName,
          id
        );
        db.prepare(
          `UPDATE monthly_settlements
           SET is_confirmed = 0, snapshot_id = NULL, updated_at = datetime('now', 'localtime')
           WHERE engineer_id = ? AND month_code = ?`
        ).run(cur.engineer_id, cur.month_code);
      });
    }

    writeAuditLog({
      module: '考勤快照',
      action: mode === 'new_version' ? '生成更正版快照' : '管理员解锁重刷',
      targetCode: cur.snapshot_code,
      detail: `考勤快照 ${cur.snapshot_code}（${cur.month_code}）${mode === 'new_version' ? '另存更正版' : '解锁重刷'}，原因：${correctionReason}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

// ==================== 4. 个人月度盈亏与绩效结算 ====================
timesheetsAndSettlementRouter.get(
  '/settlements',
  requireAuth,
  requireRoles('admin', 'hr', 'pm', 'engineer'),
  (req, res) => {
  const monthCode = String(req.query.monthCode || getCurrentMonthCode()).trim();
  if (!isValidMonthCode(monthCode)) {
    res.status(400).json({ error: `无效月份格式：${monthCode}（应为 YYYY-MM）` });
    return;
  }
  const user = req.user!;
  const conds = [`s.month_code = ?`];
  const params: any[] = [monthCode];
  if (user.role === 'engineer') {
    conds.push(`s.engineer_id = ?`);
    params.push(user.engineerId || -1);
  } else if (user.role === 'pm') {
    if (user.engineerId) {
      conds.push(`(${buildPmMemberMonthScopeSql('s.engineer_id', 's.month_code')} OR s.engineer_id = ?)`);
      params.push(user.userId, user.engineerId);
    } else {
      conds.push(buildPmMemberMonthScopeSql('s.engineer_id', 's.month_code'));
      params.push(user.userId);
    }
  }
  const rows = db
    .prepare(
      `SELECT s.*, e.engineer_code, e.name as engineer_name, e.job_role, e.exp_level, e.resource_type, e.home_business
       FROM monthly_settlements s
       JOIN engineers e ON e.id = s.engineer_id
       WHERE ${conds.join(' AND ')}
       ORDER BY s.monthly_profit DESC`
    )
    .all(...params) as Record<string, any>[];
  const enriched = rows.map((r) => {
    const storedBilling = Number(r.billing_rate || 0);
    const storedWeighted = Number(r.weighted_effective_hours || 0);
    if (storedBilling > 0) {
      return {
        ...r,
        billing_rate: storedBilling,
        weighted_effective_hours: storedWeighted,
      };
    }
    const tu = getLevelBenchmark(r.exp_level).targetUtilization;
    const billingRate = calcStandardRate(Number(r.standard_rate || 0), tu);
    const weightedEffHours = billingRate > 0 ? Number((Number(r.output_value || 0) / billingRate).toFixed(2)) : 0;
    return {
      ...r,
      billing_rate: billingRate,
      weighted_effective_hours: weightedEffHours,
    };
  });
  res.json({ monthCode, settlements: enriched });
});

export function calculateMonthlySettlements(
  monthCode: string,
  operatorName: string,
  targetEngineerId?: number
): number {
  // F06: 必须存在当月考勤快照，禁止无快照时使用固定 168h 默认值
  const snapTotal = (
    db
      .prepare(
        `SELECT COUNT(*) as cnt FROM attendance_snapshots WHERE month_code = ? AND is_latest = 1`
      )
      .get(monthCode) as { cnt: number }
  ).cnt;
  if (snapTotal === 0) {
    throw new Error(`无法核算 ${monthCode} 月度结算：尚未导入该月考勤快照，请先在「月度考勤快照台账」导入考勤数据`);
  }

  const engineers = (
    targetEngineerId
      ? db.prepare(`SELECT * FROM engineers WHERE id = ?`).all(Number(targetEngineerId))
      : db.prepare(`SELECT * FROM engineers ORDER BY id ASC`).all()
  ) as Record<string, any>[];
  const stageNodeMap = computeEngineerStageNodeMetrics(monthCode);
  const overlappingWeeks = getMonthOverlappingWeeks(monthCode);
  const overlappingWeekRatioMap = new Map<string, number>(
    overlappingWeeks.map((w) => [w.weekCode, w.ratio])
  );
  const overlappingWeekCodes = overlappingWeeks.map((w) => w.weekCode);
  const weeklyClause =
    overlappingWeekCodes.length > 0
      ? `(COALESCE(t.report_cycle_type, '每日报工') = '每周报工' AND UPPER(TRIM(t.week_code)) IN (${overlappingWeekCodes
          .map(() => '?')
          .join(',')}))`
      : '0';

  return runInTx(() => {
    let count = 0;
    for (const eng of engineers) {
      const snap = db
        .prepare(
          `SELECT * FROM attendance_snapshots
           WHERE engineer_id = ? AND month_code = ? AND is_latest = 1`
        )
        .get(eng.id, monthCode) as Record<string, any> | undefined;

      if (!snap) {
        continue;
      }
      const availHours = Number(snap.available_cost_hours);

      const tsRows = db
        .prepare(
          `SELECT t.hours, t.work_category, t.project_id, t.report_cycle_type, t.week_code, t.work_date,
                  d.date_type, d.overtime_multiplier, d.unit_rate as disp_unit_rate, d.exp_level as disp_exp_level,
                  d.target_utilization as disp_target_utilization,
                  p.customer_business
           FROM timesheets t
           LEFT JOIN dispatches d ON d.id = t.dispatch_id
           LEFT JOIN projects p ON p.id = t.project_id
           WHERE t.engineer_id = ? AND t.status = '通过'
             AND (
               (COALESCE(t.report_cycle_type, '每日报工') != '每周报工' AND substr(TRIM(t.work_date), 1, 7) = ?)
               OR ${weeklyClause}
             )`
        )
        .all(eng.id, monthCode, ...overlappingWeekCodes) as Array<{
        hours: number;
        work_category: string;
        project_id: number | null;
        report_cycle_type: string | null;
        week_code: string;
        work_date: string;
        date_type: string | null;
        overtime_multiplier: number | null;
        disp_unit_rate: number | null;
        disp_exp_level: string | null;
        disp_target_utilization: number | null;
        customer_business: string | null;
      }>;

      const existing = db
        .prepare(
          `SELECT * FROM monthly_settlements WHERE engineer_id = ? AND month_code = ?`
        )
        .get(eng.id, monthCode) as Record<string, any> | undefined;

      // 已确认归档的历史月结保留原结算单价，避免后续调薪窜改历史盈亏
      const rate =
        existing && Number(existing.is_confirmed) === 1
          ? Number(existing.standard_rate)
          : Number(eng.standard_rate);
      const engBillingRate = calcStandardRate(rate, getLevelBenchmark(eng.exp_level).targetUtilization);

      let effRaw = 0;
      let weightedEffRaw = 0;
      let outputValueRaw = 0;
      let intRaw = 0;
      let homeEffRaw = 0;
      const projIds = new Set<number>();
      for (const row of tsRows) {
        const isWeekly = String(row.report_cycle_type || '每日报工') === '每周报工';
        const ratio = isWeekly
          ? overlappingWeekRatioMap.get(normalizeWeekCode(row.week_code)) ??
            getWeekMonthOverlapRatio(normalizeWeekCode(row.week_code), monthCode)
          : 1;
        if (ratio <= 0) continue;
        const h = Number(row.hours || 0) * ratio;
        if (row.work_category === '项目有效工时') {
          const otMult = Number(row.overtime_multiplier || 1);
          const rowBillingRate =
            row.disp_unit_rate && Number(row.disp_unit_rate) > 0
              ? calcStandardRate(
                  Number(row.disp_unit_rate),
                  Number(row.disp_target_utilization || 0) > 0
                    ? Number(row.disp_target_utilization)
                    : getLevelBenchmark(eng.exp_level).targetUtilization
                )
              : engBillingRate;
          effRaw += h;
          weightedEffRaw += h * otMult;
          outputValueRaw += h * otMult * rowBillingRate;
          if (row.project_id) projIds.add(Number(row.project_id));
          if ((row.customer_business || '') === (eng.home_business || '')) {
            homeEffRaw += h;
          }
        } else if (row.work_category === '内部支持' || row.work_category === '培训') {
          intRaw += h;
        }
      }

      const effHours = Number(effRaw.toFixed(2));
      const weightedEffHours = Number(weightedEffRaw.toFixed(2));
      const intHours = Number(intRaw.toFixed(2));
      const idleHours = Number(Math.max(0, availHours - (effHours + intHours)).toFixed(2));
      const utilization = availHours > 0 ? Number((effHours / availHours).toFixed(4)) : 0;

      const outputValue = Number(outputValueRaw.toFixed(2));
      const laborCost = Number((availHours * rate).toFixed(2));
      const monthlyProfit = Number((outputValue - laborCost).toFixed(2));

      // D3 达成项目数 & F18 交付周期偏差（天，按项目去重防止退组再入组双倍加权）
      const d3Agg = db
        .prepare(
          `SELECT COUNT(*) as d3_cnt,
                  AVG(CASE WHEN TRIM(actual_accept_date) != '' AND TRIM(plan_d3_date) != ''
                      THEN julianday(TRIM(actual_accept_date)) - julianday(TRIM(plan_d3_date)) ELSE NULL END) as avg_dev
           FROM (
             SELECT DISTINCT p.id, p.actual_accept_date, p.plan_d3_date
             FROM project_members pm
             JOIN projects p ON p.id = pm.project_id
             WHERE pm.engineer_id = ? AND COALESCE(p.is_presales, 0) = 0 AND p.status != '已终止' AND TRIM(p.actual_accept_date) != ''
               AND substr(TRIM(p.actual_accept_date), 1, 7) = ?
               AND (TRIM(COALESCE(pm.join_date, '')) = '' OR substr(TRIM(pm.join_date), 1, 7) <= ?)
               AND (pm.member_status = '在组' OR (TRIM(COALESCE(pm.exit_date, '')) != '' AND substr(TRIM(pm.exit_date), 1, 7) >= ?))
           )`
        )
        .get(eng.id, monthCode, monthCode, monthCode) as { d3_cnt: number; avg_dev: number | null };

      const d3OnTimeAgg = db
        .prepare(
          `SELECT COUNT(DISTINCT p.id) as d3_cnt
           FROM project_members pm
           JOIN projects p ON p.id = pm.project_id
           WHERE pm.engineer_id = ? AND COALESCE(p.is_presales, 0) = 0 AND p.status != '已终止' AND TRIM(p.actual_accept_date) != ''
             AND substr(TRIM(p.actual_accept_date), 1, 7) = ? AND TRIM(p.actual_accept_date) <= TRIM(p.plan_d3_date)
             AND (TRIM(COALESCE(pm.join_date, '')) = '' OR substr(TRIM(pm.join_date), 1, 7) <= ?)
             AND (pm.member_status = '在组' OR (TRIM(COALESCE(pm.exit_date, '')) != '' AND substr(TRIM(pm.exit_date), 1, 7) >= ?))`
        )
        .get(eng.id, monthCode, monthCode, monthCode) as { d3_cnt: number };

      // F18: 当月返修频次（故障返修维保单 + 返修异常质量记录）
      const reworkMntCnt = (
        db
          .prepare(
            `SELECT COUNT(*) as cnt FROM maintenance_orders WHERE engineer_id = ? AND maintenance_type = '故障返修' AND substr(TRIM(start_date), 1, 7) = ?`
          )
          .get(eng.id, monthCode) as { cnt: number }
      ).cnt;
      const reworkQualCnt = (
        db
          .prepare(
            `SELECT COUNT(*) as cnt FROM quality_records WHERE engineer_id = ? AND record_type = '返修异常' AND substr(TRIM(occur_date), 1, 7) = ?`
          )
          .get(eng.id, monthCode) as { cnt: number }
      ).cnt;
      const reworkCount = reworkMntCnt + reworkQualCnt;
      const avgDevDays =
        d3Agg.avg_dev !== null ? Number(Number(d3Agg.avg_dev).toFixed(1)) : null;

      // 质量与投诉统计（当月，含售后维保投诉标记）
      const mntComplaintCnt = (
        db
          .prepare(
            `SELECT COUNT(*) as cnt FROM maintenance_orders WHERE engineer_id = ? AND has_complaint = 1 AND substr(TRIM(start_date), 1, 7) = ?`
          )
          .get(eng.id, monthCode) as { cnt: number }
      ).cnt;
      const qualAggRaw = db
        .prepare(
          `SELECT
              COALESCE(SUM(CASE WHEN record_type = '客户投诉' THEN 1 ELSE 0 END), 0) as complaint_cnt,
              COUNT(*) as total_issue_cnt,
              COALESCE(SUM(penalty_points), 0) as penalty_sum
           FROM quality_records
           WHERE engineer_id = ? AND substr(TRIM(occur_date), 1, 7) = ?`
        )
        .get(eng.id, monthCode) as {
        complaint_cnt: number;
        total_issue_cnt: number;
        penalty_sum: number;
      };
      const qualAgg = {
        complaint_cnt: Number(qualAggRaw.complaint_cnt || 0) + Number(mntComplaintCnt || 0),
        total_issue_cnt: Number(qualAggRaw.total_issue_cnt || 0),
        penalty_sum: Number(qualAggRaw.penalty_sum || 0),
      };

      // Core 主业履约率
      let coreHomeRatio: number | null = null;
      if (eng.resource_type === 'CORE' && effHours > 0) {
        coreHomeRatio = Number((homeEffRaw / effHours).toFixed(4));
      }

      const stNode = stageNodeMap.get(Number(eng.id));
      const stageNodeOnTime = stNode?.onTimeNodes || 0;
      const stageNodeOverdue = stNode?.overdueNodes || 0;

      // 决策 9：自动算分生成建议等级 A / B / C / D（兼顾利用率、盈亏、D3、全节点阶段考核、质量投诉扣分）
      let score = utilization * 100;
      if (monthlyProfit >= 0) score += 10;
      else if (monthlyProfit < -10000) score -= 8;
      score += (d3OnTimeAgg.d3_cnt || 0) * 5;
      score += stageNodeOnTime * 2 - stageNodeOverdue * 3;
      score -= (qualAgg.penalty_sum || 0) * 4 + (qualAgg.complaint_cnt || 0) * 6 + reworkCount * 3;
      if (coreHomeRatio !== null && coreHomeRatio < 0.7) score -= 5;

      let suggestedGrade = 'C';
      if (score >= 85 && qualAgg.complaint_cnt === 0) suggestedGrade = 'A';
      else if (score >= 70) suggestedGrade = 'B';
      else if (score >= 50) suggestedGrade = 'C';
      else suggestedGrade = 'D';

      const persistedBillingRate =
        weightedEffHours > 0
          ? Number((outputValue / weightedEffHours).toFixed(2))
          : engBillingRate;

      if (existing) {
        if (Number(existing.is_confirmed) === 1) {
          continue;
        }
        db.prepare(
          `UPDATE monthly_settlements
           SET snapshot_id = ?, attendance_available_hours = ?, effective_project_hours = ?,
               internal_training_hours = ?, idle_hours = ?, utilization_rate = ?,
               standard_rate = ?, billing_rate = ?, weighted_effective_hours = ?,
               output_value = ?, weighted_output_value = ?,
               labor_cost = ?, monthly_profit = ?, project_count = ?, d3_on_time_count = ?,
               stage_node_on_time_count = ?, stage_node_overdue_count = ?,
               complaint_count = ?, quality_issue_count = ?, avg_delivery_deviation_days = ?, rework_count = ?, core_home_ratio = ?,
               grade = CASE WHEN is_confirmed = 1 THEN grade ELSE ? END,
               updated_at = datetime('now', 'localtime')
           WHERE id = ?`
        ).run(
          snap.id,
          availHours,
          effHours,
          intHours,
          idleHours,
          utilization,
          rate,
          persistedBillingRate,
          weightedEffHours,
          outputValue,
          outputValue,
          laborCost,
          monthlyProfit,
          projIds.size,
          d3OnTimeAgg.d3_cnt || 0,
          stageNodeOnTime,
          stageNodeOverdue,
          qualAgg.complaint_cnt || 0,
          qualAgg.total_issue_cnt || 0,
          avgDevDays,
          reworkCount,
          coreHomeRatio,
          suggestedGrade,
          existing.id
        );
      } else {
        const code = nextCode('STL', 'monthly_settlements', 'settlement_code');
        db.prepare(
          `INSERT INTO monthly_settlements
            (settlement_code, engineer_id, month_code, snapshot_id, attendance_available_hours,
             effective_project_hours, internal_training_hours, idle_hours, utilization_rate,
             standard_rate, billing_rate, weighted_effective_hours, output_value, weighted_output_value, labor_cost, monthly_profit,
             project_count, d3_on_time_count, stage_node_on_time_count, stage_node_overdue_count,
             complaint_count, quality_issue_count, avg_delivery_deviation_days, rework_count, core_home_ratio,
             grade, confirmer_name, is_confirmed)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
        ).run(
          code,
          eng.id,
          monthCode,
          snap.id,
          availHours,
          effHours,
          intHours,
          idleHours,
          utilization,
          rate,
          persistedBillingRate,
          weightedEffHours,
          outputValue,
          outputValue,
          laborCost,
          monthlyProfit,
          projIds.size,
          d3OnTimeAgg.d3_cnt || 0,
          stageNodeOnTime,
          stageNodeOverdue,
          qualAgg.complaint_cnt || 0,
          qualAgg.total_issue_cnt || 0,
          avgDevDays,
          reworkCount,
          coreHomeRatio,
          suggestedGrade,
          operatorName
        );
      }
      count++;
    }
    return count;
  });
}

timesheetsAndSettlementRouter.post(
  '/settlements/calculate',
  requireAuth,
  requireRoles('admin', 'hr'),
  (req, res) => {
    const monthCode = String(req.body?.monthCode || getCurrentMonthCode()).trim();
    if (!isValidMonthCode(monthCode)) {
      res.status(400).json({ error: `无效月份格式：${monthCode}（应为 YYYY-MM）` });
      return;
    }
    try {
      const count = calculateMonthlySettlements(monthCode, req.user!.displayName);
      const skippedConfirmedRow = db
        .prepare(`SELECT COUNT(*) as c FROM monthly_settlements WHERE month_code = ? AND is_confirmed = 1`)
        .get(monthCode) as { c: number };
      const skippedConfirmedCount = Number(skippedConfirmedRow?.c || 0);
      writeAuditLog({
        module: '月度结算',
        action: '重算月度盈亏与绩效',
        targetCode: monthCode,
        detail: `完成 ${monthCode} 月度结算重算，更新 ${count} 名工程师${skippedConfirmedCount > 0 ? `（保留 ${skippedConfirmedCount} 名已确认归档记录）` : ''}`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      res.json({ count, skippedConfirmedCount, monthCode });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || '月度结算失败' });
    }
  }
);

timesheetsAndSettlementRouter.patch(
  '/settlements/:id/confirm',
  requireAuth,
  requireRoles('admin', 'hr', 'pm'),
  (req, res) => {
    const id = Number(req.params.id);
    const { grade, reviewComment } = req.body || {};
    const existing = db
      .prepare(`SELECT * FROM monthly_settlements WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '结算单不存在' });
      return;
    }
    if (req.user!.role !== 'admin' && req.user!.engineerId && Number(existing.engineer_id) === Number(req.user!.engineerId)) {
      res.status(403).json({
        error: '权限不足：非管理员不可自审或定级本人的月度绩效结算单，请由其他 HR 或系统管理员复核确认',
      });
      return;
    }
    if (req.user!.role === 'pm') {
      const pmManaged = db
        .prepare(
          `SELECT 1 FROM project_members pm
           JOIN projects p ON p.id = pm.project_id
           WHERE pm.engineer_id = ?
             AND p.pm_user_id = ?
             AND (TRIM(COALESCE(pm.join_date, '')) = '' OR substr(TRIM(pm.join_date), 1, 7) <= ?)
             AND (
               pm.member_status = '在组'
               OR (
                 pm.member_status = '已退出'
                 AND TRIM(COALESCE(pm.exit_date, '')) != ''
                 AND substr(TRIM(pm.exit_date), 1, 7) >= ?
               )
             )
           LIMIT 1`
        )
        .get(existing.engineer_id, req.user!.userId, existing.month_code, existing.month_code);
      if (!pmManaged) {
        res.status(403).json({ error: '权限不足：项目经理仅可确认在对应结算月份内归属本人项目的成员绩效等级' });
        return;
      }
      if (Number(existing.is_confirmed) === 1) {
        res.status(403).json({ error: '该月绩效等级已确认锁定，如需变更请联系 HR 或系统管理员' });
        return;
      }
    }
    if (grade !== undefined && !['A', 'B', 'C', 'D'].includes(String(grade))) {
      res.status(400).json({ error: '综合绩效等级必须为 A / B / C / D' });
      return;
    }
    const confOverlapWks = getMonthOverlappingWeeks(existing.month_code).map((w) => w.weekCode);
    const confWeeklyCond =
      confOverlapWks.length > 0
        ? `(COALESCE(report_cycle_type, '每日报工') = '每周报工' AND (substr(TRIM(work_date), 1, 7) = ? OR UPPER(TRIM(week_code)) IN (${confOverlapWks.map(() => '?').join(',')})))`
        : `(COALESCE(report_cycle_type, '每日报工') = '每周报工' AND substr(TRIM(work_date), 1, 7) = ?)`;
    const pendingTsAgg = db
      .prepare(
        `SELECT COUNT(*) as c FROM timesheets
         WHERE engineer_id = ? AND status = '待审'
           AND (
             (COALESCE(report_cycle_type, '每日报工') != '每周报工' AND substr(TRIM(work_date), 1, 7) = ?)
             OR ${confWeeklyCond}
           )`
      )
      .get(existing.engineer_id, existing.month_code, existing.month_code, ...confOverlapWks) as { c: number };
    if (Number(pendingTsAgg?.c || 0) > 0) {
      res.status(400).json({
        error: `该工程师在 ${existing.month_code} 尚有 ${pendingTsAgg.c} 条待审报工，请先完成审批或驳回后再确认月度结算`,
      });
      return;
    }
    const latestSnap = db
      .prepare(`SELECT id, available_cost_hours FROM attendance_snapshots WHERE engineer_id = ? AND month_code = ? AND is_latest = 1`)
      .get(existing.engineer_id, existing.month_code) as { id: number; available_cost_hours: number } | undefined;
    if (
      !latestSnap ||
      Number(latestSnap.id) !== Number(existing.snapshot_id) ||
      Math.abs(Number(latestSnap.available_cost_hours) - Number(existing.attendance_available_hours)) > 1e-6
    ) {
      res.status(400).json({
        error: '考勤快照已更新或解锁重刷，请先点击「核算/重算月度结算」刷新数据后再确认归档',
      });
      return;
    }
    runInTx(() => {
      calculateMonthlySettlements(existing.month_code, req.user!.displayName, existing.engineer_id);
      const refreshed = db
        .prepare(`SELECT grade, review_comment FROM monthly_settlements WHERE id = ?`)
        .get(id) as { grade: string; review_comment: string } | undefined;
      db.prepare(
        `UPDATE monthly_settlements
         SET grade = ?, review_comment = ?, confirmer_name = ?, is_confirmed = 1, updated_at = datetime('now', 'localtime')
         WHERE id = ?`
      ).run(
        grade || refreshed?.grade || existing.grade,
        reviewComment ?? refreshed?.review_comment ?? existing.review_comment,
        req.user!.displayName,
        id
      );
    });
    writeAuditLog({
      module: '月度结算',
      action: '确认绩效评级',
      targetCode: existing.settlement_code,
      detail: `确认结算单 ${existing.settlement_code} 等级为 ${grade || existing.grade}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

timesheetsAndSettlementRouter.patch(
  '/settlements/:id/unconfirm',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const id = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      res.status(400).json({ error: '撤销月度结算确认必须填写原因' });
      return;
    }
    const existing = db
      .prepare(`SELECT * FROM monthly_settlements WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '结算单不存在' });
      return;
    }
    db.prepare(
      `UPDATE monthly_settlements
       SET is_confirmed = 0, updated_at = datetime('now', 'localtime')
       WHERE id = ?`
    ).run(id);
    writeAuditLog({
      module: '月度结算',
      action: '管理员撤销结算确认',
      targetCode: existing.settlement_code,
      detail: `撤销结算单 ${existing.settlement_code}（${existing.month_code}）确认锁定，原因：${reason}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

// ==================== 5. 工作台概览、四段差异看板与异常报表 ====================
timesheetsAndSettlementRouter.get('/dashboard/overview', requireAuth, (req, res) => {
  const user = req.user!;
  const weekCode = normalizeWeekCode(req.query.weekCode || getCurrentWeekCode());
  if (!isValidWeekCode(weekCode)) {
    res.status(400).json({ error: `无效周次：${weekCode}` });
    return;
  }
  const monthCode = String(req.query.monthCode || getCurrentMonthCode()).trim();
  if (!isValidMonthCode(monthCode)) {
    res.status(400).json({ error: `无效月份格式：${monthCode}（应为 YYYY-MM）` });
    return;
  }
  const today = getLocalDateStr();

  if (user.role === 'engineer') {
    const myQuota = user.engineerId
      ? getEngineerWeeklyQuotaSummary(user.engineerId, weekCode)
      : null;
    const myPendingTimesheets = db
      .prepare(
        `SELECT COUNT(*) as cnt FROM timesheets WHERE engineer_id = ? AND status = '待审'`
      )
      .get(user.engineerId || -1) as { cnt: number };
    const myOverdueDispatchesRaw = db
      .prepare(
        `SELECT d.*, p.name as project_name, p.is_presales
         FROM dispatches d
         JOIN projects p ON p.id = d.project_id
         WHERE d.engineer_id = ?
           AND d.dispatch_status = '已派工'
           AND p.status NOT IN ('暂停', '已终止', '归档')
           AND d.due_date < ?
           AND (d.dispatch_hours - COALESCE((SELECT SUM(t.hours) FROM timesheets t WHERE t.dispatch_id = d.id AND t.work_category = '项目有效工时' AND t.status != '驳回'), 0)) > 0`
      )
      .all(user.engineerId || -1, today) as Record<string, any>[];
    const myOverdueDispatches = myOverdueDispatchesRaw.map(
      ({ unit_rate, target_utilization, overtime_multiplier, ...rest }) => rest
    );
    const mySettlement = db
      .prepare(
        `SELECT * FROM monthly_settlements WHERE engineer_id = ? AND month_code = ?`
      )
      .get(user.engineerId || -1, monthCode);

    res.json({
      role: user.role,
      weekCode,
      monthCode,
      myQuota,
      myPendingTimesheets: myPendingTimesheets.cnt,
      myOverdueDispatches,
      mySettlement,
    });
    return;
  }

  const engCount = (db.prepare(`SELECT COUNT(*) as cnt FROM engineers WHERE COALESCE(is_active, 1) = 1`).get() as { cnt: number }).cnt;
  const coreCount = (db.prepare(`SELECT COUNT(*) as cnt FROM engineers WHERE resource_type = 'CORE' AND COALESCE(is_active, 1) = 1`).get() as { cnt: number }).cnt;
  const isPm = user.role === 'pm';
  const activeProjCount = (
    isPm
      ? db.prepare(`SELECT COUNT(*) as cnt FROM projects WHERE status = '进行中' AND COALESCE(is_presales, 0) = 0 AND pm_user_id = ?`).get(user.userId)
      : db.prepare(`SELECT COUNT(*) as cnt FROM projects WHERE status = '进行中' AND COALESCE(is_presales, 0) = 0`).get()
  ) as { cnt: number };
  const presalesProjCount = (
    isPm
      ? db.prepare(`SELECT COUNT(*) as cnt FROM projects WHERE status = '进行中' AND COALESCE(is_presales, 0) = 1 AND pm_user_id = ?`).get(user.userId)
      : db.prepare(`SELECT COUNT(*) as cnt FROM projects WHERE status = '进行中' AND COALESCE(is_presales, 0) = 1`).get()
  ) as { cnt: number };
  const overDispatchCount = (
    isPm
      ? db
          .prepare(
            `SELECT COUNT(*) as cnt FROM dispatches d JOIN projects p ON p.id = d.project_id
             WHERE d.dispatch_status = '超派工待协调' AND UPPER(TRIM(d.week_code)) = ?
               AND p.status NOT IN ('已终止', '归档') AND p.pm_user_id = ?`
          )
          .get(weekCode, user.userId)
      : db
          .prepare(
            `SELECT COUNT(*) as cnt FROM dispatches d JOIN projects p ON p.id = d.project_id
             WHERE d.dispatch_status = '超派工待协调' AND UPPER(TRIM(d.week_code)) = ?
               AND p.status NOT IN ('已终止', '归档')`
          )
          .get(weekCode)
  ) as { cnt: number };
  const totalOverDispatchCount = (
    isPm
      ? db
          .prepare(
            `SELECT COUNT(*) as cnt FROM dispatches d JOIN projects p ON p.id = d.project_id
             WHERE d.dispatch_status = '超派工待协调' AND p.status NOT IN ('已终止', '归档') AND p.pm_user_id = ?`
          )
          .get(user.userId)
      : db
          .prepare(
            `SELECT COUNT(*) as cnt FROM dispatches d JOIN projects p ON p.id = d.project_id
             WHERE d.dispatch_status = '超派工待协调' AND p.status NOT IN ('已终止', '归档')`
          )
          .get()
  ) as { cnt: number };
  const weekDispatchAgg = (
    isPm
      ? db
          .prepare(
            `SELECT COALESCE(SUM(d.dispatch_hours), 0) as hours, COUNT(DISTINCT d.engineer_id) as eng_cnt
             FROM dispatches d JOIN projects p ON p.id = d.project_id
             WHERE UPPER(TRIM(d.week_code)) = ? AND d.dispatch_status != '已撤销'
               AND p.status NOT IN ('已终止', '归档') AND p.pm_user_id = ?`
          )
          .get(weekCode, user.userId)
      : db
          .prepare(
            `SELECT COALESCE(SUM(d.dispatch_hours), 0) as hours, COUNT(DISTINCT d.engineer_id) as eng_cnt
             FROM dispatches d JOIN projects p ON p.id = d.project_id
             WHERE UPPER(TRIM(d.week_code)) = ? AND d.dispatch_status != '已撤销'
               AND p.status NOT IN ('已终止', '归档')`
          )
          .get(weekCode)
  ) as { hours: number; eng_cnt: number };
  const pendingBorrowCount = (
    isPm
      ? db
          .prepare(`SELECT COUNT(*) as cnt FROM borrow_requests b JOIN projects p ON p.id = b.to_project_id WHERE b.status = '待批' AND p.pm_user_id = ?`)
          .get(user.userId)
      : user.role === 'dispatcher'
      ? db
          .prepare(`SELECT COUNT(*) as cnt FROM borrow_requests WHERE status = '待批' AND engineer_id != ?`)
          .get(user.engineerId || -1)
      : db.prepare(`SELECT COUNT(*) as cnt FROM borrow_requests WHERE status = '待批'`).get()
  ) as { cnt: number };
  const pendingTimesheetCount = (
    isPm
      ? db
          .prepare(
            `SELECT COUNT(*) as cnt
             FROM timesheets t
             JOIN projects p ON p.id = t.project_id
             WHERE t.status = '待审' AND p.pm_user_id = ? AND t.engineer_id != ?`
          )
          .get(user.userId, user.engineerId || -1)
      : user.role === 'dispatcher'
      ? db
          .prepare(
            `SELECT COUNT(*) as cnt
             FROM timesheets t
             LEFT JOIN projects p ON p.id = t.project_id
             LEFT JOIN users pmu ON pmu.id = p.pm_user_id
             WHERE t.status = '待审'
               AND t.engineer_id != ?
               AND (t.project_id IS NULL OR (pmu.engineer_id IS NOT NULL AND pmu.engineer_id = t.engineer_id))`
          )
          .get(user.engineerId || -1)
      : db.prepare(`SELECT COUNT(*) as cnt FROM timesheets WHERE status = '待审'`).get()
  ) as { cnt: number };

  const overdueDispatches = (
    isPm
      ? db
          .prepare(
            `SELECT d.dispatch_code, d.week_code, d.due_date, d.dispatch_hours, e.name as engineer_name, p.name as project_name, p.is_presales
             FROM dispatches d
             JOIN engineers e ON e.id = d.engineer_id
             JOIN projects p ON p.id = d.project_id
             WHERE d.dispatch_status = '已派工'
               AND p.status NOT IN ('暂停', '已终止', '归档')
               AND d.due_date < ?
               AND (d.dispatch_hours - COALESCE((SELECT SUM(t.hours) FROM timesheets t WHERE t.dispatch_id = d.id AND t.work_category = '项目有效工时' AND t.status != '驳回'), 0)) > 0
               AND p.pm_user_id = ?
             ORDER BY d.due_date ASC LIMIT 10`
          )
          .all(today, user.userId)
      : db
          .prepare(
            `SELECT d.dispatch_code, d.week_code, d.due_date, d.dispatch_hours, e.name as engineer_name, p.name as project_name, p.is_presales
             FROM dispatches d
             JOIN engineers e ON e.id = d.engineer_id
             JOIN projects p ON p.id = d.project_id
             WHERE d.dispatch_status = '已派工'
               AND p.status NOT IN ('暂停', '已终止', '归档')
               AND d.due_date < ?
               AND (d.dispatch_hours - COALESCE((SELECT SUM(t.hours) FROM timesheets t WHERE t.dispatch_id = d.id AND t.work_category = '项目有效工时' AND t.status != '驳回'), 0)) > 0
             ORDER BY d.due_date ASC LIMIT 10`
          )
          .all(today)
  );

  const settleAgg =
    user.role === 'dispatcher'
      ? null
      : isPm
      ? (db
          .prepare(
            `SELECT COALESCE(SUM(s.output_value), 0) as total_output,
                    COALESCE(SUM(s.labor_cost), 0) as total_cost,
                    COALESCE(SUM(s.monthly_profit), 0) as total_profit,
                    CASE WHEN COALESCE(SUM(s.attendance_available_hours), 0) > 0
                         THEN SUM(s.effective_project_hours) / SUM(s.attendance_available_hours)
                         ELSE 0 END as avg_util
             FROM monthly_settlements s
             WHERE s.month_code = ? AND ${buildPmMemberMonthScopeSql('s.engineer_id', 's.month_code')}`
          )
          .get(monthCode, user.userId) as Record<string, number>)
      : (db
          .prepare(
            `SELECT COALESCE(SUM(output_value), 0) as total_output,
                    COALESCE(SUM(labor_cost), 0) as total_cost,
                    COALESCE(SUM(monthly_profit), 0) as total_profit,
                    CASE WHEN COALESCE(SUM(attendance_available_hours), 0) > 0
                         THEN SUM(effective_project_hours) / SUM(attendance_available_hours)
                         ELSE 0 END as avg_util
             FROM monthly_settlements WHERE month_code = ?`
          )
          .get(monthCode) as Record<string, number>);

  const dashOverlapWeeks = getMonthOverlappingWeeks(monthCode);
  const dashWeekRatioMap = new Map(dashOverlapWeeks.map((w) => [w.weekCode, w.ratio]));
  const dashWeekCodes = dashOverlapWeeks.map((w) => w.weekCode);
  const dashWeeklyClause =
    dashWeekCodes.length > 0
      ? `(COALESCE(t.report_cycle_type, '每日报工') = '每周报工' AND UPPER(TRIM(t.week_code)) IN (${dashWeekCodes.map(() => '?').join(',')}))`
      : '0';

  const coreEngineers = (
    isPm
      ? db
          .prepare(
            `SELECT e.id, e.engineer_code, e.name, e.home_business, e.core_warning_threshold
             FROM engineers e
             WHERE e.resource_type = 'CORE'
               AND COALESCE(e.is_active, 1) = 1
               AND ${buildPmMemberMonthScopeSql('e.id', '?')}
             ORDER BY e.id ASC`
          )
          .all(user.userId, monthCode, monthCode)
      : db
          .prepare(
            `SELECT e.id, e.engineer_code, e.name, e.home_business, e.core_warning_threshold
             FROM engineers e
             WHERE e.resource_type = 'CORE'
               AND COALESCE(e.is_active, 1) = 1
             ORDER BY e.id ASC`
          )
          .all()
  ) as Record<string, any>[];

  const coreTsStmt = db.prepare(
    `SELECT t.hours, t.report_cycle_type, t.week_code, p.customer_business
     FROM timesheets t
     JOIN projects p ON p.id = t.project_id
     WHERE t.engineer_id = ? AND t.status = '通过' AND t.work_category = '项目有效工时'
       AND (
         (COALESCE(t.report_cycle_type, '每日报工') != '每周报工' AND substr(TRIM(t.work_date), 1, 7) = ?)
         OR ${dashWeeklyClause}
       )`
  );

  const coreCrossAlerts = coreEngineers
    .map((c) => {
      const tRows = coreTsStmt.all(c.id, monthCode, ...dashWeekCodes) as Array<{
        hours: number;
        report_cycle_type: string | null;
        week_code: string;
        customer_business: string | null;
      }>;
      let totalH = 0;
      let nonHomeH = 0;
      for (const tr of tRows) {
        const isWeekly = String(tr.report_cycle_type || '每日报工') === '每周报工';
        const ratio = isWeekly
          ? dashWeekRatioMap.get(normalizeWeekCode(tr.week_code)) ??
            getWeekMonthOverlapRatio(normalizeWeekCode(tr.week_code), monthCode)
          : 1;
        if (ratio <= 0) continue;
        const h = Number(tr.hours || 0) * ratio;
        totalH += h;
        if ((tr.customer_business || '').trim() !== (c.home_business || '').trim()) {
          nonHomeH += h;
        }
      }
      const ratio = totalH > 0 ? nonHomeH / totalH : 0;
      return {
        ...c,
        total_h: Number(totalH.toFixed(2)),
        non_home_h: Number(nonHomeH.toFixed(2)),
        nonHomeRatio: Number(ratio.toFixed(4)),
        exceeded: ratio > Number(c.core_warning_threshold ?? 0.3),
      };
    })
    .filter((c) => c.exceeded);

  res.json({
    role: user.role,
    weekCode,
    monthCode,
    stats: {
      engCount,
      coreCount,
      floatCount: engCount - coreCount,
      activeProjCount: activeProjCount.cnt,
      presalesProjCount: presalesProjCount.cnt,
      totalActiveProjCount: activeProjCount.cnt + presalesProjCount.cnt,
      overDispatchCount: overDispatchCount.cnt,
      totalOverDispatchCount: totalOverDispatchCount.cnt,
      weekDispatchHours: Number((weekDispatchAgg.hours || 0).toFixed(2)),
      weekDispatchEngineers: Number(weekDispatchAgg.eng_cnt || 0),
      pendingBorrowCount: pendingBorrowCount.cnt,
      pendingTimesheetCount: pendingTimesheetCount.cnt,
      totalOutput: settleAgg ? Number((settleAgg.total_output || 0).toFixed(2)) : null,
      totalCost: settleAgg ? Number((settleAgg.total_cost || 0).toFixed(2)) : null,
      totalProfit: settleAgg ? Number((settleAgg.total_profit || 0).toFixed(2)) : null,
      avgUtilization: settleAgg ? Number((settleAgg.avg_util || 0).toFixed(4)) : null,
    },
    overdueDispatches,
    coreCrossAlerts,
  });
});

function buildVarianceData(
  templateSeries?: string,
  lifecycle: 'all' | 'formal' | 'presales' = 'all',
  user?: AuthPayload
) {
  const conds: string[] = [];
  const stageConds: string[] = [];
  const params: any[] = [];
  if (user?.role === 'pm') {
    conds.push(`pm_user_id = ?`);
    stageConds.push(`p.pm_user_id = ?`);
    params.push(user.userId);
  }
  if (templateSeries) {
    conds.push(`template_category = ?`);
    stageConds.push(`p.template_category = ?`);
    params.push(templateSeries);
  }
  if (lifecycle === 'formal') {
    conds.push(`COALESCE(is_presales, 0) = 0`);
    stageConds.push(`COALESCE(p.is_presales, 0) = 0`);
  } else if (lifecycle === 'presales') {
    conds.push(`COALESCE(is_presales, 0) = 1`);
    stageConds.push(`COALESCE(p.is_presales, 0) = 1`);
  }
  const whereProjSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const projects = db
    .prepare(`SELECT * FROM projects ${whereProjSql} ORDER BY id DESC`)
    .all(...params) as Record<string, any>[];

  const projectVariance = projects.map((p) => {
    const demandAgg = db
      .prepare(
        `SELECT COALESCE(SUM(demand_hours), 0) as h FROM project_role_demands WHERE project_id = ?`
      )
      .get(p.id) as { h: number };
    const dispAgg = db
      .prepare(
        `SELECT COALESCE(SUM(dispatch_hours), 0) as h FROM dispatches WHERE project_id = ? AND dispatch_status != '已撤销'`
      )
      .get(p.id) as { h: number };
    const repAgg = db
      .prepare(
        `SELECT COALESCE(SUM(hours), 0) as h FROM timesheets WHERE project_id = ? AND work_category = '项目有效工时' AND status = '通过'`
      )
      .get(p.id) as { h: number };

    const stagePlanAgg = db
      .prepare(`SELECT COALESCE(SUM(planned_hours), 0) as h FROM project_stages WHERE project_id = ?`)
      .get(p.id) as { h: number };
    const tplH = Number(p.template_hours || 0);
    const demH = Number(
      ((demandAgg.h || 0) > 0 ? demandAgg.h : (stagePlanAgg.h || 0) > 0 ? stagePlanAgg.h : Number(p.budget_hours || 0)).toFixed(2)
    );
    const dspH = Number((dispAgg.h || 0).toFixed(2));
    const repH = Number((repAgg.h || 0).toFixed(2));

    return {
      projectId: p.id,
      projectCode: p.project_code,
      projectName: p.name,
      isPresales: Number(p.is_presales || 0) === 1,
      projectStatus: p.status,
      customerBusiness: p.customer_business,
      projectCategory: p.project_category,
      templateCategory: p.template_category,
      currentStage: p.current_stage,
      templateHours: tplH,
      demandHours: demH,
      dispatchHours: dspH,
      reportedHours: repH,
      demandMinusTemplate: Number((demH - tplH).toFixed(2)),
      dispatchMinusDemand: Number((dspH - demH).toFixed(2)),
      reportedMinusDispatch: Number((repH - dspH).toFixed(2)),
      reportCompletionRate: dspH > 0 ? Number((repH / dspH).toFixed(4)) : 0,
      hasZeroUnfilled: demH === 0 || dspH === 0 || repH === 0,
    };
  });

  const stageWhereSql = stageConds.length > 0 ? `WHERE ${stageConds.join(' AND ')}` : '';
  const stageRows = db
    .prepare(
      `SELECT ps.project_id, p.project_code, p.name as project_name, p.template_category, p.is_presales,
              ps.stage_order, ps.stage_name, ps.planned_hours as stage_demand_hours, ps.stage_status,
              COALESCE((SELECT SUM(d.dispatch_hours) FROM dispatches d WHERE d.project_id = ps.project_id AND d.stage_name = ps.stage_name AND d.dispatch_status != '已撤销'), 0) as stage_dispatch_hours,
              COALESCE((SELECT SUM(t.hours) FROM timesheets t WHERE t.project_id = ps.project_id AND t.stage_name = ps.stage_name AND t.work_category = '项目有效工时' AND t.status = '通过'), 0) as stage_reported_hours
       FROM project_stages ps
       JOIN projects p ON p.id = ps.project_id
       ${stageWhereSql}
       ORDER BY ps.project_id DESC, ps.stage_order ASC`
    )
    .all(...params) as Record<string, any>[];

  const stageVariance: Record<string, any>[] = stageRows.map((s) => ({
    ...s,
    isPresales: Number(s.is_presales || 0) === 1,
    stage_demand_hours: Number((s.stage_demand_hours || 0).toFixed(2)),
    stage_dispatch_hours: Number((s.stage_dispatch_hours || 0).toFixed(2)),
    stage_reported_hours: Number((s.stage_reported_hours || 0).toFixed(2)),
    stage_reported_minus_dispatch: Number(
      ((s.stage_reported_hours || 0) - (s.stage_dispatch_hours || 0)).toFixed(2)
    ),
  }));

  // 补齐孤儿阶段（存在有效派工或已通过报工，但阶段名不在 project_stages 中）
  const stageKeySet = new Set(stageRows.map((s) => `${s.project_id}|${String(s.stage_name || '')}`));
  const projById = new Map(projects.map((p) => [Number(p.id), p]));
  const orphanDispRows = db
    .prepare(
      `SELECT d.project_id, d.stage_name, COALESCE(SUM(d.dispatch_hours), 0) as disp_h
       FROM dispatches d JOIN projects p ON p.id = d.project_id
       ${stageWhereSql ? `${stageWhereSql} AND` : 'WHERE'} d.dispatch_status != '已撤销'
       GROUP BY d.project_id, d.stage_name`
    )
    .all(...params) as { project_id: number; stage_name: string; disp_h: number }[];
  const orphanTsRows = db
    .prepare(
      `SELECT t.project_id, t.stage_name, COALESCE(SUM(t.hours), 0) as rep_h
       FROM timesheets t JOIN projects p ON p.id = t.project_id
       ${stageWhereSql ? `${stageWhereSql} AND` : 'WHERE'} t.work_category = '项目有效工时' AND t.status = '通过'
       GROUP BY t.project_id, t.stage_name`
    )
    .all(...params) as { project_id: number; stage_name: string; rep_h: number }[];
  const orphanMap = new Map<string, { project_id: number; stage_name: string; disp_h: number; rep_h: number }>();
  for (const r of orphanDispRows) {
    const key = `${r.project_id}|${String(r.stage_name || '')}`;
    if (stageKeySet.has(key)) continue;
    orphanMap.set(key, { project_id: Number(r.project_id), stage_name: String(r.stage_name || '未归属阶段'), disp_h: Number(r.disp_h || 0), rep_h: 0 });
  }
  for (const r of orphanTsRows) {
    const key = `${r.project_id}|${String(r.stage_name || '')}`;
    if (stageKeySet.has(key)) continue;
    const prev = orphanMap.get(key) || { project_id: Number(r.project_id), stage_name: String(r.stage_name || '未归属阶段'), disp_h: 0, rep_h: 0 };
    prev.rep_h += Number(r.rep_h || 0);
    orphanMap.set(key, prev);
  }
  for (const o of orphanMap.values()) {
    const proj = projById.get(o.project_id);
    if (!proj) continue;
    const dispH = Number(o.disp_h.toFixed(2));
    const repH = Number(o.rep_h.toFixed(2));
    stageVariance.push({
      project_id: o.project_id,
      project_code: proj.project_code,
      project_name: proj.name,
      template_category: proj.template_category,
      is_presales: proj.is_presales,
      isPresales: Number(proj.is_presales || 0) === 1,
      stage_order: 999,
      stage_name: o.stage_name,
      stage_demand_hours: 0,
      stage_status: '孤儿工时/预算外',
      stage_dispatch_hours: dispH,
      stage_reported_hours: repH,
      stage_reported_minus_dispatch: Number((repH - dispH).toFixed(2)),
    });
  }

  return { projectVariance, stageVariance };
}

timesheetsAndSettlementRouter.get(
  '/reports/variance',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher', 'hr'),
  (req, res) => {
    const series = req.query.templateCategory
      ? String(req.query.templateCategory)
      : undefined;
    const rawLifecycle = String(req.query.lifecycle || 'all');
    const lifecycle = rawLifecycle === 'formal' || rawLifecycle === 'presales' ? rawLifecycle : 'all';
    res.json(buildVarianceData(series, lifecycle, req.user));
  }
);

function buildAnomaliesData(weekCode: string, monthCode: string, user: AuthPayload) {
  const today = getLocalDateStr();
  const isPm = user.role === 'pm';
  const pmCond = isPm ? ' AND p.pm_user_id = ?' : '';
  const pmArgs = isPm ? [user.userId] : [];

  const overDispatched = (
    weekCode
      ? db
          .prepare(
            `SELECT d.dispatch_code, d.week_code, d.dispatch_hours, d.coord_status,
                    e.name as engineer_name, p.name as project_name
             FROM dispatches d
             JOIN engineers e ON e.id = d.engineer_id
             JOIN projects p ON p.id = d.project_id
             WHERE d.dispatch_status = '超派工待协调' AND p.status NOT IN ('已终止', '归档') AND UPPER(TRIM(d.week_code)) = ?${pmCond}`
          )
          .all(weekCode, ...pmArgs)
      : db
          .prepare(
            `SELECT d.dispatch_code, d.week_code, d.dispatch_hours, d.coord_status,
                    e.name as engineer_name, p.name as project_name
             FROM dispatches d
             JOIN engineers e ON e.id = d.engineer_id
             JOIN projects p ON p.id = d.project_id
             WHERE d.dispatch_status = '超派工待协调' AND p.status NOT IN ('已终止', '归档')${pmCond}`
          )
          .all(...pmArgs)
  ) as Record<string, any>[];

  const overdueDispatches = db
    .prepare(
      `SELECT d.dispatch_code, d.week_code, d.due_date, d.dispatch_hours,
              e.name as engineer_name, p.name as project_name
       FROM dispatches d
       JOIN engineers e ON e.id = d.engineer_id
       JOIN projects p ON p.id = d.project_id
       WHERE d.dispatch_status = '已派工'
         AND p.status NOT IN ('暂停', '已终止', '归档')
         AND d.due_date < ?
         AND (d.dispatch_hours - COALESCE((SELECT SUM(t.hours) FROM timesheets t WHERE t.dispatch_id = d.id AND t.work_category = '项目有效工时' AND t.status != '驳回'), 0)) > 0${pmCond}`
    )
    .all(today, ...pmArgs) as Record<string, any>[];

  const highIdleEngineers = (
    user.role === 'dispatcher'
      ? []
      : isPm
      ? db
          .prepare(
            `SELECT s.month_code, s.idle_hours, s.utilization_rate, s.attendance_available_hours,
                    e.name as engineer_name, e.resource_type
             FROM monthly_settlements s
             JOIN engineers e ON e.id = s.engineer_id
             WHERE s.month_code = ? AND s.idle_hours >= 40 AND COALESCE(e.is_active, 1) = 1
               AND ${buildPmMemberMonthScopeSql('s.engineer_id', 's.month_code')}
             ORDER BY s.idle_hours DESC`
          )
          .all(monthCode, user.userId)
      : db
          .prepare(
            `SELECT s.month_code, s.idle_hours, s.utilization_rate, s.attendance_available_hours,
                    e.name as engineer_name, e.resource_type
             FROM monthly_settlements s
             JOIN engineers e ON e.id = s.engineer_id
             WHERE s.month_code = ? AND s.idle_hours >= 40 AND COALESCE(e.is_active, 1) = 1
             ORDER BY s.idle_hours DESC`
          )
          .all(monthCode)
  ) as Record<string, any>[];

  const pendingBorrows = db
    .prepare(
      `SELECT b.*, e.name as engineer_name, p.name as project_name
       FROM borrow_requests b
       JOIN engineers e ON e.id = b.engineer_id
       JOIN projects p ON p.id = b.to_project_id
       WHERE b.status = '待批'${pmCond}`
    )
    .all(...pmArgs) as Record<string, any>[];

  // F10: 考勤与报工对账异常预警（超报：月度有效+内部培训总工时 > 考勤可用工时；漏报：总报工 < 考勤可用 * 0.7 且差额 >= 24h）
  const attRows = (
    user.role === 'dispatcher'
      ? []
      : isPm
      ? db
          .prepare(
            `SELECT a.engineer_id, a.month_code, a.available_cost_hours, e.name as engineer_name, e.engineer_code
             FROM attendance_snapshots a
             JOIN engineers e ON e.id = a.engineer_id
             WHERE a.month_code = ? AND a.is_latest = 1 AND COALESCE(e.is_active, 1) = 1
               AND ${buildPmMemberMonthScopeSql('a.engineer_id', 'a.month_code')}`
          )
          .all(monthCode, user.userId)
      : db
          .prepare(
            `SELECT a.engineer_id, a.month_code, a.available_cost_hours, e.name as engineer_name, e.engineer_code
             FROM attendance_snapshots a
             JOIN engineers e ON e.id = a.engineer_id
             WHERE a.month_code = ? AND a.is_latest = 1 AND COALESCE(e.is_active, 1) = 1`
          )
          .all(monthCode)
  ) as Record<string, any>[];

  const overReportedEngineers: Record<string, any>[] = [];
  const underReportedEngineers: Record<string, any>[] = [];
  const anomWeeks = getMonthOverlappingWeeks(monthCode);
  const anomWeekRatioMap = new Map(anomWeeks.map((w) => [w.weekCode, w.ratio]));
  const anomWeekCodes = anomWeeks.map((w) => w.weekCode);
  const anomWeeklyClause =
    anomWeekCodes.length > 0
      ? `(COALESCE(report_cycle_type, '每日报工') = '每周报工' AND UPPER(TRIM(week_code)) IN (${anomWeekCodes
          .map(() => '?')
          .join(',')}))`
      : '0';

  for (const a of attRows) {
    const tsRows = db
      .prepare(
        `SELECT hours, report_cycle_type, week_code
         FROM timesheets
         WHERE engineer_id = ? AND status = '通过'
           AND work_category IN ('项目有效工时', '内部支持', '培训', '待派闲置')
           AND (
             (COALESCE(report_cycle_type, '每日报工') != '每周报工' AND substr(TRIM(work_date), 1, 7) = ?)
             OR ${anomWeeklyClause}
           )`
      )
      .all(a.engineer_id, monthCode, ...anomWeekCodes) as Array<{
      hours: number;
      report_cycle_type: string | null;
      week_code: string;
    }>;
    const totalRepRaw = tsRows.reduce((sum, r) => {
      const ratio =
        String(r.report_cycle_type || '每日报工') === '每周报工'
          ? anomWeekRatioMap.get(normalizeWeekCode(r.week_code)) ??
            getWeekMonthOverlapRatio(normalizeWeekCode(r.week_code), monthCode)
          : 1;
      return sum + Number(r.hours || 0) * ratio;
    }, 0);
    const totalRep = Number(totalRepRaw.toFixed(2));
    const avail = Number(a.available_cost_hours || 0);
    const diff = Number((totalRep - avail).toFixed(2));

    if (totalRep > avail + 1e-6) {
      overReportedEngineers.push({
        engineer_code: a.engineer_code,
        engineer_name: a.engineer_name,
        month_code: monthCode,
        attendance_available_hours: avail,
        total_reported_hours: totalRep,
        exceed_hours: diff,
      });
    } else if (avail > 0 && totalRep < avail * 0.7 && avail - totalRep >= 24) {
      underReportedEngineers.push({
        engineer_code: a.engineer_code,
        engineer_name: a.engineer_name,
        month_code: monthCode,
        attendance_available_hours: avail,
        total_reported_hours: totalRep,
        missing_hours: Number((avail - totalRep).toFixed(2)),
      });
    }
  }

  const overdueStages = (
    user.role === 'pm'
      ? db
          .prepare(
            `SELECT p.project_code, p.name as project_name, ps.stage_order, ps.stage_name, ps.stage_status,
                    substr(TRIM(ps.plan_end_date), 1, 10) as plan_end_date,
                    CAST(julianday(?) - julianday(substr(TRIM(ps.plan_end_date), 1, 10)) AS INTEGER) as overdue_days
             FROM project_stages ps
             JOIN projects p ON p.id = ps.project_id
             WHERE p.pm_user_id = ?
               AND p.status = '进行中'
               AND COALESCE(p.is_presales, 0) = 0
               AND ps.stage_status != '已完成'
               AND TRIM(COALESCE(ps.plan_end_date, '')) != ''
               AND substr(TRIM(ps.plan_end_date), 1, 10) < ?
             ORDER BY overdue_days DESC, p.id ASC, ps.stage_order ASC`
          )
          .all(today, user.userId, today)
      : db
          .prepare(
            `SELECT p.project_code, p.name as project_name, ps.stage_order, ps.stage_name, ps.stage_status,
                    substr(TRIM(ps.plan_end_date), 1, 10) as plan_end_date,
                    CAST(julianday(?) - julianday(substr(TRIM(ps.plan_end_date), 1, 10)) AS INTEGER) as overdue_days
             FROM project_stages ps
             JOIN projects p ON p.id = ps.project_id
             WHERE p.status = '进行中'
               AND COALESCE(p.is_presales, 0) = 0
               AND ps.stage_status != '已完成'
               AND TRIM(COALESCE(ps.plan_end_date, '')) != ''
               AND substr(TRIM(ps.plan_end_date), 1, 10) < ?
             ORDER BY overdue_days DESC, p.id ASC, ps.stage_order ASC`
          )
          .all(today, today)
  ) as Record<string, any>[];

  return {
    weekCode,
    monthCode,
    overDispatched,
    overdueDispatches,
    overdueStages,
    highIdleEngineers,
    pendingBorrows,
    overReportedEngineers,
    underReportedEngineers,
  };
}

timesheetsAndSettlementRouter.get(
  '/reports/anomalies',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher', 'hr'),
  (req, res) => {
    const weekCode = normalizeWeekCode(req.query.weekCode || getCurrentWeekCode());
    const monthCode = String(req.query.monthCode || getCurrentMonthCode()).trim();
    if (!isValidWeekCode(weekCode)) {
      res.status(400).json({ error: `无效周次：${weekCode}` });
      return;
    }
    if (!isValidMonthCode(monthCode)) {
      res.status(400).json({ error: `无效月份格式：${monthCode}（应为 YYYY-MM）` });
      return;
    }
    res.json(buildAnomaliesData(weekCode, monthCode, req.user!));
  }
);

// ==================== 6. 全套管理报表 UTF-8 BOM CSV 导出 ====================
timesheetsAndSettlementRouter.get(
  '/exports/:type',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher', 'hr'),
  (req, res) => {
    const type = String(req.params.type);
    const user = req.user!;
    const monthCode = String(req.query.monthCode || getCurrentMonthCode()).trim();
    const weekCode = req.query.weekCode ? normalizeWeekCode(req.query.weekCode) : '';
    const templateSeries = req.query.templateCategory
      ? String(req.query.templateCategory)
      : undefined;

    if (['settlements', 'attendance', 'anomalies'].includes(type) && !isValidMonthCode(monthCode)) {
      res.status(400).json({ error: `无效月份格式：${monthCode}（应为 YYYY-MM）` });
      return;
    }
    if (type === 'anomalies' && weekCode && !isValidWeekCode(weekCode)) {
      res.status(400).json({ error: `无效周次：${weekCode}` });
      return;
    }

    let headers: string[] = [];
    let rows: unknown[][] = [];
    let filename = `${type}.csv`;

    if (type === 'settlements') {
      if (!['admin', 'hr', 'pm'].includes(user.role)) {
        res.status(403).json({ error: '权限不足：当前角色无权导出月度绩效结算表' });
        return;
      }
      filename = `monthly_settlements_${monthCode}.csv`;
      headers = [
        '结算编号',
        '工程师编号',
        '姓名',
        '资源类型',
        '岗位',
        '等级',
        '考勤可用工时',
        '项目有效工时',
        '内部培训工时',
        '闲置待派工时',
        '工时利用率',
        '等级成本工价',
        '折算结算单价',
        '加权有效工时',
        '产出价值',
        '人力成本',
        '当月盈亏',
        'D3准时数',
        '阶段节点准时数',
        '阶段节点逾期数',
        '投诉次数',
        '平均交付偏差(天)',
        '返工次数',
        '综合等级',
        '是否已确认',
      ];
      const pmFilter =
        user.role === 'pm'
          ? `AND (${buildPmMemberMonthScopeSql('s.engineer_id', 's.month_code')} OR s.engineer_id = ?)`
          : '';
      const data = (
        user.role === 'pm'
          ? db
              .prepare(
                `SELECT s.*, e.engineer_code, e.name, e.resource_type, e.job_role, e.exp_level
                 FROM monthly_settlements s
                 JOIN engineers e ON e.id = s.engineer_id
                 WHERE s.month_code = ? ${pmFilter} ORDER BY s.monthly_profit DESC`
              )
              .all(monthCode, user.userId, user.engineerId || -1)
          : db
              .prepare(
                `SELECT s.*, e.engineer_code, e.name, e.resource_type, e.job_role, e.exp_level
                 FROM monthly_settlements s
                 JOIN engineers e ON e.id = s.engineer_id
                 WHERE s.month_code = ? ORDER BY s.monthly_profit DESC`
              )
              .all(monthCode)
      ) as Record<string, any>[];
      rows = data.map((r) => {
        const storedBilling = Number(r.billing_rate || 0);
        const storedWeighted = Number(r.weighted_effective_hours || 0);
        const tu = getLevelBenchmark(r.exp_level).targetUtilization;
        const billingRate = storedBilling > 0 ? storedBilling : calcStandardRate(Number(r.standard_rate || 0), tu);
        const weightedEffHours =
          storedBilling > 0
            ? storedWeighted
            : billingRate > 0
              ? Number((Number(r.output_value || 0) / billingRate).toFixed(2))
              : 0;
        return [
          r.settlement_code,
          r.engineer_code,
          r.name,
          r.resource_type === 'CORE' ? 'Core核心' : '浮动',
          r.job_role,
          r.exp_level,
          r.attendance_available_hours,
          r.effective_project_hours,
          r.internal_training_hours,
          r.idle_hours,
          `${(Number(r.utilization_rate) * 100).toFixed(1)}%`,
          r.standard_rate,
          billingRate,
          weightedEffHours,
          r.output_value,
          r.labor_cost,
          r.monthly_profit,
          r.d3_on_time_count,
          r.stage_node_on_time_count ?? 0,
          r.stage_node_overdue_count ?? 0,
          r.complaint_count,
          r.avg_delivery_deviation_days ?? '-',
          r.rework_count ?? 0,
          r.grade,
          r.is_confirmed ? '已确认' : '待确认',
        ];
      });
    } else if (type === 'variance') {
      const rawLifecycle = String(req.query.lifecycle || 'all');
      const lifecycle = rawLifecycle === 'formal' || rawLifecycle === 'presales' ? rawLifecycle : 'all';
      filename = `project_hours_variance.csv`;
      headers = [
        '项目阶段类型',
        '项目编号',
        '项目名称',
        '所属业务',
        '模板类别',
        '当前阶段',
        '模板标准工时',
        '项目需求工时',
        '派工工时',
        '已报工时',
        '需求-模板差异',
        '派工-需求差异',
        '报工-派工差异',
        '报工完成率',
      ];
      const v = buildVarianceData(templateSeries, lifecycle, user);
      rows = v.projectVariance.map((r) => [
        r.isPresales ? '售前' : '正式',
        r.projectCode,
        r.projectName,
        r.customerBusiness,
        r.templateCategory,
        r.currentStage,
        r.templateHours,
        r.demandHours,
        r.dispatchHours,
        r.reportedHours,
        r.demandMinusTemplate,
        r.dispatchMinusDemand,
        r.reportedMinusDispatch,
        `${(r.reportCompletionRate * 100).toFixed(1)}%`,
      ]);
    } else if (type === 'stage-variance') {
      const rawLifecycle = String(req.query.lifecycle || 'all');
      const lifecycle = rawLifecycle === 'formal' || rawLifecycle === 'presales' ? rawLifecycle : 'all';
      filename = `stage_hours_variance.csv`;
      headers = [
        '项目阶段类型',
        '项目编号',
        '项目名称',
        '模板类别',
        '阶段序号',
        '阶段名称',
        '阶段状态',
        '阶段需求工时',
        '阶段派工工时',
        '阶段已报工时',
        '阶段报工-派工差异',
      ];
      const v = buildVarianceData(templateSeries, lifecycle, user);
      rows = v.stageVariance.map((r) => [
        r.isPresales ? '售前' : '正式',
        r.project_code,
        r.project_name,
        r.template_category,
        r.stage_order,
        r.stage_name,
        r.stage_status,
        r.stage_demand_hours,
        r.stage_dispatch_hours,
        r.stage_reported_hours,
        r.stage_reported_minus_dispatch,
      ]);
    } else if (type === 'attendance') {
      if (!['admin', 'hr', 'pm'].includes(user.role)) {
        res.status(403).json({ error: '权限不足：当前角色无权导出考勤快照台账' });
        return;
      }
      filename = `attendance_snapshots_${monthCode}.csv`;
      headers = [
        '快照编号',
        '版本',
        '工程师编号',
        '姓名',
        '考勤月份',
        '应出勤工时',
        '实际出勤工时',
        '请假工时',
        '可用成本工时',
        '是否已结算锁定',
        '更正原因',
      ];
      const data = (
        user.role === 'pm'
          ? db
              .prepare(
                `SELECT a.*, e.engineer_code, e.name
                 FROM attendance_snapshots a
                 JOIN engineers e ON e.id = a.engineer_id
                 WHERE a.month_code = ?
                   AND (${buildPmMemberMonthScopeSql('a.engineer_id', 'a.month_code')} OR a.engineer_id = ?)
                 ORDER BY a.engineer_id ASC, a.version_no DESC`
              )
              .all(monthCode, user.userId, user.engineerId || -1)
          : db
              .prepare(
                `SELECT a.*, e.engineer_code, e.name
                 FROM attendance_snapshots a
                 JOIN engineers e ON e.id = a.engineer_id
                 WHERE a.month_code = ? ORDER BY a.engineer_id ASC, a.version_no DESC`
              )
              .all(monthCode)
      ) as Record<string, any>[];
      rows = data.map((r) => [
        r.snapshot_code,
        r.version_label,
        r.engineer_code,
        r.name,
        r.month_code,
        r.should_attend_hours,
        r.actual_attend_hours,
        r.leave_hours,
        r.available_cost_hours,
        r.is_settled ? '已结算锁定' : '未锁定',
        r.correction_reason,
      ]);
    } else if (type === 'dispatches') {
      if (!['admin', 'dispatcher', 'pm'].includes(user.role)) {
        res.status(403).json({ error: '权限不足：当前角色无权导出派工台账' });
        return;
      }
      if (weekCode && !isValidWeekCode(weekCode)) {
        res.status(400).json({ error: `无效周次：${weekCode}` });
        return;
      }
      filename = `dispatches_${weekCode || 'all'}.csv`;
      headers = [
        '派工编号',
        '派工周次',
        '项目阶段类型',
        '项目名称',
        '阶段',
        '工程师',
        '岗位',
        '等级',
        '派工工时',
        '派工类型',
        '日期类型',
        '任务截止日',
        '派工状态',
        '协调状态',
      ];
      const dispConds: string[] = [];
      const dispArgs: any[] = [];
      if (weekCode) {
        dispConds.push(`UPPER(TRIM(d.week_code)) = ?`);
        dispArgs.push(weekCode);
      }
      if (user.role === 'pm') {
        dispConds.push(`p.pm_user_id = ?`);
        dispArgs.push(user.userId);
      }
      const dispWhere = dispConds.length > 0 ? `WHERE ${dispConds.join(' AND ')}` : '';
      const data = db
        .prepare(
          `SELECT d.*, p.name as project_name, p.is_presales, e.name as engineer_name
           FROM dispatches d JOIN projects p ON p.id = d.project_id JOIN engineers e ON e.id = d.engineer_id
           ${dispWhere} ORDER BY d.id DESC`
        )
        .all(...dispArgs) as Record<string, any>[];
      rows = data.map((r) => [
        r.dispatch_code,
        r.week_code,
        Number(r.is_presales || 0) === 1 ? '售前' : '正式',
        r.project_name,
        r.stage_name,
        r.engineer_name,
        r.job_role,
        r.exp_level,
        r.dispatch_hours,
        r.dispatch_type,
        r.date_type,
        r.due_date,
        r.dispatch_status,
        r.coord_status,
      ]);
    } else if (type === 'anomalies') {
      // F16: 导出异常报表 CSV
      filename = `anomalies_${monthCode}.csv`;
      headers = ['异常类别', '对象/单号', '工程师', '关联项目/月份', '异常数值/说明'];
      const anom = buildAnomaliesData(weekCode || getCurrentWeekCode(), monthCode, user);
      rows = [
        ...anom.overDispatched.map((x) => [
          '超派工待协调',
          x.dispatch_code,
          x.engineer_name,
          `${x.project_name} (${x.week_code})`,
          `派工 ${x.dispatch_hours}h · ${x.coord_status}`,
        ]),
        ...anom.overdueDispatches.map((x) => [
          '逾期未完成派工',
          x.dispatch_code,
          x.engineer_name,
          x.project_name,
          `截止 ${x.due_date} · ${x.dispatch_hours}h`,
        ]),
        ...(anom.overdueStages || []).map((x) => [
          '阶段节点逾期',
          x.project_code,
          '-',
          `${x.project_name} · ${x.stage_name}`,
          `计划截止 ${x.plan_end_date} · 已逾期 ${x.overdue_days} 天`,
        ]),
        ...anom.overReportedEngineers.map((x) => [
          '考勤超报预警',
          x.engineer_code,
          x.engineer_name,
          x.month_code,
          `已报 ${x.total_reported_hours}h > 考勤 ${x.attendance_available_hours}h（超 ${x.exceed_hours}h）`,
        ]),
        ...anom.underReportedEngineers.map((x) => [
          '考勤漏报预警',
          x.engineer_code,
          x.engineer_name,
          x.month_code,
          `已报 ${x.total_reported_hours}h / 考勤 ${x.attendance_available_hours}h（缺口 ${x.missing_hours}h）`,
        ]),
        ...anom.highIdleEngineers.map((x) => [
          '高闲置工时预警',
          x.month_code,
          x.engineer_name,
          x.resource_type,
          `闲置 ${x.idle_hours}h / 考勤 ${x.attendance_available_hours}h`,
        ]),
        ...anom.pendingBorrows.map((x) => [
          'Core借用待批',
          x.approval_code,
          x.engineer_name,
          x.project_name,
          x.risk_assessment,
        ]),
      ];
    } else if (type === 'master-plan') {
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
      filename = `master_plan_${granularity}_${plan.startWeek}.csv`;
      headers = [
        '指引类型',
        '归属周期',
        '派工周次',
        '项目阶段类型',
        '项目编号',
        '项目名称',
        '计划D3交付日',
        '岗位',
        '要求等级',
        '建议工程师',
        '资源类型',
        '工时(h)',
        '说明/调配建议',
      ];
      rows = [
        ...plan.allocations.map((a) => [
          '建议新增派工',
          a.bucket,
          a.weekCode,
          a.isPresales ? '售前' : '正式',
          a.projectCode,
          a.projectName,
          a.planD3Date,
          a.jobRole,
          a.reqExpLevel,
          a.engineerName,
          a.resourceType === 'CORE' ? 'Core核心' : '浮动资源',
          a.hours,
          [a.isUrgent ? 'D3超期紧急' : '', a.isOverqualified ? '高配低用' : '正常匹配']
            .filter(Boolean)
            .join(' · '),
        ]),
        ...plan.gaps.map((g) => [
          '岗位缺口预警',
          g.bucket,
          g.weekCode,
          g.isPresales ? '售前' : '正式',
          g.projectCode,
          g.projectName,
          g.planD3Date,
          g.jobRole,
          g.expLevel,
          '-',
          '-',
          g.gapHours,
          g.suggestion,
        ]),
      ];
    } else if (type === 'master-plan-demand') {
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
      filename = `master_plan_demand_${granularity}_${plan.startWeek}.csv`;
      headers = [
        '周期',
        '需求标准工时(h)',
        '需求人头',
        '40h基准供给(h)',
        '有效供给(h)',
        '供给人头',
        '基准缺口(h)',
        '基准缺口率',
        '资源状态',
        '供给模式',
        '周六加班(标准h/人次)',
        '周日加班(标准h/人次)',
        '剩余硬缺口(h)',
        '机械系列(h)',
        '电气系列(h)',
        '软件系列(h)',
        '其他系列(h)',
        '关键岗位(h)',
      ];
      rows = plan.buckets.map((b: any) => [
        b.weekCode,
        b.demandHours,
        b.demandHeadcount,
        b.normalSupplyHours,
        b.effectiveSupplyHours,
        b.supplyHeadcount,
        b.normalGapHours,
        `${(b.normalGapRate * 100).toFixed(1)}%`,
        b.tensionStatus,
        b.overtimeMode,
        `${b.satOtStdHours}h / ${b.satOtHeadcount}人`,
        `${b.sunOtStdHours}h / ${b.sunOtHeadcount}人`,
        b.remainingHardGapHours,
        b.seriesDemand.机械系列,
        b.seriesDemand.电气系列,
        b.seriesDemand.软件系列,
        b.seriesDemand.其他系列,
        b.keyRoleDemandHours,
      ]);
    } else if (type === 'master-plan-overtime') {
      const startWeek = req.query.startWeek ? normalizeWeekCode(req.query.startWeek) : '';
      if (startWeek && !isValidWeekCode(startWeek)) {
        res.status(400).json({ error: `无效起始周次：${startWeek}` });
        return;
      }
      const granularity = req.query.granularity === 'month' ? 'month' : 'week';
      const horizon = req.query.horizon ? Number(req.query.horizon) : undefined;
      const groupBy = req.query.groupBy === 'role' ? 'role' : 'series';
      const rawLifecycle = String(req.query.lifecycle || 'all');
      const lifecycle = rawLifecycle === 'formal' || rawLifecycle === 'presales' ? rawLifecycle : 'all';
      const series = req.query.series ? String(req.query.series) : '';
      const keyRoleOnly = req.query.keyRoleOnly === 'true' || req.query.keyRoleOnly === '1';
      const keyRoleType = req.query.keyRoleType ? String(req.query.keyRoleType) : '';
      const projectId = req.query.projectId ? Number(req.query.projectId) : undefined;
      const onlyNeed = req.query.onlyNeed === 'true' || req.query.onlyNeed === '1';
      const plan = buildDemandSupplyPlan({
        granularity,
        startWeek,
        horizon,
        lifecycle,
        series,
        keyRoleOnly,
        keyRoleType,
        projectId,
      });
      filename = `hr_weekend_overtime_${groupBy}_${plan.startWeek}.csv`;
      headers = [
        '周次',
        groupBy === 'role' ? '岗位' : '岗位系列',
        '需求标准工时(h)',
        '40h基准供给(h)',
        '基准缺口率',
        '资源状态',
        '周六加班标准工时(h)',
        '周六建议加班人次',
        '周六建议考勤工时(h)',
        '周日加班标准工时(h)',
        '周日建议加班人次',
        '周日建议考勤工时(h)',
        '加班后剩余硬缺口(h)',
      ];
      const rawList = groupBy === 'role' ? plan.overtimeByRole : plan.overtimeBySeries;
      const list = onlyNeed
        ? rawList.filter((r: any) => r.satOtStdHours > 0 || r.sunOtStdHours > 0 || r.remainingHardGapHours > 0)
        : rawList;
      rows = list.map((r: any) => [
        r.weekCode,
        r.category,
        r.demandHours,
        r.normalSupplyHours,
        `${(r.normalGapRate * 100).toFixed(1)}%`,
        r.tensionStatus,
        r.satOtStdHours,
        r.satOtHeadcount,
        r.satOtBaseHours,
        r.sunOtStdHours,
        r.sunOtHeadcount,
        r.sunOtBaseHours,
        r.remainingHardGapHours,
      ]);
    } else if (type === 'master-plan-adjustments') {
      filename = `master_plan_adjustments.csv`;
      headers = [
        '调整单号',
        '调整类型',
        '来源类型',
        '来源参考',
        '项目编号',
        '项目名称',
        '阶段名称',
        '调整前(日期/状态)',
        '调整后(日期/状态)',
        '移动周数',
        '确认结论',
        '理由',
        '调整前Σ|缺口率|',
        '调整后Σ|缺口率|',
        '操作人',
        '角色',
        '回写时间',
      ];
      const adjProjId = req.query.projectId ? Number(req.query.projectId) : 0;
      const adjSource = req.query.sourceType ? String(req.query.sourceType) : '';
      const adjDecision = req.query.decision ? String(req.query.decision) : '';
      const adjConds: string[] = [];
      const adjArgs: any[] = [];
      if (adjProjId > 0) {
        adjConds.push('m.project_id = ?');
        adjArgs.push(adjProjId);
      }
      if (adjSource) {
        adjConds.push('m.source_type = ?');
        adjArgs.push(adjSource);
      }
      if (adjDecision) {
        adjConds.push('m.decision = ?');
        adjArgs.push(adjDecision);
      }
      if (user.role === 'pm') {
        adjConds.push('p.pm_user_id = ?');
        adjArgs.push(user.userId);
      }
      const adjWhere = adjConds.length > 0 ? `WHERE ${adjConds.join(' AND ')}` : '';
      const list = db
        .prepare(
          `SELECT m.* FROM master_plan_adjustments m
           LEFT JOIN projects p ON p.id = m.project_id
           ${adjWhere} ORDER BY m.id DESC`
        )
        .all(...adjArgs) as Record<string, any>[];
      rows = list.map((r) => [
        r.adjustment_code,
        r.change_type || '阶段排期',
        r.source_type,
        r.source_ref,
        r.project_code,
        r.project_name,
        r.stage_name,
        r.change_type === '项目状态'
          ? r.before_status
          : `${r.before_start_date} ~ ${r.before_end_date}`,
        r.change_type === '项目状态'
          ? r.after_status
          : `${r.after_start_date} ~ ${r.after_end_date}`,
        r.delta_weeks,
        r.decision,
        r.reason,
        r.before_gap_metric,
        r.after_gap_metric,
        r.operator_name,
        r.operator_role,
        r.applied_at,
      ]);
    } else {
      res.status(400).json({ error: `未知导出类型: ${type}` });
      return;
    }

    const safeFilename = filename.replace(/[^A-Za-z0-9._-]/g, '_');
    const csvBody = [
      headers.map(escapeCsvCell).join(','),
      ...rows.map((row) => row.map(escapeCsvCell).join(',')),
    ].join('\r\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
    res.send('\uFEFF' + csvBody);
  }
);
