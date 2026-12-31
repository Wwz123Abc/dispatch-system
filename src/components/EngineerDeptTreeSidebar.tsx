import React, { useEffect, useMemo, useState } from 'react';
import {
  Building2,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Folder,
  FolderOpen,
  RefreshCw,
  Search,
  Users,
  X,
} from 'lucide-react';
import type { WecomDeptItem } from './WecomDeptTreePicker';

export interface DeptTreeNode {
  id: number;
  name: string;
  parentid: number;
  order: number;
  depth: number;
  children: DeptTreeNode[];
  subtreeIds: Set<number>;
  breadcrumb: string[];
}

export interface EngineerDeptInfo {
  roots: DeptTreeNode[];
  nodeMap: Map<number, DeptTreeNode>;
  engDeptIdsMap: Map<number, number[]>;
  engDeptPathMap: Map<number, string>;
  engDeptShortPathMap: Map<number, string>;
}

export function buildWecomDeptTree(departments: WecomDeptItem[]): {
  roots: DeptTreeNode[];
  nodeMap: Map<number, DeptTreeNode>;
} {
  const map = new Map<number, DeptTreeNode>();
  for (const d of departments || []) {
    const id = Number(d.id);
    if (!Number.isFinite(id)) continue;
    map.set(id, {
      id,
      name: String(d.name || `部门#${id}`),
      parentid: Number(d.parentid || 0),
      order: Number(d.order || 0),
      depth: 0,
      children: [],
      subtreeIds: new Set([id]),
      breadcrumb: [],
    });
  }

  const rootList: DeptTreeNode[] = [];
  for (const node of map.values()) {
    const parent = map.get(node.parentid);
    if (parent && parent.id !== node.id) {
      parent.children.push(node);
    } else {
      rootList.push(node);
    }
  }

  const sortNodes = (nodes: DeptTreeNode[]) => {
    nodes.sort((a, b) => (b.order - a.order) || (a.id - b.id));
    for (const n of nodes) sortNodes(n.children);
  };
  sortNodes(rootList);

  const assignMeta = (node: DeptTreeNode, depth: number, trail: string[], visited: Set<number>) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    node.depth = depth;
    node.breadcrumb = [...trail, node.name];
    const sub = new Set<number>([node.id]);
    for (const ch of node.children) {
      assignMeta(ch, depth + 1, node.breadcrumb, visited);
      for (const sid of ch.subtreeIds) sub.add(sid);
    }
    node.subtreeIds = sub;
  };
  const visited = new Set<number>();
  for (const r of rootList) assignMeta(r, 0, [], visited);

  return { roots: rootList, nodeMap: map };
}

