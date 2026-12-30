import { Router } from 'express';
import { db } from '../db.js';
import { requireAuth, requireRoles } from '../auth.js';
import {
  getAiLlmConfig,
  getQuickPromptsForUser,
  isLlmReady,
  runAiAssistantStream,
  safeExternalJsonPost,
  validateExternalLlmBaseUrl,
} from '../aiAssistant.js';
import { getLocalDateTimeStr } from '../../src/shared/domain.js';

export const aiAssistantRouter = Router();

// 每用户滑动窗口限流（1分钟最多 20 次提问）
const chatRateMap = new Map<number, number[]>();

function checkChatRateLimit(userId: number): boolean {
  const now = Date.now();
  const windowStart = now - 60_000;
  const list = (chatRateMap.get(userId) || []).filter((ts) => ts > windowStart);
  if (list.length >= 20) {
    chatRateMap.set(userId, list);
    return false;
  }
  list.push(now);
  chatRateMap.set(userId, list);
  return true;
}

// 1. 初始化 AI 助手面板（模型状态、快捷问题、本人最近会话）
aiAssistantRouter.get('/ai-assistant/bootstrap', requireAuth, (req, res) => {
  const cfg = getAiLlmConfig();
  const currentTab = String(req.query.tab || 'dashboard').trim();
  const sessions = db
    .prepare(
      `SELECT id, title, updated_at
       FROM ai_chat_sessions
       WHERE user_id = ?
       ORDER BY updated_at DESC, id DESC
       LIMIT 20`
    )
    .all(req.user!.userId);

  res.json({
    llmEnabled: isLlmReady(cfg),
    modelName: isLlmReady(cfg) ? String(cfg.model_name || 'deepseek-chat') : '本地系统智能诊断',
    quickPrompts: getQuickPromptsForUser(req.user!.role, currentTab),
    sessions,
  });
});

// 2. 获取某会话历史消息（严格仅本人可见）
aiAssistantRouter.get('/ai-assistant/sessions/:id/messages', requireAuth, (req, res) => {
  const sid = Number(req.params.id);
  if (!Number.isInteger(sid) || sid <= 0) {
    res.status(400).json({ error: '无效的会话 ID' });
    return;
  }
  const session = db
    .prepare(`SELECT id, user_id, title, updated_at FROM ai_chat_sessions WHERE id = ?`)
    .get(sid) as { id: number; user_id: number; title: string; updated_at: string } | undefined;
  if (!session) {
    res.status(404).json({ error: '会话不存在' });
    return;
  }
  if (Number(session.user_id) !== req.user!.userId) {
    res.status(403).json({ error: '权限不足：仅可查看本人对话记录' });
    return;
  }

  const rows = db
    .prepare(
      `SELECT id, role_sender, content, page_tab, source_mode, tools_used_json, citations_json, created_at
       FROM ai_chat_messages
       WHERE session_id = ?
       ORDER BY id ASC`
    )
    .all(sid) as Record<string, any>[];

  const messages = rows.map((r) => ({
    id: r.id,
    role: r.role_sender,
    content: r.content,
    pageTab: r.page_tab,
    sourceMode: r.source_mode,
    toolsUsed: (() => {
      try {
        return JSON.parse(r.tools_used_json || '[]');
      } catch {
        return [];
      }
    })(),
    citations: (() => {
      try {
        return JSON.parse(r.citations_json || '[]');
      } catch {
        return [];
      }
    })(),
    createdAt: r.created_at,
  }));

  res.json({ session, messages });
});

