import { db } from './db.js';
import {
  extractDispatchMonths,
  getLockedMonthForEngineerMonths,
  getTimesheetAffectedMonths,
  isValidWeekCode,
  normalizeWeekCode,
  syncEngineerWeekOverDispatchStatus,
} from './helpers.js';
import { getLocalDateTimeStr } from '../src/shared/domain.js';

export interface AffectedEngineerWeek {
  engineerId: number;
  weekCode: string;
}

export interface SettleOrRevokeDispatchesOptions {
  projectId: number;
  engineerId?: number;
  operatorName: string;
  operatorRole: string;
  nowDateTime?: string;
  /**
   * 锁月待审报工策略：
   * - 'throw': 命中已锁月份待审报工时直接抛错中止（用于项目中止/主计划中止）
   * - 'skip': 跳过已锁月份待审报工，仅自动驳回未锁月份待审报工（用于成员退组/Core借用归还）
   * - 'none': 不处理待审报工（项目归档前置校验已拦截全部待审）
   */
  lockedPendingPolicy: 'throw' | 'skip' | 'none';
  lockedPendingErrorMessage?: string;
  rejectPendingReason?: string;
  settleCoordNotePrefix: string;
  settleRevisionReason?: string;
  revokeCoordNote: string;
  revokeRevisionReason?: string;
  autoSettledRevokeNote?: string;
  markAbnormalRevision?: boolean;
  appendArchiveCoordNote?: boolean;
  includeAlreadyAutoSettled?: boolean;
  onlyApprovedTimesheets?: boolean;
  /**
   * 针对已自动收口（is_auto_settled = 1）派工单，是否保留人工驳回报工单对应工时上限：
   * - true（默认，成员退组 / Core 借用归还）：项目仍在进行中，人工驳回单可能被重批，保留原上限防止误撤。
   * - false（项目中止 / 主计划中止 / 项目归档）：项目已进入终态，历史驳回单不可再重批，仅按剩余有效工时收口/撤销，防止永久泄漏周配额或虚增归档派工统计。
   */
  preserveManualRejections?: boolean;
}

export interface SettleOrRevokeDispatchesResult {
  affectedPairs: AffectedEngineerWeek[];
  revokedDispatches: number;
  settledDispatches: number;
  rejectedPendingTimesheets: number;
}

/**
 * 统一的派工自动收口/撤销与待审报工自动驳回内核（须在事务内调用）：
 * 统一覆盖「项目中止」「主计划中止」「成员退组」「Core 借用归还」「项目归档」五大高风险生命周期场景，
 * 保证锁月保护、按场景配置手动驳回单保留策略（退组/归还保留待重批上限，项目终止释放配额）、week_code 规范化与审批留痕完全一致。
 */
