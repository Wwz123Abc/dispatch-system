import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FolderKanban,
  TrendingUp,
  Users,
  ShieldAlert,
  ArrowRight,
} from 'lucide-react';
import { apiFetch, fmtMoney, fmtPct, type CurrentUser } from '../api';
import { getCurrentMonthCode, getCurrentWeekCode, formatWeekCodeRange } from '../shared/domain';

interface DashboardPageProps {
  user: CurrentUser;
  onNavigate: (tab: string, projSubView?: 'FORMAL' | 'PRESALES') => void;
}

export const DashboardPage: React.FC<DashboardPageProps> = ({ user, onNavigate }) => {
  const [weekCode, setWeekCode] = useState(getCurrentWeekCode);
  const [monthCode, setMonthCode] = useState(getCurrentMonthCode);
  const [lifecycleFilter, setLifecycleFilter] = useState<'all' | 'formal' | 'presales'>('all');
  const [overview, setOverview] = useState<any>(null);
  const [variance, setVariance] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState('');
  const loadSeqRef = useRef(0);

  const loadData = async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadErr('');
    try {
      const ov = await apiFetch(`/api/dashboard/overview?weekCode=${weekCode}&monthCode=${monthCode}`);
      if (seq !== loadSeqRef.current) return;
      setOverview(ov);
      if (user.role !== 'engineer') {
        const vr = await apiFetch(
          `/api/reports/variance${lifecycleFilter !== 'all' ? `?lifecycle=${lifecycleFilter}` : ''}`
        );
        if (seq !== loadSeqRef.current) return;
        setVariance(vr.projectVariance || []);
      }
    } catch (err: any) {
      if (seq !== loadSeqRef.current) return;
      setLoadErr(err?.message || '工作台数据加载失败');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (!/^\d{4}-W\d{2}$/i.test(weekCode.trim())) return;
    loadData();
  }, [weekCode, monthCode, lifecycleFilter]);

  if (!overview) {
    return loadErr ? (
      <div className="p-6 bg-rose-50 border border-rose-200 rounded-xl text-sm text-rose-700 flex items-center justify-between">
        <span>{loadErr}</span>
        <button
          type="button"
          onClick={() => void loadData()}
          className="px-3 py-1 bg-rose-600 text-white rounded-lg text-xs cursor-pointer"
        >
          重试
        </button>
      </div>
    ) : (
      <div className="p-8 text-center text-sm text-slate-500">
        {loading ? '正在加载工作台数据...' : '暂无数据'}
      </div>
    );
  }

  // ==================== 工程师专属工作台 ====================
  if (user.role === 'engineer') {
    const q = overview.myQuota;
    const utilPct = q && q.recommendedQuota > 0 ? Math.min(100, (q.reportedHours / q.recommendedQuota) * 100) : 0;
    return (
      <div className="space-y-6">
        {loadErr && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700 flex items-center justify-between">
            <span>{loadErr}</span>
            <button type="button" onClick={() => void loadData()} className="underline cursor-pointer">
              重试
            </button>
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-xl font-semibold text-slate-900">
              我的工作台 · {user.displayName}
            </h2>
            <p className="text-sm text-slate-500 mt-0.5">
              {user.resourceType === 'CORE' ? 'Core 核心资源' : '浮动弹性资源'} · {user.jobRole}（{user.expLevel}）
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
            <input
              type="month"
              value={monthCode}
              onChange={(e) => setMonthCode(e.target.value)}
              className="px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
            />
          </div>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
          <div className="bg-white p-3.5 sm:p-5 rounded-xl border border-slate-200 shadow-sm">
            <div className="text-xs font-medium text-slate-500">本周推荐报工额度</div>
            <div className="text-xl sm:text-2xl font-bold text-slate-900 mt-1 tabular-nums">
              {q?.recommendedQuota ?? 0} h
            </div>
            <div className="text-xs text-slate-500 mt-1">
              可报上限 {q?.maxReportableHours ?? 0}h × 目标利用率 {fmtPct(q?.targetUtilization)}
            </div>
          </div>
          <div className="bg-white p-3.5 sm:p-5 rounded-xl border border-slate-200 shadow-sm">
            <div className="text-xs font-medium text-slate-500">本周已报项目工时</div>
            <div className="text-xl sm:text-2xl font-bold text-indigo-600 mt-1 tabular-nums">
              {q?.reportedHours ?? 0} h
            </div>
            <div className="w-full h-2 bg-slate-100 rounded-full mt-2 overflow-hidden">
              <div
                className="h-full bg-indigo-600 rounded-full transition-all"
                style={{ width: `${utilPct}%` }}
              />
            </div>
          </div>
          <div className="bg-white p-3.5 sm:p-5 rounded-xl border border-slate-200 shadow-sm">
            <div className="text-xs font-medium text-slate-500">本周剩余可报额度</div>
            <div className="text-xl sm:text-2xl font-bold text-emerald-600 mt-1 tabular-nums">
              {q?.remainingReportQuota ?? 0} h
            </div>
            <div className="text-xs text-slate-500 mt-1">
              待审核报工：{overview.myPendingTimesheets} 条
            </div>
          </div>
          <div className="bg-white p-3.5 sm:p-5 rounded-xl border border-slate-200 shadow-sm">
            <div className="text-xs font-medium text-slate-500">当月预估盈亏 ({monthCode})</div>
            {overview.mySettlement ? (
              <>
                <div
                  className={`text-xl sm:text-2xl font-bold mt-1 tabular-nums ${
                    (overview.mySettlement.monthly_profit ?? 0) >= 0
                      ? 'text-emerald-600'
                      : 'text-rose-600'
                  }`}
                >
                  {fmtMoney(overview.mySettlement.monthly_profit ?? 0)}
                </div>
                <div className="text-xs text-slate-500 mt-1">
                  利用率 {fmtPct(overview.mySettlement.utilization_rate)} · 建议等级{' '}
                  {overview.mySettlement.grade || '-'}
                </div>
              </>
            ) : (
              <>
                <div className="text-xl sm:text-2xl font-bold mt-1 text-slate-400">暂未核算</div>
                <div className="text-xs text-slate-400 mt-1">利用率 — · 建议等级 —</div>
              </>
            )}
          </div>
        </div>

        {(overview.myOverdueDispatches || []).length > 0 && (
          <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
            <div className="flex items-center gap-2 text-amber-800 font-medium text-sm mb-2">
              <AlertTriangle className="w-4 h-4" />
              <span>逾期未收口派工提醒（截止日已过，请尽快收口或联系主管）</span>
            </div>
            <div className="space-y-1.5">
              {overview.myOverdueDispatches.map((d: any) => (
                <div
                  key={d.id}
                  className="flex flex-wrap items-center justify-between gap-1.5 bg-white px-3 py-2 rounded-lg border border-amber-200 text-xs"
                >
                  <span>
                    <strong className="font-mono">{d.dispatch_code}</strong> ·{' '}
                    {Number(d.is_presales || 0) === 1 && (
                      <span className="mr-1 px-1 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-semibold">
                        售前
                      </span>
                    )}
                    {d.project_name}（
                    {d.stage_name}）
                  </span>
                  <span className="text-amber-700">
                    截止日：{d.due_date} · 派工 {d.dispatch_hours}h
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="flex flex-wrap gap-3">
          <button
            onClick={() => onNavigate('timesheets')}
            className="inline-flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium rounded-lg cursor-pointer"
          >
            <Clock className="w-4 h-4" />
            <span>立即去报工</span>
            <ArrowRight className="w-4 h-4" />
          </button>
          {user.resourceType === 'FLOAT' && (
            <button
              onClick={() => onNavigate('projects')}
              className="inline-flex items-center gap-2 px-4 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 text-sm font-medium rounded-lg cursor-pointer"
            >
              <FolderKanban className="w-4 h-4" />
              <span>浏览开放项目池认领任务</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  // ==================== 管理 / PM / 调度 / HR 工作台 ====================
  const st = overview.stats;
  const hasProfitCard = st.totalProfit !== null && st.totalProfit !== undefined;
  const maxHour = Math.max(
    100,
    ...variance.map((v) =>
      Math.max(v.templateHours, v.demandHours, v.dispatchHours, v.reportedHours)
    )
  );
  const totDisp = variance.reduce((acc, v) => acc + Number(v.dispatchHours || 0), 0);
  const totRep = variance.reduce((acc, v) => acc + Number(v.reportedHours || 0), 0);
  const avgCompletionPct = totDisp > 0 ? ((totRep / totDisp) * 100).toFixed(1) : '0.0';

  return (
    <div className="space-y-6">
      {loadErr && (
        <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700 flex items-center justify-between">
          <span>{loadErr}</span>
          <button type="button" onClick={() => void loadData()} className="underline cursor-pointer">
            重试
          </button>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-slate-900">运营管控总览</h2>
          <p className="text-sm text-slate-500 mt-0.5">
            实时监控资源负荷、Core 借用合规、周派工超容量冲突与项目四段工时偏差
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-slate-500">派工周次</span>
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
          <span className="text-xs text-slate-500 sm:ml-2">结算月份</span>
          <input
            type="month"
            value={monthCode}
            onChange={(e) => setMonthCode(e.target.value)}
            className="px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
          />
        </div>
      </div>

      {/* 核心指标卡 */}
      <div className={`grid grid-cols-1 sm:grid-cols-2 ${hasProfitCard ? 'lg:grid-cols-4' : 'lg:grid-cols-3'} gap-3 sm:gap-4`}>
        <div className="bg-white p-3.5 sm:p-5 rounded-xl border border-slate-200 shadow-sm">
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
            <span>工程师资源池</span>
            <Users className="w-4 h-4 text-indigo-500" />
          </div>
          <div className="text-xl sm:text-2xl font-bold text-slate-900 mt-1.5 tabular-nums">
            {st.engCount} 人
          </div>
          <div className="text-xs text-slate-500 mt-1">
            Core {st.coreCount} 人 · 浮动 {st.floatCount} 人 · {weekCode} 派工 {st.weekDispatchHours ?? 0}h（{st.weekDispatchEngineers ?? 0} 人）
          </div>
        </div>

        <div className="bg-white p-3.5 sm:p-5 rounded-xl border border-slate-200 shadow-sm">
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
            <span>正式在研 / 售前项目</span>
            <FolderKanban className="w-4 h-4 text-sky-500" />
          </div>
          <div className="flex flex-wrap items-baseline gap-2 mt-1.5 tabular-nums">
            <button
              type="button"
              onClick={() => onNavigate('projects', 'FORMAL')}
              className="text-xl sm:text-2xl font-bold text-slate-900 hover:text-indigo-700 cursor-pointer"
              title="查看正式项目列表"
            >
              {st.activeProjCount} 个正式
            </button>
            <button
              type="button"
              onClick={() => onNavigate('projects', 'PRESALES')}
              className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-300 text-xs font-semibold hover:bg-amber-200 cursor-pointer"
              title="查看售前项目列表"
            >
              售前 {st.presalesProjCount || 0} 个
            </button>
          </div>
          <div className="text-xs text-slate-500 mt-1">
            全局待审批报工 {st.pendingTimesheetCount} 条
          </div>
        </div>

        <div className="bg-white p-3.5 sm:p-5 rounded-xl border border-slate-200 shadow-sm">
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
            <span>调度风险预警</span>
            <AlertTriangle className="w-4 h-4 text-rose-500" />
          </div>
          <div className="text-xl sm:text-2xl font-bold text-rose-600 mt-1.5 tabular-nums">
            {st.overDispatchCount + st.pendingBorrowCount} 项
          </div>
          <div className="text-xs text-slate-500 mt-1">
            {weekCode} 超派工 {st.overDispatchCount} 条（全周期共 {st.totalOverDispatchCount ?? st.overDispatchCount} 单）· 全局借用待批 {st.pendingBorrowCount} 条
          </div>
        </div>

        {st.totalProfit !== null && st.totalProfit !== undefined && (
          <div className="bg-white p-3.5 sm:p-5 rounded-xl border border-slate-200 shadow-sm">
            <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
              <span>{monthCode} 团队总盈亏</span>
              <TrendingUp className="w-4 h-4 text-emerald-500" />
            </div>
            <div
              className={`text-xl sm:text-2xl font-bold mt-1.5 tabular-nums ${
                st.totalProfit >= 0 ? 'text-emerald-600' : 'text-rose-600'
              }`}
            >
              {fmtMoney(st.totalProfit)}
            </div>
            <div className="text-xs text-slate-500 mt-1">
              产出 {fmtMoney(st.totalOutput)} · 平均利用率 {fmtPct(st.avgUtilization)}
            </div>
          </div>
        )}
      </div>

      {/* 预警栏：Core 越界 + 逾期收口 */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-rose-500" />
              Core 非归属业务越界预警（{monthCode}）
            </h3>
            {user.role !== 'hr' && (
              <button
                onClick={() => onNavigate('dispatch')}
                className="text-xs text-indigo-600 hover:underline cursor-pointer"
              >
                前往借用与协调 →
              </button>
            )}
          </div>
          {(overview.coreCrossAlerts || []).length === 0 ? (
            <div className="flex items-center gap-2 text-xs text-emerald-700 bg-emerald-50 p-3 rounded-lg">
              <CheckCircle2 className="w-4 h-4" />
              <span>当前所有 Core 工程师非归属业务工时占比均在阈值范围内</span>
            </div>
          ) : (
            <div className="space-y-2">
              {overview.coreCrossAlerts.map((c: any) => (
                <div
                  key={c.id}
                  className="flex flex-wrap items-center justify-between gap-1.5 p-3 bg-rose-50 border border-rose-200 rounded-lg text-xs"
                >
                  <div>
                    <span className="font-semibold text-rose-900">{c.name}</span>
                    <span className="text-rose-700 ml-2">归属：{c.home_business}</span>
                  </div>
                  <span className="font-semibold text-rose-700">
                    非归属占比 {fmtPct(c.nonHomeRatio)}（阈值 {fmtPct(c.core_warning_threshold)}）
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <Clock className="w-4 h-4 text-amber-500" />
              派工逾期未收口提醒
              <span className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200">
                全局待办
              </span>
            </h3>
            {user.role !== 'hr' && (
              <button
                onClick={() => onNavigate('dispatch')}
                className="text-xs text-indigo-600 hover:underline cursor-pointer"
              >
                查看派工看板 →
              </button>
            )}
          </div>
          {(overview.overdueDispatches || []).length === 0 ? (
            <div className="flex items-center gap-2 text-xs text-emerald-700 bg-emerald-50 p-3 rounded-lg">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>暂无逾期未收口派工，当前排期执行正常</span>
            </div>
          ) : (
            <div className="space-y-2 max-h-48 overflow-y-auto">
              {overview.overdueDispatches.map((d: any) => (
                <div
                  key={d.dispatch_code}
                  className="flex flex-wrap items-center justify-between gap-1.5 p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-xs"
                >
                  <div>
                    <span className="font-mono font-semibold text-amber-900">
                      {d.dispatch_code}
                    </span>
                    <span className="ml-2 text-slate-700">
                      {d.engineer_name} ·{' '}
                      {Number(d.is_presales || 0) === 1 && (
                        <span className="mr-1 px-1 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-semibold">
                          售前
                        </span>
                      )}
                      {d.project_name}
                    </span>
                  </div>
                  <span className="text-amber-700 font-medium">
                    截止 {d.due_date} ({d.dispatch_hours}h)
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* 各项目工时四段对比 & 报工完成率（一体化双栏卡片） */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="px-4 sm:px-5 py-3.5 bg-slate-50/80 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-slate-900">项目工时对比与报工进度</h3>
              <span className="px-2 py-0.5 rounded-full bg-slate-200/70 text-slate-700 text-[11px] font-medium tabular-nums">
                共 {variance.length} 个项目
              </span>
            </div>
            <div className="flex items-center bg-slate-200/60 p-0.5 rounded-lg text-xs">
              {(
                [
                  { k: 'all', label: '全部项目' },
                  { k: 'formal', label: '仅正式项目' },
                  { k: 'presales', label: '仅售前项目' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.k}
                  type="button"
                  onClick={() => setLifecycleFilter(opt.k)}
                  className={`px-2.5 py-1 rounded-md cursor-pointer transition-colors ${
                    lifecycleFilter === opt.k
                      ? opt.k === 'presales'
                        ? 'bg-amber-50 text-amber-800 font-semibold shadow-sm'
                        : 'bg-white text-slate-900 font-semibold shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('reports')}
            className="text-xs font-medium text-indigo-600 hover:text-indigo-700 hover:underline cursor-pointer shrink-0"
          >
            差异分析明细 →
          </button>
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-2 divide-y xl:divide-y-0 xl:divide-x divide-slate-200">
          {/* 左栏：四段对比 */}
          <div className="p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
              <h4 className="text-xs font-semibold text-slate-700">
                各项目工时四段对比（模板 / 需求 / 派工 / 报工）
              </h4>
              <div className="flex items-center gap-3 text-[11px] text-slate-600 shrink-0">
                <span className="flex items-center gap-1">
                  <i className="w-2.5 h-2.5 rounded-sm bg-slate-400 inline-block" /> 模板
                </span>
                <span className="flex items-center gap-1">
                  <i className="w-2.5 h-2.5 rounded-sm bg-sky-400 inline-block" /> 需求
                </span>
                <span className="flex items-center gap-1">
                  <i className="w-2.5 h-2.5 rounded-sm bg-indigo-500 inline-block" /> 派工
                </span>
                <span className="flex items-center gap-1">
                  <i className="w-2.5 h-2.5 rounded-sm bg-emerald-500 inline-block" /> 报工
                </span>
              </div>
            </div>
            {variance.length === 0 ? (
              <div className="py-10 px-4 text-center rounded-xl border border-dashed border-slate-200 bg-slate-50/50 space-y-2">
                <FolderKanban className="w-7 h-7 text-slate-300 mx-auto" />
                <div className="text-xs text-slate-500">当前筛选范围内暂无项目工时对比数据</div>
                {user.role !== 'hr' && (
                  <button
                    type="button"
                    onClick={() => onNavigate('projects', lifecycleFilter === 'presales' ? 'PRESALES' : 'FORMAL')}
                    className="inline-flex items-center gap-1 text-xs text-indigo-600 hover:underline font-medium cursor-pointer"
                  >
                    前往立项登记 →
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-3 max-h-[420px] overflow-y-auto pr-1">
                {variance.map((v) => (
                  <div key={v.projectId} className="p-3 rounded-lg bg-slate-50/70 border border-slate-100 space-y-2">
                    <div className="flex items-center justify-between text-xs gap-2">
                      <span className="font-medium text-slate-800 truncate min-w-0 flex items-center gap-1.5">
                        {v.isPresales && (
                          <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 font-semibold">
                            售前
                          </span>
                        )}
                        <span className="truncate">{v.projectName}</span>
                      </span>
                      <span className="text-slate-600 tabular-nums shrink-0 font-mono text-[11px]">
                        {v.templateHours} / {v.demandHours} / {v.dispatchHours} / {v.reportedHours} h
                      </span>
                    </div>
                    <div className="space-y-1">
                      <div className="h-1.5 bg-slate-200/70 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-slate-400 rounded-full"
                          style={{ width: `${(v.templateHours / maxHour) * 100}%` }}
                        />
                      </div>
                      <div className="h-1.5 bg-slate-200/70 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-sky-400 rounded-full"
                          style={{ width: `${(v.demandHours / maxHour) * 100}%` }}
                        />
                      </div>
                      <div className="h-1.5 bg-slate-200/70 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-indigo-500 rounded-full"
                          style={{ width: `${(v.dispatchHours / maxHour) * 100}%` }}
                        />
                      </div>
                      <div className="h-1.5 bg-slate-200/70 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-emerald-500 rounded-full"
                          style={{ width: `${(v.reportedHours / maxHour) * 100}%` }}
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 右栏：报工完成率 */}
          <div className="p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
              <h4 className="text-xs font-semibold text-slate-700">
                各项目报工完成率（已报工时 ÷ 派工工时）
              </h4>
              {variance.length > 0 && (
                <span className="text-[11px] text-slate-600 bg-slate-100 px-2 py-0.5 rounded-full tabular-nums">
                  平均完成率 <strong className="text-slate-900">{avgCompletionPct}%</strong>
                </span>
              )}
            </div>
            {variance.length === 0 ? (
              <div className="py-10 px-4 text-center rounded-xl border border-dashed border-slate-200 bg-slate-50/50 space-y-2">
                <TrendingUp className="w-7 h-7 text-slate-300 mx-auto" />
                <div className="text-xs text-slate-500">当前筛选范围内暂无报工完成率数据</div>
              </div>
            ) : (
              <div className="space-y-3 max-h-[420px] overflow-y-auto pr-1">
                {variance.map((v) => {
                  const rawPct = v.reportCompletionRate * 100;
                  const pct = Math.min(100, rawPct);
                  return (
                    <div key={v.projectId} className="p-3 rounded-lg bg-slate-50/70 border border-slate-100 space-y-2">
                      <div className="flex items-center justify-between text-xs gap-2">
                        <span className="font-medium text-slate-800 truncate min-w-0 flex items-center gap-1.5">
                          {v.isPresales && (
                            <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 font-semibold">
                              售前
                            </span>
                          )}
                          <span className="truncate">{v.projectName}</span>
                        </span>
                        <div className="flex items-center gap-2 shrink-0 tabular-nums">
                          <span className="text-[11px] text-slate-400">
                            {v.reportedHours} / {v.dispatchHours}h
                          </span>
                          <span className="font-semibold text-slate-800">
                            {rawPct.toFixed(1)}%
                          </span>
                        </div>
                      </div>
                      <div className="w-full h-2 bg-slate-200/70 rounded-full overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all ${
                            pct >= 80
                              ? 'bg-emerald-500'
                              : pct >= 40
                              ? 'bg-indigo-500'
                              : 'bg-amber-500'
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
