import React, { useEffect, useRef, useState } from 'react';
import {
  Sparkles,
  X,
  Send,
  Square,
  Plus,
  History,
  BookOpen,
  ArrowUpRight,
  CheckCircle2,
  Loader2,
  Bot,
  Trash2,
} from 'lucide-react';
import { apiFetch, getToken, setToken, type CurrentUser } from '../api';
import { MarkdownViewer } from './MarkdownViewer';
import { ROLE_LABELS } from '../shared/domain';

interface CitationItem {
  id: string;
  title: string;
  section?: string;
}

interface SuggestedNavItem {
  tabKey: string;
  label: string;
}

interface ChatMessageItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  sourceMode?: 'llm' | 'local_fallback' | string;
  toolsUsed?: string[];
  toolLabels?: string[];
  citations?: CitationItem[];
  suggestedNavs?: SuggestedNavItem[];
  streaming?: boolean;
}

interface SessionSummary {
  id: number;
  title: string;
  updated_at: string;
}

interface AiAssistantWidgetProps {
  user: CurrentUser;
  currentTab: string;
  onNavigateTab: (tabKey: string) => void;
  onOpenManual: (manualId: string) => void;
  externalOpenTick?: number;
}

const TOOL_LABELS: Record<string, string> = {
  inspect_my_work_status: '已查本人派工与额度',
  inspect_project: '已查实时项目与阻塞',
  inspect_engineer: '已查工程师档案与借用',
  inspect_pending_approvals: '已查待审与待办',
  inspect_master_plan_bottleneck: '已测算主计划瓶颈',
  search_system_knowledge: '已检索规则与手册',
  inspect_system_health: '已查系统健康与备份',
};

