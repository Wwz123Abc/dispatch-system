import React, { useEffect, useRef, useState } from 'react';
import { Wrench, AlertOctagon, Plus, CheckCircle2, X, Clock } from 'lucide-react';
import { apiFetch, fmtMoney, type CurrentUser } from '../api';
import { ActionDialog, type ActionDialogConfig } from '../components/ActionDialog';
import {
  MAINTENANCE_TYPES,
  QUALITY_RECORD_TYPES,
  COMPLAINT_CATEGORIES,
  dateStrToWeekCode,
  getLocalDateStr,
} from '../shared/domain';

interface MaintenanceQualityPageProps {
  user: CurrentUser;
}

export const MaintenanceQualityPage: React.FC<MaintenanceQualityPageProps> = ({
  user,
}) => {
  const [tab, setTab] = useState<'maintenance' | 'quality'>('maintenance');
  const [orders, setOrders] = useState<any[]>([]);
  const [records, setRecords] = useState<any[]>([]);
  const [projects, setProjects] = useState<any[]>([]);
  const [engineers, setEngineers] = useState<any[]>([]);
  const [showMntModal, setShowMntModal] = useState(false);
  const [showQualModal, setShowQualModal] = useState(false);
  const [mntTsTarget, setMntTsTarget] = useState<any>(null);
  const [mntTsForm, setMntTsForm] = useState({
    workDate: getLocalDateStr(),
    hours: 4,
    workCategory: '内部支持',
    dispatchId: '',
    workContent: '',
  });
  const [mntDispatches, setMntDispatches] = useState<any[]>([]);
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [dialogConfig, setDialogConfig] = useState<ActionDialogConfig | null>(null);

  const canManageMaintenance = ['admin', 'pm', 'dispatcher'].includes(user.role);
  const canManageQuality = ['admin', 'pm', 'dispatcher', 'hr'].includes(user.role);
  const activeEngineers = engineers.filter((e) => Number(e.is_active ?? 1) === 1);
  const eligibleProjects = projects.filter((p) => {
    if (Number(p.is_presales || 0) === 1) return false;
    if (['已终止', '归档'].includes(String(p.status || ''))) return false;
    if (user.role === 'pm' && Number(p.pm_user_id || 0) !== Number(user.id)) return false;
    return true;
  });

  const [mntForm, setMntForm] = useState({
    projectId: '',
    maintenanceType: '质保维保',
    engineerId: '',
    startDate: getLocalDateStr(),
    endDate: '',
    plannedHours: 8,
    description: '',
    hasComplaint: false,
    customerFeedback: '',
  });

  const [qualForm, setQualForm] = useState({
    projectId: '',
    engineerId: '',
    recordType: 'DCN设计变更',
    occurDate: getLocalDateStr(),
    category: '设计变更',
    description: '',
    dcnMaterialCost: 0,
    dcnLaborCost: 0,
    resolution: '',
    penaltyPoints: 1,
  });

  const load = async () => {
    try {
      const [mRes, qRes, pRes, eRes] = await Promise.all([
        apiFetch('/api/maintenance-orders'),
        apiFetch('/api/quality-records'),
        apiFetch('/api/projects'),
        apiFetch('/api/engineers?scope=basic'),
      ]);
      setOrders(mRes.orders || []);
      setRecords(qRes.records || []);
      const fetchedProjects = pRes.projects || [];
      setProjects(fetchedProjects);
      setEngineers(eRes.engineers || []);
      const validProjects = fetchedProjects.filter((p: any) => {
        if (Number(p.is_presales || 0) === 1) return false;
        if (['已终止', '归档'].includes(String(p.status || ''))) return false;
        if (user.role === 'pm' && Number(p.pm_user_id || 0) !== Number(user.id)) return false;
        return true;
      });
      if (validProjects.length > 0) {
        const firstPid = String(validProjects[0].id);
        setMntForm((prev) =>
          prev.projectId && validProjects.some((p: any) => String(p.id) === String(prev.projectId))
            ? prev
            : { ...prev, projectId: firstPid }
        );
        setQualForm((prev) =>
          prev.projectId && validProjects.some((p: any) => String(p.id) === String(prev.projectId))
            ? prev
            : { ...prev, projectId: firstPid }
        );
      }
      const activeEngs = (eRes.engineers || []).filter((e: any) => Number(e.is_active ?? 1) === 1);
      if (activeEngs.length > 0) {
        const firstEid = String(activeEngs[0].id);
        setMntForm((prev) =>
          prev.engineerId && activeEngs.some((e: any) => String(e.id) === String(prev.engineerId))
            ? prev
            : { ...prev, engineerId: firstEid }
        );
        setQualForm((prev) =>
          prev.engineerId && activeEngs.some((e: any) => String(e.id) === String(prev.engineerId))
            ? prev
            : { ...prev, engineerId: firstEid }
        );
      }
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '加载维保与质量数据失败' });
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleCreateMnt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setToast(null);
    try {
      await apiFetch('/api/maintenance-orders', {
        method: 'POST',
        body: JSON.stringify({
          ...mntForm,
          projectId: Number(mntForm.projectId),
          engineerId: Number(mntForm.engineerId),
        }),
      });
      setShowMntModal(false);
      setMntForm((prev) => ({
        ...prev,
        description: '',
        customerFeedback: '',
        hasComplaint: false,
      }));
      await load();
      setToast({ type: 'ok', text: '维保工单已创建' });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '创建维保工单失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleCloseMnt = (m: any) => {
    setDialogConfig({
      title: `闭环维保工单（${m.order_code}）`,
      description: '请确认实际结束日期与客户反馈（如已进入已确认月结月份，仅允许更新状态/日期/反馈）。',
      confirmText: '确认闭环',
      tone: 'emerald',
      fields: [
        { key: 'endDate', label: '实际结束日期', type: 'date', required: true, defaultValue: getLocalDateStr() },
        { key: 'customerFeedback', label: '客户反馈 / 处理结论', type: 'textarea', defaultValue: m.customer_feedback || '' },
      ],
      onConfirm: async (vals) => {
        await apiFetch(`/api/maintenance-orders/${m.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            status: '闭环',
            endDate: vals.endDate || getLocalDateStr(),
            customerFeedback: vals.customerFeedback ?? m.customer_feedback ?? '',
          }),
        });
        await load();
        setToast({ type: 'ok', text: '维保工单已闭环' });
      },
    });
  };

  const handleCreateQual = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setToast(null);
    try {
      await apiFetch('/api/quality-records', {
        method: 'POST',
        body: JSON.stringify({
          ...qualForm,
          projectId: Number(qualForm.projectId),
          engineerId: Number(qualForm.engineerId),
        }),
      });
      setShowQualModal(false);
      setQualForm((prev) => ({
        ...prev,
        dcnMaterialCost: 0,
        dcnLaborCost: 0,
        description: '',
        resolution: '',
      }));
      await load();
      setToast({ type: 'ok', text: '质量 / 投诉记录已登记' });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '登记失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleCloseQual = (q: any) => {
    setDialogConfig({
      title: `标记质量记录闭环（${q.record_code}）`,
      description: '请确认整改处理方案后标记闭环：',
      confirmText: '标记闭环',
      tone: 'emerald',
      fields: [
        {
          key: 'resolution',
          label: '整改处理结论',
          type: 'textarea',
          required: true,
          defaultValue: q.resolution || '已整改闭环并复验通过',
        },
      ],
      onConfirm: async (vals) => {
        await apiFetch(`/api/quality-records/${q.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            isClosed: true,
            resolution: String(vals.resolution || q.resolution || '已整改闭环并复验通过').trim(),
          }),
        });
        await load();
        setToast({ type: 'ok', text: '质量记录已标记闭环' });
      },
    });
  };

  const [mntTsLoading, setMntTsLoading] = useState(false);
  const mntTsSeqRef = useRef(0);

  useEffect(() => {
    const hasOpenModal = showMntModal || showQualModal || Boolean(mntTsTarget);
    if (!hasOpenModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || submitting) return;
      if (mntTsTarget) setMntTsTarget(null);
      else if (showQualModal) setShowQualModal(false);
      else if (showMntModal) setShowMntModal(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showMntModal, showQualModal, mntTsTarget, submitting]);

  const openMntTimesheet = async (m: any) => {
    const seq = ++mntTsSeqRef.current;
    setMntTsTarget(m);
    setMntDispatches([]);
    setMntTsLoading(true);
    const todayStr = getLocalDateStr();
    const curWeekCode = dateStrToWeekCode(todayStr);
    const defaultH = Math.min(24, Math.max(1, Math.round(Number(m.planned_hours || 4))));
    const isPmProxyForOther =
      user.role === 'pm' && Number(m.engineer_id) !== Number(user.engineerId || -1);
    const isDispatcherProxyForOther =
      user.role === 'dispatcher' && Number(m.engineer_id) !== Number(user.engineerId || -1);
    setMntTsForm({
      workDate: todayStr,
      hours: defaultH,
      workCategory: isDispatcherProxyForOther
        ? '内部支持'
        : isPmProxyForOther
        ? '项目有效工时'
        : '内部支持',
      dispatchId: '',
      workContent: `[维保 ${m.order_code}] ${m.description}`,
    });
    try {
      const dRes = await apiFetch(`/api/dispatches?projectId=${m.project_id}`);
      if (seq !== mntTsSeqRef.current) return;
      const myDsp = (dRes.dispatches || []).filter(
        (d: any) =>
          d.engineer_id === m.engineer_id &&
          d.dispatch_status === '已派工' &&
          Number(d.remaining_reportable_hours || 0) > 0
      );
      const curWkDsp = myDsp.filter((d: any) => d.week_code === curWeekCode);
      setMntDispatches(myDsp);
      setMntTsForm({
        workDate: todayStr,
        hours: defaultH,
        workCategory: isDispatcherProxyForOther
          ? '内部支持'
          : curWkDsp.length > 0 || isPmProxyForOther
          ? '项目有效工时'
          : '内部支持',
        dispatchId: !isDispatcherProxyForOther && curWkDsp.length > 0 ? String(curWkDsp[0].id) : '',
        workContent: `[维保 ${m.order_code}] ${m.description}`,
      });
    } catch (err: any) {
      if (seq !== mntTsSeqRef.current) return;
      setMntDispatches([]);
      setMntTsForm({
        workDate: getLocalDateStr(),
        hours: defaultH,
        workCategory: isDispatcherProxyForOther
          ? '内部支持'
          : isPmProxyForOther
          ? '项目有效工时'
          : '内部支持',
        dispatchId: '',
        workContent: `[维保 ${m.order_code}] ${m.description}`,
      });
      setToast({ type: 'err', text: err?.message || '读取关联派工单失败' });
    } finally {
      if (seq === mntTsSeqRef.current) setMntTsLoading(false);
    }
  };

  const handleSubmitMntTimesheet = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mntTsTarget || submitting) return;
    setSubmitting(true);
    setToast(null);
    try {
      const res = await apiFetch('/api/timesheets', {
        method: 'POST',
        body: JSON.stringify({
          engineerId: mntTsTarget.engineer_id,
          workDate: mntTsForm.workDate,
          workCategory: mntTsForm.workCategory,
          dispatchId:
            mntTsForm.workCategory === '项目有效工时' && mntTsForm.dispatchId
              ? Number(mntTsForm.dispatchId)
              : null,
          hours: Math.max(1, Math.round(Number(mntTsForm.hours || 1))),
          workContent: mntTsForm.workContent,
          maintenanceOrderId: mntTsTarget.id,
        }),
      });
      setMntTsTarget(null);
      setToast({ type: 'ok', text: `维保联动报工成功（单号 ${res.timesheetCode}）` });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '维保报工失败' });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      {toast && (
        <div
          className={`m-0! fixed top-4 right-4 z-[60] max-w-md shadow-lg flex items-center justify-between gap-3 p-3.5 rounded-xl border text-xs ${
            toast.type === 'err'
              ? 'bg-rose-50 border-rose-200 text-rose-700'
              : 'bg-emerald-50 border-emerald-200 text-emerald-800'
          }`}
        >
          <span>{toast.text}</span>
          <button onClick={() => setToast(null)} className="underline cursor-pointer">
            关闭
          </button>
        </div>
      )}
      <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-slate-900">
            维保工单与设计质量（LOP / DCN / 投诉）
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            维保记录与质量异常自动回流至对应项目与工程师终身能力档案，直接参与月度绩效评级
          </p>
        </div>
        {(canManageMaintenance || canManageQuality) && (
          <div className="flex flex-wrap items-center gap-2">
            {canManageMaintenance && (
              <button
                onClick={() => setShowMntModal(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 text-sm font-medium rounded-lg cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                新建维保工单
              </button>
            )}
            {canManageQuality && (
              <button
                onClick={() => setShowQualModal(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium rounded-lg cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                登记质量 / 投诉
              </button>
            )}
          </div>
        )}
      </div>

      <div className="flex gap-2 overflow-x-auto whitespace-nowrap no-scrollbar border-b border-slate-200 text-sm">
        <button
          onClick={() => setTab('maintenance')}
          className={`inline-flex items-center gap-1.5 px-4 py-2.5 font-medium border-b-2 -mb-px cursor-pointer ${
            tab === 'maintenance'
              ? 'border-indigo-600 text-indigo-700'
              : 'border-transparent text-slate-500'
          }`}
        >
          <Wrench className="w-4 h-4" />
          维保工单 ({orders.length})
        </button>
        <button
          onClick={() => setTab('quality')}
          className={`inline-flex items-center gap-1.5 px-4 py-2.5 font-medium border-b-2 -mb-px cursor-pointer ${
            tab === 'quality'
              ? 'border-indigo-600 text-indigo-700'
              : 'border-transparent text-slate-500'
          }`}
        >
          <AlertOctagon className="w-4 h-4" />
          质量、LOP 与 DCN 成本记录 ({records.length})
        </button>
      </div>

      {tab === 'maintenance' && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
          <table className="w-full min-w-[720px] text-xs text-left">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-4 py-3">工单号 / 类型</th>
                <th className="px-4 py-3">关联原项目</th>
                <th className="px-4 py-3">派工工程师</th>
                <th className="px-4 py-3">维保内容</th>
                <th className="px-4 py-3">计划工时 / 起止</th>
                <th className="px-4 py-3">状态</th>
                {(canManageMaintenance || user.role === 'engineer') && <th className="px-4 py-3 text-right">操作</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {orders.map((m) => (
                <tr key={m.id}>
                  <td className="px-4 py-3">
                    <div className="font-mono font-semibold flex items-center gap-1.5">
                      <span>{m.order_code}</span>
                      {Number(m.has_complaint || 0) === 1 && (
                        <span className="px-1.5 py-0.5 text-[10px] rounded bg-rose-100 text-rose-700 font-medium">
                          客诉
                        </span>
                      )}
                    </div>
                    <div className="text-slate-500">{m.maintenance_type}</div>
                  </td>
                  <td className="px-4 py-3 font-medium text-slate-800">{m.project_name}</td>
                  <td className="px-4 py-3">{m.engineer_name}</td>
                  <td className="px-4 py-3 max-w-xs text-slate-600">
                    <div>{m.description}</div>
                    {m.customer_feedback && (
                      <div className="text-slate-400 mt-0.5">反馈：{m.customer_feedback}</div>
                    )}
                  </td>
                  <td className="px-4 py-3 tabular-nums">
                    <div>{m.planned_hours}h</div>
                    <div className="text-slate-400">
                      {m.start_date} {m.end_date ? `~ ${m.end_date}` : ''}
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className={`px-2 py-0.5 rounded-full font-medium ${
                        m.status === '闭环'
                          ? 'bg-emerald-100 text-emerald-700'
                          : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {m.status}
                    </span>
                  </td>
                  {(canManageMaintenance || user.role === 'engineer') && (
                    <td className="px-4 py-3 text-right space-x-1.5 whitespace-nowrap">
                      {m.status !== '闭环' ? (
                        <>
                          {(canManageMaintenance || Number(m.engineer_id) === Number(user.engineerId || -1)) && (
                            <button
                              onClick={() => openMntTimesheet(m)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded cursor-pointer"
                            >
                              <Clock className="w-3 h-3" /> 记报工
                            </button>
                          )}
                          {canManageMaintenance &&
                            !(
                              user.role !== 'admin' &&
                              Boolean(user.engineerId) &&
                              Number(m.engineer_id) === Number(user.engineerId)
                            ) && (
                            <button
                              onClick={() => handleCloseMnt(m)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 bg-emerald-600 text-white rounded cursor-pointer"
                            >
                              <CheckCircle2 className="w-3 h-3" /> 闭环
                            </button>
                          )}
                          {user.role !== 'admin' &&
                            Boolean(user.engineerId) &&
                            Number(m.engineer_id) === Number(user.engineerId) && (
                              <span className="text-[11px] text-amber-700">本人责任单（待他人/管理员闭环）</span>
                            )}
                        </>
                      ) : (
                        <span className="text-slate-400">已闭环</span>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'quality' && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
          <table className="w-full min-w-[720px] text-xs text-left">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-4 py-3">单号 / 记录类型</th>
                <th className="px-4 py-3">项目 / 责任工程师</th>
                <th className="px-4 py-3">问题描述</th>
                {user.role !== 'engineer' && <th className="px-4 py-3">DCN 物料 + 人工成本</th>}
                <th className="px-4 py-3">绩效扣分</th>
                <th className="px-4 py-3">闭环状态</th>
                {canManageQuality && <th className="px-4 py-3 text-right">操作</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {records.map((q) => (
                <tr key={q.id}>
                  <td className="px-4 py-3">
                    <div className="font-mono font-semibold">{q.record_code}</div>
                    <span className="inline-block mt-0.5 px-2 py-0.5 rounded bg-rose-50 text-rose-700 font-medium">
                      {q.record_type}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <div className="font-medium text-slate-800">{q.project_name}</div>
                    <div className="text-slate-500">{q.engineer_name} · {q.occur_date}</div>
                  </td>
                  <td className="px-4 py-3 max-w-xs text-slate-600">
                    <div>{q.description}</div>
                    {q.resolution && (
                      <div className="text-emerald-700 mt-0.5">处理：{q.resolution}</div>
                    )}
                  </td>
                  {user.role !== 'engineer' && (
                    <td className="px-4 py-3 tabular-nums">
                      {q.dcn_material_cost === undefined && q.dcn_labor_cost === undefined ? (
                        <span className="text-slate-400">权限已脱敏</span>
                      ) : (
                        <>
                          <div>合计 {fmtMoney((q.dcn_material_cost || 0) + (q.dcn_labor_cost || 0))}</div>
                          <div className="text-slate-400">
                            料 {fmtMoney(q.dcn_material_cost || 0)} / 工 {fmtMoney(q.dcn_labor_cost || 0)}
                          </div>
                        </>
                      )}
                    </td>
                  )}
                  <td className="px-4 py-3 font-semibold text-rose-600">-{q.penalty_points}</td>
                  <td className="px-4 py-3">
                    {q.is_closed ? (
                      <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700">
                        已闭环
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">
                        处理中
                      </span>
                    )}
                  </td>
                  {canManageQuality && (
                    <td className="px-4 py-3 text-right">
                      {!q.is_closed &&
                        (user.role !== 'admin' &&
                        Boolean(user.engineerId) &&
                        Number(q.engineer_id) === Number(user.engineerId) ? (
                          <span className="text-[11px] text-amber-700">本人责任单（待他人/管理员处理）</span>
                        ) : (
                          <button
                            onClick={() => handleCloseQual(q)}
                            className="px-2.5 py-1 bg-emerald-600 text-white rounded cursor-pointer"
                          >
                            标记闭环
                          </button>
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
      {showMntModal && (
        <div
          className="m-0! fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !submitting) setShowMntModal(false);
          }}
        >
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4 text-sm">
            <div className="flex justify-between items-center">
              <h3 className="font-semibold text-slate-900">新建维保工单</h3>
              <button
                type="button"
                disabled={submitting}
                onClick={() => { if (!submitting) setShowMntModal(false); }}
                className="cursor-pointer disabled:opacity-40"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleCreateMnt} className="space-y-3">
              <select
                required
                value={mntForm.projectId}
                onChange={(e) => setMntForm({ ...mntForm, projectId: e.target.value })}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg"
              >
                {eligibleProjects.length === 0 && (
                  <option value="">暂无可选正式在研/已验收项目</option>
                )}
                {eligibleProjects.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <select
                  value={mntForm.maintenanceType}
                  onChange={(e) => setMntForm({ ...mntForm, maintenanceType: e.target.value })}
                  className="px-3 py-2 border border-slate-300 rounded-lg"
                >
                  {MAINTENANCE_TYPES.map((t) => (
                    <option key={t} value={t}>{t}</option>
                  ))}
                </select>
                <select
                  value={mntForm.engineerId}
                  onChange={(e) => setMntForm({ ...mntForm, engineerId: e.target.value })}
                  className="px-3 py-2 border border-slate-300 rounded-lg"
                >
                  {activeEngineers.map((eng) => (
                    <option key={eng.id} value={eng.id}>{eng.name}</option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">维保开始 *</label>
                  <input
                    type="date"
                    required
                    value={mntForm.startDate}
                    onChange={(e) => setMntForm({ ...mntForm, startDate: e.target.value })}
                    className="w-full px-2.5 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">预计/结束日期</label>
                  <input
                    type="date"
                    value={mntForm.endDate}
                    onChange={(e) => setMntForm({ ...mntForm, endDate: e.target.value })}
                    className="w-full px-2.5 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">维保工时(h)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.5"
                    value={mntForm.plannedHours}
                    onChange={(e) => setMntForm({ ...mntForm, plannedHours: Number(e.target.value) })}
                    className="w-full px-2.5 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
              </div>
              <textarea
                required
                rows={2}
                value={mntForm.description}
                onChange={(e) => setMntForm({ ...mntForm, description: e.target.value })}
                placeholder="维保故障现象与处理要求"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg"
              />
              <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={mntForm.hasComplaint}
                  onChange={(e) => setMntForm({ ...mntForm, hasComplaint: e.target.checked })}
                />
                <span>客户反馈 / 投诉标记</span>
              </label>
              <input
                value={mntForm.customerFeedback}
                onChange={(e) => setMntForm({ ...mntForm, customerFeedback: e.target.value })}
                placeholder="客户反馈或现场评价（选填）"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
              />
              <button
                type="submit"
                disabled={submitting}
                className="w-full py-2 bg-indigo-600 disabled:opacity-60 text-white rounded-lg font-medium cursor-pointer"
              >
                {submitting ? '提交中...' : '提交工单'}
              </button>
            </form>
          </div>
        </div>
      )}

      {showQualModal && (
        <div
          className="m-0! fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !submitting) setShowQualModal(false);
          }}
        >
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4 text-sm">
            <div className="flex justify-between items-center">
              <h3 className="font-semibold text-slate-900">登记投诉 / LOP / DCN 记录</h3>
              <button
                type="button"
                disabled={submitting}
                onClick={() => { if (!submitting) setShowQualModal(false); }}
                className="cursor-pointer disabled:opacity-40"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleCreateQual} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <select
                  required
                  value={qualForm.projectId}
                  onChange={(e) => setQualForm({ ...qualForm, projectId: e.target.value })}
                  className="px-3 py-2 border border-slate-300 rounded-lg"
                >
                  {eligibleProjects.length === 0 && (
                    <option value="">暂无可选正式项目</option>
                  )}
                  {eligibleProjects.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
                <select
                  value={qualForm.engineerId}
                  onChange={(e) => setQualForm({ ...qualForm, engineerId: e.target.value })}
                  className="px-3 py-2 border border-slate-300 rounded-lg"
                >
                  {activeEngineers.map((eng) => (
                    <option key={eng.id} value={eng.id}>{eng.name}</option>
                  ))}
                </select>
                <select
                  value={qualForm.recordType}
                  onChange={(e) => setQualForm({ ...qualForm, recordType: e.target.value })}
                  className="px-3 py-2 border border-slate-300 rounded-lg"
                >
                  {QUALITY_RECORD_TYPES.map((t) => (
                    <option key={t} value={t}>{t}</option>
                  ))}
                </select>
                <select
                  value={qualForm.category}
                  onChange={(e) => setQualForm({ ...qualForm, category: e.target.value })}
                  className="px-3 py-2 border border-slate-300 rounded-lg"
                >
                  {COMPLAINT_CATEGORIES.map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
                <input
                  type="number"
                  min="0"
                  value={qualForm.dcnMaterialCost}
                  onChange={(e) =>
                    setQualForm({ ...qualForm, dcnMaterialCost: Math.max(0, Number(e.target.value)) })
                  }
                  placeholder="DCN物料成本(元)"
                  className="px-3 py-2 border border-slate-300 rounded-lg"
                />
                <input
                  type="number"
                  min="0"
                  value={qualForm.dcnLaborCost}
                  onChange={(e) =>
                    setQualForm({ ...qualForm, dcnLaborCost: Math.max(0, Number(e.target.value)) })
                  }
                  placeholder="DCN人工成本(元)"
                  className="px-3 py-2 border border-slate-300 rounded-lg"
                />
                <div>
                  <label className="block text-[11px] text-slate-500 mb-0.5">发生日期 *</label>
                  <input
                    type="date"
                    required
                    value={qualForm.occurDate}
                    onChange={(e) => setQualForm({ ...qualForm, occurDate: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-500 mb-0.5">对绩效扣分值</label>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    value={qualForm.penaltyPoints}
                    onChange={(e) =>
                      setQualForm({ ...qualForm, penaltyPoints: Number(e.target.value) })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                  />
                </div>
              </div>
              <textarea
                required
                rows={2}
                value={qualForm.description}
                onChange={(e) => setQualForm({ ...qualForm, description: e.target.value })}
                placeholder="问题或变更详情"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
              />
              <input
                value={qualForm.resolution}
                onChange={(e) => setQualForm({ ...qualForm, resolution: e.target.value })}
                placeholder="处理结果 / 整改措施（选填）"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
              />
              <button
                type="submit"
                disabled={submitting}
                className="w-full py-2 bg-indigo-600 disabled:opacity-60 text-white rounded-lg font-medium cursor-pointer"
              >
                {submitting ? '提交中...' : '确认登记'}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* 维保工单联动记报工弹窗 */}
      {mntTsTarget && (
        <div
          className="m-0! fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !submitting) setMntTsTarget(null);
          }}
        >
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4 text-sm">
            <div className="flex justify-between items-center">
              <h3 className="font-semibold text-slate-900">
                维保工单联动记报工 · {mntTsTarget.order_code}
              </h3>
              <button
                type="button"
                disabled={submitting}
                onClick={() => { if (!submitting) setMntTsTarget(null); }}
                className="cursor-pointer disabled:opacity-40"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-500">
              维保工程师：<strong>{mntTsTarget.engineer_name}</strong> · 关联项目：{mntTsTarget.project_name}
            </p>
            <form onSubmit={handleSubmitMntTimesheet} className="space-y-3 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">报工日期</label>
                  <input
                    type="date"
                    required
                    value={mntTsForm.workDate}
                    onChange={(e) => {
                      const nextDate = e.target.value;
                      const nextWk = dateStrToWeekCode(nextDate);
                      const matchingDsp = nextWk
                        ? mntDispatches.filter((d) => d.week_code === nextWk)
                        : mntDispatches;
                      const curStillValid = matchingDsp.some(
                        (d) => String(d.id) === String(mntTsForm.dispatchId)
                      );
                      setMntTsForm({
                        ...mntTsForm,
                        workDate: nextDate,
                        dispatchId: curStillValid
                          ? mntTsForm.dispatchId
                          : matchingDsp[0]
                          ? String(matchingDsp[0].id)
                          : '',
                      });
                    }}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">维保工时 (1 ~ 24h)</label>
                  <input
                    type="number"
                    step="1"
                    min="1"
                    max="24"
                    required
                    value={mntTsForm.hours}
                    onChange={(e) => setMntTsForm({ ...mntTsForm, hours: Number(e.target.value) })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">工时归属口径</label>
                {(() => {
                  const isPmProxyOther =
                    user.role === 'pm' &&
                    Number(mntTsTarget.engineer_id) !== Number(user.engineerId || -1);
                  const isDispatcherProxyOther =
                    user.role === 'dispatcher' &&
                    Number(mntTsTarget.engineer_id) !== Number(user.engineerId || -1);
                  return (
                    <>
                      <select
                        value={mntTsForm.workCategory}
                        onChange={(e) => setMntTsForm({ ...mntTsForm, workCategory: e.target.value })}
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                      >
                        {!isPmProxyOther && (
                          <option value="内部支持">内部支持（维保售后工时，不占周项目额度）</option>
                        )}
                        {!isDispatcherProxyOther && (
                          <option value="项目有效工时">项目有效工时（须关联本人派工单）</option>
                        )}
                      </select>
                      {isPmProxyOther && mntDispatches.length === 0 && (
                        <p className="text-[11px] text-amber-700 mt-1">
                          PM 不可代报他人非项目工时；当前工程师在此项目下无可用派工单，请先在「周派工调度」下发派工，或由工程师本人/调度岗填报「内部支持」。
                        </p>
                      )}
                    </>
                  );
                })()}
              </div>
              {mntTsForm.workCategory === '项目有效工时' && (() => {
                const targetWk = dateStrToWeekCode(mntTsForm.workDate);
                const weekFilteredDispatches = targetWk
                  ? mntDispatches.filter((d) => d.week_code === targetWk)
                  : mntDispatches;
                return (
                <div>
                  <label className="block font-medium text-slate-700 mb-1">
                    关联派工单{targetWk ? `（${targetWk}）` : ''}
                  </label>
                  <select
                    required
                    value={mntTsForm.dispatchId}
                    onChange={(e) => setMntTsForm({ ...mntTsForm, dispatchId: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  >
                    <option value="">请选择派工单...</option>
                    {weekFilteredDispatches.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.dispatch_code} ({d.week_code} · 剩 {d.remaining_reportable_hours}h)
                      </option>
                    ))}
                  </select>
                </div>
                );
              })()}
              <div>
                <label className="block font-medium text-slate-700 mb-1">维保工作内容 *</label>
                <textarea
                  required
                  rows={2}
                  value={mntTsForm.workContent}
                  onChange={(e) => setMntTsForm({ ...mntTsForm, workContent: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <button
                type="submit"
                disabled={submitting || mntTsLoading}
                className="w-full py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white rounded-lg font-medium cursor-pointer"
              >
                {submitting ? '提交中...' : mntTsLoading ? '加载派工单...' : '提交维保报工单'}
              </button>
            </form>
          </div>
        </div>
      )}

      <ActionDialog config={dialogConfig} onClose={() => setDialogConfig(null)} />
    </>
  );
};
