import React, { useEffect, useMemo, useState } from 'react';
import { CheckSquare, Search, Square, UserPlus, X } from 'lucide-react';
import {
  calcStandardRate,
  DEFAULT_LEVEL_CONFIG,
  EXP_LEVELS,
  JOB_ROLES,
  ROLE_LABELS,
  type ExpLevel,
  type UserRole,
} from '../shared/domain';

export interface PendingWecomMember {
  userid: string;
  wxName: string;
  empNo?: string;
  department?: number[];
  deptPath?: string;
  conflictHint?: string;
}

export interface WecomImportPayloadItem {
  userid: string;
  empNo?: string;
  name: string;
  role: UserRole;
  createEngineer: boolean;
  jobRole: string;
  expLevel: string;
  resourceType: 'FLOAT' | 'CORE';
  homeBusiness: string;
  standardRate?: number;
  department: string;
  deptIds?: number[];
}

interface WecomPendingImportTableProps {
  members: PendingWecomMember[];
  departments: { id: number; name: string }[];
  businessLines: { id: number; name: string; is_active?: number }[];
  benchmarks: { exp_level: string; benchmark_rate: number; target_utilization?: number }[];
  busy?: boolean;
  onImport: (items: WecomImportPayloadItem[]) => Promise<void>;
}

interface RowDraft {
  checked: boolean;
  role: UserRole;
  createEngineer: boolean;
  jobRole: string;
  expLevel: string;
  resourceType: 'FLOAT' | 'CORE';
  homeBusiness: string;
  standardRate: string;
}

