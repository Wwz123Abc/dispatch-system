import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  GripHorizontal,
  Lock,
  Search,
  ChevronDown,
  ChevronRight,
  RotateCcw,
  Filter,
} from 'lucide-react';
import { formatWeekCodeRange } from '../shared/domain';

interface MasterPlanGanttSimProps {
  buckets: any[];
  ganttProjects: any[];
  simBusy: boolean;
  highlightedWeek: string | null;
  onHoverWeek: (weekCode: string | null) => void;
  onShiftStage: (projectId: number, stage: any, deltaDays: number) => void;
  onResetStage: (stageId: number) => void;
  onChangeProjectStatus: (projectId: number, targetStatus: '进行中' | '暂停' | '已终止' | null) => void;
}

interface DragState {
  projectId: number;
  stage: any;
  planD3Date: string;
  startX: number;
  trackWidth: number;
  dx: number;
  deltaWeeks: number;
  hasMoved: boolean;
}

function parseUtcMs(iso: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function addDaysIso(iso: string, days: number): string {
  const ms = parseUtcMs(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function weekCodeToMondayIso(weekCode: string): string {
  const m = /^(\d{4})-W(\d{1,2})$/i.exec(String(weekCode || '').trim());
  if (!m) return '';
  const year = Number(m[1]);
  const week = Number(m[2]);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const dow = jan4.getUTCDay() || 7;
  const mon = new Date(jan4);
  mon.setUTCDate(jan4.getUTCDate() - dow + 1 + (week - 1) * 7);
  return mon.toISOString().slice(0, 10);
}

export const MasterPlanGanttSim: React.FC<MasterPlanGanttSimProps> = ({
  buckets,
  ganttProjects,
  simBusy,
  highlightedWeek,
  onHoverWeek,
  onShiftStage,
  onResetStage,
  onChangeProjectStatus,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<Record<number, boolean>>({});
  const [activePopoverStageId, setActivePopoverStageId] = useState<number | null>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);

  const timeline = useMemo(() => {
    if (!buckets || buckets.length === 0) {
      return { startMs: 0, endMs: 0, totalDays: 0, weekCount: 0 };
    }
    const firstMon = weekCodeToMondayIso(buckets[0].weekCode);
    const lastMon = weekCodeToMondayIso(buckets[buckets.length - 1].weekCode);
    const startMs = parseUtcMs(firstMon);
    const endMs = parseUtcMs(addDaysIso(lastMon, 7)); // exclusive end of last Sunday
    const weekCount = buckets.length;
    return {
      startMs,
      endMs,
      totalDays: Math.max(7, weekCount * 7),
      weekCount,
    };
  }, [buckets]);

  const dateSpanToPct = (startIso: string, endIso: string) => {
    if (!timeline.totalDays || !Number.isFinite(timeline.startMs)) {
      return { leftPct: 0, widthPct: 0, outOfRange: true, clippedLeft: false, clippedRight: false };
    }
    const sMs = parseUtcMs(startIso);
    const eMs = parseUtcMs(addDaysIso(endIso, 1)); // inclusive end day
    if (!Number.isFinite(sMs) || !Number.isFinite(eMs)) {
      return { leftPct: 0, widthPct: 0, outOfRange: true, clippedLeft: false, clippedRight: false };
    }
    if (eMs <= timeline.startMs || sMs >= timeline.endMs) {
      return {
        leftPct: eMs <= timeline.startMs ? 0 : 100,
        widthPct: 0,
        outOfRange: true,
        clippedLeft: eMs <= timeline.startMs,
        clippedRight: sMs >= timeline.endMs,
      };
    }
    const totalMs = timeline.endMs - timeline.startMs;
    const clampedStart = Math.max(timeline.startMs, sMs);
    const clampedEnd = Math.min(timeline.endMs, eMs);
    const leftPct = ((clampedStart - timeline.startMs) / totalMs) * 100;
    const rawWidthPct = Math.max(3.2, ((clampedEnd - clampedStart) / totalMs) * 100);
    const widthPct = Math.max(0, Math.min(rawWidthPct, 100 - leftPct));
    return {
      leftPct,
      widthPct,
      outOfRange: false,
      clippedLeft: sMs < timeline.startMs,
      clippedRight: eMs > timeline.endMs,
    };
  };

  const dateLinePct = (iso: string): number | null => {
    if (!timeline.totalDays || !Number.isFinite(timeline.startMs)) return null;
    const ms = parseUtcMs(addDaysIso(iso, 1));
    if (!Number.isFinite(ms)) return null;
    if (ms < timeline.startMs || ms > timeline.endMs) return null;
    return ((ms - timeline.startMs) / (timeline.endMs - timeline.startMs)) * 100;
  };

  // 将串联阶段尽量排在 1 条紧凑时间轨上；仅当历史未调整阶段本身存在日期重叠时自动分行防遮挡
  const assignSerialLanes = (stageItems: { st: any; simSpan: ReturnType<typeof dateSpanToPct> }[]) => {
    const laneLastEnds: string[] = [];
    const lanes: { st: any; simSpan: ReturnType<typeof dateSpanToPct> }[][] = [];
    for (const item of stageItems) {
      let placed = false;
      for (let l = 0; l < laneLastEnds.length; l++) {
        if (String(item.st.simStartDate) > laneLastEnds[l]) {
          lanes[l].push(item);
          laneLastEnds[l] = String(item.st.simEndDate);
          placed = true;
          break;
        }
      }
      if (!placed) {
        lanes.push([item]);
        laneLastEnds.push(String(item.st.simEndDate));
      }
    }
    return lanes;
  };

  const STAGE_BAR_ACCENTS = [
    'border-sky-300 bg-sky-50/90 text-sky-900 hover:border-sky-500',
    'border-indigo-300 bg-indigo-50/90 text-indigo-900 hover:border-indigo-500',
    'border-teal-300 bg-teal-50/90 text-teal-900 hover:border-teal-500',
    'border-violet-300 bg-violet-50/90 text-violet-900 hover:border-violet-500',
    'border-amber-300 bg-amber-50/90 text-amber-900 hover:border-amber-500',
    'border-emerald-300 bg-emerald-50/90 text-emerald-900 hover:border-emerald-500',
  ];

  useEffect(() => {
    if (activePopoverStageId === null) return;
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setActivePopoverStageId(null);
    };
    const handleOutside = () => {
      setActivePopoverStageId(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('click', handleOutside);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('click', handleOutside);
    };
  }, [activePopoverStageId]);

  const onShiftStageRef = React.useRef(onShiftStage);
  onShiftStageRef.current = onShiftStage;

  useEffect(() => {
    if (!dragState) return;
    const handleMove = (ev: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur) return;
      const dx = ev.clientX - cur.startX;
      const hasMoved = cur.hasMoved || Math.abs(dx) > 4;
      const weekPx = cur.trackWidth / Math.max(1, timeline.weekCount);
      const rawWeeks = Math.round(dx / Math.max(24, weekPx));
      // 人工拖拽不限 ±2 周，自由平移（仍受 D3 / 阶段顺序 / 历史周期硬约束保护）
      const next: DragState = {
        ...cur,
        dx,
        deltaWeeks: rawWeeks,
        hasMoved,
      };
      dragRef.current = next;
      setDragState(next);
    };

    const handleUp = () => {
      const cur = dragRef.current;
      dragRef.current = null;
      setDragState(null);
      if (!cur) return;
      if (!cur.hasMoved) {
        setActivePopoverStageId((prev) =>
          prev === Number(cur.stage.stageId) ? null : Number(cur.stage.stageId)
        );
        return;
      }
      if (cur.deltaWeeks !== 0) {
        setActivePopoverStageId(null);
        onShiftStageRef.current(cur.projectId, cur.stage, cur.deltaWeeks * 7);
      }
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
    };
  }, [Boolean(dragState), timeline.weekCount]);

  const filteredProjects = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return (ganttProjects || []).filter((gp) => {
      if (onlyChanged && !gp.stages?.some((s: any) => s.isChanged) && !gp.isStatusChanged) return false;
      if (!q) return true;
      return (
        String(gp.projectName || '').toLowerCase().includes(q) ||
        String(gp.projectCode || '').toLowerCase().includes(q) ||
        String(gp.customerName || '').toLowerCase().includes(q) ||
        String(gp.departmentName || '').toLowerCase().includes(q) ||
        String(gp.productName || '').toLowerCase().includes(q) ||
        String(gp.customerBusiness || '').toLowerCase().includes(q) ||
        String(gp.bdName || '').toLowerCase().includes(q) ||
        String(gp.buName || '').toLowerCase().includes(q)
      );
    });
  }, [ganttProjects, searchTerm, onlyChanged]);

  if (!buckets || buckets.length === 0) {
    return (
      <div className="bg-white rounded-xl border border-slate-200 p-8 text-center text-slate-400">
        当前规划窗口暂无周次数据，请调整上方起始周次或规划周期。
      </div>
    );
  }

  return (
    <div className="bg-white rounded-xl border border-slate-200 shadow-sm">
      {/* 甘特顶部工具栏 */}
      <div className="px-4 py-3 border-b border-slate-200 bg-slate-50/70 rounded-t-xl flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-sm font-semibold text-slate-900">
            交互式项目阶段甘特时间轴（各阶段串联排布，直接左右拖动调峰）
          </h4>
          <p className="text-[11px] text-slate-500 mt-0.5">
            各阶段按串联顺序排成一条时间轨（不可并行），拖动阶段将自动顺推相邻阶段；向下滚动时周次表头自动固定跟随
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="筛选项目名称/编号..."
              className="pl-7 pr-2.5 py-1.5 border border-slate-300 rounded-lg bg-white w-44 text-xs"
            />
          </div>
          <button
            type="button"
            onClick={() => setOnlyChanged((v) => !v)}
            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs cursor-pointer ${
              onlyChanged
                ? 'bg-indigo-600 border-indigo-600 text-white font-medium'
                : 'bg-white border-slate-300 text-slate-600 hover:bg-slate-50'
            }`}
          >
            <Filter className="w-3 h-3" />
            仅看已调 ({ganttProjects.filter((p) => p.stages?.some((s: any) => s.isChanged) || p.isStatusChanged).length})
          </button>
        </div>
      </div>

      {/* 双向滚动时间轴主体（确保向下滚动时周次表头始终跟随固定） */}
      <div className="overflow-auto max-h-[68vh] relative rounded-b-xl">
        <div style={{ minWidth: `${240 + Math.max(8, buckets.length) * 78}px` }}>
          {/* 周次表头 */}
          <div className="flex border-b border-slate-200 bg-slate-50 sticky top-0 z-40 shadow-[0_2px_4px_-1px_rgba(15,23,42,0.08)]">
            <div className="w-60 shrink-0 px-3.5 py-2.5 border-r border-slate-200 font-semibold text-slate-700 bg-slate-50 sticky left-0 z-50 flex items-center justify-between">
              <span>在研项目 / D3 上限</span>
              <span className="text-[10px] font-normal text-slate-400">{filteredProjects.length} 项</span>
            </div>
            <div
              className="flex-1 grid"
              style={{ gridTemplateColumns: `repeat(${buckets.length}, minmax(78px, 1fr))` }}
            >
              {buckets.map((b: any) => {
                const isHighlighted = highlightedWeek === b.weekCode;
                const gapH = Math.round(Number(b.normalGapHours || 0));
                return (
                  <div
                    key={b.weekCode}
                    onMouseEnter={() => onHoverWeek(b.weekCode)}
                    onMouseLeave={() => onHoverWeek(null)}
                    className={`px-1.5 py-2 border-r last:border-r-0 border-slate-200/80 text-center transition-colors ${
                      isHighlighted
                        ? 'bg-indigo-100/70'
                        : b.tensionStatus === '紧张'
                        ? 'bg-rose-50/70'
                        : b.tensionStatus === '闲置'
                        ? 'bg-emerald-50/60'
                        : ''
                    }`}
                  >
                    <div className="font-mono font-semibold text-slate-800 text-[11px]">
                      {String(b.weekCode).replace(/^\d{4}-/, '')}
                    </div>
                    <div className="text-[10px] text-slate-400 tabular-nums">
                      {formatWeekCodeRange(b.weekCode).replace(' ~ ', '~')}
                    </div>
                    <div className="mt-1 flex items-center justify-center gap-1">
                      <span
                        className={`px-1.5 py-0.5 rounded-full text-[9px] font-semibold ${
                          b.tensionStatus === '紧张'
                            ? 'bg-rose-100 text-rose-700'
                            : b.tensionStatus === '闲置'
                            ? 'bg-emerald-100 text-emerald-700'
                            : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        {b.tensionStatus}
                      </span>
                      <span
                        className={`text-[10px] font-mono tabular-nums ${
                          gapH > 0 ? 'text-rose-600' : gapH < 0 ? 'text-emerald-700' : 'text-slate-400'
                        }`}
                      >
                        {gapH > 0 ? `+${gapH}h` : `${gapH}h`}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* 项目行 */}
          {filteredProjects.length === 0 ? (
            <div className="p-8 text-center text-slate-400">
              {onlyChanged ? '暂无已调整阶段的项目' : '没有匹配筛选条件的项目'}
            </div>
          ) : (
            <div className="divide-y divide-slate-200 pb-14">
              {filteredProjects.map((gp: any, projIdx: number) => {
                const isCollapsed = Boolean(collapsedIds[gp.projectId]);
                const d3Pct = dateLinePct(gp.planD3Date);
                const changedCount = (gp.stages || []).filter((s: any) => s.isChanged).length;
                const isBottomRow = filteredProjects.length > 2 && projIdx >= filteredProjects.length - 2;
                const rowHasActive = (gp.stages || []).some(
                  (s: any) =>
                    activePopoverStageId === Number(s.stageId) ||
                    (dragState && Number(dragState.stage.stageId) === Number(s.stageId))
                );

                return (
                  <div
                    key={gp.projectId}
                    className={`group bg-white relative ${rowHasActive ? 'z-20' : ''}`}
                  >
                    {/* 项目摘要与串联阶段条 */}
                    <div className="flex items-stretch">
                      <div className="w-60 shrink-0 px-3.5 py-2 border-r border-slate-200 bg-slate-50 sticky left-0 z-40 flex flex-col justify-between gap-1.5">
                        <div className="flex items-start gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              setCollapsedIds((prev) => ({
                                ...prev,
                                [gp.projectId]: !prev[gp.projectId],
                              }))
                            }
                            className="mt-0.5 text-slate-400 hover:text-slate-700 cursor-pointer shrink-0"
                            title={isCollapsed ? '展开阶段条' : '收起阶段条'}
                          >
                            {isCollapsed ? (
                              <ChevronRight className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5" />
                            )}
                          </button>
                          <div className="min-w-0">
                            <div className="font-semibold text-slate-900 truncate" title={gp.projectName}>
                              {gp.projectName}
                            </div>
                            <div className="text-[10px] font-mono text-slate-400">{gp.projectCode}</div>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1 pl-5">
                          {gp.isPresales && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-semibold">
                              售前
                            </span>
                          )}
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                              gp.cycleTag === '紧急'
                                ? 'bg-rose-100 text-rose-700'
                                : gp.cycleTag === '长周期'
                                ? 'bg-sky-100 text-sky-700'
                                : 'bg-slate-100 text-slate-600'
                            }`}
                          >
                            {gp.cycleTag}
                          </span>
                          {gp.importanceTag === '重要' && (
                            <span className="px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 text-[10px] font-semibold">
                              重要
                            </span>
                          )}
                          {changedCount > 0 && (
                            <span className="px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[10px] font-semibold">
                              已调 {changedCount}
                            </span>
                          )}
                          {(gp.baseStatus === '暂停' || gp.isStatusChanged) && (
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                                gp.simStatus === '已终止'
                                  ? 'bg-rose-600 text-white'
                                  : gp.simStatus === '暂停'
                                  ? 'bg-amber-500 text-white'
                                  : 'bg-emerald-600 text-white'
                              }`}
                            >
                              {gp.isStatusChanged ? `拟${gp.simStatus}` : '已暂停'}
                            </span>
                          )}
                        </div>
                        <div className="pl-5 flex flex-wrap items-center justify-between gap-1">
                          <span className="text-[10px] font-mono text-rose-700">
                            D3：{gp.planD3Date}
                          </span>
                          <div className="flex items-center gap-1">
                            {gp.simStatus === '进行中' ? (
                              <>
                                {gp.baseStatus === '暂停' ? (
                                  <button
                                    type="button"
                                    disabled={simBusy}
                                    onClick={() => onChangeProjectStatus(gp.projectId, null)}
                                    className="px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-600 hover:text-white border border-slate-300 text-slate-700 text-[10px] cursor-pointer"
                                    title="撤销恢复（保持暂停）"
                                  >
                                    撤销恢复
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={simBusy}
                                    onClick={() => onChangeProjectStatus(gp.projectId, '暂停')}
                                    className="px-1.5 py-0.5 rounded bg-amber-50 hover:bg-amber-500 hover:text-white border border-amber-200 text-amber-800 text-[10px] cursor-pointer"
                                    title="模拟暂停项目（释放未来需求）"
                                  >
                                    暂停
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={simBusy}
                                  onClick={() => onChangeProjectStatus(gp.projectId, '已终止')}
                                  className="px-1.5 py-0.5 rounded bg-rose-50 hover:bg-rose-600 hover:text-white border border-rose-200 text-rose-700 text-[10px] cursor-pointer"
                                  title="模拟终止项目"
                                >
                                  终止
                                </button>
                              </>
                            ) : gp.baseStatus === '暂停' && !gp.isStatusChanged ? (
                              <>
                                <button
                                  type="button"
                                  disabled={simBusy}
                                  onClick={() => onChangeProjectStatus(gp.projectId, '进行中')}
                                  className="px-1.5 py-0.5 rounded bg-emerald-50 hover:bg-emerald-600 hover:text-white border border-emerald-200 text-emerald-700 text-[10px] cursor-pointer"
                                  title="恢复项目为进行中"
                                >
                                  恢复
                                </button>
                                <button
                                  type="button"
                                  disabled={simBusy}
                                  onClick={() => onChangeProjectStatus(gp.projectId, '已终止')}
                                  className="px-1.5 py-0.5 rounded bg-rose-50 hover:bg-rose-600 hover:text-white border border-rose-200 text-rose-700 text-[10px] cursor-pointer"
                                  title="模拟终止项目"
                                >
                                  终止
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                disabled={simBusy}
                                onClick={() =>
                                  onChangeProjectStatus(
                                    gp.projectId,
                                    gp.isStatusChanged ? null : '进行中'
                                  )
                                }
                                className="px-1.5 py-0.5 rounded bg-emerald-50 hover:bg-emerald-600 hover:text-white border border-emerald-200 text-emerald-700 text-[10px] cursor-pointer"
                                title={gp.isStatusChanged ? '撤销状态模拟' : '恢复项目为进行中'}
                              >
                                {gp.isStatusChanged ? '撤销状态' : '恢复'}
                              </button>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* 右侧甘特泳道区域 */}
                      <div className="flex-1 relative py-2 px-0">
                        {/* 背景热区列 */}
                        <div
                          className="absolute inset-0 grid pointer-events-none"
                          style={{ gridTemplateColumns: `repeat(${buckets.length}, minmax(78px, 1fr))` }}
                        >
                          {buckets.map((b: any) => (
                            <div
                              key={b.weekCode}
                              className={`border-r last:border-r-0 border-slate-100 ${
                                highlightedWeek === b.weekCode
                                  ? 'bg-indigo-100/45 ring-1 ring-inset ring-indigo-300/60'
                                  : b.tensionStatus === '紧张'
                                  ? 'bg-rose-50/45'
                                  : b.tensionStatus === '闲置'
                                  ? 'bg-emerald-50/35'
                                  : ''
                              }`}
                            />
                          ))}
                        </div>

                        {/* D3 交付红线 */}
                        {d3Pct !== null && (
                          <div
                            className="absolute top-0 bottom-0 z-[1] border-r-2 border-dashed border-rose-500/80 pointer-events-none"
                            style={{ left: `${d3Pct}%` }}
                          >
                            <span
                              className={`absolute top-0.5 px-1 py-0.5 rounded bg-rose-600 text-white text-[9px] font-mono font-bold shadow-sm ${
                                d3Pct > 92 ? '-translate-x-full' : d3Pct < 6 ? 'translate-x-0' : '-translate-x-1/2'
                              }`}
                            >
                              D3
                            </span>
                          </div>
                        )}

                        {isCollapsed ? (
                          <div className="relative z-10 px-3 py-2 text-[11px] text-slate-500">
                            已收起 {(gp.stages || []).length} 个阶段（点击左侧箭头展开）
                          </div>
                        ) : (
                          (() => {
                            const stageEntries = (gp.stages || []).map((st: any) => ({
                              st,
                              simSpan: dateSpanToPct(st.simStartDate, st.simEndDate),
                            }));
                            const inWindow = stageEntries.filter((x: any) => !x.simSpan.outOfRange);
                            const outWindow = stageEntries.filter((x: any) => x.simSpan.outOfRange);
                            const lanes = assignSerialLanes(inWindow);

                            return (
                              <div className="relative space-y-1.5 py-1 flex flex-col justify-center min-h-[56px] z-10">
                                {lanes.map((lane, laneIdx) => {
                                  const laneHasPopover = lane.some(
                                    (x: any) => activePopoverStageId === Number(x.st.stageId)
                                  );
                                  const laneHasDrag = lane.some(
                                    (x: any) => dragState && Number(dragState.stage.stageId) === Number(x.st.stageId)
                                  );
                                  return (
                                    <div
                                      key={laneIdx}
                                      className={`relative h-8 flex items-center ${
                                        laneHasPopover || laneHasDrag ? 'z-20' : ''
                                      }`}
                                    >
                                      {lane.map(({ st, simSpan }) => {
                                        const baseSpan = dateSpanToPct(st.baseStartDate, st.baseEndDate);
                                        const isDraggingThis =
                                          dragState && Number(dragState.stage.stageId) === Number(st.stageId);
                                        const isPopoverOpen = activePopoverStageId === Number(st.stageId);

                                        const previewStart = isDraggingThis
                                          ? addDaysIso(st.simStartDate, dragState.deltaWeeks * 7)
                                          : st.simStartDate;
                                        const previewEnd = isDraggingThis
                                          ? addDaysIso(st.simEndDate, dragState.deltaWeeks * 7)
                                          : st.simEndDate;
                                        const exceedsD3 =
                                          Boolean(gp.planD3Date) && previewEnd > gp.planD3Date;
                                        const dragTranslatePct =
                                          isDraggingThis && dragState.trackWidth > 0
                                            ? (dragState.deltaWeeks / Math.max(1, timeline.weekCount)) * 100
                                            : 0;
                                        const accentCls =
                                          STAGE_BAR_ACCENTS[(Number(st.stageOrder || 1) - 1) % STAGE_BAR_ACCENTS.length];

                                        return (
                                          <React.Fragment key={st.stageId}>
                                            {/* 调整前虚线幽灵条 */}
                                            {st.isChanged && !baseSpan.outOfRange && (
                                              <div
                                                className="absolute h-6 rounded-md border border-dashed border-slate-400/80 bg-slate-200/40 pointer-events-none"
                                                style={{
                                                  left: `${baseSpan.leftPct}%`,
                                                  width: `${baseSpan.widthPct}%`,
                                                }}
                                                title={`原排期：${st.baseStartDate} ~ ${st.baseEndDate}`}
                                              />
                                            )}

                                            {/* 可拖拽时间刻度阶段条（同一项目串联排布在一条轨上） */}
                                            <div
                                              onPointerDown={(e) => {
                                                if (st.isLocked || simBusy) return;
                                                if ((e.target as HTMLElement).closest('button')) return;
                                                const trackEl = e.currentTarget.parentElement;
                                                const trackWidth = trackEl ? trackEl.getBoundingClientRect().width : 600;
                                                const nextDrag: DragState = {
                                                  projectId: gp.projectId,
                                                  stage: st,
                                                  planD3Date: gp.planD3Date,
                                                  startX: e.clientX,
                                                  trackWidth,
                                                  dx: 0,
                                                  deltaWeeks: 0,
                                                  hasMoved: false,
                                                };
                                                dragRef.current = nextDrag;
                                                setDragState(nextDrag);
                                              }}
                                              onClick={(e) => e.stopPropagation()}
                                              style={{
                                                left: `${Math.max(0, Math.min(100 - simSpan.widthPct, simSpan.leftPct + dragTranslatePct))}%`,
                                                width: `${simSpan.widthPct}%`,
                                                touchAction: st.isLocked ? 'auto' : 'none',
                                              }}
                                              title={`${st.stageOrder}. ${st.stageName} (${st.simStartDate} ~ ${st.simEndDate}${st.plannedHours ? ` · ${st.plannedHours}h` : ''})${st.isLocked && st.lockedReason ? ` · ${st.lockedReason}` : ''}`}
                                              className={`absolute h-7 rounded-md px-1.5 flex items-center justify-between gap-1 text-[11px] select-none transition-shadow ${
                                                simSpan.clippedLeft ? 'rounded-l-none border-l-2 border-l-amber-400' : ''
                                              } ${
                                                simSpan.clippedRight ? 'rounded-r-none border-r-2 border-r-amber-400' : ''
                                              } ${
                                                isDraggingThis
                                                  ? exceedsD3
                                                    ? 'z-[25] bg-rose-600 text-white shadow-lg ring-2 ring-rose-300 cursor-grabbing'
                                                    : 'z-[25] bg-indigo-700 text-white shadow-lg ring-2 ring-indigo-300 cursor-grabbing'
                                                  : isPopoverOpen
                                                  ? st.isChanged
                                                    ? 'z-[25] bg-gradient-to-r from-indigo-600 to-violet-600 text-white shadow-sm ring-1 ring-indigo-400 cursor-grab hover:shadow-md'
                                                    : 'z-[25] bg-white border border-indigo-500 text-slate-900 shadow-sm cursor-grab'
                                                  : st.isLocked
                                                  ? 'z-10 bg-slate-200 border border-slate-300 text-slate-500 cursor-not-allowed'
                                                  : st.isChanged
                                                  ? 'z-20 bg-gradient-to-r from-indigo-600 to-violet-600 text-white shadow-sm ring-1 ring-indigo-400 cursor-grab hover:shadow-md'
                                                  : `z-10 border shadow-xs cursor-grab hover:shadow-sm ${accentCls}`
                                              }`}
                                            >
                                              <div className="flex items-center gap-1 min-w-0">
                                                {st.isLocked ? (
                                                  <Lock className="w-3 h-3 shrink-0 opacity-70" />
                                                ) : (
                                                  <GripHorizontal className="w-3 h-3 shrink-0 opacity-75" />
                                                )}
                                                <span className="font-medium truncate">
                                                  {simSpan.widthPct < 7 ? `${st.stageOrder}` : `${st.stageOrder}.${st.stageName}`}
                                                </span>
                                              </div>
                                              {simSpan.widthPct >= 10 && (
                                                <span
                                                  className={`text-[10px] font-mono shrink-0 ${
                                                    st.isChanged || isDraggingThis ? 'text-indigo-100' : 'text-slate-500'
                                                  }`}
                                                >
                                                  {st.plannedHours > 0 ? `${st.plannedHours}h` : ''}
                                                </span>
                                              )}

                                              {/* 拖拽实时预览气泡 */}
                                              {isDraggingThis && dragState.hasMoved && (
                                                <div
                                                  className={`absolute ${
                                                    projIdx === 0 && laneIdx === 0 ? 'top-8' : '-top-7'
                                                  } ${
                                                    simSpan.leftPct < 14
                                                      ? 'left-0'
                                                      : simSpan.leftPct > 78
                                                      ? 'right-0'
                                                      : 'left-1/2 -translate-x-1/2'
                                                  } whitespace-nowrap px-2 py-0.5 rounded text-[10px] font-medium shadow-md z-50 ${
                                                    exceedsD3
                                                      ? 'bg-rose-700 text-white'
                                                      : 'bg-slate-900 text-white'
                                                  }`}
                                                >
                                                  {exceedsD3
                                                    ? `超出 D3(${gp.planD3Date}) 将被拦截`
                                                    : dragState.deltaWeeks === 0
                                                    ? `保持原周 (${previewStart.slice(5)}~${previewEnd.slice(5)})`
                                                    : `${dragState.deltaWeeks > 0 ? `后移 +${dragState.deltaWeeks}周` : `前移 ${dragState.deltaWeeks}周`} (${previewStart.slice(5)}~${previewEnd.slice(5)})`}
                                                </div>
                                              )}

                                              {/* 点击弹出微调菜单 */}
                                              {isPopoverOpen && !isDraggingThis && !st.isLocked && (
                                                <div
                                                  className={`absolute ${isBottomRow ? 'bottom-8' : 'top-8'} ${
                                                    simSpan.leftPct > 40 ? 'right-0' : 'left-0'
                                                  } z-50 bg-white border border-slate-200 rounded-lg shadow-xl p-2 flex items-center gap-1 whitespace-nowrap text-slate-800`}
                                                  onPointerDown={(e) => e.stopPropagation()}
                                                  onClick={(e) => e.stopPropagation()}
                                                >
                                                  <span className="text-[10px] font-mono text-slate-500 mr-1">
                                                    {st.simStartDate.slice(5)}~{st.simEndDate.slice(5)}
                                                  </span>
                                                  {[-28, -14, -7, 7, 14, 28].map((d) => (
                                                    <button
                                                      key={d}
                                                      type="button"
                                                      disabled={simBusy}
                                                      onClick={() => {
                                                        setActivePopoverStageId(null);
                                                        onShiftStage(gp.projectId, st, d);
                                                      }}
                                                      className="px-1.5 py-0.5 rounded bg-slate-100 hover:bg-indigo-600 hover:text-white text-[10px] font-medium cursor-pointer"
                                                    >
                                                      {d > 0 ? `+${d / 7}周` : `${d / 7}周`}
                                                    </button>
                                                  ))}
                                                  {st.isChanged && (
                                                    <button
                                                      type="button"
                                                      disabled={simBusy}
                                                      onClick={() => {
                                                        setActivePopoverStageId(null);
                                                        onResetStage(st.stageId);
                                                      }}
                                                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-rose-50 hover:bg-rose-600 hover:text-white text-rose-700 text-[10px] cursor-pointer"
                                                      title="还原此阶段"
                                                    >
                                                      <RotateCcw className="w-2.5 h-2.5" /> 还原
                                                    </button>
                                                  )}
                                                </div>
                                              )}
                                            </div>
                                          </React.Fragment>
                                        );
                                      })}
                                    </div>
                                  );
                                })}

                                {/* 窗口外阶段统一紧凑胶囊条 */}
                                {outWindow.length > 0 && (
                                  <div className="flex flex-wrap gap-1.5 px-2 pt-0.5">
                                    {outWindow.map(({ st, simSpan }: { st: any; simSpan: ReturnType<typeof dateSpanToPct> }) => (
                                      <div
                                        key={st.stageId}
                                        className={`px-2 py-0.5 rounded border text-[10px] flex items-center gap-1.5 ${
                                          st.isLocked
                                            ? 'bg-slate-100 border-slate-200 text-slate-400'
                                            : st.isChanged
                                            ? 'bg-indigo-50 border-indigo-300 text-indigo-800 font-medium'
                                            : 'bg-slate-50 border-slate-300 text-slate-600'
                                        }`}
                                      >
                                        <span>
                                          {simSpan.clippedLeft ? '← 窗口前' : '窗口后 →'} · {st.stageOrder}. {st.stageName} ({st.simStartDate.slice(5)}~{st.simEndDate.slice(5)})
                                        </span>
                                        {!st.isLocked && (
                                          <div className="flex items-center gap-0.5">
                                            {[-7, 7].map((d) => (
                                              <button
                                                key={d}
                                                type="button"
                                                disabled={simBusy}
                                                onClick={() => onShiftStage(gp.projectId, st, d)}
                                                className="px-1.5 py-0.5 rounded bg-white border border-slate-300 hover:bg-indigo-50 text-[10px] cursor-pointer"
                                              >
                                                {d > 0 ? '+1周' : '-1周'}
                                              </button>
                                            ))}
                                            {st.isChanged && (
                                              <button
                                                type="button"
                                                disabled={simBusy}
                                                onClick={() => onResetStage(st.stageId)}
                                                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-rose-50 border border-rose-200 hover:bg-rose-600 hover:text-white text-rose-700 text-[10px] cursor-pointer"
                                                title="还原此阶段"
                                              >
                                                <RotateCcw className="w-2.5 h-2.5" /> 还原
                                              </button>
                                            )}
                                          </div>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            );
                          })()
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
