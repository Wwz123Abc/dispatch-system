import { Router } from 'express';
import { db, writeAuditLog } from '../db.js';
import { requireAuth, requireRoles } from '../auth.js';
import { escapeCsvCell, nextCode, isValidIsoDate, normalizeWeekCode, dateToWeekCode } from '../helpers.js';
import {
  getCurrentMonthCode,
  getLocalDateStr,
  getLocalDateTimeStr,
  getMonthOverlappingWeeks,
  getWeekMonthOverlapRatio,
  getIsoWeekDays,
} from '../../src/shared/domain.js';

export const dingtalkRouter = Router();

function isValidMonthCode(monthCode: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(monthCode || '').trim());
}

const csvCell = escapeCsvCell;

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

function normalizeWorkDate(raw: string, fallbackMonth?: string): string {
  const s = (raw || '').trim().replace(/\//g, '-');
  let candidate = '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    candidate = s;
  } else {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
    if (m) {
      candidate = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    } else if (fallbackMonth && /^\d{4}-\d{2}$/.test(fallbackMonth) && /^\d{1,2}$/.test(s)) {
      candidate = `${fallbackMonth}-${s.padStart(2, '0')}`;
    }
  }
  return candidate && isValidIsoDate(candidate) ? candidate : '';
}

function toMonthCode(workDate: string): string {
  return workDate.slice(0, 7);
}

function isWeekendDate(workDate: string): boolean {
  const d = new Date(`${workDate}T00:00:00Z`).getUTCDay();
  return d === 0 || d === 6;
}

export interface DingtalkDailyItem {
  workDate: string;
  isWeeklyWeek?: boolean;
  dingtalkShouldHours: number;
  dingtalkActualHours: number;
  dingtalkOvertimeHours: number;
  dingtalkLeaveHours: number;
  dingtalkTotalHours: number;
  checkInTime: string;
  checkOutTime: string;
  attendanceStatus: string;
  hasDingtalkRecord: boolean;
  sysTotalHours: number;
  sysProjectHours: number;
  sysInternalHours: number;
  sysPendingHours: number;
  sysOvertimeHours: number;
  diffHours: number;
  anomalies: string[];
}

export interface DingtalkEngineerReconcile {
  engineerId: number;
  engineerCode: string;
  engineerName: string;
  jobRole: string;
  expLevel: string;
  resourceType: string;
  monthCode: string;
  dingtalkDays: number;
  dingtalkShouldHours: number;
  dingtalkActualHours: number;
  dingtalkOvertimeHours: number;
  dingtalkLeaveHours: number;
  dingtalkTotalHours: number;
  sysTotalHours: number;
  sysProjectHours: number;
  sysInternalHours: number;
  sysPendingHours: number;
  sysOvertimeHours: number;
  diffHours: number;
  anomalyDaysCount: number;
  anomalyTypes: string[];
  verifyStatus: '待核对' | '已核实一致' | '异常待跟进';
  verifyNote: string;
  verifiedBy: string;
  verifiedAt: string;
  dailyDetails: DingtalkDailyItem[];
}

