import React, { useEffect, useMemo, useState } from 'react';
import {
  Building2,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Folder,
  FolderOpen,
  Search,
  X,
} from 'lucide-react';

export interface WecomDeptItem {
  id: number;
  name: string;
  parentid: number;
  order?: number;
}

interface TreeNode {
  id: number;
  name: string;
  parentid: number;
  order: number;
  depth: number;
  children: TreeNode[];
  descendantCount: number;
  descendantIds: Set<number>;
  ancestorIds: number[];
  breadcrumb: string[];
}

interface WecomDeptTreePickerProps {
  departments: WecomDeptItem[];
  selectedIds: number[];
  onChange: (nextIds: number[]) => void;
}

function highlightMatch(text: string, query: string): React.ReactNode {
  const q = query.trim();
  if (!q) return text;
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

export const WecomDeptTreePicker: React.FC<WecomDeptTreePickerProps> = ({
  departments,
  selectedIds,
  onChange,
}) => {
  const [search, setSearch] = useState('');
  const [onlySelected, setOnlySelected] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set());

  const { roots, nodeMap, allParentIds } = useMemo(() => {
    const byId = new Map<number, WecomDeptItem>();
    for (const d of departments) {
      byId.set(d.id, d);
    }

    const childrenByParent = new Map<number, WecomDeptItem[]>();
    const rootItems: WecomDeptItem[] = [];

    for (const d of departments) {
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

    const builtMap = new Map<number, TreeNode>();
    const parentSet = new Set<number>();
    const visited = new Set<number>();

    const buildNode = (
      item: WecomDeptItem,
      depth: number,
      ancestors: number[],
      pathNames: string[]
    ): TreeNode => {
      visited.add(item.id);
      const nextBreadcrumb = [...pathNames, item.name];
      const rawChildren = sortItems(childrenByParent.get(item.id) || []).filter(
        (c) => !visited.has(c.id)
      );

      const childNodes = rawChildren.map((c) =>
        buildNode(c, depth + 1, [...ancestors, item.id], nextBreadcrumb)
      );

      const descendantIds = new Set<number>();
      let descendantCount = 0;
      for (const cn of childNodes) {
        descendantCount += 1 + cn.descendantCount;
        descendantIds.add(cn.id);
        for (const did of cn.descendantIds) {
          descendantIds.add(did);
        }
      }

      if (childNodes.length > 0) {
        parentSet.add(item.id);
      }

      const node: TreeNode = {
        id: item.id,
        name: item.name,
        parentid: item.parentid,
        order: Number(item.order ?? 0),
        depth,
        children: childNodes,
        descendantCount,
        descendantIds,
        ancestorIds: ancestors,
        breadcrumb: nextBreadcrumb,
      };
      builtMap.set(node.id, node);
      return node;
    };

    const builtRoots = sortItems(rootItems)
      .filter((r) => !visited.has(r.id))
      .map((r) => buildNode(r, 0, [], []));

    return {
      roots: builtRoots,
      nodeMap: builtMap,
      allParentIds: parentSet,
    };
  }, [departments]);

  // 首次加载部门列表时，默认展开根层级及已选部门的祖先路径
  useEffect(() => {
    const initial = new Set<number>();
    for (const r of roots) {
      if (r.children.length > 0) initial.add(r.id);
    }
    for (const sid of selectedIds) {
      const node = nodeMap.get(sid);
      if (node) {
        for (const aid of node.ancestorIds) initial.add(aid);
      }
    }
    setExpandedIds(initial);
    // 仅在部门列表变化时重置默认展开状态
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [departments]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const normalizedSelectedIds = useMemo(() => {
    const uniq = Array.from(new Set(selectedIds));
    return uniq.filter((id) => {
      const node = nodeMap.get(id);
      if (!node) return true;
      return !node.ancestorIds.some((aid) => selectedSet.has(aid));
    });
  }, [selectedIds, nodeMap, selectedSet]);
  const query = search.trim().toLowerCase();

  // 计算搜索命中节点与需展示的可见节点集合
  const { visibleSet, directMatchSet, matchCount } = useMemo(() => {
    const vis = new Set<number>();
    const direct = new Set<number>();

    if (!query && !onlySelected) {
      return { visibleSet: vis, directMatchSet: direct, matchCount: 0 };
    }

    for (const node of nodeMap.values()) {
      const matchesSearch =
        !query ||
        node.name.toLowerCase().includes(query) ||
        `#${node.id}`.includes(query) ||
        String(node.id).includes(query);

      const isSelfOrAncestorSelected =
        selectedSet.has(node.id) || node.ancestorIds.some((aid) => selectedSet.has(aid));
      const matchesFilter = !onlySelected || isSelfOrAncestorSelected;

      if (matchesSearch && matchesFilter) {
        if (query && matchesSearch) {
          direct.add(node.id);
        }
        vis.add(node.id);
        for (const aid of node.ancestorIds) {
          vis.add(aid);
        }
      }
    }

    return { visibleSet: vis, directMatchSet: direct, matchCount: direct.size };
  }, [nodeMap, query, onlySelected, selectedSet]);

  const isFiltering = Boolean(query || onlySelected);

  useEffect(() => {
    if (!isFiltering || visibleSet.size === 0) return;
    setExpandedIds((prev) => {
      const next = new Set(prev);
      for (const vid of visibleSet) {
        const node = nodeMap.get(vid);
        if (node && node.children.length > 0) {
          for (const aid of node.ancestorIds) next.add(aid);
        }
      }
      if (query) {
        for (const did of directMatchSet) {
          const node = nodeMap.get(did);
          if (node && node.children.length > 0) next.add(did);
        }
      }
      return next;
    });
  }, [isFiltering, query, onlySelected, visibleSet, directMatchSet, nodeMap]);

  const flatRows = useMemo(() => {
    const rows: TreeNode[] = [];
    const walk = (nodes: TreeNode[]) => {
      for (const n of nodes) {
        if (isFiltering && !visibleSet.has(n.id)) continue;
        rows.push(n);
        if (n.children.length > 0 && expandedIds.has(n.id)) {
          walk(n.children);
        }
      }
    };
    walk(roots);
    return rows;
  }, [roots, isFiltering, visibleSet, expandedIds]);

  const toggleExpand = (id: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleToggleSelect = (node: TreeNode, checked: boolean) => {
    if (checked) {
      // 勾选父部门时自动移除已被单独勾选的下级子部门，避免重复请求
      const next = normalizedSelectedIds.filter((id) => !node.descendantIds.has(id));
      if (!next.includes(node.id)) next.push(node.id);
      onChange(next);
    } else {
      onChange(
        normalizedSelectedIds.filter((id) => id !== node.id && !node.descendantIds.has(id))
      );
    }
  };

  const selectedItems = useMemo(() => {
    return normalizedSelectedIds
      .map((id) => {
        const node = nodeMap.get(id);
        return {
          id,
          name: node ? node.name : `部门 #${id}`,
          parentPath: node && node.breadcrumb.length > 1 ? node.breadcrumb.slice(0, -1).join(' / ') : '',
          descendantCount: node?.descendantCount || 0,
        };
      })
      .sort((a, b) => a.id - b.id);
  }, [normalizedSelectedIds, nodeMap]);

  return (
    <div className="space-y-2.5">
      {/* 顶部工具栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
        <div className="relative flex-1 min-w-[200px] max-w-sm">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索部门名称或部门 ID（如：研发 / #123）"
            className="w-full pl-8 pr-7 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
              title="清空搜索"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {query && (
            <span className="px-2 py-1 rounded bg-amber-50 text-amber-800 border border-amber-200 font-medium">
              匹配 {matchCount} 个部门
            </span>
          )}
          <button
            type="button"
            onClick={() => setOnlySelected((v) => !v)}
            className={`px-2.5 py-1 rounded-md border font-medium cursor-pointer transition ${
              onlySelected
                ? 'bg-indigo-600 text-white border-indigo-600'
                : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
            }`}
          >
            仅看已选 ({normalizedSelectedIds.length})
          </button>
          <button
            type="button"
            onClick={() => setExpandedIds(new Set(allParentIds))}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-white text-slate-700 border border-slate-300 hover:bg-slate-100 cursor-pointer"
          >
            <ChevronsUpDown className="w-3 h-3" /> 展开全部
          </button>
          <button
            type="button"
            onClick={() => {
              const rootOnly = new Set<number>();
              for (const r of roots) {
                if (r.children.length > 0) rootOnly.add(r.id);
              }
              setExpandedIds(rootOnly);
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-white text-slate-700 border border-slate-300 hover:bg-slate-100 cursor-pointer"
          >
            <ChevronsDownUp className="w-3 h-3" /> 收起至一级
          </button>
          {selectedIds.length > 0 && (
            <button
              type="button"
              onClick={() => onChange([])}
              className="px-2.5 py-1 rounded-md bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100 cursor-pointer"
            >
              清空已选
            </button>
          )}
        </div>
      </div>

      {/* 双栏主体：左侧树状部门 + 右侧已选清单 */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <div className="lg:col-span-2 border border-slate-200 rounded-lg bg-white overflow-hidden">
          <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-[11px] text-slate-500">
            <span>组织架构树（共 {departments.length} 个部门）</span>
            <span>点击左侧箭头展开/折叠下级</span>
          </div>
          <div className="max-h-[420px] overflow-y-auto divide-y divide-slate-100/70 p-1.5">
            {flatRows.length === 0 ? (
              <div className="py-12 text-center text-xs text-slate-400">
                {onlySelected
                  ? query
                    ? '已选部门中未匹配到该关键词'
                    : normalizedSelectedIds.length === 0
                    ? '暂无已选部门，请取消「仅看已选」后勾选研发部门'
                    : '当前已保存的部门 ID 不在本次部门列表中，请取消「仅看已选」后重新勾选'
                  : '未找到匹配的部门，请尝试更换搜索关键词'}
              </div>
            ) : (
              flatRows.map((node) => {
                const hasChildren = node.children.length > 0;
                const isExpanded = expandedIds.has(node.id);
                const isDirectSelected = selectedSet.has(node.id);
                const coveredByAncestor = node.ancestorIds.some((aid) => selectedSet.has(aid));
                const checked = isDirectSelected || coveredByAncestor;
                const selectedDescCount = hasChildren
                  ? normalizedSelectedIds.filter((sid) => node.descendantIds.has(sid)).length
                  : 0;

                return (
                  <div
                    key={node.id}
                    style={{ paddingLeft: `${8 + node.depth * 20}px` }}
                    className={`group flex items-center justify-between gap-2 py-1.5 pr-2.5 rounded-md transition text-xs ${
                      checked
                        ? 'bg-indigo-50/70 hover:bg-indigo-50'
                        : directMatchSet.has(node.id)
                        ? 'bg-amber-50/60 hover:bg-amber-50'
                        : 'hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 min-w-0 flex-1">
                      {/* 层级竖线指示 */}
                      {node.depth > 0 && (
                        <span
                          aria-hidden="true"
                          className="w-2.5 h-4 border-l border-b border-slate-300/80 rounded-bl-sm shrink-0 -mt-1.5"
                        />
                      )}

                      {/* 折叠/展开按钮 */}
                      {hasChildren ? (
                        <button
                          type="button"
                          onClick={() => toggleExpand(node.id)}
                          className="w-5 h-5 flex items-center justify-center rounded hover:bg-slate-200/70 text-slate-500 shrink-0 cursor-pointer"
                          title={isExpanded ? '折叠' : '展开'}
                        >
                          {isExpanded ? (
                            <ChevronDown className="w-3.5 h-3.5" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5" />
                          )}
                        </button>
                      ) : (
                        <span className="w-5 h-5 shrink-0" />
                      )}

                      <label className="flex items-center gap-2 min-w-0 flex-1 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={coveredByAncestor}
                          onChange={(e) => handleToggleSelect(node, e.target.checked)}
                          className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 disabled:opacity-60 shrink-0"
                        />
                        {node.depth === 0 ? (
                          <Building2 className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                        ) : hasChildren ? (
                          isExpanded ? (
                            <FolderOpen className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                          ) : (
                            <Folder className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                          )
                        ) : (
                          <span className="w-1.5 h-1.5 rounded-full bg-slate-400 mx-1 shrink-0" />
                        )}

                        <span
                          className={`truncate ${
                            node.depth === 0
                              ? 'font-semibold text-slate-900'
                              : hasChildren
                              ? 'font-medium text-slate-800'
                              : 'text-slate-700'
                          }`}
                        >
                          {highlightMatch(node.name, search)}
                        </span>
                        <span className="text-[10px] font-mono text-slate-400 shrink-0">
                          #{node.id}
                        </span>
                        {hasChildren && (
                          <span className="text-[10px] text-slate-400 shrink-0 hidden sm:inline">
                            · {node.descendantCount} 个子部门
                          </span>
                        )}
                      </label>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {coveredByAncestor && (
                        <span className="px-1.5 py-0.5 rounded bg-sky-100 text-sky-700 text-[10px] font-medium">
                          已由上级包含
                        </span>
                      )}
                      {!checked && selectedDescCount > 0 && (
                        <span className="px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 text-[10px] font-medium">
                          含 {selectedDescCount} 项已选
                        </span>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* 右侧已选同步范围 */}
        <div className="border border-slate-200 rounded-lg bg-slate-50/70 flex flex-col overflow-hidden">
          <div className="px-3 py-2 bg-slate-100/80 border-b border-slate-200 flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-800">
              已选同步范围 ({selectedItems.length})
            </span>
            <span className="text-[10px] text-slate-500">自动包含下级子部门</span>
          </div>
          <div className="flex-1 max-h-[420px] overflow-y-auto p-2 space-y-1.5">
            {selectedItems.length === 0 ? (
              <div className="py-12 px-3 text-center text-[11px] text-slate-400 leading-relaxed">
                请在左侧树状目录勾选需要同步的研发部门；勾选父部门时会自动覆盖其全部下级子部门。
              </div>
            ) : (
              selectedItems.map((item) => (
                <div
                  key={item.id}
                  className="bg-white border border-slate-200 rounded-md px-2.5 py-2 flex items-start justify-between gap-2 shadow-2xs"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-slate-800 truncate">
                      {item.name}{' '}
                      <span className="text-[10px] font-mono text-slate-400">#{item.id}</span>
                    </div>
                    {item.parentPath && (
                      <div className="text-[10px] text-slate-400 truncate mt-0.5">
                        {item.parentPath}
                      </div>
                    )}
                    {item.descendantCount > 0 && (
                      <div className="text-[10px] text-indigo-600 mt-0.5">
                        含 {item.descendantCount} 个下级子部门
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      onChange(normalizedSelectedIds.filter((x) => x !== item.id))
                    }
                    className="text-slate-400 hover:text-rose-600 p-0.5 rounded cursor-pointer shrink-0"
                    title="移除该部门"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