export const WecomPendingImportTable: React.FC<WecomPendingImportTableProps> = ({
  members,
  departments,
  businessLines,
  benchmarks,
  busy = false,
  onImport,
}) => {
  const [search, setSearch] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [rows, setRows] = useState<Record<string, RowDraft>>({});

  // 批量预设栏状态
  const [bulkRole, setBulkRole] = useState<UserRole>('engineer');
  const [bulkCreateEngineer, setBulkCreateEngineer] = useState<boolean>(true);
  const [bulkJobRole, setBulkJobRole] = useState<string>(JOB_ROLES[0] || '机械');
  const [bulkExpLevel, setBulkExpLevel] = useState<string>('工程师');
  const [bulkResourceType, setBulkResourceType] = useState<'FLOAT' | 'CORE'>('FLOAT');
  const [bulkHomeBusiness, setBulkHomeBusiness] = useState<string>('');

  const deptNameMap = useMemo(() => {
    const m = new Map<number, string>();
    for (const d of departments) m.set(d.id, d.name);
    return m;
  }, [departments]);

  const activeBizLines = useMemo(
    () => businessLines.filter((b) => b.is_active !== 0),
    [businessLines]
  );

  const benchmarkMap = useMemo(() => {
    const m = new Map<string, number>();
    for (const b of benchmarks) {
      const defUtil = DEFAULT_LEVEL_CONFIG[b.exp_level as ExpLevel]?.targetUtilization ?? 0.8;
      const util = Number(b.target_utilization || 0) > 0 ? Number(b.target_utilization) : defUtil;
      m.set(b.exp_level, calcStandardRate(Number(b.benchmark_rate || 350), util));
    }
    return m;
  }, [benchmarks]);

  useEffect(() => {
    setRows((prev) => {
      const next: Record<string, RowDraft> = {};
      for (const m of members) {
        next[m.userid] = prev[m.userid] || {
          checked: false,
          role: 'engineer',
          createEngineer: true,
          jobRole: JOB_ROLES[0] || '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          homeBusiness: '',
          standardRate: '',
        };
      }
      return next;
    });
    setErrorMsg('');
  }, [members]);

  const getDeptLabel = (deptIds?: number[]) => {
    if (!Array.isArray(deptIds) || deptIds.length === 0) return '-';
    return deptIds.map((id) => deptNameMap.get(id) || `#${id}`).join(' / ');
  };

  const filteredMembers = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return members;
    return members.filter((m) => {
      const deptLabel = getDeptLabel(m.department).toLowerCase();
      return (
        m.wxName.toLowerCase().includes(q) ||
        m.userid.toLowerCase().includes(q) ||
        String(m.empNo || '').toLowerCase().includes(q) ||
        String(m.deptPath || '').toLowerCase().includes(q) ||
        deptLabel.includes(q)
      );
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [members, search, deptNameMap]);

  const checkedUserIds = useMemo(
    () => members.filter((m) => rows[m.userid]?.checked).map((m) => m.userid),
    [members, rows]
  );

  const updateRow = (userid: string, patch: Partial<RowDraft>) => {
    setErrorMsg('');
    setRows((prev) => {
      const cur = prev[userid];
      if (!cur) return prev;
      return { ...prev, [userid]: { ...cur, ...patch } };
    });
  };

  const filteredIdSet = useMemo(
    () => new Set(filteredMembers.map((m) => m.userid)),
    [filteredMembers]
  );

  const hiddenCheckedCount = useMemo(
    () => checkedUserIds.filter((id) => !filteredIdSet.has(id)).length,
    [checkedUserIds, filteredIdSet]
  );

  const clearAllChecked = () => {
    setErrorMsg('');
    setRows((prev) => {
      const next = { ...prev };
      for (const uid of Object.keys(next)) {
        if (next[uid]) next[uid] = { ...next[uid], checked: false };
      }
      return next;
    });
  };

  const toggleAllFiltered = (checked: boolean) => {
    setErrorMsg('');
    setRows((prev) => {
      const next = { ...prev };
      for (const m of filteredMembers) {
        if (next[m.userid]) {
          next[m.userid] = { ...next[m.userid], checked };
        }
      }
      return next;
    });
  };

  const handleBulkApply = () => {
    if (checkedUserIds.length === 0) return;
    setErrorMsg('');
    const needEng = bulkRole === 'engineer' || (bulkRole === 'pm' && bulkCreateEngineer);
    setRows((prev) => {
      const next = { ...prev };
      for (const uid of checkedUserIds) {
        const cur = next[uid];
        if (!cur) continue;
        if (!needEng) {
          next[uid] = {
            ...cur,
            role: bulkRole,
            createEngineer: false,
            resourceType: 'FLOAT',
            homeBusiness: '',
          };
        } else {
          next[uid] = {
            ...cur,
            role: bulkRole,
            createEngineer: true,
            jobRole: bulkJobRole,
            expLevel: bulkExpLevel,
            resourceType: bulkResourceType,
            homeBusiness:
              bulkResourceType === 'CORE'
                ? bulkHomeBusiness || cur.homeBusiness
                : '',
          };
        }
      }
      return next;
    });
  };

  const handleSubmitImport = async () => {
    setErrorMsg('');
    const selected = members.filter((m) => rows[m.userid]?.checked);
    if (selected.length === 0) {
      setErrorMsg('请先勾选至少一名待建档成员');
      return;
    }

    for (const m of selected) {
      const r = rows[m.userid];
      const needEngProfile = r.role === 'engineer' || (r.role === 'pm' && r.createEngineer);
      if (needEngProfile && r.resourceType === 'CORE' && !r.homeBusiness.trim()) {
        setErrorMsg(`「${m.wxName}」设为 CORE 核心资源，请先选择归属业务线`);
        return;
      }
      if (needEngProfile && r.standardRate.trim() !== '') {
        const rateVal = Number(r.standardRate);
        if (!Number.isFinite(rateVal) || rateVal <= 0) {
          setErrorMsg(`「${m.wxName}」自定义单价须为大于 0 的有效数字`);
          return;
        }
      }
    }

    const payload: WecomImportPayloadItem[] = selected.map((m) => {
      const r = rows[m.userid];
      const needEngProfile = r.role === 'engineer' || (r.role === 'pm' && r.createEngineer);
      return {
        userid: m.userid,
        empNo: m.empNo || '',
        name: m.wxName || m.userid,
        role: r.role,
        createEngineer: needEngProfile,
        jobRole: r.jobRole,
        expLevel: r.expLevel,
        resourceType: needEngProfile ? r.resourceType : 'FLOAT',
        homeBusiness: needEngProfile && r.resourceType === 'CORE' ? r.homeBusiness : '',
        department: m.deptPath || getDeptLabel(m.department),
        deptIds: Array.isArray(m.department) ? m.department : [],
      };
    });

    try {
      await onImport(payload);
    } catch (err: any) {
      setErrorMsg(err?.message || '批量导入失败');
    }
  };

  return (
    <div className="bg-white rounded-lg border border-slate-200 p-3 space-y-2.5">
      {/* 顶部标题与搜索/全选 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-semibold text-slate-800 text-xs">
          待人工建档企微成员（共 {members.length} 人，已勾选{' '}
          <span className="text-indigo-600">{checkedUserIds.length}</span> 人
          {hiddenCheckedCount > 0 && (
            <span className="text-amber-600 ml-1">· 含 {hiddenCheckedCount} 名隐藏已选</span>
          )}
          ）
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索姓名 / 账号 / 部门"
              className="pl-7 pr-6 py-1 text-[11px] border border-slate-300 rounded-md w-44 focus:outline-none focus:border-indigo-500"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => toggleAllFiltered(true)}
            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] bg-slate-100 hover:bg-slate-200 text-slate-700 rounded cursor-pointer"
          >
            <CheckSquare className="w-3 h-3" /> 全选当前列表
          </button>
          <button
            type="button"
            onClick={() => toggleAllFiltered(false)}
            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] bg-white hover:bg-slate-100 text-slate-600 border border-slate-200 rounded cursor-pointer"
          >
            <Square className="w-3 h-3" /> 取消当前列表勾选
          </button>
          {checkedUserIds.length > 0 && (
            <button
              type="button"
              onClick={clearAllChecked}
              className="px-2 py-1 text-[11px] bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded cursor-pointer"
            >
              清空全部勾选
            </button>
          )}
        </div>
      </div>

      {/* 批量预设工具条 */}
      <div className="flex flex-wrap items-center gap-2 bg-indigo-50/60 border border-indigo-200/80 rounded-md px-2.5 py-2 text-[11px]">
        <span className="font-medium text-indigo-900 shrink-0">批量预设：</span>
        <select
          value={bulkRole}
          onChange={(e) => {
            const nextRole = e.target.value as UserRole;
            setBulkRole(nextRole);
            if (nextRole === 'engineer') {
              setBulkCreateEngineer(true);
            } else if (nextRole === 'pm') {
              setBulkCreateEngineer(true);
              if (bulkJobRole === (JOB_ROLES[0] || '机械')) {
                setBulkJobRole('项目工程师');
              }
            } else {
              setBulkCreateEngineer(false);
              setBulkResourceType('FLOAT');
              setBulkHomeBusiness('');
            }
          }}
          className="px-2 py-1 border border-slate-300 rounded bg-white"
        >
          {Object.entries(ROLE_LABELS).map(([k, v]) => (
            <option key={k} value={k}>
              角色：{v}
            </option>
          ))}
        </select>

        {bulkRole === 'pm' && (
          <label className="inline-flex items-center gap-1 px-2 py-1 rounded bg-amber-50 border border-amber-200 text-amber-900 cursor-pointer">
            <input
              type="checkbox"
              checked={bulkCreateEngineer}
              onChange={(e) => setBulkCreateEngineer(e.target.checked)}
              className="rounded border-amber-400 text-amber-600 cursor-pointer"
            />
            <span>兼工程师建档</span>
          </label>
        )}

        {(bulkRole === 'engineer' || (bulkRole === 'pm' && bulkCreateEngineer)) && (
          <>
            <select
              value={bulkJobRole}
              onChange={(e) => setBulkJobRole(e.target.value)}
              className="px-2 py-1 border border-slate-300 rounded bg-white"
            >
              {JOB_ROLES.map((r) => (
                <option key={r} value={r}>
                  岗位：{r}
                </option>
              ))}
            </select>
            <select
              value={bulkExpLevel}
              onChange={(e) => setBulkExpLevel(e.target.value)}
              className="px-2 py-1 border border-slate-300 rounded bg-white"
            >
              {EXP_LEVELS.map((l) => (
                <option key={l} value={l}>
                  等级：{l}
                </option>
              ))}
            </select>
            <select
              value={bulkResourceType}
              onChange={(e) => {
                const rt = e.target.value as 'FLOAT' | 'CORE';
                setBulkResourceType(rt);
                if (rt !== 'CORE') setBulkHomeBusiness('');
              }}
              className="px-2 py-1 border border-slate-300 rounded bg-white"
            >
              <option value="FLOAT">浮动弹性资源</option>
              <option value="CORE">CORE 核心资源</option>
            </select>
            {bulkResourceType === 'CORE' && (
              activeBizLines.length > 0 ? (
                <select
                  value={bulkHomeBusiness}
                  onChange={(e) => setBulkHomeBusiness(e.target.value)}
                  className="px-2 py-1 border border-indigo-300 rounded bg-white"
                >
                  <option value="">选择归属业务线 *</option>
                  {activeBizLines.map((b) => (
                    <option key={b.id} value={b.name}>
                      {b.name}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="px-2 py-1 rounded bg-amber-50 text-amber-700 border border-amber-200">
                  暂无启用业务线，请先在「业务线字典」新增
                </span>
              )
            )}
          </>
        )}

        <button
          type="button"
          disabled={checkedUserIds.length === 0 || busy}
          onClick={handleBulkApply}
          className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-300 text-white rounded font-medium cursor-pointer ml-auto"
        >
          批量应用到已勾选 ({checkedUserIds.length} 人)
        </button>
      </div>

      {/* 明细编辑表格 */}
      <div className="max-h-[380px] overflow-auto border border-slate-200 rounded-md">
        <table className="w-full min-w-[780px] text-[11px] text-left">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 sticky top-0 z-10">
            <tr>
              <th className="px-2.5 py-2 w-8 text-center">选</th>
              <th className="px-2.5 py-2">姓名 / 企微账号 / 部门</th>
              <th className="px-2.5 py-2">系统角色</th>
              <th className="px-2.5 py-2">主岗位</th>
              <th className="px-2.5 py-2">职级</th>
              <th className="px-2.5 py-2">资源类型 / 归属业务线</th>
              <th className="px-2.5 py-2 w-28">标准单价(元/h)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {filteredMembers.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-3 py-8 text-center text-slate-400">
                  没有匹配的待建档成员
                </td>
              </tr>
            ) : (
              filteredMembers.map((m) => {
                const draft = rows[m.userid] || {
                  checked: false,
                  role: 'engineer' as UserRole,
                  createEngineer: true,
                  jobRole: JOB_ROLES[0] || '机械',
                  expLevel: '工程师',
                  resourceType: 'FLOAT' as const,
                  homeBusiness: '',
                  standardRate: '',
                };
                const defaultRate = benchmarkMap.get(draft.expLevel) ?? 437.5;
                const isEng = draft.role === 'engineer' || (draft.role === 'pm' && draft.createEngineer);
                const missingCoreBiz =
                  draft.checked && isEng && draft.resourceType === 'CORE' && !draft.homeBusiness;

                return (
                  <tr
                    key={m.userid}
                    className={draft.checked ? 'bg-indigo-50/40' : 'hover:bg-slate-50'}
                  >
                    <td className="px-2.5 py-2 text-center">
                      <input
                        type="checkbox"
                        checked={draft.checked}
                        onChange={(e) => updateRow(m.userid, { checked: e.target.checked })}
                        className="rounded border-slate-300 text-indigo-600 cursor-pointer"
                      />
                    </td>
                    <td className="px-2.5 py-2">
                      <div className="font-medium text-slate-900 flex flex-wrap items-center gap-1">
                        <span>{m.wxName}</span>
                        <span className="font-mono text-slate-500">({m.userid})</span>
                        {m.empNo && (
                          <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 font-mono text-[10px]">
                            工号:{m.empNo}
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] text-slate-400 truncate max-w-[220px]" title={m.deptPath || getDeptLabel(m.department)}>
                        {m.deptPath || getDeptLabel(m.department)}
                      </div>
                      {m.conflictHint && (
                        <div className="text-[10px] text-amber-700 mt-0.5 max-w-[240px]">
                          {m.conflictHint}
                        </div>
                      )}
                    </td>
                    <td className="px-2.5 py-2 space-y-1">
                      <select
                        value={draft.role}
                        onChange={(e) => {
                          const nextRole = e.target.value as UserRole;
                          if (nextRole === 'engineer') {
                            updateRow(m.userid, { role: nextRole, createEngineer: true });
                          } else if (nextRole === 'pm') {
                            updateRow(m.userid, {
                              role: nextRole,
                              createEngineer: true,
                              jobRole:
                                draft.jobRole === (JOB_ROLES[0] || '机械')
                                  ? '项目工程师'
                                  : draft.jobRole,
                            });
                          } else {
                            updateRow(m.userid, {
                              role: nextRole,
                              createEngineer: false,
                              resourceType: 'FLOAT',
                              homeBusiness: '',
                            });
                          }
                        }}
                        className="px-2 py-1 border border-slate-300 rounded bg-white"
                      >
                        {Object.entries(ROLE_LABELS).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                      </select>
                      {draft.role === 'pm' && (
                        <label className="flex items-center gap-1 text-[10px] text-amber-800 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={draft.createEngineer}
                            onChange={(e) =>
                              updateRow(m.userid, {
                                createEngineer: e.target.checked,
                                ...(!e.target.checked ? { resourceType: 'FLOAT', homeBusiness: '' } : {}),
                              })
                            }
                            className="rounded border-amber-400 text-amber-600 cursor-pointer"
                          />
                          <span>兼工程师建档</span>
                        </label>
                      )}
                    </td>
                    {isEng ? (
                      <>
                        <td className="px-2.5 py-2">
                          <select
                            value={draft.jobRole}
                            onChange={(e) => updateRow(m.userid, { jobRole: e.target.value })}
                            className="px-2 py-1 border border-slate-300 rounded bg-white"
                          >
                            {JOB_ROLES.map((r) => (
                              <option key={r} value={r}>
                                {r}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="px-2.5 py-2">
                          <select
                            value={draft.expLevel}
                            onChange={(e) => updateRow(m.userid, { expLevel: e.target.value })}
                            className="px-2 py-1 border border-slate-300 rounded bg-white"
                          >
                            {EXP_LEVELS.map((l) => (
                              <option key={l} value={l}>
                                {l}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="px-2.5 py-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <select
                              value={draft.resourceType}
                              onChange={(e) => {
                                const rt = e.target.value as 'FLOAT' | 'CORE';
                                updateRow(m.userid, {
                                  resourceType: rt,
                                  homeBusiness: rt === 'CORE' ? draft.homeBusiness : '',
                                });
                              }}
                              className="px-2 py-1 border border-slate-300 rounded bg-white"
                            >
                              <option value="FLOAT">浮动弹性</option>
                              <option value="CORE">CORE 核心</option>
                            </select>
                            {draft.resourceType === 'CORE' && (
                              <select
                                value={draft.homeBusiness}
                                onChange={(e) =>
                                  updateRow(m.userid, { homeBusiness: e.target.value })
                                }
                                className={`px-2 py-1 border rounded bg-white ${
                                  missingCoreBiz
                                    ? 'border-rose-500 ring-1 ring-rose-300'
                                    : 'border-slate-300'
                                }`}
                              >
                                <option value="">选择归属业务线 *</option>
                                {activeBizLines.map((b) => (
                                  <option key={b.id} value={b.name}>
                                    {b.name}
                                  </option>
                                ))}
                              </select>
                            )}
                          </div>
                        </td>
                        <td className="px-2.5 py-2">
                          <span className="inline-block px-2 py-1 rounded bg-slate-100 text-slate-700 font-mono text-[11px] tabular-nums whitespace-nowrap">
                            ¥{defaultRate}/h（按等级统一）
                          </span>
                        </td>
                      </>
                    ) : (
                      <td colSpan={4} className="px-2.5 py-2 text-slate-400 italic">
                        非工程师仅开通系统登录账号并绑定企微（不新建工程师档案）
                      </td>
                    )}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {errorMsg && (
        <div className="px-3 py-1.5 rounded bg-rose-50 border border-rose-200 text-rose-700 text-[11px]">
          {errorMsg}
        </div>
      )}

      {/* 底部提交栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <span className="text-[11px] text-slate-500">
          导入后登录账号 = 企微工号（无工号时回退企微账号），初始密码默认{' '}
          <code className="font-mono text-slate-700">123456</code>
          ，并自动绑定企微与部门树（支持企微免登/扫码）。
        </span>
        <button
          type="button"
          disabled={busy || checkedUserIds.length === 0}
          onClick={handleSubmitImport}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-300 text-white rounded-lg text-xs font-medium cursor-pointer"
        >
          <UserPlus className="w-3.5 h-3.5" />
          一键导入已勾选的 {checkedUserIds.length} 名成员（建档 + 开号 + 绑企微）
        </button>
      </div>
    </div>
  );
};