export function settleOrRevokeDispatchesInTx(
  opts: SettleOrRevokeDispatchesOptions
): SettleOrRevokeDispatchesResult {
  const nowStr = opts.nowDateTime || getLocalDateTimeStr();
  const hasEngineerFilter =
    opts.engineerId !== undefined && Number.isFinite(Number(opts.engineerId)) && Number(opts.engineerId) > 0;
  const targetEngineerId = hasEngineerFilter ? Number(opts.engineerId) : null;

  let rejectedPendingTimesheets = 0;

  if (opts.lockedPendingPolicy !== 'none') {
    const pendingTs = (
      targetEngineerId !== null
        ? db
            .prepare(
              `SELECT id, engineer_id, work_date, report_cycle_type, week_code
               FROM timesheets
               WHERE project_id = ? AND engineer_id = ? AND status = '待审'`
            )
            .all(opts.projectId, targetEngineerId)
        : db
            .prepare(
              `SELECT id, engineer_id, work_date, report_cycle_type, week_code
               FROM timesheets
               WHERE project_id = ? AND status = '待审'`
            )
            .all(opts.projectId)
    ) as {
      id: number;
      engineer_id: number;
      work_date: string;
      report_cycle_type?: string;
      week_code?: string;
    }[];

    if (opts.lockedPendingPolicy === 'throw') {
      for (const pts of pendingTs) {
        const tsMonths = getTimesheetAffectedMonths(pts.work_date, pts.report_cycle_type, pts.week_code);
        if (getLockedMonthForEngineerMonths(pts.engineer_id, tsMonths, opts.operatorRole)) {
          throw new Error(
            opts.lockedPendingErrorMessage ||
              '该项目存在涉及已锁月份的待审批报工单，请先审批或驳回后再执行操作'
          );
        }
      }
    }

    const rejectStmt = db.prepare(
      `UPDATE timesheets SET status = '驳回', approver_name = ?, approved_at = ?, reject_reason = ? WHERE id = ?`
    );
    for (const pts of pendingTs) {
      if (opts.lockedPendingPolicy === 'skip') {
        const tsMonths = getTimesheetAffectedMonths(pts.work_date, pts.report_cycle_type, pts.week_code);
        if (getLockedMonthForEngineerMonths(pts.engineer_id, tsMonths, opts.operatorRole)) {
          continue;
        }
      }
      rejectStmt.run(
        opts.operatorName,
        nowStr,
        opts.rejectPendingReason || '系统生命周期变更自动驳回待审报工',
        pts.id
      );
      rejectedPendingTimesheets++;
    }
  }

  const allNonRevokedDispatches = (
    targetEngineerId !== null
      ? db
          .prepare(
            `SELECT id, engineer_id, week_code, dispatch_hours, dispatch_status, is_auto_settled,
                    dispatch_dates, plan_start_date, due_date
             FROM dispatches
             WHERE project_id = ? AND engineer_id = ? AND dispatch_status != '已撤销'`
          )
          .all(opts.projectId, targetEngineerId)
      : db
          .prepare(
            `SELECT id, engineer_id, week_code, dispatch_hours, dispatch_status, is_auto_settled,
                    dispatch_dates, plan_start_date, due_date
             FROM dispatches
             WHERE project_id = ? AND dispatch_status != '已撤销'`
          )
          .all(opts.projectId)
  ) as Record<string, any>[];

  const affectedMap = new Map<string, AffectedEngineerWeek>();
  const recordAffected = (engId: number, rawWeek: string) => {
    const normWeek = normalizeWeekCode(rawWeek);
    if (!isValidWeekCode(normWeek)) return;
    const key = `${engId}::${normWeek}`;
    if (!affectedMap.has(key)) {
      affectedMap.set(key, { engineerId: Number(engId), weekCode: normWeek });
    }
  };

  let revokedDispatches = 0;
  let settledDispatches = 0;
  const reportedSql = opts.onlyApprovedTimesheets
    ? `SELECT COALESCE(SUM(hours), 0) as cum
       FROM timesheets
       WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status = '通过'`
    : `SELECT COALESCE(SUM(hours), 0) as cum
       FROM timesheets
       WHERE dispatch_id = ? AND work_category = '项目有效工时' AND status != '驳回'`;
  const reportedStmt = db.prepare(reportedSql);
  const autoSettledAggStmt = db.prepare(
    opts.onlyApprovedTimesheets
      ? `SELECT COALESCE(SUM(CASE WHEN status = '通过' THEN hours ELSE 0 END), 0) as cum,
                SUM(CASE WHEN status = '驳回' AND COALESCE(reject_reason, '') NOT LIKE '%自动驳回%' THEN 1 ELSE 0 END) as manual_rej_cnt,
                COALESCE(SUM(CASE WHEN status = '驳回' AND COALESCE(reject_reason, '') NOT LIKE '%自动驳回%' THEN hours ELSE 0 END), 0) as manual_rej_h
         FROM timesheets
         WHERE dispatch_id = ? AND work_category = '项目有效工时'`
      : `SELECT COALESCE(SUM(CASE WHEN status != '驳回' THEN hours ELSE 0 END), 0) as cum,
                SUM(CASE WHEN status = '驳回' AND COALESCE(reject_reason, '') NOT LIKE '%自动驳回%' THEN 1 ELSE 0 END) as manual_rej_cnt,
                COALESCE(SUM(CASE WHEN status = '驳回' AND COALESCE(reject_reason, '') NOT LIKE '%自动驳回%' THEN hours ELSE 0 END), 0) as manual_rej_h
         FROM timesheets
         WHERE dispatch_id = ? AND work_category = '项目有效工时'`
  );

  for (const disp of allNonRevokedDispatches) {
    const isOpen = !['已完成', '已撤销', '已顺延'].includes(String(disp.dispatch_status));
    const isAutoSettledDone =
      opts.includeAlreadyAutoSettled !== false &&
      disp.dispatch_status === '已完成' &&
      Number(disp.is_auto_settled || 0) === 1;

    if (!isOpen && !isAutoSettledDone) {
      // 项目归档/全项目终止时，非活跃单的同周仍可纳入同步以刷新配额状态（但不篡改已锁月派工）
      if (targetEngineerId === null) {
        if (!getLockedMonthForEngineerMonths(disp.engineer_id, extractDispatchMonths(disp), opts.operatorRole)) {
          recordAffected(Number(disp.engineer_id), String(disp.week_code || ''));
        }
      }
      continue;
    }

    if (getLockedMonthForEngineerMonths(disp.engineer_id, extractDispatchMonths(disp), opts.operatorRole)) {
      continue;
    }

    if (isOpen) {
      const repAgg = reportedStmt.get(disp.id) as { cum: number } | undefined;
      const cumReported = Number(Number(repAgg?.cum || 0).toFixed(2));
      if (cumReported > 0) {
        if (opts.appendArchiveCoordNote) {
          db.prepare(
            `UPDATE dispatches
             SET dispatch_hours = ?,
                 dispatch_status = '已完成',
                 is_auto_settled = 1,
                 coord_status = '无需协调',
                 coord_note = CASE WHEN coord_note != '' THEN coord_note || '；' || ? ELSE ? END
             WHERE id = ?`
          ).run(cumReported, opts.settleCoordNotePrefix, opts.settleCoordNotePrefix, disp.id);
        } else if (opts.markAbnormalRevision) {
          db.prepare(
            `UPDATE dispatches
             SET dispatch_hours = ?, dispatch_status = '已完成', is_auto_settled = 1, coord_status = '无需协调',
                 coord_note = ?, revision_flag = '异常修订', revision_reason = ?
             WHERE id = ?`
          ).run(
            cumReported,
            `${opts.settleCoordNotePrefix} ${cumReported}h`,
            opts.settleRevisionReason || `${opts.settleCoordNotePrefix} ${cumReported}h`,
            disp.id
          );
        } else {
          db.prepare(
            `UPDATE dispatches
             SET dispatch_hours = ?, dispatch_status = '已完成', is_auto_settled = 1, coord_status = '无需协调',
                 coord_note = ?
             WHERE id = ?`
          ).run(cumReported, `${opts.settleCoordNotePrefix} ${cumReported}h`, disp.id);
        }
        settledDispatches++;
      } else {
        if (opts.markAbnormalRevision) {
          db.prepare(
            `UPDATE dispatches
             SET dispatch_status = '已撤销', coord_status = '无需协调',
                 coord_note = ?, revision_flag = '异常修订', revision_reason = ?
             WHERE id = ?`
          ).run(opts.revokeCoordNote, opts.revokeRevisionReason || opts.revokeCoordNote, disp.id);
        } else {
          db.prepare(
            `UPDATE dispatches
             SET dispatch_status = '已撤销', coord_status = '无需协调',
                 coord_note = ?
             WHERE id = ?`
          ).run(opts.revokeCoordNote, disp.id);
        }
        revokedDispatches++;
      }
      recordAffected(Number(disp.engineer_id), String(disp.week_code || ''));
    } else if (isAutoSettledDone) {
      const preserveManualRejections = opts.preserveManualRejections !== false;
      const rAgg = autoSettledAggStmt.get(disp.id) as
        | { cum: number; manual_rej_cnt: number; manual_rej_h: number }
        | undefined;
      const remCum = Number(Number(rAgg?.cum || 0).toFixed(2));
      const manualRejCnt = preserveManualRejections ? Number(rAgg?.manual_rej_cnt || 0) : 0;
      const manualRejH = preserveManualRejections ? Number(Number(rAgg?.manual_rej_h || 0).toFixed(2)) : 0;
      if (remCum === 0 && manualRejCnt === 0) {
        if (opts.markAbnormalRevision) {
          db.prepare(
            `UPDATE dispatches
             SET dispatch_status = '已撤销', coord_status = '无需协调', coord_note = ?,
                 revision_flag = '异常修订', revision_reason = ?
             WHERE id = ?`
          ).run(
            opts.autoSettledRevokeNote || '驳回待审后自动撤销',
            opts.revokeRevisionReason || opts.autoSettledRevokeNote || '驳回待审后自动撤销',
            disp.id
          );
        } else {
          db.prepare(
            `UPDATE dispatches
             SET dispatch_status = '已撤销', coord_status = '无需协调', coord_note = ?
             WHERE id = ?`
          ).run(opts.autoSettledRevokeNote || '驳回待审后自动撤销', disp.id);
        }
        revokedDispatches++;
      } else {
        const targetH = Number((remCum + manualRejH).toFixed(2));
        if (targetH > 0 && targetH < Number(disp.dispatch_hours || 0) - 1e-6) {
          if (opts.appendArchiveCoordNote) {
            db.prepare(
              `UPDATE dispatches
               SET dispatch_hours = ?,
                   coord_status = '无需协调',
                   coord_note = CASE WHEN coord_note != '' THEN coord_note || '；' || ? ELSE ? END
               WHERE id = ?`
            ).run(
              targetH,
              `${opts.settleCoordNotePrefix} ${targetH}h`,
              `${opts.settleCoordNotePrefix} ${targetH}h`,
              disp.id
            );
          } else if (opts.markAbnormalRevision) {
            db.prepare(
              `UPDATE dispatches
               SET dispatch_hours = ?, coord_status = '无需协调',
                   coord_note = ?, revision_flag = '异常修订', revision_reason = ?
               WHERE id = ?`
            ).run(
              targetH,
              `${opts.settleCoordNotePrefix} ${targetH}h`,
              opts.settleRevisionReason || `${opts.settleCoordNotePrefix} ${targetH}h`,
              disp.id
            );
          } else {
            db.prepare(
              `UPDATE dispatches
               SET dispatch_hours = ?, coord_status = '无需协调', coord_note = ?
               WHERE id = ?`
            ).run(targetH, `${opts.settleCoordNotePrefix} ${targetH}h`, disp.id);
          }
          settledDispatches++;
        }
      }
      recordAffected(Number(disp.engineer_id), String(disp.week_code || ''));
    }
  }

  return {
    affectedPairs: Array.from(affectedMap.values()),
    revokedDispatches,
    settledDispatches,
    rejectedPendingTimesheets,
  };
}

