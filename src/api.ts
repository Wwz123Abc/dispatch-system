import type { UserRole } from './shared/domain';

export interface CurrentUser {
  id: number;
  username: string;
  displayName: string;
  role: UserRole;
  department: string;
  engineerId: number | null;
  engineerCode: string | null;
  engineerName: string | null;
  resourceType: 'CORE' | 'FLOAT' | null;
  jobRole: string | null;
  expLevel: string | null;
  isWeakDefaultPassword?: boolean;
}

const TOKEN_KEY = 'ers_auth_token';

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  status: number;
  data?: any;
  constructor(message: string, status: number, data?: any) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export async function apiFetch<T = any>(
  url: string,
  options: RequestInit = {}
): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const timeoutMs =
    url.includes('/master-plan/balance/advise') || url.includes('/master-plan/ai-balance')
      ? 90000
      : 30000;
  const controller = new AbortController();
  let didTimeout = false;
  const timer = window.setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  let res: Response;
  try {
    res = await fetch(url, { ...options, headers, signal: controller.signal });
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      if (didTimeout) {
        throw new ApiError('请求超时，请检查网络或稍后重试', 408);
      }
      throw err;
    }
    throw new ApiError('网络连接失败，请确认网络畅通后重试', 0);
  } finally {
    window.clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }

  if (res.status === 401) {
    setToken(null);
    window.dispatchEvent(new Event('ers:unauthorized'));
  }

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      throw new ApiError(`服务返回格式异常 (${res.status})`, res.status);
    }
    if (!res.ok) {
      throw new ApiError(data?.error || `请求失败 (${res.status})`, res.status, data);
    }
    return data as T;
  }

  const text = await res.text();
  if (!res.ok) {
    throw new ApiError(
      res.status >= 502 && res.status <= 504
        ? `服务暂时不可用 (${res.status})，请稍后重试`
        : text || `请求失败 (${res.status})`,
      res.status
    );
  }
  return text as unknown as T;
}

export async function downloadBinaryFile(url: string, fallbackName: string): Promise<void> {
  const token = getToken();
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 30000);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: controller.signal,
    });
  } catch (err: any) {
    window.clearTimeout(timer);
    if (err?.name === 'AbortError') {
      throw new ApiError('导出超时，请稍后重试', 408);
    }
    throw new ApiError('网络连接失败，导出中断', 0);
  }
  window.clearTimeout(timer);

  if (res.status === 401) {
    setToken(null);
    window.dispatchEvent(new CustomEvent('ers:unauthorized'));
    throw new ApiError('登录状态已失效，请重新登录', 401);
  }
  if (!res.ok) {
    const txt = await res.text();
    let msg = txt || `导出失败 (${res.status})`;
    try {
      const parsed = JSON.parse(txt);
      if (parsed?.error) msg = parsed.error;
    } catch {
      // plain text
    }
    throw new ApiError(msg, res.status);
  }
  let filename = fallbackName;
  const cd = res.headers.get('content-disposition') || '';
  const utf8Match = cd.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    try {
      filename = decodeURIComponent(utf8Match[1].trim());
    } catch {
      // keep fallback
    }
  } else {
    const plainMatch = cd.match(/filename="([^"]+)"/i);
    if (plainMatch?.[1]) filename = plainMatch[1];
  }

  const blob = await res.blob();
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(objUrl), 1000);
}

export async function downloadCsv(url: string, fallbackName: string): Promise<void> {
  return downloadBinaryFile(url, fallbackName);
}

export async function readCsvFileWithEncoding(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buf);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(buf);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buf);
    } catch {
      return new TextDecoder('utf-8').decode(buf);
    }
  }
}

export function fmtMoney(val: number | null | undefined): string {
  const raw = Number(val ?? 0);
  const n = Number.isFinite(raw) ? raw : 0;
  const sign = n < 0 ? '-' : '';
  return `${sign}¥${Math.abs(n).toLocaleString('zh-CN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;
}

export function fmtPct(val: number | null | undefined): string {
  const raw = Number(val ?? 0) * 100;
  const n = Number.isFinite(raw) ? raw : 0;
  return `${n.toFixed(1)}%`;
}
