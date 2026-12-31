import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Router } from 'express';
import { db, DB_PATH, writeAuditLog } from '../db.js';
import {
  hashPassword,
  verifyPassword,
  signToken,
  requireAuth,
  requireRoles,
} from '../auth.js';
import {
  computeEngineerStageNodeMetrics,
  escapeCsvCell,
  getLevelBenchmark,
  isValidIsoDate,
  nextCode,
  parseCsvRow,
  parseSafeInt,
  runInTx,
  safeParseStringArray as safeParseJsonArray,
  splitCsvRecords,
} from '../helpers.js';
import {
  createBackupSnapshot,
  isSafeBackupFilename,
  listBackupSnapshots,
  resolveBackupFilePath,
} from '../backup.js';
import {
  buildDeptPath,
  getWecomDirectoryIndex,
  matchWecomMember,
} from '../wecom.js';
import {
  calcStandardRate,
  DEFAULT_INITIAL_PASSWORD,
  DEFAULT_LEVEL_CONFIG,
  getCurrentWeekCode,
  getDefaultStandardRate,
  getLocalDateStr,
  JOB_ROLES,
  PROJECT_CATEGORIES,
  STAGE_CHAINS,
  getLocalDateTimeStr,
  normalizeExpLevel,
  type ExpLevel,
  type UserRole,
} from '../../src/shared/domain.js';

export const authAndMasterRouter = Router();

const COMMON_WEAK_PASSWORDS = [
  '123456',
  '12345678',
  'admin123',
  'admin',
  'password',
  'ers123456',
];

const weakPwdHashCache = new Map<string, boolean>();

export function isWeakDefaultPasswordHash(passwordHash: string): boolean {
  if (!passwordHash) return false;
  const cached = weakPwdHashCache.get(passwordHash);
  if (cached !== undefined) return cached;
  const isWeak = COMMON_WEAK_PASSWORDS.some((pwd) => {
    try {
      return verifyPassword(pwd, passwordHash);
    } catch {
      return false;
    }
  });
  if (weakPwdHashCache.size >= 2000) {
    const oldest = weakPwdHashCache.keys().next().value;
    if (oldest !== undefined) weakPwdHashCache.delete(oldest);
  }
  weakPwdHashCache.set(passwordHash, isWeak);
  return isWeak;
}

function validateNewPassword(newPassword: string, username: string): string | null {
  if (newPassword.length < 8) {
    return '新密码长度至少 8 位';
  }
  if (!/[A-Za-z]/.test(newPassword) || !/[0-9]/.test(newPassword)) {
    return '新密码必须同时包含字母和数字';
  }
  if (COMMON_WEAK_PASSWORDS.includes(newPassword.toLowerCase())) {
    return '新密码不可使用常见弱口令，请更换更复杂的密码';
  }
  if (username && newPassword.toLowerCase() === username.toLowerCase()) {
    return '新密码不可与登录账号相同';
  }
  return null;
}

// 登录防暴力破解限流器（15分钟窗口，连续失败10次锁定5分钟）
const loginAttempts = new Map<string, { count: number; firstAt: number; lockedUntil: number }>();

function pruneLoginAttempts(now: number): void {
  if (loginAttempts.size <= 1000) return;
  for (const [k, v] of loginAttempts.entries()) {
    if (v.lockedUntil <= now && now - v.firstAt > 15 * 60 * 1000) {
      loginAttempts.delete(k);
    }
  }
  while (loginAttempts.size > 5000) {
    const oldest = loginAttempts.keys().next().value;
    if (oldest === undefined) break;
    loginAttempts.delete(oldest);
  }
}

function getAttemptKey(ip: string | undefined, username: string): string {
  return `${ip || 'unknown'}::${username.toLowerCase()}`;
}

// ==================== 1. 登录与当前会话 ====================
authAndMasterRouter.post('/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    res.status(400).json({ error: '请输入用户名和密码' });
    return;
  }
  const cleanUser = String(username).trim();
  const attemptKey = getAttemptKey(req.ip, cleanUser);
  const now = Date.now();
  pruneLoginAttempts(now);
  const record = loginAttempts.get(attemptKey);
  if (record && record.lockedUntil > now) {
    const remainSec = Math.ceil((record.lockedUntil - now) / 1000);
    res.status(429).json({
      error: `登录失败次数过多，请 ${remainSec} 秒后再试`,
    });
    return;
  }

  const user = db
    .prepare(
      `SELECT u.*, e.name as engineer_name, e.engineer_code, e.resource_type, e.job_role, e.exp_level
       FROM users u
       LEFT JOIN engineers e ON e.id = u.engineer_id
       WHERE LOWER(u.username) = LOWER(?)`
    )
    .get(cleanUser) as Record<string, any> | undefined;

  if (!user || !verifyPassword(String(password), user.password_hash)) {
    const windowMs = 15 * 60 * 1000;
    const prev = record && now - record.firstAt < windowMs ? record : { count: 0, firstAt: now, lockedUntil: 0 };
    const nextCount = prev.count + 1;
    loginAttempts.set(attemptKey, {
      count: nextCount,
      firstAt: prev.firstAt,
      lockedUntil: nextCount >= 10 ? now + 5 * 60 * 1000 : 0,
    });
    res.status(401).json({ error: '用户名或密码错误' });
    return;
  }
  loginAttempts.delete(attemptKey);
  if (!user.is_active) {
    res.status(403).json({ error: '该账号已被停用，请联系系统管理员' });
    return;
  }

  const token = signToken({
    userId: user.id,
    username: user.username,
    displayName: user.display_name,
    role: user.role as UserRole,
    engineerId: user.engineer_id ?? null,
    tokenVersion: Number(user.token_version || 1),
  });

  writeAuditLog({
    module: '身份认证',
    action: '账号登录',
    targetCode: user.username,
    detail: `${user.display_name} (${user.role}) 登录系统 [IP: ${req.ip || 'unknown'}]`,
    operatorName: user.display_name,
    operatorRole: user.role,
  });

  res.json({
    token,
    user: {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      role: user.role,
      department: user.department,
      engineerId: user.engineer_id,
      engineerCode: user.engineer_code || null,
      engineerName: user.engineer_name || null,
      resourceType: user.resource_type || null,
      jobRole: user.job_role || null,
      expLevel: user.exp_level || null,
      isWeakDefaultPassword: isWeakDefaultPasswordHash(user.password_hash),
    },
  });
});

authAndMasterRouter.get('/auth/me', requireAuth, (req, res) => {
  const user = db
    .prepare(
      `SELECT u.*, e.name as engineer_name, e.engineer_code, e.resource_type, e.job_role, e.exp_level
       FROM users u
       LEFT JOIN engineers e ON e.id = u.engineer_id
       WHERE u.id = ?`
    )
    .get(req.user!.userId) as Record<string, any> | undefined;

  if (!user || !user.is_active) {
    res.status(401).json({ error: '账号不存在或已停用' });
    return;
  }

  res.json({
    user: {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      role: user.role,
      department: user.department,
      engineerId: user.engineer_id,
      engineerCode: user.engineer_code || null,
      engineerName: user.engineer_name || null,
      resourceType: user.resource_type || null,
      jobRole: user.job_role || null,
      expLevel: user.exp_level || null,
      isWeakDefaultPassword: isWeakDefaultPasswordHash(user.password_hash),
    },
  });
});

authAndMasterRouter.post('/auth/change-password', requireAuth, (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  if (!oldPassword || !newPassword) {
    res.status(400).json({ error: '原密码和新密码均不能为空' });
    return;
  }
  const user = db
    .prepare(`SELECT * FROM users WHERE id = ?`)
    .get(req.user!.userId) as Record<string, any> | undefined;
  if (!user || !verifyPassword(String(oldPassword), user.password_hash)) {
    res.status(400).json({ error: '原密码校验失败' });
    return;
  }
  const pwdErr = validateNewPassword(String(newPassword), String(user.username || ''));
  if (pwdErr) {
    res.status(400).json({ error: pwdErr });
    return;
  }
  const nextVersion = Number(user.token_version || 1) + 1;
  db.prepare(`UPDATE users SET password_hash = ?, token_version = ? WHERE id = ?`).run(
    hashPassword(String(newPassword)),
    nextVersion,
    user.id
  );
  const newToken = signToken({
    userId: user.id,
    username: user.username,
    displayName: user.display_name,
    role: user.role as UserRole,
    engineerId: user.engineer_id ?? null,
    tokenVersion: nextVersion,
  });
  writeAuditLog({
    module: '身份认证',
    action: '修改密码',
    targetCode: user.username,
    detail: `${user.display_name} 修改了登录密码 [IP: ${req.ip || 'unknown'}]`,
    operatorName: req.user!.displayName,
    operatorRole: req.user!.role,
  });
  res.json({ ok: true, token: newToken });
});

// ==================== 2. 系统账号与 RBAC 管理（仅管理员） ====================
authAndMasterRouter.get(
  '/users',
  requireAuth,
  requireRoles('admin'),
  (_req, res) => {
    const rows = db
      .prepare(
        `SELECT u.id, u.username, u.display_name, u.role, u.engineer_id, u.department, u.is_active, u.wecom_userid, u.wecom_bound_at, u.created_at,
                e.name as engineer_name, e.engineer_code, e.resource_type
         FROM users u
         LEFT JOIN engineers e ON e.id = u.engineer_id
         ORDER BY u.id ASC`
      )
      .all();
    res.json({ users: rows });
  }
);

authAndMasterRouter.get(
  '/users/pm-options',
  requireAuth,
  requireRoles('admin', 'pm', 'dispatcher', 'hr'),
  (_req, res) => {
    const rows = db
      .prepare(
        `SELECT u.id, u.username, u.display_name, u.role, u.department,
                u.engineer_id, e.engineer_code, e.name as engineer_name,
                e.job_role as engineer_job_role, e.exp_level as engineer_exp_level,
                e.resource_type as engineer_resource_type, e.home_business as engineer_home_business,
                e.is_active as engineer_is_active
         FROM users u
         LEFT JOIN engineers e ON e.id = u.engineer_id
         WHERE u.is_active = 1 AND u.role IN ('pm', 'admin')
         ORDER BY CASE WHEN u.role = 'pm' THEN 0 ELSE 1 END, u.id ASC`
      )
      .all();
    res.json({ pms: rows });
  }
);

authAndMasterRouter.post(
  '/users',
  requireAuth,
  requireRoles('admin'),
  async (req, res) => {
    const { username, password, displayName, role, engineerId, department, wecomUserid } =
      req.body || {};
    const cleanUsername = String(username || '').trim();
    const cleanDisplayName = String(displayName || '').trim();
    const cleanPassword = String(password || '').trim() || DEFAULT_INITIAL_PASSWORD;
    if (!cleanUsername || !cleanDisplayName || !role) {
      res.status(400).json({ error: '用户名、姓名、角色为必填项' });
      return;
    }
    if (!['admin', 'dispatcher', 'pm', 'engineer', 'hr'].includes(String(role))) {
      res.status(400).json({ error: `无效账号角色：${role}` });
      return;
    }
    if (cleanPassword.length < 6) {
      res.status(400).json({ error: '初始密码长度不少于 6 位' });
      return;
    }
    if (role === 'engineer' && !engineerId) {
      res.status(400).json({ error: '工程师角色账号必须绑定对应的工程师档案' });
      return;
    }
    if (engineerId) {
      const engExists = db.prepare(`SELECT id FROM engineers WHERE id = ?`).get(Number(engineerId));
      if (!engExists) {
        res.status(404).json({ error: '所选工程师档案不存在' });
        return;
      }
      const dupEngUser = db
        .prepare(`SELECT id, username FROM users WHERE engineer_id = ? AND is_active = 1`)
        .get(Number(engineerId)) as { id: number; username: string } | undefined;
      if (dupEngUser) {
        res.status(400).json({
          error: `该工程师档案已绑定启用账号「${dupEngUser.username}」，不可重复绑定`,
        });
        return;
      }
    }
    let resolvedWecom = wecomUserid !== undefined ? String(wecomUserid || '').trim() : '';
    let resolvedDeptIds: number[] = [];
    let resolvedDeptPath = '';

    const wecomDir = await getWecomDirectoryIndex().catch(() => null);
    if (resolvedWecom) {
      const dupWx = db
        .prepare(`SELECT id, username FROM users WHERE LOWER(wecom_userid) = LOWER(?)`)
        .get(resolvedWecom) as { id: number; username: string } | undefined;
      if (dupWx) {
        res.status(400).json({ error: `企业微信账号「${resolvedWecom}」已被账号「${dupWx.username}」绑定` });
        return;
      }
      const wxHit = wecomDir?.byUserId.get(resolvedWecom.toLowerCase());
      if (wxHit) {
        resolvedDeptIds = wxHit.department || [];
        resolvedDeptPath = buildDeptPath(resolvedDeptIds, wecomDir!.deptMap);
      }
    } else if (wecomDir?.ready && role !== 'admin') {
      const matched = matchWecomMember(wecomDir, {
        empNo: cleanUsername,
        name: engineerId ? cleanDisplayName : '',
      });
      if (matched && (matched.matchBy === 'empNo' || Boolean(engineerId))) {
        const taken = db
          .prepare(`SELECT id FROM users WHERE LOWER(wecom_userid) = LOWER(?)`)
          .get(matched.member.userid);
        if (!taken) {
          resolvedWecom = matched.member.userid;
          resolvedDeptIds = matched.deptIds;
          resolvedDeptPath = matched.deptPath;
        }
      }
    }

    const finalDept = String(department || '').trim() || resolvedDeptPath || '';
    const finalDeptIdsJson = JSON.stringify(resolvedDeptIds);

    db.exec('BEGIN IMMEDIATE');
    try {
      if (engineerId) {
        const dupInTx = db
          .prepare(`SELECT id, username FROM users WHERE engineer_id = ? AND is_active = 1`)
          .get(Number(engineerId)) as { id: number; username: string } | undefined;
        if (dupInTx) {
          db.exec('ROLLBACK');
          res.status(400).json({
            error: `该工程师档案已绑定启用账号「${dupInTx.username}」，不可重复绑定`,
          });
          return;
        }
      }
      const result = db
        .prepare(
          `INSERT INTO users (username, password_hash, display_name, role, engineer_id, department, is_active, wecom_userid, wecom_bound_at, wecom_dept_ids)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
        )
        .run(
          cleanUsername,
          hashPassword(cleanPassword),
          cleanDisplayName,
          role,
          engineerId || null,
          finalDept,
          resolvedWecom || null,
          resolvedWecom ? getLocalDateTimeStr() : '',
          finalDeptIdsJson
        );
      if (engineerId) {
        db.prepare(`UPDATE engineers SET is_active = 1 WHERE id = ?`).run(Number(engineerId));
      }
      db.exec('COMMIT');
      writeAuditLog({
        module: '权限与账号',
        action: '新建账号',
        targetCode: cleanUsername,
        detail: `创建账号 ${cleanUsername}（姓名：${cleanDisplayName}，角色：${role}${resolvedWecom ? `，已关联企微 ${resolvedWecom}` : ''}）`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      res.status(201).json({
        id: Number(result.lastInsertRowid),
        wecomMatched: Boolean(resolvedWecom),
        wecomUserid: resolvedWecom || null,
      });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '账号创建失败（用户名可能已存在）' });
    }
  }
);

authAndMasterRouter.patch(
  '/users/:id',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const id = Number(req.params.id);
    const { displayName, role, engineerId, department, isActive, resetPassword, wecomUserid } =
      req.body || {};
    const existing = db
      .prepare(`SELECT * FROM users WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '账号不存在' });
      return;
    }
    const nextRole = role ?? existing.role;
    if (!['admin', 'dispatcher', 'pm', 'engineer', 'hr'].includes(String(nextRole))) {
      res.status(400).json({ error: `无效账号角色：${nextRole}` });
      return;
    }
    const nextActive =
      isActive !== undefined ? (isActive ? 1 : 0) : existing.is_active;

    if (id === req.user!.userId && nextActive === 0) {
      res.status(400).json({ error: '不可停用当前正在登录的本人账号' });
      return;
    }

    // 防止停用或降级系统中最后一个活跃的 admin 账号
    if (existing.role === 'admin' && (nextRole !== 'admin' || nextActive === 0)) {
      const otherAdmin = db
        .prepare(
          `SELECT COUNT(*) as cnt FROM users WHERE role = 'admin' AND is_active = 1 AND id != ?`
        )
        .get(id) as { cnt: number };
      if ((otherAdmin?.cnt || 0) === 0) {
        res.status(400).json({
          error: '操作被拒绝：必须保留至少 1 个启用状态的系统管理员账号',
        });
        return;
      }
    }

    const nextEngId =
      engineerId !== undefined ? (engineerId ? Number(engineerId) : null) : existing.engineer_id;
    if (nextRole === 'engineer' && !nextEngId) {
      res.status(400).json({ error: '工程师角色必须绑定工程师档案' });
      return;
    }
    if (nextEngId) {
      const engExists = db.prepare(`SELECT id FROM engineers WHERE id = ?`).get(Number(nextEngId));
      if (!engExists) {
        res.status(404).json({ error: '所选工程师档案不存在' });
        return;
      }
    }
    if (displayName !== undefined && !String(displayName).trim()) {
      res.status(400).json({ error: '显示姓名不能为空' });
      return;
    }
    if (nextEngId && (nextActive === 1 || Number(nextEngId) !== Number(existing.engineer_id || 0))) {
      const dupEngUser = db
        .prepare(
          `SELECT id, username FROM users WHERE engineer_id = ? AND is_active = 1 AND id != ?`
        )
        .get(Number(nextEngId), id) as { id: number; username: string } | undefined;
      if (dupEngUser) {
        res.status(400).json({
          error: `该工程师档案已绑定启用账号「${dupEngUser.username}」，不可重复绑定`,
        });
        return;
      }
    }
    if (resetPassword !== undefined && String(resetPassword).trim() !== '' && String(resetPassword).trim().length < 6) {
      res.status(400).json({ error: '重置密码长度不少于 6 位' });
      return;
    }
    let nextWecomId: string | null = existing.wecom_userid ?? null;
    let nextWecomBoundAt: string = existing.wecom_bound_at || '';
    if (wecomUserid !== undefined) {
      const cleanWx = String(wecomUserid || '').trim();
      if (!cleanWx) {
        nextWecomId = null;
        nextWecomBoundAt = '';
      } else {
        const dupWx = db
          .prepare(`SELECT id, username FROM users WHERE LOWER(wecom_userid) = LOWER(?) AND id != ?`)
          .get(cleanWx, id) as { id: number; username: string } | undefined;
        if (dupWx) {
          res.status(400).json({ error: `企业微信账号「${cleanWx}」已被账号「${dupWx.username}」绑定` });
          return;
        }
        nextWecomId = cleanWx;
        if (String(existing.wecom_userid || '').toLowerCase() !== cleanWx.toLowerCase()) {
          nextWecomBoundAt = getLocalDateTimeStr();
        }
      }
    }
    const wecomUnboundOrChanged =
      wecomUserid !== undefined &&
      String(existing.wecom_userid || '').toLowerCase() !== String(nextWecomId || '').toLowerCase();
    db.exec('BEGIN');
    try {
      const cleanDisplayNameUpdate = displayName !== undefined ? String(displayName).trim() : existing.display_name;
      db.prepare(
        `UPDATE users
         SET display_name = ?, role = ?, engineer_id = ?, department = ?, is_active = ?, wecom_userid = ?, wecom_bound_at = ?,
             wecom_dept_ids = CASE WHEN ? = 1 THEN '[]' ELSE wecom_dept_ids END
         WHERE id = ?`
      ).run(
        cleanDisplayNameUpdate,
        nextRole,
        nextEngId,
        department ?? existing.department,
        nextActive,
        nextWecomId,
        nextWecomBoundAt,
        wecomUnboundOrChanged ? 1 : 0,
        id
      );
      if (nextEngId && nextActive === 1 && !(existing.is_active === 0 && nextActive === 0)) {
        db.prepare(`UPDATE engineers SET is_active = 1 WHERE id = ?`).run(nextEngId);
      } else if (existing.engineer_id && existing.is_active === 1 && nextActive === 0) {
        db.prepare(`UPDATE engineers SET is_active = 0 WHERE id = ?`).run(existing.engineer_id);
      }
      if (
        !(existing.is_active === 0 && nextActive === 0) &&
        displayName !== undefined &&
        String(displayName).trim() &&
        String(displayName).trim() !== String(existing.display_name)
      ) {
        const nextDispName = String(displayName).trim();
        db.prepare(`UPDATE projects SET pm_name = ? WHERE pm_user_id = ?`).run(nextDispName, id);
        db.prepare(
          `UPDATE master_plan_scenarios SET created_by = ?
           WHERE created_by_user_id = ? OR (created_by_user_id IS NULL AND created_by = ?)`
        ).run(nextDispName, id, String(existing.display_name || ''));
        if (nextEngId) {
          db.prepare(`UPDATE engineers SET name = ? WHERE id = ?`).run(nextDispName, nextEngId);
        }
      }
      const shouldBumpToken =
        nextActive === 0 ||
        nextRole !== existing.role ||
        (resetPassword && String(resetPassword).trim().length >= 6);
      if (resetPassword && String(resetPassword).trim().length >= 6) {
        db.prepare(
          `UPDATE users SET password_hash = ?, token_version = COALESCE(token_version, 1) + 1 WHERE id = ?`
        ).run(hashPassword(String(resetPassword).trim()), id);
      } else if (shouldBumpToken) {
        db.prepare(
          `UPDATE users SET token_version = COALESCE(token_version, 1) + 1 WHERE id = ?`
        ).run(id);
      }
      db.exec('COMMIT');
      writeAuditLog({
        module: '权限与账号',
        action: '更新账号',
        targetCode: existing.username,
        detail: `修改账号 ${existing.username} 权限配置${resetPassword ? '（含密码重置）' : ''}`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      res.json({ ok: true });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '更新账号失败' });
    }
  }
);

