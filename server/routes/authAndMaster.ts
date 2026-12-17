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
import { escapeCsvCell, getLevelBenchmark, isValidIsoDate, nextCode } from '../helpers.js';
import {
  createBackupSnapshot,
  isSafeBackupFilename,
  listBackupSnapshots,
  resolveBackupFilePath,
} from '../backup.js';
import {
  calcStandardRate,
  DEFAULT_LEVEL_CONFIG,
  getDefaultStandardRate,
  getLocalDateStr,
  JOB_ROLES,
  PROJECT_CATEGORIES,
  getLocalDateTimeStr,
  normalizeExpLevel,
  type ExpLevel,
  type UserRole,
} from '../../src/shared/domain.js';

export const authAndMasterRouter = Router();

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
    detail: `${user.display_name} (${user.role}) 登录系统`,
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
    },
  });
});

authAndMasterRouter.post('/auth/change-password', requireAuth, (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  if (!oldPassword || !newPassword || String(newPassword).length < 6) {
    res.status(400).json({ error: '原密码不能为空，且新密码长度不少于 6 位' });
    return;
  }
  const user = db
    .prepare(`SELECT * FROM users WHERE id = ?`)
    .get(req.user!.userId) as Record<string, any> | undefined;
  if (!user || !verifyPassword(String(oldPassword), user.password_hash)) {
    res.status(400).json({ error: '原密码校验失败' });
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
    detail: `${user.display_name} 修改了登录密码`,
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
        `SELECT id, username, display_name, role, department
         FROM users
         WHERE is_active = 1 AND role IN ('pm', 'admin')
         ORDER BY CASE WHEN role = 'pm' THEN 0 ELSE 1 END, id ASC`
      )
      .all();
    res.json({ pms: rows });
  }
);