export interface TerminateProjectResourcesOptions {
  projectId: number;
  today: string;
  nowDateTime?: string;
  reason: string;
  newNotes: string;
  operatorName: string;
  operatorRole: string;
  /** '项目中止'（项目页一键中止）或 '主计划中止'（主计划回写中止） */
  labelPrefix: '项目中止' | '主计划中止';
  lockedPendingErrorMessage?: string;
}

export interface TerminateProjectResourcesResult extends SettleOrRevokeDispatchesResult {
  exitedMembers: number;
}

/**
 * 统一的项目终止资源清理事务内核：
 * 由 POST /projects/:id/terminate 与主计划回写（server/masterPlanBalance.ts）共同调用，
 * 杜绝两套终止逻辑漂移。
 */
export function terminateProjectResourcesInTx(
  opts: TerminateProjectResourcesOptions
): TerminateProjectResourcesResult {
  const prefix = opts.labelPrefix;
  const dispResult = settleOrRevokeDispatchesInTx({
    projectId: opts.projectId,
    operatorName: opts.operatorName,
    operatorRole: opts.operatorRole,
    nowDateTime: opts.nowDateTime,
    lockedPendingPolicy: 'throw',
    lockedPendingErrorMessage:
      opts.lockedPendingErrorMessage ||
      '该项目存在涉及已锁月份的待审批报工单，请先审批或驳回后再终止项目',
    rejectPendingReason: `${prefix}自动驳回：${opts.reason}`,
    settleCoordNotePrefix: `${prefix}自动收口已报工时`,
    settleRevisionReason: `${prefix}收口：${opts.reason}`,
    revokeCoordNote: `${prefix}自动撤销`,
    revokeRevisionReason: `${prefix}撤销：${opts.reason}`,
    autoSettledRevokeNote: `${prefix}驳回待审后自动撤销`,
    markAbnormalRevision: true,
    includeAlreadyAutoSettled: true,
    onlyApprovedTimesheets: false,
    preserveManualRejections: false,
  });

  const memRes = db
    .prepare(
      `UPDATE project_members
       SET member_status = '已退出', exit_date = ?, change_reason = ?
       WHERE project_id = ? AND member_status = '在组'`
    )
    .run(opts.today, `${prefix}自动退出：${opts.reason}`, opts.projectId);
  const exitedMembers = Number(memRes.changes || 0);

  db.prepare(
    `UPDATE project_claims SET status = '已拒绝' WHERE project_id = ? AND status = '待确认'`
  ).run(opts.projectId);

  db.prepare(
    `UPDATE borrow_requests SET status = '驳回', approval_comment = ? WHERE to_project_id = ? AND status = '待批'`
  ).run(`${prefix}自动驳回：${opts.reason}`, opts.projectId);

  const autoReturnNote = `${prefix}自动归还`;
  db.prepare(
    `UPDATE borrow_requests
     SET status = '已归还',
         actual_return_date = ?,
         approval_comment = CASE WHEN approval_comment != '' THEN approval_comment || '；' || ? ELSE ? END
     WHERE to_project_id = ? AND status = '通过'`
  ).run(opts.today, autoReturnNote, autoReturnNote, opts.projectId);

  db.prepare(
    `UPDATE projects SET status = '已终止', is_open_pool = 0, core_borrowed = 0, notes = ? WHERE id = ?`
  ).run(opts.newNotes, opts.projectId);

  return {
    ...dispResult,
    exitedMembers,
  };
}

