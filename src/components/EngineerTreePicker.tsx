import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Building2,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Folder,
  FolderOpen,
  RefreshCw,
  Search,
  Square,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import { JOB_ROLES } from '../shared/domain';
import type { WecomDeptItem } from './WecomDeptTreePicker';

interface DeptNode {
  id: number;
  name: string;
  parentid: number;
  order: number;
  depth: number;
  children: DeptNode[];
  subtreeIds: Set<number>;
  breadcrumb: string[];
}

export interface EngineerTreePickerProps {
  engineers: any[];
  departments: WecomDeptItem[];
  engineerDeptMap?: Record<number, number[]>;
  value?: string;
  onChange?: (engineerId: string, engineerObj: any | null) => void;
  multiple?: boolean;
  selectedIds?: number[];
  onChangeMultiple?: (ids: number[], engineers: any[]) => void;
  placeholder?: string;
  projectBusiness?: string;
  existingMemberIds?: number[];
  onlyResourceType?: 'CORE' | 'FLOAT';
  preferredJobRole?: string;
  onRefreshOrgTree?: () => Promise<void>;
  refreshingOrg?: boolean;
  orgSource?: string;
  showRate?: boolean;
  rateFormatter?: (eng: any) => number;
  required?: boolean;
  className?: string;
}