function getEngineerDeleteBlockers(engineerId: number): { label: string; count: number }[] {
  const checks: { label: string; sql: string }[] = [
    { label: '担任主责工程师的项目', sql: `SELECT COUNT(*) as cnt FROM projects WHERE lead_engineer_id = ?` },
    { label: '项目成员记录', sql: `SELECT COUNT(*) as cnt FROM project_members WHERE engineer_id = ?` },
    { label: '跨业务借用单', sql: `SELECT COUNT(*) as cnt FROM borrow_requests WHERE engineer_id = ?` },
    { label: '开放池认领记录', sql: `SELECT COUNT(*) as cnt FROM project_claims WHERE engineer_id = ?` },
    { label: '周工时额度记录', sql: `SELECT COUNT(*) as cnt FROM weekly_quotas WHERE engineer_id = ?` },
    { label: '周派工单', sql: `SELECT COUNT(*) as cnt FROM dispatches WHERE engineer_id = ?` },
    { label: '维保任务单', sql: `SELECT COUNT(*) as cnt FROM maintenance_orders WHERE engineer_id = ?` },
    { label: '工时报工记录', sql: `SELECT COUNT(*) as cnt FROM timesheets WHERE engineer_id = ?` },
    { label: '质量/DCN/投诉记录', sql: `SELECT COUNT(*) as cnt FROM quality_records WHERE engineer_id = ?` },
    { label: '月度考勤快照', sql: `SELECT COUNT(*) as cnt FROM attendance_snapshots WHERE engineer_id = ?` },
    { label: '月度盈亏结算记录', sql: `SELECT COUNT(*) as cnt FROM monthly_settlements WHERE engineer_id = ?` },
    { label: '钉钉逐日考勤明细', sql: `SELECT COUNT(*) as cnt FROM dingtalk_daily_records WHERE engineer_id = ?` },
    { label: '钉钉考勤核对记录', sql: `SELECT COUNT(*) as cnt FROM dingtalk_reconciliations WHERE engineer_id = ?` },
    { label: 'HR 未来人力供给调整', sql: `SELECT COUNT(*) as cnt FROM future_supply_adjustments WHERE engineer_id = ?` },
  ];
  const blockers: { label: string; count: number }[] = [];
  for (const c of checks) {
    const row = db.prepare(c.sql).get(engineerId) as { cnt: number } | undefined;
    const count = Number(row?.cnt || 0);
    if (count > 0) blockers.push({ label: c.label, count });
  }
  return blockers;
}