export function buildDingtalkReconciliation(
  monthCode: string,
  engineerIdFilter?: number | null,
  pmUserIdFilter?: number | null,
  pmOwnEngineerId?: number | null
) {
  const overlappingWeeks = getMonthOverlappingWeeks(monthCode);
  const overlappingWeekRatioMap = new Map(overlappingWeeks.map((w) => [w.weekCode, w.ratio]));
  const overlappingWeekCodes = overlappingWeeks.map((w) => w.weekCode);
  const weeklySqlClause =
    overlappingWeekCodes.length > 0
      ? `(COALESCE(t.report_cycle_type, '每日报工') = '每周报工' AND UPPER(TRIM(t.week_code)) IN (${overlappingWeekCodes
          .map(() => '?')
          .join(',')}))`
      : '0';

  const engineers = (
    engineerIdFilter
      ? db
          .prepare(`SELECT * FROM engineers WHERE id = ? ORDER BY id ASC`)
          .all(engineerIdFilter)
      : pmUserIdFilter
      ? db
          .prepare(
            `SELECT DISTINCT e.* FROM engineers e
             WHERE ${pmOwnEngineerId ? 'e.id = ? OR ' : ''}EXISTS (
               SELECT 1 FROM project_members pm JOIN projects p ON p.id = pm.project_id
               WHERE pm.engineer_id = e.id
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
             )
             ORDER BY e.id ASC`
          )
          .all(...(pmOwnEngineerId ? [pmOwnEngineerId] : []), pmUserIdFilter, monthCode, monthCode)
      : db
          .prepare(
            `SELECT e.* FROM engineers e
             WHERE COALESCE(e.is_active, 1) = 1
                OR EXISTS (SELECT 1 FROM dingtalk_daily_records dr WHERE dr.engineer_id = e.id AND dr.month_code = ?)
                OR EXISTS (
                  SELECT 1 FROM timesheets t
                  WHERE t.engineer_id = e.id AND t.status != '驳回'
                    AND (
                      (COALESCE(t.report_cycle_type, '每日报工') != '每周报工' AND substr(TRIM(t.work_date), 1, 7) = ?)
                      OR ${weeklySqlClause}
                    )
                )
             ORDER BY e.id ASC`
          )
          .all(monthCode, monthCode, ...overlappingWeekCodes)
  ) as Record<string, any>[];

  const dtRows = db
    .prepare(
      `SELECT * FROM dingtalk_daily_records WHERE month_code = ? ORDER BY work_date ASC`
    )
    .all(monthCode) as Record<string, any>[];

  const tsRows = db
    .prepare(
      `SELECT t.* FROM timesheets t
       WHERE t.status != '驳回'
         AND (
           (COALESCE(t.report_cycle_type, '每日报工') != '每周报工' AND substr(TRIM(t.work_date), 1, 7) = ?)
           OR ${weeklySqlClause}
         )
       ORDER BY TRIM(t.work_date) ASC`
    )
    .all(monthCode, ...overlappingWeekCodes) as Record<string, any>[];

  const recRows = db
    .prepare(`SELECT * FROM dingtalk_reconciliations WHERE month_code = ?`)
    .all(monthCode) as Record<string, any>[];

  const dtByEngDate = new Map<string, Record<string, any>>();
  const datesByEng = new Map<number, Set<string>>();
  for (const r of dtRows) {
    const eid = Number(r.engineer_id);
    dtByEngDate.set(`${eid}|${r.work_date}`, r);
    if (!datesByEng.has(eid)) datesByEng.set(eid, new Set());
    datesByEng.get(eid)!.add(r.work_date);
  }

  const allOverlapDates = Array.from(
    new Set(overlappingWeeks.flatMap((w) => getIsoWeekDays(w.weekCode)))
  );
  const fullWeekDtByEngDate = new Map<string, Record<string, any>>(dtByEngDate);
  if (allOverlapDates.length > 0) {
    const crossDtRows = db
      .prepare(
        `SELECT * FROM dingtalk_daily_records WHERE work_date IN (${allOverlapDates.map(() => '?').join(',')})`
      )
      .all(...allOverlapDates) as Record<string, any>[];
    for (const r of crossDtRows) {
      fullWeekDtByEngDate.set(`${Number(r.engineer_id)}|${r.work_date}`, r);
    }
  }
  const engHasMonthDtSet = new Set<string>();
  const overlapMonths = Array.from(new Set(allOverlapDates.map((d) => d.slice(0, 7))));
  if (overlapMonths.length > 0) {
    const engMonthRows = db
      .prepare(
        `SELECT DISTINCT engineer_id, month_code FROM dingtalk_daily_records
         WHERE month_code IN (${overlapMonths.map(() => '?').join(',')})`
      )
      .all(...overlapMonths) as { engineer_id: number; month_code: string }[];
    for (const em of engMonthRows) {
      engHasMonthDtSet.add(`${Number(em.engineer_id)}|${em.month_code}`);
    }
  }
  const computeWeeklyRatio = (eid: number, rowWeek: string, baseRatio: number): number => {
    if (baseRatio <= 0 || baseRatio >= 1) return baseRatio;
    const wkDays = getIsoWeekDays(rowWeek).slice(0, 5);
    let wkDtAll = 0;
    let wkDtInMonth = 0;
    let otherMonthCode = '';
    for (const dStr of wkDays) {
      const mStr = dStr.slice(0, 7);
      if (mStr !== monthCode && !otherMonthCode) otherMonthCode = mStr;
      const dRec = fullWeekDtByEngDate.get(`${eid}|${dStr}`);
      if (dRec) {
        const a = Number(dRec.actual_attend_hours || 0);
        wkDtAll += a;
        if (mStr === monthCode) wkDtInMonth += a;
      }
    }
    const bothMonthsSynced =
      Boolean(otherMonthCode) &&
      engHasMonthDtSet.has(`${eid}|${monthCode}`) &&
      engHasMonthDtSet.has(`${eid}|${otherMonthCode}`);
    return bothMonthsSynced && wkDtAll > 0 ? wkDtInMonth / wkDtAll : baseRatio;
  };

  const tsByEngDate = new Map<string, Record<string, any>[]>();
  const weeklyWeeksByEng = new Map<number, Set<string>>();
  const tsByEngWeek = new Map<string, Record<string, any>[]>();
  for (const t of tsRows) {
    const eid = Number(t.engineer_id);
    const cleanWd = String(t.work_date || '').trim();
    const isWeekly = String(t.report_cycle_type || '每日报工') === '每周报工';
    const wk = normalizeWeekCode(t.week_code || dateToWeekCode(cleanWd));
    if (isWeekly && wk) {
      if (!weeklyWeeksByEng.has(eid)) weeklyWeeksByEng.set(eid, new Set());
      weeklyWeeksByEng.get(eid)!.add(wk);
    }
    const wkKey = `${eid}|${wk}`;
    if (!tsByEngWeek.has(wkKey)) tsByEngWeek.set(wkKey, []);
    tsByEngWeek.get(wkKey)!.push(t);

    // 跨月每周报工若其填报日期落在邻月，则在目标月内归位到该周落在目标月的第一个工作日展示明细
    let displayWd = cleanWd;
    if (isWeekly && cleanWd.slice(0, 7) !== monthCode && wk) {
      const monthDay = getIsoWeekDays(wk).find((d) => d.slice(0, 7) === monthCode);
      if (monthDay) displayWd = monthDay;
    }
    if (displayWd.slice(0, 7) === monthCode) {
      const key = `${eid}|${displayWd}`;
      if (!tsByEngDate.has(key)) tsByEngDate.set(key, []);
      tsByEngDate.get(key)!.push(t);
      if (!datesByEng.has(eid)) datesByEng.set(eid, new Set());
      datesByEng.get(eid)!.add(displayWd);
    }
  }

  const recByEng = new Map<number, Record<string, any>>();
  for (const rc of recRows) {
    recByEng.set(Number(rc.engineer_id), rc);
  }

  const rows: DingtalkEngineerReconcile[] = [];

  for (const eng of engineers) {
    const eid = Number(eng.id);
    const dateSet = Array.from(datesByEng.get(eid) || []).sort();

    let dingtalkDays = 0;
    let dingtalkShouldHours = 0;
    let dingtalkActualHours = 0;
    let dingtalkOvertimeHours = 0;
    let dingtalkLeaveHours = 0;
    let sysTotalHours = 0;
    let sysProjectHours = 0;
    let sysInternalHours = 0;
    let sysPendingHours = 0;
    let sysOvertimeHours = 0;
    let anomalyDaysCount = 0;
    const anomalyTypeSet = new Set<string>();
    const dailyDetails: DingtalkDailyItem[] = [];

    const engWeeklyWeeks = weeklyWeeksByEng.get(eid) || new Set<string>();
    const checkedWeeklyAnomWeeks = new Set<string>();

    for (const wd of dateSet) {
      const dt = dtByEngDate.get(`${eid}|${wd}`);
      const dayTs = tsByEngDate.get(`${eid}|${wd}`) || [];
      const wdWeek = dateToWeekCode(wd);
      const isWeeklyWeek = Boolean(wdWeek && engWeeklyWeeks.has(wdWeek));

      const dtShould = dt ? Number(dt.should_attend_hours || 0) : 0;
      const dtActual = dt ? Number(dt.actual_attend_hours || 0) : 0;
      const dtOt = dt ? Number(dt.overtime_hours || 0) : 0;
      const dtLeave = dt ? Number(dt.leave_hours || 0) : 0;
      const dtTotal = Number((dtActual + dtOt).toFixed(2));

      if (dt) {
        dingtalkDays += 1;
        dingtalkShouldHours += dtShould;
        dingtalkActualHours += dtActual;
        dingtalkOvertimeHours += dtOt;
        dingtalkLeaveHours += dtLeave;
      }

      let daySysTotal = 0;
      let daySysProj = 0;
      let daySysInt = 0;
      let daySysPend = 0;
      let daySysOt = 0;
      const weekend = isWeekendDate(wd);

      for (const t of dayTs) {
        const isWeeklyRow = String(t.report_cycle_type || '每日报工') === '每周报工';
        const rowWeek = normalizeWeekCode(t.week_code || wdWeek);
        let ratio = 1;
        if (isWeeklyRow) {
          const baseRatio =
            overlappingWeekRatioMap.get(rowWeek) ?? getWeekMonthOverlapRatio(rowWeek, monthCode);
          ratio =
            baseRatio > 0
              ? computeWeeklyRatio(eid, rowWeek, baseRatio)
              : String(t.work_date || '').trim().slice(0, 7) === monthCode
              ? 1
              : 0;
        }
        const h = Number((Number(t.hours || 0) * ratio).toFixed(2));
        daySysTotal += h;
        if (t.work_category === '项目有效工时') {
          daySysProj += h;
        } else {
          daySysInt += h;
        }
        if (t.status === '待审') {
          daySysPend += h;
        }
        if (t.is_overtime === 1 || (!isWeeklyRow && weekend)) {
          daySysOt += h;
        }
      }

      daySysTotal = Number(daySysTotal.toFixed(2));
      daySysProj = Number(daySysProj.toFixed(2));
      daySysInt = Number(daySysInt.toFixed(2));
      daySysPend = Number(daySysPend.toFixed(2));
      daySysOt = Number(daySysOt.toFixed(2));

      sysTotalHours += daySysTotal;
      sysProjectHours += daySysProj;
      sysInternalHours += daySysInt;
      sysPendingHours += daySysPend;
      sysOvertimeHours += daySysOt;

      const dayDiff = Number((daySysTotal - dtTotal).toFixed(2));
      const dayAnomalies: string[] = [];

      if (isWeeklyWeek && wdWeek) {
        // 含「每周报工」的周次按整周维度核对，避免 Mon-Fri 日度误报漏报与周末加班误判
        if (!checkedWeeklyAnomWeeks.has(wdWeek)) {
          checkedWeeklyAnomWeeks.add(wdWeek);
          const wkDaysInMonth = getIsoWeekDays(wdWeek).filter((d) => d.slice(0, 7) === monthCode);
          let wkDtTotal = 0;
          let wkDtActual = 0;
          let wkDtLeave = 0;
          let wkDtOt = 0;
          for (const dStr of wkDaysInMonth) {
            const dRec = dtByEngDate.get(`${eid}|${dStr}`);
            if (dRec) {
              const a = Number(dRec.actual_attend_hours || 0);
              const o = Number(dRec.overtime_hours || 0);
              wkDtActual += a;
              wkDtOt += o;
              wkDtLeave += Number(dRec.leave_hours || 0);
              wkDtTotal += a + o;
            }
          }
          const wkTsList = tsByEngWeek.get(`${eid}|${wdWeek}`) || [];
          let wkSysTotal = 0;
          let wkSysOt = 0;
          for (const t of wkTsList) {
            const isWeeklyRow = String(t.report_cycle_type || '每日报工') === '每周报工';
            let ratio = String(t.work_date || '').trim().slice(0, 7) === monthCode ? 1 : 0;
            if (isWeeklyRow) {
              const baseRatio =
                overlappingWeekRatioMap.get(wdWeek) ?? getWeekMonthOverlapRatio(wdWeek, monthCode);
              if (baseRatio > 0) {
                ratio = computeWeeklyRatio(eid, wdWeek, baseRatio);
              }
            }
            const h = Number(t.hours || 0) * ratio;
            wkSysTotal += h;
            if (t.is_overtime === 1 || (!isWeeklyRow && isWeekendDate(String(t.work_date || '').trim()))) {
              wkSysOt += h;
            }
          }
          wkDtTotal = Number(wkDtTotal.toFixed(2));
          wkSysTotal = Number(wkSysTotal.toFixed(2));
          if (wkDtLeave > 0 && wkDtActual <= 0 && wkSysTotal > 0) {
            dayAnomalies.push('请假冲突');
          }
          if (wkDtTotal > 0 && wkSysTotal <= 0) {
            dayAnomalies.push('漏报');
          } else if (wkSysTotal > wkDtTotal + 0.5) {
            dayAnomalies.push('超报');
          } else if (wkDtTotal > 0 && wkSysTotal < wkDtTotal - 0.5) {
            dayAnomalies.push('漏报');
          }
          if (
            (wkSysOt > 0 && wkDtOt <= 0) ||
            (wkDtOt > 0.5 && wkSysOt <= 0) ||
            (wkSysOt > 0 && wkDtOt > 0 && Math.abs(wkSysOt - wkDtOt) > 0.5)
          ) {
            dayAnomalies.push('加班不一致');
          }
        }
      } else if (dt) {
        // 1. 请假冲突：钉钉全天请假但系统当日有报工
        if (dtLeave > 0 && dtActual <= 0 && daySysTotal > 0) {
          dayAnomalies.push('请假冲突');
        }
        // 2. 漏报 / 超报
        if (dtTotal > 0 && daySysTotal <= 0) {
          dayAnomalies.push('漏报');
        } else if (daySysTotal > dtTotal + 0.5) {
          dayAnomalies.push('超报');
        } else if (dtTotal > 0 && daySysTotal < dtTotal - 0.5) {
          dayAnomalies.push('漏报');
        }
        // 3. 加班不一致
        if (
          (daySysOt > 0 && dtOt <= 0) ||
          (dtOt > 0.5 && daySysOt <= 0) ||
          (daySysOt > 0 && dtOt > 0 && Math.abs(daySysOt - dtOt) > 0.5)
        ) {
          dayAnomalies.push('加班不一致');
        }
      } else if (daySysTotal > 0) {
        // 无钉钉打卡记录却有系统报工 -> 超报
        dayAnomalies.push('超报');
      }

      if (dayAnomalies.length > 0) {
        anomalyDaysCount += 1;
        dayAnomalies.forEach((a) => anomalyTypeSet.add(a));
      }

      dailyDetails.push({
        workDate: wd,
        isWeeklyWeek: Boolean(isWeeklyWeek),
        dingtalkShouldHours: dtShould,
        dingtalkActualHours: dtActual,
        dingtalkOvertimeHours: dtOt,
        dingtalkLeaveHours: dtLeave,
        dingtalkTotalHours: dtTotal,
        checkInTime: dt?.check_in_time || '',
        checkOutTime: dt?.check_out_time || '',
        attendanceStatus: dt?.attendance_status || (dt ? '正常' : '无打卡记录'),
        hasDingtalkRecord: Boolean(dt),
        sysTotalHours: daySysTotal,
        sysProjectHours: daySysProj,
        sysInternalHours: daySysInt,
        sysPendingHours: daySysPend,
        sysOvertimeHours: daySysOt,
        diffHours: dayDiff,
        anomalies: dayAnomalies,
      });
    }

    const dingtalkTotalHours = Number((dingtalkActualHours + dingtalkOvertimeHours).toFixed(2));
    sysTotalHours = Number(sysTotalHours.toFixed(2));
    const diffHours = Number((sysTotalHours - dingtalkTotalHours).toFixed(2));

    const rec = recByEng.get(eid);
    rows.push({
      engineerId: eid,
      engineerCode: eng.engineer_code,
      engineerName: eng.name,
      jobRole: eng.job_role,
      expLevel: eng.exp_level,
      resourceType: eng.resource_type,
      monthCode,
      dingtalkDays,
      dingtalkShouldHours: Number(dingtalkShouldHours.toFixed(2)),
      dingtalkActualHours: Number(dingtalkActualHours.toFixed(2)),
      dingtalkOvertimeHours: Number(dingtalkOvertimeHours.toFixed(2)),
      dingtalkLeaveHours: Number(dingtalkLeaveHours.toFixed(2)),
      dingtalkTotalHours,
      sysTotalHours,
      sysProjectHours: Number(sysProjectHours.toFixed(2)),
      sysInternalHours: Number(sysInternalHours.toFixed(2)),
      sysPendingHours: Number(sysPendingHours.toFixed(2)),
      sysOvertimeHours: Number(sysOvertimeHours.toFixed(2)),
      diffHours,
      anomalyDaysCount,
      anomalyTypes: Array.from(anomalyTypeSet),
      verifyStatus: (rec?.verify_status as any) || '待核对',
      verifyNote: rec?.verify_note || '',
      verifiedBy: rec?.verified_by || '',
      verifiedAt: rec?.verified_at || '',
      dailyDetails,
    });
  }

  const summary = {
    totalEngineers: rows.length,
    withDingtalkCount: rows.filter((r) => r.dingtalkDays > 0).length,
    anomalyEngineerCount: rows.filter((r) => r.anomalyTypes.length > 0).length,
    overReportCount: rows.filter((r) => r.anomalyTypes.includes('超报')).length,
    underReportCount: rows.filter((r) => r.anomalyTypes.includes('漏报')).length,
    leaveConflictCount: rows.filter((r) => r.anomalyTypes.includes('请假冲突')).length,
    overtimeMismatchCount: rows.filter((r) => r.anomalyTypes.includes('加班不一致')).length,
    verifiedCount: rows.filter((r) => r.verifyStatus === '已核实一致').length,
    dingtalkTotalHours: Number(
      rows.reduce((s, r) => s + r.dingtalkTotalHours, 0).toFixed(2)
    ),
    sysTotalHours: Number(rows.reduce((s, r) => s + r.sysTotalHours, 0).toFixed(2)),
  };

  return { monthCode, summary, rows };
}