// 3. 流式对话与诊断（SSE）
aiAssistantRouter.post('/ai-assistant/chat', requireAuth, async (req, res) => {
  if (!checkChatRateLimit(req.user!.userId)) {
    res.status(429).json({ error: '提问过于频繁，请 1 分钟后再试（每分钟上限 20 次）' });
    return;
  }

  const rawMsg = String(req.body?.message || '').trim();
  if (!rawMsg) {
    res.status(400).json({ error: '请输入您的问题' });
    return;
  }
  if (rawMsg.length > 2000) {
    res.status(400).json({ error: '单次提问内容不可超过 2000 字' });
    return;
  }

  const currentTab = String(req.body?.currentTab || 'dashboard').trim();
  const nowStr = getLocalDateTimeStr();
  let sessionId = Number(req.body?.sessionId || 0);
  let sessionTitle = rawMsg.slice(0, 26);

  if (sessionId > 0) {
    const existing = db
      .prepare(`SELECT id, user_id, title FROM ai_chat_sessions WHERE id = ?`)
      .get(sessionId) as { id: number; user_id: number; title: string } | undefined;
    if (!existing) {
      res.status(404).json({ error: '会话不存在' });
      return;
    }
    if (Number(existing.user_id) !== req.user!.userId) {
      res.status(403).json({ error: '权限不足：无权向他人会话追加消息' });
      return;
    }
    sessionTitle = existing.title;
  } else {
    const ins = db
      .prepare(
        `INSERT INTO ai_chat_sessions (user_id, username, display_name, role, title, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        req.user!.userId,
        req.user!.username,
        req.user!.displayName,
        req.user!.role,
        sessionTitle,
        nowStr,
        nowStr
      );
    sessionId = Number(ins.lastInsertRowid);
  }

  // 加载最近 6 轮上下文
  const prevRows = db
    .prepare(
      `SELECT role_sender, content
       FROM ai_chat_messages
       WHERE session_id = ?
       ORDER BY id DESC LIMIT 12`
    )
    .all(sessionId) as { role_sender: 'user' | 'assistant'; content: string }[];
  const history = prevRows.reverse().map((r) => ({ role: r.role_sender, content: r.content }));

  // 先持久化用户提问
  db.prepare(
    `INSERT INTO ai_chat_messages (session_id, user_id, role_sender, content, page_tab, source_mode, created_at)
     VALUES (?, ?, 'user', ?, ?, 'user', ?)`
  ).run(sessionId, req.user!.userId, rawMsg, currentTab, nowStr);

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const sendSse = (payload: any) => {
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    }
  };

  sendSse({ type: 'session', sessionId, title: sessionTitle });

  const abortCtrl = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abortCtrl.abort();
  };
  res.on('close', onClose);

  try {
    const result = await runAiAssistantStream({
      user: req.user!,
      message: rawMsg,
      currentTab,
      history,
      sessionId,
      signal: abortCtrl.signal,
      onEvent: (ev) => sendSse(ev),
    });

    const doneStr = getLocalDateTimeStr();
    const stillExists = db.prepare(`SELECT 1 FROM ai_chat_sessions WHERE id = ?`).get(sessionId);
    if (stillExists) {
      db.prepare(
        `INSERT INTO ai_chat_messages
         (session_id, user_id, role_sender, content, page_tab, source_mode, tools_used_json, citations_json, created_at)
         VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?)`
      ).run(
        sessionId,
        req.user!.userId,
        result.fullText,
        currentTab,
        result.sourceMode,
        JSON.stringify(result.toolsUsed),
        JSON.stringify(result.citations),
        doneStr
      );
      db.prepare(`UPDATE ai_chat_sessions SET updated_at = ? WHERE id = ?`).run(doneStr, sessionId);
    }
  } catch (err: any) {
    if (!abortCtrl.signal.aborted) {
      sendSse({ type: 'error', error: err?.message || '智能助手处理失败，请稍后重试' });
    }
  } finally {
    res.off('close', onClose);
    if (!res.writableEnded) {
      res.end();
    }
  }
});

// 4. 管理员：测试 AI 大模型连通性
aiAssistantRouter.post('/ai-llm/test', requireAuth, requireRoles('admin'), async (req, res) => {
  const saved = getAiLlmConfig();
  const savedBaseUrl = String(saved.api_base_url || 'https://api.deepseek.com/v1')
    .trim()
    .replace(/\/+$/, '');
  const rawBaseUrl = String(req.body?.apiBaseUrl || savedBaseUrl).trim();
  const urlCheck = validateExternalLlmBaseUrl(rawBaseUrl);
  if (!urlCheck.ok) {
    res.status(400).json({ error: urlCheck.error });
    return;
  }
  const baseUrl = urlCheck.normalizedUrl;

  const rawInputKey = String(req.body?.apiKey || '').trim();
  const hasNewPlainKey = Boolean(rawInputKey && !rawInputKey.includes('****'));
  if (!hasNewPlainKey && baseUrl !== savedBaseUrl) {
    res.status(400).json({
      error: '安全限制：更换 AI 接口地址测试时，请重新填写明文 API Key，禁止跨地址复用已保存密钥',
    });
    return;
  }
  const apiKey = hasNewPlainKey ? rawInputKey : String(saved.api_key || '').trim();
  const modelName = String(req.body?.modelName || saved.model_name || 'deepseek-chat').trim();
  const rawTimeout =
    req.body?.timeoutMs !== undefined && req.body?.timeoutMs !== null && String(req.body.timeoutMs).trim() !== ''
      ? Number(req.body.timeoutMs)
      : Number(saved.timeout_ms ?? 15000);
  const timeoutMs = Math.min(60000, Math.max(3000, Number.isFinite(rawTimeout) ? rawTimeout : 15000));

  if (!apiKey) {
    res.status(400).json({ error: '请先填写有效的 API Key 再测试连通性' });
    return;
  }

  const startedAt = Date.now();
  try {
    const resp = await safeExternalJsonPost(`${baseUrl}/chat/completions`, {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: modelName,
        temperature: 0,
        max_tokens: 24,
        messages: [{ role: 'user', content: '请回复：连接正常' }],
      }),
      timeoutMs,
    });
    const latencyMs = Date.now() - startedAt;
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      res.status(502).json({
        error: `大模型接口返回 HTTP ${resp.status}（耗时 ${latencyMs}ms）：${errText.slice(0, 180)}`,
      });
      return;
    }
    const data = (await resp.json()) as any;
    const reply = String(data?.choices?.[0]?.message?.content || '').trim();
    res.json({ ok: true, latencyMs, model: modelName, replyPreview: reply || 'OK' });
  } catch (err: any) {
    res.status(502).json({
      error: `连接大模型失败：${err?.message || '请求超时或网络不可达'}`,
    });
  }
});

// 5. 管理员：全员 AI 提问记录与热点洞察
aiAssistantRouter.get('/ai-assistant/admin/logs', requireAuth, requireRoles('admin'), (req, res) => {
  const rawLimit =
    req.query.limit !== undefined && String(req.query.limit).trim() !== '' ? Number(req.query.limit) : 30;
  const rawOffset =
    req.query.offset !== undefined && String(req.query.offset).trim() !== '' ? Number(req.query.offset) : 0;
  const limit = Math.min(100, Math.max(1, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 30));
  const offset = Math.max(0, Number.isFinite(rawOffset) ? Math.trunc(rawOffset) : 0);
  const roleFilter = String(req.query.role || '').trim();
  const sourceFilter = String(req.query.sourceMode || '').trim();
  const keyword = String(req.query.keyword || '').trim();

  const conds: string[] = [`m.role_sender = 'user'`];
  const params: any[] = [];
  if (roleFilter) {
    conds.push(`s.role = ?`);
    params.push(roleFilter);
  }
  if (keyword) {
    conds.push(`(m.content LIKE ? OR s.display_name LIKE ? OR s.username LIKE ?)`);
    const like = `%${keyword}%`;
    params.push(like, like, like);
  }
  if (sourceFilter) {
    conds.push(
      `(SELECT a.source_mode FROM ai_chat_messages a WHERE a.session_id = m.session_id AND a.id > m.id AND a.role_sender = 'assistant' ORDER BY a.id ASC LIMIT 1) = ?`
    );
    params.push(sourceFilter);
  }

  const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const total = (
    db
      .prepare(
        `SELECT COUNT(*) as c
         FROM ai_chat_messages m
         JOIN ai_chat_sessions s ON s.id = m.session_id
         ${whereSql}`
      )
      .get(...params) as { c: number }
  ).c;

  const rows = db
    .prepare(
      `SELECT m.id, m.session_id, m.content as question, m.page_tab, m.created_at,
              s.username, s.display_name, s.role,
              (SELECT a.content FROM ai_chat_messages a WHERE a.session_id = m.session_id AND a.id > m.id AND a.role_sender = 'assistant' ORDER BY a.id ASC LIMIT 1) as answer,
              (SELECT a.source_mode FROM ai_chat_messages a WHERE a.session_id = m.session_id AND a.id > m.id AND a.role_sender = 'assistant' ORDER BY a.id ASC LIMIT 1) as source_mode,
              (SELECT a.tools_used_json FROM ai_chat_messages a WHERE a.session_id = m.session_id AND a.id > m.id AND a.role_sender = 'assistant' ORDER BY a.id ASC LIMIT 1) as tools_used_json
       FROM ai_chat_messages m
       JOIN ai_chat_sessions s ON s.id = m.session_id
       ${whereSql}
       ORDER BY m.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset) as Record<string, any>[];

  const stats = db
    .prepare(
      `SELECT COUNT(*) as totalQuestions,
              COUNT(DISTINCT user_id) as uniqueUsers
       FROM ai_chat_messages WHERE role_sender = 'user'`
    )
    .get() as { totalQuestions: number; uniqueUsers: number };

  res.json({
    total,
    stats,
    logs: rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      username: r.username,
      displayName: r.display_name,
      role: r.role,
      pageTab: r.page_tab,
      question: r.question,
      answer: r.answer || '',
      sourceMode: r.source_mode || 'local_fallback',
      toolsUsed: (() => {
        try {
          return JSON.parse(r.tools_used_json || '[]');
        } catch {
          return [];
        }
      })(),
      createdAt: r.created_at,
    })),
  });
});

aiAssistantRouter.delete('/ai-assistant/sessions/:id', requireAuth, (req, res) => {
  const sessionId = Number(req.params.id);
  if (!Number.isInteger(sessionId) || sessionId <= 0) {
    res.status(400).json({ error: '无效会话 ID' });
    return;
  }
  const session = db
    .prepare(`SELECT id, user_id FROM ai_chat_sessions WHERE id = ?`)
    .get(sessionId) as { id: number; user_id: number } | undefined;
  if (!session) {
    res.status(404).json({ error: '会话不存在' });
    return;
  }
  if (session.user_id !== req.user!.userId && req.user!.role !== 'admin') {
    res.status(403).json({ error: '仅会话本人或系统管理员可删除该对话记录' });
    return;
  }
  db.prepare(`DELETE FROM ai_chat_messages WHERE session_id = ?`).run(sessionId);
  db.prepare(`DELETE FROM ai_chat_sessions WHERE id = ?`).run(sessionId);
  res.json({ ok: true });
});