authAndMasterRouter.delete(
  '/users/:id',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const id = Number(req.params.id);
    if (id === req.user!.userId) {
      res.status(400).json({ error: '不可删除当前正在登录的管理员账号' });
      return;
    }
    const existing = db
      .prepare(`SELECT * FROM users WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '账号不存在' });
      return;
    }
    if (existing.role === 'admin' && Number(existing.is_active) === 1) {
      const otherAdmin = db
        .prepare(`SELECT COUNT(*) as cnt FROM users WHERE role = 'admin' AND is_active = 1 AND id != ?`)
        .get(id) as { cnt: number };
      if (Number(otherAdmin?.cnt || 0) === 0) {
        res.status(400).json({ error: '操作被拒绝：必须保留至少 1 个启用状态的系统管理员账号' });
        return;
      }
    }
    const pmProjects = db
      .prepare(`SELECT COUNT(*) as cnt FROM projects WHERE pm_user_id = ?`)
      .get(id) as { cnt: number };
    if (Number(pmProjects?.cnt || 0) > 0) {
      res.status(400).json({
        error: `该账号仍担任 ${pmProjects.cnt} 个项目的负责 PM，请先在项目中移交 PM 或改用「停用」处理`,
        canDeactivate: true,
      });
      return;
    }

    const linkedEngId = existing.engineer_id ? Number(existing.engineer_id) : null;
    if (existing.role === 'engineer' && linkedEngId) {
      const blockers = getEngineerDeleteBlockers(linkedEngId);
      if (blockers.length > 0) {
        const summary = blockers.map((b) => `${b.label} ${b.count} 条`).join('、');
        res.status(400).json({
          error: `关联工程师档案存在历史业务数据（${summary}），为保障财务核算与审计溯源完整，禁止物理删除，请改用「停用」处理！`,
          blockers,
          canDeactivate: true,
        });
        return;
      }
    }

    let deletedEngineerToo = false;
    db.exec('BEGIN');
    try {
      db.prepare(`DELETE FROM users WHERE id = ?`).run(id);
      if (existing.role === 'engineer' && linkedEngId) {
        const otherRefs = db
          .prepare(`SELECT COUNT(*) as cnt FROM users WHERE engineer_id = ?`)
          .get(linkedEngId) as { cnt: number };
        if (Number(otherRefs?.cnt || 0) === 0) {
          const engDel = db.prepare(`DELETE FROM engineers WHERE id = ?`).run(linkedEngId);
          deletedEngineerToo = engDel.changes > 0;
        }
      }
      writeAuditLog({
        module: '权限与账号',
        action: '安全物理删除账号',
        targetCode: existing.username,
        detail: `管理员物理删除无业务数据账号 ${existing.username}（${existing.display_name} / ${existing.role}）${deletedEngineerToo ? '，并同步清理关联空工程师档案' : ''}（仅清理本系统数据，不影响企业微信）`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      db.exec('COMMIT');
      res.json({ ok: true, deletedUsername: existing.username, deletedEngineerToo });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '删除账号失败' });
    }
  }
);

// ==================== 3. 岗位等级工价与目标利用率配置 ====================
authAndMasterRouter.get('/benchmarks', requireAuth, (req, res) => {
  const isEngineer = req.user!.role === 'engineer';
  if (isEngineer) {
    const rows = db
      .prepare(`SELECT exp_level, target_utilization, updated_at FROM level_benchmarks ORDER BY benchmark_rate ASC`)
      .all();
    res.json({ benchmarks: rows });
    return;
  }
  const rows = db
    .prepare(`SELECT * FROM level_benchmarks ORDER BY benchmark_rate ASC`)
    .all() as { exp_level: string; benchmark_rate: number; target_utilization: number; updated_at: string }[];
  res.json({
    benchmarks: rows.map((r) => ({
      ...r,
      standard_rate: calcStandardRate(r.benchmark_rate, r.target_utilization),
    })),
  });
});

authAndMasterRouter.put(
  '/benchmarks',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const { items } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      res.status(400).json({ error: '参数格式错误' });
      return;
    }
    for (const item of items) {
      const rate = Number(item.benchmark_rate);
      const util = Number(item.target_utilization);
      if (!Number.isFinite(rate) || rate <= 0) {
        res.status(400).json({ error: `${item.exp_level || ''} 基准工价必须为大于 0 的数字` });
        return;
      }
      if (!Number.isFinite(util) || util <= 0 || util > 1) {
        res.status(400).json({ error: `${item.exp_level || ''} 目标利用率必须在 (0, 1] 之间（如 0.8 表示 80%）` });
        return;
      }
    }
    const stmt = db.prepare(`
      INSERT INTO level_benchmarks (exp_level, benchmark_rate, target_utilization, updated_at)
      VALUES (?, ?, ?, datetime('now', 'localtime'))
      ON CONFLICT(exp_level) DO UPDATE SET
        benchmark_rate = excluded.benchmark_rate,
        target_utilization = excluded.target_utilization,
        updated_at = datetime('now', 'localtime')
    `);
    const syncEngStmt = db.prepare(
      `UPDATE engineers SET standard_rate = ? WHERE exp_level = ?`
    );
    db.exec('BEGIN');
    try {
      for (const item of items) {
        const normLvl = normalizeExpLevel(item.exp_level);
        if (!normLvl) {
          throw new Error(`无效职级：${item.exp_level || ''}`);
        }
        const nextRateVal = Number(item.benchmark_rate);
        stmt.run(
          normLvl,
          nextRateVal,
          Number(item.target_utilization)
        );
        syncEngStmt.run(nextRateVal, normLvl);
      }
      db.exec('COMMIT');
    } catch (err: any) {
      db.exec('ROLLBACK');
      res.status(400).json({ error: err?.message || '保存基准配置失败' });
      return;
    }
    writeAuditLog({
      module: '基础配置',
      action: '更新等级工价与利用率标准',
      detail: `更新了 ${items.length} 条岗位等级基准工价/目标利用率（已同步更新对应等级工程师单价）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

function getLevelRateMap(): Record<string, number> {
  const map: Record<string, number> = {
    助理工程师: getDefaultStandardRate('助理工程师'),
    工程师: getDefaultStandardRate('工程师'),
    高级工程师: getDefaultStandardRate('高级工程师'),
    资深工程师: getDefaultStandardRate('资深工程师'),
  };
  const rows = db
    .prepare(`SELECT exp_level, benchmark_rate, target_utilization FROM level_benchmarks`)
    .all() as {
    exp_level: string;
    benchmark_rate: number;
    target_utilization: number;
  }[];
  for (const r of rows) {
    if (Number(r.benchmark_rate) > 0) {
      map[r.exp_level] = calcStandardRate(r.benchmark_rate, r.target_utilization);
    }
  }
  return map;
}

// ==================== 4. 项目岗位标准模板库 (支持自由新建/重命名/删除整套模板) ====================
authAndMasterRouter.get('/template-sets', requireAuth, (req, res) => {
  const hideFinancials = req.user!.role === 'engineer';
  const rateMap = getLevelRateMap();
  const rows = db
    .prepare(
      `SELECT ts.*,
              COALESCE((SELECT COUNT(*) FROM role_templates rt WHERE rt.template_category = ts.name), 0) as row_count,
              COALESCE((SELECT SUM(rt.standard_headcount) FROM role_templates rt WHERE rt.template_category = ts.name), 0) as total_headcount,
              COALESCE((SELECT SUM(rt.standard_hours) FROM role_templates rt WHERE rt.template_category = ts.name), 0) as total_hours,
              COALESCE((SELECT COUNT(*) FROM projects p WHERE p.template_category = ts.name), 0) as project_count
       FROM template_sets ts
       ORDER BY ts.sort_order ASC, ts.id ASC`
    )
    .all() as Record<string, any>[];
  if (!hideFinancials) {
    const allTpls = db
      .prepare(`SELECT template_category, exp_level, standard_hours FROM role_templates`)
      .all() as { template_category: string; exp_level: string; standard_hours: number }[];
    const costByCat = new Map<string, number>();
    for (const t of allTpls) {
      const rate = rateMap[t.exp_level] ?? getDefaultStandardRate('工程师');
      const prev = costByCat.get(t.template_category) || 0;
      costByCat.set(t.template_category, prev + Number(t.standard_hours || 0) * rate);
    }
    for (const r of rows) {
      r.estimated_cost = Math.round(costByCat.get(r.name) || 0);
    }
  }
  res.json({ templateSets: rows });
});

authAndMasterRouter.post(
  '/template-sets',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const name = String(req.body?.name || '').trim();
    const description = String(req.body?.description || '').trim();
    const defaultProjectCategory = String(req.body?.defaultProjectCategory || '技术研发类').trim();
    const copyFrom = String(req.body?.copyFrom || '').trim();

    if (!name) {
      res.status(400).json({ error: '模板名称不能为空' });
      return;
    }
    if (!getValidProjectCategories().includes(defaultProjectCategory)) {
      res.status(400).json({ error: `无效的默认项目大类：${defaultProjectCategory}` });
      return;
    }
    const dup = db
      .prepare(`SELECT id FROM template_sets WHERE name = ?`)
      .get(name);
    if (dup) {
      res.status(400).json({ error: `模板名称「${name}」已存在，请更换名称` });
      return;
    }

    const maxSortRow = db
      .prepare(`SELECT COALESCE(MAX(sort_order), 0) as m FROM template_sets`)
      .get() as { m: number };
    let copiedRows = 0;

    try {
      db.exec('BEGIN');
      let resolvedDefaultProjCat = defaultProjectCategory;
      if (copyFrom && !req.body?.defaultProjectCategory) {
        const srcSet = db
          .prepare(`SELECT default_project_category FROM template_sets WHERE name = ?`)
          .get(copyFrom) as { default_project_category?: string } | undefined;
        if (srcSet?.default_project_category) {
          resolvedDefaultProjCat = srcSet.default_project_category;
        }
      }
      const r = db
        .prepare(
          `INSERT INTO template_sets (name, description, default_project_category, sort_order)
           VALUES (?, ?, ?, ?)`
        )
        .run(name, description, resolvedDefaultProjCat, Number(maxSortRow?.m || 0) + 1);

      if (copyFrom) {
        const sourceRows = db
          .prepare(`SELECT * FROM role_templates WHERE template_category = ? ORDER BY id ASC`)
          .all(copyFrom) as Record<string, any>[];
        const insStmt = db.prepare(
          `INSERT INTO role_templates
            (template_category, project_category, stage_name, job_role, exp_level, standard_headcount, standard_hours, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (const sr of sourceRows) {
          insStmt.run(
            name,
            sr.project_category,
            sr.stage_name,
            sr.job_role,
            sr.exp_level,
            sr.standard_headcount,
            sr.standard_hours,
            sr.notes || ''
          );
          copiedRows += 1;
        }
      }

      writeAuditLog({
        module: '岗位模板库',
        action: '新建整套模板',
        targetCode: name,
        detail: `新建岗位模板「${name}」${copyFrom ? `（复制自 ${copyFrom}，共 ${copiedRows} 行）` : '（空白模板）'}`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      db.exec('COMMIT');
      res.status(201).json({ id: Number(r.lastInsertRowid), name, copiedRows });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '新建岗位模板失败' });
    }
  }
);

authAndMasterRouter.patch(
  '/template-sets/:id',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(`SELECT * FROM template_sets WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '岗位模板不存在' });
      return;
    }

    const nextName =
      req.body?.name !== undefined ? String(req.body.name).trim() : existing.name;
    const nextDesc =
      req.body?.description !== undefined
        ? String(req.body.description).trim()
        : existing.description;
    const nextCat =
      req.body?.defaultProjectCategory !== undefined
        ? String(req.body.defaultProjectCategory).trim()
        : existing.default_project_category;

    if (!nextName) {
      res.status(400).json({ error: '模板名称不能为空' });
      return;
    }
    if (!getValidProjectCategories().includes(nextCat)) {
      res.status(400).json({ error: `无效的默认项目大类：${nextCat}` });
      return;
    }
    if (nextName !== existing.name) {
      const dup = db
        .prepare(`SELECT id FROM template_sets WHERE name = ? AND id != ?`)
        .get(nextName, id);
      if (dup) {
        res.status(400).json({ error: `模板名称「${nextName}」已存在` });
        return;
      }
    }

    try {
      db.exec('BEGIN');
      db.prepare(
        `UPDATE template_sets SET name = ?, description = ?, default_project_category = ? WHERE id = ?`
      ).run(nextName, nextDesc, nextCat, id);

      if (nextName !== existing.name) {
        db.prepare(
          `UPDATE role_templates SET template_category = ? WHERE template_category = ?`
        ).run(nextName, existing.name);
        db.prepare(
          `UPDATE projects SET template_category = ? WHERE template_category = ?`
        ).run(nextName, existing.name);
      }
      if (nextCat !== existing.default_project_category) {
        db.prepare(
          `UPDATE role_templates SET project_category = ? WHERE template_category = ?`
        ).run(nextCat, nextName);
      }

      writeAuditLog({
        module: '岗位模板库',
        action: '修改整套模板',
        targetCode: nextName,
        detail:
          nextName !== existing.name
            ? `模板「${existing.name}」重命名为「${nextName}」（已同步级联明细与关联项目）`
            : `更新模板「${nextName}」说明信息`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      db.exec('COMMIT');
      res.json({ ok: true, name: nextName });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '修改模板失败' });
    }
  }
);

authAndMasterRouter.delete(
  '/template-sets/:id',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(`SELECT * FROM template_sets WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '岗位模板不存在' });
      return;
    }
    const refProj = db
      .prepare(`SELECT COUNT(*) as cnt FROM projects WHERE template_category = ?`)
      .get(existing.name) as { cnt: number };
    if ((refProj?.cnt || 0) > 0) {
      res.status(400).json({
        error: `删除被拦截：已有 ${refProj.cnt} 个项目引用了模板「${existing.name}」，请先重命名或迁移项目后再删`,
      });
      return;
    }

    try {
      db.exec('BEGIN');
      db.prepare(`DELETE FROM role_templates WHERE template_category = ?`).run(existing.name);
      db.prepare(`DELETE FROM template_sets WHERE id = ?`).run(id);
      writeAuditLog({
        module: '岗位模板库',
        action: '删除整套模板',
        targetCode: existing.name,
        detail: `删除岗位模板「${existing.name}」及其全部明细行`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      db.exec('COMMIT');
      res.json({ ok: true });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '删除模板失败' });
    }
  }
);

authAndMasterRouter.get('/templates', requireAuth, (req, res) => {
  const { templateCategory } = req.query;
  const hideFinancials = req.user!.role === 'engineer';
  const rateMap = getLevelRateMap();
  const rows = (templateCategory
    ? db
        .prepare(
          `SELECT * FROM role_templates WHERE template_category = ? ORDER BY id ASC`
        )
        .all(String(templateCategory))
    : db.prepare(`SELECT * FROM role_templates ORDER BY template_category, id ASC`).all()) as Record<
    string,
    any
  >[];
  const enriched = rows.map((r) => {
    const hc = Math.max(1, Number(r.standard_headcount || 1));
    const hrs = Number(r.standard_hours || 0);
    const perPerson = Math.round((hrs / hc) * 10) / 10;
    if (hideFinancials) {
      return { ...r, per_person_hours: perPerson };
    }
    const rate = rateMap[r.exp_level] ?? getDefaultStandardRate('工程师');
    return {
      ...r,
      per_person_hours: perPerson,
      standard_rate: rate,
      benchmark_rate: rate,
      estimated_cost: Math.round(hrs * rate),
    };
  });
  res.json({ templates: enriched });
});

authAndMasterRouter.post(
  '/templates',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const {
      templateCategory,
      projectCategory,
      stageName,
      jobRole,
      expLevel,
      standardHeadcount,
      standardHours,
      notes,
    } = req.body || {};
    if (!templateCategory || !jobRole || !expLevel) {
      res.status(400).json({ error: '模板类别、岗位、等级为必填项' });
      return;
    }
    const cleanRole = String(jobRole).trim();
    if (!(JOB_ROLES as readonly string[]).includes(cleanRole)) {
      res.status(400).json({ error: `无效的岗位名称：${cleanRole}` });
      return;
    }
    const normLevel = normalizeExpLevel(expLevel);
    if (!normLevel) {
      res.status(400).json({ error: '职级必须为：助理工程师 / 工程师 / 高级工程师 / 资深工程师' });
      return;
    }
    const cleanCat = String(templateCategory).trim();
    const cleanStage = '全周期';
    const hcVal = standardHeadcount !== undefined ? Number(standardHeadcount) : 1;
    const hrVal = standardHours !== undefined ? Number(standardHours) : 0;
    if (!Number.isFinite(hcVal) || !Number.isInteger(hcVal) || hcVal < 1) {
      res.status(400).json({ error: '标准人数必须为大于等于 1 的整数' });
      return;
    }
    if (!Number.isFinite(hrVal) || hrVal < 0) {
      res.status(400).json({ error: '标准工时必须为非负数字' });
      return;
    }
    const dupRow = db
      .prepare(
        `SELECT id FROM role_templates WHERE template_category = ? AND job_role = ? AND exp_level = ?`
      )
      .get(cleanCat, cleanRole, normLevel);
    if (dupRow) {
      res.status(400).json({ error: `模板「${cleanCat}」已存在 ${cleanRole}-${normLevel}，请直接修改原行` });
      return;
    }
    const tplSet = db
      .prepare(`SELECT default_project_category FROM template_sets WHERE name = ?`)
      .get(cleanCat) as { default_project_category: string } | undefined;
    const resolvedProjCat = projectCategory || tplSet?.default_project_category || '技术研发类';
    let insertedId = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT OR IGNORE INTO template_sets (name, default_project_category) VALUES (?, ?)`
      ).run(cleanCat, resolvedProjCat);

      const r = db
        .prepare(
          `INSERT INTO role_templates
            (template_category, project_category, stage_name, job_role, exp_level, standard_headcount, standard_hours, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          cleanCat,
          resolvedProjCat,
          cleanStage,
          cleanRole,
          normLevel,
          hcVal,
          hrVal,
          notes || ''
        );
      insertedId = Number(r.lastInsertRowid);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
    writeAuditLog({
      module: '岗位模板库',
      action: '新增模板明细行',
      targetCode: cleanCat,
      detail: `模板「${cleanCat}」新增明细：${cleanRole}-${normLevel} (${hcVal}人, ${hrVal}h)`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.status(201).json({ id: insertedId });
  }
);

authAndMasterRouter.patch(
  '/templates/:id',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(`SELECT * FROM role_templates WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '模板明细行不存在' });
      return;
    }
    const nextJobRole = String(req.body?.jobRole ?? existing.job_role).trim();
    const nextExpLevel = normalizeExpLevel(req.body?.expLevel ?? existing.exp_level);
    const hcVal =
      req.body?.standardHeadcount !== undefined
        ? Number(req.body.standardHeadcount)
        : Number(existing.standard_headcount);
    const hrVal =
      req.body?.standardHours !== undefined
        ? Number(req.body.standardHours)
        : Number(existing.standard_hours);
    const nextNotes = req.body?.notes !== undefined ? String(req.body.notes) : existing.notes || '';
    if (!nextJobRole || !(JOB_ROLES as readonly string[]).includes(nextJobRole) || !nextExpLevel) {
      res.status(400).json({ error: '岗位名称无效，且职级必须为：助理工程师 / 工程师 / 高级工程师 / 资深工程师' });
      return;
    }
    if (!Number.isFinite(hcVal) || !Number.isInteger(hcVal) || hcVal < 1) {
      res.status(400).json({ error: '标准人数必须为大于等于 1 的整数' });
      return;
    }
    if (!Number.isFinite(hrVal) || hrVal < 0) {
      res.status(400).json({ error: '标准工时必须为非负数字' });
      return;
    }
    if (nextJobRole !== existing.job_role || nextExpLevel !== existing.exp_level) {
      const dup = db
        .prepare(
          `SELECT id FROM role_templates WHERE template_category = ? AND job_role = ? AND exp_level = ? AND id != ?`
        )
        .get(existing.template_category, nextJobRole, nextExpLevel, id);
      if (dup) {
        res.status(400).json({ error: `该模板已存在 ${nextJobRole}-${nextExpLevel}` });
        return;
      }
    }
    db.prepare(
      `UPDATE role_templates
       SET job_role = ?, exp_level = ?, standard_headcount = ?, standard_hours = ?, notes = ?
       WHERE id = ?`
    ).run(nextJobRole, nextExpLevel, hcVal, hrVal, nextNotes, id);
    writeAuditLog({
      module: '岗位模板库',
      action: '修改模板明细行',
      targetCode: existing.template_category,
      detail: `模板「${existing.template_category}」修改明细 #${id}：${nextJobRole}-${nextExpLevel} (${hcVal}人, ${hrVal}h)`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

authAndMasterRouter.delete(
  '/templates/:id',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare(`SELECT * FROM role_templates WHERE id = ?`).get(id) as Record<string, any> | undefined;
    db.prepare(`DELETE FROM role_templates WHERE id = ?`).run(id);
    writeAuditLog({
      module: '岗位模板',
      action: '删除岗位模板明细',
      targetCode: `TPL-${id}`,
      detail: existing
        ? `删除模板「${existing.template_category}」岗位行 ${existing.job_role}-${existing.exp_level}`
        : `删除模板行 #${id}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

function getValidProjectCategories(): string[] {
  const customRows = db
    .prepare(`SELECT project_category FROM stage_templates GROUP BY project_category ORDER BY MIN(id) ASC`)
    .all() as { project_category: string }[];
  const out: string[] = [...PROJECT_CATEGORIES];
  for (const r of customRows) {
    const cat = String(r.project_category || '').trim();
    if (cat && !out.includes(cat)) out.push(cat);
  }
  return out;
}

function matchesEngineerStatusFilter(e: Record<string, any>, statusFilter: string): boolean {
  if (!statusFilter) return true;
  if (statusFilter === '已停用') return Number(e.is_active ?? 1) === 0 || e.attendanceStatus === '已停用';
  if (statusFilter === '在岗') return e.attendanceStatus === '在岗';
  if (statusFilter === '出差') return e.attendanceStatus === '出差';
  if (statusFilter === '休假') return e.attendanceStatus === '休假';
  if (statusFilter === '待派中') {
    return e.attendanceStatus === '在岗' && e.occupancyStatus === '待派中';
  }
  if (statusFilter === '项目占用中') {
    return (
      e.attendanceStatus !== '休假' &&
      e.attendanceStatus !== '已停用' &&
      e.occupancyStatus === '项目占用中'
    );
  }
  return e.status === statusFilter;
}

// ==================== 5. 工程师资源档案管理（含自动回写绩效与能力画像） ====================
authAndMasterRouter.get('/engineers', requireAuth, (req, res) => {
  const user = req.user!;
  // 严格 RBAC：工程师角色只返回本人完整档案（若查询 scope=team_basic 则仅返回基础姓名岗位供项目内展示）
  const scope = String(req.query.scope || 'full');
  const statusFilter = String(req.query.status || '').trim();

  if (user.role === 'engineer' && scope !== 'basic') {
    if (!user.engineerId) {
      res.json({ engineers: [] });
      return;
    }
    const eng = buildEnrichedEngineers(user.engineerId)
      .filter((e) => matchesEngineerStatusFilter(e, statusFilter))
      .map(({ dcnTotalCost: _d, ...rest }) => rest);
    res.json({ engineers: eng });
    return;
  }

  if (scope === 'manageable') {
    if (user.role === 'pm') {
      const manageableRows = db
        .prepare(
          `SELECT DISTINCT e.id, e.engineer_code, e.name, e.job_role, e.exp_level, e.resource_type, e.home_business, e.status, e.is_active
           FROM engineers e
           WHERE COALESCE(e.is_active, 1) = 1
             AND (
               e.id = ?
               OR e.id IN (
                 SELECT pm.engineer_id
                 FROM project_members pm
                 JOIN projects p ON p.id = pm.project_id
                 WHERE p.pm_user_id = ? AND pm.member_status = '在组'
               )
             )
           ORDER BY e.id ASC`
        )
        .all(user.engineerId || -1, user.userId);
      res.json({ engineers: manageableRows });
      return;
    }
    if (user.role === 'admin' || user.role === 'dispatcher') {
      const manageableRows = db
        .prepare(
          `SELECT e.id, e.engineer_code, e.name, e.job_role, e.exp_level, e.resource_type, e.home_business, e.status, e.is_active
           FROM engineers e
           WHERE COALESCE(e.is_active, 1) = 1
           ORDER BY e.id ASC`
        )
        .all();
      res.json({ engineers: manageableRows });
      return;
    }
  }

  if (user.role === 'engineer' && scope === 'basic') {
    if (!user.engineerId) {
      res.json({ engineers: [] });
      return;
    }
    const basicRows = db
      .prepare(
        `SELECT DISTINCT e.id, e.engineer_code, e.name, e.job_role, e.exp_level, e.resource_type, e.home_business, e.status
         FROM engineers e
         WHERE e.id = ?
            OR e.id IN (
              SELECT pm2.engineer_id
              FROM project_members pm1
              JOIN project_members pm2 ON pm2.project_id = pm1.project_id
              WHERE pm1.engineer_id = ? AND pm1.member_status = '在组' AND pm2.member_status = '在组'
            )
         ORDER BY e.id ASC`
      )
      .all(user.engineerId, user.engineerId);
    res.json({ engineers: basicRows });
    return;
  }

  const list = buildEnrichedEngineers().filter((e) => matchesEngineerStatusFilter(e, statusFilter));
  if (user.role === 'dispatcher') {
    res.json({
      engineers: list.map(({ recentThreeMonthProfit: _p, avgUtilization: _u, ...rest }) => rest),
    });
    return;
  }
  if (user.role === 'pm') {
    const nowStr = getLocalDateStr();
    const y = Number(nowStr.slice(0, 4));
    const m = Number(nowStr.slice(5, 7));
    const totalMonths = y * 12 + (m - 1) - 3;
    const tY = Math.floor(totalMonths / 12);
    const tM = (totalMonths % 12) + 1;
    const threeMonthsAgoMonth = `${tY}-${String(tM).padStart(2, '0')}`;
    const pmEngIds = new Set<number>(
      (
        db
          .prepare(
            `SELECT DISTINCT pm.engineer_id
             FROM project_members pm
             JOIN projects p ON p.id = pm.project_id
             WHERE p.pm_user_id = ?
               AND (
                 pm.member_status = '在组'
                 OR (
                   pm.member_status = '已退出'
                   AND TRIM(COALESCE(pm.exit_date, '')) != ''
                   AND substr(TRIM(pm.exit_date), 1, 7) >= ?
                 )
               )`
          )
          .all(user.userId, threeMonthsAgoMonth) as { engineer_id: number }[]
      ).map((r) => Number(r.engineer_id))
    );
    if (user.engineerId) {
      pmEngIds.add(Number(user.engineerId));
    }
    res.json({
      engineers: list.map((e: any) => {
        if (pmEngIds.has(Number(e.id))) {
          return e;
        }
        const { recentThreeMonthProfit: _p, avgUtilization: _u, dcnTotalCost: _d, ...rest } = e;
        return rest;
      }),
    });
    return;
  }
  res.json({ engineers: list });
});

function buildEnrichedEngineers(onlyId?: number) {
  const currentWeek = getCurrentWeekCode();
  const stageNodeMap = computeEngineerStageNodeMetrics();
  const linkedUsers = db
    .prepare(
      `SELECT id as user_id, username, role, engineer_id, wecom_userid, department, wecom_dept_ids
       FROM users
       WHERE engineer_id IS NOT NULL AND is_active = 1`
    )
    .all() as {
    user_id: number;
    username: string;
    role: string;
    engineer_id: number;
    wecom_userid: string | null;
    department: string | null;
    wecom_dept_ids: string | null;
  }[];
  const userMetaByEngId = new Map<
    number,
    { user_id: number; username: string; role: string; wecom_userid: string; department: string; wecom_dept_ids: number[] }
  >();
  for (const lu of linkedUsers) {
    let deptIds: number[] = [];
    if (lu.wecom_dept_ids) {
      try {
        const parsed = JSON.parse(lu.wecom_dept_ids);
        if (Array.isArray(parsed)) {
          deptIds = parsed.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0);
        }
      } catch {
        deptIds = [];
      }
    }
    userMetaByEngId.set(Number(lu.engineer_id), {
      user_id: Number(lu.user_id),
      username: String(lu.username || '').trim(),
      role: String(lu.role || '').trim(),
      wecom_userid: String(lu.wecom_userid || '').trim(),
      department: String(lu.department || '').trim(),
      wecom_dept_ids: deptIds,
    });
  }

  const rows = (
    onlyId
      ? db.prepare(`SELECT * FROM engineers WHERE id = ?`).all(onlyId)
      : db.prepare(`SELECT * FROM engineers ORDER BY id ASC`).all()
  ) as Record<string, any>[];

  return rows.map((e) => {
    const activeProjRows = db
      .prepare(
        `SELECT pm.project_id, p.project_code, p.name as project_name, p.customer_business, p.current_stage, pm.member_role
         FROM project_members pm
         JOIN projects p ON p.id = pm.project_id
         WHERE pm.engineer_id = ? AND pm.member_status = '在组' AND p.status = '进行中'`
      )
      .all(e.id) as Record<string, any>[];

    const weekDispatchRow = db
      .prepare(
        `SELECT COALESCE(SUM(d.dispatch_hours), 0) as h
         FROM dispatches d
         JOIN projects p ON p.id = d.project_id
         WHERE d.engineer_id = ?
           AND UPPER(TRIM(d.week_code)) = ?
           AND d.dispatch_status IN ('待确认', '已派工', '超派工待协调')
           AND p.status NOT IN ('已终止', '归档')`
      )
      .get(e.id, currentWeek) as { h: number } | undefined;
    const currentWeekDispatchHours = Number(weekDispatchRow?.h || 0);

    const isActive = Number(e.is_active ?? 1) !== 0;
    const attendanceStatus: '在岗' | '出差' | '休假' | '已停用' = !isActive
      ? '已停用'
      : e.status === '休假'
      ? '休假'
      : e.status === '出差'
      ? '出差'
      : '在岗';
    const hasActiveOccupancy = activeProjRows.length > 0 || currentWeekDispatchHours > 0;
    const occupancyStatus: '项目占用中' | '待派中' | '休假' | '已停用' = !isActive
      ? '已停用'
      : attendanceStatus === '休假'
      ? '休假'
      : hasActiveOccupancy
      ? '项目占用中'
      : '待派中';
    const realtimeStatus: '在岗' | '出差' | '待派中' | '项目占用中' | '休假' | '已停用' = !isActive
      ? '已停用'
      : attendanceStatus === '休假'
      ? '休假'
      : attendanceStatus === '出差'
      ? '出差'
      : hasActiveOccupancy
      ? '项目占用中'
      : '待派中';

    const historyProjCount = (
      db
        .prepare(
          `SELECT COUNT(DISTINCT project_id) as cnt FROM project_members WHERE engineer_id = ?`
        )
        .get(e.id) as { cnt: number }
    ).cnt;

    // 累计有效项目报工 & Core 非归属业务占比
    const hoursStat = db
      .prepare(
        `SELECT
            COALESCE(SUM(CASE WHEN t.work_category = '项目有效工时' THEN t.hours ELSE 0 END), 0) as eff_hours,
            COALESCE(SUM(CASE WHEN t.work_category = '项目有效工时' AND p.customer_business != ? THEN t.hours ELSE 0 END), 0) as non_home_hours,
            COALESCE(SUM(t.hours), 0) as total_reported_hours
         FROM timesheets t
         LEFT JOIN projects p ON p.id = t.project_id
         WHERE t.engineer_id = ? AND t.status = '通过'`
      )
      .get(e.home_business || '', e.id) as {
      eff_hours: number;
      non_home_hours: number;
      total_reported_hours: number;
    };

    // 月度结算汇总（近三月盈亏、平均利用率）
    const settleStat = db
      .prepare(
        `SELECT
            COALESCE(SUM(monthly_profit), 0) as total_profit,
            COALESCE(AVG(utilization_rate), 0) as avg_utilization
         FROM (
           SELECT monthly_profit, utilization_rate
           FROM monthly_settlements
           WHERE engineer_id = ?
           ORDER BY month_code DESC
           LIMIT 3
         )`
      )
      .get(e.id) as { total_profit: number; avg_utilization: number };

    const mntComplaintCnt = (
      db
        .prepare(`SELECT COUNT(*) as cnt FROM maintenance_orders WHERE engineer_id = ? AND has_complaint = 1`)
        .get(e.id) as { cnt: number }
    ).cnt;
    // 质量与投诉统计（自动回流能力档案，含维保客诉标记）
    const qualityStatRaw = db
      .prepare(
        `SELECT
            COALESCE(SUM(CASE WHEN record_type = '客户投诉' THEN 1 ELSE 0 END), 0) as complaint_cnt,
            COALESCE(SUM(CASE WHEN record_type = '重复LOP' THEN 1 ELSE 0 END), 0) as repeat_lop_cnt,
            COALESCE(SUM(CASE WHEN record_type = '低级LOP' THEN 1 ELSE 0 END), 0) as low_lop_cnt,
            COALESCE(SUM(CASE WHEN record_type = 'DCN设计变更' THEN 1 ELSE 0 END), 0) as dcn_cnt,
            COALESCE(SUM(dcn_material_cost + dcn_labor_cost), 0) as dcn_total_cost
         FROM quality_records
         WHERE engineer_id = ?`
      )
      .get(e.id) as Record<string, number>;
    const qualityStat: Record<string, number> = {
      ...qualityStatRaw,
      complaint_cnt: Number(qualityStatRaw.complaint_cnt || 0) + Number(mntComplaintCnt || 0),
    };

    // D3 达成率、平均交付周期偏差 & 平均验收得分 (F18)
    const d3Stat = db
      .prepare(
        `SELECT
            COUNT(*) as finished_cnt,
            SUM(CASE WHEN actual_accept_date != '' AND actual_accept_date <= plan_d3_date THEN 1 ELSE 0 END) as on_time_cnt,
            AVG(accept_score) as avg_accept_score,
            AVG(CASE WHEN actual_accept_date != '' AND plan_d3_date != ''
                THEN julianday(actual_accept_date) - julianday(plan_d3_date) ELSE NULL END) as avg_dev_days
         FROM (
           SELECT DISTINCT p.id, p.actual_accept_date, p.plan_d3_date, p.accept_score
           FROM project_members pm
           JOIN projects p ON p.id = pm.project_id
           WHERE pm.engineer_id = ?
             AND COALESCE(p.is_presales, 0) = 0
             AND p.status != '已终止'
             AND p.actual_accept_date != ''
         )`
      )
      .get(e.id) as {
      finished_cnt: number;
      on_time_cnt: number;
      avg_accept_score: number | null;
      avg_dev_days: number | null;
    };

    // F18: 返修频次（故障返修维保工单 + 返修异常质量记录）
    const reworkMntCnt = (
      db
        .prepare(
          `SELECT COUNT(*) as cnt FROM maintenance_orders WHERE engineer_id = ? AND maintenance_type = '故障返修'`
        )
        .get(e.id) as { cnt: number }
    ).cnt;
    const reworkQualCnt = (
      db
        .prepare(
          `SELECT COUNT(*) as cnt FROM quality_records WHERE engineer_id = ? AND record_type = '返修异常'`
        )
        .get(e.id) as { cnt: number }
    ).cnt;

    const nonHomeRatio =
      e.resource_type === 'CORE' && hoursStat.eff_hours > 0
        ? Number((hoursStat.non_home_hours / hoursStat.eff_hours).toFixed(4))
        : 0;

    const userMeta = userMetaByEngId.get(Number(e.id));
    const stageNodeStat = stageNodeMap.get(Number(e.id));

    return {
      ...e,
      skill_tags: safeParseJsonArray(e.skill_tags),
      account_user_id: userMeta?.user_id ?? null,
      account_username: userMeta?.username || '',
      account_role: userMeta?.role || '',
      wecom_userid: userMeta?.wecom_userid || '',
      department: userMeta?.department || '',
      wecom_dept_ids: userMeta?.wecom_dept_ids || [],
      stageNodeTotalCount: stageNodeStat?.totalNodes || 0,
      stageNodeOnTimeCount: stageNodeStat?.onTimeNodes || 0,
      stageNodeOverdueCount: stageNodeStat?.overdueNodes || 0,
      stageNodeOnTimeRate: stageNodeStat?.nodeOnTimeRate ?? null,
      stageNodeAvgDevDays: stageNodeStat?.avgNodeDevDays ?? null,
      activeProjects: activeProjRows,
      currentWeekDispatchHours: Number(currentWeekDispatchHours.toFixed(1)),
      attendanceStatus,
      occupancyStatus,
      realtimeStatus,
      historyProjectCount: historyProjCount,
      effectiveHoursTotal: Number(hoursStat.eff_hours.toFixed(1)),
      nonHomeHours: Number(hoursStat.non_home_hours.toFixed(1)),
      nonHomeRatio,
      isCoreCrossOverWarning:
        e.resource_type === 'CORE' &&
        nonHomeRatio > Number(e.core_warning_threshold ?? 0.3),
      recentThreeMonthProfit: Number((settleStat.total_profit || 0).toFixed(2)),
      avgUtilization: Number((settleStat.avg_utilization || 0).toFixed(4)),
      complaintCount: qualityStat.complaint_cnt || 0,
      repeatLopCount: qualityStat.repeat_lop_cnt || 0,
      lowLopCount: qualityStat.low_lop_cnt || 0,
      dcnCount: qualityStat.dcn_cnt || 0,
      dcnTotalCost: Number((qualityStat.dcn_total_cost || 0).toFixed(2)),
      d3AchievementRate:
        d3Stat.finished_cnt > 0
          ? Number((d3Stat.on_time_cnt / d3Stat.finished_cnt).toFixed(4))
          : null,
      avgDeliveryDeviationDays:
        d3Stat.avg_dev_days !== null
          ? Number(Number(d3Stat.avg_dev_days).toFixed(1))
          : null,
      reworkCount: reworkMntCnt + reworkQualCnt,
      avgAcceptScore:
        d3Stat.avg_accept_score !== null
          ? Number(d3Stat.avg_accept_score.toFixed(1))
          : null,
    };
  });
}

authAndMasterRouter.get('/engineers/:id/dossier', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const user = req.user!;
  if (user.role === 'engineer' && user.engineerId !== id) {
    res.status(403).json({ error: '权限隔离：工程师仅可查看本人能力与绩效档案' });
    return;
  }
  const list = buildEnrichedEngineers(id);
  if (list.length === 0) {
    res.status(404).json({ error: '工程师档案不存在' });
    return;
  }
  const nowDt = new Date();
  const curYM = nowDt.getFullYear() * 12 + nowDt.getMonth();
  const threeMonthsAgoYM = curYM - 3;
  const threeMonthsAgoYear = Math.floor(threeMonthsAgoYM / 12);
  const threeMonthsAgoMon = (threeMonthsAgoYM % 12) + 1;
  const threeMonthsAgoMonth = `${threeMonthsAgoYear}-${String(threeMonthsAgoMon).padStart(2, '0')}`;
  const isPmSelf =
    user.role === 'pm' && Boolean(user.engineerId) && Number(user.engineerId) === id;
  const isPmMember =
    user.role === 'pm'
      ? isPmSelf ||
        Boolean(
          db
            .prepare(
              `SELECT 1 FROM project_members pm JOIN projects p ON p.id = pm.project_id
               WHERE pm.engineer_id = ? AND p.pm_user_id = ?
                 AND (
                   pm.member_status = '在组'
                   OR (
                     pm.member_status = '已退出'
                     AND TRIM(COALESCE(pm.exit_date, '')) != ''
                     AND substr(TRIM(pm.exit_date), 1, 7) >= ?
                   )
                 )
               LIMIT 1`
            )
            .get(id, user.userId, threeMonthsAgoMonth)
        )
      : true;
  const engineerOut =
    user.role === 'dispatcher'
      ? (({ recentThreeMonthProfit: _p, avgUtilization: _u, ...rest }) => rest)(list[0])
      : user.role === 'engineer'
      ? (({ dcnTotalCost: _d, ...rest }) => rest)(list[0])
      : user.role === 'pm' && !isPmMember
      ? (({ recentThreeMonthProfit: _p, avgUtilization: _u, dcnTotalCost: _d, ...rest }) => rest)(list[0])
      : list[0];
  const projects = (
    user.role === 'pm' && !isPmSelf
      ? db
          .prepare(
            `SELECT pm.*, p.project_code, p.name as project_name, p.customer_business, p.project_category,
                    p.current_stage, p.plan_d3_date, p.actual_accept_date, p.accept_score, p.status as project_status
             FROM project_members pm
             JOIN projects p ON p.id = pm.project_id
             WHERE pm.engineer_id = ? AND p.pm_user_id = ?
             ORDER BY pm.join_date DESC`
          )
          .all(id, user.userId)
      : db
          .prepare(
            `SELECT pm.*, p.project_code, p.name as project_name, p.customer_business, p.project_category,
                    p.current_stage, p.plan_d3_date, p.actual_accept_date, p.accept_score, p.status as project_status
             FROM project_members pm
             JOIN projects p ON p.id = pm.project_id
             WHERE pm.engineer_id = ?
             ORDER BY pm.join_date DESC`
          )
          .all(id)
  );
  const settlements =
    user.role === 'dispatcher'
      ? []
      : user.role === 'pm' && !isPmSelf
      ? db
          .prepare(
            `SELECT s.* FROM monthly_settlements s
             WHERE s.engineer_id = ?
               AND EXISTS (
                 SELECT 1 FROM project_members pm
                 JOIN projects p ON p.id = pm.project_id
                 WHERE pm.engineer_id = s.engineer_id
                   AND p.pm_user_id = ?
                   AND (TRIM(COALESCE(pm.join_date, '')) = '' OR substr(TRIM(pm.join_date), 1, 7) <= s.month_code)
                   AND (
                     pm.member_status = '在组'
                     OR (pm.member_status = '已退出' AND TRIM(COALESCE(pm.exit_date, '')) != '' AND substr(TRIM(pm.exit_date), 1, 7) >= s.month_code)
                   )
               )
             ORDER BY s.month_code DESC`
          )
          .all(id, user.userId)
      : db
          .prepare(`SELECT * FROM monthly_settlements WHERE engineer_id = ? ORDER BY month_code DESC`)
          .all(id);
  const rawQualityRecords = (
    user.role === 'pm' && !isPmSelf
      ? db
          .prepare(
            `SELECT q.*, p.name as project_name
             FROM quality_records q
             JOIN projects p ON p.id = q.project_id
             WHERE q.engineer_id = ? AND p.pm_user_id = ?
             ORDER BY q.occur_date DESC`
          )
          .all(id, user.userId)
      : db
          .prepare(
            `SELECT q.*, p.name as project_name
             FROM quality_records q
             JOIN projects p ON p.id = q.project_id
             WHERE q.engineer_id = ?
             ORDER BY q.occur_date DESC`
          )
          .all(id)
  ) as Record<string, any>[];
  const qualityRecords =
    user.role === 'engineer'
      ? rawQualityRecords.map(({ dcn_material_cost: _m, dcn_labor_cost: _l, ...rest }) => rest)
      : rawQualityRecords;
  const maintenanceRecords = (
    user.role === 'pm' && !isPmSelf
      ? db
          .prepare(
            `SELECT m.*, p.name as project_name
             FROM maintenance_orders m
             JOIN projects p ON p.id = m.project_id
             WHERE m.engineer_id = ? AND p.pm_user_id = ?
             ORDER BY m.start_date DESC`
          )
          .all(id, user.userId)
      : db
          .prepare(
            `SELECT m.*, p.name as project_name
             FROM maintenance_orders m
             JOIN projects p ON p.id = m.project_id
             WHERE m.engineer_id = ?
             ORDER BY m.start_date DESC`
          )
          .all(id)
  );

  res.json({
    engineer: engineerOut,
    projects,
    settlements,
    qualityRecords,
    maintenanceRecords,
  });
});

authAndMasterRouter.post(
  '/engineers',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'hr'),
  async (req, res) => {
    const {
      engineerCode,
      name,
      jobRole,
      expLevel,
      resourceType,
      homeBusiness,
      coreWarningThreshold,
      skillTags,
      standardRate,
      status,
      hireDate,
      contact,
      notes,
      createAccount,
      accountRole,
      bindExistingUserId,
      accountUsername,
      accountPassword,
    } = req.body || {};

    const resolvedAccountRole = accountRole ? String(accountRole).trim() : 'engineer';
    if (!['engineer', 'pm'].includes(resolvedAccountRole)) {
      res.status(400).json({ error: '无效初始账号角色，仅支持 engineer 或 pm' });
      return;
    }
    if (Boolean(createAccount) && resolvedAccountRole === 'pm' && req.user!.role !== 'admin') {
      res.status(403).json({
        error: '仅系统管理员可在建档时直接授予项目经理(PM)角色，其他角色建档后请由管理员在「系统管理 → 账号与 RBAC」一键升级',
      });
      return;
    }

    const cleanCode = String(engineerCode || '').trim();
    if (!cleanCode) {
      res.status(400).json({ error: '工程师工号为必填项' });
      return;
    }
    if (/\s/.test(cleanCode)) {
      res.status(400).json({ error: '工程师工号不可包含空白字符' });
      return;
    }
    if (!name || !jobRole || !expLevel || !resourceType) {
      res.status(400).json({ error: '工号、姓名、岗位、等级、资源类型为必填项' });
      return;
    }
    const dupEngCode = db
      .prepare(`SELECT id FROM engineers WHERE LOWER(engineer_code) = LOWER(?)`)
      .get(cleanCode);
    if (dupEngCode) {
      res.status(400).json({ error: `工程师工号「${cleanCode}」已存在，请勿重复录入` });
      return;
    }
    const cleanJobRole = String(jobRole).trim();
    if (!JOB_ROLES.includes(cleanJobRole as any)) {
      res.status(400).json({ error: `无效岗位「${jobRole}」，仅允许：${JOB_ROLES.join(' / ')}` });
      return;
    }
    const normExpLevel = normalizeExpLevel(expLevel);
    if (!normExpLevel) {
      res.status(400).json({ error: '职级必须为：助理工程师 / 工程师 / 高级工程师 / 资深工程师' });
      return;
    }
    if (!['CORE', 'FLOAT'].includes(resourceType)) {
      res.status(400).json({ error: '资源类型必须为 CORE 或 FLOAT' });
      return;
    }
    if (resourceType === 'CORE' && !String(homeBusiness || '').trim()) {
      res.status(400).json({
        error: 'Core 核心资源必须填写“归属业务 / 核心客户”',
      });
      return;
    }
    if (hireDate && !isValidIsoDate(String(hireDate))) {
      res.status(400).json({ error: `无效入职日期：${hireDate}` });
      return;
    }
    const cleanEngStatus = String(status || '在岗').trim();
    if (!['在岗', '出差', '待派中', '项目占用中', '休假'].includes(cleanEngStatus)) {
      res.status(400).json({ error: `无效工程师状态：${status}` });
      return;
    }

    const wecomDir = await getWecomDirectoryIndex().catch(() => null);
    const wecomMatch = matchWecomMember(wecomDir, {
      empNo: cleanCode,
      name: String(name || '').trim(),
    });
    const code = cleanCode;
    const cleanSkillTags = Array.from(
      new Set(
        (Array.isArray(skillTags) ? skillTags : [])
          .map((t: any) => String(t || '').trim())
          .filter(Boolean)
      )
    );
    const benchmark = getLevelBenchmark(normExpLevel);
    if (standardRate !== undefined && standardRate !== null && String(standardRate).trim() !== '') {
      const checkRate = Number(standardRate);
      if (!Number.isFinite(checkRate) || checkRate <= 0) {
        res.status(400).json({ error: '标准单价必须为大于 0 的数字' });
        return;
      }
    }
    const rate = benchmark.benchmarkRate;
    const warnThr = coreWarningThreshold !== undefined && coreWarningThreshold !== '' ? Number(coreWarningThreshold) : 0.3;
    if (!Number.isFinite(warnThr) || warnThr < 0 || warnThr > 1) {
      res.status(400).json({ error: '跨业务预警阈值必须在 0 ~ 1 之间' });
      return;
    }

    const shouldCreateAccount = Boolean(createAccount);
    const resolvedBindUserId = !shouldCreateAccount && bindExistingUserId ? Number(bindExistingUserId) : 0;
    if (resolvedBindUserId > 0) {
      if (req.user!.role !== 'admin') {
        res.status(403).json({ error: '仅系统管理员可在建档时直接绑定已有系统账号' });
        return;
      }
      const targetBindUser = db
        .prepare(`SELECT id, username, display_name, engineer_id, is_active FROM users WHERE id = ?`)
        .get(resolvedBindUserId) as { id: number; username: string; display_name: string; engineer_id: number | null; is_active: number } | undefined;
      if (!targetBindUser || Number(targetBindUser.is_active) !== 1) {
        res.status(400).json({ error: '待绑定的系统账号不存在或已停用' });
        return;
      }
      if (targetBindUser.engineer_id) {
        res.status(400).json({ error: `账号「${targetBindUser.username}」已绑定其他工程师档案，不可重复绑定` });
        return;
      }
    }
    const loginUsername = String(accountUsername || code).trim().toLowerCase();
    const loginPassword = String(accountPassword || DEFAULT_INITIAL_PASSWORD).trim();
    if (shouldCreateAccount) {
      if (!loginUsername || /\s/.test(loginUsername) || loginUsername.length < 2) {
        res.status(400).json({ error: '登录用户名至少 2 个字符且不可包含空白字符' });
        return;
      }
      if (loginPassword.length < 6) {
        res.status(400).json({ error: '登录密码长度不能少于 6 位' });
        return;
      }
      const dupUser = db
        .prepare(`SELECT id, username, role, engineer_id, is_active FROM users WHERE LOWER(username) = LOWER(?)`)
        .get(loginUsername) as
        | { id: number; username: string; role: string; engineer_id: number | null; is_active: number }
        | undefined;
      if (dupUser) {
        if (!dupUser.engineer_id) {
          res.status(400).json({
            error: `登录用户名「${loginUsername}」已存在（当前角色：${dupUser.role}，尚未绑定工程师档案）；若需将其设为「PM 兼工程师」，请勿重复建号，可在「系统管理 → 账号与 RBAC」直接编辑该账号关联工程师档案`,
          });
          return;
        }
        res.status(400).json({ error: `登录用户名「${loginUsername}」已存在，请更换用户名` });
        return;
      }
    }

    db.exec('BEGIN');
    try {
      const cleanHomeBusiness = resourceType === 'CORE' ? String(homeBusiness).trim() : '';
      if (resourceType === 'CORE' && cleanHomeBusiness) {
        db.prepare(
          `INSERT OR IGNORE INTO business_lines (name, description, is_active, sort_order) VALUES (?, '建档自动补充', 1, 99)`
        ).run(cleanHomeBusiness);
      }
      const r = db
        .prepare(
          `INSERT INTO engineers
            (engineer_code, name, job_role, exp_level, resource_type, home_business, core_warning_threshold,
             skill_tags, standard_rate, status, hire_date, contact, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          code,
          String(name).trim(),
          cleanJobRole,
          normExpLevel,
          resourceType,
          cleanHomeBusiness,
          warnThr,
          JSON.stringify(cleanSkillTags),
          rate,
          cleanEngStatus,
          hireDate || getLocalDateStr(),
          contact || '',
          notes || ''
        );

      const newEngId = Number(r.lastInsertRowid);
      let boundWecomUserid = '';
      if (shouldCreateAccount) {
        if (wecomMatch) {
          const taken = db
            .prepare(`SELECT id FROM users WHERE LOWER(wecom_userid) = LOWER(?)`)
            .get(wecomMatch.member.userid);
          if (!taken) boundWecomUserid = wecomMatch.member.userid;
        }
        const deptPathVal =
          (wecomMatch?.deptPath || '') ||
          (resourceType === 'CORE' ? String(homeBusiness).trim() : '弹性资源池');
        const deptIdsJsonVal = wecomMatch ? JSON.stringify(wecomMatch.deptIds || []) : '[]';
        db.prepare(
          `INSERT INTO users (username, password_hash, display_name, role, engineer_id, department, is_active, wecom_userid, wecom_bound_at, wecom_dept_ids)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
        ).run(
          loginUsername,
          hashPassword(loginPassword),
          String(name).trim(),
          resolvedAccountRole,
          newEngId,
          deptPathVal,
          boundWecomUserid || null,
          boundWecomUserid ? getLocalDateTimeStr() : '',
          deptIdsJsonVal
        );
      } else if (resolvedBindUserId > 0) {
        const cleanEngName = String(name).trim();
        const prevBindName = String(
          (db.prepare(`SELECT display_name FROM users WHERE id = ?`).get(resolvedBindUserId) as { display_name?: string } | undefined)?.display_name || ''
        ).trim();
        db.prepare(`UPDATE users SET engineer_id = ?, display_name = ? WHERE id = ?`).run(
          newEngId,
          cleanEngName,
          resolvedBindUserId
        );
        db.prepare(`UPDATE projects SET pm_name = ? WHERE pm_user_id = ?`).run(
          cleanEngName,
          resolvedBindUserId
        );
        if (prevBindName && prevBindName !== cleanEngName) {
          db.prepare(
            `UPDATE master_plan_scenarios SET created_by = ?
             WHERE created_by_user_id = ? OR (created_by_user_id IS NULL AND created_by = ?)`
          ).run(cleanEngName, resolvedBindUserId, prevBindName);
        }
      }
      db.exec('COMMIT');

      writeAuditLog({
        module: '工程师档案',
        action: '新增工程师',
        targetCode: code,
        detail: `新增工程师 ${name}（${resourceType} / ${jobRole}-${expLevel}，单价 ¥${rate}/h）${shouldCreateAccount ? `，并同步创建${resolvedAccountRole === 'pm' ? ' PM 兼工程师' : '工程师'}账号 ${loginUsername}` : ''}${boundWecomUserid ? `（已自动关联企微 ${boundWecomUserid}）` : ''}`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });

      res.status(201).json({
        id: newEngId,
        engineerCode: code,
        accountCreated: shouldCreateAccount,
        accountRole: shouldCreateAccount ? resolvedAccountRole : null,
        accountUsername: shouldCreateAccount ? loginUsername : null,
        wecomMatched: Boolean(boundWecomUserid),
        wecomUserid: boundWecomUserid || null,
        wecomDeptPath: wecomMatch?.deptPath || '',
      });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '工程师档案创建失败' });
    }
  }
);

authAndMasterRouter.put(
  '/engineers/:id',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'hr'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(`SELECT * FROM engineers WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '工程师不存在' });
      return;
    }
    const {
      name,
      jobRole,
      expLevel,
      resourceType,
      homeBusiness,
      coreWarningThreshold,
      skillTags,
      standardRate,
      status,
      hireDate,
      contact,
      notes,
      isActive,
    } = req.body || {};

    const nextType = resourceType ?? existing.resource_type;
    if (!['CORE', 'FLOAT'].includes(nextType)) {
      res.status(400).json({ error: '资源类型必须为 CORE 或 FLOAT' });
      return;
    }
    const nextHome =
      homeBusiness !== undefined ? homeBusiness : existing.home_business;
    if (nextType === 'CORE' && !String(nextHome || '').trim()) {
      res.status(400).json({ error: 'Core 核心资源必须填写归属业务或核心客户' });
      return;
    }
    if (standardRate !== undefined && (!Number.isFinite(Number(standardRate)) || Number(standardRate) <= 0)) {
      res.status(400).json({ error: '标准单价必须为大于 0 的数字' });
      return;
    }
    if (
      coreWarningThreshold !== undefined &&
      (!Number.isFinite(Number(coreWarningThreshold)) || Number(coreWarningThreshold) < 0 || Number(coreWarningThreshold) > 1)
    ) {
      res.status(400).json({ error: '跨业务预警阈值必须在 0 ~ 1 之间' });
      return;
    }
    if (hireDate !== undefined && String(hireDate).trim() !== '' && !isValidIsoDate(String(hireDate))) {
      res.status(400).json({ error: `无效入职日期：${hireDate}` });
      return;
    }
    const cleanPutStatus = status !== undefined ? String(status).trim() : undefined;
    if (cleanPutStatus !== undefined && !['在岗', '出差', '待派中', '项目占用中', '休假'].includes(cleanPutStatus)) {
      res.status(400).json({ error: `无效工程师状态：${status}` });
      return;
    }
    const nextJobRole = jobRole !== undefined ? String(jobRole).trim() : existing.job_role;
    if (!JOB_ROLES.includes(nextJobRole as any)) {
      res.status(400).json({ error: `无效岗位「${jobRole}」，仅允许：${JOB_ROLES.join(' / ')}` });
      return;
    }
    const nextExpLevel =
      expLevel !== undefined ? normalizeExpLevel(expLevel) : existing.exp_level;
    if (!nextExpLevel) {
      res.status(400).json({ error: '职级必须为：助理工程师 / 工程师 / 高级工程师 / 资深工程师' });
      return;
    }

    const nextEngName = name !== undefined ? String(name).trim() || existing.name : existing.name;
    const cleanNextHome = nextType === 'CORE' ? String(nextHome).trim() : '';
    const nextRate = getLevelBenchmark(nextExpLevel).benchmarkRate;
    const nextEngActive =
      isActive !== undefined && ['admin', 'hr'].includes(req.user!.role)
        ? isActive
          ? 1
          : 0
        : Number(existing.is_active ?? 1);

    if (isActive !== undefined && ['admin', 'hr'].includes(req.user!.role)) {
      const linkedUsers = db
        .prepare(`SELECT id, username, role, is_active FROM users WHERE engineer_id = ?`)
        .all(id) as { id: number; username: string; role: string; is_active: number }[];
      if (req.user!.role !== 'admin') {
        const nonEng = linkedUsers.find((u) => u.role !== 'engineer');
        if (nonEng) {
          res.status(403).json({
            error: `无权通过工程师档案停用/修改管理角色账号「${nonEng.username} (${nonEng.role})」，请联系系统管理员处理`,
          });
          return;
        }
      }
      if (nextEngActive === 0) {
        if (linkedUsers.some((u) => u.id === req.user!.userId)) {
          res.status(400).json({ error: '不可通过工程师档案停用当前正在登录的账号' });
          return;
        }
        const activeAdmins = linkedUsers.filter((u) => u.role === 'admin' && Number(u.is_active) === 1);
        if (activeAdmins.length > 0) {
          const linkedIds = new Set(linkedUsers.map((u) => u.id));
          const allActiveAdmins = db
            .prepare(`SELECT id FROM users WHERE role = 'admin' AND is_active = 1`)
            .all() as { id: number }[];
          const remaining = allActiveAdmins.filter((a) => !linkedIds.has(a.id));
          if (remaining.length === 0) {
            res.status(400).json({
              error: '操作被拒绝：必须保留至少 1 个启用状态的系统管理员账号',
            });
            return;
          }
        }
      }
    }

    const linkedUsersForName =
      nextEngName !== existing.name
        ? (db
            .prepare(`SELECT id, role, display_name FROM users WHERE engineer_id = ?`)
            .all(id) as { id: number; role: string; display_name: string }[])
        : [];
    if (
      nextEngName !== existing.name &&
      req.user!.role !== 'admin' &&
      linkedUsersForName.some((u) => u.role !== 'engineer')
    ) {
      res.status(403).json({
        error: '权限不足：该档案绑定了管理角色账号，修改姓名请联系系统管理员（以便同步项目 PM 名称与草稿归属）',
      });
      return;
    }

    db.exec('BEGIN');
    try {
      if (nextType === 'CORE' && cleanNextHome) {
        db.prepare(
          `INSERT OR IGNORE INTO business_lines (name, description, is_active, sort_order) VALUES (?, '档案自动补充', 1, 99)`
        ).run(cleanNextHome);
      }
      db.prepare(
        `UPDATE engineers
         SET name = ?, job_role = ?, exp_level = ?, resource_type = ?, home_business = ?,
             core_warning_threshold = ?, skill_tags = ?, standard_rate = ?, status = ?,
             hire_date = ?, contact = ?, notes = ?, is_active = ?
         WHERE id = ?`
      ).run(
        nextEngName,
        nextJobRole,
        nextExpLevel,
        nextType,
        cleanNextHome,
        coreWarningThreshold ?? existing.core_warning_threshold,
        skillTags
          ? JSON.stringify(
              Array.from(
                new Set(
                  (Array.isArray(skillTags) ? skillTags : [])
                    .map((t: any) => String(t || '').trim())
                    .filter(Boolean)
                )
              )
            )
          : existing.skill_tags,
        nextRate,
        cleanPutStatus ?? existing.status,
        hireDate ?? existing.hire_date,
        contact ?? existing.contact,
        notes ?? existing.notes,
        nextEngActive,
        id
      );
      if (isActive !== undefined && ['admin', 'hr'].includes(req.user!.role)) {
        if (nextEngActive === 0) {
          db.prepare(
            `UPDATE users SET is_active = 0, token_version = COALESCE(token_version, 1) + 1 WHERE engineer_id = ?`
          ).run(id);
        } else if (Number(existing.is_active ?? 1) === 0) {
          const alreadyActive = db
            .prepare(`SELECT id FROM users WHERE engineer_id = ? AND is_active = 1 LIMIT 1`)
            .get(id) as { id: number } | undefined;
          if (!alreadyActive) {
            const latestUser = db
              .prepare(`SELECT id FROM users WHERE engineer_id = ? ORDER BY id DESC LIMIT 1`)
              .get(id) as { id: number } | undefined;
            if (latestUser) {
              db.prepare(`UPDATE users SET is_active = 1 WHERE id = ?`).run(latestUser.id);
            }
          }
        }
      }
      if (nextEngName !== existing.name) {
        db.prepare(`UPDATE users SET display_name = ? WHERE engineer_id = ?`).run(nextEngName, id);
        for (const lu of linkedUsersForName) {
          db.prepare(`UPDATE projects SET pm_name = ? WHERE pm_user_id = ?`).run(nextEngName, lu.id);
          if (lu.display_name && lu.display_name !== nextEngName) {
            db.prepare(
              `UPDATE master_plan_scenarios SET created_by = ?
               WHERE created_by_user_id = ? OR (created_by_user_id IS NULL AND created_by = ?)`
            ).run(nextEngName, lu.id, lu.display_name);
          }
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }

    writeAuditLog({
      module: '工程师档案',
      action: '修改档案',
      targetCode: existing.engineer_code,
      detail: `更新工程师 ${name ?? existing.name} 的档案属性/状态`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

authAndMasterRouter.delete(
  '/engineers/:id',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(`SELECT * FROM engineers WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '工程师档案不存在' });
      return;
    }

    const linkedUsers = db
      .prepare(`SELECT id, username, role, is_active FROM users WHERE engineer_id = ?`)
      .all(id) as { id: number; username: string; role: string; is_active: number }[];
    if (linkedUsers.some((u) => u.id === req.user!.userId)) {
      res.status(400).json({ error: '不可删除当前正在登录账号所关联的工程师档案' });
      return;
    }
    const isLastAdmin = linkedUsers.some(
      (u) =>
        u.role === 'admin' &&
        (db.prepare(`SELECT COUNT(*) as c FROM users WHERE role = 'admin' AND is_active = 1`).get() as { c: number }).c <= 1
    );
    const blockers = getEngineerDeleteBlockers(id);
    for (const u of linkedUsers) {
      if (u.role !== 'engineer') {
        blockers.push({ label: `关联管理账号「${u.username} (${u.role})」`, count: 1 });
      }
      const pmProj = db
        .prepare(`SELECT COUNT(*) as cnt FROM projects WHERE pm_user_id = ?`)
        .get(u.id) as { cnt: number };
      if (Number(pmProj?.cnt || 0) > 0) {
        blockers.push({ label: `账号「${u.username}」名下负责项目`, count: Number(pmProj.cnt) });
      }
    }
    if (blockers.length > 0) {
      const summary = blockers.map((b) => `${b.label} ${b.count} 条`).join('、');
      res.status(400).json({
        error: `该工程师存在历史业务或账号关联（${summary}），为保障财务核算与审计溯源完整，禁止物理删除，请改用「停用」处理！`,
        blockers,
        canDeactivate: !isLastAdmin,
      });
      return;
    }

    const deletedUsernames = linkedUsers.map((u) => u.username);
    db.exec('BEGIN');
    try {
      if (linkedUsers.length > 0) {
        db.prepare(`DELETE FROM users WHERE engineer_id = ? AND role = 'engineer'`).run(id);
      }
      db.prepare(`DELETE FROM engineers WHERE id = ?`).run(id);
      writeAuditLog({
        module: '工程师档案',
        action: '安全物理删除',
        targetCode: existing.engineer_code,
        detail: `管理员安全物理删除无业务数据工程师 ${existing.name}（${existing.engineer_code}）${
          deletedUsernames.length > 0 ? `及关联登录账号 ${deletedUsernames.join('、')}` : ''
        }（仅清理本系统数据，不影响企业微信）`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      db.exec('COMMIT');
      res.json({
        ok: true,
        deletedEngineerCode: existing.engineer_code,
        deletedEngineerName: existing.name,
        deletedUsernames,
      });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '删除工程师档案失败' });
    }
  }
);

// ==================== 6. 审计日志与数据库一致性热备份 ====================
authAndMasterRouter.get(
  '/admin/backup-db',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const stamp = getLocalDateTimeStr().replace(/[: ]/g, '-');
    const tmpFile = path.join(os.tmpdir(), `ers_backup_${stamp}_${crypto.randomUUID()}.sqlite`);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      db.exec(`VACUUM INTO '${tmpFile.replace(/'/g, "''")}'`);
      const stat = fs.statSync(tmpFile);
      writeAuditLog({
        module: '系统运维',
        action: '备份数据库',
        targetCode: `ers_backup_${stamp}.sqlite`,
        detail: `管理员 ${req.user!.displayName} 下载了 SQLite 一致性热备份（${stat.size} bytes）`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      res.download(tmpFile, `ers_backup_${stamp}.sqlite`, () => {
        if (fs.existsSync(tmpFile)) {
          try {
            fs.unlinkSync(tmpFile);
          } catch {
            // ignore
          }
        }
      });
    } catch (err: any) {
      if (fs.existsSync(tmpFile)) {
        try {
          fs.unlinkSync(tmpFile);
        } catch {
          // ignore
        }
      }
      const cp = db.prepare('PRAGMA wal_checkpoint(TRUNCATE);').get() as { busy?: number } | undefined;
      if (Number(cp?.busy ?? 1) !== 0) {
        console.error('[Backup DB Error]', err);
        res.status(500).json({ error: '数据库当前繁忙且热备导出失败，请稍后重试' });
        return;
      }
      const fallbackCopy = path.join(os.tmpdir(), `ers_fallback_${stamp}_${Date.now()}.sqlite`);
      fs.copyFileSync(DB_PATH, fallbackCopy);
      const stat = fs.statSync(fallbackCopy);
      writeAuditLog({
        module: '系统运维',
        action: '备份数据库',
        targetCode: `ers_backup_${stamp}.sqlite`,
        detail: `管理员 ${req.user!.displayName} 通过 WAL 截断副本下载了 SQLite 备份（${stat.size} bytes）`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      res.download(fallbackCopy, `ers_backup_${stamp}.sqlite`, () => {
        if (fs.existsSync(fallbackCopy)) {
          try {
            fs.unlinkSync(fallbackCopy);
          } catch {
            // ignore
          }
        }
      });
    }
  }
);

authAndMasterRouter.get(
  '/admin/backups',
  requireAuth,
  requireRoles('admin'),
  (_req, res) => {
    res.json(listBackupSnapshots());
  }
);

authAndMasterRouter.post(
  '/admin/backups',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    try {
      const backup = createBackupSnapshot(
        'manual',
        `${req.user!.displayName} [IP: ${req.ip || 'unknown'}]`,
        req.user!.role
      );
      const listing = listBackupSnapshots();
      res.status(201).json({ backup, ...listing });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || '创建数据库备份失败' });
    }
  }
);

authAndMasterRouter.get(
  '/admin/backups/:filename',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const filename = String(req.params.filename || '');
    if (!isSafeBackupFilename(filename)) {
      res.status(400).json({ error: '无效的备份文件名' });
      return;
    }
    const filePath = resolveBackupFilePath(filename);
    if (!filePath) {
      res.status(404).json({ error: '指定的备份文件不存在或已被清理' });
      return;
    }
    const stat = fs.statSync(filePath);
    writeAuditLog({
      module: '系统运维',
      action: '下载历史备份',
      targetCode: filename,
      detail: `管理员 ${req.user!.displayName} 下载了历史备份 ${filename}（${stat.size} bytes）[IP: ${req.ip || 'unknown'}]`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.download(filePath, filename);
  }
);

authAndMasterRouter.get(
  '/audit-logs',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const limit = parseSafeInt(req.query.limit, 100, 1, 500);
    const offset = parseSafeInt(req.query.offset, 0, 0);
    const mod = String(req.query.module || '').trim();
    const operator = String(req.query.operator || '').trim();
    const keyword = String(req.query.keyword || '').trim();

    const conds: string[] = [];
    const params: any[] = [];
    if (mod) {
      conds.push(`module = ?`);
      params.push(mod);
    }
    if (operator) {
      conds.push(`operator_name LIKE ?`);
      params.push(`%${operator}%`);
    }
    if (keyword) {
      conds.push(`(detail LIKE ? OR target_code LIKE ? OR action LIKE ? OR operator_name LIKE ?)`);
      params.push(`%${keyword}%`, `%${keyword}%`, `%${keyword}%`, `%${keyword}%`);
    }
    const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const totalRow = db
      .prepare(`SELECT COUNT(*) as cnt FROM audit_logs ${whereSql}`)
      .get(...params) as { cnt: number };
    const rows = db
      .prepare(`SELECT * FROM audit_logs ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    const modules = (
      db.prepare(`SELECT DISTINCT module FROM audit_logs ORDER BY module ASC`).all() as { module: string }[]
    ).map((m) => m.module);
    res.json({ logs: rows, total: totalRow?.cnt || 0, modules });
  }
);

function buildErrorLogsFilter(query: Record<string, any>): { whereSql: string; params: any[] } {
  const eventType = String(query.eventType || '').trim();
  const mod = String(query.module || '').trim();
  const statusFilter = String(query.status || '').trim();
  const keyword = String(query.keyword || '').trim();
  const dateFrom = String(query.dateFrom || '').trim();
  const dateTo = String(query.dateTo || '').trim();

  const conds: string[] = [];
  const params: any[] = [];
  if (eventType) {
    conds.push(`event_type = ?`);
    params.push(eventType);
  }
  if (mod) {
    conds.push(`module = ?`);
    params.push(mod);
  }
  if (statusFilter) {
    if (statusFilter === '4xx') {
      conds.push(`http_status >= 400 AND http_status < 500`);
    } else if (statusFilter === '5xx') {
      conds.push(`http_status >= 500`);
    } else if (/^\d{3}$/.test(statusFilter)) {
      conds.push(`http_status = ?`);
      params.push(Number(statusFilter));
    }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) {
    conds.push(`created_at >= ?`);
    params.push(`${dateFrom} 00:00:00`);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
    conds.push(`created_at <= ?`);
    params.push(`${dateTo} 23:59:59`);
  }
  if (keyword) {
    conds.push(
      `(error_message LIKE ? OR route_path LIKE ? OR request_summary LIKE ? OR operator_name LIKE ? OR operator_username LIKE ? OR client_ip LIKE ? OR internal_detail LIKE ?)`
    );
    const like = `%${keyword}%`;
    params.push(like, like, like, like, like, like, like);
  }
  return {
    whereSql: conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '',
    params,
  };
}

authAndMasterRouter.get(
  '/error-logs',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const limit = parseSafeInt(req.query.limit, 30, 1, 200);
    const offset = parseSafeInt(req.query.offset, 0, 0);
    const { whereSql, params } = buildErrorLogsFilter(req.query as Record<string, any>);

    const totalRow = db
      .prepare(`SELECT COUNT(*) as cnt FROM error_event_logs ${whereSql}`)
      .get(...params) as { cnt: number };
    const rows = db
      .prepare(`SELECT * FROM error_event_logs ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    const modules = (
      db.prepare(`SELECT DISTINCT module FROM error_event_logs ORDER BY module ASC`).all() as {
        module: string;
      }[]
    ).map((m) => m.module);
    const eventTypes = (
      db
        .prepare(`SELECT DISTINCT event_type FROM error_event_logs ORDER BY event_type ASC`)
        .all() as { event_type: string }[]
    ).map((e) => e.event_type);

    const summary = db
      .prepare(
        `SELECT
           COUNT(*) AS total24h,
           SUM(CASE WHEN event_type IN ('业务拦截', '部分拦截') THEN 1 ELSE 0 END) AS businessBlocked24h,
           SUM(CASE WHEN http_status IN (401, 403) THEN 1 ELSE 0 END) AS authDenied24h,
           SUM(CASE WHEN http_status >= 500 THEN 1 ELSE 0 END) AS serverErrors24h
         FROM error_event_logs
         WHERE created_at >= datetime('now', 'localtime', '-24 hours')`
      )
      .get() as {
      total24h: number;
      businessBlocked24h: number | null;
      authDenied24h: number | null;
      serverErrors24h: number | null;
    };

    res.json({
      logs: rows,
      total: totalRow?.cnt || 0,
      modules,
      eventTypes,
      summary: {
        total24h: Number(summary?.total24h || 0),
        businessBlocked24h: Number(summary?.businessBlocked24h || 0),
        authDenied24h: Number(summary?.authDenied24h || 0),
        serverErrors24h: Number(summary?.serverErrors24h || 0),
      },
    });
  }
);

authAndMasterRouter.get(
  '/error-logs/export',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const { whereSql, params } = buildErrorLogsFilter(req.query as Record<string, any>);
    const rows = db
      .prepare(`SELECT * FROM error_event_logs ${whereSql} ORDER BY id DESC LIMIT 5000`)
      .all(...params) as Record<string, any>[];

    const headers = [
      '时间',
      '事件类型',
      '状态码',
      '模块',
      '请求方法',
      '接口路径',
      '操作人',
      '账号',
      '角色',
      '客户端IP',
      '拦截/报错内容',
      '脱敏请求参数',
      '内部异常详情',
    ];
    const csvLines = [
      headers,
      ...rows.map((r) => [
        r.created_at,
        r.event_type,
        r.http_status,
        r.module,
        r.http_method,
        r.route_path,
        r.operator_name,
        r.operator_username,
        r.operator_role,
        r.client_ip,
        r.error_message,
        r.request_summary,
        r.internal_detail,
      ]),
    ]
      .map((line) => line.map(escapeCsvCell).join(','))
      .join('\r\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="error_event_logs.csv"');
    res.send('\uFEFF' + csvLines);
  }
);

authAndMasterRouter.delete(
  '/error-logs/cleanup',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const retainDays = parseSafeInt(req.query.retainDays, 30, 0, 365);
    const r =
      retainDays === 0
        ? db.prepare(`DELETE FROM error_event_logs WHERE created_at <= datetime('now', 'localtime')`).run()
        : db
            .prepare(`DELETE FROM error_event_logs WHERE created_at < datetime('now', 'localtime', ?)`)
            .run(`-${retainDays} days`);
    const deleted = Number(r.changes || 0);
    writeAuditLog({
      module: 'RBAC 与系统配置',
      action: '清理异常拦截日志',
      targetCode: `${retainDays}天`,
      detail: `清理早于 ${retainDays} 天的异常与拦截日志，共删除 ${deleted} 条`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ deleted, retainDays });
  }
);

// ==================== 8. 工程师资源档案一键导入 ====================
function normalizeImportDate(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/^(\d{4})[\/.\-年](\d{1,2})[\/.\-月](\d{1,2})日?$/);
  if (m) {
    return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  }
  return s;
}

authAndMasterRouter.get(
  '/engineers/import-template',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'hr'),
  (_req, res) => {
    const firstBl = db
      .prepare(`SELECT name FROM business_lines WHERE is_active = 1 ORDER BY sort_order ASC, id ASC LIMIT 1`)
      .get() as { name: string } | undefined;
    const sampleBl = firstBl?.name || '新能源锂电产线';

    const tagGroups = db
      .prepare(`SELECT id, name FROM engineer_tag_groups ORDER BY sort_order ASC, id ASC`)
      .all() as { id: number; name: string }[];
    const activeTags = db
      .prepare(`SELECT group_id, name FROM engineer_tags WHERE is_active = 1 ORDER BY sort_order ASC, id ASC`)
      .all() as { group_id: number | null; name: string }[];
    const tagsByGrp = new Map<number, string[]>();
    for (const t of activeTags) {
      if (t.group_id == null) continue;
      if (!tagsByGrp.has(t.group_id)) tagsByGrp.set(t.group_id, []);
      tagsByGrp.get(t.group_id)!.push(t.name);
    }

    const tagHeaders: string[] = [];
    const tagSample1: string[] = [];
    const tagSample2: string[] = [];
    if (tagGroups.length > 0) {
      for (const g of tagGroups) {
        const gTags = tagsByGrp.get(g.id) || [];
        tagHeaders.push(`标签-${g.name}(分号分隔·可选)`);
        tagSample1.push(gTags.slice(0, 2).join(';') || '示例标签1');
        tagSample2.push(gTags[2] || gTags[0] || '');
      }
    } else {
      tagHeaders.push('标签(可选·格式:标签组:标签名·分号分隔)');
      tagSample1.push('软件技能:SolidWorks;行业经验:锂电');
      tagSample2.push('工艺方向:视觉调试');
    }

    const headers = [
      '工程师工号*(必填)',
      '姓名*(必填)',
      '主岗位*(机械/电气/软件/系统工程师/项目工程师/维保调试)',
      '职级*(助理工程师/工程师/高级工程师/资深工程师)',
      '资源类型*(CORE核心/FLOAT浮动)',
      '归属业务线(CORE必填)',
      ...tagHeaders,
      '入职日期(YYYY-MM-DD·可选)',
      '联系信息(可选)',
      '备注(可选)',
    ];
    const sample1 = [
      'EXAMPLE-01',
      '张示例(请删除示例行)',
      '机械',
      '高级工程师',
      'CORE',
      sampleBl,
      ...tagSample1,
      '2025-03-01',
      '13900001111',
      '示例Core工程师(导入时可删或保留自动跳过)',
    ];
    const sample2 = [
      'EXAMPLE-02',
      '李示例(请删除示例行)',
      '软件',
      '工程师',
      'FLOAT',
      '',
      ...tagSample2,
      '2025-06-15',
      '13900002222',
      '示例浮动工程师(新入库默认在岗待派)',
    ];
    const body = [headers, sample1, sample2]
      .map((r) => r.map(escapeCsvCell).join(','))
      .join('\r\n');
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="engineers_import_template.csv"');
    res.send(Buffer.concat([bom, Buffer.from(body, 'utf8')]));
  }
);

authAndMasterRouter.post(
  '/engineers/import-csv',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'hr'),
  async (req, res) => {
    const { csvText, autoCreateAccount } = req.body || {};
    if (!csvText || typeof csvText !== 'string') {
      res.status(400).json({ error: '请提供 CSV 文件内容' });
      return;
    }

    const lines = splitCsvRecords(csvText);
    if (lines.length < 2) {
      res.status(400).json({ error: 'CSV 至少需包含表头和 1 行数据' });
      return;
    }

    const validRoles = new Set<string>(JOB_ROLES);
    const validStatuses = new Set(['在岗', '出差', '待派中', '项目占用中', '休假']);
    const seenCodes = new Set<string>();

    let inserted = 0;
    let updated = 0;
    let accountsCreated = 0;
    let wecomBoundCount = 0;
    let skippedExamples = 0;
    const wecomUnmatchedNames: string[] = [];
    const errors: string[] = [];

    const today = getLocalDateStr();
    const nowStr = getLocalDateTimeStr();
    const wecomDir = await getWecomDirectoryIndex().catch(() => null);
    const headerCols = parseCsvRow(lines[0]);
    const existingGroupRows = db
      .prepare(`SELECT name FROM engineer_tag_groups`)
      .all() as { name: string }[];
    const existingGroupNames = new Set(existingGroupRows.map((g) => g.name.trim().toLowerCase()));
    const dynamicTagCols: { idx: number; groupName: string }[] = [];
    let singleTagIdx = -1;
    let thresholdIdx = -1;
    let rateIdx = -1;
    let statusIdx = -1;
    let hireDateIdx = -1;
    let contactIdx = -1;
    let notesIdx = -1;

    for (let idx = 6; idx < headerCols.length; idx++) {
      const h = headerCols[idx].trim();
      const dynMatch = h.match(/^标签[-－—_:：](.+)$/);
      if (dynMatch) {
        const rawGroup = dynMatch[1].trim();
        const cleanGroupName = existingGroupNames.has(rawGroup.toLowerCase())
          ? rawGroup
          : rawGroup
              .replace(
                /[（(]\s*(?:分号分隔(?:[·•・,，]?\s*(?:可选|选填))?|可选|选填|多标签[^）)]*)\s*[）)]\s*$/,
                ''
              )
              .trim();
        if (cleanGroupName) {
          dynamicTagCols.push({ idx, groupName: cleanGroupName });
          continue;
        }
      }
      if (h.includes('阈值')) {
        thresholdIdx = idx;
      } else if (h.includes('单价')) {
        rateIdx = idx;
      } else if (h.includes('状态')) {
        statusIdx = idx;
      } else if (h.includes('入职') || h.includes('日期')) {
        hireDateIdx = idx;
      } else if (h.includes('联系')) {
        contactIdx = idx;
      } else if (h.includes('备注')) {
        notesIdx = idx;
      } else if ((h.includes('标签') || h.includes('技能')) && singleTagIdx < 0) {
        singleTagIdx = idx;
      }
    }

    if (dynamicTagCols.length === 0 && singleTagIdx < 0) {
      // 保留 singleTagIdx = -1，避免无标签列时误将既有技能标签清空
    }

    db.exec('BEGIN');
    try {
      for (let i = 1; i < lines.length; i++) {
        const cols = parseCsvRow(lines[i]);
        const rawCode = (cols[0] || '').trim();
        const name = (cols[1] || '').trim();
        if (
          rawCode.toUpperCase().startsWith('EXAMPLE-') ||
          name.includes('请删除示例行')
        ) {
          skippedExamples++;
          continue;
        }
        const jobRole = (cols[2] || '').trim();
        const rawLevel = (cols[3] || '').trim();
        const expLevel = normalizeExpLevel(rawLevel) || '';
        const rawResStr = (cols[4] || '').trim();
        const rawResUpper = rawResStr.toUpperCase();
        const rawResCompact = rawResStr.replace(/\s+/g, '');
        const resourceType =
          rawResUpper === 'CORE' || ['CORE核心', '核心', '核心资源'].includes(rawResCompact)
            ? 'CORE'
            : rawResUpper === 'FLOAT' || ['FLOAT浮动', '浮动', '浮动资源', '弹性', '弹性资源'].includes(rawResCompact)
              ? 'FLOAT'
              : '';
        const homeBusiness = (cols[5] || '').trim();
        const rawThreshold =
          thresholdIdx >= 0 && cols[thresholdIdx] !== undefined && cols[thresholdIdx] !== ''
            ? Number(cols[thresholdIdx])
            : 0.3;
        const rateRaw = rateIdx >= 0 && cols[rateIdx] !== undefined ? cols[rateIdx].trim() : '';
        const rateInput = rateRaw !== '' ? Number(rateRaw) : null;

        const status = statusIdx >= 0 && validStatuses.has(cols[statusIdx]) ? cols[statusIdx] : '在岗';
        const hireDate =
          (hireDateIdx >= 0 ? normalizeImportDate(cols[hireDateIdx] || '') : '') || today;
        const contact = contactIdx >= 0 ? (cols[contactIdx] || '').trim() : '';
        const notes = notesIdx >= 0 ? (cols[notesIdx] || '').trim() : '';

        if (!rawCode.trim()) {
          errors.push(`第 ${i + 1} 行：工程师工号为必填项`);
          continue;
        }
        if (/\s/.test(rawCode.trim())) {
          errors.push(`第 ${i + 1} 行：工程师工号「${rawCode}」不可包含空白字符`);
          continue;
        }
        if (!name || !jobRole || !rawLevel || !resourceType) {
          errors.push(`第 ${i + 1} 行：姓名、主岗位、职级、资源类型(CORE/FLOAT)为必填`);
          continue;
        }
        if (!validRoles.has(jobRole)) {
          errors.push(`第 ${i + 1} 行：主岗位「${jobRole}」无效`);
          continue;
        }
        if (!expLevel) {
          errors.push(`第 ${i + 1} 行：职级「${rawLevel}」无效（应为：助理工程师/工程师/高级工程师/资深工程师）`);
          continue;
        }
        if (resourceType === 'CORE' && !homeBusiness) {
          errors.push(`第 ${i + 1} 行：Core 核心资源必须填写归属业务线`);
          continue;
        }
        if (!Number.isFinite(rawThreshold) || rawThreshold < 0 || rawThreshold > 1) {
          errors.push(`第 ${i + 1} 行：跨业务预警阈值必须在 0 ~ 1 之间`);
          continue;
        }
        if (rateInput !== null && (!Number.isFinite(rateInput) || rateInput <= 0)) {
          errors.push(`第 ${i + 1} 行：标准单价必须为大于 0 的数字`);
          continue;
        }
        if (!isValidIsoDate(hireDate)) {
          errors.push(`第 ${i + 1} 行：入职日期「${hireDate}」格式无效`);
          continue;
        }
        if (rawCode) {
          const codeKey = rawCode.trim().toLowerCase();
          if (seenCodes.has(codeKey)) {
            errors.push(`第 ${i + 1} 行：工程师编号「${rawCode}」在 CSV 中重复`);
            continue;
          }
          seenCodes.add(codeKey);
        }

        const bench = getLevelBenchmark(expLevel);
        const finalRate = bench.benchmarkRate;
        const threshold = rawThreshold;

        const wecomMatch = matchWecomMember(wecomDir, { empNo: rawCode, name });
        let resolvedWecomCode = '';
        if (!rawCode && wecomMatch?.member.empNo) {
          const dupEmp = db
            .prepare(`SELECT id FROM engineers WHERE LOWER(engineer_code) = LOWER(?)`)
            .get(wecomMatch.member.empNo);
          if (!dupEmp) resolvedWecomCode = wecomMatch.member.empNo;
        }

        const existing = rawCode
          ? (db
              .prepare(
                `SELECT id, engineer_code, name, status, core_warning_threshold, skill_tags, hire_date, contact, notes
                 FROM engineers WHERE LOWER(engineer_code) = LOWER(?)`
              )
              .get(rawCode) as Record<string, any> | undefined)
          : undefined;

        if (existing && req.user!.role === 'pm') {
          errors.push(`第 ${i + 1} 行：编号「${existing.engineer_code}」已存在，项目经理仅可新增工程师档案，无权覆盖修改已有档案`);
          continue;
        }
        let linkedCsvUsers: { id: number; role: string; display_name: string }[] = [];
        if (existing && name !== String(existing.name || '').trim()) {
          linkedCsvUsers = db
            .prepare(`SELECT id, role, display_name FROM users WHERE engineer_id = ?`)
            .all(existing.id) as { id: number; role: string; display_name: string }[];
          if (req.user!.role !== 'admin' && linkedCsvUsers.some((u) => u.role !== 'engineer')) {
            errors.push(
              `第 ${i + 1} 行：权限不足：工程师「${existing.name}」绑定了管理角色账号，修改姓名请联系系统管理员`
            );
            continue;
          }
        }

        // 仅在全部行级校验与权限校验通过后，再创建/绑定标签与标签组，防止失败行污染标签库
        const skillTags: string[] = [];
        const seenEngTags = new Set<string>();
        const registerImportTag = (groupName: string, rawTagName: string, preferExistingGroup: boolean) => {
          const cleanName = rawTagName.trim();
          if (!cleanName || cleanName.length > 30) return;
          const dupTag = db
            .prepare(`SELECT id, name FROM engineer_tags WHERE LOWER(name) = LOWER(?)`)
            .get(cleanName) as { id: number; name: string } | undefined;
          const canonicalName = dupTag ? dupTag.name : cleanName;
          if (!dupTag) {
            const targetGrpName = preferExistingGroup ? groupName : (groupName || '未分组');
            const grp = resolveOrCreateTagGroup(targetGrpName);
            const maxTagOrder = (
              db.prepare(`SELECT COALESCE(MAX(sort_order), 0) as m FROM engineer_tags`).get() as { m: number }
            ).m;
            db.prepare(
              `INSERT OR IGNORE INTO engineer_tags (group_id, category, name, sort_order, is_active) VALUES (?, ?, ?, ?, 1)`
            ).run(grp.id, grp.name, canonicalName, maxTagOrder + 1);
          }
          if (!seenEngTags.has(canonicalName)) {
            seenEngTags.add(canonicalName);
            skillTags.push(canonicalName);
          }
        };

        if (dynamicTagCols.length > 0) {
          for (const dc of dynamicTagCols) {
            const cell = cols[dc.idx] || '';
            const items = cell.split(/[;；,、]/).map((s) => s.trim()).filter(Boolean);
            for (const item of items) {
              registerImportTag(dc.groupName, item, true);
            }
          }
        } else if (singleTagIdx >= 0) {
          const parsedTagEntries = (cols[singleTagIdx] || '')
            .split(/[;；,、]/)
            .map((s) => s.trim())
            .filter(Boolean);
          for (const entry of parsedTagEntries) {
            const colonMatch = entry.match(/^([^:：]{1,30})[:：](.{1,30})$/);
            if (colonMatch) {
              registerImportTag(colonMatch[1].trim(), colonMatch[2].trim(), true);
            } else {
              registerImportTag('未分组', entry, false);
            }
          }
        }

        let targetEngId: number;
        let finalCode: string;

        if (existing) {
          if (resourceType === 'CORE' && homeBusiness) {
            db.prepare(
              `INSERT OR IGNORE INTO business_lines (name, description, is_active, sort_order) VALUES (?, '导入自动补充', 1, 99)`
            ).run(homeBusiness);
          }
          const nextUpdateStatus =
            statusIdx >= 0 && validStatuses.has(cols[statusIdx]) ? cols[statusIdx] : existing.status;
          const hasThresholdCell = thresholdIdx >= 0 && cols[thresholdIdx] !== undefined && cols[thresholdIdx].trim() !== '';
          const nextThreshold = hasThresholdCell ? (Number.isNaN(threshold) ? 0.3 : threshold) : Number(existing.core_warning_threshold ?? 0.3);
          const hasTagCols = dynamicTagCols.length > 0 || singleTagIdx >= 0;
          const nextSkillTags =
            hasTagCols && skillTags.length > 0 ? JSON.stringify(skillTags) : String(existing.skill_tags || '[]');
          const nextHireDate = hireDateIdx >= 0 && (cols[hireDateIdx] || '').trim() ? hireDate : String(existing.hire_date || today);
          const nextContact = contactIdx >= 0 && (cols[contactIdx] || '').trim() ? contact : String(existing.contact || '');
          const nextNotes = notesIdx >= 0 && (cols[notesIdx] || '').trim() ? notes : String(existing.notes || '');
          db.prepare(
            `UPDATE engineers
             SET name = ?, job_role = ?, exp_level = ?, resource_type = ?, home_business = ?,
                 core_warning_threshold = ?, skill_tags = ?, standard_rate = ?, status = ?,
                 hire_date = ?, contact = ?, notes = ?
             WHERE id = ?`
          ).run(
            name,
            jobRole,
            expLevel,
            resourceType,
            resourceType === 'CORE' ? homeBusiness : '',
            nextThreshold,
            nextSkillTags,
            finalRate,
            nextUpdateStatus,
            nextHireDate,
            nextContact,
            nextNotes,
            existing.id
          );
          if (name !== String(existing.name || '').trim()) {
            db.prepare(`UPDATE users SET display_name = ? WHERE engineer_id = ?`).run(name, existing.id);
            for (const lu of linkedCsvUsers) {
              db.prepare(`UPDATE projects SET pm_name = ? WHERE pm_user_id = ?`).run(name, lu.id);
              if (lu.display_name && lu.display_name !== name) {
                db.prepare(
                  `UPDATE master_plan_scenarios SET created_by = ?
                   WHERE created_by_user_id = ? OR (created_by_user_id IS NULL AND created_by = ?)`
                ).run(name, lu.id, lu.display_name);
              }
            }
          }
          targetEngId = existing.id;
          finalCode = existing.engineer_code;
          updated++;
        } else {
          if (resourceType === 'CORE' && homeBusiness) {
            db.prepare(
              `INSERT OR IGNORE INTO business_lines (name, description, is_active, sort_order) VALUES (?, '导入自动补充', 1, 99)`
            ).run(homeBusiness);
          }
          finalCode = rawCode || resolvedWecomCode || nextCode('ENG', 'engineers', 'engineer_code');
          const ins = db
            .prepare(
              `INSERT INTO engineers
                (engineer_code, name, job_role, exp_level, resource_type, home_business, core_warning_threshold,
                 skill_tags, standard_rate, status, hire_date, contact, notes)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              finalCode,
              name,
              jobRole,
              expLevel,
              resourceType,
              resourceType === 'CORE' ? homeBusiness : '',
              Number.isNaN(threshold) ? 0.3 : threshold,
              JSON.stringify(skillTags),
              finalRate,
              status,
              hireDate,
              contact,
              notes
            );
          targetEngId = Number(ins.lastInsertRowid);
          inserted++;
        }

        let boundWecomUid = '';
        if (wecomMatch) {
          const taken = db
            .prepare(`SELECT id FROM users WHERE LOWER(wecom_userid) = LOWER(?)`)
            .get(wecomMatch.member.userid);
          if (!taken) boundWecomUid = wecomMatch.member.userid;
        } else if (wecomDir?.ready && wecomUnmatchedNames.length < 20) {
          wecomUnmatchedNames.push(name);
        }
        const deptPathVal =
          (wecomMatch?.deptPath || '') ||
          (resourceType === 'CORE' ? homeBusiness : '弹性资源池');
        const deptIdsJsonVal = wecomMatch ? JSON.stringify(wecomMatch.deptIds || []) : '[]';

        const hasUser = db
          .prepare(`SELECT id, role, wecom_userid FROM users WHERE engineer_id = ? AND is_active = 1 ORDER BY id DESC LIMIT 1`)
          .get(targetEngId) as { id: number; role: string; wecom_userid: string | null } | undefined;
        const engActiveNow = Number(
          (db.prepare(`SELECT is_active FROM engineers WHERE id = ?`).get(targetEngId) as { is_active?: number } | undefined)?.is_active ?? 1
        );

        if (autoCreateAccount && !hasUser && engActiveNow === 1) {
          let uname = finalCode.toLowerCase().replace(/[^a-z0-9_-]/g, '');
          if (!uname) uname = `eng_${targetEngId}`;
          let suffix = 1;
          let candidate = uname;
          while (db.prepare(`SELECT id FROM users WHERE LOWER(username) = LOWER(?)`).get(candidate)) {
            candidate = `${uname}_${suffix++}`;
          }
          db.prepare(
            `INSERT INTO users (username, password_hash, display_name, role, engineer_id, department, is_active, wecom_userid, wecom_bound_at, wecom_dept_ids)
             VALUES (?, ?, ?, 'engineer', ?, ?, 1, ?, ?, ?)`
          ).run(
            candidate,
            hashPassword(DEFAULT_INITIAL_PASSWORD),
            name,
            targetEngId,
            deptPathVal,
            boundWecomUid || null,
            boundWecomUid ? nowStr : '',
            deptIdsJsonVal
          );
          accountsCreated++;
          if (boundWecomUid) wecomBoundCount++;
        } else if (
          hasUser &&
          boundWecomUid &&
          (!hasUser.wecom_userid || !hasUser.wecom_userid.trim()) &&
          hasUser.role !== 'admin' &&
          (req.user!.role === 'admin' || hasUser.role === 'engineer')
        ) {
          db.prepare(
            `UPDATE users
             SET wecom_userid = ?,
                 wecom_bound_at = ?,
                 wecom_dept_ids = ?,
                 department = CASE WHEN TRIM(?) != '' THEN ? ELSE department END
             WHERE id = ?`
          ).run(boundWecomUid, nowStr, deptIdsJsonVal, wecomMatch?.deptPath || '', wecomMatch?.deptPath || '', hasUser.id);
          wecomBoundCount++;
        }
      }
      db.exec('COMMIT');
    } catch (err: any) {
      db.exec('ROLLBACK');
      res.status(400).json({ error: err?.message || '导入失败' });
      return;
    }

    writeAuditLog({
      module: '工程师档案',
      action: '批量导入工程师档案',
      targetCode: `INS:${inserted}/UPD:${updated}`,
      detail: `CSV 批量导入工程师档案：新增 ${inserted} 人、更新 ${updated} 人、自动开户 ${accountsCreated} 个、自动绑企微 ${wecomBoundCount} 人`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });

    res.json({ inserted, updated, accountsCreated, wecomBoundCount, skippedExamples, wecomUnmatchedNames, errors });
  }
);

// ==================== 9. 业务线字典管理 ====================
authAndMasterRouter.get('/business-lines', requireAuth, (req, res) => {
  const activeOnly = req.query.activeOnly === '1';
  const rows = db
    .prepare(
      `SELECT * FROM business_lines ${activeOnly ? 'WHERE is_active = 1' : ''} ORDER BY sort_order ASC, id ASC`
    )
    .all();
  res.json({ businessLines: rows });
});

authAndMasterRouter.post(
  '/business-lines',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm'),
  (req, res) => {
    const name = String(req.body?.name || '').trim();
    const description = String(req.body?.description || '').trim();
    if (!name) {
      res.status(400).json({ error: '请填写业务线名称' });
      return;
    }
    try {
      const maxOrder = (
        db.prepare(`SELECT COALESCE(MAX(sort_order), 0) as m FROM business_lines`).get() as { m: number }
      ).m;
      const r = db
        .prepare(
          `INSERT INTO business_lines (name, description, is_active, sort_order) VALUES (?, ?, 1, ?)`
        )
        .run(name, description, maxOrder + 1);
      writeAuditLog({
        module: '业务线字典',
        action: '新增业务线',
        targetCode: name,
        detail: `新增业务线：${name}`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      res.status(201).json({ id: Number(r.lastInsertRowid), name });
    } catch {
      res.status(400).json({ error: `业务线「${name}」已存在` });
    }
  }
);

authAndMasterRouter.patch(
  '/business-lines/:id',
  requireAuth,
  requireRoles('admin', 'dispatcher'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(`SELECT * FROM business_lines WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '业务线不存在' });
      return;
    }
    const { name, description, isActive, sortOrder } = req.body || {};
    const nextName = name !== undefined ? String(name).trim() : existing.name;
    if (!nextName) {
      res.status(400).json({ error: '业务线名称不能为空' });
      return;
    }
    try {
      db.exec('BEGIN');
      db.prepare(
        `UPDATE business_lines SET name = ?, description = ?, is_active = ?, sort_order = ? WHERE id = ?`
      ).run(
        nextName,
        description !== undefined ? String(description) : existing.description,
        isActive !== undefined ? (isActive ? 1 : 0) : existing.is_active,
        sortOrder !== undefined ? parseSafeInt(sortOrder, Number(existing.sort_order || 0), 0, 99999) : existing.sort_order,
        id
      );
      if (nextName !== existing.name) {
        db.prepare(`UPDATE projects SET customer_business = ? WHERE customer_business = ?`).run(
          nextName,
          existing.name
        );
        db.prepare(`UPDATE engineers SET home_business = ? WHERE home_business = ?`).run(
          nextName,
          existing.name
        );
        db.prepare(`UPDATE borrow_requests SET from_business = ? WHERE from_business = ?`).run(
          nextName,
          existing.name
        );
      }
      writeAuditLog({
        module: '业务线字典',
        action: '更新业务线',
        targetCode: nextName,
        detail: `更新业务线 ${nextName}（启用状态=${isActive !== undefined ? (isActive ? 1 : 0) : existing.is_active}${nextName !== existing.name ? `，原名「${existing.name}」已级联同步至项目与工程师档案` : ''}）`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      db.exec('COMMIT');
      res.json({ ok: true });
    } catch {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: `业务线名称「${nextName}」重复` });
    }
  }
);

authAndMasterRouter.delete(
  '/business-lines/:id',
  requireAuth,
  requireRoles('admin', 'dispatcher'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(`SELECT * FROM business_lines WHERE id = ?`)
      .get(id) as Record<string, any> | undefined;
    if (!existing) {
      res.status(404).json({ error: '业务线不存在' });
      return;
    }
    const usedProj = (
      db.prepare(`SELECT COUNT(*) as cnt FROM projects WHERE customer_business = ?`).get(existing.name) as { cnt: number }
    ).cnt;
    const usedEng = (
      db.prepare(`SELECT COUNT(*) as cnt FROM engineers WHERE home_business = ?`).get(existing.name) as { cnt: number }
    ).cnt;
    const usedBorrow = (
      db.prepare(`SELECT COUNT(*) as cnt FROM borrow_requests WHERE from_business = ?`).get(existing.name) as { cnt: number }
    ).cnt;
    if (usedProj > 0 || usedEng > 0 || usedBorrow > 0) {
      res.status(400).json({
        error: `业务线「${existing.name}」已被 ${usedProj} 个项目 / ${usedEng} 名工程师 / ${usedBorrow} 条借用单引用，禁止删除，请改用「停用」`,
      });
      return;
    }
    db.prepare(`DELETE FROM business_lines WHERE id = ?`).run(id);
    writeAuditLog({
      module: '业务线字典',
      action: '删除业务线',
      targetCode: existing.name,
      detail: `删除未被引用的业务线 ${existing.name}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

// ==================== 9b. 工程师自定义标签组与标签库管理 ====================
function computeTagUsageMap(): Map<string, number> {
  const usage = new Map<string, number>();
  const rows = db.prepare(`SELECT skill_tags FROM engineers`).all() as { skill_tags: string | null }[];
  for (const r of rows) {
    const tags = safeParseJsonArray(r.skill_tags);
    const seenInEng = new Set<string>();
    for (const raw of tags) {
      const t = String(raw || '').trim();
      if (!t || seenInEng.has(t)) continue;
      seenInEng.add(t);
      usage.set(t, (usage.get(t) || 0) + 1);
    }
  }
  return usage;
}

function resolveOrCreateTagGroup(groupName: string): { id: number; name: string } {
  const cleanName = String(groupName || '').trim();
  const existing = db
    .prepare(`SELECT id, name FROM engineer_tag_groups WHERE LOWER(name) = LOWER(?)`)
    .get(cleanName) as { id: number; name: string } | undefined;
  if (existing) return existing;
  const maxOrder = (
    db.prepare(`SELECT COALESCE(MAX(sort_order), 0) as m FROM engineer_tag_groups`).get() as { m: number }
  ).m;
  const r = db
    .prepare(`INSERT INTO engineer_tag_groups (name, sort_order) VALUES (?, ?)`)
    .run(cleanName, maxOrder + 1);
  return { id: Number(r.lastInsertRowid), name: cleanName };
}

authAndMasterRouter.get('/engineer-tags', requireAuth, (req, res) => {
  const activeOnly = req.query.activeOnly === '1';
  const groupRows = db
    .prepare(
      `SELECT id, name, sort_order, created_at
       FROM engineer_tag_groups
       ORDER BY sort_order ASC, id ASC`
    )
    .all() as { id: number; name: string; sort_order: number; created_at: string }[];

  const tagRows = db
    .prepare(
      `SELECT t.id, t.group_id, COALESCE(g.name, t.category) as category, t.name, t.sort_order, t.is_active, t.created_at
       FROM engineer_tags t
       LEFT JOIN engineer_tag_groups g ON g.id = t.group_id
       ${activeOnly ? 'WHERE t.is_active = 1' : ''}
       ORDER BY t.sort_order ASC, t.id ASC`
    )
    .all() as {
      id: number;
      group_id: number | null;
      category: string;
      name: string;
      sort_order: number;
      is_active: number;
      created_at: string;
    }[];

  const usageMap = computeTagUsageMap();
  const tags = tagRows.map((r) => ({
    ...r,
    inUseCount: usageMap.get(r.name) || 0,
  }));

  const tagsByGroupId = new Map<number, typeof tags>();
  for (const t of tags) {
    if (t.group_id != null) {
      if (!tagsByGroupId.has(t.group_id)) tagsByGroupId.set(t.group_id, []);
      tagsByGroupId.get(t.group_id)!.push(t);
    }
  }

  const groups = groupRows.map((g) => ({
    ...g,
    tags: tagsByGroupId.get(g.id) || [],
  }));
  const categories = groupRows.map((g) => g.name);
  res.json({ groups, tags, categories });
});

authAndMasterRouter.post(
  '/engineer-tag-groups',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'hr'),
  (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name || name.length > 30) {
      res.status(400).json({ error: '标签组名称不能为空且不超过 30 个字符' });
      return;
    }
    const dup = db
      .prepare(`SELECT id, name FROM engineer_tag_groups WHERE LOWER(name) = LOWER(?)`)
      .get(name) as { id: number; name: string } | undefined;
    if (dup) {
      res.status(400).json({ error: `标签组「${dup.name}」已存在` });
      return;
    }
    const maxOrder = (
      db.prepare(`SELECT COALESCE(MAX(sort_order), 0) as m FROM engineer_tag_groups`).get() as { m: number }
    ).m;
    const r = db
      .prepare(`INSERT INTO engineer_tag_groups (name, sort_order) VALUES (?, ?)`)
      .run(name, maxOrder + 1);
    writeAuditLog({
      module: '标签库',
      action: '新增标签组',
      targetCode: name,
      detail: `新增工程师技能标签组：${name}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.status(201).json({ id: Number(r.lastInsertRowid), name });
  }
);

authAndMasterRouter.patch(
  '/engineer-tag-groups/:id',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'hr'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(`SELECT id, name, sort_order FROM engineer_tag_groups WHERE id = ?`)
      .get(id) as { id: number; name: string; sort_order: number } | undefined;
    if (!existing) {
      res.status(404).json({ error: '标签组不存在' });
      return;
    }
    const nextName =
      req.body?.name !== undefined ? String(req.body.name || '').trim() : existing.name;
    if (!nextName || nextName.length > 30) {
      res.status(400).json({ error: '标签组名称不能为空且不超过 30 个字符' });
      return;
    }
    const dup = db
      .prepare(`SELECT id FROM engineer_tag_groups WHERE LOWER(name) = LOWER(?) AND id != ?`)
      .get(nextName, id);
    if (dup) {
      res.status(400).json({ error: `标签组「${nextName}」已存在` });
      return;
    }
    const nextOrder =
      req.body?.sortOrder !== undefined
        ? parseSafeInt(req.body.sortOrder, Number(existing.sort_order || 0), 0, 99999)
        : existing.sort_order;

    db.exec('BEGIN');
    try {
      db.prepare(`UPDATE engineer_tag_groups SET name = ?, sort_order = ? WHERE id = ?`).run(
        nextName,
        nextOrder,
        id
      );
      db.prepare(`UPDATE engineer_tags SET category = ? WHERE group_id = ?`).run(nextName, id);
      writeAuditLog({
        module: '标签库',
        action: '更新标签组',
        targetCode: nextName,
        detail: `更新标签组：${existing.name} -> ${nextName}`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      db.exec('COMMIT');
      res.json({ ok: true, id, name: nextName });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '更新标签组失败' });
    }
  }
);

authAndMasterRouter.delete(
  '/engineer-tag-groups/:id',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'hr'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(`SELECT id, name FROM engineer_tag_groups WHERE id = ?`)
      .get(id) as { id: number; name: string } | undefined;
    if (!existing) {
      res.status(404).json({ error: '标签组不存在' });
      return;
    }
    const childTags = db
      .prepare(`SELECT id, name FROM engineer_tags WHERE group_id = ?`)
      .all(id) as { id: number; name: string }[];
    const usageMap = computeTagUsageMap();
    const usedNames = childTags.filter((t) => (usageMap.get(t.name) || 0) > 0).map((t) => t.name);
    if (usedNames.length > 0) {
      res.status(400).json({
        error: `标签组「${existing.name}」下的标签（${usedNames.join('、')}）正在被工程师使用，请先取消勾选或移出后再删组`,
      });
      return;
    }
    db.prepare(`DELETE FROM engineer_tag_groups WHERE id = ?`).run(id);
    writeAuditLog({
      module: '标签库',
      action: '删除标签组',
      targetCode: existing.name,
      detail: `删除标签组 ${existing.name}（含 ${childTags.length} 个未引用子标签）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

authAndMasterRouter.post(
  '/engineer-tags',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'hr'),
  (req, res) => {
    const rawGroupId = req.body?.groupId !== undefined ? Number(req.body.groupId) : null;
    const rawCategory = String(req.body?.category || '').trim();
    const name = String(req.body?.name || '').trim();
    if (!name || name.length > 30) {
      res.status(400).json({ error: '标签名称不能为空且不超过 30 个字符' });
      return;
    }

    let specifiedGroup: { id: number; name: string } | undefined;
    if (rawGroupId && Number.isFinite(rawGroupId)) {
      specifiedGroup = db
        .prepare(`SELECT id, name FROM engineer_tag_groups WHERE id = ?`)
        .get(rawGroupId) as { id: number; name: string } | undefined;
      if (!specifiedGroup) {
        res.status(404).json({ error: '指定的标签组不存在' });
        return;
      }
    } else {
      if (!rawCategory || rawCategory.length > 30) {
        res.status(400).json({ error: '请选择或填写标签组名称（不超过 30 个字符）' });
        return;
      }
    }

    const dup = db
      .prepare(`SELECT id, category, name FROM engineer_tags WHERE LOWER(name) = LOWER(?)`)
      .get(name) as { id: number; category: string; name: string } | undefined;
    if (dup) {
      res.status(400).json({ error: `标签「${dup.name}」已存在于标签组「${dup.category}」中` });
      return;
    }

    const { createdId, targetGroup } = runInTx(() => {
      const grp = specifiedGroup || resolveOrCreateTagGroup(rawCategory);
      const maxOrder = (
        db.prepare(`SELECT COALESCE(MAX(sort_order), 0) as m FROM engineer_tags`).get() as { m: number }
      ).m;
      const r = db
        .prepare(
          `INSERT INTO engineer_tags (group_id, category, name, sort_order, is_active) VALUES (?, ?, ?, ?, 1)`
        )
        .run(grp.id, grp.name, name, maxOrder + 1);
      return { createdId: Number(r.lastInsertRowid), targetGroup: grp };
    });
    writeAuditLog({
      module: '标签库',
      action: '新增标签',
      targetCode: name,
      detail: `新增工程师技能标签：${targetGroup.name} / ${name}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.status(201).json({
      id: createdId,
      groupId: targetGroup.id,
      category: targetGroup.name,
      name,
    });
  }
);

authAndMasterRouter.patch(
  '/engineer-tags/:id',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'hr'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(`SELECT * FROM engineer_tags WHERE id = ?`)
      .get(id) as
      | { id: number; group_id: number | null; category: string; name: string; sort_order: number; is_active: number }
      | undefined;
    if (!existing) {
      res.status(404).json({ error: '标签不存在' });
      return;
    }

    let nextGroupId = existing.group_id;
    let nextCategory = existing.category;
    let pendingCategoryCreate = '';
    if (req.body?.groupId !== undefined && Number(req.body.groupId) > 0) {
      const targetGrp = db
        .prepare(`SELECT id, name FROM engineer_tag_groups WHERE id = ?`)
        .get(Number(req.body.groupId)) as { id: number; name: string } | undefined;
      if (!targetGrp) {
        res.status(404).json({ error: '目标标签组不存在' });
        return;
      }
      nextGroupId = targetGrp.id;
      nextCategory = targetGrp.name;
    } else if (req.body?.category !== undefined) {
      const cleanCat = String(req.body.category || '').trim();
      if (!cleanCat || cleanCat.length > 30) {
        res.status(400).json({ error: '标签组名称不能为空且不超过 30 个字符' });
        return;
      }
      pendingCategoryCreate = cleanCat;
    }

    const nextName =
      req.body?.name !== undefined ? String(req.body.name || '').trim() : existing.name;
    if (!nextName || nextName.length > 30) {
      res.status(400).json({ error: '标签名称不能为空且不超过 30 个字符' });
      return;
    }
    const dup = db
      .prepare(`SELECT id FROM engineer_tags WHERE LOWER(name) = LOWER(?) AND id != ?`)
      .get(nextName, id);
    if (dup) {
      res.status(400).json({ error: `标签名称「${nextName}」已存在` });
      return;
    }
    const nextActive =
      req.body?.isActive !== undefined ? (req.body.isActive ? 1 : 0) : existing.is_active;
    const nextOrder =
      req.body?.sortOrder !== undefined
        ? parseSafeInt(req.body.sortOrder, Number(existing.sort_order || 0), 0, 99999)
        : existing.sort_order;

    db.exec('BEGIN');
    try {
      if (pendingCategoryCreate) {
        const grp = resolveOrCreateTagGroup(pendingCategoryCreate);
        nextGroupId = grp.id;
        nextCategory = grp.name;
      }
      db.prepare(
        `UPDATE engineer_tags SET group_id = ?, category = ?, name = ?, is_active = ?, sort_order = ? WHERE id = ?`
      ).run(nextGroupId, nextCategory, nextName, nextActive, nextOrder, id);

      if (nextName !== existing.name) {
        const engRows = db
          .prepare(`SELECT id, skill_tags FROM engineers`)
          .all() as { id: number; skill_tags: string | null }[];
        const updEng = db.prepare(`UPDATE engineers SET skill_tags = ? WHERE id = ?`);
        for (const er of engRows) {
          const tags = safeParseJsonArray(er.skill_tags);
          if (!tags.includes(existing.name)) continue;
          const replaced = Array.from(
            new Set(tags.map((t) => (t === existing.name ? nextName : t)).filter(Boolean))
          );
          updEng.run(JSON.stringify(replaced), er.id);
        }
      }

      writeAuditLog({
        module: '标签库',
        action: '更新标签',
        targetCode: nextName,
        detail: `更新标签 ${nextCategory} / ${nextName}${nextName !== existing.name ? `（原名「${existing.name}」已级联同步至工程师档案）` : ''}`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      db.exec('COMMIT');
      res.json({ ok: true, id, groupId: nextGroupId, category: nextCategory, name: nextName });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '更新标签失败' });
    }
  }
);

authAndMasterRouter.delete(
  '/engineer-tags/:id',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'hr'),
  (req, res) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare(`SELECT * FROM engineer_tags WHERE id = ?`)
      .get(id) as { id: number; category: string; name: string } | undefined;
    if (!existing) {
      res.status(404).json({ error: '标签不存在' });
      return;
    }
    const usageMap = computeTagUsageMap();
    const usedCnt = usageMap.get(existing.name) || 0;
    if (usedCnt > 0) {
      res.status(400).json({
        error: `标签「${existing.name}」当前已被 ${usedCnt} 名工程师使用，请先在档案中取消勾选或使用改名`,
      });
      return;
    }
    db.prepare(`DELETE FROM engineer_tags WHERE id = ?`).run(id);
    writeAuditLog({
      module: '标签库',
      action: '删除标签',
      targetCode: existing.name,
      detail: `删除未被引用的技能标签 ${existing.category} / ${existing.name}`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);

// ==================== 10. 全局默认阶段模板管理 ====================
authAndMasterRouter.get('/stage-templates', requireAuth, (_req, res) => {
  const rows = db
    .prepare(`SELECT * FROM stage_templates ORDER BY project_category ASC, stage_order ASC`)
    .all() as Record<string, any>[];

  const catNames = getValidProjectCategories();
  const stageCounts = new Map<string, number>();
  for (const r of rows) {
    const c = String(r.project_category || '');
    stageCounts.set(c, (stageCounts.get(c) || 0) + 1);
  }
  const projCounts = new Map<string, number>();
  for (const r of db
    .prepare(`SELECT project_category, COUNT(*) as cnt FROM projects GROUP BY project_category`)
    .all() as { project_category: string; cnt: number }[]) {
    projCounts.set(r.project_category, Number(r.cnt || 0));
  }
  const tplSetCounts = new Map<string, number>();
  for (const r of db
    .prepare(`SELECT default_project_category, COUNT(*) as cnt FROM template_sets GROUP BY default_project_category`)
    .all() as { default_project_category: string; cnt: number }[]) {
    tplSetCounts.set(r.default_project_category, Number(r.cnt || 0));
  }

  const categories = catNames.map((name) => ({
    name,
    stageCount: stageCounts.get(name) || 0,
    projectCount: projCounts.get(name) || 0,
    templateSetCount: tplSetCounts.get(name) || 0,
    isBuiltin: (PROJECT_CATEGORIES as readonly string[]).includes(name),
  }));

  res.json({ stageTemplates: rows, categories });
});

authAndMasterRouter.post(
  '/stage-templates/categories',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const name = String(req.body?.name || '').trim();
    const copyFrom = String(req.body?.copyFrom || '').trim();
    const rawStages = Array.isArray(req.body?.stages) ? req.body.stages : null;

    if (!name || name.length > 40) {
      res.status(400).json({ error: '阶段模板分类名称不能为空且不超过 40 个字符' });
      return;
    }
    if (getValidProjectCategories().includes(name)) {
      res.status(400).json({ error: `阶段模板分类「${name}」已存在` });
      return;
    }

    let cleaned: { stageName: string; notes: string }[] = [];
    if (copyFrom) {
      const srcRows = db
        .prepare(`SELECT stage_name, notes FROM stage_templates WHERE project_category = ? ORDER BY stage_order ASC`)
        .all(copyFrom) as { stage_name: string; notes: string }[];
      if (srcRows.length > 0) {
        cleaned = srcRows.map((r) => ({ stageName: r.stage_name, notes: r.notes || '' }));
      } else if (STAGE_CHAINS[copyFrom]) {
        cleaned = STAGE_CHAINS[copyFrom].map((stageName) => ({ stageName, notes: '复制默认模板' }));
      } else {
        res.status(400).json({ error: `来源分类「${copyFrom}」不存在或无阶段数据` });
        return;
      }
    } else if (rawStages && rawStages.length > 0) {
      cleaned = rawStages
        .map((s: any) => ({
          stageName: String(typeof s === 'string' ? s : s?.stageName || '').trim(),
          notes: String(typeof s === 'string' ? '' : s?.notes || '').trim(),
        }))
        .filter((s: { stageName: string }) => s.stageName.length > 0);
    } else {
      cleaned = [
        { stageName: '方案与立项', notes: '默认初始阶段' },
        { stageName: '设计与研发', notes: '默认初始阶段' },
        { stageName: '调试与验证', notes: '默认初始阶段' },
        { stageName: '验收与归档', notes: '默认初始阶段' },
      ];
    }

    if (cleaned.length === 0) {
      res.status(400).json({ error: '至少需要 1 个有效阶段' });
      return;
    }
    const uniqueNames = new Set(cleaned.map((s) => s.stageName));
    if (uniqueNames.size !== cleaned.length) {
      res.status(400).json({ error: '同一分类下阶段名称不可重复' });
      return;
    }

    db.exec('BEGIN');
    try {
      const stmt = db.prepare(
        `INSERT INTO stage_templates (project_category, stage_order, stage_name, notes) VALUES (?, ?, ?, ?)`
      );
      cleaned.forEach((s, idx) => {
        stmt.run(name, idx + 1, s.stageName, s.notes);
      });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    writeAuditLog({
      module: '阶段模板',
      action: '新增阶段模板分类',
      targetCode: name,
      detail: `新增阶段模板分类「${name}」（共 ${cleaned.length} 个阶段${copyFrom ? `，复制自 ${copyFrom}` : ''}）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.status(201).json({ ok: true, category: name, count: cleaned.length });
  }
);

authAndMasterRouter.put(
  '/stage-templates/:category',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const category = String(req.params.category || '').trim();
    if (!category || category.length > 40) {
      res.status(400).json({ error: '项目大类名称不能为空且不超过 40 个字符' });
      return;
    }
    const stages = Array.isArray(req.body?.stages) ? req.body.stages : [];
    const cleaned = stages
      .map((s: any) => ({
        stageName: String(s?.stageName || '').trim(),
        notes: String(s?.notes || '').trim(),
      }))
      .filter((s: { stageName: string }) => s.stageName.length > 0);
    if (cleaned.length === 0) {
      res.status(400).json({ error: '至少保留 1 个阶段' });
      return;
    }
    const uniqueNames = new Set(cleaned.map((s: { stageName: string }) => s.stageName));
    if (uniqueNames.size !== cleaned.length) {
      res.status(400).json({ error: '同一大类下阶段名称不可重复' });
      return;
    }

    db.exec('BEGIN');
    try {
      db.prepare(`DELETE FROM stage_templates WHERE project_category = ?`).run(category);
      const stmt = db.prepare(
        `INSERT INTO stage_templates (project_category, stage_order, stage_name, notes) VALUES (?, ?, ?, ?)`
      );
      cleaned.forEach((s: { stageName: string; notes: string }, idx: number) => {
        stmt.run(category, idx + 1, s.stageName, s.notes);
      });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    writeAuditLog({
      module: '阶段模板',
      action: '更新默认阶段模板',
      targetCode: category,
      detail: `更新「${category}」默认阶段模板（共 ${cleaned.length} 个阶段）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true, count: cleaned.length });
  }
);

authAndMasterRouter.patch(
  '/stage-templates/:category/rename',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const oldName = String(req.params.category || '').trim();
    const newName = String(req.body?.newName || '').trim();
    if ((PROJECT_CATEGORIES as readonly string[]).includes(oldName)) {
      res.status(400).json({ error: '内置项目大类不支持重命名' });
      return;
    }
    if (!newName || newName.length > 40) {
      res.status(400).json({ error: '新分类名称不能为空且不超过 40 个字符' });
      return;
    }
    const existingRows = db
      .prepare(`SELECT COUNT(*) as cnt FROM stage_templates WHERE project_category = ?`)
      .get(oldName) as { cnt: number };
    if (Number(existingRows.cnt || 0) === 0) {
      res.status(404).json({ error: `阶段模板分类「${oldName}」不存在` });
      return;
    }
    if (newName !== oldName && getValidProjectCategories().includes(newName)) {
      res.status(400).json({ error: `阶段模板分类「${newName}」已存在` });
      return;
    }

    db.exec('BEGIN');
    try {
      db.prepare(`UPDATE stage_templates SET project_category = ? WHERE project_category = ?`).run(newName, oldName);
      db.prepare(`UPDATE projects SET project_category = ? WHERE project_category = ?`).run(newName, oldName);
      db.prepare(`UPDATE template_sets SET default_project_category = ? WHERE default_project_category = ?`).run(newName, oldName);
      db.prepare(`UPDATE role_templates SET project_category = ? WHERE project_category = ?`).run(newName, oldName);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    writeAuditLog({
      module: '阶段模板',
      action: '重命名阶段模板分类',
      targetCode: newName,
      detail: `将阶段模板分类「${oldName}」重命名为「${newName}」（已同步关联项目与岗位模板）`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true, oldName, newName });
  }
);

authAndMasterRouter.delete(
  '/stage-templates/:category',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const category = String(req.params.category || '').trim();
    if ((PROJECT_CATEGORIES as readonly string[]).includes(category)) {
      res.status(400).json({ error: '系统内置默认阶段模板分类不可删除' });
      return;
    }
    const existingRows = db
      .prepare(`SELECT COUNT(*) as cnt FROM stage_templates WHERE project_category = ?`)
      .get(category) as { cnt: number };
    if (Number(existingRows.cnt || 0) === 0) {
      res.status(404).json({ error: `阶段模板分类「${category}」不存在` });
      return;
    }
    const projCnt = (
      db.prepare(`SELECT COUNT(*) as cnt FROM projects WHERE project_category = ?`).get(category) as { cnt: number }
    ).cnt;
    if (projCnt > 0) {
      res.status(400).json({ error: `该阶段模板分类下已有 ${projCnt} 个关联项目，不可删除` });
      return;
    }
    const setCnt = (
      db.prepare(`SELECT COUNT(*) as cnt FROM template_sets WHERE default_project_category = ?`).get(category) as { cnt: number }
    ).cnt;
    if (setCnt > 0) {
      res.status(400).json({ error: `该分类仍被 ${setCnt} 套岗位模板设为默认大类，请先调整岗位模板大类` });
      return;
    }

    db.prepare(`DELETE FROM stage_templates WHERE project_category = ?`).run(category);
    writeAuditLog({
      module: '阶段模板',
      action: '删除阶段模板分类',
      targetCode: category,
      detail: `删除自定义阶段模板分类「${category}」`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.json({ ok: true });
  }
);