// 1. 钉钉开放平台接入配置
dingtalkRouter.get(
  '/dingtalk/config',
  requireAuth,
  requireRoles('admin', 'hr'),
  (_req, res) => {
    const cfg = db
      .prepare(`SELECT * FROM dingtalk_config WHERE id = 1`)
      .get() as Record<string, any> | undefined;
    res.json({
      config: {
        appKey: cfg?.app_key || '',
        hasSecret: Boolean(cfg?.app_secret),
        appSecretMasked: cfg?.app_secret
          ? `${String(cfg.app_secret).slice(0, 4)}****${String(cfg.app_secret).slice(-3)}`
          : '',
        agentId: cfg?.agent_id || '',
        corpId: cfg?.corp_id || '',
        syncEnabled: cfg?.sync_enabled === 1,
        lastSyncAt: cfg?.last_sync_at || '',
        lastSyncStatus: cfg?.last_sync_status || '',
        updatedBy: cfg?.updated_by || '',
        updatedAt: cfg?.updated_at || '',
      },
    });
  }
);

dingtalkRouter.put(
  '/dingtalk/config',
  requireAuth,
  requireRoles('admin', 'hr'),
  (req, res) => {
    const { appKey, appSecret, agentId, corpId, syncEnabled } = req.body || {};
    const cur = db
      .prepare(`SELECT * FROM dingtalk_config WHERE id = 1`)
      .get() as Record<string, any> | undefined;
    const nextSecret =
      appSecret !== undefined && String(appSecret).trim() !== ''
        ? String(appSecret).trim()
        : cur?.app_secret || '';

    db.prepare(
      `INSERT INTO dingtalk_config (id, app_key, app_secret, agent_id, corp_id, sync_enabled, updated_by, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, datetime('now', 'localtime'))
       ON CONFLICT(id) DO UPDATE SET
         app_key = excluded.app_key,
         app_secret = excluded.app_secret,
         agent_id = excluded.agent_id,
         corp_id = excluded.corp_id,
         sync_enabled = excluded.sync_enabled,
         updated_by = excluded.updated_by,
         updated_at = datetime('now', 'localtime')`
    ).run(
      String(appKey ?? cur?.app_key ?? '').trim(),
      nextSecret,
      String(agentId ?? cur?.agent_id ?? '').trim(),
      String(corpId ?? cur?.corp_id ?? '').trim(),
      syncEnabled ? 1 : 0,
      req.user!.displayName
    );

    writeAuditLog({
      module: '钉钉考勤对接',
      action: '保存钉钉接口配置',
      detail: `更新钉钉开放平台配置（AppKey: ${String(appKey || '').trim() || '未填'}，自动同步：${syncEnabled ? '启用' : '停用'}）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

dingtalkRouter.post(
  '/dingtalk/sync',
  requireAuth,
  requireRoles('admin', 'hr'),
  async (req, res) => {
    const monthCode = String(req.body?.monthCode || getCurrentMonthCode()).trim();
    if (!isValidMonthCode(monthCode)) {
      res.status(400).json({ error: `无效月份格式：${monthCode}（应为 YYYY-MM）` });
      return;
    }
    const cfg = db
      .prepare(`SELECT * FROM dingtalk_config WHERE id = 1`)
      .get() as Record<string, any> | undefined;

    if (!cfg?.app_key || !cfg?.app_secret) {
      res.status(400).json({
        error:
          '尚未配置钉钉开放平台 AppKey / AppSecret，请先点击「钉钉接口配置」填写凭证，或直接使用「导入钉钉 CSV」核对',
      });
      return;
    }

    const now = getLocalDateTimeStr();
    try {
      const tokenUrl = `https://oapi.dingtalk.com/gettoken?appkey=${encodeURIComponent(
        cfg.app_key
      )}&appsecret=${encodeURIComponent(cfg.app_secret)}`;
      const resp = await fetch(tokenUrl, { signal: AbortSignal.timeout(6000) });
      const data = (await resp.json()) as { errcode?: number; errmsg?: string; access_token?: string };
      if (!data || data.errcode !== 0 || !data.access_token) {
        const errMsg = `钉钉鉴权失败：${data?.errmsg || `errcode=${data?.errcode}`}`;
        db.prepare(
          `UPDATE dingtalk_config SET last_sync_at = ?, last_sync_status = ? WHERE id = 1`
        ).run(now, errMsg);
        res.status(400).json({ error: errMsg });
        return;
      }

      const accessToken = data.access_token;
      const lockedEngSet = new Set<number>();
      for (const r of db
        .prepare(`SELECT engineer_id FROM attendance_snapshots WHERE month_code = ? AND is_latest = 1 AND is_settled = 1`)
        .all(monthCode) as { engineer_id: number }[]) {
        lockedEngSet.add(Number(r.engineer_id));
      }
      for (const r of db
        .prepare(`SELECT engineer_id FROM monthly_settlements WHERE month_code = ? AND is_confirmed = 1`)
        .all(monthCode) as { engineer_id: number }[]) {
        lockedEngSet.add(Number(r.engineer_id));
      }
      // 尝试按工程师档案 contact（11位手机号）匹配钉钉 userid 并拉取当月考勤明细
      let matchedUsers = 0;
      let pulledCount = 0;
      let syncNote = '';
      const engList = db
        .prepare(`SELECT id, name, contact FROM engineers WHERE contact != '' AND COALESCE(is_active, 1) = 1`)
        .all() as { id: number; name: string; contact: string }[];
      const userIdMap = new Map<string, number>();

      for (const eng of engList) {
        const mobile = String(eng.contact || '').replace(/\D/g, '');
        if (mobile.length !== 11) continue;
        try {
          const uResp = await fetch(
            `https://oapi.dingtalk.com/topapi/v2/user/getbymobile?access_token=${encodeURIComponent(accessToken)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ mobile }),
              signal: AbortSignal.timeout(5000),
            }
          );
          const uData = (await uResp.json()) as { errcode?: number; result?: { userid?: string } };
          if (uData?.errcode === 0 && uData?.result?.userid) {
            userIdMap.set(uData.result.userid, eng.id);
            matchedUsers++;
          }
        } catch {
          // 忽略单人手机号查询异常
        }
      }

      if (userIdMap.size > 0 && isValidMonthCode(monthCode)) {
        const [yr, mo] = monthCode.split('-').map(Number);
        const lastDay = new Date(yr, mo, 0).getDate();
        const userIds = Array.from(userIdMap.keys());
        const upsertApiStmt = db.prepare(
          `INSERT INTO dingtalk_daily_records
            (engineer_id, month_code, work_date, dingtalk_user_id, should_attend_hours, actual_attend_hours, overtime_hours, leave_hours,
             check_in_time, check_out_time, attendance_status, import_source, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '钉钉API自动同步', ?, datetime('now', 'localtime'))
           ON CONFLICT(engineer_id, work_date) DO UPDATE SET
             month_code = excluded.month_code,
             dingtalk_user_id = excluded.dingtalk_user_id,
             should_attend_hours = excluded.should_attend_hours,
             actual_attend_hours = excluded.actual_attend_hours,
             overtime_hours = excluded.overtime_hours,
             leave_hours = excluded.leave_hours,
             check_in_time = excluded.check_in_time,
             check_out_time = excluded.check_out_time,
             attendance_status = excluded.attendance_status,
             import_source = excluded.import_source,
             updated_by = excluded.updated_by,
             updated_at = datetime('now', 'localtime')`
        );

        // 钉钉 attendance/list 单次跨度最多 7 天、每次最多 50 个 userid，需按 hasMore 分页拉全量
        for (let startDay = 1; startDay <= lastDay; startDay += 7) {
          const endDay = Math.min(lastDay, startDay + 6);
          const fromStr = `${monthCode}-${String(startDay).padStart(2, '0')} 00:00:00`;
          const toStr = `${monthCode}-${String(endDay).padStart(2, '0')} 23:59:59`;
          for (let uOff = 0; uOff < userIds.length; uOff += 50) {
            const batchUserIds = userIds.slice(uOff, uOff + 50);
            const grouped = new Map<
              string,
              {
                on?: string;
                off?: string;
                onMs?: number;
                offMs?: number;
                hasLeaveApproval: boolean;
                timeResults: string[];
              }
            >();
            try {
              let offset = 0;
              const pageLimit = 50;
              while (offset < 5000) {
                const attResp = await fetch(
                  `https://oapi.dingtalk.com/attendance/list?access_token=${encodeURIComponent(accessToken)}`,
                  {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      workDateFrom: fromStr,
                      workDateTo: toStr,
                      userIdList: batchUserIds,
                      offset,
                      limit: pageLimit,
                    }),
                    signal: AbortSignal.timeout(8000),
                  }
                );
                const attData = (await attResp.json()) as {
                  errcode?: number;
                  errmsg?: string;
                  hasMore?: boolean;
                  recordresult?: any[];
                };
                if (attData?.errcode !== 0) {
                  syncNote = `（考勤明细权限未开通或返回：${attData?.errmsg || attData?.errcode}）`;
                  break;
                }
                const pageRecs = attData.recordresult || [];
                for (const rec of pageRecs) {
                  const uid = String(rec.userId || '');
                  const wdMs = Number(rec.workDate || 0);
                  if (!uid || !wdMs) continue;
                  const wd = getLocalDateStr(new Date(wdMs));
                  const key = `${uid}|${wd}`;
                  const cur = grouped.get(key) || {
                    hasLeaveApproval: false,
                    timeResults: [],
                  };
                  const tr = String(rec.timeResult || '').trim();
                  const srcType = String(rec.sourceType || '').trim();
                  if (tr) cur.timeResults.push(tr);
                  if (
                    /请假|休假|调休|年假|病假|事假|Leave/i.test(tr) ||
                    (srcType === 'APPROVE' && tr !== 'Normal' && tr !== '正常' && !rec.userCheckTime)
                  ) {
                    cur.hasLeaveApproval = true;
                  }
                  const checkMs = rec.userCheckTime ? Number(rec.userCheckTime) : 0;
                  if (checkMs > 0) {
                    const checkStr = getLocalDateTimeStr(new Date(checkMs)).slice(11, 16);
                    if (rec.checkType === 'OnDuty' && (!cur.onMs || checkMs < cur.onMs)) {
                      cur.on = checkStr;
                      cur.onMs = checkMs;
                    }
                    if (rec.checkType === 'OffDuty' && (!cur.offMs || checkMs > cur.offMs)) {
                      cur.off = checkStr;
                      cur.offMs = checkMs;
                    }
                  }
                  grouped.set(key, cur);
                }
                if (!attData.hasMore || pageRecs.length === 0) break;
                offset += pageLimit;
              }
              if (syncNote) break;
              for (const [k, val] of grouped.entries()) {
                const [uid, wd] = k.split('|');
                const engId = userIdMap.get(uid);
                if (!engId) continue;
                const [y, m, d] = wd.split('-').map(Number);
                const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
                const isWeekend = dow === 0 || dow === 6;
                const shouldAttendH = isWeekend ? 0 : 8;

                let actualH = 0;
                let leaveH = 0;
                let overtimeH = 0;
                const abnormalResult = val.timeResults.find(
                  (r) => r && r !== 'Normal' && r !== '正常' && r !== 'NotSigned'
                );
                let attStatus = abnormalResult || (isWeekend ? '加班打卡' : '正常');

                if (val.onMs && val.offMs && val.offMs > val.onMs) {
                  const spanH = (val.offMs - val.onMs) / 3600000;
                  const workedH = Number(Math.min(16, Math.max(0, spanH > 5 ? spanH - 1 : spanH)).toFixed(2));
                  if (isWeekend) {
                    actualH = 0;
                    overtimeH = workedH;
                  } else {
                    actualH = Math.min(shouldAttendH, workedH);
                    if (val.hasLeaveApproval && workedH < shouldAttendH) {
                      leaveH = Number(Math.max(0, shouldAttendH - workedH).toFixed(2));
                      attStatus = '半天请假';
                    }
                    if (workedH > shouldAttendH) {
                      overtimeH = Number((workedH - shouldAttendH).toFixed(2));
                    }
                  }
                } else if (val.on || val.off) {
                  if (val.hasLeaveApproval && !isWeekend) {
                    actualH = 4;
                    leaveH = 4;
                    attStatus = '半天请假(单边打卡)';
                  } else {
                    actualH = 0;
                    attStatus = '缺卡待核实';
                  }
                } else if (val.hasLeaveApproval && !isWeekend) {
                  actualH = 0;
                  leaveH = shouldAttendH;
                  attStatus = '请假';
                } else if (!isWeekend && val.timeResults.includes('NotSigned')) {
                  actualH = 0;
                  leaveH = 0;
                  attStatus = '缺卡/旷工';
                }

                if (wd.slice(0, 7) !== monthCode || lockedEngSet.has(engId)) {
                  continue;
                }
                upsertApiStmt.run(
                  engId,
                  wd.slice(0, 7),
                  wd,
                  uid,
                  shouldAttendH,
                  actualH,
                  overtimeH,
                  leaveH,
                  val.on || '',
                  val.off || '',
                  attStatus,
                  req.user!.displayName
                );
                pulledCount++;
              }
            } catch {
              syncNote = '（考勤明细接口调用超时）';
              break;
            }
          }
          if (syncNote) break;
        }
      }

      if (syncNote) {
        const partialErr =
          pulledCount > 0
            ? `部分同步中断：已写入 ${pulledCount} 条 ${monthCode} 记录，但后续批次失败${syncNote}`
            : `部分同步中断：${monthCode} 考勤明细拉取失败${syncNote}`;
        db.prepare(
          `UPDATE dingtalk_config SET last_sync_at = ?, last_sync_status = ? WHERE id = 1`
        ).run(now, partialErr);
        writeAuditLog({
          module: '钉钉考勤对接',
          action: '触发钉钉同步检测',
          targetCode: monthCode,
          detail: partialErr,
          operatorName: req.user!.displayName,
          operatorRole: req.user!.role,
        });
        res.status(400).json({ error: partialErr, matchedUsers, pulledCount, partial: true });
        return;
      }

      const okMsg =
        pulledCount > 0
          ? `同步成功：已匹配 ${matchedUsers} 人并更新 ${pulledCount} 条 ${monthCode} 钉钉打卡记录`
          : `Token 鉴权成功（${monthCode} 接口连通正常，匹配通讯录 ${matchedUsers} 人）`;
      db.prepare(
        `UPDATE dingtalk_config SET last_sync_at = ?, last_sync_status = ? WHERE id = 1`
      ).run(now, okMsg);
      writeAuditLog({
        module: '钉钉考勤对接',
        action: '触发钉钉同步检测',
        targetCode: monthCode,
        detail: okMsg,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      res.json({ ok: true, message: okMsg, matchedUsers, pulledCount });
    } catch (err: any) {
      const errMsg = `钉钉接口请求异常：${err?.message || '网络不可达'}`;
      db.prepare(
        `UPDATE dingtalk_config SET last_sync_at = ?, last_sync_status = ? WHERE id = 1`
      ).run(now, errMsg);
      res.status(400).json({ error: errMsg });
    }
  }
);

