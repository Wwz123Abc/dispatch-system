import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  Upload,
  Lock,
  Unlock,
  Calculator,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';
import { apiFetch, downloadCsv, fmtMoney, fmtPct, readCsvFileWithEncoding, type CurrentUser } from '../api';
import { getCurrentMonthCode } from '../shared/domain';
import { DingtalkReconcilePanel } from '../components/DingtalkReconcilePanel';
import { ActionDialog, type ActionDialogConfig } from '../components/ActionDialog';

interface SettlementPageProps {
  user: CurrentUser;
}

export const SettlementPage: React.FC<SettlementPageProps> = ({ user }) => {
  const [tab, setTab] = useState<'settlements' | 'attendance' | 'dingtalk'>('settlements');
  const [dingtalkAnomalyCount, setDingtalkAnomalyCount] = useState<number>(0);
  const [monthCode, setMonthCode] = useState(getCurrentMonthCode);
  const [settlements, setSettlements] = useState<any[]>([]);
  const [snapshots, setSnapshots] = useState<any[]>([]);
  const [sortBy, setSortBy] = useState<'default' | 'profit' | 'utilization' | 'd3' | 'complaints'>('default');
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [dialogConfig, setDialogConfig] = useState<ActionDialogConfig | null>(null);
  const [calcSubmitting, setCalcSubmitting] = useState(false);
  const [lockSubmitting, setLockSubmitting] = useState(false);
  const [uploadingCsv, setUploadingCsv] = useState(false);
  const loadSeqRef = useRef(0);
  const monthCodeRef = useRef(monthCode);
  monthCodeRef.current = monthCode;

  const sortedSettlements = useMemo(() => {
    const list = [...settlements];
    if (sortBy === 'profit') return list.sort((a, b) => Number(b.monthly_profit || 0) - Number(a.monthly_profit || 0));
    if (sortBy === 'utilization') return list.sort((a, b) => Number(b.utilization_rate || 0) - Number(a.utilization_rate || 0));
    if (sortBy === 'd3') {
      return list.sort(
        (a, b) =>
          Number(b.d3_on_time_count || 0) +
          Number(b.stage_node_on_time_count || 0) -
          Number(b.stage_node_overdue_count || 0) -
          (Number(a.d3_on_time_count || 0) +
            Number(a.stage_node_on_time_count || 0) -
            Number(a.stage_node_overdue_count || 0))
      );
    }
    if (sortBy === 'complaints') {
      return list.sort((a, b) => {
        const cDiff = Number(a.complaint_count || 0) - Number(b.complaint_count || 0);
        return cDiff !== 0 ? cDiff : Number(b.monthly_profit || 0) - Number(a.monthly_profit || 0);
      });
    }
    return list;
  }, [settlements, sortBy]);

  const canCalculate = user.role === 'admin' || user.role === 'hr';
  const canSettle =
    user.role === 'admin' || user.role === 'hr' || user.role === 'pm';
  const canImportAttendance = user.role === 'admin' || user.role === 'hr';
  const isAdmin = user.role === 'admin';

  const load = async () => {
    const seq = ++loadSeqRef.current;
    try {
      const [sRes, aRes, dtRes] = await Promise.all([
        apiFetch(`/api/settlements?monthCode=${monthCode}`),
        apiFetch(`/api/attendance-snapshots?monthCode=${monthCode}`),
        apiFetch(`/api/dingtalk/reconcile?monthCode=${monthCode}`),
      ]);
      if (seq !== loadSeqRef.current) return;
      setSettlements(sRes.settlements || []);
      setSnapshots(aRes.snapshots || []);
      setDingtalkAnomalyCount(Number(dtRes?.summary?.anomalyEngineerCount || 0));
    } catch (err: any) {
      if (seq !== loadSeqRef.current) return;
      setToast({ type: 'err', text: err?.message || '加载考勤与月结数据失败' });
    }
  };

  useEffect(() => {
    if (!/^\d{4}-\d{2}$/.test(monthCode)) return;
    load();
  }, [monthCode]);

  const handleCalculate = async () => {
    if (calcSubmitting) return;
    const reqMonth = monthCode;
    setCalcSubmitting(true);
    setToast(null);
    try {
      const res = await apiFetch('/api/settlements/calculate', {
        method: 'POST',
        body: JSON.stringify({ monthCode: reqMonth }),
      });
      if (monthCodeRef.current === reqMonth) await load();
      const skippedNote =
        Number(res.skippedConfirmedCount || 0) > 0
          ? `；已跳过保留 ${res.skippedConfirmedCount} 名已确认归档记录`
          : '';
      setToast({
        type: 'ok',
        text: `已完成 ${reqMonth} 月度结算重算（更新 ${res.count} 名工程师，按派工快照折算单价计价${skippedNote}）`,
      });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '月度结算重算失败' });
    } finally {
      setCalcSubmitting(false);
    }
  };

  const handleConfirmGrade = (s: any) => {
    setDialogConfig({
      title: `确认/微调 ${s.engineer_name} 绩效等级`,
      description: `当前自动算分建议等级为「${s.grade}」，确认后将归档本月结算。`,
      confirmText: '确认归档',
      fields: [
        {
          key: 'grade',
          label: '综合绩效等级',
          type: 'select',
          required: true,
          defaultValue: s.grade || 'B',
          options: [
            { value: 'A', label: 'A（优秀）' },
            { value: 'B', label: 'B（良好）' },
            { value: 'C', label: 'C（合格）' },
            { value: 'D', label: 'D（待改进）' },
          ],
        },
        {
          key: 'reviewComment',
          label: '结算评语',
          type: 'textarea',
          defaultValue: s.review_comment || '核对无误确认归档',
          placeholder: '填写结算评语',
        },
      ],
      onConfirm: async (vals) => {
        const grade = (vals.grade || s.grade || 'B').trim().toUpperCase();
        try {
          await apiFetch(`/api/settlements/${s.id}/confirm`, {
            method: 'PATCH',
            body: JSON.stringify({ grade, reviewComment: vals.reviewComment || '' }),
          });
          await load();
          setToast({ type: 'ok', text: `已确认 ${s.engineer_name} 等级为 ${grade}` });
        } catch (err: any) {
          setToast({ type: 'err', text: err?.message || '绩效等级确认失败' });
          throw err;
        }
      },
    });
  };

  const handleUnconfirmSettlement = (s: any) => {
    setDialogConfig({
      title: `撤销 ${s.engineer_name}（${s.month_code}）月度结算确认？`,
      description: '撤销确认后，该工程师本月结算单将解除归档锁定，支持重新计算月结数据。',
      confirmText: '确认撤销',
      tone: 'rose',
      fields: [
        {
          key: 'reason',
          label: '撤销原因',
          type: 'text',
          required: true,
          placeholder: '例如：管理员已重刷考勤快照，需重算月结',
        },
      ],
      onConfirm: async (vals) => {
        try {
          await apiFetch(`/api/settlements/${s.id}/unconfirm`, {
            method: 'PATCH',
            body: JSON.stringify({ reason: vals.reason }),
          });
          await load();
          setToast({ type: 'ok', text: `已撤销 ${s.engineer_name} ${s.month_code} 结算确认锁定` });
        } catch (err: any) {
          setToast({ type: 'err', text: err?.message || '撤销确认失败' });
          throw err;
        }
      },
    });
  };

  const handleCsvUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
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
      const res = await apiFetch('/api/attendance-snapshots/import-csv', {
        method: 'POST',
        body: JSON.stringify({ csvText: text, monthCode: reqMonth }),
      });
      if (monthCodeRef.current === reqMonth) await load();
      const rowErrs = Array.isArray(res.errors) ? res.errors : [];
      if (rowErrs.length > 0) {
        setToast({
          type: 'err',
          text: `考勤导入完成：成功 ${res.imported} 条，跳过已锁定 ${res.skippedSettled} 条；另有 ${rowErrs.length} 行失败（${rowErrs.slice(0, 2).join('；')}）`,
        });
      } else {
        setToast({
          type: 'ok',
          text: `考勤导入完成：更新/新增 ${res.imported} 条，跳过已结算锁定 ${res.skippedSettled} 条`,
        });
      }
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '导入失败' });
    } finally {
      setUploadingCsv(false);
      inputEl.value = '';
    }
  };

  const handleSettleLock = () => {
    if (lockSubmitting) return;
    setDialogConfig({
      title: `确认锁定 ${monthCode} 考勤快照？`,
      description:
        '锁定后将冻结该月全部工程师考勤快照与工时提报（非管理员不可再修改或重算），确定继续吗？',
      confirmText: '确认锁定',
      onConfirm: async () => {
        setLockSubmitting(true);
        try {
          const res = await apiFetch('/api/attendance-snapshots/settle-month', {
            method: 'POST',
            body: JSON.stringify({ monthCode }),
          });
          await load();
          setToast({
            type: 'ok',
            text: `已锁定 ${monthCode} 考勤快照（共 ${res.lockedCount ?? 0} 条），该月数据已冻结`,
          });
        } catch (err: any) {
          setToast({ type: 'err', text: err?.message || '锁定本月快照失败' });
          throw err;
        } finally {
          setLockSubmitting(false);
        }
      },
    });
  };

  const handleUnlockRerun = (snap: any, mode: 'unlock' | 'new_version') => {
    const isDingtalkSource = String(snap.import_source || '').includes('钉钉');
    setDialogConfig({
      title:
        mode === 'new_version'
          ? `另存 ${snap.engineer_name} 更正版快照`
          : `解锁并重刷 ${snap.engineer_name} 考勤快照`,
      description:
        mode === 'new_version'
          ? `将保留旧版本快照并生成新版本号，操作全程写入审计日志。${isDingtalkSource ? '（钉钉来源快照以实际净出勤工时计入可用工时）' : ''}`
          : `解锁后允许修改实际出勤/请假工时或重新导入覆盖。${isDingtalkSource ? '（钉钉来源快照需直接调整实际出勤工时）' : ''}`,
      confirmText: mode === 'new_version' ? '生成更正版' : '确认解锁重刷',
      tone: 'indigo',
      fields: [
        {
          key: 'reason',
          label: '更正原因（必填，留痕审计）',
          type: 'text',
          required: true,
          defaultValue: '补录漏刷调休工时',
        },
        {
          key: 'actualAttendHours',
          label: '更正后的实际出勤工时 (h)',
          type: 'number',
          required: true,
          min: 0,
          step: 'any',
          defaultValue: String(snap.actual_attend_hours ?? 0),
        },
        {
          key: 'leaveHours',
          label: '更正后的请假工时 (h)',
          type: 'number',
          required: true,
          min: 0,
          step: 'any',
          defaultValue: String(snap.leave_hours ?? 0),
        },
      ],
      onConfirm: async (vals) => {
        try {
          await apiFetch(`/api/attendance-snapshots/${snap.id}/unlock-rerun`, {
            method: 'POST',
            body: JSON.stringify({
              mode,
              actualAttendHours: Number(vals.actualAttendHours ?? snap.actual_attend_hours ?? 0),
              leaveHours: Number(vals.leaveHours || 0),
              correctionReason: vals.reason,
            }),
          });
          await load();
          setToast({
            type: 'ok',
            text:
              mode === 'new_version'
                ? `已另存 ${snap.engineer_name} 更正版快照（旧版本已保留）`
                : `已解锁并重刷 ${snap.engineer_name} 的考勤快照`,
          });
        } catch (err: any) {
          setToast({ type: 'err', text: err?.message || '考勤快照操作失败' });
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
            月度考勤快照与个人盈亏绩效结算
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            {user.role === 'engineer'
              ? '展示本人月度考勤可用工时、加权有效工时、利用率与个人月度绩效结算明细'
              : '产出价值 = 加权有效工时 × 折算结算单价（等级工价 ÷ 目标利用率）；人力成本 = 考勤可用工时 × 等级工价；自动算分评级 + 主管/HR 微调确认'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="month"
            value={monthCode}
            onChange={(e) => setMonthCode(e.target.value || getCurrentMonthCode())}
            className="px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
          />
          {canCalculate && (
            <button
              onClick={handleCalculate}
              disabled={calcSubmitting}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white text-sm font-medium rounded-lg cursor-pointer"
            >
              <Calculator className="w-4 h-4" />
              {calcSubmitting ? '计算中...' : '重算本月盈亏'}
            </button>
          )}
        </div>
      </div>

      {toast && (
        <div
          className={`flex items-center justify-between p-3.5 rounded-xl border text-sm ${
            toast.type === 'err'
              ? 'bg-rose-50 border-rose-200 text-rose-700'
              : 'bg-emerald-50 border-emerald-200 text-emerald-800'
          }`}
        >
          <div className="flex flex-wrap items-center gap-2">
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

      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-slate-200">
        <div className="flex gap-1 sm:gap-2 text-xs sm:text-sm overflow-x-auto whitespace-nowrap no-scrollbar">
          <button
            onClick={() => setTab('settlements')}
            className={`px-4 py-2.5 font-medium border-b-2 -mb-px cursor-pointer ${
              tab === 'settlements'
                ? 'border-indigo-600 text-indigo-700'
                : 'border-transparent text-slate-500'
            }`}
          >
            月度盈亏与绩效结算 ({settlements.length})
          </button>
          <button
            onClick={() => setTab('attendance')}
            className={`px-4 py-2.5 font-medium border-b-2 -mb-px cursor-pointer ${
              tab === 'attendance'
                ? 'border-indigo-600 text-indigo-700'
                : 'border-transparent text-slate-500'
            }`}
          >
            月度考勤快照台账 ({snapshots.length})
          </button>
          <button
            onClick={() => setTab('dingtalk')}
            className={`px-4 py-2.5 font-medium border-b-2 -mb-px cursor-pointer inline-flex items-center gap-1.5 ${
              tab === 'dingtalk'
                ? 'border-indigo-600 text-indigo-700'
                : 'border-transparent text-slate-500'
            }`}
          >
            <span>钉钉考勤核对</span>
            {dingtalkAnomalyCount > 0 && (
              <span className="px-1.5 py-0.5 text-[10px] font-bold rounded-full bg-rose-100 text-rose-700">
                {dingtalkAnomalyCount} 异常
              </span>
            )}
          </button>
        </div>

        {user.role !== 'engineer' && (
          <div className="flex flex-wrap items-center gap-2 pb-2 sm:pb-1">
            {tab === 'settlements' ? (
              <button
                onClick={() =>
                  downloadCsv(
                    `/api/exports/settlements?monthCode=${monthCode}`,
                    `monthly_settlements_${monthCode}.csv`
                  ).catch((err: any) =>
                    setToast({ type: 'err', text: err?.message || '导出结算表失败' })
                  )
                }
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs bg-white hover:bg-slate-50 border border-slate-300 rounded-lg cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                导出结算表 CSV
              </button>
            ) : tab === 'attendance' ? (
              canImportAttendance && (
                <>
                  <button
                    onClick={() =>
                      downloadCsv(
                        `/api/attendance-snapshots/template.csv?monthCode=${encodeURIComponent(monthCode)}`,
                        `attendance_import_template_${monthCode}.csv`
                      ).catch((err: any) =>
                        setToast({ type: 'err', text: err?.message || '下载导入模板失败' })
                      )
                    }
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs bg-white hover:bg-slate-50 border border-slate-300 rounded-lg cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    下载导入模板
                  </button>
                  <label className="inline-flex items-center gap-1 px-3 py-1.5 text-xs bg-white hover:bg-slate-50 border border-slate-300 rounded-lg cursor-pointer">
                    <Upload className="w-3.5 h-3.5" />
                    导入考勤 CSV
                    <input
                      type="file"
                      accept=".csv"
                      disabled={uploadingCsv}
                      onChange={handleCsvUpload}
                      className="hidden"
                    />
                  </label>
                  <button
                    onClick={handleSettleLock}
                    disabled={lockSubmitting}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs bg-slate-800 hover:bg-slate-900 disabled:opacity-60 text-white rounded-lg cursor-pointer"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    {lockSubmitting ? '锁定中...' : '锁定本月快照'}
                  </button>
                </>
              )
            ) : null}
          </div>
        )}
      </div>

      {tab === 'settlements' && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
          {user.role === 'engineer' ? (
            <div className="px-4 py-2.5 border-b border-slate-100 bg-slate-50/60">
              <span className="text-xs font-medium text-slate-700">个人月度绩效结算明细</span>
            </div>
          ) : (
            <div className="px-4 py-2.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2 bg-slate-50/60">
              <span className="text-xs font-medium text-slate-600">绩效排行榜排序：</span>
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                {(
                  [
                    ['default', '默认'],
                    ['profit', '盈亏排行'],
                    ['utilization', '利用率排行'],
                    ['d3', '节点 / D3 准时排行'],
                    ['complaints', '质量零投诉排行'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    onClick={() => setSortBy(key)}
                    className={`px-2.5 py-1 rounded-md cursor-pointer transition-colors ${
                      sortBy === key
                        ? 'bg-indigo-600 text-white font-medium'
                        : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="overflow-x-auto">
          <table className="w-full min-w-[840px] text-xs text-left">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-3 py-3">工程师 / 属性</th>
                <th className="px-3 py-3">考勤可用</th>
                <th className="px-3 py-3">有效(加权) / 内部 / 闲置</th>
                <th className="px-3 py-3">利用率</th>
                <th className="px-3 py-3">标准 / 计费单价</th>
                <th className="px-3 py-3">产出价值 vs 人力成本</th>
                <th className="px-3 py-3">当月盈亏</th>
                <th className="px-3 py-3">节点 / D3 / 投诉 / 等级</th>
                {canSettle && <th className="px-3 py-3 text-right">确认</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {sortedSettlements.map((s, idx) => (
                <tr key={s.id}>
                  <td className="px-3 py-3">
                    <div className="font-medium text-slate-900 flex items-center gap-1.5">
                      {user.role !== 'engineer' && sortBy !== 'default' && (
                        <span className="inline-flex items-center justify-center px-1.5 py-0.5 text-[10px] font-bold rounded bg-indigo-50 text-indigo-700">
                          #{idx + 1}
                        </span>
                      )}
                      <span>{s.engineer_name}</span>
                    </div>
                    <div className="text-slate-500">
                      {s.resource_type === 'CORE' ? 'Core' : '浮动'} · {s.job_role}({s.exp_level})
                    </div>
                  </td>
                  <td className="px-3 py-3 tabular-nums">{s.attendance_available_hours}h</td>
                  <td className="px-3 py-3 tabular-nums">
                    <strong className="text-indigo-700">{s.effective_project_hours}h</strong>
                    {s.weighted_effective_hours !== undefined &&
                      Math.abs(Number(s.weighted_effective_hours) - Number(s.effective_project_hours)) > 0.01 && (
                        <span className="text-[11px] text-amber-700 ml-0.5">
                          (权{s.weighted_effective_hours}h)
                        </span>
                      )}{' '}
                    / {s.internal_training_hours}h /{' '}
                    <span className="text-slate-500">{s.idle_hours}h</span>
                  </td>
                  <td className="px-3 py-3 font-medium tabular-nums">
                    {fmtPct(s.utilization_rate)}
                  </td>
                  <td className="px-3 py-3 tabular-nums">
                    <div>{fmtMoney(s.standard_rate)}/h</div>
                    {s.billing_rate !== undefined &&
                      Math.abs(Number(s.billing_rate) - Number(s.standard_rate)) > 0.01 && (
                        <div className="text-[11px] text-slate-400">
                          计费 {fmtMoney(s.billing_rate)}/h
                        </div>
                      )}
                  </td>
                  <td className="px-3 py-3 tabular-nums">
                    <div>产 {fmtMoney(s.output_value)}</div>
                    <div className="text-slate-400">本 {fmtMoney(s.labor_cost)}</div>
                  </td>
                  <td
                    className={`px-3 py-3 font-bold tabular-nums ${
                      s.monthly_profit >= 0 ? 'text-emerald-600' : 'text-rose-600'
                    }`}
                  >
                    {fmtMoney(s.monthly_profit)}
                  </td>
                  <td className="px-3 py-3">
                    <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 font-bold mr-1.5">
                      {s.grade}
                    </span>
                    <span className="text-slate-500">
                      节点:{s.stage_node_on_time_count ?? 0}准
                      {(s.stage_node_overdue_count ?? 0) > 0 && (
                        <span className="text-rose-600 font-medium">/{s.stage_node_overdue_count}逾</span>
                      )}{' '}
                      · D3:{s.d3_on_time_count} 诉:{s.complaint_count} · 返工:{s.rework_count ?? 0} · 偏差:{s.avg_delivery_deviation_days != null ? `${s.avg_delivery_deviation_days}天` : '—'}
                    </span>
                    {s.is_confirmed === 1 && (
                      <div className="text-emerald-600 text-[11px] mt-0.5">已确认归档</div>
                    )}
                  </td>
                  {canSettle && (
                    <td className="px-3 py-3 text-right">
                      {user.role !== 'admin' && Boolean(user.engineerId) && Number(s.engineer_id) === Number(user.engineerId) ? (
                        <span className="text-[11px] text-amber-700">
                          {s.is_confirmed === 1 ? '已锁定' : '本人结算（待他人/管理员确认）'}
                        </span>
                      ) : !(user.role === 'pm' && s.is_confirmed === 1) ? (
                        <div className="inline-flex items-center gap-1.5 justify-end">
                          <button
                            onClick={() => handleConfirmGrade(s)}
                            className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded cursor-pointer"
                          >
                            {s.is_confirmed ? '调整' : '复核确认'}
                          </button>
                          {user.role === 'admin' && s.is_confirmed === 1 && (
                            <button
                              onClick={() => handleUnconfirmSettlement(s)}
                              className="px-2 py-1 bg-amber-50 hover:bg-amber-100 text-amber-700 border border-amber-200 rounded cursor-pointer"
                            >
                              撤销确认
                            </button>
                          )}
                        </div>
                      ) : (
                        <span className="text-[11px] text-slate-400">已锁定</span>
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

      {tab === 'attendance' && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
          <table className="w-full min-w-[780px] text-xs text-left">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-3 py-3">快照编号 / 版本</th>
                <th className="px-3 py-3">工程师</th>
                <th className="px-3 py-3">应出勤 / 实际 / 请假</th>
                <th className="px-3 py-3">可用成本工时</th>
                <th className="px-3 py-3">锁定状态</th>
                <th className="px-3 py-3">更正留痕</th>
                {isAdmin && <th className="px-3 py-3 text-right">管理员操作</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {snapshots.map((a) => (
                <tr key={a.id} className={!a.is_latest ? 'opacity-50 bg-slate-50' : ''}>
                  <td className="px-3 py-3">
                    <div className="font-mono font-semibold">{a.snapshot_code}</div>
                    <span className="px-1.5 py-0.5 bg-slate-100 rounded text-[11px]">
                      {a.version_label}
                    </span>
                  </td>
                  <td className="px-3 py-3 font-medium">
                    {a.engineer_name} ({a.engineer_code})
                  </td>
                  <td className="px-3 py-3 tabular-nums">
                    {a.should_attend_hours} / {a.actual_attend_hours} / {a.leave_hours}h
                  </td>
                  <td className="px-3 py-3 font-semibold text-indigo-700 tabular-nums">
                    {a.available_cost_hours}h
                  </td>
                  <td className="px-3 py-3">
                    {a.is_settled ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-800 text-white">
                        <Lock className="w-3 h-3" /> 已结算锁定
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700">
                        可刷新
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-3 text-slate-500">{a.correction_reason || '-'}</td>
                  {isAdmin && (
                    <td className="px-3 py-3 text-right space-x-1.5 whitespace-nowrap">
                      {a.is_latest === 1 && (
                        <>
                          <button
                            onClick={() => handleUnlockRerun(a, 'unlock')}
                            className="inline-flex items-center gap-1 px-2 py-1 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 rounded cursor-pointer"
                          >
                            <Unlock className="w-3 h-3" /> 解锁重刷
                          </button>
                          {a.is_settled === 1 && (
                            <button
                              onClick={() => handleUnlockRerun(a, 'new_version')}
                              className="px-2 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 rounded cursor-pointer"
                            >
                              另存更正版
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
      )}
      {tab === 'dingtalk' && (
        <DingtalkReconcilePanel
          monthCode={monthCode}
          user={user}
          onAnomalyCountChange={setDingtalkAnomalyCount}
          onSyncedToSnapshots={load}
          onToast={setToast}
        />
      )}
      </div>
      <ActionDialog config={dialogConfig} onClose={() => setDialogConfig(null)} />
    </>
  );
};
