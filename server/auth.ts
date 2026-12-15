import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Request, Response, NextFunction } from 'express';
import { db } from './db.js';
import type { UserRole } from '../src/shared/domain.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function resolveJwtSecret(): string {
  if (process.env.ERS_JWT_SECRET && process.env.ERS_JWT_SECRET.trim().length >= 16) {
    return process.env.ERS_JWT_SECRET.trim();
  }
  const dataDir = path.resolve(__dirname, '..', 'data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  const secretFile = path.join(dataDir, '.jwt_secret');
  if (fs.existsSync(secretFile)) {
    const existing = fs.readFileSync(secretFile, 'utf8').trim();
    if (existing.length >= 32) return existing;
  }
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(secretFile, generated, { encoding: 'utf8', mode: 0o600 });
  return generated;
}

const JWT_SECRET = resolveJwtSecret();
const TOKEN_TTL_SECONDS = 60 * 60 * 12; // 12 hours

export interface AuthPayload {
  userId: number;
  username: string;
  displayName: string;
  role: UserRole;
  engineerId: number | null;
  tokenVersion?: number;
  exp: number;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, key] = stored.split(':');
  if (!salt || !key) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(key, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): string {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
}

export function signToken(payload: Omit<AuthPayload, 'exp'>): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const fullPayload: AuthPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
  };
  const body = base64UrlEncode(JSON.stringify(fullPayload));
  const signature = base64UrlEncode(
    crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest()
  );
  return `${header}.${body}.${signature}`;
}

export function verifyToken(token: string): AuthPayload | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, body, sig] = parts;
    const expected = base64UrlEncode(
      crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest()
    );
    const sigBuf = Buffer.from(sig, 'utf8');
    const expBuf = Buffer.from(expected, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    const parsed = JSON.parse(base64UrlDecode(body)) as AuthPayload;
    if (!parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthPayload;
    }
  }
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: '未登录或会话已过期，请重新登录' });
    return;
  }
  const token = authHeader.slice(7);
  const payload = verifyToken(token);
  if (!payload) {
    res.status(401).json({ error: '登录凭证无效或已过期，请重新登录' });
    return;
  }
  const userRow = db
    .prepare(
      `SELECT id, username, display_name, role, engineer_id, is_active, token_version FROM users WHERE id = ?`
    )
    .get(payload.userId) as
    | {
        id: number;
        username: string;
        display_name: string;
        role: UserRole;
        engineer_id: number | null;
        is_active: number;
        token_version: number;
      }
    | undefined;
  if (!userRow || !userRow.is_active) {
    res.status(401).json({ error: '账号已停用或不存在，请重新登录' });
    return;
  }
  if (Number(payload.tokenVersion || 0) !== Number(userRow.token_version || 1)) {
    res.status(401).json({ error: '登录凭证已失效（密码已变更），请重新登录' });
    return;
  }
  req.user = {
    ...payload,
    username: userRow.username,
    displayName: userRow.display_name,
    role: userRow.role,
    engineerId: userRow.engineer_id ?? null,
  };
  next();
}

export function requireRoles(...allowed: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: '未登录' });
      return;
    }
    if (!allowed.includes(req.user.role)) {
      res.status(403).json({
        error: `权限不足：当前角色无权执行此操作（需角色：${allowed.join(' / ')}）`,
      });
      return;
    }
    next();
  };
}