export function resolveEngineerDeptInfo(
  engineers: any[],
  departments: WecomDeptItem[],
  engineerDeptMap?: Record<number, number[]>
): EngineerDeptInfo {
  const { roots, nodeMap } = buildWecomDeptTree(departments);
  const engDeptIdsMap = new Map<number, number[]>();
  const engDeptPathMap = new Map<number, string>();
  const engDeptShortPathMap = new Map<number, string>();

  for (const e of engineers || []) {
    const eid = Number(e.id);
    const fromMap = engineerDeptMap?.[eid] || [];
    const fromEng = Array.isArray(e.wecom_dept_ids) ? e.wecom_dept_ids.map(Number) : [];
    const rawIds = fromMap.length > 0 ? fromMap : fromEng;
    const validIds = rawIds.filter((id: number) => nodeMap.has(Number(id)));

    let fullPath = '';
    let shortPath = '';
    if (validIds.length > 0) {
      let best: string[] = [];
      for (const did of validIds) {
        const n = nodeMap.get(Number(did));
        if (n && n.breadcrumb.length >= best.length) best = n.breadcrumb;
      }
      fullPath = best.join(' / ');
      shortPath = best.slice(-2).join(' / ');
    } else if (e.department) {
      fullPath = String(e.department);
      const segs = fullPath.split('/').map((s) => s.trim()).filter(Boolean);
      shortPath = segs.slice(-2).join(' / ') || fullPath;
    }

    engDeptIdsMap.set(eid, validIds);
    engDeptPathMap.set(eid, fullPath);
    engDeptShortPathMap.set(eid, shortPath);
  }

  return { roots, nodeMap, engDeptIdsMap, engDeptPathMap, engDeptShortPathMap };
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

export interface EngineerDeptTreeSidebarProps {
  engineers: any[];
  departments: WecomDeptItem[];
  engineerDeptMap?: Record<number, number[]>;
  selectedDept: 'ALL' | 'UNBOUND' | number;
  onSelectDept: (val: 'ALL' | 'UNBOUND' | number) => void;
  onRefreshOrgTree?: () => Promise<void>;
  refreshingOrg?: boolean;
  orgSource?: string;
  orgUpdatedAt?: string;
}

export const EngineerDeptTreeSidebar: React.FC<EngineerDeptTreeSidebarProps> = ({
  engineers,
  departments,
  engineerDeptMap,
  selectedDept,
  onSelectDept,
  onRefreshOrgTree,
  refreshingOrg = false,
  orgSource,
  orgUpdatedAt,
}) => {
  const [deptSearch, setDeptSearch] = useState('');
  const [hideEmptyDepts, setHideEmptyDepts] = useState(true);
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set());
  const [manualCollapsedIds, setManualCollapsedIds] = useState<Set<number>>(new Set());

  useEffect(() => {
    setManualCollapsedIds(new Set());
  }, [deptSearch]);

  const { roots, nodeMap, engDeptIdsMap } = useMemo(
    () => resolveEngineerDeptInfo(engineers, departments, engineerDeptMap),
    [engineers, departments, engineerDeptMap]
  );

  // Count per department subtree and unbound count
  const { deptCounts, unboundCount } = useMemo(() => {
    const counts = new Map<number, number>();
    let unbound = 0;
    for (const e of engineers || []) {
      const ids = engDeptIdsMap.get(Number(e.id)) || [];
      if (ids.length === 0) {
        unbound += 1;
        continue;
      }
      const countedForEng = new Set<number>();
      for (const did of ids) {
        for (const [nodeId, node] of nodeMap.entries()) {
          if (node.subtreeIds.has(did) && !countedForEng.has(nodeId)) {
            countedForEng.add(nodeId);
            counts.set(nodeId, (counts.get(nodeId) || 0) + 1);
          }
        }
      }
    }
    return { deptCounts: counts, unboundCount: unbound };
  }, [engineers, engDeptIdsMap, nodeMap]);

  // Visible tree nodes after hideEmptyDepts & deptSearch
  const selectedSubtreeAnchor = typeof selectedDept === 'number' ? nodeMap.get(selectedDept) : undefined;
  const visibleNodesMap = useMemo(() => {
    const q = deptSearch.trim().toLowerCase();
    const visible = new Set<number>();
    const searchExpanded = new Set<number>();

    const checkNode = (node: DeptTreeNode): boolean => {
      const count = deptCounts.get(node.id) || 0;
      const isSelectedBranch =
        selectedDept === node.id || (selectedSubtreeAnchor ? node.subtreeIds.has(selectedSubtreeAnchor.id) : false);
      if (hideEmptyDepts && count === 0 && !isSelectedBranch) {
        return false;
      }
      let childVisible = false;
      for (const ch of node.children) {
        if (checkNode(ch)) childVisible = true;
      }
      const selfMatches = !q || node.name.toLowerCase().includes(q);
      if (selfMatches || childVisible) {
        visible.add(node.id);
        if (q && childVisible) searchExpanded.add(node.id);
        return true;
      }
      return false;
    };

    for (const r of roots) checkNode(r);
    return { visible, searchExpanded };
  }, [roots, deptCounts, hideEmptyDepts, deptSearch, selectedDept, selectedSubtreeAnchor]);

  const initDeptKeyRef = React.useRef('');

  // Smart initial expansion only once per departments dataset identity
  useEffect(() => {
    if (nodeMap.size === 0) return;
    const deptKey = Array.from(nodeMap.keys()).sort((a, b) => a - b).join(',');
    if (initDeptKeyRef.current === deptKey) return;
    initDeptKeyRef.current = deptKey;
    const nonEmptyParents: number[] = [];
    const shallowParents: number[] = [];
    for (const node of nodeMap.values()) {
      if (node.children.length === 0) continue;
      if ((deptCounts.get(node.id) || 0) > 0) nonEmptyParents.push(node.id);
      if (node.depth < 2) shallowParents.push(node.id);
    }
    if (nonEmptyParents.length > 0 && nonEmptyParents.length <= 30) {
      setExpandedIds(new Set(nonEmptyParents));
    } else {
      setExpandedIds(new Set(shallowParents));
    }
  }, [nodeMap, deptCounts]);

  const toggleExpand = (id: number, e: React.MouseEvent) => {
    e.stopPropagation();
    if (deptSearch.trim()) {
      const currentlyExpanded =
        (visibleNodesMap.searchExpanded.has(id) || expandedIds.has(id)) && !manualCollapsedIds.has(id);
      if (currentlyExpanded) {
        setManualCollapsedIds((prev) => new Set(prev).add(id));
        setExpandedIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      } else {
        setManualCollapsedIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        setExpandedIds((prev) => new Set(prev).add(id));
      }
      return;
    }
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const expandAll = () => {
    const all = new Set<number>();
    for (const id of visibleNodesMap.visible) {
      const node = nodeMap.get(id);
      if (node && node.children.some((c) => visibleNodesMap.visible.has(c.id))) {
        all.add(id);
      }
    }
    setExpandedIds(all);
    setManualCollapsedIds(new Set());
  };

  const collapseAll = () => {
    setExpandedIds(new Set());
    setManualCollapsedIds(new Set(visibleNodesMap.visible));
  };

  const renderNode = (node: DeptTreeNode, depth: number): React.ReactNode => {
    if (!visibleNodesMap.visible.has(node.id)) return null;
    const visibleChildren = node.children.filter((c) => visibleNodesMap.visible.has(c.id));
    const hasChildren = visibleChildren.length > 0;
    const isExpanded = deptSearch.trim()
      ? (visibleNodesMap.searchExpanded.has(node.id) || expandedIds.has(node.id)) && !manualCollapsedIds.has(node.id)
      : expandedIds.has(node.id);
    const isSelected = selectedDept === node.id;
    const cnt = deptCounts.get(node.id) || 0;

    return (
      <div key={node.id}>
        <button
          type="button"
          onClick={() => onSelectDept(node.id)}
          style={{ paddingLeft: `${8 + depth * 14}px` }}
          className={`w-full flex items-center justify-between gap-1.5 pr-2 py-1.5 rounded-lg text-left text-xs transition-colors cursor-pointer ${
            isSelected
              ? 'bg-indigo-50 text-indigo-700 font-semibold border border-indigo-200'
              : 'text-slate-700 hover:bg-slate-100 border border-transparent'
          }`}
          title={node.breadcrumb.join(' / ')}
        >
          <span className="flex items-center gap-1 min-w-0">
            {hasChildren ? (
              <span
                role="button"
                tabIndex={-1}
                onClick={(e) => toggleExpand(node.id, e)}
                className="p-0.5 rounded hover:bg-slate-200/70 text-slate-400 shrink-0"
              >
                {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
              </span>
            ) : (
              <span className="w-4 shrink-0" />
            )}
            {depth === 0 ? (
              <Building2 className={`w-3.5 h-3.5 shrink-0 ${isSelected ? 'text-indigo-600' : 'text-slate-400'}`} />
            ) : isExpanded && hasChildren ? (
              <FolderOpen className={`w-3.5 h-3.5 shrink-0 ${isSelected ? 'text-indigo-600' : 'text-amber-500'}`} />
            ) : (
              <Folder className={`w-3.5 h-3.5 shrink-0 ${isSelected ? 'text-indigo-600' : 'text-slate-400'}`} />
            )}
            <span className="truncate">{highlightMatch(node.name, deptSearch)}</span>
          </span>
          <span
            className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono shrink-0 ${
              isSelected ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-500'
            }`}
          >
            {cnt}
          </span>
        </button>
        {hasChildren && isExpanded && (
          <div className="space-y-0.5 mt-0.5">
            {visibleChildren.map((ch) => renderNode(ch, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside className="bg-white rounded-xl border border-slate-200 shadow-sm p-3 space-y-2.5 lg:sticky lg:top-4">
      <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-100">
        <div className="flex items-center gap-1.5 min-w-0">
          <Building2 className="w-4 h-4 text-indigo-600 shrink-0" />
          <span className="text-xs font-semibold text-slate-900 truncate">企微组织架构</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {onRefreshOrgTree && (
            <button
              type="button"
              disabled={refreshingOrg}
              onClick={() => void onRefreshOrgTree()}
              className="p-1 rounded hover:bg-slate-100 text-slate-500 hover:text-indigo-600 disabled:opacity-40 cursor-pointer"
              title="从企业微信同步最新部门与人员归属"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshingOrg ? 'animate-spin' : ''}`} />
            </button>
          )}
          <button
            type="button"
            onClick={expandAll}
            className="p-1 rounded hover:bg-slate-100 text-slate-500 hover:text-slate-800 cursor-pointer"
            title="全部展开"
          >
            <ChevronsUpDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={collapseAll}
            className="p-1 rounded hover:bg-slate-100 text-slate-500 hover:text-slate-800 cursor-pointer"
            title="全部收起"
          >
            <ChevronsDownUp className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="relative">
        <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2" />
        <input
          type="text"
          value={deptSearch}
          onChange={(e) => setDeptSearch(e.target.value)}
          placeholder="搜索部门名称..."
          className="w-full pl-8 pr-7 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500"
        />
        {deptSearch && (
          <button
            type="button"
            onClick={() => setDeptSearch('')}
            className="absolute right-2 top-2 text-slate-400 hover:text-slate-600 cursor-pointer"
            title="清空"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      <label className="flex items-center justify-between gap-2 text-[11px] text-slate-600 px-1 cursor-pointer select-none">
        <span className="inline-flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={hideEmptyDepts}
            onChange={(e) => setHideEmptyDepts(e.target.checked)}
            className="w-3.5 h-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
          />
          <span>仅看有人部门</span>
        </span>
        <span className="text-[10px] text-slate-400 font-mono">{departments.length} 个部门</span>
      </label>

      <div className="space-y-0.5 max-h-[58vh] lg:max-h-[calc(100vh-17rem)] overflow-y-auto pr-0.5">
        <button
          type="button"
          onClick={() => onSelectDept('ALL')}
          className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-xs transition-colors cursor-pointer ${
            selectedDept === 'ALL'
              ? 'bg-indigo-50 text-indigo-700 font-semibold border border-indigo-200'
              : 'text-slate-700 hover:bg-slate-100 border border-transparent'
          }`}
        >
          <span className="flex items-center gap-1.5">
            <Users className={`w-3.5 h-3.5 ${selectedDept === 'ALL' ? 'text-indigo-600' : 'text-slate-400'}`} />
            <span>全部部门</span>
          </span>
          <span
            className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${
              selectedDept === 'ALL' ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-500'
            }`}
          >
            {engineers.length}
          </span>
        </button>

        {roots.length === 0 ? (
          <div className="px-2.5 py-4 text-[11px] text-slate-400 text-center">
            暂无企微部门缓存，可点击右上角刷新按钮同步。
          </div>
        ) : visibleNodesMap.visible.size === 0 ? (
          <div className="px-2.5 py-4 text-[11px] text-slate-400 text-center">
            当前条件下无匹配部门
          </div>
        ) : (
          roots.map((r) => renderNode(r, 0))
        )}

        {(unboundCount > 0 || selectedDept === 'UNBOUND') && (
          <button
            type="button"
            onClick={() => onSelectDept('UNBOUND')}
            className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-xs transition-colors cursor-pointer mt-1 border-t border-slate-100 pt-2 ${
              selectedDept === 'UNBOUND'
                ? 'bg-indigo-50 text-indigo-700 font-semibold border border-indigo-200'
                : 'text-slate-600 hover:bg-slate-100 border border-transparent'
            }`}
          >
            <span className="truncate">未关联企微部门 / 其他</span>
            <span
              className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono shrink-0 ${
                selectedDept === 'UNBOUND' ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-500'
              }`}
            >
              {unboundCount}
            </span>
          </button>
        )}
      </div>

      {(orgSource || orgUpdatedAt) && (
        <div className="pt-2 border-t border-slate-100 text-[10px] text-slate-400 flex items-center justify-between gap-1">
          <span>
            来源：
            {orgSource === 'wecom' || orgSource === 'live'
              ? '企微实时'
              : orgSource === 'cache'
              ? '企微缓存'
              : orgSource === 'demo'
              ? '演示组织'
              : orgSource === 'empty'
              ? '未同步'
              : orgSource || '-'}
          </span>
          {orgUpdatedAt && <span className="truncate">{String(orgUpdatedAt).slice(0, 16)}</span>}
        </div>
      )}
    </aside>
  );
};
