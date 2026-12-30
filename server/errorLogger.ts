import type { NextFunction, Request, Response } from 'express';
import { db } from './db.js';

const SENSITIVE_KEY_RE = /pass|secret|token|apikey|api_key|auth|cookie|credential/i;
let writeCounter = 0;

export function resolveModuleFromPath(routePath: string): string {
  const p = String(routePath || '').toLowerCase();
  if (p.startsWith('/api/auth') || p.startsWith('/api/users')) return '登录与账号权限';
  if (
    p.startsWith('/api/projects') ||
    p.startsWith('/api/open-pool') ||
    p.startsWith('/api/claims') ||
    p.startsWith('/api/templates') ||
    p.startsWith('/api/template-sets') ||
    p.startsWith('/api/stage-templates') ||
    p.startsWith('/api/business-lines')
  ) {
    return '项目与项目组';
  }
  if (
    p.startsWith('/api/dispatches') ||
    p.startsWith('/api/borrow-requests') ||
    p.startsWith('/api/weekly-quotas')
  ) {
    return '周派工与借用审批';
  }
  if (p.startsWith('/api/timesheets')) return '工时报工与审核';
  if (
    p.startsWith('/api/settlements') ||
    p.startsWith('/api/attendance') ||
    p.startsWith('/api/dingtalk')
  ) {
    return '考勤与月度结算';
  }
  if (p.startsWith('/api/engineers') || p.startsWith('/api/engineer-tag')) return '资源档案与画像';
  if (p.startsWith('/api/master-plan') || p.startsWith('/api/future-supply')) return '人力资源主计划';
  if (p.startsWith('/api/maintenance') || p.startsWith('/api/quality')) return '维保与质量归档';
  if (p.startsWith('/api/wecom')) return '企业微信集成';
  if (p.startsWith('/api/ai-')) return 'AI 智能助手';
  if (p.startsWith('/api/manuals')) return '帮助与手册';
  if (
    p.startsWith('/api/admin') ||
    p.startsWith('/api/audit-logs') ||
    p.startsWith('/api/error-logs') ||
    p.startsWith('/api/benchmarks')
  ) {
    return 'RBAC 与系统配置';
  }
  return '其他接口';
}

export function classifyEventType(status: number, isPartial = false): string {
  if (isPartial) return '部分拦截';
  if (status >= 500) return '系统异常';
  if (status === 401) return '认证失败';
  if (status === 403) return '权限拒绝';
  if (status === 404) return '资源不存在';
  if (status === 429) return '限流拦截';
  return '业务拦截';
}

function sanitizeValue(val: unknown, depth = 0): unknown {
  if (val === null || val === undefined) return val;
  if (depth > 4) return '[TRUNCATED_DEPTH]';
  if (typeof val === 'string') {
    if (val.length > 240) {
      return `${val.slice(0, 120)}...（共 ${val.length} 字符）`;
    }
    return val;
  }
  if (typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    const sliced = val.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
    if (val.length > 20) {
      sliced.push(`...（共 ${val.length} 项）`);
    }
    return sliced;
  }
  const out: Record<string, unknown> = {};
  const entries = Object.entries(val as Record<string, unknown>).slice(0, 30);
  for (const [k, v] of entries) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = sanitizeValue(v, depth + 1);
    }
  }
  return out;
}

export function sanitizeRequestSummary(req: Request): string {
  try {
    const hasQuery = req.query && Object.keys(req.query).length > 0;
    const hasBody =
      req.body && typeof req.body === 'object' && Object.keys(req.body as Record<string, unknown>).length > 0;
    if (!hasQuery && !hasBody) return '';
    const payload: Record<string, unknown> = {};
    if (hasQuery) payload.query = sanitizeValue(req.query);
    if (hasBody) payload.body = sanitizeValue(req.body);
    const jsonStr = JSON.stringify(payload);
    if (jsonStr.length > 1200) {
      return `${jsonStr.slice(0, 1200)}...（共 ${jsonStr.length} 字符）`;
    }
    return jsonStr;
  } catch {
    return '';
  }
}

