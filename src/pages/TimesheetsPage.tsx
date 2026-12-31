import React, { useEffect, useRef, useState } from 'react';
import {
  Clock,
  CheckCircle2,
  XCircle,
  AlertCircle,
  Edit3,
  Plus,
  Users,
  X,
  Search,
  Trash2,
} from 'lucide-react';
import { apiFetch, fmtPct, type CurrentUser } from '../api';
import {
  WORK_CATEGORIES,
  dateStrToWeekCode,
  getCurrentMonthCode,
  getCurrentWeekCode,
  getIsoWeekDays as getSharedIsoWeekDays,
  formatWeekCodeRange,
  getLocalDateStr,
} from '../shared/domain';

function getIsoWeekDays(wc: string): { date: string }[] {
  return getSharedIsoWeekDays(wc).map((date) => ({ date }));
}
import { ActionDialog, type ActionDialogConfig } from '../components/ActionDialog';

interface TimesheetsPageProps {
  user: CurrentUser;
}

export const TimesheetsPage: React.FC<TimesheetsPageProps> = ({ user }) => {
  const [weekCode, setWeekCode] = useState(getCurrentWeekCode);
  const [ledgerMonth, setLedgerMonth] = useState(getCurrentMonthCode);
  const [submitting, setSubmitting] = useState(false);
  const [batchSubmitting, setBatchSubmitting] = useState(false);
  const [otSubmitting, setOtSubmitting] = useState(false);
  const [reviewingId, setReviewingId] = useState<number | null>(null);
  const [timesheets, setTimesheets] = useState<any[]>([]);
  const [reportable, setReportable] = useState<any[]>([]);
  const [dailyReportedByDate, setDailyReportedByDate] = useState<Record<string, number>>({});
  const [weekTotalReportedHours, setWeekTotalReportedHours] = useState<number | null>(null);
  const [activeProjects, setActiveProjects] = useState<any[]>([]);
  const [quota, setQuota] = useState<any>(null);
  const [showOvertimeModal, setShowOvertimeModal] = useState(false);
  const [overtimeForm, setOvertimeForm] = useState({
    satOvertimeHours: 0,
    satProjectId: '',
    satOvertimeReason: '',
    sunOvertimeHours: 0,
    sunProjectId: '',
    sunOvertimeReason: '',
  });
  const [engineers, setEngineers] = useState<any[]>([]);
  const [selectedEngId, setSelectedEngId] = useState<string>(
    user.engineerId ? String(user.engineerId) : ''
  );
  const [statusFilter, setStatusFilter] = useState('');
  const [tsSearch, setTsSearch] = useState('');
  const [tsCategoryFilter, setTsCategoryFilter] = useState('');
  const [tsPage, setTsPage] = useState(0);
  const [dialogConfig, setDialogConfig] = useState<ActionDialogConfig | null>(null);
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [showBatchModal, setShowBatchModal] = useState(false);
  const [projects, setProjects] = useState<any[]>([]);
  const [batchProjectId, setBatchProjectId] = useState('');
  const [batchReportCycleType, setBatchReportCycleType] = useState<'每周报工' | '每日报工'>('每周报工');
  const [batchWorkDate, setBatchWorkDate] = useState(() => getLocalDateStr());
  const [batchRows, setBatchRows] = useState<
    {
      checked: boolean;
      dispatchId: number;
      dispatchCode: string;
      dateType: string;
      engineerId: number;
      engineerName: string;
      remainingHours: number;
      hours: number;
      workContent: string;
    }[]
  >([]);

  const isReadOnlyHr = user.role === 'hr';
  const canReview =
    user.role === 'admin' || user.role === 'pm' || user.role === 'dispatcher';

  const isDispatcherProxyOther =
    user.role === 'dispatcher' &&
    Boolean(selectedEngId) &&
    Number(selectedEngId) !== Number(user.engineerId || -1);
  const isPmProxyOther =
    user.role === 'pm' &&
    Boolean(selectedEngId) &&
    Number(selectedEngId) !== Number(user.engineerId || -1);
  const allowedWorkCategories = isDispatcherProxyOther
    ? WORK_CATEGORIES.filter((c) => c !== '项目有效工时')
    : isPmProxyOther
    ? (['项目有效工时'] as const)
    : WORK_CATEGORIES;

  const [form, setForm] = useState({
    reportCycleType: '每日报工',
    workDate: getLocalDateStr(),
    workCategory: user.role === 'dispatcher' ? '内部支持' : '项目有效工时',
    dispatchId: '',
    hours: 4,
    workContent: '',
    isOvertime: false,
    notes: '',
  });

  useEffect(() => {
    if (!(allowedWorkCategories as readonly string[]).includes(form.workCategory)) {
      setForm((prev) => ({ ...prev, workCategory: allowedWorkCategories[0] || '内部支持' }));
    }
  }, [selectedEngId, isDispatcherProxyOther, isPmProxyOther]);

  const [ledgerOverflowHint, setLedgerOverflowHint] = useState(false);
  const loadSeqRef = useRef(0);
  const batchSeqRef = useRef(0);

  const load = async () => {
    const seq = ++loadSeqRef.current;
    const tsQuery = ledgerMonth ? `/api/timesheets?monthCode=${ledgerMonth}&limit=2000` : '/api/timesheets?limit=2000';
    if (isReadOnlyHr) {
      const tsRes = await apiFetch(tsQuery);
      if (seq !== loadSeqRef.current) return;
      const list = tsRes.timesheets || [];
      setLedgerOverflowHint(list.length >= 2000);
      setTimesheets(list);
      return;
    }
    const [tsRes, pendingRes, repRes] = await Promise.all([
      apiFetch(tsQuery),
      canReview && ledgerMonth
        ? apiFetch('/api/timesheets?status=待审&limit=200').catch(() => ({ timesheets: [] }))
        : Promise.resolve({ timesheets: [] }),
      apiFetch(
        `/api/timesheets/reportable-dispatches?weekCode=${weekCode}${
          selectedEngId ? `&engineerId=${selectedEngId}` : ''
        }`
      ).catch((err: any) => {
        setToast({ type: 'err', text: err?.message || '加载可报派工单失败' });
        return { dispatches: [], activeProjects: [], quota: null };
      }),
    ]);
    if (seq !== loadSeqRef.current) return;
    const monthList: any[] = tsRes.timesheets || [];
    setLedgerOverflowHint(monthList.length >= 2000);
    const pendingList: any[] = pendingRes.timesheets || [];
    if (pendingList.length > 0) {
      const seen = new Set(monthList.map((r) => Number(r.id)));
      const merged = [...monthList];
      for (const p of pendingList) {
        if (!seen.has(Number(p.id))) merged.push(p);
      }
      merged.sort((a, b) => Number(b.id) - Number(a.id));
      setTimesheets(merged);
    } else {
      setTimesheets(monthList);
    }
    const repList = repRes.dispatches || [];
    setReportable(repList);
    setDailyReportedByDate(repRes.dailyReportedByDate || {});
    setWeekTotalReportedHours(
      repRes.weekTotalReportedHours !== undefined ? Number(repRes.weekTotalReportedHours) : null
    );
    setActiveProjects(repRes.activeProjects || []);
    setQuota(repRes.quota || null);
    setForm((prev) => {
      const prevMatched = repList.find(
        (d: any) =>
          String(d.id) === String(prev.dispatchId) &&
          String(d.week_code || '').toUpperCase() === weekCode.toUpperCase() &&
          d.dispatch_status === '已派工'
      );
      if (prevMatched) {
        return prev;
      }
      const firstAvail =
        repList.find(
          (d: any) =>
            String(d.week_code || '').toUpperCase() === weekCode.toUpperCase() &&
            d.dispatch_status === '已派工' &&
            d.remaining_reportable_hours > 0
        ) ||
        repList.find(
          (d: any) =>
            String(d.week_code || '').toUpperCase() === weekCode.toUpperCase() &&
            d.dispatch_status === '已派工'
        );
      return { ...prev, dispatchId: firstAvail ? String(firstAvail.id) : '' };
    });
  };

  useEffect(() => {
    if (canReview) {
      apiFetch(user.role === 'pm' ? '/api/engineers?scope=manageable' : '/api/engineers?scope=basic')
        .then((r) => {
          const list = (r.engineers || []).filter((e: any) => Number(e.is_active ?? 1) !== 0);
          setEngineers(list);
          if (user.role === 'pm') {
            const currentValid = selectedEngId && list.some((e: any) => String(e.id) === String(selectedEngId));
            if (!currentValid) {
              const ownMatch = user.engineerId
                ? list.find((e: any) => Number(e.id) === Number(user.engineerId))
                : undefined;
              setSelectedEngId(ownMatch ? String(ownMatch.id) : list.length > 0 ? String(list[0].id) : '');
            }
          } else if (!selectedEngId && list.length > 0) {
            setSelectedEngId(String(list[0].id));
          }
        })
        .catch((err: any) =>
          setToast({ type: 'err', text: err?.message || '加载工程师列表失败' })
        );
      apiFetch('/api/projects')
        .then((r) => {
          const allProjs = (r.projects || []).filter(
            (p: any) => !['暂停', '已终止', '归档'].includes(String(p.status || ''))
          );
          setProjects(
            user.role === 'pm'
              ? allProjs.filter((p: any) => Number(p.pm_user_id || 0) === Number(user.id))
              : allProjs
          );
        })
        .catch((err: any) =>
          setToast({ type: 'err', text: err?.message || '加载项目列表失败' })
        );
    }
  }, []);

  const isDispatchCompatibleWithBatch = (
    dateType: string,
    cycleType: '每周报工' | '每日报工',
    workDate: string
  ): boolean => {
    const dt = String(dateType || '工作日');
    const dow = workDate ? new Date(`${workDate}T00:00:00Z`).getUTCDay() : 1;
    if (dt === '工作日') return dow >= 1 && dow <= 5;
    if (cycleType === '每周报工') return false;
    if (dt === '周六加班') return dow === 6;
    if (dt === '周日加班') return dow === 0;
    if (dt === '周末双休加班' || dt === '双休加班') return dow === 0 || dow === 6;
    return false;
  };

  const loadBatchDispatches = async (
    pid: string,
    targetWeek = weekCode,
    cycleType: '每周报工' | '每日报工' = batchReportCycleType,
    targetWorkDate = batchWorkDate
  ) => {
    const seq = ++batchSeqRef.current;
    setBatchProjectId(pid);
    if (!pid) {
      setBatchRows([]);
      return;
    }
    const prefillCap = cycleType === '每周报工' ? 84 : 8;
    try {
      const res = await apiFetch(`/api/dispatches?projectId=${pid}&weekCode=${targetWeek}`);
      if (seq !== batchSeqRef.current) return;
      const list = (res.dispatches || []).filter(
        (d: any) => d.dispatch_status === '已派工' && d.remaining_reportable_hours > 0
      );
      setBatchRows(
        list.map((d: any) => {
          const dt = String(d.date_type || '工作日');
          const compatible = isDispatchCompatibleWithBatch(dt, cycleType, targetWorkDate);
          return {
            checked: compatible,
            dispatchId: d.id,
            dispatchCode: d.dispatch_code,
            dateType: dt,
            engineerId: d.engineer_id,
            engineerName: d.engineer_name,
            remainingHours: d.remaining_reportable_hours,
            hours: Math.max(1, Math.min(prefillCap, Math.floor(Number(d.remaining_reportable_hours || 1)))),
            workContent: `${d.stage_name || '项目'}本周推进交付`,
          };
        })
      );
    } catch (err: any) {
      setBatchRows([]);
      setToast({ type: 'err', text: err?.message || '加载项目派工明细失败' });
    }
  };

  const handleBatchSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (batchSubmitting) return;
    if (!batchWorkDate) {
      setToast({ type: 'err', text: '请选择统一报工日期' });
      return;
    }
    const selected = batchRows.filter((r) => r.checked);
    if (selected.length === 0) {
      setToast({ type: 'err', text: '请至少勾选一条有效工时明细' });
      return;
    }
    const batchMaxCap = batchReportCycleType === '每周报工' ? 84 : 24;
    const invalidRow = selected.find(
      (r) => !Number.isInteger(Number(r.hours)) || Number(r.hours) < 1 || Number(r.hours) > batchMaxCap
    );
    if (invalidRow) {
      setToast({
        type: 'err',
        text: `${invalidRow.engineerName} 填报工时须为 1 ~ ${batchMaxCap} 之间的正整数小时`,
      });
      return;
    }
    setBatchSubmitting(true);
    try {
      const res = await apiFetch('/api/timesheets/batch-proxy', {
        method: 'POST',
        body: JSON.stringify({
          items: selected.map((r) => ({
            engineerId: r.engineerId,
            dispatchId: r.dispatchId,
            reportCycleType: batchReportCycleType,
            weekCode: dateStrToWeekCode(batchWorkDate) || weekCode,
            workDate: batchWorkDate,
            workCategory: '项目有效工时',
            hours: r.hours,
            workContent: r.workContent,
          })),
        }),
      });
      setShowBatchModal(false);
      await load().catch(() => {});
      const batchResList = Array.isArray(res?.results) ? res.results : [];
      const approvedCnt = batchResList.filter((x: any) => x.status === '通过').length;
      const pendingCnt = batchResList.filter((x: any) => x.status === '待审').length;
      setToast({
        type: 'ok',
        text:
          pendingCnt > 0
            ? `项目内批量代报完成：直接通过 ${approvedCnt} 条，${pendingCnt} 条进入待审（PM 本人超额/加班须由调度岗/管理员审批）`
            : `项目内批量代报成功：共提交并直接通过 ${res.count} 条工时（免审批）`,
      });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '批量代报失败' });
    } finally {
      setBatchSubmitting(false);
    }
  };

  useEffect(() => {
    if (!/^\d{4}-W\d{2}$/i.test(weekCode.trim())) return;
    const days = getIsoWeekDays(weekCode);
    if (days.length > 0 && !days.some((d) => d.date === batchWorkDate)) {
      setBatchWorkDate(days[0].date);
    }
    if (days.length > 0) {
      setForm((prev) =>
        days.some((d) => d.date === prev.workDate) ? prev : { ...prev, workDate: days[0].date }
      );
      if (!isReadOnlyHr && ledgerMonth && !days.some((d) => d.date.slice(0, 7) === ledgerMonth)) {
        setLedgerMonth(days[0].date.slice(0, 7));
      }
    }
    if (showBatchModal && batchProjectId) {
      const effDate = days.length > 0 && !days.some((d) => d.date === batchWorkDate) ? days[0].date : batchWorkDate;
      void loadBatchDispatches(batchProjectId, weekCode, batchReportCycleType, effDate);
    }
  }, [weekCode]);

  useEffect(() => {
    if (!/^\d{4}-W\d{2}$/i.test(weekCode.trim())) return;
    load().catch((err: any) => {
      setToast({ type: 'err', text: err?.message || '加载报工数据失败' });
    });
  }, [weekCode, selectedEngId, ledgerMonth]);

  const handleSubmitTimesheet = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || exceedsHardCap) return;
    setSubmitting(true);
    setToast(null);
    try {
      const res = await apiFetch('/api/timesheets', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          engineerId: user.role === 'engineer' ? user.engineerId : Number(selectedEngId),
          weekCode: form.workCategory === '项目有效工时' ? weekCode : undefined,
          dispatchId:
            form.workCategory === '项目有效工时' && form.dispatchId
              ? Number(form.dispatchId)
              : null,
        }),
      });
      setForm((prev) => ({ ...prev, workContent: '', notes: '', isOvertime: false }));
      await load();
      setToast({
        type: 'ok',
        text:
          res.status === '通过'
            ? `报工单 ${res.timesheetCode} 在合理工时内，已免审自动通过！`
            : form.workCategory !== '项目有效工时' || res.isPmSelfTimesheet
            ? `报工单 ${res.timesheetCode} 已提交进入待审（${res.approvalTriggerReason}），等待资源调度岗 / 管理员审批`
            : `报工单 ${res.timesheetCode} 已提交进入待审（${res.approvalTriggerReason}），等待项目 PM 审批`,
      });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '报工提交失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitOvertime = async (e: React.FormEvent) => {
    e.preventDefault();
    if (otSubmitting) return;
    setToast(null);
    const targetEngId = user.role === 'engineer' ? user.engineerId : Number(selectedEngId);
    if (!targetEngId) return;
    setOtSubmitting(true);
    try {
      const isSatForeignLocked = user.role === 'pm' && Boolean(quota?.satForeignLocked);
      const isSunForeignLocked = user.role === 'pm' && Boolean(quota?.sunForeignLocked);
      const payload: Record<string, any> = {
        engineerId: targetEngId,
        weekCode,
      };
      if (!isSatForeignLocked) {
        payload.satOvertimeHours = Number(overtimeForm.satOvertimeHours);
        payload.satProjectId = overtimeForm.satProjectId ? Number(overtimeForm.satProjectId) : null;
        payload.satOvertimeReason = overtimeForm.satOvertimeReason;
      }
      if (!isSunForeignLocked) {
        payload.sunOvertimeHours = Number(overtimeForm.sunOvertimeHours);
        payload.sunProjectId = overtimeForm.sunProjectId ? Number(overtimeForm.sunProjectId) : null;
        payload.sunOvertimeReason = overtimeForm.sunOvertimeReason;
      }
      await apiFetch('/api/weekly-quotas', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setShowOvertimeModal(false);
      await load();
      setToast({
        type: 'ok',
        text: `周六/周日加班申请已提交（${weekCode}），已路由对应 PM 审批`,
      });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '加班申请提交失败' });
    } finally {
      setOtSubmitting(false);
    }
  };

  const targetEngIdNum =
    user.role === 'engineer' ? Number(user.engineerId || 0) : Number(selectedEngId || 0);
  const isWeeklyCycle = form.reportCycleType === '每周报工';
  const maxSingleHours = isWeeklyCycle ? 84 : 24;
  const localDayExisting = timesheets
    .filter(
      (t) =>
        Number(t.engineer_id) === targetEngIdNum &&
        t.work_date === form.workDate &&
        t.status !== '驳回' &&
        (t.report_cycle_type || '每日报工') !== '每周报工'
    )
    .reduce((acc, t) => acc + Number(t.hours || 0), 0);
  const dayExistingHours = Math.max(
    localDayExisting,
    Number(dailyReportedByDate[form.workDate] || 0)
  );
  const weekExistingHours =
    weekTotalReportedHours !== null
      ? weekTotalReportedHours
      : quota
      ? Number(quota.reportedHours || 0) + Number(quota.nonProjectReportedHours || 0)
      : timesheets
          .filter(
            (t) =>
              Number(t.engineer_id) === targetEngIdNum &&
              String(t.week_code || '').toUpperCase() === weekCode.toUpperCase() &&
              t.status !== '驳回'
          )
          .reduce((acc, t) => acc + Number(t.hours || 0), 0);
  const selectedDispatch = reportable.find((d) => String(d.id) === String(form.dispatchId));
  const previewTriggers: string[] = [];
  if (!isWeeklyCycle && form.workDate) {
    const day = new Date(`${form.workDate}T00:00:00`).getDay();
    if (day === 0 || day === 6) previewTriggers.push('周末报工');
  }
  if (form.isOvertime) previewTriggers.push('勾选加班申请');
  if (!isWeeklyCycle && dayExistingHours + Number(form.hours || 0) > 24 + 1e-6) {
    previewTriggers.push(
      `单日累计 ${(dayExistingHours + Number(form.hours || 0)).toFixed(1)}h > 24h 硬上限（提交将被拦截）`
    );
  } else if (!isWeeklyCycle && dayExistingHours + Number(form.hours || 0) > 8 + 1e-6) {
    previewTriggers.push(
      `单日累计 ${(dayExistingHours + Number(form.hours || 0)).toFixed(1)}h > 8h`
    );
  }
  if (form.workCategory === '项目有效工时' && selectedDispatch) {
    if (Number(form.hours || 0) > Number(selectedDispatch.remaining_reportable_hours || 0) + 1e-6) {
      previewTriggers.push('超出派工剩余');
    }
    if (quota && Number(quota.reportedHours || 0) + Number(form.hours || 0) > Number(quota.recommendedQuota || 0) + 1e-6) {
      previewTriggers.push('超出本周额度');
    }
  } else if (form.workCategory !== '项目有效工时' && quota) {
    const afterNonProj = Number(
      (Number(quota.nonProjectReportedHours || 0) + Number(form.hours || 0)).toFixed(2)
    );
    if (afterNonProj > Number(quota.nonProjectReservedHours || 0) + 1e-6) {
      const exceed = Number(
        (afterNonProj - Number(quota.nonProjectReservedHours || 0)).toFixed(2)
      );
      previewTriggers.push(`本周非项目工时累计 ${afterNonProj} 小时，超出预留 ${exceed} 小时`);
    }
  }
  const exceedsDailyCap =
    !isWeeklyCycle &&
    (Number(form.hours || 0) > 24 + 1e-6 || dayExistingHours + Number(form.hours || 0) > 24 + 1e-6);
  const exceedsWeeklyCap =
    Number(form.hours || 0) > 84 + 1e-6 || weekExistingHours + Number(form.hours || 0) > 84 + 1e-6;
  const exceedsHardCap = exceedsDailyCap || exceedsWeeklyCap;

  const handleReview = async (id: number, decision: '通过' | '驳回', currentStatus?: string) => {
    if (decision === '驳回') {
      const isReturnApproved = currentStatus === '通过';
      setDialogConfig({
        title: isReturnApproved ? '退回已通过报工单（重报）' : '驳回报工单',
        description: isReturnApproved
          ? '将已通过的报工单退回为「驳回」，退回后工程师可撤回重报，或由 PM 更正工时后重新批准。'
          : '驳回后工程师可修改或撤回重报，驳回原因将同步写入审计日志。',
        confirmText: isReturnApproved ? '确认退回' : '确认驳回',
        tone: 'rose',
        fields: [
          {
            key: 'rejectReason',
            label: isReturnApproved ? '退回原因' : '驳回原因',
            type: 'textarea',
            required: true,
            defaultValue: isReturnApproved ? '填报有误，退回重报' : '工时与工作内容不匹配',
          },
        ],
        onConfirm: async (vals) => {
          try {
            const res = await apiFetch(`/api/timesheets/${id}/review`, {
              method: 'POST',
              body: JSON.stringify({ decision: '驳回', rejectReason: vals.rejectReason }),
            });
            await load().catch(() => {});
            setToast({ type: 'ok', text: `报工单已更新为：${res.status || '驳回'}` });
          } catch (err: any) {
            setToast({ type: 'err', text: err?.message || '审批失败' });
            throw err;
          }
        },
      });
      return;
    }
    if (reviewingId === id) return;
    setReviewingId(id);
    try {
      const res = await apiFetch(`/api/timesheets/${id}/review`, {
        method: 'POST',
        body: JSON.stringify({ decision, rejectReason: '' }),
      });
      await load().catch(() => {});
      setToast({ type: 'ok', text: `报工单已更新为：${res.status || decision}` });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '审批失败' });
    } finally {
      setReviewingId(null);
    }
  };

  const handleEditHours = (ts: any) => {
    const isWeeklyRow = String(ts.report_cycle_type || '每日报工') === '每周报工';
    const rowMaxHours = isWeeklyRow ? 84 : 24;
    setDialogConfig({
      title: `更正 ${ts.engineer_name} 的报工工时`,
      description: `单号 ${ts.timesheet_code}（${isWeeklyRow ? '每周报工' : '每日报工'} · 原报工 ${ts.hours}h，禁止负数冲抵）。`,
      confirmText: '保存更正',
      fields: [
        {
          key: 'hours',
          label: `更正后工时（整小时，1 ~ ${rowMaxHours}h）`,
          type: 'number',
          required: true,
          min: 1,
          max: rowMaxHours,
          step: 1,
          defaultValue: String(ts.hours),
        },
      ],
      onConfirm: async (vals) => {
        try {
          await apiFetch(`/api/timesheets/${ts.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ hours: Number(vals.hours) }),
          });
          await load().catch(() => {});
          setToast({ type: 'ok', text: `已更正为 ${vals.hours}h 并记入审计日志` });
        } catch (err: any) {
          setToast({ type: 'err', text: err?.message || '更正失败' });
          throw err;
        }
      },
    });
  };

  const handleWithdrawTimesheet = (ts: any) => {
    setDialogConfig({
      title: `撤回报工单 ${ts.timesheet_code}`,
      description: `确认撤回 ${ts.work_date} 的 ${ts.hours}h（${ts.work_category}）记录？仅「待审 / 驳回」状态可撤回，撤回后不可恢复。`,
      confirmText: '确认撤回',
      tone: 'rose',
      onConfirm: async () => {
        try {
          await apiFetch(`/api/timesheets/${ts.id}`, { method: 'DELETE' });
          await load().catch(() => {});
          setToast({ type: 'ok', text: `报工单 ${ts.timesheet_code} 已撤回` });
        } catch (err: any) {
          setToast({ type: 'err', text: err?.message || '撤回失败' });
          throw err;
        }
      },
    });
  };

  return (
    <>
      <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-slate-900">
            {isReadOnlyHr ? '工时报工台账（只读核对）' : '工时报工与审核'}
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            {isReadOnlyHr
              ? 'HR 只读查看全员报工台账与审批状态，用于考勤核对与月度结算复核'
              : '每日报工（1~24h，单日 ≤ 8h 且非周末/加班）或每周报工（1~84h，不超派工余量与周可用额度）合理工时内免审直通；多报或加班自动转批；批量代报直接通过'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!isReadOnlyHr &&
            (user.role === 'engineer' ||
              (selectedEngId &&
                (user.role !== 'pm' ||
                  Number(selectedEngId) === Number(user.engineerId || -1) ||
                  activeProjects.length > 0))) && (
            <button
              onClick={() => {
                const isSatLockedForPm = user.role === 'pm' && Boolean(quota?.satForeignLocked);
                const isSunLockedForPm = user.role === 'pm' && Boolean(quota?.sunForeignLocked);
                setOvertimeForm({
                  satOvertimeHours: quota?.satOvertimeHours || 0,
                  satProjectId: isSatLockedForPm
                    ? ''
                    : quota?.satProjectId
                    ? String(quota.satProjectId)
                    : activeProjects[0]?.id
                    ? String(activeProjects[0].id)
                    : '',
                  satOvertimeReason: isSatLockedForPm ? '' : quota?.satOvertimeReason || '',
                  sunOvertimeHours: quota?.sunOvertimeHours || 0,
                  sunProjectId: isSunLockedForPm
                    ? ''
                    : quota?.sunProjectId
                    ? String(quota.sunProjectId)
                    : activeProjects[0]?.id
                    ? String(activeProjects[0].id)
                    : '',
                  sunOvertimeReason: isSunLockedForPm ? '' : quota?.sunOvertimeReason || '',
                });
                setShowOvertimeModal(true);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-amber-500 hover:bg-amber-600 text-white text-sm font-medium rounded-lg cursor-pointer"
            >
              <Clock className="w-4 h-4" />
              申请周末加班
            </button>
          )}
          {canReview && engineers.length > 0 && (
            <>
              {(user.role === 'admin' || user.role === 'pm') && (
                <button
                  onClick={() => {
                    const days = getIsoWeekDays(weekCode);
                    const effDate =
                      days.length > 0 && !days.some((d) => d.date === batchWorkDate)
                        ? days[0].date
                        : batchWorkDate;
                    if (effDate !== batchWorkDate) {
                      setBatchWorkDate(effDate);
                    }
                    setShowBatchModal(true);
                    const targetPid = batchProjectId || (projects[0] ? String(projects[0].id) : '');
                    if (targetPid) {
                      void loadBatchDispatches(targetPid, weekCode, batchReportCycleType, effDate);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium rounded-lg cursor-pointer"
                >
                  <Users className="w-4 h-4" />
                  项目内批量代报
                </button>
              )}
              <select
                value={selectedEngId}
                onChange={(e) => setSelectedEngId(e.target.value)}
                className="px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
              >
                {engineers.map((eng) => (
                  <option key={eng.id} value={eng.id}>
                    代报/查看：{eng.name}
                  </option>
                ))}
              </select>
            </>
          )}
          <input
            type="text"
            value={weekCode}
            onChange={(e) => setWeekCode(e.target.value)}
            className="px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white w-28 font-mono"
          />
          {formatWeekCodeRange(weekCode) && (
            <span className="text-xs text-slate-600 bg-slate-100 px-2.5 py-1.5 rounded-lg tabular-nums whitespace-nowrap">
              {formatWeekCodeRange(weekCode)}
            </span>
          )}
        </div>
      </div>

      {toast && (
        <div
          className={`fixed top-4 right-4 z-[60] max-w-md shadow-lg flex items-center justify-between gap-3 p-3.5 rounded-xl border text-sm ${
            toast.type === 'err'
              ? 'bg-rose-50 border-rose-200 text-rose-700'
              : 'bg-emerald-50 border-emerald-200 text-emerald-800'
          }`}
        >
          <div className="flex items-center gap-2">
            {toast.type === 'err' ? (
              <AlertCircle className="w-4 h-4 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            )}
            <span>{toast.text}</span>
          </div>
          <button onClick={() => setToast(null)} className="text-xs underline cursor-pointer">
            关闭
          </button>
        </div>
      )}

      {/* 上半区：周额度执行 + 可报工时派工单 + 报工提交表单 */}
      {!isReadOnlyHr && (
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* 左侧：报工表单 */}
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-4 sm:p-5 space-y-4">
          <h3 className="text-sm font-semibold text-slate-900 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2">
              <Plus className="w-4 h-4 text-indigo-600" />
              {user.role === 'engineer' ? '填写工时报工单' : '代报 / 填报工时'}
            </span>
            {user.role !== 'engineer' && quota?.engineerName && (
              <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
                {Number(selectedEngId) === Number(user.engineerId || -1) ? '本人' : '代报'}：{quota.engineerName}
              </span>
            )}
          </h3>

          {quota && (
            <div className="bg-slate-50 p-3 rounded-lg border border-slate-200 text-xs space-y-1">
              <div className="flex justify-between">
                <span className="text-slate-500">
                  {quota.engineerName} ({quota.weekCode}) 推荐额度
                </span>
                <strong className="text-indigo-700">{quota.recommendedQuota}h</strong>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">
                  已报项目工时 / 剩余额度 (目标 {fmtPct(quota.targetUtilization)})
                </span>
                <span className="font-medium">
                  {quota.reportedHours}h /{' '}
                  <strong className="text-emerald-600">{quota.remainingReportQuota}h</strong>
                </span>
              </div>
              <div className="flex justify-between pt-1 border-t border-slate-200/80">
                <span className="text-slate-500">
                  非项目免审预留 ({quota.nonProjectReservedHours}h)
                </span>
                <span className="font-medium">
                  已占 {quota.nonProjectReportedHours}h
                  {quota.nonProjectPendingHours > 0 ? `（含待审 ${quota.nonProjectPendingHours}h）` : ''} /{' '}
                  <strong
                    className={
                      quota.nonProjectRemainingQuota > 0 ? 'text-sky-700' : 'text-amber-700'
                    }
                  >
                    剩 {quota.nonProjectRemainingQuota}h
                  </strong>
                </span>
              </div>
            </div>
          )}

          <form onSubmit={handleSubmitTimesheet} className="space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block font-medium text-slate-700 mb-1">报工周期</label>
                <select
                  value={form.reportCycleType}
                  onChange={(e) => setForm({ ...form, reportCycleType: e.target.value })}
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
                >
                  <option value="每日报工">每日报工</option>
                  <option value="每周报工">每周报工</option>
                </select>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">报工日期</label>
                <input
                  type="date"
                  required
                  value={form.workDate}
                  onChange={(e) => {
                    const nextDate = e.target.value;
                    setForm({ ...form, workDate: nextDate });
                    const nextWk = dateStrToWeekCode(nextDate);
                    if (nextWk && nextWk !== weekCode) {
                      setWeekCode(nextWk);
                    }
                    const nextMonth = nextDate ? nextDate.slice(0, 7) : '';
                    if (/^\d{4}-\d{2}$/.test(nextMonth) && ledgerMonth && nextMonth !== ledgerMonth) {
                      setLedgerMonth(nextMonth);
                    }
                  }}
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-lg"
                />
              </div>
            </div>

            <div>
              <label className="block font-medium text-slate-700 mb-1">工时分类</label>
              <select
                value={form.workCategory}
                onChange={(e) => setForm({ ...form, workCategory: e.target.value })}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
              >
                {allowedWorkCategories.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>

            {form.workCategory === '项目有效工时' && (
              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  选择可报派工单（仅本人已派工项目）
                </label>
                <select
                  required
                  value={form.dispatchId}
                  onChange={(e) => setForm({ ...form, dispatchId: e.target.value })}
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
                >
                  <option value="">请选择派工记录...</option>
                  {reportable.map((d) => (
                    <option key={d.id} value={d.id}>
                      [{d.week_code}] {d.project_name} ({d.date_type || '工作日'}) · 剩 {d.remaining_reportable_hours}h/{d.dispatch_hours}h
                      {d.dispatch_status && d.dispatch_status !== '已派工' ? `（${d.dispatch_status}）` : ''}
                    </option>
                  ))}
                </select>
                {selectedDispatch && selectedDispatch.date_type && selectedDispatch.date_type !== '工作日' && isWeeklyCycle && (
                  <p className="text-[11px] text-amber-700 mt-1">
                    ⚠️ 该派工单为「{selectedDispatch.date_type}」，仅支持按「每日报工」选择对应周六/周日日期填报。
                  </p>
                )}
              </div>
            )}

            <div>
              <label className="block font-medium text-slate-700 mb-1">
                填报工时（整小时，1 ~ {maxSingleHours}h{isWeeklyCycle ? ' · 本周累计 ≤ 84h' : ' · 单日累计 ≤ 24h'}） *
              </label>
              <input
                type="number"
                step="1"
                min="1"
                max={maxSingleHours}
                required
                value={form.hours}
                onChange={(e) => setForm({ ...form, hours: Number(e.target.value) })}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-lg"
              />
            </div>

            <div>
              <label className="block font-medium text-slate-700 mb-1">工作内容简述 *</label>
              <textarea
                rows={2}
                required
                value={form.workContent}
                onChange={(e) => setForm({ ...form, workContent: e.target.value })}
                placeholder="简述当日或本周交付产出"
                className="w-full px-2.5 py-2 border border-slate-300 rounded-lg"
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.isOvertime}
                  onChange={(e) => setForm({ ...form, isOvertime: e.target.checked })}
                />
                <span>是否加班（单独标记）</span>
              </label>
            </div>

            <div>
              <label className="block font-medium text-slate-700 mb-1">备注</label>
              <input
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
                placeholder="选填补充说明"
                className="w-full px-2.5 py-2 border border-slate-300 rounded-lg"
              />
            </div>

            {(() => {
              const noDispatchInWeek =
                form.workCategory === '项目有效工时' &&
                (!selectedDispatch || selectedDispatch.dispatch_status !== '已派工');
              return (
                <div
                  className={`px-3 py-2 rounded-lg border text-[11px] leading-relaxed ${
                    exceedsHardCap || noDispatchInWeek
                      ? 'bg-rose-50 border-rose-200 text-rose-700'
                      : previewTriggers.length === 0
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                      : 'bg-amber-50 border-amber-200 text-amber-800'
                  }`}
                >
                  {exceedsWeeklyCap ? (
                    <span>
                      ⛔ <strong>超出每周 84 小时硬上限</strong>：单笔或本周累计不可超过 84 小时（当前本周已报 {weekExistingHours}h）
                    </span>
                  ) : exceedsDailyCap ? (
                    <span>
                      ⛔ <strong>超出单日 24 小时硬上限</strong>：每日报工单笔或单日累计不可超过 24 小时（当前已报 {dayExistingHours}h）
                    </span>
                  ) : noDispatchInWeek ? (
                    <span>
                      ⚠️ <strong>当前周次（{weekCode}）暂无可报派工单</strong>
                      {selectedDispatch?.dispatch_status === '超派工待协调'
                        ? '（所选派工单处于「超派工待协调」，须先由调度/PM放行）'
                        : '（请切换至有派工单的周次，或改选非项目工时）'}
                    </span>
                  ) : previewTriggers.length === 0 ? (
                    <span>
                      ✅ <strong>合理工时内</strong>：提交后将直接自动通过（免审批）
                    </span>
                  ) : (
                    <span>
                      ⏳{' '}
                      <strong>
                        {form.workCategory === '项目有效工时'
                          ? '多报 / 加班申请'
                          : '非项目超额 / 加班申请'}
                      </strong>
                      ：将整笔进入待审转
                      {form.workCategory === '项目有效工时'
                        ? '项目 PM 审批'
                        : '资源调度岗 / 管理员审批'}
                      （触发：{previewTriggers.join('、')}）
                    </span>
                  )}
                </div>
              );
            })()}

            <button
              type="submit"
              disabled={submitting || exceedsHardCap || (form.workCategory === '项目有效工时' && (!selectedDispatch || selectedDispatch.dispatch_status !== '已派工'))}
              className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer"
            >
              {submitting
                ? '提交中...'
                : previewTriggers.length === 0
                ? '提交报工（免审直通）'
                : '提交多报 / 加班申请'}
            </button>
          </form>
        </div>

        {/* 右侧：可报工时视图 */}
        <div className="lg:col-span-2 bg-white rounded-xl border border-slate-200 shadow-sm p-4 sm:p-5">
          <h3 className="text-sm font-semibold text-slate-900 mb-3 flex items-center gap-2">
            <Clock className="w-4 h-4 text-sky-600 shrink-0" />
            <span>可报工时视图（派工工时 / 累计已报 / 剩余可报）</span>
          </h3>
          {/* 移动端卡片列表：点击即可快速选中该派工单 */}
          <div className="md:hidden space-y-2">
            {reportable.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-slate-400 border border-slate-200 rounded-lg">
                当前暂无有效派工记录
              </div>
            ) : (
              reportable.map((d) => {
                const isSelected =
                  form.workCategory === '项目有效工时' && String(form.dispatchId) === String(d.id);
                return (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => {
                      if (isDispatcherProxyOther) {
                        setToast({ type: 'err', text: '资源调度岗不可代报项目有效工时，仅可代报内部支持/培训/待派闲置' });
                        return;
                      }
                      setForm((prev) => ({
                        ...prev,
                        workCategory: '项目有效工时',
                        dispatchId: String(d.id),
                      }));
                      window.scrollTo({ top: 0, behavior: 'smooth' });
                    }}
                    className={`w-full text-left p-3 rounded-lg border transition-colors cursor-pointer ${
                      isSelected
                        ? 'border-indigo-500 bg-indigo-50/50'
                        : 'border-slate-200 bg-slate-50/40 hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-xs font-semibold text-slate-800">
                        {d.dispatch_code} · {d.week_code}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[11px] shrink-0 ${
                          d.dispatch_status === '超派工待协调'
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-emerald-50 text-emerald-700'
                        }`}
                      >
                        {d.dispatch_status}
                      </span>
                    </div>
                    <div className="text-sm font-medium text-slate-900 mt-1 flex items-center gap-1.5 flex-wrap">
                      {Number(d.is_presales || 0) === 1 && (
                        <span className="px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 text-[10px] font-semibold">
                          售前
                        </span>
                      )}
                      <span>{d.project_name}</span>
                    </div>
                    <div className="text-xs text-slate-500 mt-0.5">{d.stage_name}</div>
                    <div className="flex items-center justify-between text-xs mt-2 pt-2 border-t border-slate-200/70 tabular-nums">
                      <span className="text-slate-500">
                        派工 {d.dispatch_hours}h · 已报 {d.cumulative_reported_hours}h
                      </span>
                      <span className="font-semibold text-indigo-600">
                        剩 {d.remaining_reportable_hours}h · 点选填报
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
          <div className="hidden md:block overflow-x-auto border border-slate-200 rounded-lg">
            <table className="w-full min-w-[600px] text-xs text-left">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="px-3 py-2.5">派工单 / 周次</th>
                  <th className="px-3 py-2.5">项目 / 阶段</th>
                  <th className="px-3 py-2.5">派工工时</th>
                  <th className="px-3 py-2.5">累计已报</th>
                  <th className="px-3 py-2.5">剩余可报</th>
                  <th className="px-3 py-2.5">状态</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {reportable.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-3 py-6 text-center text-slate-400">
                      当前暂无有效派工记录
                    </td>
                  </tr>
                ) : (
                  reportable.map((d) => {
                    const isSelected = String(form.dispatchId) === String(d.id);
                    return (
                    <tr
                      key={d.id}
                      onClick={() => {
                        if (isDispatcherProxyOther) {
                          setToast({ type: 'err', text: '资源调度岗不可代报项目有效工时，仅可代报内部支持/培训/待派闲置' });
                          return;
                        }
                        setForm((prev) => ({
                          ...prev,
                          workCategory: '项目有效工时',
                          dispatchId: String(d.id),
                        }));
                      }}
                      className={`cursor-pointer transition-colors ${
                        isSelected ? 'bg-indigo-50/70' : 'hover:bg-slate-50'
                      }`}
                    >
                      <td className="px-3 py-2.5">
                        <span className="font-mono font-semibold">{d.dispatch_code}</span>
                        <span className="ml-1.5 text-slate-500">{d.week_code}</span>
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="font-medium text-slate-800">{d.project_name}</div>
                        <div className="text-slate-500">{d.stage_name}</div>
                      </td>
                      <td className="px-3 py-2.5 tabular-nums">{d.dispatch_hours}h</td>
                      <td className="px-3 py-2.5 tabular-nums">{d.cumulative_reported_hours}h</td>
                      <td className="px-3 py-2.5 tabular-nums font-semibold text-indigo-600">
                        {d.remaining_reportable_hours}h
                      </td>
                      <td className="px-3 py-2.5">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[11px] ${
                            d.dispatch_status === '超派工待协调'
                              ? 'bg-amber-100 text-amber-800'
                              : 'bg-emerald-50 text-emerald-700'
                          }`}
                        >
                          {d.dispatch_status}
                        </span>
                      </td>
                    </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
      )}

      {/* 下半区：报工明细与单级终审队列 */}
      {(() => {
        const canApproveRowFn = (t: any) => {
          const isPmSelf = Number(t.is_pm_self_timesheet || 0) === 1;
          const isSelfApplicant =
            Boolean(user.engineerId) && Number(t.engineer_id) === Number(user.engineerId);
          if (t.project_id) {
            if (user.role === 'admin') return true;
            if (user.role === 'dispatcher') return isPmSelf && !isSelfApplicant;
            if (user.role === 'pm') return Number(t.pm_user_id) === Number(user.id) && !isSelfApplicant;
            return false;
          }
          if (user.role === 'admin') return true;
          if (user.role === 'dispatcher') return !isSelfApplicant;
          return false;
        };
        const myPendingCount = canReview
          ? timesheets.filter((t) => t.status === '待审' && canApproveRowFn(t)).length
          : 0;
        const kw = tsSearch.trim().toLowerCase();
        const filteredTs = timesheets.filter((t) => {
          if (statusFilter === 'MY_PENDING') {
            if (!(t.status === '待审' && canApproveRowFn(t))) return false;
          } else if (statusFilter && t.status !== statusFilter) {
            return false;
          }
          if (tsCategoryFilter && t.work_category !== tsCategoryFilter) return false;
          if (!kw) return true;
          return (
            String(t.timesheet_code || '').toLowerCase().includes(kw) ||
            String(t.engineer_name || '').toLowerCase().includes(kw) ||
            String(t.project_name || '').toLowerCase().includes(kw) ||
            String(t.work_content || '').toLowerCase().includes(kw)
          );
        });
        const TS_PAGE_SIZE = 20;
        const maxPage = Math.max(0, Math.ceil(filteredTs.length / TS_PAGE_SIZE) - 1);
        const safePage = Math.min(tsPage, maxPage);
        const pagedTs = filteredTs.slice(
          safePage * TS_PAGE_SIZE,
          (safePage + 1) * TS_PAGE_SIZE
        );

        return (
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 sm:px-5 py-3.5 border-b border-slate-200">
          <h3 className="text-sm font-semibold text-slate-900">
            工时报工台账 ({filteredTs.length})
          </h3>
          <div className="flex flex-wrap items-center gap-2 text-xs w-full sm:w-auto">
            <div className="relative w-full sm:w-48">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                value={tsSearch}
                onChange={(e) => {
                  setTsSearch(e.target.value);
                  setTsPage(0);
                }}
                placeholder="搜单号 / 姓名 / 项目 / 内容..."
                className="pl-7 pr-2.5 py-1.5 sm:py-1 border border-slate-300 rounded-md w-full"
              />
            </div>
            <select
              value={tsCategoryFilter}
              onChange={(e) => {
                setTsCategoryFilter(e.target.value);
                setTsPage(0);
              }}
              className="px-2 py-1 border border-slate-300 rounded-md bg-white"
            >
              <option value="">全部工时分类</option>
              {WORK_CATEGORIES.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
            <div className="inline-flex items-center gap-1">
              <input
                type="month"
                value={ledgerMonth}
                onChange={(e) => {
                  setLedgerMonth(e.target.value);
                  setTsPage(0);
                }}
                className="px-2 py-1 border border-slate-300 rounded-md bg-white text-xs"
                title="按月份筛选报工台账"
              />
              {ledgerMonth && (
                <button
                  type="button"
                  onClick={() => {
                    setLedgerMonth('');
                    setTsPage(0);
                  }}
                  className="px-2 py-1 border border-slate-300 rounded-md bg-slate-50 hover:bg-slate-100 text-slate-600 cursor-pointer"
                >
                  全部月份
                </button>
              )}
            </div>
            {canReview && (
              <button
                onClick={() => {
                  setStatusFilter('MY_PENDING');
                  setTsPage(0);
                }}
                className={`px-2.5 py-1 rounded-md cursor-pointer inline-flex items-center gap-1 ${
                  statusFilter === 'MY_PENDING'
                    ? 'bg-amber-600 text-white'
                    : 'bg-amber-50 text-amber-800 border border-amber-200 hover:bg-amber-100'
                }`}
              >
                待我审核
                <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-white/80 text-amber-900 font-semibold tabular-nums">
                  {myPendingCount}
                </span>
              </button>
            )}
            {['', '待审', '通过', '驳回'].map((st) => (
              <button
                key={st}
                onClick={() => {
                  setStatusFilter(st);
                  setTsPage(0);
                }}
                className={`px-2.5 py-1 rounded-md cursor-pointer ${
                  statusFilter === st
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {st || '全部'}
              </button>
            ))}
          </div>
        </div>
        {ledgerOverflowHint && (
          <div className="px-5 py-2 bg-amber-50 border-b border-amber-100 text-[11px] text-amber-800">
            ⚠️ 当前筛选结果已达 2000 条展示上限，建议按月份、项目或关键字进一步缩小筛选范围。
          </div>
        )}
        {/* 移动端工时报工卡片列表 */}
        <div className="md:hidden divide-y divide-slate-100">
          {pagedTs.map((t) => {
            const canApproveRow = canApproveRowFn(t);
            const canWithdrawRow =
              (t.status === '待审' || t.status === '驳回') &&
              (user.role === 'admin' ||
                (Boolean(user.engineerId) &&
                  Number(t.engineer_id) === Number(user.engineerId)));
            const hasActions =
              (canReview &&
                (((t.status === '待审' || t.status === '驳回') && canApproveRow) ||
                  ((t.status === '待审' || t.status === '通过') && canApproveRow))) ||
              canWithdrawRow;
            return (
              <div
                key={t.id}
                className={`p-3.5 space-y-2 text-xs ${t.status === '待审' ? 'bg-amber-50/30' : ''}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-sm text-slate-900">
                        {t.engineer_name}
                      </span>
                      <span className="font-semibold text-sm text-indigo-700 tabular-nums">
                        {t.hours} h
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px]">
                        {t.report_cycle_type === '每周报工' ? '按周' : '按日'}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                      {t.timesheet_code} · {t.work_date} ({t.week_code})
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-1 shrink-0">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
                        t.status === '通过'
                          ? 'bg-emerald-100 text-emerald-700'
                          : t.status === '驳回'
                          ? 'bg-rose-100 text-rose-700'
                          : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {t.status}
                    </span>
                    {t.status === '待审' && (
                      <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px]">
                        {!t.project_id || Number(t.is_pm_self_timesheet) === 1 ? '待调度/管理员审核' : '待项目 PM 审核'}
                      </span>
                    )}
                  </div>
                </div>

                <div className="bg-slate-50 rounded-lg p-2.5 space-y-1 border border-slate-100">
                  <div className="font-medium text-slate-800 flex items-center gap-1.5 flex-wrap">
                    {Number(t.is_presales || 0) === 1 && (
                      <span className="px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 text-[10px] font-semibold">
                        售前
                      </span>
                    )}
                    <span>{t.project_name || '非项目工时'} · </span>
                    <span className="text-slate-500 font-normal">{t.work_category}</span>
                  </div>
                  {!t.project_id && t.week_non_project_reserved !== undefined && (
                    <div className="text-[11px] text-sky-700">
                      周预留 {t.week_non_project_reserved}h · 累计 {t.week_non_project_used}h
                      （过{t.week_non_project_approved}/待{t.week_non_project_pending}）
                      {t.week_non_project_exceed > 0 ? (
                        <span className="text-amber-700 font-medium">
                          {' '}
                          · 超额 {t.week_non_project_exceed}h
                        </span>
                      ) : null}
                    </div>
                  )}
                  <div className="text-slate-600 leading-relaxed">{t.work_content}</div>
                </div>

                {(t.approval_trigger_reason || t.approver_name || t.reject_reason) && (
                  <div className="space-y-0.5 text-[11px]">
                    {t.approval_trigger_reason && (
                      <div className="text-slate-500">{t.approval_trigger_reason}</div>
                    )}
                    {t.approver_name && (
                      <div className="text-slate-400">审批：{t.approver_name}</div>
                    )}
                    {t.reject_reason && (
                      <div className="text-rose-600 font-medium">驳回原因：{t.reject_reason}</div>
                    )}
                  </div>
                )}

                {hasActions && (
                  <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                    {canReview && (t.status === '待审' || t.status === '驳回') && canApproveRow && (
                      <button
                        type="button"
                        onClick={() => handleEditHours(t)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs cursor-pointer"
                      >
                        <Edit3 className="w-3.5 h-3.5" /> 改工时
                      </button>
                    )}
                    {canReview && (t.status === '待审' || t.status === '驳回') && canApproveRow && (
                      <button
                        type="button"
                        disabled={reviewingId === t.id}
                        onClick={() => handleReview(t.id, '通过')}
                        className="inline-flex items-center gap-1 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white rounded-lg text-xs font-medium cursor-pointer"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" /> {reviewingId === t.id ? '处理中' : '通过'}
                      </button>
                    )}
                    {canReview && (t.status === '待审' || t.status === '通过') && canApproveRow && (
                      <button
                        type="button"
                        onClick={() => handleReview(t.id, '驳回', t.status)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-medium cursor-pointer"
                      >
                        <XCircle className="w-3.5 h-3.5" /> {t.status === '通过' ? '退回重报' : '驳回'}
                      </button>
                    )}
                    {canWithdrawRow && (
                      <button
                        type="button"
                        onClick={() => handleWithdrawTimesheet(t)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-lg text-xs cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" /> 撤回
                      </button>
                    )}
                    {user.role === 'pm' &&
                      t.status === '待审' &&
                      Boolean(user.engineerId) &&
                      Number(t.engineer_id) === Number(user.engineerId) &&
                      (Number(t.is_pm_self_timesheet) === 1 || !t.project_id) && (
                        <span className="px-2 py-1 rounded bg-amber-50 text-amber-700 border border-amber-200 text-[11px]">
                          转调度/管理员审批
                        </span>
                      )}
                    {user.role === 'dispatcher' &&
                      t.status === '待审' &&
                      Boolean(user.engineerId) &&
                      Number(t.engineer_id) === Number(user.engineerId) && (
                        <span className="px-2 py-1 rounded bg-amber-50 text-amber-700 border border-amber-200 text-[11px]">
                          转管理员审批
                        </span>
                      )}
                  </div>
                )}
              </div>
            );
          })}
          {pagedTs.length === 0 && (
            <div className="px-3 py-8 text-center text-xs text-slate-400">
              暂无匹配的报工记录
            </div>
          )}
        </div>

        <div className="hidden md:block overflow-x-auto">
          <table className="w-full min-w-[780px] text-xs text-left">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-3 py-2.5">单号 / 日期</th>
                <th className="px-3 py-2.5">工程师</th>
                <th className="px-3 py-2.5">项目 / 工时分类</th>
                <th className="px-3 py-2.5">工时</th>
                <th className="px-3 py-2.5">工作内容</th>
                <th className="px-3 py-2.5">审批状态</th>
                <th className="px-3 py-2.5 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {pagedTs.map((t) => {
                const canApproveRow = canApproveRowFn(t);
                const canWithdrawRow =
                  (t.status === '待审' || t.status === '驳回') &&
                  (user.role === 'admin' ||
                    (Boolean(user.engineerId) &&
                      Number(t.engineer_id) === Number(user.engineerId)));
                return (
                <tr key={t.id} className={t.status === '待审' ? 'bg-amber-50/30' : ''}>
                  <td className="px-3 py-2.5">
                    <div className="font-mono font-semibold">{t.timesheet_code}</div>
                    <div className="text-slate-500">
                      {t.work_date} ({t.week_code})
                    </div>
                  </td>
                  <td className="px-3 py-2.5 font-medium text-slate-900">
                    {t.engineer_name}
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="font-medium text-slate-800 flex items-center gap-1.5 flex-wrap">
                      {Number(t.is_presales || 0) === 1 && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 font-semibold">
                          售前
                        </span>
                      )}
                      <span>{t.project_name || '非项目工时'}</span>
                    </div>
                    <div className="text-slate-500">{t.work_category}</div>
                    {!t.project_id && t.week_non_project_reserved !== undefined && (
                      <div className="text-[11px] text-sky-700 mt-0.5">
                        周预留 {t.week_non_project_reserved}h · 累计 {t.week_non_project_used}h
                        （过{t.week_non_project_approved}/待{t.week_non_project_pending}）
                        {t.week_non_project_exceed > 0 ? (
                          <span className="text-amber-700 font-medium">
                            {' '}
                            · 超额 {t.week_non_project_exceed}h
                          </span>
                        ) : null}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2.5 font-semibold text-indigo-700 tabular-nums">
                    <span>{t.hours} h</span>
                    <span className="ml-1.5 px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-normal">
                      {t.report_cycle_type === '每周报工' ? '按周' : '按日'}
                    </span>
                  </td>
                  <td className="px-3 py-2.5 max-w-xs text-slate-600">{t.work_content}</td>
                  <td className="px-3 py-2.5">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
                        t.status === '通过'
                          ? 'bg-emerald-100 text-emerald-700'
                          : t.status === '驳回'
                          ? 'bg-rose-100 text-rose-700'
                          : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {t.status}
                    </span>
                    {t.status === '待审' && (
                      <span className="ml-1.5 px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px]">
                        {!t.project_id || Number(t.is_pm_self_timesheet) === 1 ? '待调度/管理员审核' : '待项目 PM 审核'}
                      </span>
                    )}
                    {t.approval_trigger_reason && (
                      <div className="text-[11px] text-slate-500 mt-0.5">
                        {t.approval_trigger_reason}
                      </div>
                    )}
                    {t.approver_name && (
                      <div className="text-[11px] text-slate-400 mt-0.5">
                        审批：{t.approver_name}
                      </div>
                    )}
                    {t.reject_reason && (
                      <div className="text-rose-600 mt-0.5">{t.reject_reason}</div>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-right space-x-1.5 whitespace-nowrap">
                    {canReview && (
                      <>
                        {user.role === 'dispatcher' &&
                          Number(t.is_pm_self_timesheet || 0) === 1 &&
                          t.status === '待审' && (
                            <span className="inline-block px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 text-[10px]">
                              PM本人单
                            </span>
                          )}
                        {(t.status === '待审' || t.status === '驳回') && canApproveRow && (
                          <button
                            onClick={() => handleEditHours(t)}
                            className="inline-flex items-center gap-0.5 px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded cursor-pointer"
                            title="更正工时"
                          >
                            <Edit3 className="w-3 h-3" /> 改工时
                          </button>
                        )}
                        {(t.status === '待审' || t.status === '驳回') && canApproveRow && (
                          <button
                            disabled={reviewingId === t.id}
                            onClick={() => handleReview(t.id, '通过')}
                            className="inline-flex items-center gap-0.5 px-2 py-1 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white rounded cursor-pointer"
                          >
                            <CheckCircle2 className="w-3 h-3" /> {reviewingId === t.id ? '处理中' : '通过'}
                          </button>
                        )}
                        {(t.status === '待审' || t.status === '通过') && canApproveRow && (
                          <button
                            onClick={() => handleReview(t.id, '驳回', t.status)}
                            className="inline-flex items-center gap-0.5 px-2 py-1 bg-rose-600 hover:bg-rose-700 text-white rounded cursor-pointer"
                            title={t.status === '通过' ? '退回已通过报工单以便重报或改工时' : '驳回报工单'}
                          >
                            <XCircle className="w-3 h-3" /> {t.status === '通过' ? '退回重报' : '驳回'}
                          </button>
                        )}
                      </>
                    )}
                    {canWithdrawRow && (
                      <button
                        onClick={() => handleWithdrawTimesheet(t)}
                        className="inline-flex items-center gap-0.5 px-2 py-1 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded cursor-pointer"
                        title="撤回未通过的报工单"
                      >
                        <Trash2 className="w-3 h-3" /> 撤回
                      </button>
                    )}
                    {user.role === 'pm' &&
                      t.status === '待审' &&
                      Boolean(user.engineerId) &&
                      Number(t.engineer_id) === Number(user.engineerId) &&
                      (Number(t.is_pm_self_timesheet) === 1 || !t.project_id) && (
                        <span className="inline-block px-2 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 text-[11px]">
                          转调度/管理员审批
                        </span>
                      )}
                    {user.role === 'dispatcher' &&
                      t.status === '待审' &&
                      Boolean(user.engineerId) &&
                      Number(t.engineer_id) === Number(user.engineerId) && (
                        <span className="inline-block px-2 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 text-[11px]">
                          转管理员审批
                        </span>
                      )}
                  </td>
                </tr>
                );
              })}
              {pagedTs.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-3 py-8 text-center text-slate-400">
                    暂无匹配的报工记录
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {filteredTs.length > TS_PAGE_SIZE && (
          <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-slate-100 text-xs">
            <button
              type="button"
              disabled={safePage === 0}
              onClick={() => setTsPage(Math.max(0, safePage - 1))}
              className="px-3 py-1 bg-white border border-slate-300 rounded disabled:opacity-40 cursor-pointer"
            >
              上一页
            </button>
            <span className="text-slate-600 tabular-nums">
              第 {safePage + 1} / {maxPage + 1} 页
            </span>
            <button
              type="button"
              disabled={safePage >= maxPage}
              onClick={() => setTsPage(safePage + 1)}
              className="px-3 py-1 bg-white border border-slate-300 rounded disabled:opacity-40 cursor-pointer"
            >
              下一页
            </button>
          </div>
        )}
      </div>
        );
      })()}

      {/* 项目内批量代报弹窗 */}
      </div>
      {showBatchModal && (
        <div className="m-0! fixed inset-0 z-[60] bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-3xl max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4 text-sm">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="font-semibold text-slate-900">
                项目内批量代报（{weekCode} · 仅限本项目在组且已派工成员）
              </h3>
              <button
                onClick={() => setShowBatchModal(false)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleBatchSubmit} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">选择项目</label>
                  <select
                    value={batchProjectId}
                    onChange={(e) => loadBatchDispatches(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  >
                    <option value="">请选择项目...</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {Number(p.is_presales || 0) === 1 ? '[售前] ' : ''}
                        {p.name} ({p.team_code})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">代报周期（单人上限）</label>
                  <select
                    value={batchReportCycleType}
                    onChange={(e) => {
                      const nextCycle = e.target.value as '每周报工' | '每日报工';
                      setBatchReportCycleType(nextCycle);
                      if (batchProjectId) {
                        void loadBatchDispatches(batchProjectId, weekCode, nextCycle, batchWorkDate);
                      }
                    }}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="每周报工">每周报工（1 ~ 84h）</option>
                    <option value="每日报工">每日报工（1 ~ 24h）</option>
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">统一报工日期</label>
                  <input
                    type="date"
                    required
                    value={batchWorkDate}
                    onChange={(e) => {
                      const nextDate = e.target.value;
                      setBatchWorkDate(nextDate);
                      const nextWk = dateStrToWeekCode(nextDate);
                      if (nextWk && nextWk !== weekCode) {
                        setWeekCode(nextWk);
                      }
                      if (batchProjectId) {
                        void loadBatchDispatches(batchProjectId, nextWk || weekCode, batchReportCycleType, nextDate);
                      }
                    }}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
              </div>

              <div className="border border-slate-200 rounded-xl overflow-x-auto">
                <table className="w-full min-w-[560px] text-xs text-left">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-3 py-2">选</th>
                      <th className="px-3 py-2">工程师 / 派工单</th>
                      <th className="px-3 py-2">剩余可报</th>
                      <th className="px-3 py-2">代报工时(h)</th>
                      <th className="px-3 py-2">工作内容</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {batchRows.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="px-3 py-6 text-center text-slate-400">
                          该项目在 {weekCode} 暂无剩余可报派工单
                        </td>
                      </tr>
                    ) : (
                      batchRows.map((row, idx) => (
                        <tr key={row.dispatchId}>
                          <td className="px-3 py-2">
                            <input
                              type="checkbox"
                              checked={row.checked}
                              onChange={(e) => {
                                const next = [...batchRows];
                                next[idx] = { ...row, checked: e.target.checked };
                                setBatchRows(next);
                              }}
                            />
                          </td>
                          <td className="px-3 py-2">
                            <div className="font-medium text-slate-900">{row.engineerName}</div>
                            <div className="text-slate-500 font-mono flex items-center gap-1.5 flex-wrap">
                              <span>{row.dispatchCode}</span>
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-sans ${
                                  row.dateType === '工作日'
                                    ? 'bg-slate-100 text-slate-600'
                                    : 'bg-amber-50 text-amber-700 border border-amber-200'
                                }`}
                              >
                                {row.dateType}
                              </span>
                              {!isDispatchCompatibleWithBatch(row.dateType, batchReportCycleType, batchWorkDate) && (
                                <span className="text-[10px] font-sans text-rose-600">
                                  与当前周期/日期不匹配
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="px-3 py-2 tabular-nums">{row.remainingHours}h</td>
                          <td className="px-3 py-2">
                            <div className="flex items-center gap-1.5">
                              <input
                                type="number"
                                step="1"
                                min="1"
                                max={batchReportCycleType === '每周报工' ? 84 : 24}
                                value={row.hours}
                                onChange={(e) => {
                                  const next = [...batchRows];
                                  next[idx] = { ...row, hours: Number(e.target.value) };
                                  setBatchRows(next);
                                }}
                                className="w-20 px-2 py-1 border border-slate-300 rounded"
                              />
                              {row.hours > row.remainingHours && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 whitespace-nowrap">
                                  超余量 +{Math.round((row.hours - row.remainingHours) * 10) / 10}h
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="px-3 py-2">
                            <input
                              value={row.workContent}
                              onChange={(e) => {
                                const next = [...batchRows];
                                next[idx] = { ...row, workContent: e.target.value };
                                setBatchRows(next);
                              }}
                              className="w-full px-2 py-1 border border-slate-300 rounded"
                            />
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowBatchModal(false)}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={batchSubmitting}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer"
                >
                  {batchSubmitting ? '提交中...' : '批量提交并直接通过（免审批）'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 工程师申请周六 / 周日加班弹窗（路由所属项目 PM 审批） */}
      {showOvertimeModal && (
        <div className="m-0! fixed inset-0 z-[60] bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4 text-sm">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="font-semibold text-slate-900">
                申请周六 / 周日加班（{weekCode} · 由所选项目 PM 审批）
              </h3>
              <button
                onClick={() => setShowOvertimeModal(false)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSubmitOvertime} className="space-y-3 text-xs">
              <div className="p-3 bg-slate-50 rounded-lg border border-slate-200 grid grid-cols-1 sm:grid-cols-2 gap-3">
                {user.role === 'pm' && Boolean(quota?.satForeignLocked) && (
                  <div className="sm:col-span-2 p-2 bg-amber-50 text-amber-800 border border-amber-200 rounded text-[11px]">
                    周六加班已由其他项目经理申请/批准，不可查看详情或覆盖修改；您可正常维护下方周日加班。
                  </div>
                )}
                <div>
                  <label className="block font-medium text-slate-700 mb-1">周六加班工时 (h)</label>
                  <input
                    type="number"
                    min="0"
                    max="16"
                    step="0.5"
                    disabled={user.role === 'pm' && Boolean(quota?.satForeignLocked)}
                    value={overtimeForm.satOvertimeHours}
                    onChange={(e) =>
                      setOvertimeForm({ ...overtimeForm, satOvertimeHours: Number(e.target.value) })
                    }
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">所属项目（路由 PM）</label>
                  <select
                    disabled={user.role === 'pm' && Boolean(quota?.satForeignLocked)}
                    value={overtimeForm.satProjectId}
                    onChange={(e) =>
                      setOvertimeForm({ ...overtimeForm, satProjectId: e.target.value })
                    }
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                  >
                    <option value="">
                      {user.role === 'pm' && Boolean(quota?.satForeignLocked) ? '已由其他项目申请' : '请选择在组项目...'}
                    </option>
                    {activeProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {Number(p.is_presales || 0) === 1 ? '[售前] ' : ''}
                        {p.name} ({p.pm_name || 'PM'})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-2">
                  <label className="block font-medium text-slate-700 mb-1">周六加班事由</label>
                  <input
                    disabled={user.role === 'pm' && Boolean(quota?.satForeignLocked)}
                    value={overtimeForm.satOvertimeReason}
                    onChange={(e) =>
                      setOvertimeForm({ ...overtimeForm, satOvertimeReason: e.target.value })
                    }
                    placeholder={user.role === 'pm' && Boolean(quota?.satForeignLocked) ? '已由其他项目申请' : '填写加班任务说明'}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                  />
                </div>
                {user.role === 'pm' && Boolean(quota?.sunForeignLocked) && (
                  <div className="sm:col-span-2 p-2 bg-amber-50 text-amber-800 border border-amber-200 rounded text-[11px]">
                    周日加班已由其他项目经理申请/批准，不可查看详情或覆盖修改；您可正常维护上方周六加班。
                  </div>
                )}
                <div>
                  <label className="block font-medium text-slate-700 mb-1">周日例外加班工时 (h)</label>
                  <input
                    type="number"
                    min="0"
                    max="16"
                    step="0.5"
                    disabled={user.role === 'pm' && Boolean(quota?.sunForeignLocked)}
                    value={overtimeForm.sunOvertimeHours}
                    onChange={(e) =>
                      setOvertimeForm({ ...overtimeForm, sunOvertimeHours: Number(e.target.value) })
                    }
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">所属项目（路由 PM）</label>
                  <select
                    disabled={user.role === 'pm' && Boolean(quota?.sunForeignLocked)}
                    value={overtimeForm.sunProjectId}
                    onChange={(e) =>
                      setOvertimeForm({ ...overtimeForm, sunProjectId: e.target.value })
                    }
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                  >
                    <option value="">
                      {user.role === 'pm' && Boolean(quota?.sunForeignLocked) ? '已由其他项目申请' : '请选择在组项目...'}
                    </option>
                    {activeProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {Number(p.is_presales || 0) === 1 ? '[售前] ' : ''}
                        {p.name} ({p.pm_name || 'PM'})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-2">
                  <label className="block font-medium text-slate-700 mb-1">周日加班事由</label>
                  <input
                    disabled={user.role === 'pm' && Boolean(quota?.sunForeignLocked)}
                    value={overtimeForm.sunOvertimeReason}
                    onChange={(e) =>
                      setOvertimeForm({ ...overtimeForm, sunOvertimeReason: e.target.value })
                    }
                    placeholder={user.role === 'pm' && Boolean(quota?.sunForeignLocked) ? '已由其他项目申请' : '填写例外加班任务说明'}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowOvertimeModal(false)}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={otSubmitting}
                  className="px-4 py-2 bg-amber-500 hover:bg-amber-600 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer"
                >
                  {otSubmitting ? '提交中...' : '提交加班申请'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      <ActionDialog config={dialogConfig} onClose={() => setDialogConfig(null)} />
    </>
  );
};
