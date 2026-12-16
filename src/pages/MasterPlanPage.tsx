import React, { useEffect, useState } from 'react';
import {
  CalendarRange,
  Download,
  AlertTriangle,
  Users,
  Layers,
  ArrowRight,
  RefreshCw,
  TrendingUp,
} from 'lucide-react';
import { apiFetch, downloadCsv, fmtPct, type CurrentUser } from '../api';
import { getCurrentWeekCode, formatWeekCodeRange, JOB_ROLES } from '../shared/domain';

interface TrendPoint {
  label: string;
  demand: number;
  actual: number;
  dispatched: number;
}

const TrendLineChart: React.FC<{
  title: string;
  subtitle: string;
  points: TrendPoint[];
}> = ({ title, subtitle, points }) => {
  const width = 880;
  const height = 250;
  const padL = 52;
  const padR = 24;
  const padT = 22;
  const padB = 38;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const maxVal = Math.max(
    10,
    ...points.flatMap((p) => [p.demand, p.actual, p.dispatched])
  );
  const yMax = Math.ceil(maxVal / 10) * 10;

  const xAt = (idx: number) =>
    points.length <= 1
      ? padL + plotW / 2
      : padL + (idx / (points.length - 1)) * plotW;
  const yAt = (val: number) => padT + plotH - (val / yMax) * plotH;

  const toPolyline = (vals: number[]) =>
    vals.map((v, i) => `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`).join(' ');

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((r) => Math.round(yMax * r));
  const labelStep = points.length > 20 ? 4 : points.length > 12 ? 2 : 1;

  return (
    <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
          <p className="text-xs text-slate-500">{subtitle}</p>
        </div>
        <div className="flex items-center gap-4 text-xs">
          <span className="inline-flex items-center gap-1.5 text-slate-700">
            <span className="w-4 h-0.5 bg-indigo-600 inline-block" />
            计划需求工时
          </span>
          <span className="inline-flex items-center gap-1.5 text-slate-700">
            <span className="w-4 h-0.5 bg-emerald-600 inline-block" />
            实际有效工时
          </span>
          <span className="inline-flex items-center gap-1.5 text-slate-700">
            <span className="w-4 h-0.5 border-b-2 border-dashed border-amber-600 inline-block" />
            已派工时
          </span>
        </div>
      </div>

      <div className="w-full overflow-x-auto">
        <svg viewBox={`0 0 ${width} ${height}`} className="w-full min-w-[640px] h-60">
          {yTicks.map((tv) => {
            const y = yAt(tv);
            return (
              <g key={tv}>
                <line
                  x1={padL}
                  y1={y}
                  x2={width - padR}
                  y2={y}
                  stroke="#e2e8f0"
                  strokeDasharray="3 3"
                />
                <text
                  x={padL - 8}
                  y={y + 3}
                  textAnchor="end"
                  className="fill-slate-400 text-[10px]"
                >
                  {tv}h
                </text>
              </g>
            );
          })}

          {points.length > 1 && (
            <>
              <polyline
                fill="none"
                stroke="#d97706"
                strokeWidth="2"
                strokeDasharray="5 4"
                points={toPolyline(points.map((p) => p.dispatched))}
              />
              <polyline
                fill="none"
                stroke="#4f46e5"
                strokeWidth="2.5"
                points={toPolyline(points.map((p) => p.demand))}
              />
              <polyline
                fill="none"
                stroke="#059669"
                strokeWidth="2.5"
                points={toPolyline(points.map((p) => p.actual))}
              />
            </>
          )}

          {points.map((p, idx) => {
            const x = xAt(idx);
            const showLabel = idx % labelStep === 0 || idx === points.length - 1;
            const tip = `${p.label}\n需求: ${p.demand}h | 实际: ${p.actual}h | 派工: ${p.dispatched}h`;
            return (
              <g key={p.label}>
                <circle cx={x} cy={yAt(p.dispatched)} r={3} fill="#d97706">
                  <title>{tip}</title>
                </circle>
                <circle cx={x} cy={yAt(p.demand)} r={3.5} fill="#4f46e5">
                  <title>{tip}</title>
                </circle>
                <circle cx={x} cy={yAt(p.actual)} r={3.5} fill="#059669">
                  <title>{tip}</title>
                </circle>
                {showLabel && (
                  <text
                    x={x}
                    y={height - 12}
                    textAnchor="middle"
                    className="fill-slate-500 text-[10px]"
                  >
                    {p.label.replace(/^\d{4}-/, '')}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
};

interface MasterPlanPageProps {
  user: CurrentUser;
  onNavigate?: (tab: string) => void;
}

export const MasterPlanPage: React.FC<MasterPlanPageProps> = ({ user, onNavigate }) => {
  const [granularity, setGranularity] = useState<'week' | 'month'>('week');
  const [startWeek, setStartWeek] = useState(getCurrentWeekCode);
  const [horizon, setHorizon] = useState(4);
  const [jobRole, setJobRole] = useState('');
  const [tab, setTab] = useState<'balance' | 'matrix' | 'gaps' | 'trend'>('matrix');
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [trendYear, setTrendYear] = useState<number>(() => new Date().getFullYear());
  const [trendPeriod, setTrendPeriod] = useState<'week' | 'month' | 'quarter' | 'year'>('month');
  const [seniorFilter, setSeniorFilter] = useState<'all_senior' | '高级工程师' | '资深工程师'>('all_senior');
  const [trendData, setTrendData] = useState<any>(null);
  const [trendLoading, setTrendLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        granularity,
        startWeek,
        horizon: String(horizon),
      });
      if (jobRole) params.set('jobRole', jobRole);
      const res = await apiFetch(`/api/master-plan?${params.toString()}`);
      setData(res);
    } finally {
      setLoading(false);
    }
  };

  const loadTrend = async () => {
    setTrendLoading(true);
    try {
      const params = new URLSearchParams({
        year: String(trendYear),
        period: trendPeriod,
        seniorFilter,
      });
      if (jobRole) params.set('jobRole', jobRole);
      const res = await apiFetch(`/api/master-plan/trend?${params.toString()}`);
      setTrendData(res);
    } finally {
      setTrendLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [granularity, startWeek, horizon, jobRole]);

  useEffect(() => {
    loadTrend();
  }, [trendYear, trendPeriod, seniorFilter, jobRole]);

  const handleGranularityChange = (next: 'week' | 'month') => {
    setGranularity(next);
    setHorizon(next === 'week' ? 4 : 3);
  };

  const handleExport = () => {
    const params = new URLSearchParams({
      granularity,
      startWeek,
      horizon: String(horizon),
    });
    if (jobRole) params.set('jobRole', jobRole);
    downloadCsv(
      `/api/exports/master-plan?${params.toString()}`,
      `master_plan_${granularity}_${startWeek}.csv`
    );
  };

  const summary = data?.summary || {
    totalDemandHours: 0,
    totalCapacityHours: 0,
    totalExistingDispatched: 0,
    totalPlannedHours: 0,
    totalGapHours: 0,
    overallLoadRate: 0,
    gapCount: 0,
    overqualifiedCount: 0,
  };
  const buckets: string[] = data?.buckets || [];
  const roleBalanceMatrix: any[] = data?.roleBalanceMatrix || [];
  const engineerMatrix: any[] = data?.engineerMatrix || [];
  const gaps: any[] = data?.gaps || [];

  return (
    <div className="space-y-5">
      {/* 顶部标题与控制条 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-slate-900 flex items-center gap-2">
            <CalendarRange className="w-5 h-5 text-indigo-600" />
            <span>人力资源主计划与派工指引</span>
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            基于在研项目剩余需求、D3 交付节点与工程师实时产能自动推演（只读指引看板，不直接生成正式派工单；跨月周按周一归属月份统计需求与派工，实际工时按报工日期归属月份统计）
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="flex items-center bg-slate-100 p-1 rounded-lg font-medium">
            <button
              onClick={() => handleGranularityChange('week')}
              className={`px-3 py-1.5 rounded-md cursor-pointer ${
                granularity === 'week' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              按周滚动（指引派工）
            </button>
            <button
              onClick={() => handleGranularityChange('month')}
              className={`px-3 py-1.5 rounded-md cursor-pointer ${
                granularity === 'month' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              按月汇总（中期缺口）
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <input
              value={startWeek}
              onChange={(e) => setStartWeek(e.target.value)}
              placeholder="2026-W50"
              title="起始周次"
              className="w-28 px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white font-mono"
            />
            {formatWeekCodeRange(startWeek) && (
              <span className="text-xs text-slate-600 bg-slate-100 px-2 py-1.5 rounded-lg tabular-nums whitespace-nowrap">
                {formatWeekCodeRange(startWeek)}
              </span>
            )}
          </div>

          <select
            value={horizon}
            onChange={(e) => setHorizon(Number(e.target.value))}
            className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
          >
            {granularity === 'week' ? (
              <>
                <option value={4}>未来 4 周</option>
                <option value={8}>未来 8 周</option>
                <option value={12}>未来 12 周</option>
              </>
            ) : (
              <>
                <option value={3}>未来 3 个月</option>
                <option value={6}>未来 6 个月</option>
              </>
            )}
          </select>

          <select
            value={jobRole}
            onChange={(e) => setJobRole(e.target.value)}
            className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
          >
            <option value="">全部岗位</option>
            {JOB_ROLES.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>

          <button
            onClick={load}
            className="inline-flex items-center gap-1 px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>重算</span>
          </button>

          <button
            onClick={handleExport}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-medium rounded-lg cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>导出主计划 CSV</span>
          </button>
        </div>
      </div>

      {/* 4 张汇总 KPI 卡 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
          <span className="text-xs text-slate-500">规划期剩余需求总工时</span>
          <div className="text-2xl font-bold text-slate-900 mt-1 tabular-nums">
            {summary.totalDemandHours}h
          </div>
          <div className="text-xs text-slate-400 mt-1">
            已下发正式派工：{summary.totalExistingDispatched}h
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
          <span className="text-xs text-slate-500">可用总产能 & 综合负载率</span>
          <div className="text-2xl font-bold text-indigo-600 mt-1 tabular-nums">
            {summary.totalCapacityHours}h
          </div>
          <div className="text-xs text-slate-500 mt-1">
            规划后总负载率：<strong>{fmtPct(summary.overallLoadRate)}</strong>
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
          <span className="text-xs text-slate-500">主计划建议新增排班</span>
          <div className="text-2xl font-bold text-emerald-600 mt-1 tabular-nums">
            {summary.totalPlannedHours}h
          </div>
          <div className="text-xs text-slate-400 mt-1">
            含高配低用匹配：{summary.overqualifiedCount} 项
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
          <span className="text-xs text-slate-500">未满足岗位缺口</span>
          <div
            className={`text-2xl font-bold mt-1 tabular-nums ${
              summary.totalGapHours > 0 ? 'text-rose-600' : 'text-emerald-600'
            }`}
          >
            {summary.totalGapHours}h
          </div>
          <div className="text-xs text-slate-500 mt-1">
            缺口项数：<strong>{summary.gapCount}</strong> 条
          </div>
        </div>
      </div>

      {/* 三联动页签切换 */}
      <div className="flex items-center gap-2 overflow-x-auto whitespace-nowrap no-scrollbar border-b border-slate-200">
        <button
          onClick={() => setTab('matrix')}
          className={`inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-medium border-b-2 cursor-pointer ${
            tab === 'matrix'
              ? 'border-indigo-600 text-indigo-700'
              : 'border-transparent text-slate-500 hover:text-slate-700'
          }`}
        >
          <Users className="w-3.5 h-3.5" />
          工程师排班负荷矩阵（派工指引）
        </button>
        <button
          onClick={() => setTab('balance')}
          className={`inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-medium border-b-2 cursor-pointer ${
            tab === 'balance'
              ? 'border-indigo-600 text-indigo-700'
              : 'border-transparent text-slate-500 hover:text-slate-700'
          }`}
        >
          <Layers className="w-3.5 h-3.5" />
          岗位/等级供需平衡热力表
        </button>
        <button
          onClick={() => setTab('gaps')}
          className={`inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-medium border-b-2 cursor-pointer ${
            tab === 'gaps'
              ? 'border-indigo-600 text-indigo-700'
              : 'border-transparent text-slate-500 hover:text-slate-700'
          }`}
        >
          <AlertTriangle className="w-3.5 h-3.5" />
          缺口与调配建议清单 ({gaps.length})
        </button>
        <button
          onClick={() => setTab('trend')}
          className={`inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-medium border-b-2 cursor-pointer ${
            tab === 'trend'
              ? 'border-indigo-600 text-indigo-700'
              : 'border-transparent text-slate-500 hover:text-slate-700'
          }`}
        >
          <TrendingUp className="w-3.5 h-3.5" />
          全年需求与实际折线图
        </button>
      </div>

      {loading ? (
        <div className="bg-white rounded-xl border border-slate-200 p-8 text-center text-sm text-slate-400">
          正在测算人力资源主计划...
        </div>
      ) : (
        <>
          {/* 视图 1：工程师排班负荷矩阵 */}
          {tab === 'matrix' && (
            <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
              <table className="w-full min-w-[680px] text-xs text-left">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="px-3 py-3 min-w-[170px] sticky left-0 bg-slate-50 z-10">
                      工程师 / 属性 / 岗位等级
                    </th>
                    {buckets.map((b) => (
                      <th key={b} className="px-3 py-3 min-w-[200px]">
                        {b}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {engineerMatrix.map((eng) => (
                    <tr key={eng.engineerId} className="align-top hover:bg-slate-50/50">
                      <td className="px-3 py-3 sticky left-0 bg-white z-10 border-r border-slate-100">
                        <div className="flex items-center gap-1.5">
                          <span className="font-semibold text-slate-900">{eng.name}</span>
                          <span
                            className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                              eng.resourceType === 'CORE'
                                ? 'bg-amber-50 text-amber-800 border border-amber-200'
                                : 'bg-sky-50 text-sky-700 border border-sky-200'
                            }`}
                          >
                            {eng.resourceType === 'CORE' ? 'Core' : '浮动'}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          {eng.jobRole} · {eng.expLevel} · {eng.status}
                        </div>
                        {eng.homeBusiness && (
                          <div className="text-[10px] text-slate-400">{eng.homeBusiness}</div>
                        )}
                      </td>

                      {buckets.map((b) => {
                        const cell = eng.cells[b];
                        if (!cell) return <td key={b} className="px-3 py-3">-</td>;
                        const pct = Math.min(100, Math.round((cell.totalLoadRate || 0) * 100));
                        return (
                          <td key={b} className="px-3 py-3 space-y-1.5">
                            <div className="flex items-center justify-between text-[11px] tabular-nums">
                              <span>
                                已派 <strong>{cell.existingDispatchedHours}h</strong> + 建议{' '}
                                <strong className="text-indigo-700">{cell.plannedHours}h</strong>
                              </span>
                              <span className="text-slate-400">/{cell.capacityHours}h</span>
                            </div>
                            <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                              <div
                                className={`h-full ${
                                  cell.totalLoadRate > 1
                                    ? 'bg-rose-500'
                                    : cell.totalLoadRate >= 0.85
                                      ? 'bg-amber-500'
                                      : 'bg-emerald-500'
                                }`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <div className="space-y-1">
                              {cell.existingProjects.map((ep: any) => (
                                <div
                                  key={`ex-${ep.projectCode}`}
                                  className="text-[11px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 flex justify-between gap-1"
                                >
                                  <span className="truncate">{ep.projectName}</span>
                                  <span className="shrink-0 font-mono">{ep.hours}h</span>
                                </div>
                              ))}
                              {cell.plannedAllocations.map((pa: any) => (
                                <div
                                  key={`pl-${pa.projectCode}`}
                                  className="text-[11px] px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-800 border border-indigo-200 flex justify-between gap-1"
                                >
                                  <span className="truncate">
                                    {pa.isUrgent && '🔥 '}
                                    {pa.projectName}
                                    {pa.isOverqualified && ' (高配)'}
                                  </span>
                                  <span className="shrink-0 font-mono font-semibold">
                                    +{pa.hours}h
                                  </span>
                                </div>
                              ))}
                            </div>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* 视图 2：岗位/等级供需平衡热力表 */}
          {tab === 'balance' && (
            <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
              <table className="w-full min-w-[680px] text-xs text-left">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="px-4 py-3 min-w-[150px]">岗位 × 等级</th>
                    {buckets.map((b) => (
                      <th key={b} className="px-4 py-3 min-w-[160px]">
                        {b}（需 / 剩余产能 / 净余量）
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {roleBalanceMatrix.map((row) => (
                    <tr key={`${row.jobRole}-${row.expLevel}`}>
                      <td className="px-4 py-3 font-medium text-slate-900">
                        {row.jobRole} ·{' '}
                        <span className="text-slate-500 font-normal">{row.expLevel}</span>
                      </td>
                      {buckets.map((b) => {
                        const c = row.cells[b];
                        const colorCls =
                          c.netHours < 0
                            ? 'bg-rose-50 text-rose-800 border-rose-200'
                            : c.loadRate >= 0.85
                              ? 'bg-amber-50 text-amber-800 border-amber-200'
                              : 'bg-emerald-50 text-emerald-800 border-emerald-200';
                        return (
                          <td key={b} className="px-4 py-2.5">
                            <div className={`px-2.5 py-1.5 rounded-lg border tabular-nums ${colorCls}`}>
                              <div className="font-semibold">
                                需 {c.demandHours}h / 产 {c.capacityHours}h
                              </div>
                              <div className="text-[11px] mt-0.5">
                                {c.netHours < 0 ? `缺口 ${Math.abs(c.netHours)}h` : `富余 +${c.netHours}h`}
                              </div>
                            </div>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* 视图 3：缺口与调配建议清单 */}
          {tab === 'gaps' && (
            <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
              {gaps.length === 0 ? (
                <div className="p-8 text-center text-sm text-emerald-700">
                  当前规划期内全部在研项目岗位需求均已匹配满足，无未分配缺口！
                </div>
              ) : (
                <table className="w-full min-w-[680px] text-xs text-left">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-4 py-3">周期 / 周次</th>
                      <th className="px-4 py-3">项目名称</th>
                      <th className="px-4 py-3">计划 D3 交付日</th>
                      <th className="px-4 py-3">缺口岗位 / 等级</th>
                      <th className="px-4 py-3">缺口工时</th>
                      <th className="px-4 py-3">系统调配建议</th>
                      {(user.role === 'admin' || user.role === 'dispatcher' || user.role === 'pm') && (
                        <th className="px-4 py-3 text-right">快捷入口</th>
                      )}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {gaps.map((g, i) => (
                      <tr key={i} className="hover:bg-slate-50/50">
                        <td className="px-4 py-3 font-mono">
                          {g.bucket}
                          {g.bucket !== g.weekCode && (
                            <span className="text-slate-400 ml-1">({g.weekCode})</span>
                          )}
                        </td>
                        <td className="px-4 py-3 font-medium text-slate-900">
                          {g.isUrgent && (
                            <span className="mr-1.5 px-1.5 py-0.5 text-[10px] bg-rose-100 text-rose-700 rounded">
                              D3紧急
                            </span>
                          )}
                          {g.projectName}
                        </td>
                        <td className="px-4 py-3 tabular-nums">{g.planD3Date}</td>
                        <td className="px-4 py-3">
                          {g.jobRole} · {g.expLevel}
                        </td>
                        <td className="px-4 py-3 font-bold text-rose-600 tabular-nums">
                          {g.gapHours}h
                        </td>
                        <td className="px-4 py-3 text-slate-700">{g.suggestion}</td>
                        {(user.role === 'admin' || user.role === 'dispatcher' || user.role === 'pm') && (
                          <td className="px-4 py-3 text-right">
                            <button
                              onClick={() => onNavigate?.('dispatch')}
                              className="inline-flex items-center gap-1 px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded-md font-medium cursor-pointer"
                            >
                              前往派工/借用
                              <ArrowRight className="w-3 h-3" />
                            </button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {/* 视图 4：全年人力需求与实际折线图（全员 + 高级别岗位） */}
          {tab === 'trend' && (
            <div className="space-y-4">
              <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-slate-700">统计维度：</span>
                  <div className="flex items-center bg-slate-100 p-1 rounded-lg font-medium">
                    {(
                      [
                        ['week', '按周 (52周)'],
                        ['month', '按月 (12月)'],
                        ['quarter', '按季 (Q1-Q4)'],
                        ['year', '按年 (近3年)'],
                      ] as const
                    ).map(([k, lbl]) => (
                      <button
                        key={k}
                        onClick={() => setTrendPeriod(k)}
                        className={`px-3 py-1 rounded-md cursor-pointer ${
                          trendPeriod === k
                            ? 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-600'
                        }`}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                  <select
                    value={trendYear}
                    onChange={(e) => setTrendYear(Number(e.target.value))}
                    className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white font-mono"
                  >
                    {[2025, 2026, 2027].map((y) => (
                      <option key={y} value={y}>
                        {y} 年
                      </option>
                    ))}
                  </select>
                  <select
                    value={seniorFilter}
                    onChange={(e) => setSeniorFilter(e.target.value as any)}
                    className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="all_senior">高级别：高级工程师 + 资深工程师</option>
                    <option value="高级工程师">高级别：仅高级工程师</option>
                    <option value="资深工程师">高级别：仅资深工程师</option>
                  </select>
                </div>

                {trendData?.summary && (
                  <div className="flex flex-wrap items-center gap-4 text-slate-600 tabular-nums">
                    <span>
                      全员达成率：
                      <strong className="text-emerald-700 ml-1">
                        {fmtPct(trendData.summary.actualRate)}
                      </strong>
                    </span>
                    <span>
                      高级别达成率：
                      <strong className="text-indigo-700 ml-1">
                        {fmtPct(trendData.summary.seniorActualRate)}
                      </strong>
                    </span>
                  </div>
                )}
              </div>

              {trendLoading || !trendData ? (
                <div className="bg-white rounded-xl border border-slate-200 p-8 text-center text-sm text-slate-400">
                  正在加载全年趋势折线图...
                </div>
              ) : (
                <>
                  <TrendLineChart
                    title={`全级别岗位：${trendYear} 年人力需求 vs 实际投入折线图`}
                    subtitle={`汇总口径：总需求 ${trendData.summary.totalDemand}h · 总实际 ${trendData.summary.totalActual}h · 总派工 ${trendData.summary.totalDispatched}h`}
                    points={trendData.points}
                  />

                  <TrendLineChart
                    title={`高级别岗位（${
                      seniorFilter === 'all_senior' ? '高级工程师 + 资深工程师' : seniorFilter
                    }）：${trendYear} 年人力需求 vs 实际投入折线图`}
                    subtitle={`高级别汇总：需求 ${trendData.summary.seniorTotalDemand}h · 实际 ${trendData.summary.seniorTotalActual}h · 派工 ${trendData.summary.seniorTotalDispatched}h`}
                    points={trendData.points.map((p: any) => ({
                      label: p.label,
                      demand: p.seniorDemand,
                      actual: p.seniorActual,
                      dispatched: p.seniorDispatched,
                    }))}
                  />

                  <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
                    <table className="w-full min-w-[680px] text-xs text-left">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="px-4 py-2.5">周期</th>
                          <th className="px-4 py-2.5">全员需求</th>
                          <th className="px-4 py-2.5">全员实际</th>
                          <th className="px-4 py-2.5">全员已派工</th>
                          <th className="px-4 py-2.5">高级别需求</th>
                          <th className="px-4 py-2.5">高级别实际</th>
                          <th className="px-4 py-2.5">高级别已派工</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 tabular-nums">
                        {trendData.points.map((p: any) => (
                          <tr key={p.label} className="hover:bg-slate-50/50">
                            <td className="px-4 py-2 font-mono font-medium text-slate-800">
                              {p.label}
                            </td>
                            <td className="px-4 py-2 text-indigo-700">{p.demand}h</td>
                            <td className="px-4 py-2 text-emerald-700 font-semibold">{p.actual}h</td>
                            <td className="px-4 py-2 text-amber-700">{p.dispatched}h</td>
                            <td className="px-4 py-2 text-indigo-700">{p.seniorDemand}h</td>
                            <td className="px-4 py-2 text-emerald-700 font-semibold">
                              {p.seniorActual}h
                            </td>
                            <td className="px-4 py-2 text-amber-700">{p.seniorDispatched}h</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
};
