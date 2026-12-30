import React, { useEffect, useRef, useState } from 'react';
import {
  CalendarRange,
  Download,
  AlertTriangle,
  Users,
  Layers,
  ArrowRight,
  RefreshCw,
  TrendingUp,
  BarChart3,
  Clock,
  UserPlus,
  X,
  Trash2,
  SlidersHorizontal,
  Sparkles,
  Save,
  RotateCcw,
  CheckCircle2,
  ClipboardList,
} from 'lucide-react';
import { apiFetch, downloadCsv, fmtMoney, fmtPct, type CurrentUser } from '../api';
import { ActionDialog, type ActionDialogConfig } from '../components/ActionDialog';
import { MasterPlanGanttSim } from '../components/MasterPlanGanttSim';
import {
  EXP_LEVELS,
  getCurrentMonthCode,
  getCurrentWeekCode,
  getLocalDateStr,
  formatWeekCodeRange,
  JOB_ROLES,
  KEY_ROLE_TYPES,
  ROLE_SERIES,
  STAGE_DISTRIBUTION_CURVES,
} from '../shared/domain';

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
  const padL = 64;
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

const DemandSupplyDualAxisChart: React.FC<{
  buckets: any[];
  selectedWeek: string | null;
  onSelectBucket: (b: any) => void;
}> = ({ buckets, selectedWeek, onSelectBucket }) => {
  const width = 940;
  const height = 296;
  const padL = 64;
  const padR = 116;
  const padT = 26;
  const padB = 46;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const isMonthly = buckets.some((b) => /^\d{4}-\d{2}$/.test(String(b.weekCode || '')));
  const maxH = Math.max(
    40,
    ...buckets.flatMap((b) => [b.demandHours || 0, b.effectiveSupplyHours || 0, b.normalSupplyHours || 0])
  );
  const yMaxH = Math.ceil(maxH / 20) * 20;
  const refBucket =
    buckets.find((b) => Number(b.demandHours) > 0 && Number(b.demandHeadcount) > 0) ||
    buckets.find((b) => Number(b.effectiveSupplyHours) > 0 && Number(b.supplyHeadcount) > 0);
  const fallbackUnitStd = (Number(buckets[0]?.avgPersonWeekStdHours) || 32) * (isMonthly ? 4.2 : 1);
  const refUnitStd = refBucket
    ? Number(refBucket.demandHours) > 0 && Number(refBucket.demandHeadcount) > 0
      ? Number(refBucket.demandHours) / Number(refBucket.demandHeadcount)
      : Number(refBucket.effectiveSupplyHours) / Number(refBucket.supplyHeadcount)
    : fallbackUnitStd;
  const yMaxHead = yMaxH / Math.max(1, refUnitStd);

  const slotW = buckets.length > 0 ? plotW / buckets.length : plotW;
  const barW = Math.min(26, Math.max(10, slotW * 0.34));
  const yAtH = (h: number) => padT + plotH - (h / yMaxH) * plotH;

  // Gap rate line mapped to secondary visual band or proportional to plotH (-50% ~ +100%)
  const clampRate = (r: number) => Math.max(-0.5, Math.min(1.0, r));
  const yAtRate = (r: number) => padT + plotH - ((clampRate(r) + 0.5) / 1.5) * plotH;

  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const ratePolyline =
    buckets.length > 1
      ? buckets
          .map((b, i) => {
            const cx = padL + slotW * (i + 0.5);
            return `${cx.toFixed(1)},${yAtRate(Number(b.normalGapRate || 0)).toFixed(1)}`;
          })
          .join(' ')
      : '';

  return (
    <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-4 sm:p-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">
            需求 vs 供给双轴趋势与缺口看板（点击任意柱子可下钻阶段清单）
          </h3>
          <p className="text-xs text-slate-500">
            左轴：标准工时（h） · 右内轴：折算人头（人） · 右外轴（红）：基准缺口率（-50%~+100%，&gt; +15% 紧张、&lt; -20% 闲置）
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-700">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-sm bg-indigo-600 inline-block" /> 需求标准工时
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-sm bg-slate-400 inline-block" /> 正常 40h 供给
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-sm bg-amber-400 inline-block" /> 启用周末加班供给
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-4 h-0.5 bg-rose-600 inline-block" /> 40h基准缺口率
          </span>
        </div>
      </div>

      {buckets.length === 0 ? (
        <div className="py-12 text-center text-xs text-slate-400">
          当前筛选条件下暂无规划周期数据
        </div>
      ) : (
        <div className="w-full overflow-x-auto">
        <svg viewBox={`0 0 ${width} ${height}`} className="w-full min-w-[680px] h-72">
          {ticks.map((t) => {
            const y = padT + plotH * (1 - t);
            const valH = Math.round(yMaxH * t);
            const valHead = (yMaxHead * t).toFixed(1);
            const valRatePct = Math.round((-0.5 + 1.5 * t) * 100);
            return (
              <g key={t}>
                <line x1={padL} y1={y} x2={width - padR} y2={y} stroke="#e2e8f0" strokeDasharray="3 3" />
                <text x={padL - 8} y={y + 3} textAnchor="end" className="fill-slate-500 text-[10px]">
                  {valH}h
                </text>
                <text x={width - padR + 8} y={y + 3} textAnchor="start" className="fill-indigo-500 text-[10px]">
                  {valHead}人
                </text>
                <text x={width - 6} y={y + 3} textAnchor="end" className="fill-rose-500 text-[9px] font-mono">
                  {valRatePct > 0 ? `+${valRatePct}%` : `${valRatePct}%`}
                </text>
              </g>
            );
          })}

          {/* +15% 紧张警戒线 */}
          <line
            x1={padL}
            y1={yAtRate(0.15)}
            x2={width - padR}
            y2={yAtRate(0.15)}
            stroke="#e11d48"
            strokeDasharray="4 3"
            strokeOpacity="0.45"
          />


          {/* -20% 闲置参考线 */}
          <line
            x1={padL}
            y1={yAtRate(-0.2)}
            x2={width - padR}
            y2={yAtRate(-0.2)}
            stroke="#059669"
            strokeDasharray="4 3"
            strokeOpacity="0.45"
          />


          {buckets.map((b, i) => {
            const cx = padL + slotW * (i + 0.5);
            const demX = cx - barW - 2;
            const supX = cx + 2;
            const demY = yAtH(b.demandHours || 0);
            const demH = Math.max(0, padT + plotH - demY);

            const normSup = b.normalSupplyHours || 0;
            const effSup = b.effectiveSupplyHours || normSup;
            const normY = yAtH(normSup);
            const normH = Math.max(0, padT + plotH - normY);
            const effY = yAtH(effSup);
            const extraOtH = Math.max(0, normY - effY);
            const isSelected = selectedWeek === b.weekCode;
            const isTight = b.tensionStatus === '紧张';

            return (
              <g
                key={b.weekCode}
                onClick={() => onSelectBucket(b)}
                className="cursor-pointer group"
              >
                <title>
                  {`${b.weekCode} (${b.tensionStatus} · ${b.overtimeMode})\n需求: ${b.demandHours}h (${b.demandHeadcount}人)\n40h基准供给: ${b.normalSupplyHours}h\n有效供给: ${b.effectiveSupplyHours}h (${b.supplyHeadcount}人)\n基准缺口率: ${(Number(b.normalGapRate || 0) * 100).toFixed(1)}%`}
                </title>
                {isSelected && (
                  <rect
                    x={cx - slotW * 0.45}
                    y={padT - 4}
                    width={slotW * 0.9}
                    height={plotH + 8}
                    rx={6}
                    fill="#eef2ff"
                    stroke="#6366f1"
                    strokeWidth="1"
                  />
                )}
                <rect
                  x={demX}
                  y={demY}
                  width={barW}
                  height={demH}
                  rx={3}
                  fill={isTight ? '#4338ca' : '#4f46e5'}
                  className="group-hover:opacity-85"
                />
                <rect
                  x={supX}
                  y={normY}
                  width={barW}
                  height={normH}
                  rx={extraOtH > 0 ? 0 : 3}
                  fill="#94a3b8"
                  className="group-hover:opacity-85"
                />
                {extraOtH > 0 && (
                  <rect
                    x={supX}
                    y={effY}
                    width={barW}
                    height={extraOtH}
                    rx={3}
                    fill="#f59e0b"
                    className="group-hover:opacity-85"
                  />
                )}
                {(buckets.length <= 12 || i % 2 === 0 || i === buckets.length - 1 || isSelected) && (
                  <text
                    x={cx}
                    y={height - 20}
                    textAnchor="middle"
                    className={`text-[10px] font-mono ${isSelected ? 'fill-indigo-700 font-bold' : 'fill-slate-600'}`}
                  >
                    {/^\d{4}-\d{2}$/.test(String(b.weekCode || ''))
                      ? `${String(b.weekCode).slice(2, 4)}/${String(b.weekCode).slice(5)}`
                      : String(b.weekCode).replace(/^\d{4}-/, '')}
                  </text>
                )}
                {(buckets.length <= 12 || isTight || isSelected) && (
                  <text
                    x={cx}
                    y={height - 7}
                    textAnchor="middle"
                    className={`text-[9px] ${
                      b.tensionStatus === '紧张'
                        ? 'fill-rose-600 font-semibold'
                        : b.tensionStatus === '闲置'
                        ? 'fill-emerald-600'
                        : 'fill-slate-400'
                    }`}
                  >
                    {b.tensionStatus}
                  </text>
                )}
              </g>
            );
          })}

          {ratePolyline && (
            <polyline
              fill="none"
              stroke="#e11d48"
              strokeWidth="2"
              points={ratePolyline}
            />
          )}
          {buckets.map((b, i) => {
            const cx = padL + slotW * (i + 0.5);
            const cy = yAtRate(Number(b.normalGapRate || 0));
            return (
              <circle
                key={`pt-${b.weekCode}`}
                cx={cx}
                cy={cy}
                r={3.5}
                fill="#e11d48"
                stroke="#ffffff"
                strokeWidth="1.5"
                onClick={() => onSelectBucket(b)}
                className="cursor-pointer"
              >
                <title>{`${b.weekCode} 基准缺口率: ${(Number(b.normalGapRate || 0) * 100).toFixed(1)}%（需求 ${b.demandHours}h / 40h供给 ${b.normalSupplyHours}h）`}</title>
              </circle>
            );
          })}
          <g className="pointer-events-none">
            <rect x={padL + 4} y={yAtRate(0.15) - 13} width={66} height={13} rx={3} fill="white" fillOpacity={0.88} />
            <text x={padL + 7} y={yAtRate(0.15) - 3} textAnchor="start" className="fill-rose-600 text-[9px] font-medium">
              +15% 紧张线
            </text>
          </g>
          <g className="pointer-events-none">
            <rect x={padL + 4} y={yAtRate(-0.2) + 2} width={66} height={13} rx={3} fill="white" fillOpacity={0.88} />
            <text x={padL + 7} y={yAtRate(-0.2) + 12} textAnchor="start" className="fill-emerald-700 text-[9px] font-medium">
              -20% 闲置线
            </text>
          </g>
        </svg>
        </div>
      )}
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
  const [horizon, setHorizon] = useState(8);
  const [jobRole, setJobRole] = useState('');
  const [lifecycle, setLifecycle] = useState<'all' | 'formal' | 'presales'>('all');
  const [seriesFilter, setSeriesFilter] = useState('');
  const [keyRoleFilter, setKeyRoleFilter] = useState('');
  const [projectIdFilter, setProjectIdFilter] = useState('');
  const [tab, setTab] = useState<'demand' | 'overtime' | 'supply' | 'simulate' | 'adjustments' | 'matrix' | 'balance' | 'gaps' | 'trend'>('demand');
  const [data, setData] = useState<any>(null);
  const [demandData, setDemandData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [simData, setSimData] = useState<any>(null);
  const [simItems, setSimItems] = useState<any[]>([]);
  const [simStatusChanges, setSimStatusChanges] = useState<
    { projectId: number; targetStatus: '进行中' | '暂停' | '已终止' }[]
  >([]);
  const [selectedSimStageIds, setSelectedSimStageIds] = useState<number[]>([]);
  const [selectedSimStatusProjIds, setSelectedSimStatusProjIds] = useState<number[]>([]);
  const prevKnownStageIdsRef = useRef<Set<number>>(new Set());
  const prevKnownStatusProjIdsRef = useRef<Set<number>>(new Set());
  const [simSourceType, setSimSourceType] = useState<'AI建议' | '手工拖拽' | '混合模拟'>('手工拖拽');
  const simProposalItems: any[] = simData?.items || simData?.proposedItems || [];
  const simProposalStatus: any[] = simData?.projectStatusChanges || [];
  const checkedStageSet = new Set(selectedSimStageIds.map(Number));
  const checkedStatusSet = new Set(selectedSimStatusProjIds.map(Number));
  const checkedStageItems = simProposalItems.filter((it: any) => checkedStageSet.has(Number(it.stageId)));
  const checkedStatusItems = simProposalStatus.filter((sc: any) => checkedStatusSet.has(Number(sc.projectId)));
  const totalPendingCount = simProposalItems.length + simProposalStatus.length;
  const checkedTotalCount = checkedStageItems.length + checkedStatusItems.length;
  const [simBusy, setSimBusy] = useState(false);
  const [simError, setSimError] = useState('');
  const [modalError, setModalError] = useState('');
  const [pageError, setPageError] = useState('');
  const [simNotice, setSimNotice] = useState('');
  const [simExplanation, setSimExplanation] = useState('');
  const [simExplainSource, setSimExplainSource] = useState('');
  const [simSupplementary, setSimSupplementary] = useState<any[]>([]);
  const [scenarios, setScenarios] = useState<any[]>([]);
  const [activeScenarioId, setActiveScenarioId] = useState<number | null>(null);
  const [activeAdviceId, setActiveAdviceId] = useState<string>('');
  const [scenarioNameInput, setScenarioNameInput] = useState('');
  const [showSaveScenario, setShowSaveScenario] = useState(false);
  const [showApplyModal, setShowApplyModal] = useState(false);
  const [applyDecisions, setApplyDecisions] = useState<any[]>([]);
  const [applyStatusDecisions, setApplyStatusDecisions] = useState<any[]>([]);
  const [applySubmitting, setApplySubmitting] = useState(false);
  const [scenarioSaving, setScenarioSaving] = useState(false);
  const [supplySaving, setSupplySaving] = useState(false);
  const [stageSchedSaving, setStageSchedSaving] = useState(false);
  const [hoveredSimWeek, setHoveredSimWeek] = useState<string | null>(null);
  const [adjustmentsList, setAdjustmentsList] = useState<any[]>([]);
  const [adjProjectOptions, setAdjProjectOptions] = useState<any[]>([]);
  const [adjProjectFilter, setAdjProjectFilter] = useState('');
  const [adjSourceFilter, setAdjSourceFilter] = useState('');
  const [adjDecisionFilter, setAdjDecisionFilter] = useState('');
  const [drillBucket, setDrillBucket] = useState<any>(null);
  const [editingStage, setEditingStage] = useState<any>(null);
  const [stageSchedErr, setStageSchedErr] = useState('');
  const [stageSchedForm, setStageSchedForm] = useState({
    planStartDate: '',
    planEndDate: '',
    distributionCurve: '均布',
    overrideWeek: '',
    overrideHours: '',
  });
  const [otGroupBy, setOtGroupBy] = useState<'series' | 'role'>('series');
  const [otOnlyNeed, setOtOnlyNeed] = useState(true);
  const [supplyList, setSupplyList] = useState<any[]>([]);
  const [engineers, setEngineers] = useState<any[]>([]);
  const [supplyToast, setSupplyToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [shortForm, setShortForm] = useState({
    periodKey: getCurrentWeekCode(),
    changeType: '请假',
    engineerId: '',
    personName: '',
    jobRole: '机械',
    expLevel: '工程师',
    deltaBaseHours: 8,
    notes: '',
  });
  const [longForm, setLongForm] = useState({
    periodKey: getCurrentMonthCode(),
    changeType: '增员',
    jobRole: '机械',
    expLevel: '工程师',
    deltaHeadcount: 1,
    notes: '',
  });
  const [trendYear, setTrendYear] = useState<number>(() => new Date().getFullYear());
  const [trendPeriod, setTrendPeriod] = useState<'week' | 'month' | 'quarter' | 'year'>('month');
  const [seniorFilter, setSeniorFilter] = useState<'all_senior' | '高级工程师' | '资深工程师'>('all_senior');
  const [trendData, setTrendData] = useState<any>(null);
  const [trendLoading, setTrendLoading] = useState(false);

  const canEditSupply = ['admin', 'dispatcher', 'hr'].includes(user.role);
  const canApplyMasterPlan = ['admin', 'dispatcher'].includes(user.role);
  const canSaveScenario = ['admin', 'dispatcher', 'pm'].includes(user.role);
  const canEditStageSchedule = (projPmUserId?: number | null) =>
    user.role === 'admin' || user.role === 'dispatcher' || (user.role === 'pm' && Number(projPmUserId || 0) === Number(user.id));

  const pendingSimRef = useRef(false);
  const skipNextSimEffectRef = useRef(false);
  const loadSeqRef = useRef(0);
  const adjSeqRef = useRef(0);
  const trendSeqRef = useRef(0);
  const simSeqRef = useRef(0);

  const buildSimParams = (overrides?: Partial<{
    granularity: 'week' | 'month';
    startWeek: string;
    horizon: number;
    lifecycle: 'all' | 'formal' | 'presales';
    seriesFilter: string;
    keyRoleFilter: string;
    projectIdFilter: string;
  }>) => {
    const g = overrides?.granularity ?? granularity;
    const sw = overrides?.startWeek ?? startWeek;
    const h = overrides?.horizon ?? horizon;
    const lc = overrides?.lifecycle ?? lifecycle;
    const sf = overrides?.seriesFilter ?? seriesFilter;
    const kf = overrides?.keyRoleFilter ?? keyRoleFilter;
    const pf = overrides?.projectIdFilter ?? projectIdFilter;
    return {
      granularity: 'week' as const,
      startWeek: sw,
      horizon: g === 'week' ? h : 8,
      lifecycle: lc,
      series: sf || undefined,
      keyRoleOnly: kf === 'ALL_KEY' ? true : undefined,
      keyRoleType: kf && kf !== 'ALL_KEY' ? kf : undefined,
      projectId: pf ? Number(pf) : undefined,
    };
  };

  const toSimInputItems = (items: any[]) =>
    (Array.isArray(items) ? items : []).map((it: any) => ({
      projectId: Number(it.projectId),
      stageId: Number(it.stageId),
      newStartDate: String(it.newStartDate || it.afterStartDate || ''),
      newEndDate: String(it.newEndDate || it.afterEndDate || ''),
      deltaWeeks: it.deltaWeeks,
    }));

  const runSimulation = async (
    nextItems: any[],
    nextSource?: 'AI建议' | '手工拖拽' | '混合模拟',
    nextStatusChanges?: { projectId: number; targetStatus: '进行中' | '暂停' | '已终止' }[],
    paramOverrides?: Parameters<typeof buildSimParams>[0]
  ): Promise<boolean> => {
    const seq = ++simSeqRef.current;
    setSimBusy(true);
    setSimError('');
    const normalizedPayloadItems = toSimInputItems(nextItems);
    const effectiveStatusChanges = nextStatusChanges !== undefined ? nextStatusChanges : simStatusChanges;
    try {
      const res = await apiFetch('/api/master-plan/simulate', {
        method: 'POST',
        body: JSON.stringify({
          params: buildSimParams(paramOverrides),
          items: normalizedPayloadItems,
          projectStatusChanges: effectiveStatusChanges,
        }),
      });
      if (seq !== simSeqRef.current) return false;
      setSimData(res);
      const resultItems = toSimInputItems(res.items || normalizedPayloadItems);
      setSimItems(resultItems);
      if (nextStatusChanges !== undefined) setSimStatusChanges(nextStatusChanges);
      if (nextSource) setSimSourceType(nextSource);
      const nextStageIds = resultItems.map((x: any) => Number(x.stageId));
      const nextStatusIds = effectiveStatusChanges.map((x) => Number(x.projectId));
      const prevKnownStages = prevKnownStageIdsRef.current;
      const prevKnownStatuses = prevKnownStatusProjIdsRef.current;
      setSelectedSimStageIds((prev) => {
        const prevSelected = new Set(prev);
        return nextStageIds.filter((id) => !prevKnownStages.has(id) || prevSelected.has(id));
      });
      setSelectedSimStatusProjIds((prev) => {
        const prevSelected = new Set(prev);
        return nextStatusIds.filter((id) => !prevKnownStatuses.has(id) || prevSelected.has(id));
      });
      prevKnownStageIdsRef.current = new Set(nextStageIds);
      prevKnownStatusProjIdsRef.current = new Set(nextStatusIds);
      return true;
    } catch (err: any) {
      if (seq !== simSeqRef.current) return false;
      setSimError(err?.message || '模拟违反主计划约束，已自动回退');
      return false;
    } finally {
      if (seq === simSeqRef.current) setSimBusy(false);
    }
  };

  const handleGenerateAiAdvice = async () => {
    const seq = ++simSeqRef.current;
    setSimBusy(true);
    setSimError('');
    setSimNotice('');
    setActiveScenarioId(null);
    try {
      const res = await apiFetch('/api/master-plan/balance/advise', {
        method: 'POST',
        body: JSON.stringify(buildSimParams()),
      });
      if (seq !== simSeqRef.current) return;
      setSimData(res);
      const items = (res.proposedItems || []).map((m: any) => ({
        projectId: m.projectId,
        stageId: m.stageId,
        newStartDate: m.afterStartDate,
        newEndDate: m.afterEndDate,
        deltaWeeks: m.deltaWeeks,
      }));
      setSimItems(items);
      setSimStatusChanges([]);
      const aiStageIds = items.map((x: any) => Number(x.stageId));
      prevKnownStageIdsRef.current = new Set(aiStageIds);
      prevKnownStatusProjIdsRef.current = new Set();
      setSelectedSimStageIds(aiStageIds);
      setSelectedSimStatusProjIds([]);
      setSimSourceType('AI建议');
      setActiveAdviceId(String(res.adviceId || ''));
      setSimExplanation(res.explanation || '');
      setSimExplainSource(res.explanationSource || '规则引擎内置解释');
      setSimSupplementary(res.supplementaryAdvice || []);
      setSimNotice(
        `AI 已生成 ${items.length} 项平衡建议（${res.adviceId || 'ADV'}，草稿态，尚未回写主计划）`
      );
    } catch (err: any) {
      if (seq !== simSeqRef.current) return;
      setSimError(err?.message || '生成 AI 建议失败');
    } finally {
      if (seq === simSeqRef.current) setSimBusy(false);
    }
  };

  const shiftStageByDays = async (projectId: number, st: any, deltaDays: number) => {
    const addDays = (iso: string, days: number) => {
      const d = new Date(`${iso}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + days);
      return d.toISOString().slice(0, 10);
    };
    const diffDaysUtc = (a: string, b: string) =>
      Math.round(
        (new Date(`${a}T00:00:00Z`).getTime() - new Date(`${b}T00:00:00Z`).getTime()) / 86400000
      );

    const gp = (simData?.ganttProjects || []).find((p: any) => Number(p.projectId) === Number(projectId));
    const orderedStages: any[] = gp?.stages || [st];
    const targetIdx = orderedStages.findIndex((s: any) => Number(s.stageId) === Number(st.stageId));

    const working = orderedStages.map((s: any) => ({
      stageId: Number(s.stageId),
      startDate: String(s.simStartDate),
      endDate: String(s.simEndDate),
      baseStartDate: String(s.baseStartDate),
      baseEndDate: String(s.baseEndDate),
      isLocked: Boolean(s.isLocked),
    }));

    if (targetIdx >= 0) {
      working[targetIdx].startDate = addDays(working[targetIdx].startDate, deltaDays);
      working[targetIdx].endDate = addDays(working[targetIdx].endDate, deltaDays);

      // 串联阶段自动顺推 / 前拉相邻阶段（按整周平移保持有效工作日数不缩水）
      if (deltaDays > 0) {
        for (let j = targetIdx + 1; j < working.length; j++) {
          const prev = working[j - 1];
          const cur = working[j];
          if (cur.startDate > prev.endDate) break;
          if (cur.isLocked) break;
          const overlapDays = diffDaysUtc(prev.endDate, cur.startDate) + 1;
          const shiftW = Math.max(1, Math.ceil(overlapDays / 7));
          cur.startDate = addDays(cur.startDate, shiftW * 7);
          cur.endDate = addDays(cur.endDate, shiftW * 7);
        }
      } else if (deltaDays < 0) {
        for (let j = targetIdx - 1; j >= 0; j--) {
          const nxt = working[j + 1];
          const cur = working[j];
          if (cur.endDate < nxt.startDate) break;
          if (cur.isLocked) break;
          const overlapDays = diffDaysUtc(cur.endDate, nxt.startDate) + 1;
          const shiftW = Math.max(1, Math.ceil(overlapDays / 7));
          cur.startDate = addDays(cur.startDate, -shiftW * 7);
          cur.endDate = addDays(cur.endDate, -shiftW * 7);
        }
      }
    }

    const workingStageIds = new Set(working.map((w) => w.stageId));
    const others = simItems.filter((x) => !workingStageIds.has(Number(x.stageId)));
    const changedItems = working
      .filter((w) => w.startDate !== w.baseStartDate || w.endDate !== w.baseEndDate)
      .map((w) => ({
        projectId,
        stageId: w.stageId,
        newStartDate: w.startDate,
        newEndDate: w.endDate,
        deltaWeeks: Math.round(diffDaysUtc(w.startDate, w.baseStartDate) / 7),
      }));

    const nextItems = [...others, ...changedItems];
    const nextSrc = simSourceType === 'AI建议' || simSourceType === '混合模拟' ? '混合模拟' : '手工拖拽';
    const ok = await runSimulation(nextItems, nextSrc);
    if (ok) setActiveScenarioId(null);
  };

  const loadScenariosAndAdjustments = async () => {
    const seq = ++adjSeqRef.current;
    try {
      const [scRes, adjRes] = await Promise.all([
        apiFetch('/api/master-plan/scenarios'),
        apiFetch(
          `/api/master-plan/adjustments?${new URLSearchParams({
            ...(adjProjectFilter ? { projectId: adjProjectFilter } : {}),
            ...(adjSourceFilter ? { sourceType: adjSourceFilter } : {}),
            ...(adjDecisionFilter ? { decision: adjDecisionFilter } : {}),
          }).toString()}`
        ),
      ]);
      if (seq !== adjSeqRef.current) return;
      setScenarios(scRes.scenarios || []);
      setAdjustmentsList(adjRes.adjustments || []);
      if (Array.isArray(adjRes.projectOptions)) {
        setAdjProjectOptions(adjRes.projectOptions);
      }
    } catch (err: any) {
      if (seq !== adjSeqRef.current) return;
      setPageError(err?.message || '加载候选方案或调整历史失败，请刷新重试');
    }
  };

  const load = async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setPageError('');
    try {
      const params = new URLSearchParams({
        granularity,
        startWeek,
        horizon: String(horizon),
      });
      if (jobRole) params.set('jobRole', jobRole);
      if (lifecycle !== 'all') params.set('lifecycle', lifecycle);

      const dParams = new URLSearchParams({
        granularity,
        startWeek,
        horizon: String(horizon),
      });
      if (lifecycle !== 'all') dParams.set('lifecycle', lifecycle);
      if (seriesFilter) dParams.set('series', seriesFilter);
      if (keyRoleFilter === 'ALL_KEY') dParams.set('keyRoleOnly', 'true');
      else if (keyRoleFilter) dParams.set('keyRoleType', keyRoleFilter);
      if (projectIdFilter) dParams.set('projectId', projectIdFilter);

      const [res, dRes] = await Promise.all([
        apiFetch(`/api/master-plan?${params.toString()}`),
        apiFetch(`/api/master-plan/demand-by-week?${dParams.toString()}`),
      ]);
      if (seq !== loadSeqRef.current) return;
      setData(res);
      setDemandData(dRes);
      if (drillBucket && Array.isArray(dRes?.buckets)) {
        const updated = dRes.buckets.find((b: any) => b.weekCode === drillBucket.weekCode);
        setDrillBucket(updated || null);
      }
    } catch (err: any) {
      if (seq !== loadSeqRef.current) return;
      setPageError(err?.message || '加载人力资源主计划数据失败');
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  };

  const loadSupplyAndEngineers = async () => {
    try {
      const [sRes, eRes] = await Promise.all([
        apiFetch('/api/future-supply'),
        apiFetch('/api/engineers'),
      ]);
      setSupplyList(sRes.adjustments || []);
      setEngineers(eRes.engineers || []);
    } catch (err: any) {
      setSupplyToast({ type: 'err', text: err?.message || '加载未来供给与工程师名单失败' });
    }
  };

  const loadTrend = async () => {
    const seq = ++trendSeqRef.current;
    setTrendLoading(true);
    try {
      const params = new URLSearchParams({
        year: String(trendYear),
        period: trendPeriod,
        seniorFilter,
      });
      if (jobRole) params.set('jobRole', jobRole);
      if (lifecycle !== 'all') params.set('lifecycle', lifecycle);
      const res = await apiFetch(`/api/master-plan/trend?${params.toString()}`);
      if (seq !== trendSeqRef.current) return;
      setTrendData(res);
    } catch (err: any) {
      if (seq !== trendSeqRef.current) return;
      setPageError(err?.message || '加载全年需求与实际趋势失败');
    } finally {
      if (seq === trendSeqRef.current) {
        setTrendLoading(false);
      }
    }
  };

  const isValidStartWeek = Boolean(formatWeekCodeRange(startWeek));

  useEffect(() => {
    if (!isValidStartWeek) return;
    load();
  }, [granularity, startWeek, horizon, jobRole, lifecycle, seriesFilter, keyRoleFilter, projectIdFilter, isValidStartWeek]);

  useEffect(() => {
    loadSupplyAndEngineers();
  }, []);

  useEffect(() => {
    loadScenariosAndAdjustments();
  }, [adjProjectFilter, adjSourceFilter, adjDecisionFilter]);

  useEffect(() => {
    if (tab !== 'simulate' || !isValidStartWeek) return;
    if (skipNextSimEffectRef.current) {
      skipNextSimEffectRef.current = false;
      return;
    }
    if (simBusy) {
      pendingSimRef.current = true;
      return;
    }
    pendingSimRef.current = false;
    void runSimulation(simItems);
  }, [tab, startWeek, horizon, lifecycle, seriesFilter, keyRoleFilter, projectIdFilter, isValidStartWeek]);

  useEffect(() => {
    if (!simBusy && pendingSimRef.current && tab === 'simulate' && isValidStartWeek) {
      pendingSimRef.current = false;
      void runSimulation(simItems);
    }
  }, [simBusy]);

  useEffect(() => {
    if (tab !== 'trend') return;
    loadTrend();
  }, [tab, trendYear, trendPeriod, seniorFilter, jobRole, lifecycle]);

  useEffect(() => {
    if (!showSaveScenario && !showApplyModal && !drillBucket) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (showApplyModal && !applySubmitting) setShowApplyModal(false);
      else if (showSaveScenario && !scenarioSaving) setShowSaveScenario(false);
      else if (drillBucket) {
        setDrillBucket(null);
        setEditingStage(null);
        setStageSchedErr('');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showSaveScenario, showApplyModal, drillBucket, applySubmitting, scenarioSaving]);

  const handleGranularityChange = (next: 'week' | 'month') => {
    setGranularity(next);
    setHorizon(next === 'week' ? 8 : 6);
  };

  const stepStartWeek = (deltaWeeks: number) => {
    const m = /^(\d{4})-W(\d{2})$/i.exec(startWeek.trim());
    if (!m) return;
    const yr = Number(m[1]);
    const wk = Number(m[2]);
    const jan4 = new Date(Date.UTC(yr, 0, 4));
    const jan4Day = jan4.getUTCDay() || 7;
    const week1Mon = new Date(jan4.getTime() + (1 - jan4Day) * 86400000);
    const target = new Date(week1Mon.getTime() + (wk - 1 + deltaWeeks) * 7 * 86400000);
    const thu = new Date(target.getTime() + 3 * 86400000);
    const isoYear = thu.getUTCFullYear();
    const yStart = new Date(Date.UTC(isoYear, 0, 1));
    const weekNo = Math.ceil(((thu.getTime() - yStart.getTime()) / 86400000 + 1) / 7);
    setStartWeek(`${isoYear}-W${String(weekNo).padStart(2, '0')}`);
  };

  const handleRecalc = () => {
    if (!isValidStartWeek) return;
    void load();
    if (tab === 'simulate') void runSimulation(simItems);
    else if (tab === 'trend') void loadTrend();
    else if (tab === 'supply') void loadSupplyAndEngineers();
    else if (tab === 'adjustments') void loadScenariosAndAdjustments();
  };

  const exportMeta: { label: string; supported: boolean; hint?: string } =
    tab === 'demand'
      ? { label: '导出需求看板 CSV', supported: true }
      : tab === 'overtime'
      ? { label: '导出加班参考 CSV', supported: true }
      : tab === 'adjustments'
      ? { label: '导出调整单 CSV', supported: true }
      : tab === 'matrix' || tab === 'balance' || tab === 'gaps'
      ? { label: '导出排班指引 CSV', supported: true }
      : { label: '当前页无 CSV 导出', supported: false, hint: '请切换至需求看板、加班参考、调整单或排班矩阵导出' };

  const handleExport = () => {
    if (tab === 'demand') {
      const dParams = new URLSearchParams({
        granularity,
        startWeek,
        horizon: String(horizon),
      });
      if (lifecycle !== 'all') dParams.set('lifecycle', lifecycle);
      if (seriesFilter) dParams.set('series', seriesFilter);
      if (keyRoleFilter === 'ALL_KEY') dParams.set('keyRoleOnly', 'true');
      else if (keyRoleFilter) dParams.set('keyRoleType', keyRoleFilter);
      if (projectIdFilter) dParams.set('projectId', projectIdFilter);
      downloadCsv(
        `/api/exports/master-plan-demand?${dParams.toString()}`,
        `master_plan_demand_${granularity}_${startWeek}.csv`
      ).catch((err: any) => setSupplyToast({ type: 'err', text: err?.message || '导出需求明细失败' }));
      return;
    }
    if (tab === 'overtime') {
      const oParams = new URLSearchParams({
        granularity,
        startWeek,
        horizon: String(horizon),
        groupBy: otGroupBy,
        onlyNeed: otOnlyNeed ? 'true' : 'false',
      });
      if (lifecycle !== 'all') oParams.set('lifecycle', lifecycle);
      if (seriesFilter) oParams.set('series', seriesFilter);
      if (keyRoleFilter === 'ALL_KEY') oParams.set('keyRoleOnly', 'true');
      else if (keyRoleFilter) oParams.set('keyRoleType', keyRoleFilter);
      if (projectIdFilter) oParams.set('projectId', projectIdFilter);
      downloadCsv(
        `/api/exports/master-plan-overtime?${oParams.toString()}`,
        `hr_weekend_overtime_${otGroupBy}_${startWeek}.csv`
      ).catch((err: any) => setSupplyToast({ type: 'err', text: err?.message || '导出加班测算失败' }));
      return;
    }
    if (tab === 'adjustments') {
      const aParams = new URLSearchParams();
      if (adjProjectFilter) aParams.set('projectId', adjProjectFilter);
      if (adjSourceFilter) aParams.set('sourceType', adjSourceFilter);
      if (adjDecisionFilter) aParams.set('decision', adjDecisionFilter);
      const qs = aParams.toString();
      downloadCsv(
        `/api/exports/master-plan-adjustments${qs ? `?${qs}` : ''}`,
        'master_plan_adjustments.csv'
      ).catch((err: any) => setSupplyToast({ type: 'err', text: err?.message || '导出调整台账失败' }));
      return;
    }
    const params = new URLSearchParams({
      granularity,
      startWeek,
      horizon: String(horizon),
    });
    if (jobRole) params.set('jobRole', jobRole);
    if (lifecycle !== 'all') params.set('lifecycle', lifecycle);
    downloadCsv(
      `/api/exports/master-plan?${params.toString()}`,
      `master_plan_${granularity}_${startWeek}.csv`
    ).catch((err: any) => setSupplyToast({ type: 'err', text: err?.message || '导出主计划失败' }));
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
  const isV17Tab = ['demand', 'simulate', 'overtime', 'supply', 'adjustments'].includes(tab);
  const v17Summary = demandData?.summary || {
    totalDemandHours: 0,
    totalDemandCost: 0,
    totalNormalSupplyHours: 0,
    totalEffectiveSupplyHours: 0,
    totalHardGapHours: 0,
    tightCount: 0,
    idleCount: 0,
    avgDemandHeadcount: 0,
    avgSupplyHeadcount: 0,
  };
  const [dialogConfig, setDialogConfig] = useState<ActionDialogConfig | null>(null);
  const [deletingKey, setDeletingKey] = useState<string>('');

  const v17TotalOtStdHours = Math.round(
    ((demandData?.buckets || []) as any[]).reduce(
      (s, b) => s + Number(b.satOtStdHours || 0) + Number(b.sunOtStdHours || 0),
      0
    ) * 10
  ) / 10;

  return (
    <>
      <div className="space-y-5">
      {/* 顶部标题与控制条 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-slate-900 flex items-center gap-2">
            <CalendarRange className="w-5 h-5 text-indigo-600" />
            <span>人力资源主计划与派工指引</span>
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            基于在研项目剩余需求、D3 交付节点与工程师实时产能自动推演（支持供需预测、沙盘推演与管理员/调度岗正式回写；不直接生成派工单）
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="flex items-center bg-slate-100 p-1 rounded-lg font-medium">
            <button
              onClick={() => handleGranularityChange('week')}
              className={`px-2.5 py-1.5 rounded-md cursor-pointer ${
                granularity === 'week' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              按周滚动（指引派工）
            </button>
            <button
              onClick={() => handleGranularityChange('month')}
              className={`px-2.5 py-1.5 rounded-md cursor-pointer ${
                granularity === 'month' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              按月汇总（中期缺口）
            </button>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => stepStartWeek(-1)}
              disabled={!isValidStartWeek}
              title="上一周"
              className="px-2 py-1.5 border border-slate-300 rounded-lg bg-white hover:bg-slate-50 text-slate-600 cursor-pointer disabled:opacity-40"
            >
              &lt;
            </button>
            <input
              value={startWeek}
              onChange={(e) => setStartWeek(e.target.value)}
              placeholder="2026-W50"
              title={granularity === 'month' ? '起始周次（月视角按该周所在月份起算）' : '起始周次'}
              className={`w-24 px-2 py-1.5 border rounded-lg bg-white font-mono text-center ${
                isValidStartWeek ? 'border-slate-300' : 'border-rose-400 bg-rose-50 text-rose-700'
              }`}
            />
            <button
              type="button"
              onClick={() => stepStartWeek(1)}
              disabled={!isValidStartWeek}
              title="下一周"
              className="px-2 py-1.5 border border-slate-300 rounded-lg bg-white hover:bg-slate-50 text-slate-600 cursor-pointer disabled:opacity-40"
            >
              &gt;
            </button>
            {formatWeekCodeRange(startWeek) && granularity === 'week' && (
              <span className="text-xs text-slate-600 bg-slate-100 px-2 py-1.5 rounded-lg tabular-nums whitespace-nowrap">
                {formatWeekCodeRange(startWeek)}
              </span>
            )}
            {granularity === 'month' && Array.isArray(demandData?.buckets) && demandData.buckets[0]?.weekCode && (
              <span className="text-xs text-indigo-700 bg-indigo-50 px-2 py-1.5 rounded-lg tabular-nums whitespace-nowrap">
                起月 {demandData.buckets[0].weekCode}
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
                <option value={16}>未来 16 周</option>
                <option value={24}>未来 24 周</option>
              </>
            ) : (
              <>
                <option value={3}>未来 3 个月</option>
                <option value={6}>未来 6 个月</option>
                <option value={12}>未来 12 个月</option>
              </>
            )}
          </select>

          <select
            value={lifecycle}
            onChange={(e) => setLifecycle(e.target.value as 'all' | 'formal' | 'presales')}
            className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
          >
            <option value="all">全部项目（含售前）</option>
            <option value="formal">仅正式项目</option>
            <option value="presales">仅售前项目</option>
          </select>

          <button
            onClick={handleRecalc}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>重算</span>
          </button>

          {exportMeta.supported && (
            <button
              onClick={handleExport}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-medium rounded-lg cursor-pointer whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{exportMeta.label}</span>
            </button>
          )}
        </div>
      </div>

      {supplyToast && (
        <div
          className={`p-3 rounded-xl border flex items-center justify-between text-xs ${
            supplyToast.type === 'err'
              ? 'bg-rose-50 border-rose-200 text-rose-700'
              : 'bg-emerald-50 border-emerald-200 text-emerald-800'
          }`}
        >
          <span>{supplyToast.text}</span>
          <button type="button" onClick={() => setSupplyToast(null)} className="underline cursor-pointer">
            关闭
          </button>
        </div>
      )}

      {/* 4 张汇总 KPI 卡（按当前视角自动切换 V1.7 供需口径 / 排班口径） */}
      {isV17Tab && demandData ? (() => {
        const unitLbl = granularity === 'month' ? '均月' : '均周';
        const otRowsKpi =
          tab === 'overtime'
            ? ((demandData.overtimeBySeries || []) as any[])
            : ((demandData.buckets || []) as any[]);
        const kpiOtStdHours =
          Math.round(
            otRowsKpi.reduce(
              (s: number, r: any) => s + Number(r.satOtStdHours || 0) + Number(r.sunOtStdHours || 0),
              0
            ) * 10
          ) / 10;
        const kpiHardGapHours =
          tab === 'overtime'
            ? Math.round(
                otRowsKpi.reduce((s: number, r: any) => s + Number(r.remainingHardGapHours || 0), 0) * 10
              ) / 10
            : v17Summary.totalHardGapHours;
        return (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
          <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="text-xs text-slate-500 whitespace-nowrap">规划期标准工时需求</span>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 font-medium whitespace-nowrap">
                核算工价口径
              </span>
            </div>
            <div className="text-2xl font-bold text-slate-900 mt-1 tabular-nums">
              {v17Summary.totalDemandHours}h
            </div>
            <div className="text-xs text-slate-500 mt-1 tabular-nums">
              {user.role === 'pm' ? '本人项目成本：' : '核算成本：'}
              <strong>{fmtMoney(v17Summary.totalDemandCost)}</strong> · {unitLbl} {v17Summary.avgDemandHeadcount} 人
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="text-xs text-slate-500 whitespace-nowrap" title="可用标准产能（含加班口径）">
                可用标准产能（含加班）
              </span>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 font-medium whitespace-nowrap">
                折算利用率
              </span>
            </div>
            <div className="text-2xl font-bold text-indigo-600 mt-1 tabular-nums">
              {v17Summary.totalEffectiveSupplyHours}h
            </div>
            <div className="text-xs text-slate-500 mt-1 tabular-nums">
              40h 基准：{v17Summary.totalNormalSupplyHours}h · {unitLbl} {v17Summary.avgSupplyHeadcount} 人
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="text-xs text-slate-500 whitespace-nowrap">供需错配周期</span>
              <span className="text-[10px] text-slate-400 whitespace-nowrap">&gt;+15% 紧张 · &lt;-20% 闲置</span>
            </div>
            <div className="text-2xl font-bold mt-1 tabular-nums flex items-baseline gap-2 whitespace-nowrap">
              <span className="text-rose-600">{v17Summary.tightCount} 紧张</span>
              <span className="text-slate-300 text-base">/</span>
              <span className="text-emerald-600">{v17Summary.idleCount} 闲置</span>
            </div>
            <div className="text-xs text-slate-400 mt-1">
              可在「AI 平衡与拖拽模拟」中错峰调谷
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="text-xs text-slate-500 whitespace-nowrap">周末加班参考 &amp; 硬缺口</span>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 font-medium whitespace-nowrap">
                {tab === 'overtime' ? '按周明细汇总' : 'HR 协同'}
              </span>
            </div>
            <div className="text-2xl font-bold text-amber-700 mt-1 tabular-nums">
              {tab === 'overtime' ? kpiOtStdHours : v17TotalOtStdHours}h
            </div>
            <div className="text-xs text-slate-500 mt-1 tabular-nums">
              超 56h/周 极限硬缺口：
              <strong className={kpiHardGapHours > 0 ? 'text-rose-600' : 'text-emerald-600'}>
                {kpiHardGapHours}h
              </strong>
            </div>
          </div>
        </div>
        );
      })() : (
        <div className="space-y-2">
          <div className="text-[11px] text-slate-500 px-1 flex flex-wrap items-center justify-between gap-2">
            <span>
              当前为 <strong>排班指引口径</strong>（仅统计未派工剩余需求与 40h 常规可派余额，与「需求趋势」标准产能口径不同）
            </span>
          </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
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
        </div>
      )}

      {/* 分组工作流导航栏 */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <div className="bg-white rounded-xl border border-slate-200 p-1.5 shadow-sm flex flex-wrap items-center gap-1">
          <span className="text-[10px] font-semibold text-slate-400 px-1.5 uppercase whitespace-nowrap">主计划核心</span>
          <button
            onClick={() => setTab('demand')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium cursor-pointer transition-colors whitespace-nowrap ${
              tab === 'demand'
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <BarChart3 className="w-3.5 h-3.5" />
            需求趋势与缺口看板
          </button>
          <button
            onClick={() => setTab('simulate')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium cursor-pointer transition-colors whitespace-nowrap ${
              tab === 'simulate'
                ? 'bg-violet-600 text-white shadow-sm'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5" />
            AI 平衡与拖拽模拟
          </button>
          <button
            onClick={() => setTab('adjustments')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium cursor-pointer transition-colors whitespace-nowrap ${
              tab === 'adjustments'
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <ClipboardList className="w-3.5 h-3.5" />
            计划调整单 ({adjustmentsList.length})
          </button>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-1.5 shadow-sm flex flex-wrap items-center gap-1">
          <span className="text-[10px] font-semibold text-slate-400 px-1.5 uppercase whitespace-nowrap">HR 协同</span>
          <button
            onClick={() => setTab('overtime')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium cursor-pointer transition-colors whitespace-nowrap ${
              tab === 'overtime'
                ? 'bg-amber-600 text-white shadow-sm'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            周末加班参考
          </button>
          <button
            onClick={() => setTab('supply')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium cursor-pointer transition-colors whitespace-nowrap ${
              tab === 'supply'
                ? 'bg-emerald-600 text-white shadow-sm'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <UserPlus className="w-3.5 h-3.5" />
            未来供给维护 ({supplyList.length})
          </button>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-1.5 shadow-sm flex flex-wrap items-center gap-1">
          <span className="text-[10px] font-semibold text-slate-400 px-1.5 uppercase whitespace-nowrap">排班与预警</span>
          <button
            onClick={() => setTab('matrix')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium cursor-pointer transition-colors whitespace-nowrap ${
              tab === 'matrix'
                ? 'bg-slate-800 text-white shadow-sm'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <Users className="w-3.5 h-3.5" />
            负荷矩阵
          </button>
          <button
            onClick={() => setTab('balance')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium cursor-pointer transition-colors whitespace-nowrap ${
              tab === 'balance'
                ? 'bg-slate-800 text-white shadow-sm'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            岗位平衡表
          </button>
          <button
            onClick={() => setTab('gaps')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium cursor-pointer transition-colors whitespace-nowrap ${
              tab === 'gaps'
                ? 'bg-rose-600 text-white shadow-sm'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <AlertTriangle className="w-3.5 h-3.5" />
            缺口预警 ({gaps.length})
          </button>
          <button
            onClick={() => setTab('trend')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium cursor-pointer transition-colors whitespace-nowrap ${
              tab === 'trend'
                ? 'bg-slate-800 text-white shadow-sm'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <TrendingUp className="w-3.5 h-3.5" />
            全年折线图
          </button>
        </div>
      </div>

      {pageError && (
        <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-rose-800 text-xs flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-medium">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{pageError}</span>
          </div>
          <button type="button" onClick={() => setPageError('')} className="underline cursor-pointer">
            关闭
          </button>
        </div>
      )}

      {loading && !data && !demandData ? (
        <div className="bg-white rounded-xl border border-slate-200 p-8 text-center text-sm text-slate-400">
          正在测算人力资源主计划...
        </div>
      ) : (
        <div className={`space-y-4 transition-opacity ${loading ? 'opacity-65 pointer-events-none' : ''}`}>
          {/* V1.7 共享维度筛选条（需求看板、模拟推演与周末加班联动） */}
          {(tab === 'demand' || tab === 'simulate' || tab === 'overtime') && demandData && (
            <div className="bg-white rounded-xl border border-slate-200 p-3.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-slate-500 font-medium">维度筛选：</span>
                <select
                  value={seriesFilter}
                  onChange={(e) => setSeriesFilter(e.target.value)}
                  className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                >
                  <option value="">全部四系列（100%全量）</option>
                  {ROLE_SERIES.map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
                <select
                  value={keyRoleFilter}
                  onChange={(e) => setKeyRoleFilter(e.target.value)}
                  className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                >
                  <option value="">全量岗位（含非关键）</option>
                  <option value="ALL_KEY">仅关键岗位合计</option>
                  {KEY_ROLE_TYPES.map((k) => (
                    <option key={k} value={k}>关键岗位：{k}</option>
                  ))}
                </select>
                <select
                  value={projectIdFilter}
                  onChange={(e) => setProjectIdFilter(e.target.value)}
                  className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white max-w-[220px]"
                >
                  <option value="">全部在研项目</option>
                  {(demandData.projectOptions || []).map((p: any) => (
                    <option key={p.id} value={p.id}>
                      {p.isPresales ? '[售前] ' : ''}{p.projectCode} · {p.name}
                    </option>
                  ))}
                </select>
                {(seriesFilter || keyRoleFilter || projectIdFilter) && (
                  <button
                    type="button"
                    onClick={() => {
                      setSeriesFilter('');
                      setKeyRoleFilter('');
                      setProjectIdFilter('');
                    }}
                    className="px-2 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 cursor-pointer"
                  >
                    清空筛选
                  </button>
                )}
              </div>
              <div className="text-[11px] text-slate-600 tabular-nums">
                四系列守恒：机械 <strong>{demandData.seriesVerification?.seriesTotals?.机械系列 ?? 0}h</strong> + 电气{' '}
                <strong>{demandData.seriesVerification?.seriesTotals?.电气系列 ?? 0}h</strong> + 软件{' '}
                <strong>{demandData.seriesVerification?.seriesTotals?.软件系列 ?? 0}h</strong> + 其他{' '}
                <strong>{demandData.seriesVerification?.seriesTotals?.其他系列 ?? 0}h</strong> ={' '}
                <strong className="text-indigo-700">{demandData.seriesVerification?.fourSeriesSum ?? 0}h</strong>
                <span className="ml-2 text-slate-400">
                  （关键岗位子集：{demandData.seriesVerification?.keyRoleTotalHours ?? 0}h）
                </span>
              </div>
            </div>
          )}
          {(tab === 'supply' || tab === 'adjustments') && (seriesFilter || keyRoleFilter || projectIdFilter) && (
            <div className="bg-indigo-50/70 border border-indigo-200 rounded-xl px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs text-indigo-800">
              <span>
                当前顶部 KPI 仍受维度筛选影响：
                {seriesFilter ? ` 系列=${seriesFilter}` : ''}
                {keyRoleFilter ? ` 关键岗位=${keyRoleFilter === 'ALL_KEY' ? '全部关键岗位' : keyRoleFilter}` : ''}
                {projectIdFilter ? ` 项目ID=${projectIdFilter}` : ''}
              </span>
              <button
                type="button"
                onClick={() => {
                  setSeriesFilter('');
                  setKeyRoleFilter('');
                  setProjectIdFilter('');
                }}
                className="px-2 py-0.5 rounded bg-white border border-indigo-300 hover:bg-indigo-100 cursor-pointer"
              >
                清空维度筛选
              </button>
            </div>
          )}
          {!isV17Tab && (
            <div className="bg-white rounded-xl border border-slate-200 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-slate-500 font-medium">岗位筛选：</span>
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
                {jobRole && (
                  <button
                    type="button"
                    onClick={() => setJobRole('')}
                    className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 cursor-pointer"
                  >
                    清空岗位
                  </button>
                )}
              </div>
              <span className="text-[11px] text-slate-400">
                当前显示 {buckets.length} 个周期
              </span>
            </div>
          )}

          {/* 阶段一核心视图：需求趋势与缺口看板 */}
          {tab === 'demand' && demandData && (
            <div className="space-y-4">
              <DemandSupplyDualAxisChart
                buckets={demandData.buckets || []}
                selectedWeek={drillBucket?.weekCode || null}
                onSelectBucket={(b) => setDrillBucket(b)}
              />

              <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
                <table className="w-full min-w-[920px] text-xs text-left">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-3 py-2.5">周期</th>
                      <th className="px-3 py-2.5 text-right">需求工时 / 人头</th>
                      <th className="px-3 py-2.5 text-right">40h基准供给</th>
                      <th className="px-3 py-2.5 text-right">基准缺口 / 缺口率</th>
                      <th className="px-3 py-2.5 text-center">状态 / 模式</th>
                      <th className="px-3 py-2.5 text-right">有效供给(含加班)</th>
                      <th className="px-3 py-2.5 text-right">周六加班(HR参考)</th>
                      <th className="px-3 py-2.5 text-right">周日加班(HR参考)</th>
                      <th className="px-3 py-2.5 text-right">剩余硬缺口</th>
                      <th className="px-3 py-2.5 text-right">阶段下钻</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 tabular-nums">
                    {(demandData.buckets || []).map((b: any) => (
                      <tr key={b.weekCode} className="hover:bg-slate-50/70">
                        <td className="px-3 py-2.5 font-mono font-semibold text-slate-800">{b.weekCode}</td>
                        <td className="px-3 py-2.5 text-right">
                          <span className="font-semibold text-indigo-700">{b.demandHours}h</span>
                          <span className="text-slate-400 ml-1">({b.demandHeadcount}人)</span>
                        </td>
                        <td className="px-3 py-2.5 text-right text-slate-700">{b.normalSupplyHours}h</td>
                        <td className="px-3 py-2.5 text-right">
                          <span className={b.normalGapHours > 0 ? 'text-rose-600 font-semibold' : 'text-emerald-700'}>
                            {b.normalGapHours > 0 ? `+${b.normalGapHours}` : b.normalGapHours}h
                          </span>
                          <span className="text-slate-400 ml-1">({(Number(b.normalGapRate || 0) * 100).toFixed(1)}%)</span>
                        </td>
                        <td className="px-3 py-2.5 text-center">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                              b.tensionStatus === '紧张'
                                ? 'bg-rose-100 text-rose-700'
                                : b.tensionStatus === '闲置'
                                ? 'bg-emerald-100 text-emerald-700'
                                : 'bg-slate-100 text-slate-700'
                            }`}
                          >
                            {b.tensionStatus} · {b.overtimeMode}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 text-right font-medium text-slate-900">
                          {b.effectiveSupplyHours}h <span className="text-slate-400">({b.supplyHeadcount}人)</span>
                        </td>
                        <td className="px-3 py-2.5 text-right text-amber-700">
                          {b.satOtStdHours > 0 ? `${b.satOtStdHours}h / ${b.satOtHeadcount}人` : '-'}
                        </td>
                        <td className="px-3 py-2.5 text-right text-rose-700">
                          {b.sunOtStdHours > 0 ? `${b.sunOtStdHours}h / ${b.sunOtHeadcount}人` : '-'}
                        </td>
                        <td className="px-3 py-2.5 text-right font-semibold text-rose-600">
                          {b.remainingHardGapHours > 0 ? `${b.remainingHardGapHours}h` : '0h'}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <button
                            type="button"
                            onClick={() => setDrillBucket(b)}
                            className="px-2 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded cursor-pointer"
                          >
                            阶段明细 ({(b.drilldownStages || []).length})
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* 周末加班参考 (HR) 页签 */}
          {tab === 'overtime' && demandData && (
            <div className="space-y-4">
              <div className="bg-white rounded-xl border border-slate-200 p-3.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-slate-500 font-medium">统计维度：</span>
                  <button
                    type="button"
                    onClick={() => setOtGroupBy('series')}
                    className={`px-3 py-1.5 rounded-lg cursor-pointer ${
                      otGroupBy === 'series' ? 'bg-indigo-600 text-white font-semibold' : 'bg-slate-100 text-slate-700'
                    }`}
                  >
                    按四系列汇总
                  </button>
                  <button
                    type="button"
                    onClick={() => setOtGroupBy('role')}
                    className={`px-3 py-1.5 rounded-lg cursor-pointer ${
                      otGroupBy === 'role' ? 'bg-indigo-600 text-white font-semibold' : 'bg-slate-100 text-slate-700'
                    }`}
                  >
                    按岗位细分
                  </button>
                  <label className="ml-2 inline-flex items-center gap-1.5 cursor-pointer text-slate-700">
                    <input
                      type="checkbox"
                      checked={otOnlyNeed}
                      onChange={(e) => setOtOnlyNeed(e.target.checked)}
                    />
                    <span>仅显示需加班 / 紧张周</span>
                  </label>
                </div>
                <span className="text-slate-500">
                  注：紧张周（缺口率 &gt; +15%）先启用周六 48h/周，仍不足再叠加周日 56h/周；不紧张周加班为 0
                </span>
              </div>

              {(() => {
                const rawList = otGroupBy === 'series' ? demandData.overtimeBySeries || [] : demandData.overtimeByRole || [];
                const rows = otOnlyNeed
                  ? rawList.filter((r: any) => r.tensionStatus === '紧张' || r.satOtStdHours > 0 || r.sunOtStdHours > 0)
                  : rawList;
                const sumSatHead = rows.reduce((s: number, r: any) => s + Number(r.satOtHeadcount || 0), 0);
                const sumSatBase = rows.reduce((s: number, r: any) => s + Number(r.satOtBaseHours || 0), 0);
                const sumSunHead = rows.reduce((s: number, r: any) => s + Number(r.sunOtHeadcount || 0), 0);
                const sumSunBase = rows.reduce((s: number, r: any) => s + Number(r.sunOtBaseHours || 0), 0);
                return (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                      <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
                        <div className="text-amber-800">规划期周六加班参考合计</div>
                        <div className="text-xl font-bold text-amber-900 mt-1 tabular-nums">
                          {sumSatHead} 人次 · {sumSatBase}h 考勤工时
                        </div>
                      </div>
                      <div className="bg-rose-50 border border-rose-200 rounded-xl p-4">
                        <div className="text-rose-800">规划期周日加班参考合计</div>
                        <div className="text-xl font-bold text-rose-900 mt-1 tabular-nums">
                          {sumSunHead} 人次 · {sumSunBase}h 考勤工时
                        </div>
                      </div>
                      <div className="bg-white border border-slate-200 rounded-xl p-4">
                        <div className="text-slate-600">当前筛选命中条目</div>
                        <div className="text-xl font-bold text-slate-900 mt-1 tabular-nums">{rows.length} 条</div>
                      </div>
                    </div>

                    <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
                      <table className="w-full min-w-[880px] text-xs text-left">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                          <tr>
                            <th className="px-3 py-2.5">ISO 周次</th>
                            <th className="px-3 py-2.5">{otGroupBy === 'series' ? '岗位系列' : '岗位名称'}</th>
                            <th className="px-3 py-2.5 text-right">需求标准工时</th>
                            <th className="px-3 py-2.5 text-right">40h基准供给</th>
                            <th className="px-3 py-2.5 text-right">基准缺口率</th>
                            <th className="px-3 py-2.5 text-center">状态</th>
                            <th className="px-3 py-2.5 text-right">周六(标准h / 人次 / 考勤h)</th>
                            <th className="px-3 py-2.5 text-right">周日(标准h / 人次 / 考勤h)</th>
                            <th className="px-3 py-2.5 text-right">加班后硬缺口</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 tabular-nums">
                          {rows.length === 0 ? (
                            <tr>
                              <td colSpan={9} className="px-4 py-8 text-center text-slate-400">
                                当前规划周期内暂无需要周末加班的紧张周
                              </td>
                            </tr>
                          ) : (
                            rows.map((r: any, idx: number) => (
                              <tr key={`${r.weekCode}-${r.category}-${idx}`} className="hover:bg-slate-50/70">
                                <td className="px-3 py-2.5 font-mono font-semibold text-slate-800">{r.weekCode}</td>
                                <td className="px-3 py-2.5 font-medium text-slate-900">{r.category}</td>
                                <td className="px-3 py-2.5 text-right text-indigo-700 font-semibold">{r.demandHours}h</td>
                                <td className="px-3 py-2.5 text-right">{r.normalSupplyHours}h</td>
                                <td className="px-3 py-2.5 text-right">
                                  {(Number(r.normalGapRate || 0) * 100).toFixed(1)}%
                                </td>
                                <td className="px-3 py-2.5 text-center">
                                  <span
                                    className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                                      r.tensionStatus === '紧张'
                                        ? 'bg-rose-100 text-rose-700'
                                        : r.tensionStatus === '闲置'
                                        ? 'bg-emerald-100 text-emerald-700'
                                        : 'bg-slate-100 text-slate-700'
                                    }`}
                                  >
                                    {r.tensionStatus}
                                  </span>
                                </td>
                                <td className="px-3 py-2.5 text-right text-amber-800 font-medium">
                                  {r.satOtStdHours > 0
                                    ? `${r.satOtStdHours}h / ${r.satOtHeadcount}人 / ${r.satOtBaseHours}h`
                                    : '-'}
                                </td>
                                <td className="px-3 py-2.5 text-right text-rose-700 font-medium">
                                  {r.sunOtStdHours > 0
                                    ? `${r.sunOtStdHours}h / ${r.sunOtHeadcount}人 / ${r.sunOtBaseHours}h`
                                    : '-'}
                                </td>
                                <td className="px-3 py-2.5 text-right font-semibold text-rose-600">
                                  {r.remainingHardGapHours > 0 ? `${r.remainingHardGapHours}h` : '0h'}
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  </>
                );
              })()}
            </div>
          )}

          {/* 未来供给维护 (HR) 页签 */}
          {tab === 'supply' && (
            <div className="space-y-5 text-xs">
              {!canEditSupply && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900">
                  当前角色为只读视图：未来供给变动由 HR、资源调度岗或系统管理员维护。
                </div>
              )}

              {/* 短期（未来4周按周/人） */}
              <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    短期未来供给维护（未来 4 周 · 按周 / 人精细维护）
                  </h3>
                  <p className="text-slate-500 mt-0.5">
                    用于提前登记未来 4 周的请假、调出或新入职占位；同一人员同一周的请假会自动与周额度表取较大值去重，绝不重复扣减。
                  </p>
                </div>

                {canEditSupply && (
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (supplySaving) return;
                      setSupplySaving(true);
                      setSupplyToast(null);
                      try {
                        await apiFetch('/api/future-supply', {
                          method: 'POST',
                          body: JSON.stringify({
                            scopeType: 'week_person',
                            periodKey: shortForm.periodKey,
                            changeType: shortForm.changeType,
                            engineerId: shortForm.changeType !== '新入职' && shortForm.engineerId ? Number(shortForm.engineerId) : undefined,
                            personName: shortForm.changeType === '新入职' ? shortForm.personName : undefined,
                            jobRole: shortForm.jobRole,
                            expLevel: shortForm.expLevel,
                            deltaHeadcount: 1,
                            deltaBaseHours:
                              shortForm.changeType === '请假'
                                ? Number(shortForm.deltaBaseHours || 0)
                                : 40,
                            notes: shortForm.notes,
                          }),
                        });
                        setSupplyToast({ type: 'ok', text: '短期未来供给变动已保存，趋势看板实时刷新！' });
                        setShortForm((prev) => ({ ...prev, personName: '', notes: '' }));
                        await Promise.all([loadSupplyAndEngineers(), load()]);
                      } catch (err: any) {
                        setSupplyToast({ type: 'err', text: err?.message || '保存失败' });
                      } finally {
                        setSupplySaving(false);
                      }
                    }}
                    className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-7 gap-2 bg-slate-50 p-3 rounded-xl border border-slate-200"
                  >
                    <input
                      required
                      value={shortForm.periodKey}
                      onChange={(e) => setShortForm({ ...shortForm, periodKey: e.target.value })}
                      placeholder="周次如 2026-W51"
                      className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white font-mono"
                    />
                    <select
                      value={shortForm.changeType}
                      onChange={(e) => {
                        const nextType = e.target.value;
                        setShortForm({
                          ...shortForm,
                          changeType: nextType,
                          deltaBaseHours: nextType === '请假' ? 8 : 40,
                        });
                      }}
                      className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                    >
                      <option value="请假">请假</option>
                      <option value="调出">调出</option>
                      <option value="新入职">新入职</option>
                    </select>
                    {shortForm.changeType === '新入职' ? (
                      <>
                        <input
                          required
                          value={shortForm.personName}
                          onChange={(e) => setShortForm({ ...shortForm, personName: e.target.value })}
                          placeholder="待入职姓名/编号 *"
                          className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                        />
                        <select
                          value={shortForm.jobRole}
                          onChange={(e) => setShortForm({ ...shortForm, jobRole: e.target.value })}
                          className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                        >
                          {JOB_ROLES.map((r) => (
                            <option key={r} value={r}>{r}</option>
                          ))}
                        </select>
                        <select
                          value={shortForm.expLevel}
                          onChange={(e) => setShortForm({ ...shortForm, expLevel: e.target.value })}
                          className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                        >
                          {EXP_LEVELS.map((l) => (
                            <option key={l} value={l}>{l}</option>
                          ))}
                        </select>
                      </>
                    ) : (
                      <select
                        required
                        value={shortForm.engineerId}
                        onChange={(e) => setShortForm({ ...shortForm, engineerId: e.target.value })}
                        className="sm:col-span-2 lg:col-span-2 px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                      >
                        <option value="">选择在职工程师...</option>
                        {engineers
                          .filter((eng) => Number(eng.is_active ?? 1) === 1)
                          .map((eng) => (
                            <option key={eng.id} value={eng.id}>
                              {eng.name} ({eng.job_role}/{eng.exp_level})
                            </option>
                          ))}
                      </select>
                    )}
                    {shortForm.changeType === '请假' && (
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min={1}
                          max={40}
                          value={shortForm.deltaBaseHours}
                          onChange={(e) => setShortForm({ ...shortForm, deltaBaseHours: Number(e.target.value) })}
                          placeholder="请假小时"
                          className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                        />
                        <span className="text-slate-500 shrink-0">h</span>
                      </div>
                    )}
                    <input
                      value={shortForm.notes}
                      onChange={(e) => setShortForm({ ...shortForm, notes: e.target.value })}
                      placeholder="备注说明（选填）"
                      className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                    />
                    <button
                      type="submit"
                      disabled={supplySaving}
                      className={`px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-medium rounded-lg cursor-pointer whitespace-nowrap ${
                        shortForm.changeType === '调出' ? 'lg:col-span-2' : ''
                      }`}
                    >
                      {supplySaving ? '保存中...' : '+ 添加短期变动'}
                    </button>
                  </form>
                )}

                <div className="overflow-x-auto border border-slate-200 rounded-lg">
                  <table className="w-full text-left">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="px-3 py-2">周次</th>
                        <th className="px-3 py-2">类型</th>
                        <th className="px-3 py-2">人员 / 占位</th>
                        <th className="px-3 py-2">系列 / 岗位 / 职级</th>
                        <th className="px-3 py-2 text-right">基准工时</th>
                        <th className="px-3 py-2">备注</th>
                        {canEditSupply && <th className="px-3 py-2 text-right">操作</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {supplyList.filter((x) => x.scope_type === 'week_person').length === 0 ? (
                        <tr>
                          <td colSpan={canEditSupply ? 7 : 6} className="px-4 py-6 text-center text-slate-400">
                            暂无短期未来供给变动记录
                          </td>
                        </tr>
                      ) : supplyList.filter((x) => x.scope_type === 'week_person').map((x) => (
                        <tr key={x.id}>
                          <td className="px-3 py-2 font-mono">{x.period_key}</td>
                          <td className="px-3 py-2">{x.change_type}</td>
                          <td className="px-3 py-2 font-medium">{x.engineer_name || x.person_name}</td>
                          <td className="px-3 py-2">
                            {x.series} · {x.job_role} ({x.exp_level})
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">{x.delta_base_hours}h</td>
                          <td className="px-3 py-2 text-slate-500">{x.notes || '-'}</td>
                          {canEditSupply && (
                            <td className="px-3 py-2 text-right">
                                <button
                                  type="button"
                                  disabled={deletingKey === `fs-${x.id}`}
                                  onClick={() => {
                                    setDialogConfig({
                                      title: '确认删除未来供给变动记录',
                                      description: '删除后该周/月的未来人力供给增减将立即失效并重新测算主计划。',
                                      confirmText: '确认删除',
                                      tone: 'rose',
                                      onConfirm: async () => {
                                        setDeletingKey(`fs-${x.id}`);
                                        try {
                                          await apiFetch(`/api/future-supply/${x.id}`, { method: 'DELETE' });
                                          await Promise.all([loadSupplyAndEngineers(), load()]);
                                          setSupplyToast({ type: 'ok', text: '已删除未来供给变动记录' });
                                        } catch (err: any) {
                                          setSupplyToast({ type: 'err', text: err?.message || '删除未来供给变动失败' });
                                          throw err;
                                        } finally {
                                          setDeletingKey('');
                                        }
                                      },
                                    });
                                  }}
                                  className="text-rose-600 hover:underline disabled:opacity-50 inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <Trash2 className="w-3 h-3" /> 删除
                                </button>
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* 中长期（次月至年底按月/岗位职级） */}
              <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    中长期未来供给维护（次月至年底 · 按月 / 岗位职级）
                  </h3>
                  <p className="text-slate-500 mt-0.5">
                    用于按月规划编制增员或减员，主计划将按每月对应周的工作日比例折算至标准产能。
                  </p>
                </div>

                {canEditSupply && (
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (supplySaving) return;
                      setSupplySaving(true);
                      setSupplyToast(null);
                      try {
                        await apiFetch('/api/future-supply', {
                          method: 'POST',
                          body: JSON.stringify({
                            scopeType: 'month_role',
                            periodKey: longForm.periodKey,
                            changeType: longForm.changeType,
                            jobRole: longForm.jobRole,
                            expLevel: longForm.expLevel,
                            deltaHeadcount: Number(longForm.deltaHeadcount || 1),
                            deltaBaseHours: 0,
                            notes: longForm.notes,
                          }),
                        });
                        setSupplyToast({ type: 'ok', text: '中长期供给计划已保存，趋势看板实时刷新！' });
                        setLongForm((prev) => ({ ...prev, notes: '' }));
                        await Promise.all([loadSupplyAndEngineers(), load()]);
                      } catch (err: any) {
                        setSupplyToast({ type: 'err', text: err?.message || '保存失败' });
                      } finally {
                        setSupplySaving(false);
                      }
                    }}
                    className="grid grid-cols-1 sm:grid-cols-4 lg:grid-cols-7 gap-2 bg-slate-50 p-3 rounded-xl border border-slate-200"
                  >
                    <input
                      type="month"
                      required
                      value={longForm.periodKey}
                      onChange={(e) => setLongForm({ ...longForm, periodKey: e.target.value })}
                      className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                    />
                    <select
                      value={longForm.changeType}
                      onChange={(e) => setLongForm({ ...longForm, changeType: e.target.value })}
                      className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                    >
                      <option value="增员">增员</option>
                      <option value="减员">减员</option>
                    </select>
                    <select
                      value={longForm.jobRole}
                      onChange={(e) => setLongForm({ ...longForm, jobRole: e.target.value })}
                      className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                    >
                      {JOB_ROLES.map((r) => (
                        <option key={r} value={r}>{r}</option>
                      ))}
                    </select>
                    <select
                      value={longForm.expLevel}
                      onChange={(e) => setLongForm({ ...longForm, expLevel: e.target.value })}
                      className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                    >
                      {EXP_LEVELS.map((l) => (
                        <option key={l} value={l}>{l}</option>
                      ))}
                    </select>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={0.5}
                        step={0.5}
                        value={longForm.deltaHeadcount}
                        onChange={(e) => setLongForm({ ...longForm, deltaHeadcount: Number(e.target.value) })}
                        placeholder="人数"
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                      />
                      <span className="text-slate-500 shrink-0">人</span>
                    </div>
                    <input
                      value={longForm.notes}
                      onChange={(e) => setLongForm({ ...longForm, notes: e.target.value })}
                      placeholder="备注说明（选填）"
                      className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                    />
                    <button
                      type="submit"
                      disabled={supplySaving}
                      className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-medium rounded-lg cursor-pointer whitespace-nowrap"
                    >
                      {supplySaving ? '保存中...' : '+ 添加月度规划'}
                    </button>
                  </form>
                )}

                <div className="overflow-x-auto border border-slate-200 rounded-lg">
                  <table className="w-full text-left">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="px-3 py-2">月份</th>
                        <th className="px-3 py-2">类型</th>
                        <th className="px-3 py-2">系列 / 岗位 / 职级</th>
                        <th className="px-3 py-2 text-right">增减人数</th>
                        <th className="px-3 py-2">备注</th>
                        {canEditSupply && <th className="px-3 py-2 text-right">操作</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {supplyList.filter((x) => x.scope_type === 'month_role').length === 0 ? (
                        <tr>
                          <td colSpan={canEditSupply ? 6 : 5} className="px-4 py-6 text-center text-slate-400">
                            暂无中长期月度供给规划记录
                          </td>
                        </tr>
                      ) : supplyList.filter((x) => x.scope_type === 'month_role').map((x) => (
                        <tr key={x.id}>
                          <td className="px-3 py-2 font-mono">{x.period_key}</td>
                          <td className="px-3 py-2">{x.change_type}</td>
                          <td className="px-3 py-2">
                            {x.series} · {x.job_role} ({x.exp_level})
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">{x.delta_headcount} 人</td>
                          <td className="px-3 py-2 text-slate-500">{x.notes || '-'}</td>
                          {canEditSupply && (
                            <td className="px-3 py-2 text-right">
                                <button
                                  type="button"
                                  disabled={deletingKey === `fs-${x.id}`}
                                  onClick={() => {
                                    setDialogConfig({
                                      title: '确认删除未来供给变动记录',
                                      description: '删除后该周/月的未来人力供给增减将立即失效并重新测算主计划。',
                                      confirmText: '确认删除',
                                      tone: 'rose',
                                      onConfirm: async () => {
                                        setDeletingKey(`fs-${x.id}`);
                                        try {
                                          await apiFetch(`/api/future-supply/${x.id}`, { method: 'DELETE' });
                                          await Promise.all([loadSupplyAndEngineers(), load()]);
                                          setSupplyToast({ type: 'ok', text: '已删除未来供给变动记录' });
                                        } catch (err: any) {
                                          setSupplyToast({ type: 'err', text: err?.message || '删除未来供给变动失败' });
                                          throw err;
                                        } finally {
                                          setDeletingKey('');
                                        }
                                      },
                                    });
                                  }}
                                  className="text-rose-600 hover:underline disabled:opacity-50 inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <Trash2 className="w-3 h-3" /> 删除
                                </button>
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* 视图 1：工程师排班负荷矩阵 */}
          {tab === 'matrix' && (
            <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-auto max-h-[65vh]">
              <table className="w-full min-w-[680px] text-xs text-left border-separate border-spacing-0">
                <thead className="bg-slate-50 text-slate-600 sticky top-0 z-20">
                  <tr>
                    <th className="px-3 py-3 min-w-[205px] sticky left-0 bg-slate-50 z-30 border-b border-r border-slate-200 whitespace-nowrap">
                      工程师 / 属性 / 岗位职级
                    </th>
                    {buckets.map((b) => (
                      <th key={b} className="px-3 py-3 min-w-[200px] bg-slate-50 border-b border-slate-200 whitespace-nowrap">
                        {b}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {engineerMatrix.length === 0 ? (
                    <tr>
                      <td colSpan={Math.max(1, buckets.length + 1)} className="px-4 py-8 text-center text-slate-400 bg-white">
                        当前筛选条件下暂无在岗工程师负荷数据
                      </td>
                    </tr>
                  ) : engineerMatrix.map((eng) => (
                    <tr key={eng.engineerId} className="group align-top hover:bg-slate-50">
                      <td className="px-3 py-3 sticky left-0 bg-white group-hover:bg-slate-50 z-10 border-b border-r border-slate-200">
                        <div className="flex items-center gap-1.5 whitespace-nowrap">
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
                        <div className="text-[11px] text-slate-500 mt-0.5 whitespace-nowrap">
                          {eng.jobRole} · {eng.expLevel} · {eng.status}
                        </div>
                        {eng.homeBusiness && (
                          <div className="text-[10px] text-slate-400 whitespace-nowrap">{eng.homeBusiness}</div>
                        )}
                      </td>

                      {buckets.map((b) => {
                        const cell = eng.cells[b];
                        if (!cell) return <td key={b} className="px-3 py-3 border-b border-slate-100">-</td>;
                        const pct = Math.min(100, Math.round((cell.totalLoadRate || 0) * 100));
                        return (
                          <td key={b} className="px-3 py-3 space-y-1.5 border-b border-slate-100">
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
                                  className={`text-[11px] px-1.5 py-0.5 rounded flex justify-between gap-1 ${
                                    ep.isPresales ? 'bg-amber-50 text-amber-800 border border-amber-200' : 'bg-slate-100 text-slate-700'
                                  }`}
                                >
                                  <span className="truncate" title={ep.projectName}>
                                    {ep.isPresales ? '[售前] ' : ''}
                                    {ep.projectName}
                                  </span>
                                  <span className="shrink-0 font-mono">{ep.hours}h</span>
                                </div>
                              ))}
                              {cell.plannedAllocations.map((pa: any) => (
                                <div
                                  key={`pl-${pa.projectCode}`}
                                  className={`text-[11px] px-1.5 py-0.5 rounded border flex justify-between gap-1 ${
                                    pa.isPresales
                                      ? 'bg-amber-50 text-amber-900 border-amber-300'
                                      : 'bg-indigo-50 text-indigo-800 border-indigo-200'
                                  }`}
                                >
                                  <span className="truncate">
                                    {pa.isUrgent && '🔥 '}
                                    {pa.isPresales ? '[售前] ' : ''}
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

          {/* 视图 2：岗位/职级供需平衡热力表 */}
          {tab === 'balance' && (
            <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-auto max-h-[65vh]">
              <table className="w-full min-w-[680px] text-xs text-left border-separate border-spacing-0">
                <thead className="bg-slate-50 text-slate-600 sticky top-0 z-20">
                  <tr>
                    <th className="px-4 py-3 min-w-[185px] sticky left-0 bg-slate-50 z-30 border-b border-r border-slate-200 whitespace-nowrap">
                      岗位 × 职级
                    </th>
                    {buckets.map((b) => (
                      <th key={b} className="px-4 py-3 min-w-[165px] bg-slate-50 border-b border-slate-200 whitespace-nowrap">
                        {b}（需 / 剩余产能 / 净余量）
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {roleBalanceMatrix.length === 0 ? (
                    <tr>
                      <td colSpan={Math.max(1, buckets.length + 1)} className="px-4 py-8 text-center text-slate-400 bg-white">
                        当前筛选条件下暂无岗位供需平衡数据
                      </td>
                    </tr>
                  ) : roleBalanceMatrix.map((row) => (
                    <tr key={`${row.jobRole}-${row.expLevel}`} className="group hover:bg-slate-50">
                      <td className="px-4 py-3 font-medium text-slate-900 sticky left-0 bg-white group-hover:bg-slate-50 z-10 border-b border-r border-slate-200 whitespace-nowrap">
                        {row.jobRole} ·{' '}
                        <span className="text-slate-500 font-normal">{row.expLevel}</span>
                      </td>
                      {buckets.map((b) => {
                        const c = row.cells?.[b] || { demandHours: 0, capacityHours: 0, netHours: 0, loadRate: 0 };
                        const colorCls =
                          c.netHours < 0
                            ? 'bg-rose-50 text-rose-800 border-rose-200'
                            : c.loadRate >= 0.85
                              ? 'bg-amber-50 text-amber-800 border-amber-200'
                              : 'bg-emerald-50 text-emerald-800 border-emerald-200';
                        return (
                          <td key={b} className="px-4 py-2.5 border-b border-slate-100">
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
                      <th className="px-4 py-3">缺口岗位 / 职级</th>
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
                        <td className="px-4 py-3 font-medium text-slate-900 min-w-[180px]">
                          {g.isUrgent && (
                            <span className="mr-1.5 px-1.5 py-0.5 text-[10px] bg-rose-100 text-rose-700 rounded whitespace-nowrap">
                              {g.isPresales ? '售前节点紧急' : 'D3紧急'}
                            </span>
                          )}
                          {g.isPresales && (
                            <span className="mr-1.5 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-semibold whitespace-nowrap">
                              售前
                            </span>
                          )}
                          {g.projectName}
                        </td>
                        <td className="px-4 py-3 tabular-nums whitespace-nowrap">{g.planD3Date}</td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          {g.jobRole} · {g.expLevel}
                        </td>
                        <td className="px-4 py-3 font-bold text-rose-600 tabular-nums whitespace-nowrap">
                          {g.gapHours}h
                        </td>
                        <td className="px-4 py-3 text-slate-700">{g.suggestion}</td>
                        {(user.role === 'admin' || user.role === 'dispatcher' || user.role === 'pm') && (
                          <td className="px-4 py-3 text-right whitespace-nowrap">
                            <button
                              onClick={() => onNavigate?.('dispatch')}
                              className="inline-flex items-center gap-1 px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded-md font-medium cursor-pointer whitespace-nowrap"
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
                    {[new Date().getFullYear() - 1, new Date().getFullYear(), new Date().getFullYear() + 1, new Date().getFullYear() + 2].map((y) => (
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
                    <option value="all_senior">高职级：高级工程师 + 资深工程师</option>
                    <option value="高级工程师">高职级：仅高级工程师</option>
                    <option value="资深工程师">高职级：仅资深工程师</option>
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

              {trendLoading ? (
                <div className="bg-white rounded-xl border border-slate-200 p-8 text-center text-sm text-slate-400">
                  正在加载全年趋势折线图...
                </div>
              ) : !trendData ? (
                <div className="bg-white rounded-xl border border-slate-200 p-8 text-center space-y-3">
                  <div className="text-sm text-slate-500">
                    {pageError || '全年趋势折线图加载失败或暂无数据'}
                  </div>
                  <button
                    type="button"
                    onClick={() => void loadTrend()}
                    className="px-4 py-1.5 text-xs font-medium bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg cursor-pointer"
                  >
                    重新加载
                  </button>
                </div>
              ) : (
                <>
                  <TrendLineChart
                    title={`全级别岗位：${
                      trendPeriod === 'year' ? `${trendYear - 1}–${trendYear + 1}` : trendYear
                    } 年人力需求 vs 实际投入折线图`}
                    subtitle={`汇总口径：总需求 ${trendData.summary.totalDemand}h · 总实际 ${trendData.summary.totalActual}h · 总派工 ${trendData.summary.totalDispatched}h`}
                    points={trendData.points}
                  />

                  <TrendLineChart
                    title={`高级别岗位（${
                      seniorFilter === 'all_senior' ? '高级工程师 + 资深工程师' : seniorFilter
                    }）：${
                      trendPeriod === 'year' ? `${trendYear - 1}–${trendYear + 1}` : trendYear
                    } 年人力需求 vs 实际投入折线图`}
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

          {/* 阶段二：AI 平衡建议、图上拖拽模拟与多方案草稿 */}
          {tab === 'simulate' && (
            <div className="space-y-4 text-xs">
              <div className="bg-white rounded-xl border border-slate-200 p-4 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={simBusy}
                    onClick={handleGenerateAiAdvice}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-violet-600 hover:bg-violet-700 disabled:opacity-50 text-white font-medium rounded-lg cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    {simBusy ? '正在推演...' : '一键生成 AI 平衡建议'}
                  </button>
                  {canSaveScenario && (
                    <button
                      type="button"
                      disabled={simBusy || !simData}
                      onClick={() => {
                        setModalError('');
                        setScenarioNameInput(`平衡方案_${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`);
                        setShowSaveScenario(true);
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 font-medium rounded-lg cursor-pointer"
                    >
                      <Save className="w-3.5 h-3.5" /> 临时存盘草稿 ({scenarios.length})
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={simBusy}
                    onClick={() => {
                      setSimExplanation('');
                      setSimSupplementary([]);
                      setSimNotice('');
                      setActiveScenarioId(null);
                      setActiveAdviceId('');
                      prevKnownStageIdsRef.current = new Set();
                      prevKnownStatusProjIdsRef.current = new Set();
                      setSelectedSimStageIds([]);
                      setSelectedSimStatusProjIds([]);
                      void runSimulation([], '手工拖拽', []);
                    }}
                    className="inline-flex items-center gap-1 px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" /> 重置模拟
                  </button>
                  {granularity === 'month' && (
                    <span className="px-2 py-1 rounded-lg bg-indigo-50 border border-indigo-200 text-indigo-700 text-[11px]">
                      模拟推演固定按周执行（8 周）
                    </span>
                  )}
                </div>

                {canApplyMasterPlan ? (
                  <button
                    type="button"
                    disabled={checkedTotalCount === 0 || simBusy}
                    onClick={() => {
                      const stageSourceList = activeScenarioId ? simProposalItems : checkedStageItems;
                      const statusSourceList = activeScenarioId ? simProposalStatus : checkedStatusItems;
                      const items = stageSourceList.map((it: any) => {
                        const isChecked = checkedStageSet.has(Number(it.stageId));
                        return {
                          projectId: it.projectId,
                          projectName: it.projectName,
                          stageId: it.stageId,
                          stageName: it.stageName,
                          beforeStartDate: it.beforeStartDate,
                          beforeEndDate: it.beforeEndDate,
                          afterStartDate: it.afterStartDate,
                          afterEndDate: it.afterEndDate,
                          origAfterStartDate: it.afterStartDate,
                          origAfterEndDate: it.afterEndDate,
                          deltaWeeks: it.deltaWeeks,
                          decision: isChecked ? ('采纳' as const) : ('驳回' as const),
                          reason: isChecked
                            ? simSourceType === 'AI建议'
                              ? '采纳 AI 错峰平衡建议'
                              : '采纳模拟拖拽调整'
                            : '手动取消勾选驳回',
                        };
                      });
                      const stItems = statusSourceList.map((sc: any) => {
                        const isChecked = checkedStatusSet.has(Number(sc.projectId));
                        return {
                          projectId: sc.projectId,
                          projectName: sc.projectName,
                          beforeStatus: sc.beforeStatus,
                          targetStatus: sc.afterStatus,
                          decision: isChecked ? ('采纳' as const) : ('驳回' as const),
                          reason: isChecked
                            ? `主计划全局平衡：项目${sc.afterStatus}`
                            : '手动取消勾选驳回',
                        };
                      });
                      setApplyDecisions(items);
                      setApplyStatusDecisions(stItems);
                      setModalError('');
                      setShowApplyModal(true);
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white font-medium rounded-lg cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" /> 确认并回写主计划 (已选 {checkedTotalCount}/{totalPendingCount} 项)
                  </button>
                ) : (
                  <span className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 px-2.5 py-1.5 rounded-lg">
                    {user.role === 'hr'
                      ? '当前为只读推演视图（不可存盘草稿），正式回写需由管理员或资源调度岗执行'
                      : '模拟与草稿仅限推演，正式回写主计划需由管理员或资源调度岗执行'}
                  </span>
                )}
              </div>

              {simError && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-rose-800 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-medium">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>{simError}</span>
                  </div>
                  <button type="button" onClick={() => setSimError('')} className="underline cursor-pointer">
                    关闭
                  </button>
                </div>
              )}
              {simNotice && (
                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 flex items-center justify-between gap-2">
                  <span>{simNotice}</span>
                  <button type="button" onClick={() => setSimNotice('')} className="underline cursor-pointer">
                    关闭
                  </button>
                </div>
              )}

              {/* 待回写阶段与项目状态调整标签栏（支持勾选筛选、批量全选/反选与单项快速撤销） */}
              {totalPendingCount > 0 && simData && (
                <div className="bg-indigo-50/70 border border-indigo-200 rounded-xl px-3.5 py-2.5 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-indigo-950">
                      当前待回写调整（已选 {checkedTotalCount} / 共 {totalPendingCount} 项）：
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <button
                        type="button"
                        disabled={simBusy || checkedTotalCount === totalPendingCount}
                        onClick={() => {
                          setSelectedSimStageIds(simProposalItems.map((it: any) => Number(it.stageId)));
                          setSelectedSimStatusProjIds(simProposalStatus.map((sc: any) => Number(sc.projectId)));
                        }}
                        className="px-2 py-0.5 rounded border border-indigo-300 bg-white text-indigo-700 hover:bg-indigo-100 disabled:opacity-40 cursor-pointer"
                      >
                        全选
                      </button>
                      <button
                        type="button"
                        disabled={simBusy}
                        onClick={() => {
                          setSelectedSimStageIds(
                            simProposalItems
                              .map((it: any) => Number(it.stageId))
                              .filter((id) => !checkedStageSet.has(id))
                          );
                          setSelectedSimStatusProjIds(
                            simProposalStatus
                              .map((sc: any) => Number(sc.projectId))
                              .filter((id) => !checkedStatusSet.has(id))
                          );
                        }}
                        className="px-2 py-0.5 rounded border border-indigo-300 bg-white text-indigo-700 hover:bg-indigo-100 disabled:opacity-40 cursor-pointer"
                      >
                        反选
                      </button>
                      <button
                        type="button"
                        disabled={simBusy || checkedTotalCount === 0}
                        onClick={() => {
                          setSelectedSimStageIds([]);
                          setSelectedSimStatusProjIds([]);
                        }}
                        className="px-2 py-0.5 rounded border border-slate-300 bg-white text-slate-600 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                      >
                        取消全选
                      </button>
                      {checkedTotalCount < totalPendingCount && (
                        <button
                          type="button"
                          disabled={simBusy}
                          onClick={async () => {
                            const nextItems = toSimInputItems(checkedStageItems);
                            const nextSt = checkedStatusItems.map((sc: any) => ({
                              projectId: Number(sc.projectId),
                              targetStatus: sc.afterStatus as '进行中' | '暂停' | '已终止',
                            }));
                            const ok = await runSimulation(nextItems, undefined, nextSt);
                            if (ok) setActiveScenarioId(null);
                          }}
                          className="px-2 py-0.5 rounded border border-emerald-400 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 font-medium disabled:opacity-40 cursor-pointer"
                          title="丢弃未勾选项，并仅按已勾选项重新测算周负荷与 KPI"
                        >
                          仅按勾选重算模拟
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {simProposalStatus.map((sc: any) => {
                      const projId = Number(sc.projectId);
                      const isChecked = checkedStatusSet.has(projId);
                      return (
                        <label
                          key={`chip-st-${sc.projectId}`}
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border shadow-2xs cursor-pointer select-none transition-colors ${
                            !isChecked
                              ? 'bg-slate-100/70 border-dashed border-slate-300 text-slate-400 opacity-75'
                              : sc.afterStatus === '已终止'
                                ? 'bg-rose-50 border-rose-300 text-rose-900'
                                : 'bg-amber-50 border-amber-300 text-amber-900'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={isChecked}
                            disabled={simBusy}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              setSelectedSimStatusProjIds((prev) =>
                                checked ? Array.from(new Set([...prev, projId])) : prev.filter((id) => id !== projId)
                              );
                            }}
                            className="w-3.5 h-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                          />
                          <span className={`font-medium ${!isChecked ? 'line-through' : ''}`}>
                            {sc.projectName} · 整项目状态
                          </span>
                          <span className={`font-mono text-[10px] font-semibold ${!isChecked ? 'line-through' : ''}`}>
                            {sc.beforeStatus} → {sc.afterStatus}
                          </span>
                          <button
                            type="button"
                            disabled={simBusy}
                            onClick={async (e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              const nextSt = simStatusChanges.filter((x) => Number(x.projectId) !== projId);
                              const ok = await runSimulation(simItems, undefined, nextSt);
                              if (ok) setActiveScenarioId(null);
                            }}
                            className="text-slate-400 hover:text-rose-600 cursor-pointer"
                            title="撤销并移除此项目状态变更"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </label>
                      );
                    })}
                    {simProposalItems.map((it: any) => {
                      const stageId = Number(it.stageId);
                      const isChecked = checkedStageSet.has(stageId);
                      return (
                        <label
                          key={`chip-${it.stageId}`}
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border shadow-2xs cursor-pointer select-none transition-colors ${
                            isChecked
                              ? 'bg-white border-indigo-300 text-indigo-900'
                              : 'bg-slate-100/70 border-dashed border-slate-300 text-slate-400 opacity-75'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={isChecked}
                            disabled={simBusy}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              setSelectedSimStageIds((prev) =>
                                checked ? Array.from(new Set([...prev, stageId])) : prev.filter((id) => id !== stageId)
                              );
                            }}
                            className="w-3.5 h-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                          />
                          <span className={`font-medium ${!isChecked ? 'line-through' : ''}`}>
                            {it.projectName} · {it.stageName}
                          </span>
                          <span
                            className={`font-mono text-[10px] ${
                              isChecked ? 'text-indigo-600' : 'text-slate-400 line-through'
                            }`}
                          >
                            {it.deltaWeeks >= 0 ? `+${it.deltaWeeks}周` : `${it.deltaWeeks}周`} ({it.afterStartDate.slice(5)}~{it.afterEndDate.slice(5)})
                          </span>
                          <button
                            type="button"
                            disabled={simBusy}
                            onClick={async (e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              const next = simItems.filter((x) => Number(x.stageId) !== stageId);
                              const ok = await runSimulation(next);
                              if (ok) setActiveScenarioId(null);
                            }}
                            className="text-slate-400 hover:text-rose-600 cursor-pointer"
                            title="撤销并移除此项调整"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {!simData && simBusy && (
                <div className="bg-white rounded-xl border border-slate-200 p-8 text-center text-sm text-slate-400">
                  正在初始化模拟沙盘与甘特时间轴...
                </div>
              )}

              {simData && (
                <>
                  {/* 调整前后核心指标对比 */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    <div className="bg-white rounded-xl border border-slate-200 p-3.5">
                      <div className="text-slate-500">Σ|缺口率|（越低越均衡）</div>
                      <div className="text-lg font-bold mt-1 tabular-nums flex items-center gap-2">
                        <span className="text-slate-500">{Number(simData.beforeMetrics?.sumAbsGapRate || 0).toFixed(2)}</span>
                        <ArrowRight className="w-4 h-4 text-slate-400" />
                        <span
                          className={
                            Number(simData.afterMetrics?.sumAbsGapRate || 0) <
                            Number(simData.beforeMetrics?.sumAbsGapRate || 0)
                              ? 'text-emerald-600'
                              : 'text-indigo-700'
                          }
                        >
                          {Number(simData.afterMetrics?.sumAbsGapRate || 0).toFixed(2)}
                        </span>
                      </div>
                    </div>
                    <div className="bg-white rounded-xl border border-slate-200 p-3.5">
                      <div className="text-slate-500">紧张周数（&gt; +15%）</div>
                      <div className="text-lg font-bold mt-1 tabular-nums flex items-center gap-2">
                        <span className="text-slate-500">{simData.beforeMetrics?.tightWeeks ?? 0} 周</span>
                        <ArrowRight className="w-4 h-4 text-slate-400" />
                        <span className="text-rose-600">{simData.afterMetrics?.tightWeeks ?? 0} 周</span>
                      </div>
                    </div>
                    <div className="bg-white rounded-xl border border-slate-200 p-3.5">
                      <div className="text-slate-500">周末加班参考 (HR联动)</div>
                      <div className="text-lg font-bold mt-1 tabular-nums flex items-center gap-2">
                        <span className="text-slate-500">{simData.beforeMetrics?.totalOtStdHours ?? 0}h</span>
                        <ArrowRight className="w-4 h-4 text-slate-400" />
                        <span className="text-amber-700">{simData.afterMetrics?.totalOtStdHours ?? 0}h</span>
                      </div>
                    </div>
                    <div className="bg-white rounded-xl border border-slate-200 p-3.5">
                      <div className="text-slate-500">剩余硬缺口（超 56h/周）</div>
                      <div className="text-lg font-bold mt-1 tabular-nums flex items-center gap-2">
                        <span className="text-slate-500">{simData.beforeMetrics?.totalHardGapHours ?? 0}h</span>
                        <ArrowRight className="w-4 h-4 text-slate-400" />
                        <span className="text-indigo-700">{simData.afterMetrics?.totalHardGapHours ?? 0}h</span>
                      </div>
                    </div>
                  </div>

                  {/* 调整前后趋势对比双曲线（支持热区底色与悬浮联动详情） */}
                  {(() => {
                    const bBuckets = simData.baseline?.buckets || [];
                    const aBuckets = simData.simulated?.buckets || [];
                    const width = 920;
                    const height = 225;
                    const padL = 52;
                    const padR = 24;
                    const padT = 22;
                    const padB = 34;
                    const plotW = width - padL - padR;
                    const plotH = height - padT - padB;
                    const maxV = Math.max(
                      40,
                      ...bBuckets.map((x: any) => x.demandHours || 0),
                      ...aBuckets.map((x: any) =>
                        Math.max(x.demandHours || 0, x.effectiveSupplyHours || 0, x.normalSupplyHours || 0)
                      )
                    );
                    const yMax = Math.ceil(maxV / 20) * 20;
                    const colW = aBuckets.length > 0 ? plotW / aBuckets.length : plotW;
                    const xAt = (i: number) =>
                      aBuckets.length <= 1 ? padL + plotW / 2 : padL + (i + 0.5) * colW;
                    const yAt = (v: number) => padT + plotH - (v / yMax) * plotH;
                    const line = (arr: any[], key: string) =>
                      arr.map((x, i) => `${xAt(i).toFixed(1)},${yAt(Number(x[key] || 0)).toFixed(1)}`).join(' ');
                    const areaPoints =
                      aBuckets.length > 1
                        ? `${xAt(0).toFixed(1)},${yAt(0).toFixed(1)} ${line(aBuckets, 'demandHours')} ${xAt(aBuckets.length - 1).toFixed(1)},${yAt(0).toFixed(1)}`
                        : '';
                    const hoveredIdx = hoveredSimWeek
                      ? aBuckets.findIndex((b: any) => b.weekCode === hoveredSimWeek)
                      : -1;
                    const hBefore = hoveredIdx >= 0 ? bBuckets[hoveredIdx] : null;
                    const hAfter = hoveredIdx >= 0 ? aBuckets[hoveredIdx] : null;
                    const hDelta =
                      hAfter && hBefore
                        ? Math.round((Number(hAfter.demandHours || 0) - Number(hBefore.demandHours || 0)) * 10) / 10
                        : 0;

                    return (
                      <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 min-h-[26px]">
                            <span className="font-semibold text-slate-800">调整前后需求曲线对比（与下方甘特时间轴联动）</span>
                            {hAfter ? (
                              <span className="px-2.5 py-0.5 rounded-full bg-indigo-50 border border-indigo-200 text-indigo-900 text-[11px] tabular-nums">
                                <strong>{hAfter.weekCode}</strong> · 调前 {hBefore?.demandHours ?? 0}h → 调后{' '}
                                <strong>{hAfter.demandHours}h</strong>（
                                <span className={hDelta <= 0 ? 'text-emerald-700' : 'text-rose-600'}>
                                  {hDelta > 0 ? `+${hDelta}h` : `${hDelta}h`}
                                </span>
                                ）· 40h基准 {hAfter.normalSupplyHours}h · 有效供给 {hAfter.effectiveSupplyHours}h ·{' '}
                                <span className={hAfter.tensionStatus === '紧张' ? 'text-rose-600 font-semibold' : hAfter.tensionStatus === '闲置' ? 'text-emerald-700 font-semibold' : 'text-slate-600'}>
                                  {hAfter.tensionStatus}
                                </span>
                              </span>
                            ) : (
                              <span className="text-[11px] text-slate-400">悬停周次节点可查看调整前后对比明细</span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-3 text-[11px]">
                            <span className="inline-flex items-center gap-1">
                              <span className="w-4 h-0.5 border-b-2 border-dashed border-slate-400 inline-block" /> 调整前需求
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <span className="w-4 h-0.5 bg-indigo-600 inline-block" /> 模拟后需求
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <span className="w-4 h-0.5 border-b-2 border-dotted border-slate-400 inline-block" /> 40h正常供给
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <span className="w-4 h-0.5 bg-emerald-600 inline-block" /> 有效供给(含加班)
                            </span>
                          </div>
                        </div>
                        <div className="w-full overflow-x-auto">
                        <svg viewBox={`0 0 ${width} ${height}`} className="w-full min-w-[640px] h-52">
                          <defs>
                            <linearGradient id="simDemandGrad" x1="0" y1="0" x2="0" y2="1">
                              <stop offset="0%" stopColor="#4f46e5" stopOpacity="0.18" />
                              <stop offset="100%" stopColor="#4f46e5" stopOpacity="0.01" />
                            </linearGradient>
                          </defs>
                          {/* 周次热区背景带 */}
                          {aBuckets.map((b: any, i: number) => {
                            const x0 = padL + i * colW;
                            const isHov = hoveredSimWeek === b.weekCode;
                            const fill = isHov
                              ? 'rgba(99, 102, 241, 0.14)'
                              : b.tensionStatus === '紧张'
                              ? 'rgba(244, 63, 94, 0.06)'
                              : b.tensionStatus === '闲置'
                              ? 'rgba(16, 185, 129, 0.06)'
                              : 'transparent';
                            return (
                              <rect
                                key={`band-${b.weekCode}`}
                                x={x0}
                                y={padT}
                                width={colW}
                                height={plotH}
                                fill={fill}
                              />
                            );
                          })}
                          {[0, 0.5, 1].map((r) => (
                            <g key={r}>
                              <line x1={padL} y1={yAt(yMax * r)} x2={width - padR} y2={yAt(yMax * r)} stroke="#e2e8f0" strokeDasharray="3 3" />
                              <text x={padL - 6} y={yAt(yMax * r) + 3} textAnchor="end" className="fill-slate-400 text-[10px]">
                                {Math.round(yMax * r)}h
                              </text>
                            </g>
                          ))}
                          {areaPoints && <polygon points={areaPoints} fill="url(#simDemandGrad)" />}
                          {bBuckets.length > 1 && (
                            <polyline fill="none" stroke="#94a3b8" strokeWidth="2" strokeDasharray="4 4" points={line(bBuckets, 'demandHours')} />
                          )}
                          {aBuckets.length > 1 && (
                            <>
                              <polyline fill="none" stroke="#059669" strokeWidth="2" points={line(aBuckets, 'effectiveSupplyHours')} />
                              <polyline fill="none" stroke="#475569" strokeWidth="1.5" strokeDasharray="6 4" points={line(aBuckets, 'normalSupplyHours')} />
                              <polyline fill="none" stroke="#4f46e5" strokeWidth="2.5" points={line(aBuckets, 'demandHours')} />
                            </>
                          )}
                          {aBuckets.map((b: any, i: number) => {
                            const x0 = padL + i * colW;
                            const isHov = hoveredSimWeek === b.weekCode;
                            const showTick = aBuckets.length <= 12 || i % 2 === 0 || i === aBuckets.length - 1 || isHov;
                            return (
                              <g
                                key={b.weekCode}
                                onMouseEnter={() => setHoveredSimWeek(b.weekCode)}
                                onMouseLeave={() => setHoveredSimWeek(null)}
                                className="cursor-pointer"
                              >
                                <rect x={x0} y={padT} width={colW} height={plotH + padB} fill="transparent" />
                                <circle
                                  cx={xAt(i)}
                                  cy={yAt(b.demandHours || 0)}
                                  r={isHov ? 5.5 : 3.5}
                                  fill={b.tensionStatus === '紧张' ? '#e11d48' : '#4f46e5'}
                                  stroke="#fff"
                                  strokeWidth={1.5}
                                />
                                {showTick && (
                                  <text
                                    x={xAt(i)}
                                    y={height - 10}
                                    textAnchor="middle"
                                    className={`text-[10px] font-mono ${isHov ? 'fill-indigo-700 font-bold' : 'fill-slate-500'}`}
                                  >
                                    {String(b.weekCode).replace(/^\d{4}-/, '')}
                                  </text>
                                )}
                              </g>
                            );
                          })}
                        </svg>
                        </div>
                      </div>
                    );
                  })()}

                  {/* 甘特交互约束拦截提示（就近展示在甘特图上方，无需回翻顶部） */}
                  {simError && (
                    <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-rose-800 flex items-center justify-between gap-2 shadow-sm">
                      <div className="flex items-center gap-2 font-medium">
                        <AlertTriangle className="w-4 h-4 shrink-0 text-rose-600" />
                        <span>{simError}</span>
                      </div>
                      <button type="button" onClick={() => setSimError('')} className="underline cursor-pointer shrink-0">
                        关闭
                      </button>
                    </div>
                  )}

                  {/* 交互式横向甘特时间轴拖拽模拟 */}
                  <MasterPlanGanttSim
                    buckets={simData.simulated?.buckets || []}
                    ganttProjects={simData.ganttProjects || []}
                    simBusy={simBusy}
                    highlightedWeek={hoveredSimWeek}
                    onHoverWeek={setHoveredSimWeek}
                    onShiftStage={(projectId, stage, deltaDays) => {
                      void shiftStageByDays(projectId, stage, deltaDays);
                    }}
                    onResetStage={async (stageId) => {
                      const next = simItems.filter((x) => Number(x.stageId) !== Number(stageId));
                      const ok = await runSimulation(next);
                      if (ok) setActiveScenarioId(null);
                    }}
                    onChangeProjectStatus={async (projectId, targetStatus) => {
                      const gp = (simData?.ganttProjects || []).find(
                        (p: any) => Number(p.projectId) === Number(projectId)
                      );
                      const others = simStatusChanges.filter((x) => Number(x.projectId) !== Number(projectId));
                      const isRevertToBase = !targetStatus || (gp && targetStatus === gp.baseStatus);
                      const nextSt = isRevertToBase ? others : [...others, { projectId, targetStatus }];
                      const effectiveTargetStatus = isRevertToBase ? gp?.baseStatus : targetStatus;
                      const nextItems =
                        effectiveTargetStatus !== '进行中'
                          ? simItems.filter((x) => Number(x.projectId) !== Number(projectId))
                          : simItems;
                      const nextSrc = simSourceType === 'AI建议' || simSourceType === '混合模拟' ? '混合模拟' : '手工拖拽';
                      const ok = await runSimulation(nextItems, nextSrc, nextSt);
                      if (ok) setActiveScenarioId(null);
                    }}
                  />

                  {/* AI 决策解释 & 补充建议 */}
                  {(simExplanation || simSupplementary.length > 0) && (
                    <div className="bg-violet-50/50 border border-violet-200 rounded-xl p-4 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-violet-950 flex items-center gap-1.5">
                          <Sparkles className="w-4 h-4 text-violet-600" /> AI 调度决策解释与补充建议
                        </span>
                        {simExplainSource && (
                          <span className="px-2 py-0.5 rounded-full bg-white border border-violet-200 text-violet-700 text-[10px] font-medium">
                            {simExplainSource}
                          </span>
                        )}
                      </div>
                      {simExplanation && <p className="text-slate-700 leading-relaxed">{simExplanation}</p>}
                      {simSupplementary.length > 0 && (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                          {simSupplementary.map((adv: any, i: number) => (
                            <div key={i} className="bg-white rounded-lg border border-violet-200/80 p-2.5">
                              <div className="font-semibold text-violet-900">
                                [{adv.type}] {adv.title}
                              </div>
                              <div className="text-slate-600 mt-0.5">{adv.detail}</div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* 模拟后周末加班参考明细（HR 实时联动） */}
                  {(() => {
                    const simOtRows = (simData.simulated?.overtimeBySeries || []).filter(
                      (r: any) => Number(r.satOtStdHours || 0) > 0 || Number(r.sunOtStdHours || 0) > 0 || Number(r.remainingHardGapHours || 0) > 0
                    );
                    return (
                      <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="font-semibold text-slate-900">
                            模拟后周末加班参考明细（HR 实时联动）
                          </div>
                          <span className="text-[11px] text-slate-500">
                            随 AI 建议与拖拽调整实时重算（按周 × 周六/周日 × 系列）
                          </span>
                        </div>
                        {simOtRows.length === 0 ? (
                          <div className="text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg py-2.5 px-3 text-center">
                            模拟后各周各系列均可在 40h/周 正常产能内消化，暂无需要周末加班的紧张周
                          </div>
                        ) : (
                          <div className="overflow-x-auto max-h-56 overflow-y-auto">
                            <table className="w-full text-left">
                              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 sticky top-0 z-10">
                                <tr>
                                  <th className="px-3 py-2">周次</th>
                                  <th className="px-3 py-2">系列</th>
                                  <th className="px-3 py-2">口径</th>
                                  <th className="px-3 py-2 text-right">周六(标准h / 人次 / 考勤h)</th>
                                  <th className="px-3 py-2 text-right">周日(标准h / 人次 / 考勤h)</th>
                                  <th className="px-3 py-2 text-right">超56h硬缺口</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100 tabular-nums">
                                {simOtRows.map((r: any, idx: number) => (
                                  <tr key={`${r.weekCode}-${r.category}-${idx}`} className="hover:bg-slate-50/70">
                                    <td className="px-3 py-1.5 font-mono text-slate-700">{r.weekCode}</td>
                                    <td className="px-3 py-1.5 font-medium text-slate-900">{r.category}</td>
                                    <td className="px-3 py-1.5">
                                      <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px]">
                                        {r.overtimeMode}
                                      </span>
                                    </td>
                                    <td className="px-3 py-1.5 text-right text-amber-700">
                                      {r.satOtStdHours}h / {r.satOtHeadcount}人 / {r.satOtBaseHours}h
                                    </td>
                                    <td className="px-3 py-1.5 text-right text-rose-700">
                                      {r.sunOtStdHours}h / {r.sunOtHeadcount}人 / {r.sunOtBaseHours}h
                                    </td>
                                    <td className="px-3 py-1.5 text-right font-semibold text-rose-600">
                                      {r.remainingHardGapHours > 0 ? `${r.remainingHardGapHours}h` : '—'}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {/* 已存盘候选方案对比列表 */}
                  <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2.5">
                    <div className="font-semibold text-slate-900">已存盘候选方案对比（草稿态，不进入正式计划）</div>
                    {scenarios.length === 0 ? (
                      <div className="text-slate-400 py-3 text-center">暂无存盘方案，可点击上方「临时存盘草稿」保存当前模拟对比</div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left">
                          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                            <tr>
                              <th className="px-3 py-2">方案编号 / 名称</th>
                              <th className="px-3 py-2">来源</th>
                              <th className="px-3 py-2">Σ|缺口率| 变化</th>
                              <th className="px-3 py-2">紧张周</th>
                              <th className="px-3 py-2">状态</th>
                              <th className="px-3 py-2 text-right">操作</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 tabular-nums">
                            {scenarios.map((sc) => (
                              <tr key={sc.id} className={activeScenarioId === sc.id ? 'bg-indigo-50/50' : ''}>
                                <td className="px-3 py-2">
                                  <span className="font-mono text-slate-500 mr-1.5">{sc.scenario_code}</span>
                                  <strong className="text-slate-900">{sc.name}</strong>
                                </td>
                                <td className="px-3 py-2">{sc.source_type}</td>
                                <td className="px-3 py-2">
                                  {Number.isFinite(Number(sc.before_sum_abs_gap_rate))
                                    ? Number(sc.before_sum_abs_gap_rate).toFixed(2)
                                    : '0.00'}{' '}
                                  →{' '}
                                  <strong className="text-emerald-700">
                                    {Number.isFinite(Number(sc.after_sum_abs_gap_rate))
                                      ? Number(sc.after_sum_abs_gap_rate).toFixed(2)
                                      : '0.00'}
                                  </strong>
                                </td>
                                <td className="px-3 py-2">
                                  {sc.before_tight_weeks} → {sc.after_tight_weeks} 周
                                </td>
                                <td className="px-3 py-2 space-x-1">
                                  <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 text-[10px]">
                                    {sc.status}
                                  </span>
                                  {sc.isStale && sc.status === '草稿' && (
                                    <span className="px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px]">
                                      基线已变更
                                    </span>
                                  )}
                                </td>
                                <td className="px-3 py-2 text-right space-x-2">
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      const loadedItems = (sc.items || []).map((it: any) => ({
                                        projectId: it.projectId,
                                        stageId: it.stageId,
                                        newStartDate: it.afterStartDate || it.newStartDate,
                                        newEndDate: it.afterEndDate || it.newEndDate,
                                        deltaWeeks: it.deltaWeeks,
                                      }));
                                      const loadedStatus = Array.isArray(sc.projectStatusChanges)
                                        ? sc.projectStatusChanges
                                        : [];
                                      const sp = sc.params && typeof sc.params === 'object' ? sc.params : {};
                                      const nextSw = sp.startWeek && /^\d{4}-W\d{2}$/i.test(String(sp.startWeek)) ? String(sp.startWeek) : startWeek;
                                      const nextHor = Number.isFinite(Number(sp.horizon)) ? Number(sp.horizon) : 8;
                                      const nextLc: 'all' | 'formal' | 'presales' =
                                        sp.lifecycle === 'formal' || sp.lifecycle === 'presales' ? sp.lifecycle : 'all';
                                      const nextSf = sp.series !== undefined ? String(sp.series || '') : '';
                                      const nextKf = sp.keyRoleType ? String(sp.keyRoleType) : sp.keyRoleOnly ? 'ALL_KEY' : '';
                                      const nextPf = sp.projectId ? String(sp.projectId) : '';
                                      const simParamsChanged =
                                        nextSw !== startWeek ||
                                        nextHor !== horizon ||
                                        nextLc !== lifecycle ||
                                        nextSf !== seriesFilter ||
                                        nextKf !== keyRoleFilter ||
                                        nextPf !== projectIdFilter;
                                      if (simParamsChanged && tab === 'simulate') {
                                        skipNextSimEffectRef.current = true;
                                      }
                                      setGranularity('week');
                                      setStartWeek(nextSw);
                                      setHorizon(nextHor);
                                      setLifecycle(nextLc);
                                      setSeriesFilter(nextSf);
                                      setKeyRoleFilter(nextKf);
                                      setProjectIdFilter(nextPf);
                                      prevKnownStageIdsRef.current = new Set();
                                      prevKnownStatusProjIdsRef.current = new Set();
                                      const ok = await runSimulation(loadedItems, sc.source_type, loadedStatus, {
                                        granularity: 'week',
                                        startWeek: nextSw,
                                        horizon: nextHor,
                                        lifecycle: nextLc,
                                        seriesFilter: nextSf,
                                        keyRoleFilter: nextKf,
                                        projectIdFilter: nextPf,
                                      });
                                      if (ok) {
                                        const lStageIds = loadedItems.map((x: any) => Number(x.stageId));
                                        const lStatusIds = loadedStatus.map((x: any) => Number(x.projectId));
                                        prevKnownStageIdsRef.current = new Set(lStageIds);
                                        prevKnownStatusProjIdsRef.current = new Set(lStatusIds);
                                        setSelectedSimStageIds(lStageIds);
                                        setSelectedSimStatusProjIds(lStatusIds);
                                        setActiveAdviceId('');
                                        setActiveScenarioId(sc.status === '草稿' ? sc.id : null);
                                        setSimExplanation(sc.explanation || '');
                                        setSimSupplementary(sc.supplementary || []);
                                      }
                                    }}
                                    className="text-indigo-600 hover:underline cursor-pointer"
                                  >
                                    载入模拟
                                  </button>
                                  {sc.status === '草稿' &&
                                    (canApplyMasterPlan ||
                                      (user.role === 'pm' &&
                                        (sc.created_by_user_id != null
                                          ? Number(sc.created_by_user_id) === Number(user.id)
                                          : sc.created_by === user.displayName))) && (
                                    <button
                                      type="button"
                                      disabled={deletingKey === `sc-${sc.id}`}
                                      onClick={() => {
                                        setDialogConfig({
                                          title: `确认删除候选方案 ${sc.scenario_code}`,
                                          description: `确定删除草稿「${sc.name}」？删除后不可恢复。`,
                                          confirmText: '确认删除',
                                          tone: 'rose',
                                          onConfirm: async () => {
                                            setDeletingKey(`sc-${sc.id}`);
                                            try {
                                              await apiFetch(`/api/master-plan/scenarios/${sc.id}`, { method: 'DELETE' });
                                              if (activeScenarioId === sc.id) setActiveScenarioId(null);
                                              await loadScenariosAndAdjustments();
                                              setSimNotice(`已删除候选方案 ${sc.scenario_code}`);
                                            } catch (err: any) {
                                              setSimError(err?.message || '删除候选方案失败');
                                              throw err;
                                            } finally {
                                              setDeletingKey('');
                                            }
                                          },
                                        });
                                      }}
                                      className="text-rose-600 hover:underline disabled:opacity-50 cursor-pointer"
                                    >
                                      删除
                                    </button>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {/* 阶段三：计划调整单台账 */}
          {tab === 'adjustments' && (
            <div className="space-y-3 text-xs">
              <div className="bg-white rounded-xl border border-slate-200 p-3.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={adjProjectFilter}
                    onChange={(e) => setAdjProjectFilter(e.target.value)}
                    className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white max-w-[220px]"
                  >
                    <option value="">全部项目</option>
                    {(() => {
                      const merged = new Map<string, { id: number; projectCode: string; name: string }>();
                      if (user.role !== 'pm') {
                        for (const p of demandData?.projectOptions || []) {
                          merged.set(String(p.id), p);
                        }
                      }
                      for (const p of adjProjectOptions) {
                        if (!merged.has(String(p.id))) merged.set(String(p.id), p);
                      }
                      return Array.from(merged.values()).map((p) => (
                        <option key={p.id} value={String(p.id)}>
                          {p.projectCode} · {p.name}
                        </option>
                      ));
                    })()}
                  </select>
                  <select
                    value={adjSourceFilter}
                    onChange={(e) => setAdjSourceFilter(e.target.value)}
                    className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="">全部来源</option>
                    <option value="AI建议">AI建议</option>
                    <option value="手工拖拽">手工拖拽</option>
                    <option value="混合模拟">混合模拟</option>
                  </select>
                  <select
                    value={adjDecisionFilter}
                    onChange={(e) => setAdjDecisionFilter(e.target.value)}
                    className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="">全部结论</option>
                    <option value="采纳">采纳</option>
                    <option value="修改后采纳">修改后采纳</option>
                    <option value="驳回">驳回</option>
                  </select>
                </div>
                <span className="text-slate-500">
                  仅改写未来阶段与未到位需求窗口；D3 交付日、历史派工与已报工记录永久保留原样
                </span>
              </div>

              <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
                <table className="w-full min-w-[920px] text-left">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-3 py-2.5">调整单号 / 来源</th>
                      <th className="px-3 py-2.5">项目 / 阶段</th>
                      <th className="px-3 py-2.5">调整前 → 调整后</th>
                      <th className="px-3 py-2.5 text-center">结论</th>
                      <th className="px-3 py-2.5">确认理由</th>
                      <th className="px-3 py-2.5 text-right">Σ|缺口率|</th>
                      <th className="px-3 py-2.5">操作人 / 时间</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 tabular-nums">
                    {adjustmentsList.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="px-4 py-8 text-center text-slate-400">
                          暂无主计划调整单记录
                        </td>
                      </tr>
                    ) : (
                      adjustmentsList.map((a) => (
                        <tr key={a.id} className="hover:bg-slate-50/60">
                          <td className="px-3 py-2.5">
                            <div className="font-mono font-semibold text-slate-800">{a.adjustment_code}</div>
                            <div className="text-[10px] text-slate-500">
                              {a.source_type} {a.source_ref ? `(${a.source_ref})` : ''}
                            </div>
                          </td>
                          <td className="px-3 py-2.5">
                            <div className="font-medium text-slate-900">{a.project_name}</div>
                            <div className="text-slate-500">{a.stage_name}</div>
                          </td>
                          <td className="px-3 py-2.5 font-mono text-[11px]">
                            {a.change_type === '项目状态' ? (
                              <>
                                <span className="text-slate-500">{a.before_status}</span>
                                <span className="mx-1">→</span>
                                <span
                                  className={`font-semibold ${
                                    a.after_status === '已终止'
                                      ? 'text-rose-700'
                                      : a.after_status === '暂停'
                                      ? 'text-amber-700'
                                      : 'text-emerald-700'
                                  }`}
                                >
                                  {a.after_status}
                                </span>
                              </>
                            ) : (
                              <>
                                <span className="text-slate-500">{a.before_start_date}~{a.before_end_date}</span>
                                <span className="mx-1">→</span>
                                <span className="text-indigo-700 font-semibold">{a.after_start_date}~{a.after_end_date}</span>
                                <span className="ml-1 text-slate-400">({a.delta_weeks >= 0 ? `+${a.delta_weeks}` : a.delta_weeks}周)</span>
                              </>
                            )}
                          </td>
                          <td className="px-3 py-2.5 text-center">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                                a.decision === '驳回'
                                  ? 'bg-rose-100 text-rose-700'
                                  : 'bg-emerald-100 text-emerald-700'
                              }`}
                            >
                              {a.decision}
                            </span>
                          </td>
                          <td className="px-3 py-2.5 text-slate-700 max-w-xs">{a.reason}</td>
                          <td className="px-3 py-2.5 text-right">
                            {Number(a.before_gap_metric).toFixed(2)} → {Number(a.after_gap_metric).toFixed(2)}
                          </td>
                          <td className="px-3 py-2.5 text-slate-500">
                            <div>{a.operator_name}</div>
                            <div className="text-[10px]">{a.applied_at}</div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
      </div>

      {/* 临时存盘候选方案弹窗 */}
      {showSaveScenario && (
        <div
          className="m-0! fixed inset-0 z-[60] bg-slate-900/50 flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !scenarioSaving) setShowSaveScenario(false);
          }}
        >
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md p-5 space-y-3 text-xs">
            <h3 className="text-sm font-semibold text-slate-900">保存候选方案草稿</h3>
            {modalError && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-300 text-rose-800 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{modalError}</span>
              </div>
            )}
            <input
              value={scenarioNameInput}
              onChange={(e) => setScenarioNameInput(e.target.value)}
              placeholder="输入方案名称，如：方案A-长周期后移"
              className="w-full px-3 py-2 border border-slate-300 rounded-lg"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={scenarioSaving}
                onClick={() => setShowSaveScenario(false)}
                className="px-3 py-1.5 bg-slate-100 rounded-lg cursor-pointer disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={scenarioSaving}
                onClick={async () => {
                  if (scenarioSaving) return;
                  setScenarioSaving(true);
                  setModalError('');
                  try {
                    const hasPartialSelection = checkedStageItems.length > 0 || checkedStatusItems.length > 0;
                    const saveStages = hasPartialSelection ? checkedStageItems : simProposalItems;
                    const saveStatuses = (hasPartialSelection ? checkedStatusItems : simStatusChanges).map(
                      (c: any) => ({
                        projectId: Number(c.projectId),
                        targetStatus: c.afterStatus || c.targetStatus,
                      })
                    );
                    const res = await apiFetch('/api/master-plan/scenarios', {
                      method: 'POST',
                      body: JSON.stringify({
                        name: scenarioNameInput,
                        sourceType: simSourceType,
                        params: buildSimParams(),
                        items: toSimInputItems(saveStages),
                        projectStatusChanges: saveStatuses,
                        explanation: simExplanation,
                        supplementaryAdvice: simSupplementary,
                      }),
                    });
                    setShowSaveScenario(false);
                    setModalError('');
                    setActiveScenarioId(res.id);
                    setSimNotice(`已存盘草稿方案 ${res.scenarioCode}`);
                    await loadScenariosAndAdjustments();
                  } catch (err: any) {
                    setModalError(err?.message || '存盘失败');
                  } finally {
                    setScenarioSaving(false);
                  }
                }}
                className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg font-medium cursor-pointer disabled:opacity-50"
              >
                {scenarioSaving ? '保存中...' : '保存草稿'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 阶段三：逐条确认与回写主计划弹窗 */}
      {showApplyModal && (
        <div
          className="m-0! fixed inset-0 z-[60] bg-slate-900/50 flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !applySubmitting) setShowApplyModal(false);
          }}
        >
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-3xl max-h-[90vh] overflow-y-auto p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div>
                <h3 className="text-base font-semibold text-slate-900">确认回写主计划并生成调整单</h3>
                <p className="text-slate-500 mt-0.5">
                  仅回写项目阶段计划起止日与未到位岗位需求；D3 交付日、历史派工与已报工数据保持原样。
                </p>
              </div>
              <button type="button" onClick={() => setShowApplyModal(false)} className="cursor-pointer text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            {modalError && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-300 text-rose-800 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{modalError}</span>
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-slate-100 rounded-lg border border-slate-200">
              <span className="text-[11px] font-medium text-slate-700">
                已勾选采纳：
                {applyStatusDecisions.filter((x) => x.decision === '采纳').length +
                  applyDecisions.filter((x) => x.decision !== '驳回').length}
                {' / '}
                {applyStatusDecisions.length + applyDecisions.length} 项
              </span>
              <div className="flex items-center gap-1.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => {
                    setApplyStatusDecisions((prev) => prev.map((x) => ({ ...x, decision: '采纳' })));
                    setApplyDecisions((prev) => prev.map((x) => ({ ...x, decision: '采纳' })));
                  }}
                  className="px-2 py-0.5 rounded border border-emerald-300 bg-white text-emerald-700 hover:bg-emerald-50 cursor-pointer"
                >
                  全选采纳
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setApplyStatusDecisions((prev) => prev.map((x) => ({ ...x, decision: '驳回' })));
                    setApplyDecisions((prev) => prev.map((x) => ({ ...x, decision: '驳回' })));
                  }}
                  className="px-2 py-0.5 rounded border border-slate-300 bg-white text-slate-600 hover:bg-slate-200 cursor-pointer"
                >
                  全不选（全部驳回）
                </button>
              </div>
            </div>
            <div className="space-y-2.5">
              {applyStatusDecisions.map((sd, idx) => (
                <div
                  key={`st-${sd.projectId}`}
                  className={`border rounded-xl p-3 space-y-2 ${
                    sd.decision === '驳回'
                      ? 'border-slate-200 bg-slate-50/70 opacity-75'
                      : sd.targetStatus === '已终止'
                        ? 'border-rose-300 bg-rose-50/60'
                        : 'border-amber-300 bg-amber-50/50'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-2 font-semibold text-slate-900 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={sd.decision === '采纳'}
                        onChange={(e) => {
                          const nextDec = e.target.checked ? '采纳' : '驳回';
                          setApplyStatusDecisions((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, decision: nextDec } : x))
                          );
                        }}
                        className="w-4 h-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 cursor-pointer"
                      />
                      <span>[整项目状态] {sd.projectName}</span>
                    </label>
                    <span className="font-mono font-semibold text-slate-700">
                      {sd.beforeStatus} → {sd.targetStatus}
                    </span>
                  </div>
                  {sd.targetStatus === '已终止' && (
                    <div className="text-[11px] text-rose-700">
                      提示：采纳「已终止」将自动驳回待审报工、撤销/收口未完成派工、退出在组人员并释放周容量。
                    </div>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 items-center">
                    <select
                      value={sd.decision}
                      onChange={(e) =>
                        setApplyStatusDecisions((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, decision: e.target.value } : x))
                        )
                      }
                      className="px-2 py-1.5 border border-slate-300 rounded bg-white font-medium"
                    >
                      <option value="采纳">采纳</option>
                      <option value="驳回">驳回</option>
                    </select>
                    <input
                      value={sd.reason}
                      onChange={(e) =>
                        setApplyStatusDecisions((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, reason: e.target.value } : x))
                        )
                      }
                      placeholder="填写状态变更理由（必填）"
                      className="sm:col-span-2 px-2 py-1.5 border border-slate-300 rounded bg-white"
                    />
                  </div>
                </div>
              ))}
              {applyDecisions.map((d, idx) => (
                <div
                  key={d.stageId}
                  className={`border rounded-xl p-3 space-y-2 ${
                    d.decision === '驳回'
                      ? 'border-slate-200 bg-slate-100/60 opacity-75'
                      : 'border-slate-200 bg-slate-50/50'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-2 font-semibold text-slate-900 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={d.decision !== '驳回'}
                        onChange={(e) => {
                          setApplyDecisions((prev) =>
                            prev.map((x, i) => {
                              if (i !== idx) return x;
                              if (!e.target.checked) return { ...x, decision: '驳回' };
                              const hasCustomDates =
                                x.origAfterStartDate &&
                                x.origAfterEndDate &&
                                (x.afterStartDate !== x.origAfterStartDate ||
                                  x.afterEndDate !== x.origAfterEndDate);
                              return { ...x, decision: hasCustomDates ? '修改后采纳' : '采纳' };
                            })
                          );
                        }}
                        className="w-4 h-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 cursor-pointer"
                      />
                      <span>{d.projectName} · {d.stageName}</span>
                    </label>
                    <span className="font-mono text-slate-500">
                      原：{d.beforeStartDate} ~ {d.beforeEndDate}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-2 items-center">
                    <select
                      value={d.decision}
                      onChange={(e) =>
                        setApplyDecisions((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, decision: e.target.value } : x))
                        )
                      }
                      className="px-2 py-1.5 border border-slate-300 rounded bg-white font-medium"
                    >
                      <option value="采纳">采纳</option>
                      <option value="修改后采纳">修改后采纳</option>
                      <option value="驳回">驳回</option>
                    </select>
                    <input
                      type="date"
                      disabled={d.decision !== '修改后采纳'}
                      value={d.afterStartDate}
                      onChange={(e) => {
                        const nextStart = e.target.value;
                        setApplyDecisions((prev) =>
                          prev.map((x, i) => {
                            if (i !== idx) return x;
                            const diffW =
                              nextStart && x.beforeStartDate
                                ? Math.round(
                                    (new Date(`${nextStart}T00:00:00Z`).getTime() -
                                      new Date(`${x.beforeStartDate}T00:00:00Z`).getTime()) /
                                      (7 * 86400000)
                                  )
                                : x.deltaWeeks;
                            return { ...x, afterStartDate: nextStart, deltaWeeks: diffW };
                          })
                        );
                      }}
                      className="px-2 py-1.5 border border-slate-300 rounded bg-white disabled:bg-slate-100"
                    />
                    <input
                      type="date"
                      disabled={d.decision !== '修改后采纳'}
                      value={d.afterEndDate}
                      onChange={(e) =>
                        setApplyDecisions((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, afterEndDate: e.target.value } : x))
                        )
                      }
                      className="px-2 py-1.5 border border-slate-300 rounded bg-white disabled:bg-slate-100"
                    />
                    <input
                      value={d.reason}
                      onChange={(e) =>
                        setApplyDecisions((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, reason: e.target.value } : x))
                        )
                      }
                      placeholder="填写理由（必填）"
                      className="px-2 py-1.5 border border-slate-300 rounded bg-white"
                    />
                  </div>
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button type="button" onClick={() => setShowApplyModal(false)} className="px-4 py-2 bg-slate-100 rounded-lg cursor-pointer">
                取消
              </button>
              <button
                type="button"
                disabled={applySubmitting}
                onClick={async () => {
                  setApplySubmitting(true);
                  setModalError('');
                  try {
                    const res = await apiFetch('/api/master-plan/apply', {
                      method: 'POST',
                      body: JSON.stringify({
                        scenarioId: activeScenarioId || undefined,
                        sourceType: simSourceType,
                        sourceRef: activeAdviceId || undefined,
                        items: applyDecisions,
                        projectStatusChanges: applyStatusDecisions,
                        params: buildSimParams(),
                      }),
                    });
                    setShowApplyModal(false);
                    setSimItems([]);
                    setSimStatusChanges([]);
                    prevKnownStageIdsRef.current = new Set();
                    prevKnownStatusProjIdsRef.current = new Set();
                    setSelectedSimStageIds([]);
                    setSelectedSimStatusProjIds([]);
                    setSimData(null);
                    setActiveScenarioId(null);
                    setActiveAdviceId('');
                    setSimExplanation('');
                    setSimExplainSource('');
                    setSimSupplementary([]);
                    const okMsg = `主计划回写完成：采纳 ${res.adoptedCount} 项，驳回 ${res.rejectedCount} 项，已生成调整单！`;
                    setSimNotice(okMsg);
                    setSupplyToast({ type: 'ok', text: okMsg });
                    await Promise.all([load(), loadScenariosAndAdjustments()]);
                    setTab('adjustments');
                  } catch (err: any) {
                    setModalError(err?.message || '回写失败');
                  } finally {
                    setApplySubmitting(false);
                  }
                }}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-medium rounded-lg cursor-pointer"
              >
                {applySubmitting
                  ? '正在回写...'
                  : applyStatusDecisions.filter((x) => x.decision === '采纳').length +
                      applyDecisions.filter((x) => x.decision !== '驳回').length ===
                    0
                  ? '确认全部驳回并归档'
                  : '确认回写并生成调整单'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 阶段明细下钻抽屉（支持授权角色快捷微调排期与手工覆盖） */}
      {drillBucket && (
        <div
          className="m-0! fixed inset-0 z-[60] bg-slate-900/50 flex justify-end"
          onClick={(e) => {
            if (e.target === e.currentTarget && !stageSchedSaving) {
              setDrillBucket(null);
              setEditingStage(null);
              setStageSchedErr('');
            }
          }}
        >
          <div className="bg-white w-full max-w-2xl h-full overflow-y-auto shadow-2xl p-5 space-y-4 text-xs">
            <div className="flex items-start justify-between border-b border-slate-200 pb-3">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  {drillBucket.weekCode} · 阶段需求下钻明细
                </h3>
                <p className="text-slate-500 mt-0.5 tabular-nums">
                  需求 {drillBucket.demandHours}h ({drillBucket.demandHeadcount}人) · 40h基准供给 {drillBucket.normalSupplyHours}h ·{' '}
                  {drillBucket.tensionStatus} ({drillBucket.overtimeMode})
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setDrillBucket(null);
                  setEditingStage(null);
                  setStageSchedErr('');
                }}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {editingStage && (
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (stageSchedSaving) return;
                  setStageSchedSaving(true);
                  setStageSchedErr('');
                  try {
                    const overrides: Record<string, number> = {
                      ...(editingStage.manualOverrides || {}),
                    };
                    if (stageSchedForm.overrideWeek.trim() && stageSchedForm.overrideHours !== '') {
                      overrides[stageSchedForm.overrideWeek.trim().toUpperCase()] = Number(
                        stageSchedForm.overrideHours
                      );
                    }
                    await apiFetch(
                      `/api/projects/${editingStage.projectId}/stages/${editingStage.stageId}/schedule`,
                      {
                        method: 'PATCH',
                        body: JSON.stringify({
                          planStartDate: stageSchedForm.planStartDate,
                          planEndDate: stageSchedForm.planEndDate,
                          distributionCurve: stageSchedForm.distributionCurve,
                          manualWeeklyOverrides: overrides,
                        }),
                      }
                    );
                    setEditingStage(null);
                    await load();
                  } catch (err: any) {
                    setStageSchedErr(err?.message || '保存阶段排期失败');
                  } finally {
                    setStageSchedSaving(false);
                  }
                }}
                className="bg-indigo-50/60 border border-indigo-200 rounded-xl p-3.5 space-y-2.5"
              >
                {stageSchedErr && (
                  <div className="p-2 rounded bg-rose-50 border border-rose-200 text-rose-700 text-[11px]">
                    {stageSchedErr}
                  </div>
                )}
                <div className="font-semibold text-indigo-900">
                  快捷调整阶段排期：{editingStage.projectName} · {editingStage.stageName}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <div>
                    <label className="block text-slate-600 mb-1">
                      阶段开始日{editingStage.startDate < getLocalDateStr() ? '（已开工锁定）' : ''}
                    </label>
                    <input
                      type="date"
                      required
                      disabled={editingStage.startDate < getLocalDateStr()}
                      value={stageSchedForm.planStartDate}
                      onChange={(e) =>
                        setStageSchedForm({ ...stageSchedForm, planStartDate: e.target.value })
                      }
                      className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white disabled:bg-slate-100 disabled:text-slate-500"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 mb-1">阶段结束日</label>
                    <input
                      type="date"
                      required
                      value={stageSchedForm.planEndDate}
                      onChange={(e) =>
                        setStageSchedForm({ ...stageSchedForm, planEndDate: e.target.value })
                      }
                      className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 mb-1">摊分权重曲线</label>
                    <select
                      value={stageSchedForm.distributionCurve}
                      onChange={(e) =>
                        setStageSchedForm({ ...stageSchedForm, distributionCurve: e.target.value })
                      }
                      className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                    >
                      {STAGE_DISTRIBUTION_CURVES.map((c) => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="block text-slate-600 mb-1">手工覆盖周次（可选）</label>
                    <input
                      value={stageSchedForm.overrideWeek}
                      onChange={(e) =>
                        setStageSchedForm({ ...stageSchedForm, overrideWeek: e.target.value })
                      }
                      placeholder="如 2026-W51"
                      className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 mb-1">覆盖工时 (h)</label>
                    <input
                      type="number"
                      min={0}
                      step={0.5}
                      value={stageSchedForm.overrideHours}
                      onChange={(e) =>
                        setStageSchedForm({ ...stageSchedForm, overrideHours: e.target.value })
                      }
                      placeholder="留空不覆盖"
                      className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                    />
                  </div>
                </div>
                {Object.keys(editingStage.manualOverrides || {}).length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    <span className="text-[11px] text-slate-600">已保留的手工覆盖：</span>
                    {Object.entries(editingStage.manualOverrides as Record<string, number>).map(
                      ([wc, hrs]) => (
                        <span
                          key={wc}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white border border-indigo-200 text-indigo-800 font-mono text-[10px]"
                        >
                          {wc}: {hrs}h
                          <button
                            type="button"
                            onClick={() => {
                              const nextOv = { ...(editingStage.manualOverrides || {}) };
                              delete nextOv[wc];
                              setEditingStage({ ...editingStage, manualOverrides: nextOv });
                            }}
                            className="text-slate-400 hover:text-rose-600 cursor-pointer"
                            title="移除此周手工覆盖"
                          >
                            ×
                          </button>
                        </span>
                      )
                    )}
                  </div>
                )}
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setEditingStage(null)}
                    className="px-3 py-1 bg-white border border-slate-300 rounded cursor-pointer"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    disabled={stageSchedSaving}
                    className="px-3 py-1 bg-indigo-600 text-white rounded font-medium cursor-pointer disabled:opacity-50"
                  >
                    {stageSchedSaving ? '保存中...' : '保存并重算看板'}
                  </button>
                </div>
              </form>
            )}

            <div className="space-y-2.5">
              {(drillBucket.drilldownStages || []).length === 0 ? (
                <div className="text-center py-8 text-slate-400">该周期暂无项目阶段需求</div>
              ) : (
                (drillBucket.drilldownStages || []).map((st: any, idx: number) => (
                  <div
                    key={`${st.projectId}-${st.stageName}-${idx}`}
                    className="border border-slate-200 rounded-xl p-3.5 space-y-2 bg-slate-50/40"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-slate-500">{st.projectCode}</span>
                          {st.isPresales && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-semibold">
                              售前
                            </span>
                          )}
                          {st.cycleTag && st.cycleTag !== '标准' && (
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                                st.cycleTag === '紧急'
                                  ? 'bg-rose-100 text-rose-700'
                                  : 'bg-sky-100 text-sky-700'
                              }`}
                            >
                              {st.cycleTag}
                            </span>
                          )}
                          {st.importanceTag === '重要' && (
                            <span className="px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 text-[10px] font-semibold">
                              重要
                            </span>
                          )}
                          <span className="font-semibold text-slate-900">{st.projectName}</span>
                        </div>
                        <div className="text-slate-600 mt-1">
                          阶段：<strong>{st.stageName}</strong> · 窗口 {st.startDate} ~ {st.endDate}
                          {st.isAutoWindow && (
                            <span className="ml-1.5 px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 text-[10px]">
                              自动推算
                            </span>
                          )}
                          <span className="ml-1.5 px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[10px]">
                            曲线：{st.curve}
                          </span>
                          {st.hasManualOverride && (
                            <span className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-semibold">
                              已手工覆盖
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="text-right tabular-nums">
                        <div className="text-sm font-bold text-indigo-700">{st.hours}h</div>
                        <div className="text-[11px] text-slate-500">
                          {user.role === 'pm' && Number(st.pmUserId) !== Number(user.id)
                            ? '核算 已脱敏'
                            : `核算 ${fmtMoney(st.standardCost)}`}
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-slate-200/80 text-[11px] text-slate-600 tabular-nums">
                      <span>
                        机械 {st.seriesHours?.机械系列 || 0}h · 电气 {st.seriesHours?.电气系列 || 0}h · 软件{' '}
                        {st.seriesHours?.软件系列 || 0}h · 其他 {st.seriesHours?.其他系列 || 0}h · 关键岗位 {st.keyRoleHours || 0}h
                      </span>
                      {st.stageId > 0 &&
                        canEditStageSchedule(st.pmUserId) &&
                        st.endDate >= getLocalDateStr() && (
                        <button
                          type="button"
                          onClick={() => {
                            setStageSchedErr('');
                            setEditingStage(st);
                            setStageSchedForm({
                              planStartDate: st.startDate,
                              planEndDate: st.endDate,
                              distributionCurve: st.curve || '均布',
                              overrideWeek: /^\d{4}-W\d{2}$/.test(drillBucket.weekCode) ? drillBucket.weekCode : '',
                              overrideHours: '',
                            });
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 bg-white border border-indigo-200 text-indigo-700 rounded hover:bg-indigo-50 cursor-pointer"
                        >
                          <SlidersHorizontal className="w-3 h-3" /> 调排期/覆盖
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
      <ActionDialog config={dialogConfig} onClose={() => setDialogConfig(null)} />
    </>
  );
};