// 2. 下载钉钉每日考勤导入模板 & 导入 CSV
dingtalkRouter.get(
  '/dingtalk/template.csv',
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
    const lines = [
      '工号(工程师编号),姓名,日期(YYYY-MM-DD),应出勤工时,实际出勤工时,加班工时,请假工时,上班打卡,下班打卡,考勤状态',
    ];
    const sampleDate = reqMonth && reqMonth !== getCurrentMonthCode() ? `${reqMonth}-01` : getLocalDateStr();
    for (const eng of engineers) {
      lines.push(
        [eng.engineer_code, eng.name, sampleDate, 8, 8, 0, 0, '09:00', '18:00', '正常']
          .map(escapeCsvCell)
          .join(',')
      );
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="dingtalk_attendance_template.csv"'
    );
    res.send('\uFEFF' + lines.join('\r\n'));
  }
);

dingtalkRouter.post(
  '/dingtalk/import-csv',
  requireAuth,
  requireRoles('admin', 'hr'),
  (req, res) => {
    const { csvText, monthCode } = req.body || {};
    if (!csvText || typeof csvText !== 'string') {
      res.status(400).json({ error: '请上传或粘贴钉钉考勤 CSV 内容' });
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
      res.status(400).json({ error: 'CSV 至少包含表头和一条考勤数据行' });
      return;
    }

    const headers = parseCsvRow(lines[0]).map((h) => h.replace(/\*/g, '').trim());
    const usedCols: number[] = [];
    const findCol = (aliases: string[], fallbackIdx: number): number => {
      for (const a of aliases) {
        const idx = headers.findIndex((h, i) => !usedCols.includes(i) && h.includes(a));
        if (idx >= 0) {
          usedCols.push(idx);
          return idx;
        }
      }
      if (!usedCols.includes(fallbackIdx)) usedCols.push(fallbackIdx);
      return fallbackIdx;
    };

    const colCode = findCol(['工号', '工程师编号', '员工编号', '编号'], 0);
    const colName = findCol(['姓名', '员工姓名'], 1);
    const colDate = findCol(['日期', '考勤日期', '工作日'], 2);
    const colShould = findCol(['应出勤', '标准工时'], 3);
    const colActual = findCol(['实际出勤', '工作时长', '出勤工时', '出勤时长'], 4);
    const colOt = findCol(['加班工时', '加班时长', '加班'], 5);
    const colLeave = findCol(['请假工时', '请假时长', '请假'], 6);
    const colIn = findCol(['上班打卡', '上班时间', '签到'], 7);
    const colOut = findCol(['下班打卡', '下班时间', '签退'], 8);
    const colStatus = findCol(['考勤状态', '打卡结果', '状态'], 9);

    const allEngineers = db
      .prepare(`SELECT id, engineer_code, name FROM engineers`)
      .all() as { id: number; engineer_code: string; name: string }[];
    const byCode = new Map(allEngineers.map((e) => [e.engineer_code.trim(), e]));
    const byNameMap = new Map<string, { id: number; engineer_code: string; name: string }[]>();
    for (const e of allEngineers) {
      const n = e.name.trim();
      if (!byNameMap.has(n)) byNameMap.set(n, []);
      byNameMap.get(n)!.push(e);
    }

    let imported = 0;
    let updated = 0;
    const errors: string[] = [];
    const seenKeys = new Set<string>();
    const settledMonths = new Set(
      (
        db.prepare(`SELECT DISTINCT month_code FROM attendance_snapshots WHERE is_settled = 1 AND is_latest = 1`).all() as {
          month_code: string;
        }[]
      ).map((r) => r.month_code)
    );
    const checkSettledEngStmt = db.prepare(
      `SELECT 1 FROM attendance_snapshots WHERE engineer_id = ? AND month_code = ? AND is_latest = 1 AND is_settled = 1 LIMIT 1`
    );
    const checkConfirmedSettlementStmt = db.prepare(
      `SELECT 1 FROM monthly_settlements WHERE engineer_id = ? AND month_code = ? AND is_confirmed = 1 LIMIT 1`
    );

    const checkExistStmt = db.prepare(
      `SELECT id FROM dingtalk_daily_records WHERE engineer_id = ? AND work_date = ?`
    );
    const upsertStmt = db.prepare(
      `INSERT INTO dingtalk_daily_records
        (engineer_id, month_code, work_date, should_attend_hours, actual_attend_hours, overtime_hours, leave_hours,
         check_in_time, check_out_time, attendance_status, import_source, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '钉钉CSV导入', ?, datetime('now', 'localtime'))
       ON CONFLICT(engineer_id, work_date) DO UPDATE SET
         month_code = excluded.month_code,
         should_attend_hours = excluded.should_attend_hours,
         actual_attend_hours = excluded.actual_attend_hours,
         overtime_hours = excluded.overtime_hours,
         leave_hours = excluded.leave_hours,
         check_in_time = excluded.check_in_time,
         check_out_time = excluded.check_out_time,
         attendance_status = excluded.attendance_status,
         import_source = excluded.import_source,
         updated_by = excluded.updated_by,
         updated_at = datetime('now', 'localtime')`
    );

    try {
      db.exec('BEGIN');
      for (let i = 1; i < lines.length; i++) {
        const cols = parseCsvRow(lines[i]);
        const engCode = (cols[colCode] || '').trim();
        const engName = (cols[colName] || '').trim();
        let eng = engCode ? byCode.get(engCode) : undefined;
        if (!eng && engName) {
          const candidates = byNameMap.get(engName) || [];
          if (candidates.length > 1) {
            errors.push(`第 ${i + 1} 行：姓名「${engName}」存在多名同名工程师，请补充工号(engineer_code)后重新导入`);
            continue;
          }
          eng = candidates[0];
        }
        if (!eng) {
          errors.push(`第 ${i + 1} 行：未匹配到工程师（工号「${engCode}」/ 姓名「${engName}」）`);
          continue;
        }
        const workDate = normalizeWorkDate(cols[colDate] || '', monthCode);
        if (!workDate) {
          errors.push(`第 ${i + 1} 行：日期格式无效（${cols[colDate] || ''}）`);
          continue;
        }
        const rowMonth = toMonthCode(workDate);
        if (selectedMonth && rowMonth !== selectedMonth) {
          errors.push(`第 ${i + 1} 行：日期 ${workDate} 属于 ${rowMonth}，与当前选定月份 ${selectedMonth} 不一致`);
          continue;
        }
        const dupKey = `${eng.id}:${workDate}`;
        if (seenKeys.has(dupKey)) {
          errors.push(`第 ${i + 1} 行：工程师「${eng.name}」在 ${workDate} 存在重复记录`);
          continue;
        }
        seenKeys.add(dupKey);
        if (
          (settledMonths.has(rowMonth) && checkSettledEngStmt.get(eng.id, rowMonth)) ||
          Boolean(checkConfirmedSettlementStmt.get(eng.id, rowMonth))
        ) {
          errors.push(`第 ${i + 1} 行：${rowMonth} 考勤快照或月度结算已锁定归档，禁止导入覆盖`);
          continue;
        }
        const shouldRaw = (cols[colShould] ?? '').trim();
        const actualRaw = (cols[colActual] ?? '').trim();
        const otRaw = (cols[colOt] ?? '').trim();
        const leaveRaw = (cols[colLeave] ?? '').trim();
        if (shouldRaw === '' || actualRaw === '') {
          errors.push(`第 ${i + 1} 行：应出勤工时与实际出勤工时不能为空`);
          continue;
        }
        const shouldH = Number(shouldRaw);
        const actualH = Number(actualRaw);
        const otH = otRaw === '' ? 0 : Number(otRaw);
        const leaveH = leaveRaw === '' ? 0 : Number(leaveRaw);
        if (
          !Number.isFinite(shouldH) ||
          shouldH < 0 ||
          shouldH > 24 ||
          !Number.isFinite(actualH) ||
          actualH < 0 ||
          actualH > 24 ||
          !Number.isFinite(otH) ||
          otH < 0 ||
          otH > 24 ||
          !Number.isFinite(leaveH) ||
          leaveH < 0 ||
          leaveH > 24 ||
          actualH + otH + leaveH > 24
        ) {
          errors.push(`第 ${i + 1} 行：工时数值无效（各项须为 0~24 且单日出勤+加班+请假合计不可超过 24h）`);
          continue;
        }
        const checkIn = (cols[colIn] || '').trim();
        const checkOut = (cols[colOut] || '').trim();
        const statusStr = (cols[colStatus] || '').trim() || (leaveH > 0 && actualH <= 0 ? '请假' : '正常');

        const existed = checkExistStmt.get(eng.id, workDate);
        upsertStmt.run(
          eng.id,
          rowMonth,
          workDate,
          shouldH,
          actualH,
          otH,
          leaveH,
          checkIn,
          checkOut,
          statusStr,
          req.user!.displayName
        );
        if (existed) updated++;
        else imported++;
      }

      writeAuditLog({
        module: '钉钉考勤对接',
        action: '导入钉钉考勤CSV',
        targetCode: monthCode || '',
        detail: `导入钉钉每日考勤：新增 ${imported} 条，更新 ${updated} 条${errors.length > 0 ? `，异常跳过 ${errors.length} 行` : ''}`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      db.exec('COMMIT');
      res.json({ imported, updated, total: imported + updated, errors });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '钉钉 CSV 导入失败' });
    }
  }
);

