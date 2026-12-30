import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Search,
  Download,
  FileArchive,
  Printer,
  ListTree,
  X,
  Star,
  ChevronRight,
  Clock,
  AlertCircle,
  Sparkles,
} from 'lucide-react';
import { apiFetch, downloadBinaryFile, type CurrentUser } from '../api';
import { MarkdownViewer } from '../components/MarkdownViewer';
import { ROLE_LABELS } from '../shared/domain';

interface ManualMeta {
  id: string;
  title: string;
  shortTitle: string;
  category: string;
  summary: string;
  mdFile: string;
  docxFile: string;
  order: number;
  recommended: boolean;
  updatedAt: string;
  mdBytes: number;
  docxBytes: number;
  hasDocx: boolean;
  matchCount?: number;
  snippets?: string[];
}

interface TocItem {
  level: number;
  text: string;
  slug: string;
}

interface ManualsPageProps {
  user: CurrentUser;
  initialManualNav?: { id: string; tick: number } | null;
  onOpenAiAssistant?: () => void;
}

function formatBytes(bytes: number): string {
  if (!bytes) return '-';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export const ManualsPage: React.FC<ManualsPageProps> = ({
  user,
  initialManualNav,
  onOpenAiAssistant,
}) => {
  const [manuals, setManuals] = useState<ManualMeta[]>([]);
  const [version, setVersion] = useState('v2.6.3');
  const [syncedAt, setSyncedAt] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string>('');
  const [detailLoading, setDetailLoading] = useState(false);
  const [listLoading, setListLoading] = useState(true);
  const [content, setContent] = useState('');
  const [toc, setToc] = useState<TocItem[]>([]);
  const [activeManual, setActiveManual] = useState<ManualMeta | null>(null);
  const [mobileTocOpen, setMobileTocOpen] = useState(false);
  const [downloadingDocx, setDownloadingDocx] = useState(false);
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const contentTopRef = useRef<HTMLDivElement>(null);
  const consumedNavTickRef = useRef<number>(0);

  useEffect(() => {
    if (!initialManualNav?.id || !initialManualNav.tick) return;
    if (consumedNavTickRef.current === initialManualNav.tick) return;
    if (listLoading) return;
    const targetId = initialManualNav.id;
    const exactMatched = manuals.find(
      (m) =>
        m.id === targetId ||
        m.mdFile.replace(/\.md$/, '') === targetId
    );
    if (exactMatched) {
      consumedNavTickRef.current = initialManualNav.tick;
      setSelectedId(exactMatched.id);
      return;
    }
    let aliasTarget: any = undefined;
    if (/^(更新日志|CHANGELOG-1)/i.test(targetId)) {
      aliasTarget = manuals.find((m) => m.id === 'changelog-report');
    } else if (targetId.toUpperCase() === 'CHANGELOG') {
      aliasTarget = manuals.find((m) => m.id === 'changelog');
    }
    if (aliasTarget) {
      consumedNavTickRef.current = initialManualNav.tick;
      setSelectedId(aliasTarget.id);
      return;
    }
    if (searchQuery) {
      setSearchQuery('');
      setSearchInput('');
      return;
    }
    consumedNavTickRef.current = initialManualNav.tick;
  }, [initialManualNav, manuals, searchQuery, listLoading]);

  // 搜索防抖
  useEffect(() => {
    const t = window.setTimeout(() => {
      setSearchQuery(searchInput.trim());
    }, 260);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  // 拉取当前角色可见手册列表
  useEffect(() => {
    let active = true;
    setListLoading(true);
    setErrorMsg('');
    const qs = searchQuery ? `?q=${encodeURIComponent(searchQuery)}` : '';
    apiFetch<{
      version: string;
      syncedAt: string;
      manuals: ManualMeta[];
    }>(`/api/manuals${qs}`)
      .then((res) => {
        if (!active) return;
        setVersion(res.version || 'v2.6.3');
        setSyncedAt(res.syncedAt || '');
        const list = res.manuals || [];
        setManuals(list);
        if (list.length > 0) {
          setSelectedId((prev) => {
            if (prev && list.some((m) => m.id === prev)) return prev;
            const rec = list.find((m) => m.recommended);
            return rec ? rec.id : list[0].id;
          });
        }
      })
      .catch((err: any) => {
        if (!active) return;
        setErrorMsg(err?.message || '加载操作手册目录失败');
      })
      .finally(() => {
        if (active) setListLoading(false);
      });
    return () => {
      active = false;
    };
  }, [searchQuery]);

  // 拉取选中手册正文
  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    setDetailLoading(true);
    setNotice('');
    setErrorMsg('');
    apiFetch<{
      manual: ManualMeta;
      content: string;
      toc: TocItem[];
    }>(`/api/manuals/${encodeURIComponent(selectedId)}`)
      .then((res) => {
        if (!active) return;
        setActiveManual(res.manual);
        setContent(res.content || '');
        setToc(res.toc || []);
      })
      .catch((err: any) => {
        if (!active) return;
        setErrorMsg(err?.message || '加载手册正文失败');
      })
      .finally(() => {
        if (active) setDetailLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedId]);

  const groupedManuals = useMemo(() => {
    const groups = new Map<string, ManualMeta[]>();
    const recItems = manuals.filter((m) => m.recommended);
    const otherItems = manuals.filter((m) => !m.recommended);
    if (recItems.length > 0) {
      groups.set(`${ROLE_LABELS[user.role]}推荐必读`, recItems);
    }
    for (const m of otherItems) {
      const cat = m.category || '其他文档';
      if (!groups.has(cat)) groups.set(cat, []);
      groups.get(cat)!.push(m);
    }
    return Array.from(groups.entries());
  }, [manuals, user.role]);

  const handleNavigateManualByFile = (mdFileName: string) => {
    const isChangelogReport = /^(?:系统)?更新日志-\d{4}-\d{2}-\d{2}\.md$/i.test(mdFileName.trim());
    const target = manuals.find(
      (m) =>
        m.mdFile === mdFileName ||
        (mdFileName.toUpperCase() === 'CHANGELOG.MD' && m.id === 'changelog') ||
        (isChangelogReport && m.id === 'changelog-report')
    );
    if (target) {
      setSelectedId(target.id);
      setMobileTocOpen(false);
      contentTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (searchQuery) {
      setNotice(`请先清除搜索关键词后再跳转至《${mdFileName}》，或确认当前账号角色是否包含该文档权限。`);
    } else {
      setNotice(`文档《${mdFileName}》仅限对应管理角色查阅，当前账号无权打开。`);
    }
  };

  const handleDownloadDocx = async () => {
    if (!activeManual || !activeManual.hasDocx || downloadingDocx) return;
    setDownloadingDocx(true);
    setErrorMsg('');
    try {
      await downloadBinaryFile(
        `/api/manuals/${encodeURIComponent(activeManual.id)}/docx`,
        activeManual.docxFile
      );
    } catch (err: any) {
      setErrorMsg(err?.message || '导出 Word 失败');
    } finally {
      setDownloadingDocx(false);
    }
  };

  const handleDownloadBundleZip = async () => {
    if (downloadingZip) return;
    setDownloadingZip(true);
    setErrorMsg('');
    try {
      await downloadBinaryFile(
        '/api/manuals/bundle.zip',
        `工程资源调度系统-操作手册(${ROLE_LABELS[user.role]})-${version}.zip`
      );
    } catch (err: any) {
      setErrorMsg(err?.message || '打包导出失败');
    } finally {
      setDownloadingZip(false);
    }
  };

  const scrollToHeading = (slug: string) => {
    const el = document.getElementById(slug);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  return (
    <div className="space-y-4">
      {/* 顶部工具栏（打印时隐藏） */}
      <div className="no-print bg-white rounded-xl border border-slate-200 shadow-xs p-4 flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-indigo-50 border border-indigo-200 flex items-center justify-center text-indigo-600 shrink-0">
              <BookOpen className="w-5 h-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-lg font-bold text-slate-900">帮助与操作手册</h1>
                <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-indigo-50 text-indigo-700 border border-indigo-200">
                  {version}
                </span>
                <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-600">
                  当前角色：{ROLE_LABELS[user.role]}（可见 {manuals.length} 篇）
                </span>
              </div>
              <p className="text-xs text-slate-500 mt-0.5">
                {syncedAt ? `随系统代码同步更新于 ${syncedAt} · ` : ''}
                支持在线检索查阅、单篇导出 Word、打包下载本角色全套手册及打印存 PDF
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {onOpenAiAssistant && (
              <button
                type="button"
                onClick={onOpenAiAssistant}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-gradient-to-r from-indigo-600 to-violet-600 hover:from-indigo-700 hover:to-violet-700 text-white text-xs font-medium cursor-pointer shadow-xs"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>问 AI 助手</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setMobileTocOpen((v) => !v)}
              className="lg:hidden inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-medium cursor-pointer"
            >
              <ListTree className="w-3.5 h-3.5" />
              <span>手册目录</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadDocx}
              disabled={!activeManual?.hasDocx || downloadingDocx}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-medium cursor-pointer disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{downloadingDocx ? '导出中...' : '导出本篇 Word'}</span>
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              disabled={!activeManual}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-medium cursor-pointer disabled:opacity-50"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>打印 / 存 PDF</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadBundleZip}
              disabled={downloadingZip || manuals.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium cursor-pointer disabled:opacity-50 shadow-xs"
            >
              <FileArchive className="w-3.5 h-3.5" />
              <span>{downloadingZip ? '打包中...' : '打包下载全部 (.zip)'}</span>
            </button>
          </div>
        </div>

        {/* 全文搜索栏 */}
        <div className="relative">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder={`在「${ROLE_LABELS[user.role]}」可见的操作手册中全文搜索（如：报工、请假、标签、企微、D3、热备）...`}
            className="w-full pl-9 pr-9 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
          />
          {searchInput && (
            <button
              type="button"
              onClick={() => {
                setSearchInput('');
                setSearchQuery('');
              }}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
              title="清除搜索"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {errorMsg && (
        <div className="no-print px-4 py-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {notice && (
        <div className="no-print px-4 py-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs flex items-center justify-between gap-2">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice('')}
            className="text-amber-600 hover:text-amber-800 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 主体三栏阅读区 */}
      <div className="flex flex-col lg:flex-row gap-4 items-start">
        {/* 左侧手册目录树 */}
        <aside
          className={`no-print w-full lg:w-[276px] shrink-0 bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden ${
            mobileTocOpen ? 'block' : 'hidden lg:block'
          }`}
        >
          <div className="px-3.5 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs font-semibold text-slate-700">
            <span>{searchQuery ? `搜索结果 (${manuals.length} 篇命中)` : '可见手册目录'}</span>
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchInput('');
                  setSearchQuery('');
                }}
                className="text-indigo-600 hover:underline font-normal cursor-pointer"
              >
                查看全部
              </button>
            )}
          </div>
          <div className="p-2.5 space-y-4 max-h-[calc(100vh-240px)] overflow-y-auto">
            {listLoading ? (
              <div className="py-8 text-center text-xs text-slate-400">加载目录中...</div>
            ) : manuals.length === 0 ? (
              <div className="py-8 px-3 text-center text-xs text-slate-400">
                未在可见手册中找到匹配「{searchQuery}」的内容
              </div>
            ) : (
              groupedManuals.map(([groupName, items]) => (
                <div key={groupName} className="space-y-1">
                  <div className="px-2 text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                    {groupName}
                  </div>
                  {items.map((item) => {
                    const isSelected = item.id === selectedId;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setSelectedId(item.id);
                          setMobileTocOpen(false);
                        }}
                        className={`w-full text-left px-2.5 py-2 rounded-lg transition-colors cursor-pointer space-y-1 ${
                          isSelected
                            ? 'bg-indigo-50 text-indigo-900 border border-indigo-200'
                            : 'hover:bg-slate-50 text-slate-700 border border-transparent'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="text-[13px] font-medium truncate flex items-center gap-1">
                            {item.recommended && (
                              <Star className="w-3 h-3 text-amber-500 fill-amber-400 shrink-0" />
                            )}
                            <span className="truncate">{item.shortTitle}</span>
                          </span>
                          {searchQuery && (item.matchCount || 0) > 0 ? (
                            <span className="px-1.5 py-0.2 rounded-full bg-amber-100 text-amber-800 text-[10px] font-semibold shrink-0">
                              {item.matchCount}处
                            </span>
                          ) : (
                            <ChevronRight
                              className={`w-3.5 h-3.5 shrink-0 ${
                                isSelected ? 'text-indigo-500' : 'text-slate-300'
                              }`}
                            />
                          )}
                        </div>
                        {searchQuery && item.snippets && item.snippets.length > 0 ? (
                          <div className="text-[11px] text-slate-500 line-clamp-2 leading-snug">
                            {item.snippets[0]}
                          </div>
                        ) : (
                          <div className="text-[11px] text-slate-400 line-clamp-1">{item.summary}</div>
                        )}
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </aside>

        {/* 中间正文阅读区 */}
        <div
          ref={contentTopRef}
          className="manual-print-area flex-1 min-w-0 w-full bg-white rounded-xl border border-slate-200 shadow-xs p-5 sm:p-7"
        >
          {detailLoading ? (
            <div className="py-16 text-center text-sm text-slate-400">正在加载手册内容...</div>
          ) : !activeManual ? (
            <div className="py-16 text-center text-sm text-slate-400">请在左侧选择一篇操作手册阅读</div>
          ) : (
            <>
              <div className="no-print mb-4 pb-3 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-medium">
                    {activeManual.category}
                  </span>
                  <span className="font-mono text-[11px] text-slate-400">{activeManual.mdFile}</span>
                </div>
                <div className="flex items-center gap-3">
                  {activeManual.updatedAt && (
                    <span className="inline-flex items-center gap-1">
                      <Clock className="w-3.5 h-3.5 text-slate-400" />
                      更新于 {activeManual.updatedAt}
                    </span>
                  )}
                  <span>Word {formatBytes(activeManual.docxBytes)}</span>
                </div>
              </div>

              <MarkdownViewer
                content={content}
                highlightQuery={searchQuery}
                onNavigateManual={handleNavigateManualByFile}
              />
            </>
          )}
        </div>

        {/* 右侧章节大纲 (2xl 宽屏吸顶显示) */}
        {toc.length > 0 && (
          <aside className="no-print hidden 2xl:block w-[220px] shrink-0 sticky top-4 bg-white rounded-xl border border-slate-200 shadow-xs p-3.5">
            <div className="text-xs font-semibold text-slate-700 pb-2 mb-2 border-b border-slate-100">
              本篇章节大纲
            </div>
            <nav className="space-y-1 max-h-[calc(100vh-160px)] overflow-y-auto">
              {toc.map((h) => (
                <button
                  key={h.slug}
                  type="button"
                  onClick={() => scrollToHeading(h.slug)}
                  className={`w-full text-left text-xs py-1 rounded hover:text-indigo-700 hover:bg-indigo-50/70 transition-colors cursor-pointer truncate ${
                    h.level === 3 ? 'pl-4 text-slate-500' : 'pl-1.5 font-medium text-slate-700'
                  }`}
                  title={h.text}
                >
                  {h.text}
                </button>
              ))}
            </nav>
          </aside>
        )}
      </div>
    </div>
  );
};
