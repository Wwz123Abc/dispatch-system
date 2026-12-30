import React, { useEffect, useRef, useState } from 'react';
import { Download, BarChart3, AlertTriangle } from 'lucide-react';
import { apiFetch, downloadCsv, fmtPct } from '../api';
import { getCurrentMonthCode, getCurrentWeekCode } from '../shared/domain';

export const ReportsPage: React.FC = () => {
  const [tab, setTab] = useState<'project' | 'stage' | 'anomalies'>('project');
  const [series, setSeries] = useState('');
  const [lifecycle, setLifecycle] = useState<'all' | 'formal' | 'presales'>('all');
  const [anomMonth, setAnomMonth] = useState(getCurrentMonthCode);
  const [anomWeek, setAnomWeek] = useState(getCurrentWeekCode);
  const [templateSets, setTemplateSets] = useState<any[]>([]);
  const [projectVariance, setProjectVariance] = useState<any[]>([]);
  const [stageVariance, setStageVariance] = useState<any[]>([]);
  const [anomalies, setAnomalies] = useState<any>(null);
  const [loadErr, setLoadErr] = useState('');
  const varianceSeqRef = useRef(0);
  const anomaliesSeqRef = useRef(0);

  const loadVariance = async () => {
    const seq = ++varianceSeqRef.current;
    setLoadErr('');
    try {
      const vParams = new URLSearchParams();
      if (series) vParams.set('templateCategory', series);
      if (lifecycle !== 'all') vParams.set('lifecycle', lifecycle);
      const vQ = vParams.toString() ? `?${vParams.toString()}` : '';
      const [vRes, tsRes] = await Promise.all([
        apiFetch(`/api/reports/variance${vQ}`),
        apiFetch('/api/template-sets'),
      ]);
      if (seq !== varianceSeqRef.current) return;
      setProjectVariance(vRes.projectVariance || []);
      setStageVariance(vRes.stageVariance || []);
      setTemplateSets(tsRes.templateSets || []);
    } catch (err: any) {
      if (seq !== varianceSeqRef.current) return;
      setLoadErr(err?.message || '加载报表数据失败');
    }
  };

  const loadAnomalies = async () => {
    if (anomWeek && !/^\d{4}-W\d{2}$/i.test(anomWeek.trim())) return;
    const seq = ++anomaliesSeqRef.current;
    setLoadErr('');
    try {
      const aRes = await apiFetch(
        `/api/reports/anomalies?monthCode=${encodeURIComponent(anomMonth)}&weekCode=${encodeURIComponent(anomWeek)}`
      );
      if (seq !== anomaliesSeqRef.current) return;
      setAnomalies(aRes);
    } catch (err: any) {
      if (seq !== anomaliesSeqRef.current) return;
      setLoadErr(err?.message || '加载异常监控数据失败');
    }
  };

  useEffect(() => {
    loadVariance();
  }, [series, lifecycle]);

  useEffect(() => {
    loadAnomalies();
  }, [anomMonth, anomWeek]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-slate-900">
            四段工时差异分析与异常监控报表
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            不做岗位等级硬拦截，改用“模板标准 → 项目需求 → 派工 → 报工”四段差异看板定位偏差与未填报项
          </p>
        </div>
        {loadErr && (
          <div className="w-full p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700">
            {loadErr}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {tab === 'anomalies' ? (
            <>
              <input
                value={anomWeek}
                onChange={(e) => setAnomWeek(e.target.value)}
                placeholder="2026-W50"
                className="px-2.5 py-1.5 text-sm border border-slate-300 rounded-lg bg-white w-28 font-mono"
                title="异常核查周次"
              />
              <input
                type="month"
                value={anomMonth}
                onChange={(e) => setAnomMonth(e.target.value || getCurrentMonthCode())}
                className="px-2.5 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
                title="异常核查月份"
              />
            </>
          ) : (
            <>
              <select
                value={lifecycle}
                onChange={(e) => setLifecycle(e.target.value as 'all' | 'formal' | 'presales')}
                className="px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
              >
                <option value="all">全部项目（含售前）</option>
                <option value="formal">仅正式项目</option>
                <option value="presales">仅售前项目</option>
              </select>
              <select
                value={series}
                onChange={(e) => setSeries(e.target.value)}
                className="px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
              >
                <option value="">全部模板系列</option>
                {templateSets.map((s) => (
                  <option key={s.id} value={s.name}>{s.name}</option>
                ))}
              </select>
            </>
          )}
          <button
            onClick={() => {
              const p = new URLSearchParams();
              if (series) p.set('templateCategory', series);
              if (lifecycle !== 'all') p.set('lifecycle', lifecycle);
              const tplQ = p.toString() ? `?${p.toString()}` : '';
              downloadCsv(
                tab === 'stage'
                  ? `/api/exports/stage-variance${tplQ}`
                  : tab === 'anomalies'
                  ? `/api/exports/anomalies?monthCode=${encodeURIComponent(anomMonth)}&weekCode=${encodeURIComponent(anomWeek)}`
                  : `/api/exports/variance${tplQ}`,
                tab === 'stage'
                  ? 'stage_hours_variance.csv'
                  : tab === 'anomalies'
                  ? `anomalies_report_${anomMonth}.csv`
                  : 'project_hours_variance.csv'
              ).catch((err: any) => setLoadErr(err?.message || '导出报表失败'));
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 text-sm rounded-lg cursor-pointer"
          >
            <Download className="w-4 h-4" />
            导出 CSV
          </button>
        </div>
      </div>

      <div className="flex gap-2 overflow-x-auto whitespace-nowrap no-scrollbar border-b border-slate-200 text-sm">
        <button
          onClick={() => setTab('project')}
          className={`inline-flex items-center gap-1.5 px-4 py-2.5 font-medium border-b-2 -mb-px cursor-pointer ${
            tab === 'project'
              ? 'border-indigo-600 text-indigo-700'
              : 'border-transparent text-slate-500'
          }`}
        >
          <BarChart3 className="w-4 h-4" />
          项目四段差异分析 ({projectVariance.length})
        </button>
        <button
          onClick={() => setTab('stage')}
          className={`px-4 py-2.5 font-medium border-b-2 -mb-px cursor-pointer ${
            tab === 'stage'
              ? 'border-indigo-600 text-indigo-700'
              : 'border-transparent text-slate-500'
          }`}
        >
          阶段维度差异 ({stageVariance.length})
        </button>
        <button
          onClick={() => setTab('anomalies')}
          className={`inline-flex items-center gap-1.5 px-4 py-2.5 font-medium border-b-2 -mb-px cursor-pointer ${
            tab === 'anomalies'
              ? 'border-indigo-600 text-indigo-700'
              : 'border-transparent text-slate-500'
          }`}
        >
          <AlertTriangle className="w-4 h-4 text-amber-500" />
          异常清单汇总
        </button>
      </div>

      {tab === 'project' && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
          {projectVariance.length > 0 && (() => {
            const totDisp = projectVariance.reduce((s, v) => s + Number(v.dispatchHours || 0), 0);
            const totRep = projectVariance.reduce((s, v) => s + Number(v.reportedHours || 0), 0);
            const weightedRate = totDisp > 0 ? totRep / totDisp : 0;
            return (
              <div className="px-4 py-2.5 bg-slate-50/70 border-b border-slate-200 flex flex-wrap items-center gap-4 text-xs text-slate-600">
                <span>
                  合计派工：<strong className="text-indigo-700 tabular-nums">{totDisp.toFixed(1)}h</strong>
                </span>
                <span>
                  合计已报：<strong className="text-emerald-700 tabular-nums">{totRep.toFixed(1)}h</strong>
                </span>
                <span>
                  加权总报工完成率：<strong className="text-slate-900 tabular-nums">{fmtPct(weightedRate)}</strong>
                </span>
              </div>
            );
          })()}
          <table className="w-full min-w-[760px] text-xs text-left">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-3 py-3">项目名称 / 系列</th>
                <th className="px-3 py-3">模板标准</th>
                <th className="px-3 py-3">项目需求</th>
                <th className="px-3 py-3">派工工时</th>
                <th className="px-3 py-3">已报工时</th>
                <th className="px-3 py-3">需求−模板</th>
                <th className="px-3 py-3">派工−需求</th>
                <th className="px-3 py-3">报工−派工</th>
                <th className="px-3 py-3">报工完成率</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 tabular-nums">
              {projectVariance.map((v) => (
                <tr key={v.projectId}>
                  <td className="px-3 py-3">
                    <div className="font-medium text-slate-900 flex items-center gap-1.5">
                      {v.isPresales && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 font-semibold">
                          售前
                        </span>
                      )}
                      <span>{v.projectName}</span>
                    </div>
                    <div className="text-slate-500">
                      {v.templateCategory} · {v.currentStage}
                      {v.hasZeroUnfilled && (
                        <span className="ml-1.5 text-amber-700">(含0值待补录)</span>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-3">{v.templateHours}h</td>
                  <td className="px-3 py-3">{v.demandHours}h</td>
                  <td className="px-3 py-3 font-medium text-indigo-700">{v.dispatchHours}h</td>
                  <td className="px-3 py-3 font-medium text-emerald-700">{v.reportedHours}h</td>
                  <td className="px-3 py-3">{v.demandMinusTemplate}h</td>
                  <td className="px-3 py-3">{v.dispatchMinusDemand}h</td>
                  <td className="px-3 py-3 text-rose-600">{v.reportedMinusDispatch}h</td>
                  <td className="px-3 py-3 font-semibold">{fmtPct(v.reportCompletionRate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'stage' && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
          <table className="w-full min-w-[680px] text-xs text-left">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-3 py-3">项目名称</th>
                <th className="px-3 py-3">阶段名称 / 状态</th>
                <th className="px-3 py-3">阶段需求</th>
                <th className="px-3 py-3">阶段派工</th>
                <th className="px-3 py-3">阶段已报</th>
                <th className="px-3 py-3">报工−派工差异</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 tabular-nums">
              {stageVariance.map((s, idx) => (
                <tr key={idx}>
                  <td className="px-3 py-2.5 font-medium text-slate-800">
                    <div className="flex items-center gap-1.5">
                      {s.isPresales && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 font-semibold">
                          售前
                        </span>
                      )}
                      <span>{s.project_name}</span>
                    </div>
                  </td>
                  <td className="px-3 py-2.5">
                    {s.stage_order === 999 ? '孤儿' : `${s.stage_order}.`} {s.stage_name}{' '}
                    <span className={s.stage_order === 999 ? 'text-amber-600 font-medium' : 'text-slate-400'}>
                      ({s.stage_status})
                    </span>
                  </td>
                  <td className="px-3 py-2.5">{s.stage_demand_hours}h</td>
                  <td className="px-3 py-2.5">{s.stage_dispatch_hours}h</td>
                  <td className="px-3 py-2.5">{s.stage_reported_hours}h</td>
                  <td className="px-3 py-2.5 text-rose-600">
                    {s.stage_reported_minus_dispatch}h
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'anomalies' && anomalies && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
          <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2">
            <h3 className="font-semibold text-rose-700">
              阶段节点逾期预警 ({(anomalies.overdueStages || []).length})
            </h3>
            {(anomalies.overdueStages || []).length === 0 ? (
              <div className="text-slate-400">暂无已维护排期的阶段逾期</div>
            ) : (
              anomalies.overdueStages.map((x: any, idx: number) => (
                <div key={`${x.project_code}-${x.stage_order}-${idx}`} className="p-2.5 bg-rose-50 rounded-lg border border-rose-200">
                  <strong>{x.project_code}</strong> · {x.project_name} · {x.stage_name}（计划截止 {x.plan_end_date} · 已逾期 {x.overdue_days} 天）
                </div>
              ))
            )}
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2">
            <h3 className="font-semibold text-rose-700">
              超派工待协调 ({anomalies.overDispatched.length})
            </h3>
            {anomalies.overDispatched.map((x: any) => (
              <div key={x.dispatch_code} className="p-2.5 bg-rose-50 rounded-lg border border-rose-200">
                <strong>{x.dispatch_code}</strong> · {x.engineer_name} · {x.project_name} ({x.dispatch_hours}h)
              </div>
            ))}
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2">
            <h3 className="font-semibold text-amber-700">
              逾期未完成派工 ({anomalies.overdueDispatches.length})
            </h3>
            {anomalies.overdueDispatches.map((x: any) => (
              <div key={x.dispatch_code} className="p-2.5 bg-amber-50 rounded-lg border border-amber-200">
                <strong>{x.dispatch_code}</strong> · {x.engineer_name} · {x.project_name} (截止 {x.due_date})
              </div>
            ))}
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2">
            <h3 className="font-semibold text-slate-800">
              高闲置工时预警 (≥40h) ({anomalies.highIdleEngineers.length})
            </h3>
            {anomalies.highIdleEngineers.map((x: any, i: number) => (
              <div key={i} className="p-2.5 bg-slate-50 rounded-lg border border-slate-200">
                {x.engineer_name} ({x.month_code}) · 闲置 {x.idle_hours}h / 利用率 {fmtPct(x.utilization_rate)}
              </div>
            ))}
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2">
            <h3 className="font-semibold text-indigo-700">
              Core 跨业务待批借用 ({anomalies.pendingBorrows.length})
            </h3>
            {anomalies.pendingBorrows.map((x: any) => (
              <div key={x.approval_code} className="p-2.5 bg-indigo-50 rounded-lg border border-indigo-200">
                <strong>{x.approval_code}</strong> · {x.engineer_name} → {x.project_name}
              </div>
            ))}
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2">
            <h3 className="font-semibold text-rose-700">
              考勤超报预警 ({(anomalies.overReportedEngineers || []).length})
            </h3>
            {(anomalies.overReportedEngineers || []).length === 0 ? (
              <div className="text-slate-400">暂无超报异常</div>
            ) : (
              anomalies.overReportedEngineers.map((x: any) => (
                <div key={x.engineer_code} className="p-2.5 bg-rose-50 rounded-lg border border-rose-200">
                  {x.engineer_name} ({x.month_code}) · 已报 {x.total_reported_hours}h &gt; 考勤 {x.attendance_available_hours}h（超 {x.exceed_hours}h）
                </div>
              ))
            )}
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2">
            <h3 className="font-semibold text-amber-700">
              考勤漏报预警 ({(anomalies.underReportedEngineers || []).length})
            </h3>
            {(anomalies.underReportedEngineers || []).length === 0 ? (
              <div className="text-slate-400">暂无漏报异常</div>
            ) : (
              anomalies.underReportedEngineers.map((x: any) => (
                <div key={x.engineer_code} className="p-2.5 bg-amber-50 rounded-lg border border-amber-200">
                  {x.engineer_name} ({x.month_code}) · 已报 {x.total_reported_hours}h / 考勤 {x.attendance_available_hours}h（缺口 {x.missing_hours}h）
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};
