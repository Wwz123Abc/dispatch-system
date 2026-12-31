import React, { useEffect, useRef, useState } from 'react';
import {
  Plus,
  AlertTriangle,
  CheckCircle2,
  X,
  Download,
  SlidersHorizontal,
  Search,
} from 'lucide-react';
import { apiFetch, downloadCsv, fmtMoney, fmtPct, type CurrentUser } from '../api';
import {
  DISPATCH_TYPES,
  JOB_ROLES,
  EXP_LEVELS,
  DEFAULT_LEVEL_CONFIG,
  calcStandardRate,
  dateStrToWeekCode,
  getCurrentWeekCode,
  getIsoWeekDays as getSharedIsoWeekDays,
  formatWeekCodeRange,
  getLocalDateStr,
  getLocalDateOffsetStr,
  type ExpLevel,
} from '../shared/domain';
import { ActionDialog, type ActionDialogConfig } from '../components/ActionDialog';
import { EngineerTreePicker } from '../components/EngineerTreePicker';
import type { WecomDeptItem } from '../components/WecomDeptTreePicker';

function getIsoWeekDays(wc: string): { date: string; label: string; isWeekend: boolean }[] {
  const normWc = /^\d{4}-W\d{1,2}$/i.test(wc.trim())
    ? wc.trim()
    : dateStrToWeekCode(wc.trim()) || getCurrentWeekCode();
  const days = getSharedIsoWeekDays(normWc);
  const labels = ['一', '二', '三', '四', '五', '六', '日'];
  return days.map((date, idx) => ({
    date,
    label: labels[idx] || '',
    isWeekend: idx >= 5,
  }));
}

interface DispatchPageProps {
  user: CurrentUser;
}