// 3. 钉钉考勤 vs 系统报工 核对总览（含逐日明细）
dingtalkRouter.get(
  '/dingtalk/reconcile',
  requireAuth,
  requireRoles('admin', 'hr', 'pm', 'engineer'),
  (req, res) => {
  const user = req.user!;
  const monthCode = String(req.query.monthCode || getCurrentMonthCode()).trim();
  if (!isValidMonthCode(monthCode)) {
    res.status(400).json({ error: `无效月份格式：${monthCode}（应为 YYYY-MM）` });
    return;
  }
  const onlyAnomaly = req.query.onlyAnomaly === '1';

  const engFilter = user.role === 'engineer' ? user.engineerId || -1 : null;
  const pmFilter = user.role === 'pm' ? user.userId : null;
  const pmOwnEngId = user.role === 'pm' ? user.engineerId || null : null;
  const result = buildDingtalkReconciliation(monthCode, engFilter, pmFilter, pmOwnEngId);
  const filteredRows = onlyAnomaly
    ? result.rows.filter((r) => r.anomalyTypes.length > 0)
    : result.rows;

  res.json({
    monthCode: result.monthCode,
    summary: result.summary,
    rows: filteredRows,
  });
});

// 4. 标记人工核实状态
dingtalkRouter.patch(
  '/dingtalk/reconcile/:engineerId',
  requireAuth,
  requireRoles('admin', 'hr'),
  (req, res) => {
    const engineerId = Number(req.params.engineerId);
    if (req.user!.role !== 'admin' && req.user!.engineerId && engineerId === Number(req.user!.engineerId)) {
      res.status(403).json({
        error: '权限不足：非管理员不可自行核实本人的钉钉考勤异常，请由其他 HR 或系统管理员处理',
      });
      return;
    }
    const { monthCode, verifyStatus, verifyNote } = req.body || {};
    const cleanMonth = String(monthCode || '').trim();
    if (!isValidMonthCode(cleanMonth) || !['待核对', '已核实一致', '异常待跟进'].includes(verifyStatus)) {
      res.status(400).json({ error: '请提供有效的月份（YYYY-MM）与核对状态（待核对 / 已核实一致 / 异常待跟进）' });
      return;
    }
    const eng = db
      .prepare(`SELECT id, name FROM engineers WHERE id = ?`)
      .get(engineerId) as { id: number; name: string } | undefined;
    if (!eng) {
      res.status(404).json({ error: '工程师不存在' });
      return;
    }

    const now = getLocalDateTimeStr();
    db.prepare(
      `INSERT INTO dingtalk_reconciliations
        (engineer_id, month_code, verify_status, verify_note, verified_by, verified_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(engineer_id, month_code) DO UPDATE SET
         verify_status = excluded.verify_status,
         verify_note = excluded.verify_note,
         verified_by = excluded.verified_by,
         verified_at = excluded.verified_at`
    ).run(
      engineerId,
      cleanMonth,
      verifyStatus,
      String(verifyNote || '').trim(),
      req.user!.displayName,
      now
    );

    writeAuditLog({
      module: '钉钉考勤对接',
      action: '标记核对状态',
      targetCode: cleanMonth,
      detail: `将 ${eng.name}（${cleanMonth}）钉钉核对状态标记为「${verifyStatus}」${verifyNote ? `，备注：${verifyNote}` : ''}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

// 5. 一键将钉钉月度汇总同步写入「月度考勤快照台账」
dingtalkRouter.post(
  '/dingtalk/sync-to-snapshots',
  requireAuth,
  requireRoles('admin', 'hr'),
  (req, res) => {
    const monthCode = String(req.body?.monthCode || '').trim();
    if (!isValidMonthCode(monthCode)) {
      res.status(400).json({ error: '请指定有效的同步月份（如 2026-12）' });
      return;
    }

    const aggRows = db
      .prepare(
        `SELECT engineer_id,
                COALESCE(SUM(should_attend_hours), 0) as should_h,
                COALESCE(SUM(actual_attend_hours), 0) + COALESCE(SUM(overtime_hours), 0) as actual_h,
                COALESCE(SUM(leave_hours), 0) as leave_h
         FROM dingtalk_daily_records
         WHERE month_code = ?
         GROUP BY engineer_id`
      )
      .all(monthCode) as {
      engineer_id: number;
      should_h: number;
      actual_h: number;
      leave_h: number;
    }[];

    if (aggRows.length === 0) {
      res.status(400).json({ error: `${monthCode} 暂无钉钉考勤记录，请先导入钉钉 CSV` });
      return;
    }

    const confirmedSet = new Set<number>(
      (
        db
          .prepare(`SELECT engineer_id FROM monthly_settlements WHERE month_code = ? AND is_confirmed = 1`)
          .all(monthCode) as { engineer_id: number }[]
      ).map((x) => Number(x.engineer_id))
    );

    let synced = 0;
    let skippedSettled = 0;

    try {
      db.exec('BEGIN');
      for (const r of aggRows) {
        const shouldH = Number(Number(r.should_h).toFixed(2));
        const actualH = Number(Number(r.actual_h).toFixed(2));
        const leaveH = Number(Number(r.leave_h).toFixed(2));
        // 钉钉每日 actual_attend_hours + overtime_hours 已含出勤与加班净工时，不再重复扣减 leaveH
        const availH = Number(Math.max(0, actualH).toFixed(2));

        const existing = db
          .prepare(
            `SELECT * FROM attendance_snapshots WHERE engineer_id = ? AND month_code = ? AND is_latest = 1`
          )
          .get(r.engineer_id, monthCode) as Record<string, any> | undefined;

        if ((existing && existing.is_settled) || confirmedSet.has(r.engineer_id)) {
          skippedSettled++;
          continue;
        }

        if (existing) {
          db.prepare(
            `UPDATE attendance_snapshots
             SET should_attend_hours = ?, actual_attend_hours = ?, leave_hours = ?, available_cost_hours = ?,
                 import_source = '钉钉考勤核对同步', checker_name = ?, updated_by = ?
             WHERE id = ?`
          ).run(
            shouldH,
            actualH,
            leaveH,
            availH,
            req.user!.displayName,
            req.user!.displayName,
            existing.id
          );
          db.prepare(
            `UPDATE monthly_settlements SET snapshot_id = NULL WHERE engineer_id = ? AND month_code = ? AND is_confirmed = 0`
          ).run(r.engineer_id, monthCode);
        } else {
          const snapCode = nextCode('ATT', 'attendance_snapshots', 'snapshot_code');
          db.prepare(
            `INSERT INTO attendance_snapshots
              (snapshot_code, engineer_id, month_code, version_no, version_label, is_latest,
               should_attend_hours, actual_attend_hours, leave_hours, available_cost_hours,
               import_source, checker_name, is_settled, updated_by)
             VALUES (?, ?, ?, 1, '正式版', 1, ?, ?, ?, ?, '钉钉考勤核对同步', ?, 0, ?)`
          ).run(
            snapCode,
            r.engineer_id,
            monthCode,
            shouldH,
            actualH,
            leaveH,
            availH,
            req.user!.displayName,
            req.user!.displayName
          );
        }
        synced++;
      }

      writeAuditLog({
        module: '钉钉考勤对接',
        action: '同步钉钉至考勤快照',
        targetCode: monthCode,
        detail: `将 ${monthCode} 钉钉月度汇总同步至考勤快照：写入/更新 ${synced} 条，跳过已锁定 ${skippedSettled} 条`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      db.exec('COMMIT');
      res.json({ synced, skippedSettled });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '同步考勤快照失败' });
    }
  }
);

// 6. 导出钉钉考勤核对差异 CSV (UTF-8 BOM)
dingtalkRouter.get(
  '/exports/dingtalk-reconcile',
  requireAuth,
  requireRoles('admin', 'hr', 'pm'),
  (req, res) => {
    const monthCode = String(req.query.monthCode || getCurrentMonthCode()).trim();
    if (!isValidMonthCode(monthCode)) {
      res.status(400).json({ error: `无效月份格式：${monthCode}（应为 YYYY-MM）` });
      return;
    }
    const onlyAnomaly = req.query.onlyAnomaly === '1';
    const pmFilter = req.user!.role === 'pm' ? req.user!.userId : null;
    const pmOwnEngId = req.user!.role === 'pm' ? req.user!.engineerId || null : null;
    const result = buildDingtalkReconciliation(monthCode, null, pmFilter, pmOwnEngId);
    const exportRows = onlyAnomaly
      ? result.rows.filter((r) => r.anomalyTypes.length > 0)
      : result.rows;

    const headers = [
      '月份',
      '工程师编号',
      '姓名',
      '岗位',
      '等级',
      '钉钉记录天数',
      '钉钉出勤(h)',
      '钉钉加班(h)',
      '钉钉请假(h)',
      '钉钉合计(h)',
      '系统总报工(h)',
      '项目有效工时(h)',
      '待审工时(h)',
      '月度差异(系统-钉钉)',
      '异常天数',
      '异常类型',
      '核对状态',
      '核对备注',
    ];

    const lines = [headers.map(csvCell).join(',')];
    for (const r of exportRows) {
      lines.push(
        [
          r.monthCode,
          r.engineerCode,
          r.engineerName,
          r.jobRole,
          r.expLevel,
          r.dingtalkDays,
          r.dingtalkActualHours,
          r.dingtalkOvertimeHours,
          r.dingtalkLeaveHours,
          r.dingtalkTotalHours,
          r.sysTotalHours,
          r.sysProjectHours,
          r.sysPendingHours,
          r.diffHours,
          r.anomalyDaysCount,
          r.anomalyTypes.join('、') || '无异常',
          r.verifyStatus,
          r.verifyNote || '',
        ]
          .map(csvCell)
          .join(',')
      );
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="dingtalk_reconcile_${monthCode}.csv"`
    );
    res.send('\uFEFF' + lines.join('\r\n'));
  }
);