export function writeErrorEventLog(params: {
  eventType: string;
  httpStatus: number;
  httpMethod: string;
  routePath: string;
  module: string;
  errorMessage: string;
  internalDetail?: string;
  requestSummary?: string;
  operatorId?: number | null;
  operatorUsername?: string;
  operatorName?: string;
  operatorRole?: string;
  clientIp?: string;
}): void {
  try {
    db.prepare(
      `INSERT INTO error_event_logs
        (event_type, http_status, http_method, route_path, module, error_message, internal_detail, request_summary,
         operator_id, operator_username, operator_name, operator_role, client_ip)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      params.eventType,
      params.httpStatus,
      params.httpMethod,
      params.routePath,
      params.module,
      String(params.errorMessage || '').slice(0, 1500),
      String(params.internalDetail || '').slice(0, 2000),
      String(params.requestSummary || '').slice(0, 1500),
      params.operatorId ?? null,
      params.operatorUsername || '',
      params.operatorName || '未登录/匿名',
      params.operatorRole || '',
      params.clientIp || ''
    );

    writeCounter += 1;
    if (writeCounter % 200 === 0) {
      db.prepare(
        `DELETE FROM error_event_logs WHERE created_at < datetime('now', 'localtime', '-90 days')`
      ).run();
      db.prepare(
        `DELETE FROM error_event_logs
         WHERE id NOT IN (SELECT id FROM error_event_logs ORDER BY id DESC LIMIT 20000)`
      ).run();
    }
  } catch {
    // 绝不因日志写入失败或数据库关闭阻断正常业务响应
  }
}

export function apiErrorTrackerMiddleware(req: Request, res: Response, next: NextFunction): void {
  const lowerPath = req.path.toLowerCase();
  if (!lowerPath.startsWith('/api') || lowerPath.startsWith('/api/error-logs')) {
    next();
    return;
  }

  const origJson = res.json.bind(res);
  res.json = ((body: any) => {
    try {
      if (body && typeof body === 'object') {
        if (typeof body.error === 'string' && body.error.trim()) {
          res.locals.__capturedErrorMsg = body.error.trim();
        } else if (typeof body.message === 'string' && body.message.trim() && res.statusCode >= 400) {
          res.locals.__capturedErrorMsg = body.message.trim();
        }

        if (res.statusCode >= 200 && res.statusCode < 300) {
          const failedList = Array.isArray(body.failed) ? body.failed : [];
          const errList = Array.isArray(body.errors) ? body.errors : [];
          if (failedList.length > 0) {
            const reasons = failedList
              .slice(0, 5)
              .map((f: any) => String(f?.reason || f?.error || f?.engineerName || '').trim())
              .filter(Boolean);
            res.locals.__partialBlockMsg = `部分拦截（共 ${failedList.length} 条）：${reasons.join('；')}`;
          } else if (errList.length > 0) {
            const reasons = errList
              .slice(0, 5)
              .map((e: any) => (typeof e === 'string' ? e : String(e?.reason || e?.message || '')).trim())
              .filter(Boolean);
            res.locals.__partialBlockMsg = `部分拦截（共 ${errList.length} 条）：${reasons.join('；')}`;
          }
        }
      }
    } catch {
      // ignore capture parse error
    }
    return origJson(body);
  }) as Response['json'];

  const origSend = res.send.bind(res);
  res.send = ((body: any) => {
    try {
      if (
        res.statusCode >= 400 &&
        !res.locals.__capturedErrorMsg &&
        typeof body === 'string' &&
        body.trim()
      ) {
        res.locals.__capturedErrorMsg = body.trim().slice(0, 500);
      }
    } catch {
      // ignore
    }
    return origSend(body);
  }) as Response['send'];

  res.on('finish', () => {
    const partialMsg = String(res.locals.__partialBlockMsg || '').trim();
    const isErrorStatus = res.statusCode >= 400;
    if (!isErrorStatus && !partialMsg) return;

    const routePath = String((req.originalUrl || req.path || '').split('?')[0] || '');
    const method = String(req.method || 'GET').toUpperCase();
    const moduleName = resolveModuleFromPath(routePath);
    const eventType = classifyEventType(res.statusCode, !isErrorStatus && Boolean(partialMsg));
    const errorMessage =
      (!isErrorStatus && partialMsg) ||
      String(res.locals.__capturedErrorMsg || '').trim() ||
      `HTTP ${res.statusCode} ${res.statusMessage || '请求拦截/异常'}`;

    let operatorId: number | null = null;
    let operatorUsername = '';
    let operatorName = '未登录/匿名';
    let operatorRole = '';

    if (req.user) {
      operatorId = Number(req.user.userId) || null;
      operatorUsername = String(req.user.username || '');
      operatorName = String(req.user.displayName || req.user.username || '未知用户');
      operatorRole = String(req.user.role || '');
    } else if (routePath === '/api/auth/login' && req.body && typeof req.body === 'object') {
      const loginUser = String((req.body as Record<string, any>).username || '').trim();
      if (loginUser) {
        operatorUsername = loginUser;
        operatorName = `登录尝试:${loginUser}`;
      }
    }

    const clientIp = String(req.ip || req.socket?.remoteAddress || '');
    const requestSummary = sanitizeRequestSummary(req);
    const internalDetail = String(res.locals.__internalErrorDetail || '');

    writeErrorEventLog({
      eventType,
      httpStatus: res.statusCode,
      httpMethod: method,
      routePath,
      module: moduleName,
      errorMessage,
      internalDetail,
      requestSummary,
      operatorId,
      operatorUsername,
      operatorName,
      operatorRole,
      clientIp,
    });
  });

  next();
}