export const AiAssistantWidget: React.FC<AiAssistantWidgetProps> = ({
  user,
  currentTab,
  onNavigateTab,
  onOpenManual,
  externalOpenTick = 0,
}) => {
  const [open, setOpen] = useState(false);
  const [llmEnabled, setLlmEnabled] = useState(false);
  const [modelName, setModelName] = useState('本地系统智能诊断');
  const [quickPrompts, setQuickPrompts] = useState<string[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<number>(0);
  const [showHistory, setShowHistory] = useState(false);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [activeToolLabel, setActiveToolLabel] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (externalOpenTick > 0) {
      setOpen(true);
    }
  }, [externalOpenTick]);

  const loadBootstrap = async () => {
    try {
      const res = await apiFetch<{
        llmEnabled: boolean;
        modelName: string;
        quickPrompts: string[];
        sessions: SessionSummary[];
      }>(`/api/ai-assistant/bootstrap?tab=${encodeURIComponent(currentTab)}`);
      setLlmEnabled(Boolean(res.llmEnabled));
      setModelName(res.modelName || '本地系统智能诊断');
      setQuickPrompts(res.quickPrompts || []);
      setSessions(res.sessions || []);
    } catch {
      // ignore bootstrap error silently until user opens
    }
  };

  useEffect(() => {
    if (open) {
      loadBootstrap();
    }
  }, [open, currentTab]);

  useEffect(() => {
    if (open) {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [messages, activeToolLabel, open]);

  const loadSessionSeqRef = useRef(0);

  const handleLoadSession = async (sid: number) => {
    const seq = ++loadSessionSeqRef.current;
    if (streaming) abortRef.current?.abort();
    setShowHistory(false);
    setErrorMsg('');
    setActiveToolLabel('');
    try {
      const res = await apiFetch<{
        session: SessionSummary;
        messages: any[];
      }>(`/api/ai-assistant/sessions/${sid}/messages`);
      if (seq !== loadSessionSeqRef.current) return;
      setActiveSessionId(sid);
      setMessages(
        (res.messages || []).map((m) => ({
          id: `hist-${m.id}`,
          role: m.role,
          content: m.content,
          sourceMode: m.sourceMode,
          toolsUsed: m.toolsUsed || [],
          citations: m.citations || [],
        }))
      );
    } catch (err: any) {
      if (seq !== loadSessionSeqRef.current) return;
      setErrorMsg(err?.message || '加载历史对话失败');
    }
  };

  const handleNewChat = () => {
    loadSessionSeqRef.current++;
    if (streaming) abortRef.current?.abort();
    setActiveSessionId(0);
    setMessages([]);
    setShowHistory(false);
    setErrorMsg('');
    setActiveToolLabel('');
  };

  const sendMessage = async (textToSend?: string) => {
    const clean = (textToSend ?? input).trim();
    if (!clean || streaming) return;
    loadSessionSeqRef.current++;

    setErrorMsg('');
    if (!textToSend) setInput('');
    setShowHistory(false);

    const userMsgId = `u-${Date.now()}`;
    const botMsgId = `a-${Date.now()}`;

    setMessages((prev) => [
      ...prev,
      { id: userMsgId, role: 'user', content: clean },
      {
        id: botMsgId,
        role: 'assistant',
        content: '',
        toolLabels: [],
        toolsUsed: [],
        citations: [],
        suggestedNavs: [],
        streaming: true,
      },
    ]);

    setStreaming(true);
    setActiveToolLabel('正在分析您的问题并检索系统状态...');
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const token = getToken();
      const resp = await fetch('/api/ai-assistant/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          sessionId: activeSessionId || undefined,
          message: clean,
          currentTab,
        }),
        signal: controller.signal,
      });

      if (!resp.ok) {
        if (resp.status === 401) {
          setToken(null);
          window.dispatchEvent(new Event('ers:unauthorized'));
        }
        let msg = `请求失败 (${resp.status})`;
        try {
          const j = await resp.json();
          if (j?.error) msg = j.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }

      const reader = resp.body?.getReader();
      if (!reader) throw new Error('浏览器不支持流式响应');
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      const processRawEvent = (rawEv: string) => {
        if (controller.signal.aborted) return;
        const dataLine = rawEv
          .split(/\r?\n/)
          .find((l) => l.startsWith('data: '));
        if (!dataLine) return;
        let ev: any;
        try {
          ev = JSON.parse(dataLine.slice(6));
        } catch {
          return;
        }

        if (ev.type === 'session' && ev.sessionId) {
          setActiveSessionId(Number(ev.sessionId));
        } else if (ev.type === 'tool') {
          setActiveToolLabel(ev.label || '正在查询系统...');
          setMessages((prev) =>
            prev.map((m) =>
              m.id === botMsgId
                ? {
                    ...m,
                    toolLabels: Array.from(new Set([...(m.toolLabels || []), ev.label])),
                  }
                : m
            )
          );
        } else if (ev.type === 'delta') {
          setActiveToolLabel('');
          setMessages((prev) =>
            prev.map((m) =>
              m.id === botMsgId ? { ...m, content: m.content + String(ev.text || '') } : m
            )
          );
        } else if (ev.type === 'done') {
          setActiveToolLabel('');
          setMessages((prev) =>
            prev.map((m) =>
              m.id === botMsgId
                ? {
                    ...m,
                    content: ev.fullText || m.content,
                    sourceMode: ev.sourceMode,
                    toolsUsed: ev.toolsUsed || [],
                    citations: ev.citations || [],
                    suggestedNavs: ev.suggestedNavs || [],
                    streaming: false,
                  }
                : m
            )
          );
        } else if (ev.type === 'error') {
          throw new Error(ev.error || '生成回复失败');
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          if (buffer.trim()) {
            for (const rawEv of buffer.split(/\r?\n\r?\n/)) {
              if (rawEv.trim()) processRawEvent(rawEv);
            }
          }
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() || '';
        for (const rawEv of events) {
          processRawEvent(rawEv);
        }
      }
      if (!controller.signal.aborted) {
        loadBootstrap();
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        setActiveToolLabel('');
        setMessages((prev) =>
          prev.map((m) =>
            m.id === botMsgId
              ? { ...m, content: m.content || '（已手动停止生成）', streaming: false }
              : m
          )
        );
      } else {
        setErrorMsg(err?.message || '发送失败，请稍后重试');
        setMessages((prev) =>
          prev.map((m) =>
            m.id === botMsgId
              ? {
                  ...m,
                  content: m.content || `⚠️ ${err?.message || '连接中断，请重试。'}`,
                  streaming: false,
                }
              : m
          )
        );
      }
    } finally {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === botMsgId && m.streaming
            ? {
                ...m,
                content: m.content || '（连接意外中断，请重试）',
                streaming: false,
              }
            : m
        )
      );
      if (abortRef.current === controller) {
        setStreaming(false);
        setActiveToolLabel('');
        abortRef.current = null;
      }
    }
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  return (
    <>
      {/* 右下角悬浮气泡 */}
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="no-print fixed bottom-20 right-4 lg:bottom-6 lg:right-6 z-40 inline-flex items-center gap-2 px-4 py-2.5 rounded-full bg-gradient-to-r from-indigo-600 to-violet-600 hover:from-indigo-700 hover:to-violet-700 text-white shadow-lg shadow-indigo-500/30 text-xs font-semibold cursor-pointer transition-all hover:scale-105"
          title="打开系统 AI 智能助手（可随时提问与实时排障）"
        >
          <Sparkles className="w-4 h-4" />
          <span>AI 助手</span>
        </button>
      )}

      {/* 滑出式对话抽屉 */}
      {open && (
        <div
          className="no-print fixed inset-0 z-50 flex justify-end bg-slate-900/30 backdrop-blur-[1px]"
          onClick={() => setOpen(false)}
        >
          <div
            className="w-full sm:w-[470px] max-w-full h-full bg-white shadow-2xl border-l border-slate-200 flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            {/* 顶栏 */}
            <div className="px-4 py-3 bg-slate-900 text-white flex items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center shrink-0">
                  <Bot className="w-4 h-4 text-indigo-300" />
                </div>
                <div className="min-w-0">
                  <div className="text-sm font-semibold truncate flex items-center gap-1.5">
                    <span>系统 AI 智能助手</span>
                  </div>
                  <div className="text-[11px] text-slate-300 flex items-center gap-1.5 truncate">
                    <span
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        llmEnabled ? 'bg-emerald-400' : 'bg-amber-400'
                      }`}
                    />
                    <span className="truncate">
                      {llmEnabled ? `大模型在线 · ${modelName}` : '本地系统智能诊断'} · {ROLE_LABELS[user.role]}
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => setShowHistory((v) => !v)}
                  className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer"
                  title="历史对话"
                >
                  <History className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={handleNewChat}
                  className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer"
                  title="开启新对话"
                >
                  <Plus className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer"
                  title="关闭"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* 历史会话下拉面板 */}
            {showHistory && (
              <div className="border-b border-slate-200 bg-slate-50 max-h-60 overflow-y-auto p-2.5 space-y-1 shrink-0">
                <div className="px-2 py-1 text-[11px] font-semibold text-slate-500">
                  我的近期对话（{sessions.length}）
                </div>
                {sessions.length === 0 ? (
                  <div className="px-2 py-3 text-xs text-slate-400">暂无历史对话记录</div>
                ) : (
                  sessions.map((s) => (
                    <div
                      key={s.id}
                      className={`w-full px-2.5 py-2 rounded-lg text-xs flex items-center justify-between gap-2 ${
                        s.id === activeSessionId
                          ? 'bg-indigo-50 text-indigo-800 border border-indigo-200'
                          : 'hover:bg-white text-slate-700'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => handleLoadSession(s.id)}
                        className="flex-1 text-left flex items-center justify-between gap-2 min-w-0 cursor-pointer"
                      >
                        <span className="truncate font-medium">{s.title}</span>
                        <span className="text-[10px] text-slate-400 shrink-0">
                          {s.updated_at.slice(5, 16)}
                        </span>
                      </button>
                      <button
                        type="button"
                        title="删除会话"
                        onClick={async (e) => {
                          e.stopPropagation();
                          if (activeSessionId === s.id) {
                            abortRef.current?.abort();
                          }
                          try {
                            await apiFetch(`/api/ai-assistant/sessions/${s.id}`, { method: 'DELETE' });
                            setSessions((prev) => prev.filter((item) => item.id !== s.id));
                            if (activeSessionId === s.id) {
                              setActiveSessionId(0);
                              setMessages([]);
                            }
                          } catch (err: any) {
                            setErrorMsg(err?.message || '删除会话失败');
                          }
                        }}
                        className="p-1 text-slate-400 hover:text-rose-600 rounded cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}

            {/* 消息区域 */}
            <div className="flex-1 overflow-y-auto p-4 space-y-4 bg-slate-50">
              {messages.length === 0 ? (
                <div className="space-y-4 pt-2">
                  <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2 shadow-xs">
                    <div className="text-sm font-semibold text-slate-900">
                      你好，{user.displayName}！我是你的专属系统助手
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      我不仅熟悉全套操作手册与业务规则，还能按您的权限<strong>实时查询系统状态</strong>帮您排障（如「为什么今天报不了工」「项目为什么归档不了」「某位工程师为什么拉不进组」）。
                    </p>
                  </div>

                  <div className="space-y-2">
                    <div className="text-[11px] font-semibold text-slate-500 px-1">
                      猜您想问（点击直接提问）：
                    </div>
                    {quickPrompts.map((qp, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => sendMessage(qp)}
                        className="w-full text-left px-3.5 py-2.5 rounded-xl bg-white hover:bg-indigo-50/70 border border-slate-200 hover:border-indigo-300 text-xs text-slate-700 hover:text-indigo-900 transition-colors cursor-pointer flex items-center justify-between gap-2 shadow-2xs"
                      >
                        <span>{qp}</span>
                        <ArrowUpRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                messages.map((m) => (
                  <div
                    key={m.id}
                    className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}
                  >
                    {m.role === 'user' ? (
                      <div className="max-w-[85%] px-3.5 py-2.5 rounded-2xl rounded-tr-sm bg-indigo-600 text-white text-xs leading-relaxed whitespace-pre-wrap shadow-xs">
                        {m.content}
                      </div>
                    ) : (
                      <div className="w-full bg-white rounded-2xl rounded-tl-sm border border-slate-200 p-3.5 space-y-2.5 shadow-xs">
                        {(m.toolLabels && m.toolLabels.length > 0) || (m.toolsUsed && m.toolsUsed.length > 0) ? (
                          <div className="flex flex-wrap gap-1.5">
                            {(m.toolLabels && m.toolLabels.length > 0
                              ? m.toolLabels
                              : (m.toolsUsed || []).map((t) => TOOL_LABELS[t] || t)
                            ).map((lbl, i) => (
                              <span
                                key={i}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-medium"
                              >
                                <CheckCircle2 className="w-3 h-3" />
                                {lbl}
                              </span>
                            ))}
                          </div>
                        ) : null}

                        {m.content ? (
                          <div className="text-xs">
                            <MarkdownViewer
                              content={m.content}
                              onNavigateManual={(fileName) => {
                                setOpen(false);
                                onOpenManual(fileName.replace(/\.md$/, ''));
                              }}
                            />
                          </div>
                        ) : (
                          <div className="flex items-center gap-2 text-xs text-slate-500 py-1">
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-600" />
                            <span>{activeToolLabel || '正在思考...'}</span>
                          </div>
                        )}

                        {!m.streaming &&
                          ((m.citations && m.citations.length > 0) ||
                            (m.suggestedNavs && m.suggestedNavs.length > 0)) && (
                            <div className="pt-2 border-t border-slate-100 flex flex-wrap gap-1.5">
                              {m.citations?.map((c) => (
                                <button
                                  key={c.id}
                                  type="button"
                                  onClick={() => {
                                    setOpen(false);
                                    onOpenManual(c.id);
                                  }}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-100 hover:bg-indigo-50 text-slate-700 hover:text-indigo-700 text-[11px] font-medium cursor-pointer"
                                >
                                  <BookOpen className="w-3 h-3" />
                                  <span>{c.title}</span>
                                </button>
                              ))}
                              {m.suggestedNavs?.map((nv) => (
                                <button
                                  key={nv.tabKey}
                                  type="button"
                                  onClick={() => {
                                    setOpen(false);
                                    onNavigateTab(nv.tabKey);
                                  }}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-[11px] font-medium cursor-pointer"
                                >
                                  <span>前往「{nv.label}」</span>
                                  <ArrowUpRight className="w-3 h-3" />
                                </button>
                              ))}
                            </div>
                          )}
                      </div>
                    )}
                  </div>
                ))
              )}
              {streaming && activeToolLabel && (
                <div className="flex items-center gap-1.5 text-[11px] text-indigo-600 px-1">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  <span>{activeToolLabel}</span>
                </div>
              )}
              <div ref={bottomRef} />
            </div>

            {errorMsg && (
              <div className="px-4 py-1.5 bg-rose-50 border-t border-rose-200 text-rose-700 text-[11px]">
                {errorMsg}
              </div>
            )}

            {/* 底部输入栏 */}
            <div className="p-3 bg-white border-t border-slate-200 shrink-0 pb-safe">
              <div className="flex items-end gap-2">
                <textarea
                  rows={2}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      sendMessage();
                    }
                  }}
                  placeholder="描述您的问题（如：为什么我今天报不了工？项目XXX怎么归档？）..."
                  className="flex-1 resize-none px-3 py-2 text-xs border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
                />
                {streaming ? (
                  <button
                    type="button"
                    onClick={() => abortRef.current?.abort()}
                    className="px-3 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-medium cursor-pointer shrink-0 flex items-center gap-1"
                  >
                    <Square className="w-3.5 h-3.5" />
                    <span>停止</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!input.trim()}
                    onClick={() => sendMessage()}
                    className="px-3.5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white text-xs font-medium cursor-pointer shrink-0 flex items-center gap-1"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>发送</span>
                  </button>
                )}
              </div>
              <div className="mt-1.5 text-[10px] text-slate-400 flex items-center justify-between">
                <span>Enter 发送 · Shift+Enter 换行</span>
                <span>严格按当前角色脱敏查库</span>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