/**
 * 统一的事务提交后超派工容量重算入口：自动去重、规范化周次并透传 operatorRole。
 */
export function syncAffectedEngineerWeeks(
  pairs: AffectedEngineerWeek[],
  operatorRole: string,
  bestEffort = false
): void {
  const seen = new Set<string>();
  for (const pair of pairs) {
    const engId = Number(pair.engineerId);
    const normWeek = normalizeWeekCode(pair.weekCode);
    if (!Number.isFinite(engId) || engId <= 0 || !isValidWeekCode(normWeek)) continue;
    const key = `${engId}::${normWeek}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (bestEffort) {
      try {
        syncEngineerWeekOverDispatchStatus(engId, normWeek, operatorRole);
      } catch {
        // post-commit best-effort sync
      }
    } else {
      syncEngineerWeekOverDispatchStatus(engId, normWeek, operatorRole);
    }
  }
}

/**
 * 自动收口已完成派工的工时联动收缩（当其关联报工被审批驳回/改小/删除时调用）。
 * 仅作用于 is_auto_settled = 1 的系统自动收口单，绝不误伤手动完成单。
 */
export function syncAutoSettledDispatchHours(
  dispatchId: number | null | undefined,
  operatorRole = 'pm'
): void {
  if (!dispatchId) return;
  const disp = db
    .prepare(`SELECT * FROM dispatches WHERE id = ?`)
    .get(Number(dispatchId)) as Record<string, any> | undefined;
  if (!disp || disp.dispatch_status !== '已完成') return;
  if (Number(disp.is_auto_settled || 0) !== 1) return;
  if (getLockedMonthForEngineerMonths(disp.engineer_id, extractDispatchMonths(disp), operatorRole)) {
    return;
  }

  const agg = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN status != '驳回' THEN hours ELSE 0 END), 0) as cum,
              SUM(CASE WHEN status = '驳回' AND COALESCE(reject_reason, '') NOT LIKE '%自动驳回%' THEN 1 ELSE 0 END) as manual_rej_cnt,
              COALESCE(SUM(CASE WHEN status = '驳回' AND COALESCE(reject_reason, '') NOT LIKE '%自动驳回%' THEN hours ELSE 0 END), 0) as manual_rej_h
       FROM timesheets
       WHERE dispatch_id = ? AND work_category = '项目有效工时'`
    )
    .get(disp.id) as { cum: number; manual_rej_cnt: number; manual_rej_h: number } | undefined;
  const newCum = Number((agg?.cum || 0).toFixed(2));
  const manualRejCnt = Number(agg?.manual_rej_cnt || 0);
  const manualRejH = Number((agg?.manual_rej_h || 0).toFixed(2));
  const curHours = Number(disp.dispatch_hours || 0);
  const cleanWeek = normalizeWeekCode(disp.week_code);

  if (newCum === 0 && manualRejCnt === 0) {
    db.prepare(
      `UPDATE dispatches SET dispatch_status = '已撤销', coord_status = '无需协调', coord_note = '待审报工全部驳回/撤回后自动撤销' WHERE id = ?`
    ).run(disp.id);
    if (isValidWeekCode(cleanWeek)) {
      syncEngineerWeekOverDispatchStatus(disp.engineer_id, cleanWeek, operatorRole);
    }
    return;
  }

  const targetH = Number((newCum + manualRejH).toFixed(2));
  // 严禁向上扩增已收口上限；按「有效工时 + 待重批人工驳回工时」精确向下收缩，避免删除/改小有效报工后泄漏配额
  if (targetH > 0 && targetH < curHours - 1e-6) {
    const shrinkNote =
      manualRejCnt > 0
        ? `自动收口工时收缩为 ${targetH}h（含待重批驳回 ${manualRejH}h）`
        : `自动收口工时随报工变更收缩为 ${targetH}h`;
    db.prepare(`UPDATE dispatches SET dispatch_hours = ?, coord_note = ? WHERE id = ?`).run(
      targetH,
      shrinkNote,
      disp.id
    );
    if (isValidWeekCode(cleanWeek)) {
      syncEngineerWeekOverDispatchStatus(disp.engineer_id, cleanWeek, operatorRole);
    }
  } else if (newCum === 0 && manualRejCnt > 0) {
    // 含待重批人工驳回单且总工时未减少时保留原收口上限，禁止清零导致后续校验失真
    db.prepare(`UPDATE dispatches SET coord_note = ? WHERE id = ?`).run(
      `含待重批驳回单，保留原收口上限 ${curHours}h 待复核`,
      disp.id
    );
    if (isValidWeekCode(cleanWeek)) {
      syncEngineerWeekOverDispatchStatus(disp.engineer_id, cleanWeek, operatorRole);
    }
  }
}
