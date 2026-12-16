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
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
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

  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    setToken(null);
    window.dispatchEvent(new Event('ers:unauthorized'));
  }

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const data = await res.json();
    if (!res.ok) {
      throw new ApiError(data?.error || `请求失败 (${res.status})`, res.status);
    }
    return data as T;
  }

  const text = await res.text();
  if (!res.ok) {
    throw new ApiError(text || `请求失败 (${res.status})`, res.status);
  }
  return text as unknown as T;
}

export async function downloadCsv(url: string, fallbackName: string): Promise<void> {
  const token = getToken();
  const res = await fetch(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(txt || '导出失败');
  }
  const blob = await res.blob();
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = fallbackName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(objUrl);
}

export async function readCsvFileWithEncoding(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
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
  const n = Number(val || 0);
  const sign = n < 0 ? '-' : '';
  return `${sign}¥${Math.abs(n).toLocaleString('zh-CN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;
}

export function fmtPct(val: number | null | undefined): string {
  const n = Number(val || 0) * 100;
  return `${n.toFixed(1)}%`;
}