authAndMasterRouter.post(
  '/users',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const { username, password, displayName, role, engineerId, department, wecomUserid } =
      req.body || {};
    const cleanUsername = String(username || '').trim();
    const cleanDisplayName = String(displayName || '').trim();
    const cleanPassword = String(password || '');
    if (!cleanUsername || !cleanDisplayName || !cleanPassword.trim() || !role) {
      res.status(400).json({ error: '用户名、密码、姓名、角色为必填项' });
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
    const cleanWecom = wecomUserid !== undefined ? String(wecomUserid || '').trim() : '';
    if (cleanWecom) {
      const dupWx = db
        .prepare(`SELECT id, username FROM users WHERE LOWER(wecom_userid) = LOWER(?)`)
        .get(cleanWecom) as { id: number; username: string } | undefined;
      if (dupWx) {
        res.status(400).json({ error: `企业微信账号「${cleanWecom}」已被账号「${dupWx.username}」绑定` });
        return;
      }
    }
    db.exec('BEGIN');
    try {
      const result = db
        .prepare(
          `INSERT INTO users (username, password_hash, display_name, role, engineer_id, department, is_active, wecom_userid, wecom_bound_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .run(
          String(username).trim(),
          hashPassword(String(password)),
          String(displayName).trim(),
          role,
          engineerId || null,
          department || '',
          cleanWecom || null,
          cleanWecom ? getLocalDateTimeStr() : ''
        );
      if (engineerId) {
        db.prepare(`UPDATE engineers SET is_active = 1 WHERE id = ?`).run(Number(engineerId));
      }
      db.exec('COMMIT');
      writeAuditLog({
        module: '权限与账号',
        action: '新建账号',
        targetCode: String(username).trim(),
        detail: `创建账号 ${username}（姓名：${displayName}，角色：${role}）`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      res.status(201).json({ id: Number(result.lastInsertRowid) });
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
    if (nextActive === 1 && nextEngId) {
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
    db.exec('BEGIN');
    try {
      db.prepare(
        `UPDATE users
         SET display_name = ?, role = ?, engineer_id = ?, department = ?, is_active = ?, wecom_userid = ?, wecom_bound_at = ?
         WHERE id = ?`
      ).run(
        displayName ?? existing.display_name,
        nextRole,
        nextEngId,
        department ?? existing.department,
        nextActive,
        nextWecomId,
        nextWecomBoundAt,
        id
      );
      if (nextEngId) {
        db.prepare(`UPDATE engineers SET is_active = ? WHERE id = ?`).run(nextActive, nextEngId);
      } else if (existing.engineer_id && nextActive === 0) {
        db.prepare(`UPDATE engineers SET is_active = 0 WHERE id = ?`).run(existing.engineer_id);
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
    db.exec('BEGIN');
    try {
      for (const item of items) {
        const normLvl = normalizeExpLevel(item.exp_level);
        if (!normLvl) {
          throw new Error(`无效经验等级：${item.exp_level || ''}`);
        }
        stmt.run(
          normLvl,
          Number(item.benchmark_rate),
          Number(item.target_utilization)
        );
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
      detail: `更新了 ${items.length} 条岗位等级基准工价/目标利用率`,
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
    if (!PROJECT_CATEGORIES.includes(defaultProjectCategory as any)) {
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
      const r = db
        .prepare(
          `INSERT INTO template_sets (name, description, default_project_category, sort_order)
           VALUES (?, ?, ?, ?)`
        )
        .run(name, description, defaultProjectCategory, Number(maxSortRow?.m || 0) + 1);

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
    if (!PROJECT_CATEGORIES.includes(nextCat as any)) {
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
    const normLevel = normalizeExpLevel(expLevel);
    if (!normLevel) {
      res.status(400).json({ error: '经验等级必须为：助理工程师 / 工程师 / 高级工程师 / 资深工程师' });
      return;
    }
    const cleanCat = String(templateCategory).trim();
    const cleanStage = '全周期';
    const hcVal = standardHeadcount !== undefined ? Number(standardHeadcount) : 1;
    const hrVal = standardHours !== undefined ? Number(standardHours) : 0;
    if (!Number.isFinite(hcVal) || hcVal < 1) {
      res.status(400).json({ error: '标准人数必须为大于等于 1 的数字' });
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
      .get(cleanCat, String(jobRole).trim(), normLevel);
    if (dupRow) {
      res.status(400).json({ error: `模板「${cleanCat}」已存在 ${jobRole}-${normLevel}，请直接修改原行` });
      return;
    }
    const tplSet = db
      .prepare(`SELECT default_project_category FROM template_sets WHERE name = ?`)
      .get(cleanCat) as { default_project_category: string } | undefined;
    const resolvedProjCat = projectCategory || tplSet?.default_project_category || '技术研发类';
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
        String(jobRole).trim(),
        normLevel,
        hcVal,
        hrVal,
        notes || ''
      );
    writeAuditLog({
      module: '岗位模板库',
      action: '新增模板明细行',
      targetCode: cleanCat,
      detail: `模板「${cleanCat}」新增明细：${jobRole}-${normLevel} (${hcVal}人, ${hrVal}h)`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });
    res.status(201).json({ id: Number(r.lastInsertRowid) });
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
    if (!nextJobRole || !nextExpLevel) {
      res.status(400).json({ error: '岗位不能为空，且经验等级必须为：助理工程师 / 工程师 / 高级工程师 / 资深工程师' });
      return;
    }
    if (!Number.isFinite(hcVal) || hcVal < 1) {
      res.status(400).json({ error: '标准人数必须为大于等于 1 的数字' });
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
    db.prepare(`DELETE FROM role_templates WHERE id = ?`).run(Number(req.params.id));
    res.json({ ok: true });
  }
);

// ==================== 5. 工程师资源档案管理（含自动回写绩效与能力画像） ====================
authAndMasterRouter.get('/engineers', requireAuth, (req, res) => {
  const user = req.user!;
  // 严格 RBAC：工程师角色只返回本人完整档案（若查询 scope=team_basic 则仅返回基础姓名岗位供项目内展示）
  const scope = String(req.query.scope || 'full');

  if (user.role === 'engineer' && scope !== 'basic') {
    if (!user.engineerId) {
      res.json({ engineers: [] });
      return;
    }
    const eng = buildEnrichedEngineers(user.engineerId);
    res.json({ engineers: eng });
    return;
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

  const list = buildEnrichedEngineers();
  if (user.role === 'dispatcher') {
    res.json({
      engineers: list.map(({ recentThreeMonthProfit: _p, avgUtilization: _u, ...rest }) => rest),
    });
    return;
  }
  if (user.role === 'pm') {
    const pmEngIds = new Set<number>(
      (
        db
          .prepare(
            `SELECT DISTINCT pm.engineer_id
             FROM project_members pm
             JOIN projects p ON p.id = pm.project_id
             WHERE p.pm_user_id = ?`
          )
          .all(user.userId) as { engineer_id: number }[]
      ).map((r) => Number(r.engineer_id))
    );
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

    // 质量与投诉统计（自动回流能力档案）
    const qualityStat = db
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

    // D3 达成率、平均交付周期偏差 & 平均验收得分 (F18)
    const d3Stat = db
      .prepare(
        `SELECT
            COUNT(DISTINCT p.id) as finished_cnt,
            COUNT(DISTINCT CASE WHEN p.actual_accept_date != '' AND p.actual_accept_date <= p.plan_d3_date THEN p.id END) as on_time_cnt,
            AVG(p.accept_score) as avg_accept_score,
            AVG(CASE WHEN p.actual_accept_date != '' AND p.plan_d3_date != ''
                THEN julianday(p.actual_accept_date) - julianday(p.plan_d3_date) ELSE NULL END) as avg_dev_days
         FROM project_members pm
         JOIN projects p ON p.id = pm.project_id
         WHERE pm.engineer_id = ? AND COALESCE(p.is_presales, 0) = 0 AND p.actual_accept_date != ''`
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

    return {
      ...e,
      skill_tags: safeParseJsonArray(e.skill_tags),
      activeProjects: activeProjRows,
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
  const isPmMember =
    user.role === 'pm'
      ? Boolean(
          db
            .prepare(
              `SELECT 1 FROM project_members pm JOIN projects p ON p.id = pm.project_id
               WHERE pm.engineer_id = ? AND p.pm_user_id = ? LIMIT 1`
            )
            .get(id, user.userId)
        )
      : true;
  const engineerOut =
    user.role === 'dispatcher'
      ? (({ recentThreeMonthProfit: _p, avgUtilization: _u, ...rest }) => rest)(list[0])
      : user.role === 'pm' && !isPmMember
      ? (({ recentThreeMonthProfit: _p, avgUtilization: _u, dcnTotalCost: _d, ...rest }) => rest)(list[0])
      : list[0];
  const projects = (
    user.role === 'pm'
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
      : user.role === 'pm'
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
  const qualityRecords = (
    user.role === 'pm'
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
  );
  const maintenanceRecords = (
    user.role === 'pm'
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
  (req, res) => {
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
      accountUsername,
      accountPassword,
    } = req.body || {};

    if (!name || !jobRole || !expLevel || !resourceType) {
      res.status(400).json({ error: '姓名、岗位、等级、资源类型为必填项' });
      return;
    }
    const cleanJobRole = String(jobRole).trim();
    if (!JOB_ROLES.includes(cleanJobRole as any)) {
      res.status(400).json({ error: `无效岗位「${jobRole}」，仅允许：${JOB_ROLES.join(' / ')}` });
      return;
    }
    const normExpLevel = normalizeExpLevel(expLevel);
    if (!normExpLevel) {
      res.status(400).json({ error: '经验等级必须为：助理工程师 / 工程师 / 高级工程师 / 资深工程师' });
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

    const code =
      String(engineerCode || '').trim() ||
      nextCode('ENG', 'engineers', 'engineer_code');
    const benchmark = getLevelBenchmark(normExpLevel);
    const rate =
      standardRate !== undefined && standardRate !== null && String(standardRate).trim() !== ''
        ? Number(standardRate)
        : benchmark.benchmarkRate;
    if (!Number.isFinite(rate) || rate <= 0) {
      res.status(400).json({ error: '标准单价必须为大于 0 的数字' });
      return;
    }
    const warnThr = coreWarningThreshold !== undefined && coreWarningThreshold !== '' ? Number(coreWarningThreshold) : 0.3;
    if (!Number.isFinite(warnThr) || warnThr < 0 || warnThr > 1) {
      res.status(400).json({ error: '跨业务预警阈值必须在 0 ~ 1 之间' });
      return;
    }

    const shouldCreateAccount = Boolean(createAccount);
    const loginUsername = String(accountUsername || code).trim().toLowerCase();
    const loginPassword = String(accountPassword || 'Erp@2026').trim();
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
        .prepare(`SELECT id FROM users WHERE LOWER(username) = LOWER(?)`)
        .get(loginUsername);
      if (dupUser) {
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
          JSON.stringify(Array.isArray(skillTags) ? skillTags : []),
          rate,
          cleanEngStatus,
          hireDate || getLocalDateStr(),
          contact || '',
          notes || ''
        );

      const newEngId = Number(r.lastInsertRowid);
      if (shouldCreateAccount) {
        db.prepare(
          `INSERT INTO users (username, password_hash, display_name, role, engineer_id, department, is_active)
           VALUES (?, ?, ?, 'engineer', ?, ?, 1)`
        ).run(
          loginUsername,
          hashPassword(loginPassword),
          String(name).trim(),
          newEngId,
          resourceType === 'CORE' ? String(homeBusiness).trim() : '弹性资源池'
        );
      }
      db.exec('COMMIT');

      writeAuditLog({
        module: '工程师档案',
        action: '新增工程师',
        targetCode: code,
        detail: `新增工程师 ${name}（${resourceType} / ${jobRole}-${expLevel}，单价 ¥${rate}/h）${shouldCreateAccount ? `，并同步创建工程师账号 ${loginUsername}` : ''}`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });

      res.status(201).json({
        id: newEngId,
        engineerCode: code,
        accountCreated: shouldCreateAccount,
        accountUsername: shouldCreateAccount ? loginUsername : null,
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
      res.status(400).json({ error: '经验等级必须为：助理工程师 / 工程师 / 高级工程师 / 资深工程师' });
      return;
    }

    const nextEngName = name !== undefined ? String(name).trim() || existing.name : existing.name;
    const cleanNextHome = nextType === 'CORE' ? String(nextHome).trim() : '';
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
             hire_date = ?, contact = ?, notes = ?
         WHERE id = ?`
      ).run(
        nextEngName,
        nextJobRole,
        nextExpLevel,
        nextType,
        cleanNextHome,
        coreWarningThreshold ?? existing.core_warning_threshold,
        skillTags ? JSON.stringify(skillTags) : existing.skill_tags,
        standardRate !== undefined ? Number(standardRate) : existing.standard_rate,
        cleanPutStatus ?? existing.status,
        hireDate ?? existing.hire_date,
        contact ?? existing.contact,
        notes ?? existing.notes,
        id
      );
      if (nextEngName !== existing.name) {
        db.prepare(`UPDATE users SET display_name = ? WHERE engineer_id = ?`).run(nextEngName, id);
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
      const stat = fs.statSync(DB_PATH);
      writeAuditLog({
        module: '系统运维',
        action: '备份数据库',
        targetCode: `ers_backup_${stamp}.sqlite`,
        detail: `管理员 ${req.user!.displayName} 通过 WAL 截断回退下载了 SQLite 备份（${stat.size} bytes）`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });
      res.download(DB_PATH, `ers_backup_${stamp}.sqlite`);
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
      const backup = createBackupSnapshot('manual', req.user!.displayName, req.user!.role);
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
      detail: `管理员 ${req.user!.displayName} 下载了历史备份 ${filename}（${stat.size} bytes）`,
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
    const limit = Math.min(500, Math.max(1, Number(req.query.limit || 100)));
    const offset = Math.max(0, Number(req.query.offset || 0));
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

function safeParseJsonArray(val: string | null | undefined): string[] {
  if (!val) return [];
  try {
    const parsed = JSON.parse(val);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseCsvRow(line: string): string[] {
  const result: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  result.push(cur.trim());
  return result;
}

// ==================== 8. 工程师资源档案一键导入 ====================
authAndMasterRouter.get(
  '/engineers/import-template',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'hr'),
  (_req, res) => {
    const headers = [
      '工程师编号(留空自动生成)',
      '姓名*',
      '主岗位*',
      '经验等级*',
      '资源类型(CORE/FLOAT)*',
      '归属业务线(CORE必填)',
      '越界阈值(0-1)',
      '个人标准单价',
      '技能标签(分号分隔)',
      '当前状态',
      '入职日期(YYYY-MM-DD)',
      '联系信息',
      '备注',
    ];
    const sample1 = [
      'ENG-101',
      '张示例',
      '机械',
      '高级工程师',
      'CORE',
      '新能源锂电产线',
      '0.3',
      '420',
      '非标机械;机构仿真',
      '在岗',
      '2025-03-01',
      '13900001111',
      '示例Core工程师',
    ];
    const sample2 = [
      '',
      '李浮动',
      '软件',
      '工程师',
      'FLOAT',
      '',
      '0.3',
      '350',
      '上位机软件;机器视觉',
      '待派中',
      '2025-06-15',
      '13900002222',
      '示例浮动工程师',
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
  (req, res) => {
    const { csvText, autoCreateAccount } = req.body || {};
    if (!csvText || typeof csvText !== 'string') {
      res.status(400).json({ error: '请提供 CSV 文件内容' });
      return;
    }

    const cleaned = csvText.replace(/^\uFEFF/, '');
    const lines = cleaned
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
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
    const errors: string[] = [];

    const today = getLocalDateStr();

    db.exec('BEGIN');
    try {
      for (let i = 1; i < lines.length; i++) {
        const cols = parseCsvRow(lines[i]);
        const rawCode = cols[0] || '';
        const name = cols[1] || '';
        const jobRole = cols[2] || '';
        const rawLevel = cols[3] || '';
        const expLevel = normalizeExpLevel(rawLevel) || '';
        const rawResType = (cols[4] || '').toUpperCase();
        const resourceType =
          rawResType === 'CORE' || cols[4] === 'Core核心'
            ? 'CORE'
            : rawResType === 'FLOAT' || cols[4] === '浮动资源'
              ? 'FLOAT'
              : '';
        const homeBusiness = cols[5] || '';
        const rawThreshold = cols[6] !== undefined && cols[6] !== '' ? Number(cols[6]) : 0.3;
        const rateRaw = cols[7] !== undefined ? cols[7].trim() : '';
        const rateInput = rateRaw !== '' ? Number(rateRaw) : null;
        const skillTags = (cols[8] || '')
          .split(/[;；,、]/)
          .map((s) => s.trim())
          .filter(Boolean);
        const status = validStatuses.has(cols[9]) ? cols[9] : '在岗';
        const hireDate = (cols[10] || '').trim() || today;
        const contact = cols[11] || '';
        const notes = cols[12] || '';

        if (!name || !jobRole || !rawLevel || !resourceType) {
          errors.push(`第 ${i + 1} 行：姓名、主岗位、经验等级、资源类型(CORE/FLOAT)为必填`);
          continue;
        }
        if (!validRoles.has(jobRole)) {
          errors.push(`第 ${i + 1} 行：主岗位「${jobRole}」无效`);
          continue;
        }
        if (!expLevel) {
          errors.push(`第 ${i + 1} 行：经验等级「${rawLevel}」无效（应为：助理工程师/工程师/高级工程师/资深工程师）`);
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
        const finalRate = rateInput !== null ? rateInput : bench.benchmarkRate;
        const threshold = rawThreshold;

        const existing = rawCode
          ? (db
              .prepare(`SELECT id, engineer_code FROM engineers WHERE engineer_code = ?`)
              .get(rawCode) as { id: number; engineer_code: string } | undefined)
          : undefined;

        let targetEngId: number;
        let finalCode: string;

        if (existing) {
          if (req.user!.role === 'pm') {
            errors.push(`第 ${i + 1} 行：编号「${existing.engineer_code}」已存在，项目经理仅可新增工程师档案，无权覆盖修改已有档案`);
            continue;
          }
          if (resourceType === 'CORE' && homeBusiness) {
            db.prepare(
              `INSERT OR IGNORE INTO business_lines (name, description, is_active, sort_order) VALUES (?, '导入自动补充', 1, 99)`
            ).run(homeBusiness);
          }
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
            Number.isNaN(threshold) ? 0.3 : threshold,
            JSON.stringify(skillTags),
            finalRate,
            status,
            hireDate,
            contact,
            notes,
            existing.id
          );
          db.prepare(`UPDATE users SET display_name = ? WHERE engineer_id = ?`).run(name, existing.id);
          targetEngId = existing.id;
          finalCode = existing.engineer_code;
          updated++;
        } else {
          if (resourceType === 'CORE' && homeBusiness) {
            db.prepare(
              `INSERT OR IGNORE INTO business_lines (name, description, is_active, sort_order) VALUES (?, '导入自动补充', 1, 99)`
            ).run(homeBusiness);
          }
          finalCode = rawCode || nextCode('ENG', 'engineers', 'engineer_code');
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

        if (autoCreateAccount) {
          const hasUser = db
            .prepare(`SELECT id FROM users WHERE engineer_id = ?`)
            .get(targetEngId);
          if (!hasUser) {
            let uname = finalCode.toLowerCase().replace(/[^a-z0-9_-]/g, '');
            if (!uname) uname = `eng_${targetEngId}`;
            let suffix = 1;
            let candidate = uname;
            while (db.prepare(`SELECT id FROM users WHERE LOWER(username) = LOWER(?)`).get(candidate)) {
              candidate = `${uname}_${suffix++}`;
            }
            db.prepare(
              `INSERT INTO users (username, password_hash, display_name, role, engineer_id, department, is_active)
               VALUES (?, ?, ?, 'engineer', ?, ?, 1)`
            ).run(
              candidate,
              hashPassword('Erp@2026'),
              name,
              targetEngId,
              resourceType === 'CORE' ? homeBusiness : '弹性资源池'
            );
            accountsCreated++;
          }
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
      detail: `CSV 批量导入工程师档案：新增 ${inserted} 人、更新 ${updated} 人、自动开户 ${accountsCreated} 个`,
      operatorName: req.user!.displayName,
      operatorRole: req.user!.role,
    });

    res.json({ inserted, updated, accountsCreated, errors });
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
  requireRoles('admin', 'dispatcher', 'pm'),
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
        sortOrder !== undefined ? Number(sortOrder) : existing.sort_order,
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
    if (usedProj > 0 || usedEng > 0) {
      res.status(400).json({
        error: `业务线「${existing.name}」已被 ${usedProj} 个项目 / ${usedEng} 名工程师引用，禁止删除，请改用「停用」`,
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

// ==================== 10. 全局默认阶段模板管理 ====================
authAndMasterRouter.get('/stage-templates', requireAuth, (_req, res) => {
  const rows = db
    .prepare(`SELECT * FROM stage_templates ORDER BY project_category ASC, stage_order ASC`)
    .all();
  res.json({ stageTemplates: rows });
});

authAndMasterRouter.put(
  '/stage-templates/:category',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const category = decodeURIComponent(String(req.params.category || ''));
    if (category !== '技术研发类' && category !== '产品设计类') {
      res.status(400).json({ error: '项目大类必须为 技术研发类 或 产品设计类' });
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