export const DispatchPage: React.FC<DispatchPageProps> = ({ user }) => {
  const [tab, setTab] = useState<'dispatches' | 'quotas' | 'borrows' | 'claims'>(
    'dispatches'
  );
  const [dispSearch, setDispSearch] = useState('');
  const [dispStatusFilter, setDispStatusFilter] = useState('');
  const [dispPage, setDispPage] = useState(0);
  const [dialogConfig, setDialogConfig] = useState<ActionDialogConfig | null>(null);
  const [weekCode, setWeekCode] = useState(getCurrentWeekCode);
  const [dispatches, setDispatches] = useState<any[]>([]);
  const [quotas, setQuotas] = useState<any[]>([]);
  const [batchModalQuotas, setBatchModalQuotas] = useState<any[]>([]);
  const [borrows, setBorrows] = useState<any[]>([]);
  const [claims, setClaims] = useState<any[]>([]);
  const [projects, setProjects] = useState<any[]>([]);
  const [projectMembers, setProjectMembers] = useState<any[]>([]);
  const [projectStages, setProjectStages] = useState<any[]>([]);
  const [orgTree, setOrgTree] = useState<{
    departments: WecomDeptItem[];
    engineerDeptMap: Record<number, number[]>;
    source: string;
  }>({ departments: [], engineerDeptMap: {}, source: 'empty' });
  const [refreshingOrg, setRefreshingOrg] = useState(false);
  const [showAllStageCompare, setShowAllStageCompare] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [coordTarget, setCoordTarget] = useState<any>(null);
  const [coordAction, setCoordAction] = useState('确认放行');
  const [coordHours, setCoordHours] = useState(8);
  const [coordWeek, setCoordWeek] = useState(getCurrentWeekCode);
  const [coordNewEngId, setCoordNewEngId] = useState('');
  const [coordMembers, setCoordMembers] = useState<any[]>([]);
  const [coordNote, setCoordNote] = useState('');

  const [revTarget, setRevTarget] = useState<any>(null);
  const [revHours, setRevHours] = useState(8);
  const [revDueDate, setRevDueDate] = useState('');
  const [revReason, setRevReason] = useState('');

  const [quotaTarget, setQuotaTarget] = useState<any>(null);
  const [quotaForm, setQuotaForm] = useState({
    dutyStartDate: '',
    dutyEndDate: '',
    leaveHours: 0,
    nonProjectReservedHours: '' as string | number,
    satOvertimeHours: 0,
    satOvertimeReason: '',
    satOvertimeApprover: '',
    satProjectId: '',
    sunOvertimeHours: 0,
    sunOvertimeReason: '',
    sunOvertimeApprover: '',
    sunProjectId: '',
  });
  const [submitting, setSubmitting] = useState(false);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const projSelSeqRef = useRef(0);
  const coordSeqRef = useRef(0);
  const modalQuotaSeqRef = useRef(0);

  const [coreEngineers, setCoreEngineers] = useState<any[]>([]);
  const [levelUtilMap, setLevelUtilMap] = useState<Record<string, number>>({});
  const [showBorrowModal, setShowBorrowModal] = useState(false);
  const [borrowForm, setBorrowForm] = useState({
    engineerId: '',
    toProjectId: '',
    startDate: getLocalDateStr(),
    expectedReturnDate: getLocalDateOffsetStr(14),
    assignedJobRole: '系统工程师',
    riskAssessment: '',
  });
  const [toast, setToast] = useState<{ type: 'ok' | 'warn' | 'err'; text: string } | null>(
    null
  );

  const canDispatch =
    user.role === 'admin' || user.role === 'pm' || user.role === 'dispatcher';
  const canReviewBorrow = user.role === 'admin' || user.role === 'dispatcher';

  const [batchHeader, setBatchHeader] = useState({
    weekCode: getCurrentWeekCode(),
    projectId: '',
    dispatchType: '周计划',
    revisionReason: '',
  });
  const [batchRows, setBatchRows] = useState<
    {
      key: string;
      engineerId: string;
      stageName: string;
      jobRole: string;
      expLevel: string;
      dispatchHours: number;
      dispatchDates: string[];
      customDateInput: string;
      notes: string;
    }[]
  >([]);
  const [batchErr, setBatchErr] = useState('');

  const loadAll = async () => {
    const seq = ++loadSeqRef.current;
    try {
      const [dRes, qRes, bRes, cRes, pRes, eRes, bmRes, orgRes] = await Promise.all([
        apiFetch(`/api/dispatches?weekCode=${weekCode}`),
        apiFetch(`/api/weekly-quotas?weekCode=${weekCode}`),
        apiFetch('/api/borrow-requests'),
        apiFetch('/api/claims'),
        apiFetch('/api/projects'),
        apiFetch('/api/engineers?scope=basic'),
        apiFetch('/api/benchmarks'),
        apiFetch('/api/wecom/org-tree').catch(() => ({
          departments: [],
          engineerDeptMap: {},
          source: 'empty',
        })),
      ]);
      if (seq !== loadSeqRef.current) return;
      setOrgTree({
        departments: orgRes.departments || [],
        engineerDeptMap: orgRes.engineerDeptMap || {},
        source: orgRes.source || 'empty',
      });
      setDispatches(dRes.dispatches || []);
      setQuotas(qRes.quotas || []);
      setBorrows(bRes.requests || []);
      setClaims(cRes.claims || []);
      setProjects(pRes.projects || []);
      const uMap: Record<string, number> = {};
      for (const b of bmRes.benchmarks || []) {
        uMap[String(b.exp_level)] = Number(b.target_utilization || 0.8);
      }
      setLevelUtilMap(uMap);
      const cores = (eRes.engineers || []).filter(
        (e: any) => e.resource_type === 'CORE' && Number(e.is_active ?? 1) !== 0
      );
      setCoreEngineers(cores);
    } catch (err: any) {
      if (seq !== loadSeqRef.current) return;
      setToast({ type: 'err', text: err?.message || '加载派工协调数据失败' });
    }
  };

  const refreshOrgTree = async () => {
    setRefreshingOrg(true);
    try {
      const [orgRes, eRes] = await Promise.all([
        apiFetch('/api/wecom/org-tree?refresh=1'),
        apiFetch('/api/engineers?scope=basic'),
      ]);
      setOrgTree({
        departments: orgRes.departments || [],
        engineerDeptMap: orgRes.engineerDeptMap || {},
        source: orgRes.source || 'empty',
      });
      setCoreEngineers(
        (eRes.engineers || []).filter(
          (e: any) => e.resource_type === 'CORE' && Number(e.is_active ?? 1) !== 0
        )
      );
      if (orgRes.warning) {
        setToast({ type: 'err', text: orgRes.warning });
      } else {
        setToast({ type: 'ok', text: '企业微信组织架构已刷新' });
      }
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '刷新企微组织架构失败' });
    } finally {
      setRefreshingOrg(false);
    }
  };

  useEffect(() => {
    if (!/^\d{4}-W\d{2}$/i.test(weekCode.trim())) return;
    loadAll();
  }, [weekCode]);

  const makeBlankRow = (
    member?: any,
    stageName?: string,
    wc?: string
  ) => {
    const weekDays = getIsoWeekDays(wc || batchHeader.weekCode);
    return {
      key: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      engineerId: member ? String(member.engineer_id) : '',
      stageName: stageName || '',
      jobRole: member?.assigned_job_role || '机械',
      expLevel: member?.exp_level || '工程师',
      dispatchHours: 8,
      dispatchDates: weekDays.slice(0, 5).map((d) => d.date),
      customDateInput: '',
      notes: '',
    };
  };

  const handleProjectSelect = async (pid: string) => {
    const seq = ++projSelSeqRef.current;
    const proj = projects.find((p) => String(p.id) === pid);
    setBatchHeader((prev) => ({ ...prev, projectId: pid }));
    if (pid) {
      try {
        const pRes = await apiFetch(`/api/projects/${pid}`);
        if (seq !== projSelSeqRef.current) return;
        const active = (pRes.members || []).filter((m: any) => m.member_status === '在组');
        const stList = pRes.stages || [];
        setProjectMembers(active);
        setProjectStages(stList);
        const firstActiveStage = stList.find((s: any) => s.stage_status !== '已完成');
        const curStageObj = stList.find((s: any) => s.stage_name === proj?.current_stage && s.stage_status !== '已完成');
        const defStage = curStageObj?.stage_name || firstActiveStage?.stage_name || '';
        setBatchRows([makeBlankRow(active[0], defStage)]);
      } catch (err: any) {
        if (seq !== projSelSeqRef.current) return;
        setProjectMembers([]);
        setProjectStages([]);
        setBatchRows([]);
        setBatchErr(err?.message || '加载项目成员与阶段失败');
      }
    } else {
      setProjectMembers([]);
      setProjectStages([]);
      setBatchRows([]);
    }
  };

  const handleLoadAllMembers = () => {
    if (projectMembers.length === 0) return;
    const proj = projects.find((p) => String(p.id) === batchHeader.projectId);
    const firstActiveStage = projectStages.find((s: any) => s.stage_status !== '已完成');
    const curStageObj = projectStages.find((s: any) => s.stage_name === proj?.current_stage && s.stage_status !== '已完成');
    const defStage = curStageObj?.stage_name || firstActiveStage?.stage_name || '';
    setBatchRows(projectMembers.map((m) => makeBlankRow(m, defStage)));
  };

  const handleCreateDispatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setBatchErr('');
    setToast(null);
    if (!batchHeader.projectId || batchRows.length === 0) {
      setBatchErr('请先选择派工项目并至少添加 1 行派工明细');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch('/api/dispatches/batch', {
        method: 'POST',
        body: JSON.stringify({
          weekCode: batchHeader.weekCode,
          projectId: Number(batchHeader.projectId),
          dispatchType: batchHeader.dispatchType,
          revisionReason: batchHeader.revisionReason,
          items: batchRows.map((r) => ({
            engineerId: Number(r.engineerId),
            stageName: r.stageName,
            jobRole: r.jobRole,
            expLevel: r.expLevel,
            dispatchHours: Number(r.dispatchHours),
            dispatchDates: r.dispatchDates,
            notes: r.notes,
          })),
        }),
      });
      setShowCreate(false);
      setBatchHeader({ weekCode, projectId: '', dispatchType: '周计划', revisionReason: '' });
      setBatchRows([]);
      setProjectMembers([]);
      setProjectStages([]);
      await loadAll();
      setToast({
        type: res.overDispatchedCount > 0 ? 'warn' : 'ok',
        text: `批量派工成功！共生成 ${res.count} 条派工单${
          res.overDispatchedCount > 0
            ? `（其中 ${res.overDispatchedCount} 人触发“超派工待协调”，放行前不可报工）`
            : ''
        }`,
      });
    } catch (err: any) {
      setBatchErr(err?.message || '批量派工失败');
    } finally {
      setSubmitting(false);
    }
  };

  const openCoordModal = async (d: any) => {
    const seq = ++coordSeqRef.current;
    setCoordTarget(d);
    const isSelfCoord =
      user.role !== 'admin' && Boolean(user.engineerId) && Number(d.engineer_id) === Number(user.engineerId);
    setCoordAction(
      d.dispatch_status === '超派工待协调' && user.role !== 'pm' && !isSelfCoord
        ? '确认放行'
        : Number(d.dispatch_hours || 0) <= 1
        ? '已顺延'
        : '已减派'
    );
    setCoordHours(Math.max(1, Number(d.dispatch_hours || 1) - 1));
    setCoordNote('');
    setCoordNewEngId('');
    setCoordMembers([]);
    const curDays = getIsoWeekDays(d.week_code);
    if (curDays.length > 0) {
      const nextMon = new Date(`${curDays[0].date}T00:00:00Z`);
      nextMon.setUTCDate(nextMon.getUTCDate() + 7);
      const nextWk = getIsoWeekDays(nextMon.toISOString().slice(0, 10));
      if (nextWk.length > 0) {
        // compute YYYY-W## via ISO week helper if needed or keep simple
        const y = nextMon.getUTCFullYear();
        const thu = new Date(nextMon);
        thu.setUTCDate(thu.getUTCDate() + 3);
        const isoY = thu.getUTCFullYear();
        const jan4 = new Date(Date.UTC(isoY, 0, 4));
        const jan4Day = jan4.getUTCDay() || 7;
        const wk1Mon = new Date(jan4);
        wk1Mon.setUTCDate(jan4.getUTCDate() - jan4Day + 1);
        const wkNo = Math.floor((nextMon.getTime() - wk1Mon.getTime()) / (7 * 86400000)) + 1;
        setCoordWeek(`${isoY}-W${String(wkNo).padStart(2, '0')}`);
        void y;
      }
    }
    try {
      const mRes = await apiFetch(`/api/projects/${d.project_id}/members`);
      if (seq !== coordSeqRef.current) return;
      const others = (mRes.members || []).filter(
        (m: any) => m.member_status === '在组' && m.engineer_id !== d.engineer_id
      );
      setCoordMembers(others);
      if (others.length > 0) setCoordNewEngId(String(others[0].engineer_id));
    } catch (err: any) {
      if (seq !== coordSeqRef.current) return;
      setCoordMembers([]);
      setToast({ type: 'err', text: err?.message || '加载项目可替补成员失败' });
    }
  };

  const handleSubmitCoord = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!coordTarget || submitting) return;
    setSubmitting(true);
    try {
      await apiFetch(`/api/dispatches/${coordTarget.id}/coordinate`, {
        method: 'POST',
        body: JSON.stringify({
          coordAction,
          newHours: coordHours,
          newEngineerId: coordNewEngId ? Number(coordNewEngId) : undefined,
          newWeekCode: coordWeek,
          coordNote,
        }),
      });
      setCoordTarget(null);
      await loadAll();
      setToast({ type: 'ok', text: `协调动作「${coordAction}」已执行` });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '协调失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitRevision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!revTarget || submitting) return;
    setSubmitting(true);
    try {
      await apiFetch(`/api/dispatches/${revTarget.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          dispatchHours: revHours,
          dueDate: revDueDate,
          revisionReason: revReason,
        }),
      });
      setRevTarget(null);
      await loadAll();
      setToast({ type: 'ok', text: `派工单 ${revTarget.dispatch_code} 修订成功并已留痕` });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '修订失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveQuota = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quotaTarget || submitting) return;
    setSubmitting(true);
    try {
      const isSelfDispatcherQuota =
        user.role === 'dispatcher' &&
        Boolean(user.engineerId) &&
        Number(quotaTarget.engineerId) === Number(user.engineerId);
      const canEditBaseQuota =
        user.role === 'admin' || (user.role === 'dispatcher' && !isSelfDispatcherQuota);
      const isSatForeignLocked = user.role === 'pm' && Boolean(quotaTarget.satForeignLocked);
      const isSunForeignLocked = user.role === 'pm' && Boolean(quotaTarget.sunForeignLocked);
      const payload: Record<string, any> = {
        engineerId: quotaTarget.engineerId,
        weekCode,
        ...quotaForm,
      };
      if (canEditBaseQuota) {
        payload.nonProjectReservedHours =
          quotaForm.nonProjectReservedHours === ''
            ? null
            : Number(quotaForm.nonProjectReservedHours);
      } else {
        delete payload.nonProjectReservedHours;
        delete payload.dutyStartDate;
        delete payload.dutyEndDate;
        delete payload.leaveHours;
      }
      if (isSatForeignLocked) {
        delete payload.satOvertimeHours;
        delete payload.satProjectId;
        delete payload.satOvertimeReason;
        delete payload.satOvertimeApprover;
      }
      if (isSunForeignLocked) {
        delete payload.sunOvertimeHours;
        delete payload.sunProjectId;
        delete payload.sunOvertimeReason;
        delete payload.sunOvertimeApprover;
      }
      await apiFetch('/api/weekly-quotas', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setQuotaTarget(null);
      await loadAll();
      setToast({ type: 'ok', text: `已更新 ${quotaTarget.engineerName} 的周请假/加班/非项目额度` });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '保存失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleCreateBorrow = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      const res = await apiFetch('/api/borrow-requests', {
        method: 'POST',
        body: JSON.stringify({
          ...borrowForm,
          engineerId: Number(borrowForm.engineerId),
          toProjectId: Number(borrowForm.toProjectId),
        }),
      });
      setShowBorrowModal(false);
      setBorrowForm({
        engineerId: '',
        toProjectId: '',
        startDate: getLocalDateStr(),
        expectedReturnDate: getLocalDateOffsetStr(14),
        assignedJobRole: '系统工程师',
        riskAssessment: '',
      });
      await loadAll();
      setToast({ type: 'ok', text: `借用审批单 ${res.approvalCode} 已发起，等待调度审批` });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '发起借用失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleApproveOvertime = async (
    quotaId: number,
    dayType: 'sat' | 'sun',
    decision: '已批准' | '驳回'
  ) => {
    const key = `ot-${quotaId}-${dayType}`;
    if (busyActionKey) return;
    setBusyActionKey(key);
    try {
      await apiFetch(`/api/weekly-quotas/${quotaId}/approve-overtime`, {
        method: 'POST',
        body: JSON.stringify({ dayType, decision }),
      });
      await loadAll();
      setToast({ type: 'ok', text: `加班申请已${decision}` });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '加班审批失败' });
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleReviewBorrow = (id: number, decision: '通过' | '驳回' | '已归还') => {
    setDialogConfig({
      title: `Core 借用审批：${decision}`,
      description: `确认将该 Core 跨业务借用单标记为「${decision}」？`,
      confirmText: `确认${decision}`,
      tone: decision === '驳回' ? 'rose' : 'indigo',
      fields: [
        {
          key: 'comment',
          label: '审批意见 / 备注',
          type: 'textarea',
          defaultValue: decision === '驳回' ? '主业当前排期紧张，暂缓借出' : '同意跨业务借用',
        },
      ],
      onConfirm: async (vals) => {
        await apiFetch(`/api/borrow-requests/${id}/review`, {
          method: 'POST',
          body: JSON.stringify({ decision, comment: vals.comment || '' }),
        });
        await loadAll();
        setToast({ type: 'ok', text: `借用单已更新为：${decision}` });
      },
    });
  };

  const handleReviewClaim = async (id: number, decision: '已通过' | '已拒绝') => {
    if (busyActionKey) return;
    setBusyActionKey(`claim-${id}`);
    try {
      await apiFetch(`/api/claims/${id}/review`, {
        method: 'POST',
        body: JSON.stringify({
          decision,
          reviewComment: decision === '已通过' ? '欢迎加入项目组' : '暂不满足当前需求',
        }),
      });
      setToast({ type: 'ok', text: `认领申请已${decision}` });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '认领审批失败' });
    } finally {
      setBusyActionKey(null);
      await loadAll();
    }
  };

  const overDispatchCount = dispatches.filter(
    (d) => d.dispatch_status === '超派工待协调'
  ).length;
  const pendingBorrowCount = borrows.filter((b) => b.status === '待批').length;

  return (
    <>
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-slate-900">
            周派工调度、跨项目冲突与借用审批
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            派工工程师仅限该项目在组成员；超周容量标红“超派工待协调”（须经主管/调度岗协调确认后方可报工）
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={weekCode}
            onChange={(e) => setWeekCode(e.target.value)}
            className="px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white w-28 font-mono"
            placeholder="2026-W50"
          />
          {formatWeekCodeRange(weekCode) && (
            <span className="text-xs text-slate-600 bg-slate-100 px-2.5 py-1.5 rounded-lg tabular-nums whitespace-nowrap">
              {formatWeekCodeRange(weekCode)}
            </span>
          )}
          {canDispatch && (
            <>
              <button
                onClick={() =>
                  downloadCsv(`/api/exports/dispatches?weekCode=${weekCode}`, `dispatches_${weekCode}.csv`).catch(
                    (err: any) => setToast({ type: 'err', text: err?.message || '导出派工单失败' })
                  )
                }
                className="inline-flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 text-sm rounded-lg cursor-pointer"
              >
                <Download className="w-4 h-4" />
                导出派工
              </button>
              <button
                onClick={() => {
                  setBatchHeader({
                    weekCode,
                    projectId: '',
                    dispatchType: '周计划',
                    revisionReason: '',
                  });
                  setBatchRows([]);
                  setProjectMembers([]);
                  setProjectStages([]);
                  setBatchModalQuotas(quotas);
                  setBatchErr('');
                  setShowCreate(true);
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium rounded-lg cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                新增周派工
              </button>
            </>
          )}
        </div>
      </div>

      {toast && (
        <div
          className={`fixed top-4 right-4 z-[60] max-w-md shadow-lg flex items-center justify-between gap-3 p-3.5 rounded-xl border text-sm ${
            toast.type === 'warn'
              ? 'bg-amber-50 border-amber-300 text-amber-900'
              : toast.type === 'err'
              ? 'bg-rose-50 border-rose-200 text-rose-700'
              : 'bg-emerald-50 border-emerald-200 text-emerald-800'
          }`}
        >
          <div className="flex flex-wrap items-center gap-2">
            {toast.type === 'ok' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            )}
            <span>{toast.text}</span>
          </div>
          <button onClick={() => setToast(null)} className="text-xs underline cursor-pointer">
            关闭
          </button>
        </div>
      )}

      <div className="flex gap-1.5 sm:gap-2 overflow-x-auto whitespace-nowrap no-scrollbar border-b border-slate-200 text-xs sm:text-sm">
        {[
          {
            key: 'dispatches',
            label: `周派工与跨项目冲突 (${dispatches.length}${overDispatchCount ? ` · ${overDispatchCount}超派工` : ''})`,
          },
          { key: 'quotas', label: `周容量与周末加班审批 (${quotas.length})` },
          {
            key: 'borrows',
            label: `Core 借用审批单 (${borrows.length}${pendingBorrowCount ? ` · ${pendingBorrowCount}待批` : ''})`,
          },
          { key: 'claims', label: `浮动自主认领 (${claims.length})` },
        ].map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key as any)}
            className={`px-4 py-2.5 font-medium border-b-2 -mb-px cursor-pointer ${
              tab === t.key
                ? 'border-indigo-600 text-indigo-700'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Tab 1: 周派工与跨项目协调 */}
      {tab === 'dispatches' && (() => {
        const kw = dispSearch.trim().toLowerCase();
        const filteredDisps = dispatches.filter((d) => {
          if (dispStatusFilter && d.dispatch_status !== dispStatusFilter) return false;
          if (!kw) return true;
          return (
            String(d.dispatch_code || '').toLowerCase().includes(kw) ||
            String(d.engineer_name || '').toLowerCase().includes(kw) ||
            String(d.project_name || '').toLowerCase().includes(kw) ||
            String(d.stage_name || '').toLowerCase().includes(kw)
          );
        });
        const DISP_PAGE_SIZE = 15;
        const dispMaxPage = Math.max(0, Math.ceil(filteredDisps.length / DISP_PAGE_SIZE) - 1);
        const dispSafePage = Math.min(dispPage, dispMaxPage);
        const pagedDisps = filteredDisps.slice(
          dispSafePage * DISP_PAGE_SIZE,
          (dispSafePage + 1) * DISP_PAGE_SIZE
        );

        return (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-slate-200 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  value={dispSearch}
                  onChange={(e) => {
                    setDispSearch(e.target.value);
                    setDispPage(0);
                  }}
                  placeholder="搜派工单号 / 工程师 / 项目 / 阶段..."
                  className="pl-7 pr-3 py-1.5 border border-slate-300 rounded-lg w-60"
                />
              </div>
              <select
                value={dispStatusFilter}
                onChange={(e) => {
                  setDispStatusFilter(e.target.value);
                  setDispPage(0);
                }}
                className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
              >
                <option value="">全部状态</option>
                {['已派工', '超派工待协调', '已完成', '已撤销'].map((st) => (
                  <option key={st} value={st}>{st}</option>
                ))}
              </select>
            </div>
            <span className="text-slate-500">共 {filteredDisps.length} 条派工记录</span>
          </div>
          <div className="overflow-x-auto">
          <table className="w-full min-w-[780px] text-xs text-left">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-3 py-3">派工单 / 类型</th>
                <th className="px-3 py-3">工程师</th>
                <th className="px-3 py-3">项目 / 阶段</th>
                <th className="px-3 py-3">派工 / 已报 / 剩余</th>
                <th className="px-3 py-3">周容量核查 (合计/上限/余量)</th>
                <th className="px-3 py-3">跨项目冲突清单</th>
                <th className="px-3 py-3">截止日 / 状态</th>
                {canDispatch && <th className="px-3 py-3 text-right">协调</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {pagedDisps.map((d) => (
                <tr
                  key={d.id}
                  className={d.dispatch_status === '超派工待协调' ? 'bg-rose-50/40' : ''}
                >
                  <td className="px-3 py-3">
                    <div className="font-mono font-semibold text-slate-900">
                      {d.dispatch_code}
                    </div>
                    <div className="text-slate-500 mt-0.5">
                      {d.dispatch_type} · {d.date_type}
                    </div>
                    {Array.isArray(d.dispatch_dates) && d.dispatch_dates.length > 0 && (
                      <div className="text-[10px] text-slate-400 mt-0.5 font-mono">
                        {d.dispatch_dates.map((dt: string) => dt.slice(5)).join(', ')}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-3">
                    <div className="font-medium text-slate-900">{d.engineer_name}</div>
                    <div className="text-slate-500">
                      {d.job_role}-{d.exp_level}
                      {user.role !== 'engineer' && d.unit_rate !== undefined && (
                        <span> ({fmtMoney(d.unit_rate)}/h)</span>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-3">
                    <div className="font-medium text-slate-800 flex items-center gap-1.5 flex-wrap">
                      {Number(d.is_presales || 0) === 1 && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 font-semibold">
                          售前
                        </span>
                      )}
                      <span>{d.project_name}</span>
                    </div>
                    <div className="text-slate-500">{d.stage_name}</div>
                  </td>
                  <td className="px-3 py-3 tabular-nums">
                    <div className="font-semibold text-slate-900">{d.dispatch_hours}h</div>
                    <div className="text-slate-500">
                      已报 {d.cumulative_reported_hours}h · 余 {d.remaining_reportable_hours}h
                    </div>
                  </td>
                  <td className="px-3 py-3 tabular-nums">
                    <div
                      className={`font-semibold ${
                        d.is_over_dispatched ? 'text-rose-600' : 'text-emerald-700'
                      }`}
                    >
                      {d.week_dispatched_total} / {d.week_dispatch_limit}h
                    </div>
                    <div className="text-slate-500">
                      余量 {d.week_dispatch_remaining}h
                    </div>
                  </td>
                  <td className="px-3 py-3">
                    {(d.cross_project_conflicts || []).length === 0 ? (
                      <span className="text-slate-400">无跨项目冲突</span>
                    ) : (
                      <div className="space-y-0.5">
                        {d.cross_project_conflicts.map((c: any) => (
                          <div key={c.project_code} className="text-slate-700">
                            • {c.project_name} ({c.hours}h)
                          </div>
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-3">
                    <div className={d.is_overdue ? 'text-amber-700 font-semibold' : 'text-slate-700'}>
                      {d.due_date} {d.is_overdue && '(已逾期)'}
                    </div>
                    <span
                      className={`inline-block mt-1 px-2 py-0.5 rounded-full text-[11px] font-medium ${
                        d.dispatch_status === '超派工待协调'
                          ? 'bg-rose-100 text-rose-700'
                          : d.dispatch_status === '已完成'
                          ? 'bg-emerald-100 text-emerald-700'
                          : 'bg-indigo-50 text-indigo-700'
                      }`}
                    >
                      {d.dispatch_status}
                    </span>
                  </td>
                  {canDispatch && (
                    <td className="px-3 py-3 text-right space-x-1 whitespace-nowrap">
                      {d.dispatch_status === '已完成' || d.dispatch_status === '已撤销' ? (
                        <span className="text-[11px] text-slate-400">已终态锁定</span>
                      ) : user.role === 'pm' && Number(d.pm_user_id || 0) !== Number(user.id) ? (
                        <span className="text-[11px] text-slate-400">仅所属 PM 可操作</span>
                      ) : (
                        <>
                          <button
                            onClick={() => {
                              setRevTarget(d);
                              setRevHours(d.dispatch_hours);
                              setRevDueDate(d.due_date);
                              setRevReason('');
                            }}
                            className="px-2 py-1 bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 rounded-md cursor-pointer"
                          >
                            修订
                          </button>
                          <button
                            onClick={() => openCoordModal(d)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md cursor-pointer"
                          >
                            <SlidersHorizontal className="w-3 h-3" />
                            协调
                          </button>
                        </>
                      )}
                    </td>
                  )}
                </tr>
              ))}
              {pagedDisps.length === 0 && (
                <tr>
                  <td colSpan={canDispatch ? 8 : 7} className="px-3 py-8 text-center text-slate-400">
                    暂无匹配的派工记录
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          </div>
          {filteredDisps.length > DISP_PAGE_SIZE && (
            <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-slate-100 text-xs">
              <button
                type="button"
                disabled={dispSafePage === 0}
                onClick={() => setDispPage(Math.max(0, dispSafePage - 1))}
                className="px-3 py-1 bg-white border border-slate-300 rounded disabled:opacity-40 cursor-pointer"
              >
                上一页
              </button>
              <span className="text-slate-600 tabular-nums">
                第 {dispSafePage + 1} / {dispMaxPage + 1} 页
              </span>
              <button
                type="button"
                disabled={dispSafePage >= dispMaxPage}
                onClick={() => setDispPage(dispSafePage + 1)}
                className="px-3 py-1 bg-white border border-slate-300 rounded disabled:opacity-40 cursor-pointer"
              >
                下一页
              </button>
            </div>
          )}
        </div>
        );
      })()}

      {/* Tab 2: 周容量与周末加班审批 */}
      {tab === 'quotas' && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
          <table className="w-full min-w-[720px] text-xs text-left">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-3 py-3">工程师 / 等级</th>
                <th className="px-3 py-3">在岗区间 / 请假</th>
                <th className="px-3 py-3">周六 / 周日加班申请</th>
                <th className="px-3 py-3">周可报上限 × 利用率</th>
                <th className="px-3 py-3">周派工合计 / 余量</th>
                <th className="px-3 py-3">周已报 / 剩余额度</th>
                <th className="px-3 py-3">非项目预留免审额度</th>
                {canDispatch && <th className="px-3 py-3 text-right">维护</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {quotas.map((q) => (
                <tr key={q.engineerId} className={q.isOverDispatched ? 'bg-rose-50/40' : ''}>
                  <td className="px-3 py-3 font-medium text-slate-900">
                    {q.engineerName}
                    <span className="ml-1.5 text-slate-500 font-normal">({q.expLevel})</span>
                  </td>
                  <td className="px-3 py-3 text-slate-600">
                    <div>
                      {q.dutyStartDate} ~ {q.dutyEndDate}
                    </div>
                    <div>请假：{q.leaveHours}h</div>
                  </td>
                  <td className="px-3 py-3 space-y-1">
                    {q.satOvertimeHours > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span>
                          周六 {q.satOvertimeHours}h ({q.satOvertimeStatus})
                          {q.satProjectName ? ` · ${q.satProjectName}` : ''}
                        </span>
                        {q.satOvertimeStatus === '待批' &&
                          !(
                            user.role !== 'admin' &&
                            Boolean(user.engineerId) &&
                            Number(q.engineerId) === Number(user.engineerId)
                          ) &&
                          (user.role === 'admin' ||
                            (user.role === 'dispatcher' && q.satIsPmSelf) ||
                            (user.role === 'pm' && q.satProjectPmUserId === user.id && !q.satIsPmSelf)) && (
                            <>
                              <button
                                onClick={() => handleApproveOvertime(q.quotaId, 'sat', '已批准')}
                                className="px-1.5 py-0.5 bg-emerald-600 text-white rounded cursor-pointer"
                              >
                                批准
                              </button>
                              <button
                                onClick={() => handleApproveOvertime(q.quotaId, 'sat', '驳回')}
                                className="px-1.5 py-0.5 bg-rose-600 text-white rounded cursor-pointer"
                              >
                                驳回
                              </button>
                            </>
                          )}
                        {q.satOvertimeStatus === '待批' &&
                          user.role !== 'admin' &&
                          Boolean(user.engineerId) &&
                          Number(q.engineerId) === Number(user.engineerId) && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 text-[10px]">
                              本人加班（待他人/管理员审批）
                            </span>
                          )}
                      </div>
                    )}
                    {q.sunOvertimeHours > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span>
                          周日 {q.sunOvertimeHours}h ({q.sunOvertimeStatus})
                          {q.sunProjectName ? ` · ${q.sunProjectName}` : ''}
                        </span>
                        {q.sunOvertimeStatus === '待批' &&
                          !(
                            user.role !== 'admin' &&
                            Boolean(user.engineerId) &&
                            Number(q.engineerId) === Number(user.engineerId)
                          ) &&
                          (user.role === 'admin' ||
                            (user.role === 'dispatcher' && q.sunIsPmSelf) ||
                            (user.role === 'pm' && q.sunProjectPmUserId === user.id && !q.sunIsPmSelf)) && (
                            <>
                              <button
                                onClick={() => handleApproveOvertime(q.quotaId, 'sun', '已批准')}
                                className="px-1.5 py-0.5 bg-emerald-600 text-white rounded cursor-pointer"
                              >
                                批准
                              </button>
                              <button
                                onClick={() => handleApproveOvertime(q.quotaId, 'sun', '驳回')}
                                className="px-1.5 py-0.5 bg-rose-600 text-white rounded cursor-pointer"
                              >
                                驳回
                              </button>
                            </>
                          )}
                        {q.sunOvertimeStatus === '待批' &&
                          user.role !== 'admin' &&
                          Boolean(user.engineerId) &&
                          Number(q.engineerId) === Number(user.engineerId) && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 text-[10px]">
                              本人加班（待他人/管理员审批）
                            </span>
                          )}
                      </div>
                    )}
                    {q.satOvertimeHours === 0 && q.sunOvertimeHours === 0 && (
                      <span className="text-slate-400">无加班申请</span>
                    )}
                  </td>
                  <td className="px-3 py-3 tabular-nums">
                    <div>
                      {q.maxReportableHours}h × {fmtPct(q.targetUtilization)} ={' '}
                      <strong className="text-indigo-700">{q.recommendedQuota}h</strong>
                    </div>
                  </td>
                  <td className="px-3 py-3 tabular-nums">
                    <span className={q.isOverDispatched ? 'text-rose-600 font-semibold' : ''}>
                      {q.dispatchedHours}h（余 {q.dispatchRemainingCapacity}h）
                    </span>
                  </td>
                  <td className="px-3 py-3 tabular-nums">
                    {q.reportedHours}h / 余 {q.remainingReportQuota}h
                  </td>
                  <td className="px-3 py-3 tabular-nums">
                    <div className="font-medium text-slate-800">
                      预留 {q.nonProjectReservedHours}h
                      {q.nonProjectReservedIsCustom ? (
                        <span className="ml-1 text-[10px] text-indigo-600">（自定义）</span>
                      ) : (
                        <span className="ml-1 text-[10px] text-slate-400">（默认）</span>
                      )}
                    </div>
                    <div
                      className={
                        q.nonProjectExceedHours > 0
                          ? 'text-amber-700 font-medium'
                          : 'text-slate-500'
                      }
                    >
                      已占 {q.nonProjectReportedHours}h（待审 {q.nonProjectPendingHours}h）/ 剩{' '}
                      {q.nonProjectRemainingQuota}h
                      {q.nonProjectExceedHours > 0 ? ` · 超 ${q.nonProjectExceedHours}h` : ''}
                    </div>
                  </td>
                  {canDispatch && (
                    <td className="px-3 py-3 text-right">
                      {(user.role !== 'pm' ||
                        Number(q.engineerId) === Number(user.engineerId || -1) ||
                        (q.activeProjects || []).some((p: any) =>
                          projects.some((mp: any) => Number(mp.id) === Number(p.id) && Number(mp.pm_user_id) === Number(user.id))
                        )) && (
                      <button
                        onClick={() => {
                          setQuotaTarget(q);
                          const selectableProjs =
                            user.role === 'pm' && Number(q.engineerId) !== Number(user.engineerId || -1)
                              ? (q.activeProjects || []).filter((p: any) =>
                                  projects.some((mp: any) => Number(mp.id) === Number(p.id) && Number(mp.pm_user_id) === Number(user.id))
                                )
                              : q.activeProjects || [];
                          const defProj = selectableProjs[0];
                          const isSatLockedForPm = user.role === 'pm' && Boolean(q.satForeignLocked);
                          const isSunLockedForPm = user.role === 'pm' && Boolean(q.sunForeignLocked);
                          setQuotaForm({
                            dutyStartDate: q.dutyStartDate,
                            dutyEndDate: q.dutyEndDate,
                            leaveHours: q.leaveHours,
                            nonProjectReservedHours: q.nonProjectReservedIsCustom
                              ? q.nonProjectReservedHours
                              : '',
                            satOvertimeHours: q.satOvertimeHours,
                            satOvertimeReason: isSatLockedForPm ? '' : q.satOvertimeReason || '',
                            satOvertimeApprover: isSatLockedForPm
                              ? ''
                              : q.satOvertimeApprover || defProj?.pm_name || user.displayName,
                            satProjectId: isSatLockedForPm
                              ? ''
                              : q.satProjectId
                              ? String(q.satProjectId)
                              : defProj?.id
                              ? String(defProj.id)
                              : '',
                            sunOvertimeHours: q.sunOvertimeHours,
                            sunOvertimeReason: isSunLockedForPm ? '' : q.sunOvertimeReason || '',
                            sunOvertimeApprover: isSunLockedForPm
                              ? ''
                              : q.sunOvertimeApprover || defProj?.pm_name || user.displayName,
                            sunProjectId: isSunLockedForPm
                              ? ''
                              : q.sunProjectId
                              ? String(q.sunProjectId)
                              : defProj?.id
                              ? String(defProj.id)
                              : '',
                          });
                        }}
                        className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded cursor-pointer"
                      >
                        请假 / 加班
                      </button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Tab 3: Core 跨业务借用审批单 */}
      {tab === 'borrows' && (
        <div className="space-y-3">
          {canDispatch && (
            <div className="flex justify-end">
              <button
                onClick={() => {
                  const activeProj = projects.find(
                    (p) =>
                      p.status === '进行中' &&
                      (user.role !== 'pm' || Number(p.pm_user_id || 0) === Number(user.id))
                  );
                  const firstCore = coreEngineers[0];
                  setBorrowForm({
                    engineerId: firstCore?.id ? String(firstCore.id) : '',
                    assignedJobRole: firstCore?.job_role || '系统工程师',
                    toProjectId: activeProj?.id ? String(activeProj.id) : '',
                    startDate: getLocalDateStr(),
                    expectedReturnDate: getLocalDateOffsetStr(14),
                    riskAssessment: '',
                  });
                  setShowBorrowModal(true);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium rounded-lg cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> 发起 Core 借用申请
              </button>
            </div>
          )}
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
          <table className="w-full min-w-[760px] text-xs text-left">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-3 py-3">审批单号</th>
                <th className="px-3 py-3">Core 工程师 / 原业务</th>
                <th className="px-3 py-3">借入项目 / 业务线</th>
                <th className="px-3 py-3">借出 ~ 预计归还</th>
                <th className="px-3 py-3">主业风险评估</th>
                <th className="px-3 py-3">状态 / 审批人</th>
                {canReviewBorrow && <th className="px-3 py-3 text-right">审批操作</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {borrows.map((b) => (
                <tr key={b.id} className={b.status === '待批' ? 'bg-amber-50/40' : ''}>
                  <td className="px-3 py-3 font-mono font-semibold">{b.approval_code}</td>
                  <td className="px-3 py-3">
                    <div className="font-medium text-slate-900">{b.engineer_name}</div>
                    <div className="text-slate-500">{b.from_business}</div>
                  </td>
                  <td className="px-3 py-3">
                    <div className="font-medium text-slate-800 flex items-center gap-1.5 flex-wrap">
                      {Number(b.to_project_is_presales || 0) === 1 && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 font-semibold">
                          售前
                        </span>
                      )}
                      <span>{b.to_project_name}</span>
                    </div>
                    <div className="text-slate-500">{b.to_business}</div>
                  </td>
                  <td className="px-3 py-3 tabular-nums">
                    {b.start_date} ~ {b.expected_return_date}
                  </td>
                  <td className="px-3 py-3 max-w-xs text-slate-600">{b.risk_assessment}</td>
                  <td className="px-3 py-3">
                    <span
                      className={`px-2 py-0.5 rounded-full font-medium ${
                        b.status === '待批'
                          ? 'bg-amber-100 text-amber-800'
                          : b.status === '通过'
                          ? 'bg-emerald-100 text-emerald-700'
                          : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      {b.status}
                    </span>
                    {b.approver_name && (
                      <div className="text-slate-400 mt-0.5">{b.approver_name}</div>
                    )}
                  </td>
                  {canReviewBorrow && (
                    <td className="px-3 py-3 text-right space-x-1.5 whitespace-nowrap">
                      {user.role === 'dispatcher' &&
                      Boolean(user.engineerId) &&
                      Number(b.engineer_id) === Number(user.engineerId) ? (
                        <span className="text-[11px] text-amber-700">本人借用（待管理员处理）</span>
                      ) : (
                        <>
                          {b.status === '待批' && (
                            <>
                              <button
                                onClick={() => handleReviewBorrow(b.id, '通过')}
                                className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded cursor-pointer"
                              >
                                批准
                              </button>
                              <button
                                onClick={() => handleReviewBorrow(b.id, '驳回')}
                                className="px-2.5 py-1 bg-rose-600 hover:bg-rose-700 text-white rounded cursor-pointer"
                              >
                                驳回
                              </button>
                            </>
                          )}
                          {b.status === '通过' && (
                            <button
                              onClick={() => handleReviewBorrow(b.id, '已归还')}
                              className="px-2.5 py-1 bg-slate-700 hover:bg-slate-800 text-white rounded cursor-pointer"
                            >
                              标记归还
                            </button>
                          )}
                        </>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </div>
      )}

      {/* Tab 4: 浮动工程师自主认领审批 */}
      {tab === 'claims' && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
          <table className="w-full min-w-[680px] text-xs text-left">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-3 py-3">申请工程师</th>
                <th className="px-3 py-3">目标开放项目</th>
                <th className="px-3 py-3">申报岗位 / 周可投入</th>
                <th className="px-3 py-3">自荐说明</th>
                <th className="px-3 py-3">状态</th>
                {canDispatch && <th className="px-3 py-3 text-right">操作</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {claims.map((c) => (
                <tr key={c.id}>
                  <td className="px-3 py-3 font-medium">
                    {c.engineer_name} ({c.exp_level})
                  </td>
                  <td className="px-3 py-3">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {Number(c.is_presales || 0) === 1 && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 font-semibold">
                          售前
                        </span>
                      )}
                      <span>{c.project_name}</span>
                    </div>
                  </td>
                  <td className="px-3 py-3">
                    {c.apply_job_role} · {c.available_hours_per_week}h/周
                  </td>
                  <td className="px-3 py-3 text-slate-600">{c.apply_note}</td>
                  <td className="px-3 py-3">{c.status}</td>
                  {canDispatch && (
                    <td className="px-3 py-3 text-right space-x-1.5">
                      {c.status === '待确认' &&
                        (user.role !== 'admin' &&
                        Boolean(user.engineerId) &&
                        Number(c.engineer_id) === Number(user.engineerId) ? (
                          <span className="text-[11px] text-amber-700">本人申请（待他人/管理员审批）</span>
                        ) : (
                          <>
                            <button
                              onClick={() => handleReviewClaim(c.id, '已通过')}
                              className="px-2.5 py-1 bg-emerald-600 text-white rounded cursor-pointer"
                            >
                              同意入组
                            </button>
                            <button
                              onClick={() => handleReviewClaim(c.id, '已拒绝')}
                              className="px-2.5 py-1 bg-rose-600 text-white rounded cursor-pointer"
                            >
                              拒绝
                            </button>
                          </>
                        ))}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>

      {/* 新增周派工弹窗（多人多行 + 自由日期选择） */}
      {showCreate && (
        <div className="fixed inset-0 m-0! z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-6xl max-h-[92vh] overflow-y-auto">
            <div className="flex items-center justify-between px-4 sm:px-6 py-4 border-b border-slate-200">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  新增周派工登记（多人多行批量派工 · 自由日期选择）
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  整批原子提交：全行校验通过后一次性生成派工单，包含周六/周日将按当周加班审批状态自动计算 1.5× 倍率
                </p>
              </div>
              <button
                onClick={() => {
                  setShowCreate(false);
                  setBatchHeader({ weekCode, projectId: '', dispatchType: '周计划', revisionReason: '' });
                  setBatchRows([]);
                  setProjectMembers([]);
                  setProjectStages([]);
                }}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateDispatch} className="p-6 space-y-4 text-xs">
              {batchErr && (
                <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 font-medium">
                  {batchErr}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 bg-slate-50 p-4 rounded-xl border border-slate-200">
                <div>
                  <div className="flex items-center justify-between gap-1 mb-1">
                    <label className="font-medium text-slate-700">派工周次 *</label>
                    {formatWeekCodeRange(batchHeader.weekCode) && (
                      <span className="text-[10px] text-slate-500 tabular-nums whitespace-nowrap">
                        {formatWeekCodeRange(batchHeader.weekCode)}
                      </span>
                    )}
                  </div>
                  <input
                    required
                    value={batchHeader.weekCode}
                    onChange={(e) => {
                      const nextWk = e.target.value;
                      setBatchHeader({ ...batchHeader, weekCode: nextWk });
                      if (/^\d{4}-W\d{2}$/i.test(nextWk.trim())) {
                        const cleanModalWk = nextWk.trim().toUpperCase();
                        const weekDays = getIsoWeekDays(cleanModalWk).slice(0, 5).map((d) => d.date);
                        if (weekDays.length > 0) {
                          setBatchRows((prev) => prev.map((r) => ({ ...r, dispatchDates: weekDays })));
                        }
                        if (cleanModalWk === weekCode) {
                          modalQuotaSeqRef.current++;
                          setBatchModalQuotas(quotas);
                        } else {
                          const qSeq = ++modalQuotaSeqRef.current;
                          apiFetch(`/api/weekly-quotas?weekCode=${encodeURIComponent(cleanModalWk)}`)
                            .then((qRes) => {
                              if (qSeq !== modalQuotaSeqRef.current) return;
                              if (Array.isArray(qRes.quotas)) setBatchModalQuotas(qRes.quotas);
                            })
                            .catch((err: any) => {
                              if (qSeq !== modalQuotaSeqRef.current) return;
                              setBatchErr(err?.message || `加载 ${cleanModalWk} 周配额失败`);
                            });
                        }
                      }
                    }}
                    className="w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white font-mono"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block font-medium text-slate-700 mb-1">派工项目 *</label>
                  <select
                    required
                    value={batchHeader.projectId}
                    onChange={(e) => handleProjectSelect(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="">请选择项目（自动加载在组成员与阶段）...</option>
                    {projects
                      .filter(
                        (p) =>
                          p.status === '进行中' &&
                          (user.role !== 'pm' || Number(p.pm_user_id || 0) === Number(user.id))
                      )
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {Number(p.is_presales || 0) === 1 ? '[售前] ' : ''}
                          {p.project_code} · {p.name} ({p.team_code})
                        </option>
                      ))}
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">派工类型</label>
                  <select
                    value={batchHeader.dispatchType}
                    onChange={(e) =>
                      setBatchHeader({ ...batchHeader, dispatchType: e.target.value })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  >
                    {DISPATCH_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>
                {batchHeader.dispatchType === '临时增补' && (
                  <div className="sm:col-span-4">
                    <label className="block font-medium text-amber-800 mb-1">
                      临时增补 / 异常修订原因 *
                    </label>
                    <input
                      required
                      value={batchHeader.revisionReason}
                      onChange={(e) =>
                        setBatchHeader({ ...batchHeader, revisionReason: e.target.value })
                      }
                      placeholder="请填写插单、故障或加急原因"
                      className="w-full px-3 py-2 border border-amber-300 rounded-lg bg-white"
                    />
                  </div>
                )}
              </div>

              {batchHeader.projectId && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-slate-600">
                    该项目当前在组成员：<strong>{projectMembers.length}</strong> 人 · 已选{' '}
                    <strong>{batchRows.length}</strong> 行
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={handleLoadAllMembers}
                      className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-medium rounded-lg cursor-pointer"
                    >
                      一键载入全部在组成员
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const proj = projects.find(
                          (p) => String(p.id) === batchHeader.projectId
                        );
                        const activeStage =
                          projectStages.find(
                            (s: any) =>
                              s.stage_name === proj?.current_stage && s.stage_status !== '已完成'
                          ) ||
                          projectStages.find((s: any) => s.stage_status !== '已完成') ||
                          projectStages[0];
                        setBatchRows((prev) => [
                          ...prev,
                          makeBlankRow(
                            projectMembers[0],
                            activeStage?.stage_name || proj?.current_stage || ''
                          ),
                        ]);
                      }}
                      className="inline-flex items-center gap-1 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-800 font-medium rounded-lg cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      加一行
                    </button>
                  </div>
                </div>
              )}

              {batchRows.length > 0 && projectStages.length > 0 && user.role !== 'engineer' && (() => {
                const activeStageNames = new Set(batchRows.map((r) => r.stageName).filter(Boolean));
                const compareStages = showAllStageCompare
                  ? projectStages
                  : projectStages.filter((s: any) => activeStageNames.has(s.stage_name));
                const displayStages = compareStages.length > 0 ? compareStages : projectStages;
                return (
                  <div className="border border-indigo-200 rounded-xl bg-indigo-50/40 p-3 space-y-2 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-indigo-950">
                        阶段工时与成本实时匹配对比（已派工 + 本次拟派 vs 阶段预算）
                      </span>
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={showAllStageCompare}
                          onChange={(e) => setShowAllStageCompare(e.target.checked)}
                        />
                        <span>显示项目全部 {projectStages.length} 个阶段</span>
                      </label>
                    </div>
                    <div className="overflow-x-auto bg-white rounded-lg border border-indigo-100">
                      <table className="w-full min-w-[680px] text-[11px] text-left">
                        <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                          <tr>
                            <th className="px-2.5 py-1.5">阶段（占比）</th>
                            <th className="px-2.5 py-1.5 text-right">阶段计划工时</th>
                            <th className="px-2.5 py-1.5 text-right">已派 + 本次拟派</th>
                            <th className="px-2.5 py-1.5 text-right">工时盈余 / 超支</th>
                            <th className="px-2.5 py-1.5 text-right">阶段预算成本</th>
                            <th className="px-2.5 py-1.5 text-right">已派 + 本次拟派</th>
                            <th className="px-2.5 py-1.5 text-right">成本结余 / 超支</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {displayStages.map((st: any) => {
                            const matchingRows = batchRows.filter((r) => r.stageName === st.stage_name);
                            const pendingH = matchingRows.reduce(
                              (sum, r) => sum + Number(r.dispatchHours || 0),
                              0
                            );
                            const pendingC = matchingRows.reduce((sum, r) => {
                              const m = projectMembers.find(
                                (pm) => String(pm.engineer_id) === r.engineerId
                              );
                              const rawRate = Number(m?.standard_rate || 350);
                              const lvl = (r.expLevel || m?.engineer_exp_level || '工程师') as ExpLevel;
                              const util = levelUtilMap[lvl] ?? DEFAULT_LEVEL_CONFIG[lvl]?.targetUtilization ?? 0.8;
                              const stdRate = calcStandardRate(rawRate, util);
                              const dates = r.dispatchDates || [];
                              const hasSat = dates.some((dt: string) => new Date(`${dt}T00:00:00Z`).getUTCDay() === 6);
                              const hasSun = dates.some((dt: string) => new Date(`${dt}T00:00:00Z`).getUTCDay() === 0);
                              const hasWd = dates.some((dt: string) => {
                                const dow = new Date(`${dt}T00:00:00Z`).getUTCDay();
                                return dow >= 1 && dow <= 5;
                              });
                              const q = (batchModalQuotas.length > 0 ? batchModalQuotas : quotas).find(
                                (x: any) => String(x.engineerId) === r.engineerId
                              );
                              const pid = Number(batchHeader.projectId || 0);
                              const satOk =
                                hasSat &&
                                q?.satOvertimeStatus === '已批准' &&
                                Number(q?.satOvertimeHours || 0) > 0 &&
                                (!q?.satProjectId || !pid || Number(q.satProjectId) === pid);
                              const sunOk =
                                hasSun &&
                                q?.sunOvertimeStatus === '已批准' &&
                                Number(q?.sunOvertimeHours || 0) > 0 &&
                                (!q?.sunProjectId || !pid || Number(q.sunProjectId) === pid);
                              const mult =
                                !hasWd && (hasSat || hasSun) && (!hasSat || satOk) && (!hasSun || sunOk)
                                  ? 1.5
                                  : 1.0;
                              return sum + Math.round(Number(r.dispatchHours || 0) * stdRate * mult);
                            }, 0);
                            const planH = Number(st.planned_hours || 0);
                            const existH = Number(st.dispatched_hours || 0);
                            const afterH = Math.round((existH + pendingH) * 10) / 10;
                            const diffH = Math.round((afterH - planH) * 10) / 10;

                            const planC = Math.round(Number(st.planned_cost || 0));
                            const existC = Math.round(Number(st.dispatched_cost || 0));
                            const afterC = existC + pendingC;
                            const diffC = afterC - planC;

                            return (
                              <tr key={st.id} className={pendingH > 0 ? 'bg-indigo-50/30' : ''}>
                                <td className="px-2.5 py-1.5 font-medium text-slate-800">
                                  {st.stage_order}. {st.stage_name}
                                  {Number(st.hours_ratio || 0) > 0 && (
                                    <span className="ml-1.5 text-[10px] text-indigo-600 font-normal">
                                      ({st.hours_ratio}% / {st.cost_ratio ?? st.hours_ratio}%)
                                    </span>
                                  )}
                                </td>
                                <td className="px-2.5 py-1.5 text-right tabular-nums text-slate-700">
                                  {planH}h
                                </td>
                                <td className="px-2.5 py-1.5 text-right tabular-nums">
                                  {existH}h + <strong className="text-indigo-700">{pendingH}h</strong> ={' '}
                                  <strong>{afterH}h</strong>
                                </td>
                                <td className="px-2.5 py-1.5 text-right tabular-nums">
                                  {planH > 0 ? (
                                    <span
                                      className={`px-1.5 py-0.5 rounded font-medium ${
                                        diffH > 0
                                          ? 'bg-rose-50 text-rose-700'
                                          : 'bg-emerald-50 text-emerald-700'
                                      }`}
                                    >
                                      {diffH > 0 ? `超 +${diffH}h` : `余 ${Math.abs(diffH)}h`}
                                    </span>
                                  ) : (
                                    <span className="text-slate-400">未设预算</span>
                                  )}
                                </td>
                                <td className="px-2.5 py-1.5 text-right tabular-nums text-slate-700">
                                  {fmtMoney(planC)}
                                </td>
                                <td className="px-2.5 py-1.5 text-right tabular-nums">
                                  {fmtMoney(existC)} +{' '}
                                  <strong className="text-indigo-700">{fmtMoney(pendingC)}</strong> ={' '}
                                  <strong>{fmtMoney(afterC)}</strong>
                                </td>
                                <td className="px-2.5 py-1.5 text-right tabular-nums">
                                  {planC > 0 ? (
                                    <span
                                      className={`px-1.5 py-0.5 rounded font-medium ${
                                        diffC > 0
                                          ? 'bg-rose-50 text-rose-700'
                                          : 'bg-emerald-50 text-emerald-700'
                                      }`}
                                    >
                                      {diffC > 0
                                        ? `超支 +${fmtMoney(diffC)}`
                                        : `结余 ${fmtMoney(Math.abs(diffC))}`}
                                    </span>
                                  ) : (
                                    <span className="text-slate-400">未设预算</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                );
              })()}

              {batchRows.length > 0 && (
                <div className="border border-slate-200 rounded-xl overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="px-2.5 py-2.5 w-8">#</th>
                        <th className="px-2.5 py-2.5 min-w-[150px]">派工工程师 *</th>
                        <th className="px-2.5 py-2.5 min-w-[130px]">对应阶段</th>
                        <th className="px-2.5 py-2.5 min-w-[100px]">岗位</th>
                        <th className="px-2.5 py-2.5 min-w-[85px]">等级</th>
                        <th className="px-2.5 py-2.5 w-20">工时(h) *</th>
                        <th className="px-2.5 py-2.5 min-w-[280px]">自由选择派工日期 *</th>
                        <th className="px-2.5 py-2.5 min-w-[120px]">备注</th>
                        <th className="px-2.5 py-2.5 w-10"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {batchRows.map((row, idx) => {
                        const weekDays = getIsoWeekDays(batchHeader.weekCode);
                        const hasWeekend = row.dispatchDates.some((dt) => {
                          const dow = new Date(`${dt}T00:00:00Z`).getUTCDay();
                          return dow === 0 || dow === 6;
                        });
                        const updateRow = (patch: Partial<typeof row>) =>
                          setBatchRows((prev) =>
                            prev.map((item) => (item.key === row.key ? { ...item, ...patch } : item))
                          );

                        return (
                          <tr key={row.key} className="align-top">
                            <td className="px-2.5 py-2.5 text-slate-400 font-mono">{idx + 1}</td>
                            <td className="px-2.5 py-2.5">
                              <select
                                required
                                value={row.engineerId}
                                onChange={(e) => {
                                  const m = projectMembers.find(
                                    (x) => String(x.engineer_id) === e.target.value
                                  );
                                  updateRow({
                                    engineerId: e.target.value,
                                    jobRole: m?.assigned_job_role || row.jobRole,
                                    expLevel: m?.exp_level || row.expLevel,
                                  });
                                }}
                                className="w-full px-2 py-1.5 border border-slate-300 rounded-md bg-white"
                              >
                                <option value="">选择成员...</option>
                                {projectMembers.map((m) => (
                                  <option key={m.id} value={m.engineer_id}>
                                    {m.engineer_name} ({m.assigned_job_role})
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td className="px-2.5 py-2.5">
                              <select
                                value={row.stageName}
                                onChange={(e) => updateRow({ stageName: e.target.value })}
                                className="w-full px-2 py-1.5 border border-slate-300 rounded-md bg-white"
                              >
                                {projectStages.map((s: any) => (
                                  <option key={s.id} value={s.stage_name} disabled={s.stage_status === '已完成'}>
                                    {s.stage_name}{s.stage_status === '已完成' ? ' (已完成)' : ''}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td className="px-2.5 py-2.5">
                              <select
                                value={row.jobRole}
                                onChange={(e) => updateRow({ jobRole: e.target.value })}
                                className="w-full px-2 py-1.5 border border-slate-300 rounded-md bg-white"
                              >
                                {JOB_ROLES.map((r) => (
                                  <option key={r} value={r}>
                                    {r}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td className="px-2.5 py-2.5">
                              <select
                                value={row.expLevel}
                                onChange={(e) => updateRow({ expLevel: e.target.value })}
                                className="w-full px-2 py-1.5 border border-slate-300 rounded-md bg-white"
                              >
                                {EXP_LEVELS.map((l) => (
                                  <option key={l} value={l}>
                                    {l}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td className="px-2.5 py-2.5">
                              <input
                                type="number"
                                step="1"
                                min="1"
                                required
                                value={row.dispatchHours}
                                onChange={(e) =>
                                  updateRow({ dispatchHours: Number(e.target.value) })
                                }
                                className="w-full px-2 py-1.5 border border-slate-300 rounded-md"
                              />
                            </td>
                            <td className="px-2.5 py-2.5 space-y-1.5">
                              <div className="flex flex-wrap items-center gap-1">
                                {weekDays.map((wd) => {
                                  const active = row.dispatchDates.includes(wd.date);
                                  return (
                                    <button
                                      key={wd.date}
                                      type="button"
                                      title={wd.date}
                                      onClick={() => {
                                        const next = active
                                          ? row.dispatchDates.filter((d) => d !== wd.date)
                                          : [...row.dispatchDates, wd.date].sort();
                                        updateRow({ dispatchDates: next });
                                      }}
                                      className={`px-1.5 py-0.5 rounded text-[11px] border cursor-pointer ${
                                        active
                                          ? wd.isWeekend
                                            ? 'bg-amber-600 text-white border-amber-600'
                                            : 'bg-indigo-600 text-white border-indigo-600'
                                          : wd.isWeekend
                                            ? 'bg-amber-50 text-amber-700 border-amber-200'
                                            : 'bg-white text-slate-600 border-slate-300'
                                      }`}
                                    >
                                      {wd.label}
                                    </button>
                                  );
                                })}
                                {hasWeekend && (
                                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-medium">
                                    {row.dispatchDates.some((dt) => {
                                      const dow = new Date(`${dt}T00:00:00Z`).getUTCDay();
                                      return dow >= 1 && dow <= 5;
                                    })
                                      ? '⚠️ 周末请单独加一行下发'
                                      : '含周末'}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-1">
                                <input
                                  type="date"
                                  value={row.customDateInput}
                                  onChange={(e) =>
                                    updateRow({ customDateInput: e.target.value })
                                  }
                                  className="px-1.5 py-0.5 border border-slate-300 rounded text-[11px]"
                                />
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (!row.customDateInput) return;
                                    const dtWeek = dateStrToWeekCode(row.customDateInput);
                                    if (dtWeek && dtWeek !== batchHeader.weekCode.trim().toUpperCase()) {
                                      setToast({ type: 'err', text: `日期 ${row.customDateInput} 属于 ${dtWeek}，与当前派工周次 ${batchHeader.weekCode} 不一致` });
                                      return;
                                    }
                                    const next = Array.from(
                                      new Set([...row.dispatchDates, row.customDateInput])
                                    ).sort();
                                    updateRow({ dispatchDates: next, customDateInput: '' });
                                  }}
                                  className="px-2 py-0.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded text-[11px] cursor-pointer"
                                >
                                  +加日期
                                </button>
                              </div>
                              {row.dispatchDates.length > 0 && (
                                <div className="flex flex-wrap gap-1">
                                  {row.dispatchDates.map((dt) => (
                                    <span
                                      key={dt}
                                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 text-[10px] font-mono"
                                    >
                                      {dt.slice(5)}
                                      <button
                                        type="button"
                                        onClick={() =>
                                          updateRow({
                                            dispatchDates: row.dispatchDates.filter((d) => d !== dt),
                                          })
                                        }
                                        className="text-slate-400 hover:text-rose-600 cursor-pointer"
                                      >
                                        ×
                                      </button>
                                    </span>
                                  ))}
                                </div>
                              )}
                            </td>
                            <td className="px-2.5 py-2.5">
                              <input
                                value={row.notes}
                                onChange={(e) => updateRow({ notes: e.target.value })}
                                placeholder="选填"
                                className="w-full px-2 py-1.5 border border-slate-300 rounded-md"
                              />
                            </td>
                            <td className="px-2.5 py-2.5 text-center">
                              {batchRows.length > 1 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setBatchRows((prev) => prev.filter((x) => x.key !== row.key))
                                  }
                                  className="text-slate-400 hover:text-rose-600 cursor-pointer"
                                >
                                  <X className="w-4 h-4" />
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => {
                    setShowCreate(false);
                    setBatchHeader({ weekCode, projectId: '', dispatchType: '周计划', revisionReason: '' });
                    setBatchRows([]);
                    setProjectMembers([]);
                    setProjectStages([]);
                  }}
                  className="px-4 py-2 text-sm text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-5 py-2 text-sm font-medium bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white rounded-lg cursor-pointer"
                >
                  {submitting ? '派工提交中...' : `确认批量派工 (${batchRows.length} 人/行)`}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 超派工协调确认弹窗 */}
      {coordTarget && (
        <div className="fixed inset-0 m-0! z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4">
            <h3 className="text-base font-semibold text-slate-900">
              跨项目派工协调 · {coordTarget.dispatch_code}
            </h3>
            <p className="text-xs text-slate-600">
              工程师：<strong>{coordTarget.engineer_name}</strong> · 周合计{' '}
              {coordTarget.week_dispatched_total}h / 上限 {coordTarget.week_dispatch_limit}h
            </p>
            <form onSubmit={handleSubmitCoord} className="space-y-3 text-sm">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">协调动作</label>
                <select
                  value={coordAction}
                  onChange={(e) => setCoordAction(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                >
                  <option
                    value="确认放行"
                    disabled={
                      coordTarget.dispatch_status !== '超派工待协调' ||
                      (user.role !== 'admin' &&
                        Boolean(user.engineerId) &&
                        Number(coordTarget.engineer_id) === Number(user.engineerId))
                    }
                  >
                    确认放行（
                    {coordTarget.dispatch_status !== '超派工待协调'
                      ? '仅超派工待协调单可放行'
                      : user.role !== 'admin' &&
                        Boolean(user.engineerId) &&
                        Number(coordTarget.engineer_id) === Number(user.engineerId)
                      ? '本人超派工须由他人/管理员放行'
                      : user.role === 'pm'
                      ? '仅限同 PM 内部冲突，跨 PM 需调度仲裁'
                      : '允许超容量执行'}
                    ）
                  </option>
                  <option value="已减派" disabled={Number(coordTarget.dispatch_hours || 0) <= 1}>
                    减派工时{Number(coordTarget.dispatch_hours || 0) <= 1 ? '（当前 1h 不可再减）' : ''}
                  </option>
                  <option value="已改派" disabled={coordMembers.length === 0}>
                    改派给同项目组其他人{coordMembers.length === 0 ? '（无可用成员）' : ''}
                  </option>
                  <option value="已顺延">顺延至后续周次</option>
                  <option value="已撤销">撤销此派工单</option>
                </select>
              </div>
              {coordAction === '已改派' && (
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    改派目标工程师（仅限本项目在组成员）
                  </label>
                  {coordMembers.length === 0 ? (
                    <div className="text-xs text-rose-600">该项目组暂无其他在组成员可改派</div>
                  ) : (
                    <select
                      value={coordNewEngId}
                      onChange={(e) => setCoordNewEngId(e.target.value)}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                    >
                      {coordMembers.map((m) => (
                        <option key={m.engineer_id} value={m.engineer_id}>
                          {m.engineer_name} ({m.assigned_job_role} · {m.exp_level})
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )}
              {coordAction === '已减派' && (
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">调整后工时 (h)</label>
                  <input
                    type="number"
                    min="1"
                    max={Math.max(1, Number(coordTarget.dispatch_hours || 1) - 1)}
                    step="1"
                    value={coordHours}
                    onChange={(e) => setCoordHours(Number(e.target.value))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
              )}
              {coordAction === '已顺延' && (
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">顺延目标周次</label>
                  <input
                    value={coordWeek}
                    onChange={(e) => setCoordWeek(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
              )}
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">协调说明</label>
                <input
                  value={coordNote}
                  onChange={(e) => setCoordNote(e.target.value)}
                  placeholder="填写协调依据或主管意见"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setCoordTarget(null)}
                  className="px-4 py-2 text-sm text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 text-sm font-medium bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white rounded-lg cursor-pointer"
                >
                  {submitting ? '提交中...' : '提交协调结果'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* 派工修订弹窗 */}
      {revTarget && (
        <div className="fixed inset-0 m-0! z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4 text-sm">
            <h3 className="font-semibold text-slate-900">修订派工单 · {revTarget.dispatch_code}</h3>
            <form onSubmit={handleSubmitRevision} className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">派工工时 (h) *</label>
                <input
                  type="number"
                  step="1"
                  min="1"
                  required
                  value={revHours}
                  onChange={(e) => setRevHours(Number(e.target.value))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">任务截止日 *</label>
                <input
                  type="date"
                  required
                  value={revDueDate}
                  onChange={(e) => setRevDueDate(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">修订原因（留痕必填） *</label>
                <input
                  required
                  value={revReason}
                  onChange={(e) => setRevReason(e.target.value)}
                  placeholder="请说明调整工时或截止日的原因"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setRevTarget(null)}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 bg-indigo-600 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer"
                >
                  {submitting ? '提交中...' : '确认修订'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 周容量请假与加班申请弹窗 */}
      {quotaTarget && (
        <div className="fixed inset-0 m-0! z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4 text-sm">
            <h3 className="font-semibold text-slate-900">
              维护周在岗请假与加班申请 · {quotaTarget.engineerName} ({weekCode})
            </h3>
            <form onSubmit={handleSaveQuota} className="space-y-3 text-xs">
              {user.role === 'dispatcher' &&
                Boolean(user.engineerId) &&
                Number(quotaTarget.engineerId) === Number(user.engineerId) && (
                  <div className="p-2.5 bg-amber-50 text-amber-800 border border-amber-200 rounded-lg">
                    本人基础周额度（在岗日/请假/非项目预留）不可自改，如需调整请联系系统管理员；下方可正常维护周末加班申请。
                  </div>
                )}
              {(user.role === 'admin' ||
                (user.role === 'dispatcher' &&
                  Number(quotaTarget.engineerId) !== Number(user.engineerId || -1))) && (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block font-medium text-slate-700 mb-1">在岗起始日</label>
                      <input
                        type="date"
                        value={quotaForm.dutyStartDate}
                        onChange={(e) => setQuotaForm({ ...quotaForm, dutyStartDate: e.target.value })}
                        className="w-full px-2.5 py-2 border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 mb-1">在岗结束日</label>
                      <input
                        type="date"
                        value={quotaForm.dutyEndDate}
                        onChange={(e) => setQuotaForm({ ...quotaForm, dutyEndDate: e.target.value })}
                        className="w-full px-2.5 py-2 border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 mb-1">请假工时 (h)</label>
                      <input
                        type="number"
                        min="0"
                        max="56"
                        step="0.5"
                        value={quotaForm.leaveHours}
                        onChange={(e) => setQuotaForm({ ...quotaForm, leaveHours: Number(e.target.value) })}
                        className="w-full px-2.5 py-2 border border-slate-300 rounded-lg"
                      />
                    </div>
                  </div>
                  <div className="p-2.5 bg-indigo-50/70 rounded-lg border border-indigo-200/80">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <label className="block font-medium text-indigo-950">
                          每周非项目预留免审额度 (h)
                        </label>
                        <p className="text-[11px] text-slate-500 mt-0.5">
                          培训 / 内部支持 / 待派闲置共用；留空则按默认余量 {quotaTarget.nonProjectDefaultReservedHours}h 计算
                        </p>
                      </div>
                      <input
                        type="number"
                        min="0"
                        max="40"
                        step="0.5"
                        placeholder={`默认 ${quotaTarget.nonProjectDefaultReservedHours}`}
                        value={quotaForm.nonProjectReservedHours}
                        onChange={(e) =>
                          setQuotaForm({
                            ...quotaForm,
                            nonProjectReservedHours: e.target.value === '' ? '' : Number(e.target.value),
                          })
                        }
                        className="w-28 px-2.5 py-1.5 border border-indigo-300 rounded-lg bg-white text-right tabular-nums"
                      />
                    </div>
                  </div>
                </>
              )}
              <div className="p-3 bg-slate-50 rounded-lg border border-slate-200 grid grid-cols-1 sm:grid-cols-2 gap-3">
                {user.role === 'pm' && Boolean(quotaTarget.satForeignLocked) && (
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
                    disabled={user.role === 'pm' && Boolean(quotaTarget.satForeignLocked)}
                    value={quotaForm.satOvertimeHours}
                    onChange={(e) =>
                      setQuotaForm({ ...quotaForm, satOvertimeHours: Number(e.target.value) })
                    }
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">周六加班所属项目（路由 PM 审批）</label>
                  <select
                    disabled={user.role === 'pm' && Boolean(quotaTarget.satForeignLocked)}
                    value={quotaForm.satProjectId}
                    onChange={(e) =>
                      setQuotaForm({ ...quotaForm, satProjectId: e.target.value })
                    }
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                  >
                    <option value="">
                      {user.role === 'pm' && Boolean(quotaTarget.satForeignLocked) ? '已由其他项目申请' : '请选择在组项目...'}
                    </option>
                    {(quotaTarget.activeProjects || [])
                      .filter(
                        (p: any) =>
                          user.role !== 'pm' ||
                          Number(quotaTarget.engineerId) === Number(user.engineerId || -1) ||
                          Number(p.pm_user_id || 0) === Number(user.id)
                      )
                      .map((p: any) => (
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
                    disabled={user.role === 'pm' && Boolean(quotaTarget.satForeignLocked)}
                    placeholder={user.role === 'pm' && Boolean(quotaTarget.satForeignLocked) ? '已由其他项目申请' : ''}
                    value={quotaForm.satOvertimeReason}
                    onChange={(e) =>
                      setQuotaForm({ ...quotaForm, satOvertimeReason: e.target.value })
                    }
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                  />
                </div>
                {user.role === 'pm' && Boolean(quotaTarget.sunForeignLocked) && (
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
                    disabled={user.role === 'pm' && Boolean(quotaTarget.sunForeignLocked)}
                    value={quotaForm.sunOvertimeHours}
                    onChange={(e) =>
                      setQuotaForm({ ...quotaForm, sunOvertimeHours: Number(e.target.value) })
                    }
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">周日加班所属项目（路由 PM 审批）</label>
                  <select
                    disabled={user.role === 'pm' && Boolean(quotaTarget.sunForeignLocked)}
                    value={quotaForm.sunProjectId}
                    onChange={(e) =>
                      setQuotaForm({ ...quotaForm, sunProjectId: e.target.value })
                    }
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                  >
                    <option value="">
                      {user.role === 'pm' && Boolean(quotaTarget.sunForeignLocked) ? '已由其他项目申请' : '请选择在组项目...'}
                    </option>
                    {(quotaTarget.activeProjects || [])
                      .filter(
                        (p: any) =>
                          user.role !== 'pm' ||
                          Number(quotaTarget.engineerId) === Number(user.engineerId || -1) ||
                          Number(p.pm_user_id || 0) === Number(user.id)
                      )
                      .map((p: any) => (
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
                    disabled={user.role === 'pm' && Boolean(quotaTarget.sunForeignLocked)}
                    placeholder={user.role === 'pm' && Boolean(quotaTarget.sunForeignLocked) ? '已由其他项目申请' : ''}
                    value={quotaForm.sunOvertimeReason}
                    onChange={(e) =>
                      setQuotaForm({ ...quotaForm, sunOvertimeReason: e.target.value })
                    }
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setQuotaTarget(null)}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 bg-indigo-600 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer"
                >
                  {submitting ? '保存中...' : '保存并重算额度'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 发起 Core 跨业务借用申请弹窗 */}
      {showBorrowModal && (
        <div className="fixed inset-0 m-0! z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4 text-sm">
            <h3 className="font-semibold text-slate-900">发起 Core 跨业务借用审批单</h3>
            <form onSubmit={handleCreateBorrow} className="space-y-3 text-xs">
              <div>
                <label className="block font-medium text-slate-700 mb-1">被借 Core 工程师 *</label>
                <EngineerTreePicker
                  required
                  onlyResourceType="CORE"
                  engineers={coreEngineers}
                  departments={orgTree.departments}
                  engineerDeptMap={orgTree.engineerDeptMap}
                  value={borrowForm.engineerId}
                  onChange={(nextId) => {
                    const matched = coreEngineers.find((e: any) => String(e.id) === String(nextId));
                    setBorrowForm({
                      ...borrowForm,
                      engineerId: nextId,
                      assignedJobRole: matched?.job_role || borrowForm.assignedJobRole,
                    });
                  }}
                  placeholder="按企微部门树或姓名/工号选择 Core 工程师..."
                  projectBusiness={
                    projects.find((p) => String(p.id) === String(borrowForm.toProjectId))
                      ?.customer_business || ''
                  }
                  onRefreshOrgTree={refreshOrgTree}
                  refreshingOrg={refreshingOrg}
                  orgSource={orgTree.source}
                  showRate={user.role !== 'engineer'}
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">借入目标项目 *</label>
                <select
                  required
                  value={borrowForm.toProjectId}
                  onChange={(e) => setBorrowForm({ ...borrowForm, toProjectId: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                >
                  {projects
                    .filter(
                      (p) =>
                        p.status === '进行中' &&
                        (user.role !== 'pm' || Number(p.pm_user_id || 0) === Number(user.id))
                    )
                    .map((p) => (
                    <option key={p.id} value={p.id}>
                      {Number(p.is_presales || 0) === 1 ? '[售前] ' : ''}
                      {p.name}（{p.customer_business}）
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">借出开始日 *</label>
                  <input
                    type="date"
                    required
                    value={borrowForm.startDate}
                    onChange={(e) => setBorrowForm({ ...borrowForm, startDate: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">预计归还日 *</label>
                  <input
                    type="date"
                    required
                    min={borrowForm.startDate || undefined}
                    value={borrowForm.expectedReturnDate}
                    onChange={(e) =>
                      setBorrowForm({ ...borrowForm, expectedReturnDate: e.target.value })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">借入后担任岗位 *</label>
                <select
                  required
                  value={borrowForm.assignedJobRole}
                  onChange={(e) => setBorrowForm({ ...borrowForm, assignedJobRole: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                >
                  {JOB_ROLES.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">主业影响风险评估 *</label>
                <textarea
                  required
                  rows={3}
                  value={borrowForm.riskAssessment}
                  onChange={(e) =>
                    setBorrowForm({ ...borrowForm, riskAssessment: e.target.value })
                  }
                  placeholder="说明核心主业是否会出现人员断档及应对措施"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowBorrowModal(false)}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 bg-indigo-600 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer"
                >
                  {submitting ? '提交中...' : '提交借用申请'}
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
