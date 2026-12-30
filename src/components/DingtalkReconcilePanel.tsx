import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  Upload,
  Settings,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  X,
  ClipboardCheck,
} from 'lucide-react';
import { apiFetch, downloadCsv, readCsvFileWithEncoding, type CurrentUser } from '../api';
import { ActionDialog, type ActionDialogConfig } from './ActionDialog';

interface DingtalkReconcilePanelProps {
  monthCode: string;
  user: CurrentUser;
  anomalyBadgeCount?: number;
  onAnomalyCountChange?: (count: number) => void;
  onSyncedToSnapshots: () => Promise<void>;
  onToast: (toast: { type: 'ok' | 'err'; text: string }) => void;
}

export const DingtalkReconcilePanel: React.FC<DingtalkReconcilePanelProps> = ({
  monthCode,
  user,
  onAnomalyCountChange,
  onSyncedToSnapshots,
  onToast,
}) => {
  const canManage = user.role === 'admin' || user.role === 'hr';
  const [rows, setRows] = useState<any[]>([]);
  const [summary, setSummary] = useState<any>(null);
  const [onlyAnomaly, setOnlyAnomaly] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Record<number, boolean>>({});
  const [loading, setLoading] = useState(false);

  const [showConfigModal, setShowConfigModal] = useState(false);
  const [config, setConfig] = useState<any>({
    appKey: '',
    appSecret: '',
    hasSecret: false,
    appSecretMasked: '',
    agentId: '',
    corpId: '',
    syncEnabled: false,
    lastSyncAt: '',
    lastSyncStatus: '',
  });
  const [syncingApi, setSyncingApi] = useState(false);
  const [submittingConfig, setSubmittingConfig] = useState(false);
  const [submittingVerify, setSubmittingVerify] = useState(false);
  const loadSeqRef = useRef(0);

  const [verifyTarget, setVerifyTarget] = useState<any>(null);
  const [dialogConfig, setDialogConfig] = useState<ActionDialogConfig | null>(null);
  const [verifyForm, setVerifyForm] = useState({
    verifyStatus: '已核实一致' as '待核对' | '已核实一致' | '异常待跟进',
    verifyNote: '',
  });

  useEffect(() => {
    if (!showConfigModal && !verifyTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (verifyTarget && !submittingVerify) setVerifyTarget(null);
      else if (showConfigModal && !submittingConfig && !syncingApi) setShowConfigModal(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showConfigModal, verifyTarget, submittingConfig, submittingVerify, syncingApi]);

  const load = async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const res = await apiFetch(
        `/api/dingtalk/reconcile?monthCode=${encodeURIComponent(monthCode)}${
          onlyAnomaly ? '&onlyAnomaly=1' : ''
        }`
      );
      if (seq !== loadSeqRef.current) return;
      setRows(res.rows || []);
      setSummary(res.summary || null);
      if (onAnomalyCountChange && res.summary) {
        onAnomalyCountChange(Number(res.summary.anomalyEngineerCount || 0));
      }
      if (canManage) {
        const cfgRes = await apiFetch('/api/dingtalk/config');
        if (seq !== loadSeqRef.current) return;
        if (cfgRes.config) {
          setConfig((prev: any) => ({ ...prev, ...cfgRes.config, appSecret: '' }));
        }
      }
    } catch (err: any) {
      if (seq !== loadSeqRef.current) return;
      onToast({ type: 'err', text: err?.message || '加载钉钉考勤核对数据失败' });
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [monthCode, onlyAnomaly]);

  const toggleExpand = (eid: number) => {
    setExpandedIds((prev) => ({ ...prev, [eid]: !prev[eid] }));
  };

  const [uploadingCsv, setUploadingCsv] = useState(false);
  const monthCodeRef = useRef(monthCode);
  monthCodeRef.current = monthCode;

  const handleDingtalkCsvUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const inputEl = e.currentTarget;
    const file = inputEl.files?.[0];
    if (!file || uploadingCsv) {
      inputEl.value = '';
      return;
    }
    const reqMonth = monthCode;
    setUploadingCsv(true);
    try {
      const text = await readCsvFileWithEncoding(file);
      const res = await apiFetch('/api/dingtalk/import-csv', {
        method: 'POST',
        body: JSON.stringify({ csvText: text, monthCode: reqMonth }),
      });
      if (monthCodeRef.current === reqMonth) await load();
      const hasErrors = Array.isArray(res.errors) && res.errors.length > 0;
      const errTip = hasErrors
        ? `（${res.errors.length} 行失败：${res.errors.slice(0, 3).join('；')}）`
        : '';
      onToast({
        type: hasErrors ? 'err' : 'ok',
        text: `钉钉考勤 CSV 导入完成：新增 ${res.imported} 条、更新 ${res.updated} 条${errTip}`,
      });
    } catch (err: any) {
      onToast({ type: 'err', text: err?.message || '钉钉 CSV 导入失败' });
    } finally {
      setUploadingCsv(false);
      inputEl.value = '';
    }
  };

  const handleSyncToSnapshots = () => {
    setDialogConfig({
      title: `同步 ${monthCode} 钉钉汇总至考勤快照`,
      description:
        '将按钉钉月度出勤与请假汇总写入「月度考勤快照台账」（已结算锁定的快照会自动跳过）。',
      confirmText: '确认同步',
      tone: 'emerald',
      onConfirm: async () => {
        try {
          const res = await apiFetch('/api/dingtalk/sync-to-snapshots', {
            method: 'POST',
            body: JSON.stringify({ monthCode }),
          });
          await onSyncedToSnapshots();
          onToast({
            type: 'ok',
            text: `已同步写入考勤快照 ${res.synced} 条，跳过已锁定 ${res.skippedSettled} 条`,
          });
        } catch (err: any) {
          onToast({ type: 'err', text: err?.message || '同步考勤快照失败' });
          throw err;
        }
      },
    });
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingConfig) return;
    setSubmittingConfig(true);
    try {
      await apiFetch('/api/dingtalk/config', {
        method: 'PUT',
        body: JSON.stringify({
          appKey: config.appKey,
          appSecret: config.appSecret,
          agentId: config.agentId,
          corpId: config.corpId,
          syncEnabled: config.syncEnabled,
        }),
      });
      await load();
      onToast({ type: 'ok', text: '钉钉开放平台接口配置已保存' });
    } catch (err: any) {
      onToast({ type: 'err', text: err?.message || '保存失败' });
    } finally {
      setSubmittingConfig(false);
    }
  };

  const handleTriggerApiSync = async () => {
    setSyncingApi(true);
    try {
      const res = await apiFetch('/api/dingtalk/sync', {
        method: 'POST',
        body: JSON.stringify({ monthCode }),
      });
      await load();
      onToast({ type: 'ok', text: res.message || '钉钉接口同步完成' });
    } catch (err: any) {
      onToast({ type: 'err', text: err?.message || '钉钉同步失败' });
    } finally {
      setSyncingApi(false);
    }
  };

  const handleSaveVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!verifyTarget || submittingVerify) return;
    setSubmittingVerify(true);
    try {
      await apiFetch(`/api/dingtalk/reconcile/${verifyTarget.engineerId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          monthCode,
          verifyStatus: verifyForm.verifyStatus,
          verifyNote: verifyForm.verifyNote,
        }),
      });
      const targetName = verifyTarget.engineerName;
      setVerifyTarget(null);
      await load();
      onToast({ type: 'ok', text: `已更新 ${targetName} 的核对状态` });
    } catch (err: any) {
      onToast({ type: 'err', text: err?.message || '保存核实状态失败' });
    } finally {
      setSubmittingVerify(false);
    }
  };

  const renderAnomalyBadge = (a: string) => {
    const cls =
      a === '请假冲突'
        ? 'bg-rose-100 text-rose-800 border-rose-200'
        : a === '超报'
        ? 'bg-orange-100 text-orange-800 border-orange-200'
        : a === '加班不一致'
        ? 'bg-violet-100 text-violet-800 border-violet-200'
        : 'bg-amber-100 text-amber-800 border-amber-200';
    return (
      <span
        key={a}
        className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[11px] font-medium ${cls}`}
      >
        {a}
      </span>
    );
  };

  return (
    <>
      <div className="space-y-4">
      {/* 顶部汇总 KPI 卡片 */}
      {summary && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm">
            <div className="text-slate-500">核对人数 / 异常人数</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-xl font-bold text-slate-900 tabular-nums">
                {summary.totalEngineers} 人
              </span>
              <span
                className={`font-semibold tabular-nums ${
                  summary.anomalyEngineerCount > 0 ? 'text-rose-600' : 'text-emerald-600'
                }`}
              >
                {summary.anomalyEngineerCount > 0
                  ? `${summary.anomalyEngineerCount} 人存在差异`
                  : '全部一致'}
              </span>
            </div>
            <div className="mt-1 text-[11px] text-slate-400">
              已导入钉钉记录：{summary.withDingtalkCount} 人
            </div>
          </div>

          <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm">
            <div className="text-slate-500">钉钉出勤+加班 vs 系统总报工</div>
            <div className="mt-1 flex items-baseline gap-2 tabular-nums">
              <span className="text-lg font-bold text-slate-800">
                {summary.dingtalkTotalHours}h
              </span>
              <span className="text-slate-400">vs</span>
              <span className="text-lg font-bold text-indigo-700">
                {summary.sysTotalHours}h
              </span>
            </div>
            <div className="mt-1 text-[11px] text-slate-400">
              月度总差额：
              {Number((summary.sysTotalHours - summary.dingtalkTotalHours).toFixed(2))}h
            </div>
          </div>

          <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm">
            <div className="text-slate-500">异常类型分布（容差 ±0.5h）</div>
            <div className="mt-1.5 flex flex-wrap gap-1.5 tabular-nums">
              <span className="px-2 py-0.5 rounded bg-orange-50 text-orange-700">
                超报 {summary.overReportCount}
              </span>
              <span className="px-2 py-0.5 rounded bg-amber-50 text-amber-700">
                漏报 {summary.underReportCount}
              </span>
              <span className="px-2 py-0.5 rounded bg-rose-50 text-rose-700">
                请假冲突 {summary.leaveConflictCount}
              </span>
              <span className="px-2 py-0.5 rounded bg-violet-50 text-violet-700">
                加班不一致 {summary.overtimeMismatchCount}
              </span>
            </div>
          </div>

          <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm">
            <div className="text-slate-500">HR / 管理人工核实进度</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-xl font-bold text-emerald-600 tabular-nums">
                {summary.verifiedCount} / {summary.totalEngineers}
              </span>
              <span className="text-slate-500">已核实一致</span>
            </div>
            <div className="mt-1 text-[11px] text-slate-400 truncate">
              {config.lastSyncStatus
                ? `接口：${config.lastSyncStatus}`
                : '当前模式：钉钉 CSV 导入 + 接口预留'}
            </div>
          </div>
        </div>
      )}

      {/* 顶部工具栏 */}
      <div className="bg-white p-3.5 rounded-xl border border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          {canManage && (
            <>
              <button
                type="button"
                onClick={() =>
                  downloadCsv(
                    `/api/dingtalk/template.csv?monthCode=${encodeURIComponent(monthCode)}`,
                    `dingtalk_attendance_template_${monthCode}.csv`
                  ).catch((err: any) =>
                    onToast({ type: 'err', text: err?.message || '下载钉钉模板失败' })
                  )
                }
                className="inline-flex items-center gap-1 px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" /> 下载钉钉模板
              </button>
              <label className="inline-flex items-center gap-1 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg cursor-pointer font-medium">
                <Upload className="w-3.5 h-3.5" /> 导入钉钉 CSV
                <input
                  type="file"
                  accept=".csv"
                  disabled={uploadingCsv}
                  onChange={handleDingtalkCsvUpload}
                  className="hidden"
                />
              </label>
              <button
                type="button"
                onClick={() => setShowConfigModal(true)}
                className="inline-flex items-center gap-1 px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg cursor-pointer"
              >
                <Settings className="w-3.5 h-3.5" /> 钉钉接口配置
              </button>
              <button
                type="button"
                onClick={handleSyncToSnapshots}
                className="inline-flex items-center gap-1 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg cursor-pointer font-medium"
              >
                <RefreshCw className="w-3.5 h-3.5" /> 一键同步至考勤快照
              </button>
            </>
          )}
          {user.role !== 'engineer' && (
            <button
              type="button"
              onClick={() =>
                downloadCsv(
                  `/api/exports/dingtalk-reconcile?monthCode=${encodeURIComponent(monthCode)}${onlyAnomaly ? '&onlyAnomaly=1' : ''}`,
                  `dingtalk_reconcile_${monthCode}${onlyAnomaly ? '_anomaly' : ''}.csv`
                ).catch((err: any) =>
                  onToast({ type: 'err', text: err?.message || '导出核对差异失败' })
                )
              }
              className="inline-flex items-center gap-1 px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" /> 导出核对差异 CSV
            </button>
          )}
        </div>

        <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={onlyAnomaly}
            onChange={(e) => setOnlyAnomaly(e.target.checked)}
          />
          <span>仅看异常人员</span>
        </label>
      </div>

      {/* 主表格：人 × 月度汇总（可展开逐日明细） */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
        <table className="w-full min-w-[820px] text-xs text-left">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
            <tr>
              <th className="px-3 py-3 w-8"></th>
              <th className="px-3 py-3">工程师 / 属性</th>
              <th className="px-3 py-3">钉钉出勤 / 加班 / 请假</th>
              <th className="px-3 py-3">系统总报工（项目 / 待审）</th>
              <th className="px-3 py-3">月度差异</th>
              <th className="px-3 py-3">异常标红（容差 ±0.5h）</th>
              <th className="px-3 py-3">核对状态与备注</th>
              {canManage && <th className="px-3 py-3 text-right">核实操作</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading && rows.length === 0 ? (
              <tr>
                <td colSpan={canManage ? 8 : 7} className="px-4 py-8 text-center text-slate-400">
                  正在加载 {monthCode} 钉钉核对数据...
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={canManage ? 8 : 7} className="px-4 py-8 text-center text-slate-400">
                  当前条件下暂无核对记录
                </td>
              </tr>
            ) : (
              rows.map((r) => {
                const isExpanded = Boolean(expandedIds[r.engineerId]);
                const hasAnomaly = r.anomalyTypes && r.anomalyTypes.length > 0;
                return (
                  <React.Fragment key={r.engineerId}>
                    <tr
                      className={`hover:bg-slate-50/70 ${
                        hasAnomaly ? 'bg-rose-50/25' : ''
                      }`}
                    >
                      <td className="px-3 py-3">
                        <button
                          type="button"
                          onClick={() => toggleExpand(r.engineerId)}
                          className="p-1 rounded hover:bg-slate-200/70 text-slate-500 cursor-pointer"
                          title="展开逐日对比明细"
                        >
                          {isExpanded ? (
                            <ChevronDown className="w-4 h-4" />
                          ) : (
                            <ChevronRight className="w-4 h-4" />
                          )}
                        </button>
                      </td>
                      <td className="px-3 py-3">
                        <button
                          type="button"
                          onClick={() => toggleExpand(r.engineerId)}
                          className="text-left cursor-pointer"
                        >
                          <div className="font-semibold text-slate-900">
                            {r.engineerName}{' '}
                            <span className="font-mono font-normal text-slate-400">
                              ({r.engineerCode})
                            </span>
                          </div>
                          <div className="text-slate-500">
                            {r.resourceType === 'CORE' ? 'Core' : '浮动'} · {r.jobRole}({r.expLevel})
                          </div>
                        </button>
                      </td>
                      <td className="px-3 py-3 tabular-nums">
                        <div>
                          总 <strong className="text-slate-900">{r.dingtalkTotalHours}h</strong>
                          <span className="text-slate-400 ml-1">({r.dingtalkDays}天)</span>
                        </div>
                        <div className="text-slate-500">
                          出勤 {r.dingtalkActualHours}h / 加班 {r.dingtalkOvertimeHours}h / 请假{' '}
                          {r.dingtalkLeaveHours}h
                        </div>
                      </td>
                      <td className="px-3 py-3 tabular-nums">
                        <div>
                          总 <strong className="text-indigo-700">{r.sysTotalHours}h</strong>
                          {r.sysOvertimeHours > 0 && (
                            <span className="ml-1 text-violet-600">
                              (含加班 {r.sysOvertimeHours}h)
                            </span>
                          )}
                        </div>
                        <div className="text-slate-500">
                          项目 {r.sysProjectHours}h / 非项目 {r.sysInternalHours}h / 待审{' '}
                          {r.sysPendingHours}h
                        </div>
                      </td>
                      <td className="px-3 py-3 tabular-nums font-bold">
                        <span
                          className={
                            Math.abs(r.diffHours) <= 0.5
                              ? 'text-emerald-600'
                              : r.diffHours > 0
                              ? 'text-orange-600'
                              : 'text-rose-600'
                          }
                        >
                          {r.diffHours > 0 ? `+${r.diffHours}h` : `${r.diffHours}h`}
                        </span>
                      </td>
                      <td className="px-3 py-3">
                        {hasAnomaly ? (
                          <div className="space-y-1">
                            <div className="flex flex-wrap gap-1">
                              {r.anomalyTypes.map((a: string) => renderAnomalyBadge(a))}
                            </div>
                            <div className="text-[11px] text-rose-600">
                              异常 {r.anomalyDaysCount} 天（点击左侧箭头看逐日明细）
                            </div>
                          </div>
                        ) : r.dingtalkDays === 0 && r.sysTotalHours === 0 ? (
                          <span className="text-slate-400">本月无数据</span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-emerald-700">
                            <CheckCircle2 className="w-3.5 h-3.5" /> 核对一致
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        <span
                          className={`inline-flex px-2 py-0.5 rounded-full font-medium ${
                            r.verifyStatus === '已核实一致'
                              ? 'bg-emerald-100 text-emerald-700'
                              : r.verifyStatus === '异常待跟进'
                              ? 'bg-rose-100 text-rose-700'
                              : 'bg-slate-100 text-slate-600'
                          }`}
                        >
                          {r.verifyStatus}
                        </span>
                        {r.verifyNote && (
                          <div className="text-[11px] text-slate-500 mt-0.5 max-w-[180px] truncate" title={r.verifyNote}>
                            {r.verifyNote}
                          </div>
                        )}
                      </td>
                      {canManage && (
                        <td className="px-3 py-3 text-right whitespace-nowrap">
                          {user.role !== 'admin' &&
                          Boolean(user.engineerId) &&
                          Number(r.engineerId) === Number(user.engineerId) ? (
                            <span className="text-[11px] text-amber-700">本人异常（待他人/管理员核实）</span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setVerifyTarget(r);
                                setVerifyForm({
                                  verifyStatus: r.verifyStatus || '已核实一致',
                                  verifyNote: r.verifyNote || '',
                                });
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded cursor-pointer"
                            >
                              <ClipboardCheck className="w-3.5 h-3.5" /> 核实标记
                            </button>
                          )}
                        </td>
                      )}
                    </tr>

                    {/* 展开子表：逐日核对明细 */}
                    {isExpanded && (
                      <tr className="bg-slate-50/80">
                        <td colSpan={canManage ? 8 : 7} className="px-6 py-3">
                          <div className="text-[11px] font-semibold text-slate-700 mb-2 flex items-center justify-between">
                            <span>
                              {r.engineerName} · {monthCode} 逐日考勤与报工对比明细（共{' '}
                              {(r.dailyDetails || []).length} 天有记录）
                            </span>
                          </div>
                          {(r.dailyDetails || []).length === 0 ? (
                            <div className="text-slate-400 py-2">
                              该工程师本月暂无钉钉打卡与系统报工记录
                            </div>
                          ) : (
                            <div className="border border-slate-200 rounded-lg overflow-x-auto bg-white">
                              <table className="w-full min-w-[680px] text-[11px] text-left">
                                <thead className="bg-slate-100 text-slate-600">
                                  <tr>
                                    <th className="px-3 py-2">日期</th>
                                    <th className="px-3 py-2">钉钉状态 / 打卡时段</th>
                                    <th className="px-3 py-2">钉钉出勤 / 加班 / 请假</th>
                                    <th className="px-3 py-2">系统报工（项目 / 非项目 / 待审）</th>
                                    <th className="px-3 py-2">当日差额</th>
                                    <th className="px-3 py-2">当日异常判定</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100">
                                  {r.dailyDetails.map((d: any) => (
                                    <tr
                                      key={d.workDate}
                                      className={
                                        d.anomalies.length > 0 ? 'bg-rose-50/50' : ''
                                      }
                                    >
                                      <td className="px-3 py-2 font-mono font-medium">
                                        {d.workDate}
                                        {d.isWeeklyWeek && (
                                          <span className="ml-1.5 px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 font-sans text-[10px]">
                                            整周核对
                                          </span>
                                        )}
                                      </td>
                                      <td className="px-3 py-2">
                                        <span className="font-medium text-slate-800">
                                          {d.attendanceStatus}
                                        </span>
                                        {(d.checkInTime || d.checkOutTime) && (
                                          <span className="ml-1.5 text-slate-500 tabular-nums">
                                            {d.checkInTime || '--'} ~ {d.checkOutTime || '--'}
                                          </span>
                                        )}
                                      </td>
                                      <td className="px-3 py-2 tabular-nums">
                                        出勤 {d.dingtalkActualHours}h · 加班{' '}
                                        {d.dingtalkOvertimeHours}h · 请假 {d.dingtalkLeaveHours}h
                                      </td>
                                      <td className="px-3 py-2 tabular-nums">
                                        <strong className="text-indigo-700">
                                          {d.sysTotalHours}h
                                        </strong>
                                        <span className="text-slate-500 ml-1">
                                          (项 {d.sysProjectHours} / 非 {d.sysInternalHours} / 审{' '}
                                          {d.sysPendingHours})
                                        </span>
                                      </td>
                                      <td className="px-3 py-2 tabular-nums font-semibold">
                                        {d.isWeeklyWeek ? (
                                          <span className="text-slate-500 font-normal">
                                            {d.diffHours > 0 ? `+${d.diffHours}h` : `${d.diffHours}h`} (按周核对)
                                          </span>
                                        ) : (
                                          <span
                                            className={
                                              Math.abs(d.diffHours) <= 0.5
                                                ? 'text-emerald-600'
                                                : 'text-rose-600'
                                            }
                                          >
                                            {d.diffHours > 0 ? `+${d.diffHours}h` : `${d.diffHours}h`}
                                          </span>
                                        )}
                                      </td>
                                      <td className="px-3 py-2">
                                        {d.anomalies.length > 0 ? (
                                          <div className="flex flex-wrap gap-1">
                                            {d.anomalies.map((a: string) => renderAnomalyBadge(a))}
                                          </div>
                                        ) : (
                                          <span className="text-emerald-600">正常</span>
                                        )}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      </div>

      {/* 弹窗 1：钉钉开放平台接口配置 */}
      {showConfigModal && (
        <div
          className="m-0! fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          onClick={() => {
            if (!submittingConfig && !syncingApi) setShowConfigModal(false);
          }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4 text-sm"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="font-semibold text-slate-900">钉钉开放平台接口配置（预留直连同步）</h3>
              <button
                type="button"
                disabled={submittingConfig || syncingApi}
                onClick={() => setShowConfigModal(false)}
                className="text-slate-400 hover:text-slate-600 disabled:opacity-40 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSaveConfig} className="space-y-3 text-xs">
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-slate-600 leading-relaxed">
                <AlertTriangle className="w-3.5 h-3.5 inline mr-1 text-amber-600" />
                未申请钉钉企业内部应用凭证前，可直接使用外部「导入钉钉 CSV」核对；填写下方凭证后可一键测试连通钉钉开放平台。
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">AppKey</label>
                <input
                  value={config.appKey}
                  onChange={(e) => setConfig({ ...config, appKey: e.target.value })}
                  placeholder="如：dingxxxxxxxx"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  AppSecret {config.hasSecret ? `（已保存：${config.appSecretMasked}，留空不修改）` : ''}
                </label>
                <input
                  type="password"
                  value={config.appSecret}
                  onChange={(e) => setConfig({ ...config, appSecret: e.target.value })}
                  placeholder={config.hasSecret ? '留空保持原秘钥不变' : '填写钉钉应用 AppSecret'}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">AgentId</label>
                  <input
                    value={config.agentId}
                    onChange={(e) => setConfig({ ...config, agentId: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">CorpId</label>
                  <input
                    value={config.corpId}
                    onChange={(e) => setConfig({ ...config, corpId: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                  />
                </div>
              </div>
              <label className="inline-flex items-center gap-2 text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.syncEnabled}
                  onChange={(e) => setConfig({ ...config, syncEnabled: e.target.checked })}
                />
                <span>启用钉钉定时/一键同步通道</span>
              </label>
              {config.lastSyncAt && (
                <div className="text-[11px] text-slate-500">
                  最近同步：{config.lastSyncAt} · {config.lastSyncStatus}
                </div>
              )}
              <div className="flex justify-between items-center pt-3 border-t border-slate-100">
                <button
                  type="button"
                  disabled={syncingApi}
                  onClick={handleTriggerApiSync}
                  className="inline-flex items-center gap-1 px-3 py-2 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 rounded-lg cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${syncingApi ? 'animate-spin' : ''}`} />
                  立即测试同步
                </button>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={submittingConfig || syncingApi}
                    onClick={() => setShowConfigModal(false)}
                    className="px-4 py-2 text-slate-600 hover:bg-slate-100 disabled:opacity-40 rounded-lg cursor-pointer"
                  >
                    关闭
                  </button>
                  <button
                    type="submit"
                    disabled={submittingConfig}
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer"
                  >
                    {submittingConfig ? '保存中...' : '保存配置'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 弹窗 2：人工核实标记 */}
      {verifyTarget && (
        <div
          className="m-0! fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          onClick={() => {
            if (!submittingVerify) setVerifyTarget(null);
          }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4 text-sm"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="font-semibold text-slate-900">
              钉钉核对人工核实 · {verifyTarget.engineerName} ({monthCode})
            </h3>
            <form onSubmit={handleSaveVerify} className="space-y-3 text-xs">
              <div>
                <label className="block font-medium text-slate-700 mb-1">核对状态</label>
                <select
                  value={verifyForm.verifyStatus}
                  onChange={(e) =>
                    setVerifyForm({ ...verifyForm, verifyStatus: e.target.value as any })
                  }
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                >
                  <option value="待核对">待核对</option>
                  <option value="已核实一致">已核实一致</option>
                  <option value="异常待跟进">异常待跟进</option>
                </select>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">核实备注 / 差异说明</label>
                <textarea
                  rows={3}
                  value={verifyForm.verifyNote}
                  onChange={(e) => setVerifyForm({ ...verifyForm, verifyNote: e.target.value })}
                  placeholder="例如：已核对钉钉补卡单、或已通知工程师补报 12-10 工时"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={submittingVerify}
                  onClick={() => setVerifyTarget(null)}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-100 disabled:opacity-40 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submittingVerify}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer"
                >
                  {submittingVerify ? '保存中...' : '保存核实结果'}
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