function highlightMatch(text: string, query: string): React.ReactNode {
  const q = query.trim();
  if (!q || !text) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="bg-amber-200/80 text-slate-900 rounded px-0.5">{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

function resolveLiveStatus(e: any) {
  const isActive = Number(e.is_active ?? 1) !== 0;
  const attendance =
    e.attendanceStatus ||
    (!isActive ? '已停用' : e.status === '休假' ? '休假' : e.status === '出差' ? '出差' : '在岗');
  const hasOccupancy =
    (Array.isArray(e.activeProjects) && e.activeProjects.length > 0) ||
    Number(e.currentWeekDispatchHours || 0) > 0;
  const occupancy =
    e.occupancyStatus ||
    (!isActive ? '已停用' : attendance === '休假' ? '休假' : hasOccupancy ? '项目占用中' : '待派中');
  return { isActive, attendance, occupancy };
}

export const EngineerTreePicker: React.FC<EngineerTreePickerProps> = ({
  engineers,
  departments,
  engineerDeptMap,
  value = '',
  onChange,
  multiple = false,
  selectedIds = [],
  onChangeMultiple,
  placeholder = '按企微组织树或姓名/工号选择工程师...',
  projectBusiness,
  existingMemberIds = [],
  onlyResourceType,
  preferredJobRole,
  onRefreshOrgTree,
  refreshingOrg = false,
  orgSource,
  showRate = true,
  rateFormatter,
  required = false,
  className = '',
}) => {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [selectedDeptKey, setSelectedDeptKey] = useState<'ALL' | 'UNBOUND' | number>('ALL');
  const [onlyIdle, setOnlyIdle] = useState(false);
  const [roleFilter, setRoleFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState<'ALL' | 'CORE' | 'FLOAT'>(onlyResourceType || 'ALL');
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set());
  const [manualCollapsedIds, setManualCollapsedIds] = useState<Set<number>>(new Set());
  const [draftIds, setDraftIds] = useState<Set<number>>(() => new Set(selectedIds.map(Number)));
  const [batchSelectHint, setBatchSelectHint] = useState('');

  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current && multiple) {
      setDraftIds(new Set((selectedIds || []).map((x) => Number(x))));
    }
    wasOpenRef.current = open;
  }, [open, multiple, selectedIds]);

  useEffect(() => {
    setTypeFilter(onlyResourceType || 'ALL');
  }, [onlyResourceType]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.stopImmediatePropagation();
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  const existingSet = useMemo(
    () => new Set(existingMemberIds.map((x) => Number(x))),
    [existingMemberIds]
  );

  // Build department tree + path lookup
  const { roots, nodeMap, allParentIds } = useMemo(() => {
    const byId = new Map<number, WecomDeptItem>();
    for (const d of departments || []) {
      byId.set(Number(d.id), { ...d, id: Number(d.id), parentid: Number(d.parentid || 0) });
    }
    const childrenByParent = new Map<number, WecomDeptItem[]>();
    const rootItems: WecomDeptItem[] = [];

    for (const d of byId.values()) {
      if (d.parentid === 0 || !byId.has(d.parentid) || d.parentid === d.id) {
        rootItems.push(d);
      } else {
        const list = childrenByParent.get(d.parentid) || [];
        list.push(d);
        childrenByParent.set(d.parentid, list);
      }
    }

    const sortItems = (items: WecomDeptItem[]) =>
      [...items].sort((a, b) => {
        const ordDiff = Number(b.order ?? 0) - Number(a.order ?? 0);
        return ordDiff !== 0 ? ordDiff : a.id - b.id;
      });

    const builtMap = new Map<number, DeptNode>();
    const parentSet = new Set<number>();
    const visited = new Set<number>();

    const buildNode = (item: WecomDeptItem, depth: number, pathNames: string[]): DeptNode => {
      visited.add(item.id);
      const breadcrumb = [...pathNames, item.name];
      const rawChildren = sortItems(childrenByParent.get(item.id) || []).filter(
        (c) => !visited.has(c.id)
      );
      const children = rawChildren.map((c) => buildNode(c, depth + 1, breadcrumb));
      const subtreeIds = new Set<number>([item.id]);
      for (const ch of children) {
        for (const cid of ch.subtreeIds) subtreeIds.add(cid);
      }
      if (children.length > 0) parentSet.add(item.id);
      const node: DeptNode = {
        id: item.id,
        name: item.name,
        parentid: item.parentid,
        order: Number(item.order || 0),
        depth,
        children,
        subtreeIds,
        breadcrumb,
      };
      builtMap.set(item.id, node);
      return node;
    };

    const rootNodes = sortItems(rootItems).map((r) => buildNode(r, 0, []));
    return { roots: rootNodes, nodeMap: builtMap, allParentIds: parentSet };
  }, [departments]);

  // Expand first 2 levels by default when departments load
  useEffect(() => {
    if (roots.length === 0) return;
    const init = new Set<number>();
    for (const r of roots) {
      init.add(r.id);
      for (const c of r.children) init.add(c.id);
    }
    setExpandedIds(init);
  }, [roots]);

  // Resolve department IDs for each active engineer
  const activeEngineers = useMemo(
    () => (engineers || []).filter((e) => Number(e.is_active ?? 1) !== 0),
    [engineers]
  );

  const engDeptLookup = useMemo(() => {
    const map = new Map<number, { deptIds: number[]; deptPath: string }>();
    for (const e of activeEngineers) {
      const eid = Number(e.id);
      const fromMap = engineerDeptMap?.[eid] || [];
      const fromEng = Array.isArray(e.wecom_dept_ids) ? e.wecom_dept_ids.map(Number) : [];
      const rawIds = fromMap.length > 0 ? fromMap : fromEng;
      const validIds = rawIds.filter((id: number) => nodeMap.has(Number(id)));

      let deptPath = '';
      if (validIds.length > 0) {
        let best: string[] = [];
        for (const did of validIds) {
          const n = nodeMap.get(Number(did));
          if (n && n.breadcrumb.length >= best.length) best = n.breadcrumb;
        }
        deptPath = best.slice(-2).join(' / ');
      } else if (e.department) {
        deptPath = String(e.department);
      }

      map.set(eid, { deptIds: validIds, deptPath });
    }
    return map;
  }, [activeEngineers, engineerDeptMap, nodeMap]);

  // Filter by top bar criteria (search + onlyIdle + roleFilter + typeFilter)
  const criteriaFiltered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return activeEngineers.filter((e) => {
      if (onlyResourceType && e.resource_type !== onlyResourceType) return false;
      if (!onlyResourceType && typeFilter !== 'ALL' && e.resource_type !== typeFilter) return false;
      if (roleFilter && e.job_role !== roleFilter) return false;
      if (onlyIdle) {
        const live = resolveLiveStatus(e);
        if (!(live.attendance === '在岗' && live.occupancy === '待派中')) return false;
      }
      if (q) {
        const dInfo = engDeptLookup.get(Number(e.id));
        const tags = Array.isArray(e.skill_tags) ? e.skill_tags.join(' ') : '';
        const haystack = [
          e.name,
          e.engineer_code,
          e.wecom_userid,
          e.job_role,
          e.exp_level,
          e.home_business,
          dInfo?.deptPath || '',
          tags,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [activeEngineers, onlyResourceType, typeFilter, roleFilter, onlyIdle, search, engDeptLookup]);

  // Count per department subtree and unbound count
  const { deptCounts, unboundCount } = useMemo(() => {
    const counts = new Map<number, number>();
    let unbound = 0;
    for (const e of criteriaFiltered) {
      const ids = engDeptLookup.get(Number(e.id))?.deptIds || [];
      if (ids.length === 0) {
        unbound += 1;
        continue;
      }
      const countedForEng = new Set<number>();
      for (const did of ids) {
        // Walk up or check all nodes whose subtreeIds contains did
        for (const [nodeId, node] of nodeMap.entries()) {
          if (node.subtreeIds.has(did) && !countedForEng.has(nodeId)) {
            countedForEng.add(nodeId);
            counts.set(nodeId, (counts.get(nodeId) || 0) + 1);
          }
        }
      }
    }
    return { deptCounts: counts, unboundCount: unbound };
  }, [criteriaFiltered, engDeptLookup, nodeMap]);

  // Filter by selected department node & smart sort
  const displayedEngineers = useMemo(() => {
    const list = criteriaFiltered.filter((e) => {
      if (selectedDeptKey === 'ALL') return true;
      const ids = engDeptLookup.get(Number(e.id))?.deptIds || [];
      if (selectedDeptKey === 'UNBOUND') return ids.length === 0;
      const node = nodeMap.get(selectedDeptKey);
      if (!node) return true;
      return ids.some((did) => node.subtreeIds.has(did));
    });

    return [...list].sort((a, b) => {
      const aIn = existingSet.has(Number(a.id)) ? 1 : 0;
      const bIn = existingSet.has(Number(b.id)) ? 1 : 0;
      if (aIn !== bIn) return aIn - bIn;

      const aLive = resolveLiveStatus(a);
      const bLive = resolveLiveStatus(b);
      const rank = (live: ReturnType<typeof resolveLiveStatus>) =>
        live.attendance === '在岗' && live.occupancy === '待派中'
          ? 0
          : live.attendance === '在岗'
            ? 1
            : live.attendance === '出差'
              ? 2
              : 3;
      const rDiff = rank(aLive) - rank(bLive);
      if (rDiff !== 0) return rDiff;

      if (projectBusiness) {
        const aCross =
          a.resource_type === 'CORE' &&
          (a.home_business || '').trim() !== projectBusiness.trim()
            ? 1
            : 0;
        const bCross =
          b.resource_type === 'CORE' &&
          (b.home_business || '').trim() !== projectBusiness.trim()
            ? 1
            : 0;
        if (aCross !== bCross) return aCross - bCross;
      }

      return String(a.engineer_code || '').localeCompare(String(b.engineer_code || ''));
    });
  }, [criteriaFiltered, selectedDeptKey, engDeptLookup, nodeMap, existingSet, projectBusiness]);

  const selectedEngineer = useMemo(
    () =>
      !multiple
        ? activeEngineers.find((e) => String(e.id) === String(value)) ||
          (engineers || []).find((e) => String(e.id) === String(value)) ||
          null
        : null,
    [activeEngineers, engineers, value, multiple]
  );

  const selectedEngineersList = useMemo(() => {
    if (!multiple) return [];
    const idSet = new Set((selectedIds || []).map(Number));
    return activeEngineers.filter((e) => idSet.has(Number(e.id)));
  }, [activeEngineers, selectedIds, multiple]);

  const draftEngineersList = useMemo(() => {
    if (!multiple) return [];
    return activeEngineers.filter((e) => draftIds.has(Number(e.id)));
  }, [activeEngineers, draftIds, multiple]);

  const toggleExpand = (id: number) => {
    if (search.trim()) {
      setManualCollapsedIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
      return;
    }
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  useEffect(() => {
    if (!search.trim()) setManualCollapsedIds(new Set());
  }, [search]);

  const renderDeptNode = (node: DeptNode): React.ReactNode => {
    const cnt = deptCounts.get(node.id) || 0;
    const hasChildren = node.children.length > 0;
    const isExpanded = search.trim()
      ? cnt > 0 && !manualCollapsedIds.has(node.id)
      : expandedIds.has(node.id);
    const isSelected = selectedDeptKey === node.id;

    return (
      <div key={node.id}>
        <div
          className={`flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs cursor-pointer transition-colors ${
            isSelected
              ? 'bg-indigo-600 text-white font-medium'
              : cnt === 0
                ? 'text-slate-400 hover:bg-slate-100'
                : 'text-slate-700 hover:bg-slate-100'
          }`}
          style={{ paddingLeft: `${8 + node.depth * 14}px` }}
          onClick={() => setSelectedDeptKey(node.id)}
        >
          {hasChildren ? (
            <button
              type="button"
              onClick={(ev) => {
                ev.stopPropagation();
                toggleExpand(node.id);
              }}
              className={`p-0.5 rounded ${isSelected ? 'hover:bg-indigo-500' : 'hover:bg-slate-200'}`}
            >
              {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            </button>
          ) : (
            <span className="w-4 shrink-0" />
          )}
          {hasChildren ? (
            isExpanded ? (
              <FolderOpen className="w-3.5 h-3.5 shrink-0 opacity-80" />
            ) : (
              <Folder className="w-3.5 h-3.5 shrink-0 opacity-80" />
            )
          ) : (
            <Building2 className="w-3.5 h-3.5 shrink-0 opacity-70" />
          )}
          <span className="truncate flex-1">{highlightMatch(node.name, search)}</span>
          <span
            className={`text-[10px] px-1.5 py-0.2 rounded-full tabular-nums ${
              isSelected ? 'bg-indigo-500 text-white' : 'bg-slate-200/80 text-slate-600'
            }`}
          >
            {cnt}
          </span>
        </div>
        {hasChildren && isExpanded && (
          <div>{node.children.map((ch) => renderDeptNode(ch))}</div>
        )}
      </div>
    );
  };

  return (
    <div className={className}>
      {/* Trigger button */}
      <div
        onClick={() => {
          setBatchSelectHint('');
          setOpen(true);
        }}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setBatchSelectHint('');
            setOpen(true);
          }
        }}
        className={`w-full px-2.5 py-2 border rounded-lg bg-white hover:border-indigo-400 transition-colors cursor-pointer flex items-center justify-between gap-2 text-xs min-h-[36px] ${
          required && !(multiple ? selectedIds.length > 0 : Boolean(value))
            ? 'border-amber-300'
            : 'border-slate-300'
        }`}
      >
        {multiple ? (
          selectedEngineersList.length > 0 ? (
            <div className="flex items-center gap-1.5 flex-wrap min-w-0 flex-1">
              <span className="px-2 py-0.5 rounded bg-indigo-100 text-indigo-800 font-semibold text-[11px]">
                已选 {selectedEngineersList.length} 人
              </span>
              <span className="text-slate-700 truncate">
                {selectedEngineersList
                  .slice(0, 4)
                  .map((e) => `${e.name}(${e.engineer_code})`)
                  .join('、')}
                {selectedEngineersList.length > 4 ? ` 等 ${selectedEngineersList.length} 人` : ''}
              </span>
            </div>
          ) : (
            <span className="text-slate-400 truncate flex-1">{placeholder}</span>
          )
        ) : selectedEngineer ? (
          <div className="flex items-center gap-1.5 flex-wrap min-w-0 flex-1">
            <span className="font-medium text-slate-900 truncate">{selectedEngineer.name}</span>
            <span className="font-mono text-[11px] text-slate-500">{selectedEngineer.engineer_code}</span>
            <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 text-[10px]">
              {selectedEngineer.job_role}·{selectedEngineer.exp_level}
            </span>
            <span
              className={`px-1.5 py-0.5 rounded text-[10px] ${
                selectedEngineer.resource_type === 'CORE'
                  ? 'bg-indigo-50 text-indigo-700'
                  : 'bg-emerald-50 text-emerald-700'
              }`}
            >
              {selectedEngineer.resource_type === 'CORE'
                ? `Core·${selectedEngineer.home_business}`
                : '浮动'}
            </span>
            {Number(selectedEngineer.is_active ?? 1) === 0 && (
              <span className="px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 text-[10px]">
                已停用
              </span>
            )}
            {showRate && selectedEngineer.standard_rate && (
              <span className="text-[11px] text-slate-500 tabular-nums">
                ¥{rateFormatter ? rateFormatter(selectedEngineer) : selectedEngineer.standard_rate}/h
              </span>
            )}
          </div>
        ) : (
          <span className="text-slate-400 truncate flex-1">{placeholder}</span>
        )}
        <div className="flex items-center gap-1 shrink-0">
          {((multiple && selectedIds.length > 0) || (!multiple && value)) && !required && (
            <button
              type="button"
              onClick={(ev) => {
                ev.stopPropagation();
                if (multiple) {
                  onChangeMultiple?.([], []);
                } else {
                  onChange?.('', null);
                }
              }}
              className="p-0.5 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-600"
              title="清空选择"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
          <Users className="w-3.5 h-3.5 text-indigo-500" />
        </div>
      </div>

      {/* Modal */}
      {open && (
        <div
          className="fixed inset-0 z-[70] bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-3 sm:p-5"
          onClick={() => setOpen(false)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-5xl max-h-[88vh] flex flex-col overflow-hidden"
            onClick={(ev) => ev.stopPropagation()}
          >
            {/* Header */}
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-3 bg-slate-50/70">
              <div className="flex items-center gap-2 min-w-0">
                <Building2 className="w-5 h-5 text-indigo-600 shrink-0" />
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    按企业微信组织架构树 / 姓名工号选择工程师
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    支持按部门层级浏览、姓名 / 工号 / 企微账号 / 技能模糊搜索，实时显示在手占用状态
                    {orgSource === 'demo' ? '（当前为本机测试企微组织树）' : ''}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                {onRefreshOrgTree && (
                  <button
                    type="button"
                    disabled={refreshingOrg}
                    onClick={() => onRefreshOrgTree()}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs bg-white border border-slate-300 hover:bg-slate-50 rounded-lg text-slate-700 disabled:opacity-50 cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${refreshingOrg ? 'animate-spin' : ''}`} />
                    <span>{refreshingOrg ? '同步中...' : '刷新企微架构'}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Search & Filters */}
            <div className="px-5 py-3 border-b border-slate-200 flex flex-wrap items-center gap-2 bg-white text-xs">
              <div className="relative flex-1 min-w-[220px]">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  autoFocus
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="输入姓名、工号(如 ENG-001)、企微账号、部门或技能标签搜索..."
                  className="w-full pl-9 pr-8 py-1.5 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => setSearch('')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={() => setOnlyIdle((v) => !v)}
                className={`px-2.5 py-1.5 rounded-lg border font-medium cursor-pointer ${
                  onlyIdle
                    ? 'bg-teal-600 text-white border-teal-600'
                    : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                }`}
              >
                仅看空闲待派
              </button>

              {preferredJobRole && (
                <button
                  type="button"
                  onClick={() => setRoleFilter((r) => (r === preferredJobRole ? '' : preferredJobRole))}
                  className={`px-2.5 py-1.5 rounded-lg border font-medium cursor-pointer ${
                    roleFilter === preferredJobRole
                      ? 'bg-indigo-600 text-white border-indigo-600'
                      : 'bg-indigo-50 text-indigo-700 border-indigo-200 hover:bg-indigo-100'
                  }`}
                >
                  匹配需求：{preferredJobRole}
                </button>
              )}

              <select
                value={roleFilter}
                onChange={(e) => setRoleFilter(e.target.value)}
                className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
              >
                <option value="">全部岗位</option>
                {JOB_ROLES.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>

              {!onlyResourceType && (
                <div className="flex items-center bg-slate-100 p-0.5 rounded-lg">
                  {(['ALL', 'CORE', 'FLOAT'] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setTypeFilter(t)}
                      className={`px-2.5 py-1 rounded-md cursor-pointer ${
                        typeFilter === t ? 'bg-white text-slate-900 shadow-sm font-medium' : 'text-slate-600'
                      }`}
                    >
                      {t === 'ALL' ? '全部' : t === 'CORE' ? 'Core' : '浮动'}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Body: Left WeCom Dept Tree + Right Engineer List */}
            <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-12 overflow-hidden">
              {/* Left Tree */}
              <div className="md:col-span-4 border-b md:border-b-0 md:border-r border-slate-200 bg-slate-50/50 flex flex-col min-h-[180px] max-h-[240px] md:max-h-none overflow-hidden">
                <div className="px-3 py-2 border-b border-slate-200 flex items-center justify-between text-[11px] text-slate-600">
                  <span className="font-semibold">企业微信部门树</span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        setExpandedIds(new Set(allParentIds));
                        setManualCollapsedIds(new Set());
                      }}
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-white border border-slate-200 hover:bg-slate-100 cursor-pointer"
                      title="展开全部"
                    >
                      <ChevronsUpDown className="w-3 h-3" /> 展开
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const rootSet = new Set(roots.map((r) => r.id));
                        setExpandedIds(rootSet);
                        setManualCollapsedIds(new Set(Array.from(allParentIds).filter((pid) => !rootSet.has(pid))));
                      }}
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-white border border-slate-200 hover:bg-slate-100 cursor-pointer"
                      title="收起至一级"
                    >
                      <ChevronsDownUp className="w-3 h-3" /> 收起
                    </button>
                  </div>
                </div>

                <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
                  <div
                    onClick={() => setSelectedDeptKey('ALL')}
                    className={`flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs cursor-pointer ${
                      selectedDeptKey === 'ALL'
                        ? 'bg-indigo-600 text-white font-medium'
                        : 'text-slate-800 hover:bg-slate-100 font-medium'
                    }`}
                  >
                    <span>全部部门人员</span>
                    <span
                      className={`text-[10px] px-1.5 py-0.2 rounded-full tabular-nums ${
                        selectedDeptKey === 'ALL' ? 'bg-indigo-500 text-white' : 'bg-slate-200 text-slate-700'
                      }`}
                    >
                      {criteriaFiltered.length}
                    </span>
                  </div>

                  {roots.length === 0 ? (
                    <div className="p-3 text-[11px] text-slate-400 text-center">
                      暂无企微部门缓存（可在上方点「刷新企微架构」或直接右侧搜索姓名/工号）
                    </div>
                  ) : (
                    roots.map((r) => renderDeptNode(r))
                  )}

                  {(unboundCount > 0 || selectedDeptKey === 'UNBOUND') && (
                    <div
                      onClick={() => setSelectedDeptKey('UNBOUND')}
                      className={`flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs cursor-pointer mt-1 border-t border-slate-200/80 pt-2 ${
                        selectedDeptKey === 'UNBOUND'
                          ? 'bg-indigo-600 text-white font-medium'
                          : 'text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      <span>未归属部门 / 待绑企微</span>
                      <span
                        className={`text-[10px] px-1.5 py-0.2 rounded-full tabular-nums ${
                          selectedDeptKey === 'UNBOUND' ? 'bg-indigo-500 text-white' : 'bg-slate-200 text-slate-700'
                        }`}
                      >
                        {unboundCount}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* Right List */}
              <div className="md:col-span-8 flex flex-col min-h-0 overflow-hidden bg-white">
                <div className="px-4 py-2 border-b border-slate-100 flex items-center justify-between gap-2 text-[11px] text-slate-500">
                  <span>
                    匹配到 <strong className="text-slate-800">{displayedEngineers.length}</strong> 名在职工程师
                    {multiple ? '（勾选多选后点击底部确认）' : '（点击即可选中）'}
                  </span>
                  {multiple ? (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          let skippedCross = 0;
                          let skippedLeave = 0;
                          const next = new Set(draftIds);
                          for (const eng of displayedEngineers) {
                            const eid = Number(eng.id);
                            if (existingSet.has(eid)) continue;
                            const isCrossCore =
                              Boolean(projectBusiness) &&
                              eng.resource_type === 'CORE' &&
                              (eng.home_business || '').trim() !== (projectBusiness || '').trim();
                            if (isCrossCore) {
                              skippedCross += 1;
                              continue;
                            }
                            if (eng.status === '休假') {
                              skippedLeave += 1;
                              continue;
                            }
                            next.add(eid);
                          }
                          setDraftIds(next);
                          const parts: string[] = [];
                          if (skippedCross > 0) parts.push(`${skippedCross} 名跨业务 Core 需先借用审批`);
                          if (skippedLeave > 0) parts.push(`${skippedLeave} 名休假人员`);
                          setBatchSelectHint(parts.length > 0 ? `已跳过 ${parts.join('、')}` : '');
                        }}
                        className="text-indigo-600 hover:underline font-medium cursor-pointer"
                      >
                        全选当前筛选（自动跳过跨业务Core/休假）
                      </button>
                      {batchSelectHint && (
                        <span className="text-[10px] text-amber-700">{batchSelectHint}</span>
                      )}
                      {draftIds.size > 0 && (
                        <button
                          type="button"
                          onClick={() => setDraftIds(new Set())}
                          className="text-slate-500 hover:text-slate-700 cursor-pointer"
                        >
                          清空已选
                        </button>
                      )}
                    </div>
                  ) : (
                    <span>空闲待派优先排序</span>
                  )}
                </div>

                <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
                  {displayedEngineers.length === 0 ? (
                    <div className="py-12 text-center text-xs text-slate-400">
                      当前部门或筛选条件下无匹配工程师，可切换左侧「全部部门人员」或清空筛选
                    </div>
                  ) : (
                    displayedEngineers.map((eng) => {
                      const eid = Number(eng.id);
                      const isInGroup = existingSet.has(eid);
                      const isSelected = multiple ? draftIds.has(eid) : String(value) === String(eid);
                      const live = resolveLiveStatus(eng);
                      const dInfo = engDeptLookup.get(eid);
                      const isCrossCore =
                        Boolean(projectBusiness) &&
                        eng.resource_type === 'CORE' &&
                        (eng.home_business || '').trim() !== (projectBusiness || '').trim();
                      const activeCount = Array.isArray(eng.activeProjects) ? eng.activeProjects.length : 0;

                      return (
                        <button
                          key={eid}
                          type="button"
                          disabled={isInGroup}
                          onClick={() => {
                            if (multiple) {
                              setDraftIds((prev) => {
                                const next = new Set(prev);
                                if (next.has(eid)) next.delete(eid);
                                else next.add(eid);
                                return next;
                              });
                            } else {
                              onChange?.(String(eid), eng);
                              setOpen(false);
                            }
                          }}
                          className={`w-full text-left px-4 py-2.5 flex items-center justify-between gap-3 transition-colors ${
                            isInGroup
                              ? 'bg-slate-50/80 opacity-60 cursor-not-allowed'
                              : isSelected
                                ? 'bg-indigo-50/80 hover:bg-indigo-100/70 cursor-pointer'
                                : 'hover:bg-slate-50 cursor-pointer'
                          }`}
                        >
                          <div className="flex items-start gap-2.5 min-w-0 flex-1">
                            {multiple && (
                              <span className="mt-0.5 shrink-0 text-indigo-600">
                                {isInGroup ? (
                                  <Square className="w-4 h-4 text-slate-300" />
                                ) : isSelected ? (
                                  <CheckSquare className="w-4 h-4 text-indigo-600" />
                                ) : (
                                  <Square className="w-4 h-4 text-slate-400" />
                                )}
                              </span>
                            )}
                            <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-sm font-semibold text-slate-900">
                                {highlightMatch(eng.name, search)}
                              </span>
                              <span className="text-[11px] font-mono text-slate-500">
                                {highlightMatch(eng.engineer_code || '', search)}
                              </span>
                              {eng.wecom_userid && (
                                <span className="text-[11px] font-mono px-1.5 py-0.2 rounded bg-sky-50 text-sky-700 border border-sky-200">
                                  @{highlightMatch(eng.wecom_userid, search)}
                                </span>
                              )}
                              <span
                                className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                                  eng.resource_type === 'CORE'
                                    ? 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                                    : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                }`}
                              >
                                {eng.resource_type === 'CORE'
                                  ? `Core·${eng.home_business}`
                                  : '浮动资源'}
                              </span>
                              {isInGroup && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-700 font-medium">
                                  已在项目组
                                </span>
                              )}
                              {isCrossCore && !isInGroup && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-medium">
                                  跨业务Core·需先借用审批
                                </span>
                              )}
                            </div>

                            <div className="flex items-center gap-2 flex-wrap text-[11px] text-slate-500">
                              <span className="text-slate-700 font-medium">
                                {eng.job_role} · {eng.exp_level}
                              </span>
                              {showRate && eng.standard_rate && (
                                <span className="tabular-nums">
                                  ¥{rateFormatter ? rateFormatter(eng) : eng.standard_rate}/h
                                </span>
                              )}
                              {dInfo?.deptPath && (
                                <span className="text-slate-400 truncate max-w-[280px]">
                                  · {highlightMatch(dInfo.deptPath, search)}
                                </span>
                              )}
                            </div>
                            </div>
                          </div>

                          <div className="flex flex-col items-end gap-1 shrink-0 text-[11px]">
                            <div className="flex items-center gap-1">
                              {live.attendance !== '在岗' && (
                                <span
                                  className={`px-2 py-0.5 rounded-full font-medium ${
                                    live.attendance === '出差'
                                      ? 'bg-sky-50 text-sky-700 border border-sky-200'
                                      : 'bg-amber-50 text-amber-700 border border-amber-200'
                                  }`}
                                >
                                  {live.attendance}
                                </span>
                              )}
                              {live.attendance !== '休假' && (
                                <span
                                  className={`px-2 py-0.5 rounded-full font-medium ${
                                    live.occupancy === '待派中'
                                      ? 'bg-teal-50 text-teal-700 border border-teal-200'
                                      : 'bg-violet-50 text-violet-700 border border-violet-200'
                                  }`}
                                >
                                  {live.occupancy === '待派中'
                                    ? '待派中'
                                    : activeCount > 0
                                      ? `占用(${activeCount}项目)`
                                      : `本周派工 ${eng.currentWeekDispatchHours || 0}h`}
                                </span>
                              )}
                            </div>
                            {isSelected && (
                              <span className="inline-flex items-center gap-0.5 text-indigo-600 font-medium">
                                <UserCheck className="w-3.5 h-3.5" /> 当前已选
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            </div>

            {multiple ? (
              <div className="px-5 py-3 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-1.5 flex-wrap min-w-0 flex-1 text-xs">
                  <span className="font-semibold text-slate-700 shrink-0">
                    已勾选 {draftEngineersList.length} 人：
                  </span>
                  {draftEngineersList.length === 0 ? (
                    <span className="text-slate-400">请在上方列表点击勾选需要加入的工程师</span>
                  ) : (
                    <>
                      {draftEngineersList.slice(0, 6).map((eng) => (
                        <span
                          key={eng.id}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 text-[11px]"
                        >
                          {eng.name}
                          <button
                            type="button"
                            onClick={() =>
                              setDraftIds((prev) => {
                                const next = new Set(prev);
                                next.delete(Number(eng.id));
                                return next;
                              })
                            }
                            className="hover:text-indigo-950 cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                      {draftEngineersList.length > 6 && (
                        <span className="text-[11px] text-slate-500">
                          +{draftEngineersList.length - 6} 人
                        </span>
                      )}
                    </>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0 text-xs">
                  <button
                    type="button"
                    onClick={() => setOpen(false)}
                    className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 cursor-pointer"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onChangeMultiple?.(
                        draftEngineersList.map((e) => Number(e.id)),
                        draftEngineersList
                      );
                      setOpen(false);
                    }}
                    className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium cursor-pointer"
                  >
                    确认选择 ({draftEngineersList.length} 人)
                  </button>
                </div>
              </div>
            ) : (
              <div className="px-5 py-2.5 border-t border-slate-200 bg-slate-50 flex items-center justify-end text-xs">
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 cursor-pointer"
                >
                  取消
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
