import crypto from 'node:crypto';
import { Router } from 'express';
import { db, writeAuditLog } from '../db.js';
import { hashPassword, requireAuth, requireRoles, signToken } from '../auth.js';
import { getLevelBenchmark, nextCode } from '../helpers.js';
import {
  getWecomAccessToken,
  getWecomConfig,
  getWecomUserIdByCode,
  isWecomReady,
  listWecomDepartments,
  listWecomDepartmentUsers,
  sendWecomTextCard,
} from '../wecom.js';
import {
  getLocalDateStr,
  getLocalDateTimeStr,
  normalizeExpLevel,
  type UserRole,
} from '../../src/shared/domain.js';

export const wecomRouter = Router();

const VALID_TABS = new Set([
  'dashboard',
  'engineers',
  'projects',
  'master-plan',
  'dispatch',
  'timesheets',
  'maintenance',
  'settlement',
  'reports',
  'admin',
]);

// 一次性防 CSRF state 存储（5 分钟过期）
const pendingStates = new Map<string, { redirectTab: string; expiresAt: number }>();

function cleanupExpiredStates(): void {
  const now = Date.now();
  for (const [k, v] of pendingStates.entries()) {
    if (v.expiresAt <= now) pendingStates.delete(k);
  }
}

function buildPublicStatusPayload() {
  const cfg = getWecomConfig();
  return {
    enabled: cfg.enabled === 1,
    ready: isWecomReady(cfg),
    corpId: cfg.enabled === 1 ? cfg.corp_id : '',
    agentId: cfg.enabled === 1 ? cfg.agent_id : '',
  };
}

// 1. 公开状态（登录页检查是否启用企微登录，严禁暴露 app_secret）
wecomRouter.get('/wecom/public-status', (_req, res) => {
  res.json(buildPublicStatusPayload());
});

// 2. 生成企微扫码或工作台免登跳转 URL
wecomRouter.get('/wecom/auth/url', (req, res) => {
  const cfg = getWecomConfig();
  if (!isWecomReady(cfg)) {
    res.status(400).json({ error: '企业微信登录尚未启用或参数未配置完整' });
    return;
  }
  cleanupExpiredStates();
  const mode = String(req.query.mode || 'qr') === 'oauth' ? 'oauth' : 'qr';
  const rawTab = String(req.query.redirectTab || 'dashboard').trim();
  const redirectTab = VALID_TABS.has(rawTab) ? rawTab : 'dashboard';

  const state = crypto.randomBytes(24).toString('hex');
  pendingStates.set(state, {
    redirectTab,
    expiresAt: Date.now() + 5 * 60 * 1000,
  });

  const baseUrl = (cfg.base_url || 'http://dispatch.colibri.com.cn:15081').replace(/\/+$/, '');
  const redirectUri = encodeURIComponent(`${baseUrl}/?wecom_callback=1`);
  const corpId = encodeURIComponent(cfg.corp_id.trim());
  const agentId = encodeURIComponent(cfg.agent_id.trim());

  const authUrl =
    mode === 'oauth'
      ? `https://open.weixin.qq.com/connect/oauth2/authorize?appid=${corpId}&redirect_uri=${redirectUri}&response_type=code&scope=snsapi_base&agentid=${agentId}&state=${state}#wechat_redirect`
      : `https://login.work.weixin.qq.com/wwlogin/sso/login?login_type=CorpApp&appid=${corpId}&agentid=${agentId}&redirect_uri=${redirectUri}&state=${state}`;

  res.json({ authUrl, state });
});

// 3. 企微授权回调换取系统 JWT（白名单强管控）
wecomRouter.post('/wecom/auth/callback', async (req, res) => {
  const { code, state } = req.body || {};
  if (!code || !state) {
    res.status(400).json({ error: '缺少企业微信授权 code 或 state 参数' });
    return;
  }
  cleanupExpiredStates();
  const stateRecord = pendingStates.get(String(state));
  if (!stateRecord) {
    res.status(400).json({ error: '企业微信登录状态已过期或无效，请重试' });
    return;
  }
  pendingStates.delete(String(state));

  const cfg = getWecomConfig();
  if (!isWecomReady(cfg)) {
    res.status(400).json({ error: '企业微信登录尚未启用' });
    return;
  }

  let wecomUserid = '';
  try {
    wecomUserid = await getWecomUserIdByCode(String(code));
  } catch (err: any) {
    res.status(401).json({ error: err?.message || '企业微信身份校验失败' });
    return;
  }

  const user = db
    .prepare(
      `SELECT u.*, e.name as engineer_name, e.engineer_code, e.resource_type, e.job_role, e.exp_level
       FROM users u
       LEFT JOIN engineers e ON e.id = u.engineer_id
       WHERE LOWER(u.wecom_userid) = LOWER(?)`
    )
    .get(wecomUserid) as Record<string, any> | undefined;

  if (!user) {
    res.status(403).json({
      error: `您的企业微信账号（${wecomUserid}）尚未开通本系统权限，请联系管理员、调度岗或 HR 建档并绑定后使用`,
    });
    return;
  }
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
    action: '企业微信登录',
    targetCode: user.username,
    detail: `${user.display_name} (${user.role}) 通过企业微信（${wecomUserid}）登录系统`,
    operatorName: user.display_name,
    operatorRole: user.role,
  });

  res.json({
    token,
    redirectTab: stateRecord.redirectTab,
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

// 4. 管理员读取与保存企业微信配置（app_secret 脱敏不回显明文）
wecomRouter.get('/wecom/config', requireAuth, requireRoles('admin'), (_req, res) => {
  const cfg = getWecomConfig();
  let syncDeptIds: number[] = [];
  try {
    syncDeptIds = JSON.parse(cfg.sync_dept_ids || '[]');
  } catch {
    syncDeptIds = [];
  }
  res.json({
    config: {
      enabled: cfg.enabled === 1,
      corpId: cfg.corp_id,
      agentId: cfg.agent_id,
      hasSecret: Boolean(cfg.app_secret),
      baseUrl: cfg.base_url,
      verifyFilename: cfg.verify_filename,
      verifyContent: cfg.verify_content,
      syncDeptIds,
      notifyEnabled: cfg.notify_enabled === 1,
      remindFridayEnabled: cfg.remind_friday_enabled === 1,
      remindFridayHour: cfg.remind_friday_hour,
      remindMonthendEnabled: cfg.remind_monthend_enabled === 1,
      remindMonthendHour: cfg.remind_monthend_hour,
      updatedAt: cfg.updated_at,
    },
  });
});

wecomRouter.put('/wecom/config', requireAuth, requireRoles('admin'), (req, res) => {
  const cur = getWecomConfig();
  const {
    enabled,
    corpId,
    agentId,
    appSecret,
    baseUrl,
    verifyFilename,
    verifyContent,
    syncDeptIds,
    notifyEnabled,
    remindFridayEnabled,
    remindFridayHour,
    remindMonthendEnabled,
    remindMonthendHour,
  } = req.body || {};

  const nextVerifyFile =
    verifyFilename !== undefined ? String(verifyFilename).trim() : cur.verify_filename;
  if (nextVerifyFile && !/^WW_verify_[A-Za-z0-9_-]+\.txt$/.test(nextVerifyFile)) {
    res.status(400).json({ error: '域名校验文件名格式必须类似 WW_verify_xxxxxx.txt' });
    return;
  }

  const nextBaseUrl =
    baseUrl !== undefined
      ? String(baseUrl).trim().replace(/\/+$/, '') || 'http://dispatch.colibri.com.cn:15081'
      : cur.base_url;

  const nextSecret =
    appSecret !== undefined && String(appSecret).trim() !== ''
      ? String(appSecret).trim()
      : cur.app_secret;

  const nextSyncDepts = Array.isArray(syncDeptIds)
    ? JSON.stringify(syncDeptIds.map((x: any) => Number(x)).filter((n: number) => Number.isFinite(n)))
    : cur.sync_dept_ids;

  db.prepare(
    `UPDATE wecom_config
     SET enabled = ?, corp_id = ?, agent_id = ?, app_secret = ?, base_url = ?,
         verify_filename = ?, verify_content = ?, sync_dept_ids = ?,
         notify_enabled = ?, remind_friday_enabled = ?, remind_friday_hour = ?,
         remind_monthend_enabled = ?, remind_monthend_hour = ?,
         updated_at = ?
     WHERE id = 1`
  ).run(
    enabled !== undefined ? (enabled ? 1 : 0) : cur.enabled,
    corpId !== undefined ? String(corpId).trim() : cur.corp_id,
    agentId !== undefined ? String(agentId).trim() : cur.agent_id,
    nextSecret,
    nextBaseUrl,
    nextVerifyFile,
    verifyContent !== undefined ? String(verifyContent).trim() : cur.verify_content,
    nextSyncDepts,
    notifyEnabled !== undefined ? (notifyEnabled ? 1 : 0) : cur.notify_enabled,
    remindFridayEnabled !== undefined ? (remindFridayEnabled ? 1 : 0) : cur.remind_friday_enabled,
    remindFridayHour !== undefined ? Number(remindFridayHour) : cur.remind_friday_hour,
    remindMonthendEnabled !== undefined ? (remindMonthendEnabled ? 1 : 0) : cur.remind_monthend_enabled,
    remindMonthendHour !== undefined ? Number(remindMonthendHour) : cur.remind_monthend_hour,
    getLocalDateTimeStr()
  );

  writeAuditLog({
    module: '企业微信集成',
    action: '更新企微配置',
    targetCode: 'WECOM_CFG',
    detail: `更新企业微信配置（启用=${Boolean(enabled ?? cur.enabled)}，域名=${nextBaseUrl}）`,
    operatorName: req.user!.displayName,
    operatorRole: req.user!.role,
  });

  res.json({ ok: true });
});

// 5. 连通性自检（强制刷新 token，若当前管理员已绑企微则顺带发一条测试卡片）
wecomRouter.post('/wecom/test-connection', requireAuth, requireRoles('admin'), async (req, res) => {
  try {
    await getWecomAccessToken(true);
    const adminUser = db
      .prepare(`SELECT id, display_name, wecom_userid FROM users WHERE id = ?`)
      .get(req.user!.userId) as
      | { id: number; display_name: string; wecom_userid: string | null }
      | undefined;

    let cardMsg = 'AccessToken 获取成功（当前管理员尚未绑定企微账号，跳过测试卡片发送）';
    if (adminUser?.wecom_userid) {
      const r = await sendWecomTextCard({
        toUsers: [
          {
            userId: adminUser.id,
            displayName: adminUser.display_name,
            wecomUserid: adminUser.wecom_userid,
          },
        ],
        title: '科瑞派工系统 · 企业微信连通性测试',
        description: `测试时间：${getLocalDateTimeStr()}\n状态：服务端鉴权与消息推送链路正常。`,
        tab: 'admin',
        eventType: 'test_connection',
        bizKey: `test_${Date.now()}`,
        btntxt: '打开后台',
      });
      cardMsg =
        r.sentCount > 0
          ? `AccessToken 获取成功，并已向 ${adminUser.wecom_userid} 发送测试卡片`
          : `AccessToken 获取成功，但测试卡片发送失败（请查看投递日志或检查可信 IP）`;
    }
    res.json({ ok: true, message: cardMsg });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || '企业微信连通性测试失败' });
  }
});

// 6. 消息投递日志查询
wecomRouter.get('/wecom/notify-logs', requireAuth, requireRoles('admin'), (req, res) => {
  const limit = Math.min(200, Math.max(10, Number(req.query.limit || 50)));
  const logs = db
    .prepare(`SELECT * FROM wecom_notify_logs ORDER BY id DESC LIMIT ?`)
    .all(limit);
  res.json({ logs });
});

// 7. 部门列表与限定部门通讯录同步向导（严格限管理员）
wecomRouter.get(
  '/wecom/departments',
  requireAuth,
  requireRoles('admin'),
  async (_req, res) => {
    try {
      const departments = await listWecomDepartments();
      res.json({ departments });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || '拉取企微部门列表失败' });
    }
  }
);

wecomRouter.post(
  '/wecom/sync/preview',
  requireAuth,
  requireRoles('admin'),
  async (req, res) => {
    const deptIds = Array.isArray(req.body?.deptIds)
      ? req.body.deptIds.map((x: any) => Number(x)).filter((n: number) => Number.isFinite(n) && n > 0)
      : [];
    if (deptIds.length === 0) {
      res.status(400).json({ error: '请至少选择一个研发/工程相关部门' });
      return;
    }

    try {
      const wxUsers = await listWecomDepartmentUsers(deptIds);
      const sysUsers = db
        .prepare(
          `SELECT u.id, u.username, u.display_name, u.role, u.is_active, u.wecom_userid,
                  e.engineer_code, e.name as engineer_name
           FROM users u
           LEFT JOIN engineers e ON e.id = u.engineer_id`
        )
        .all() as Record<string, any>[];

      const boundByWecom = new Map<string, Record<string, any>>();
      for (const su of sysUsers) {
        if (su.wecom_userid) boundByWecom.set(String(su.wecom_userid).toLowerCase(), su);
      }

      const wxIdsLower = new Set(wxUsers.map((w) => w.userid.toLowerCase()));
      const autoBindable: any[] = [];
      const pendingImport: any[] = [];
      let alreadyBoundCount = 0;

      for (const wx of wxUsers) {
        const lowId = wx.userid.toLowerCase();
        if (boundByWecom.has(lowId)) {
          alreadyBoundCount += 1;
          continue;
        }
        // 自动匹配未绑定的已有账号：优先工号/用户名精确匹配，其次姓名唯一匹配
        const unBound = sysUsers.filter((u) => !u.wecom_userid && u.is_active === 1);
        const byCodeOrUser = unBound.find(
          (u) =>
            String(u.username || '').toLowerCase() === lowId ||
            String(u.engineer_code || '').toLowerCase() === lowId
        );
        const byExactName =
          wx.name && wx.name !== wx.userid
            ? unBound.filter((u) => u.display_name === wx.name || u.engineer_name === wx.name)
            : [];
        const matched = byCodeOrUser || (byExactName.length === 1 ? byExactName[0] : null);
        if (matched) {
          autoBindable.push({
            userid: wx.userid,
            wxName: wx.name,
            userId: matched.id,
            username: matched.username,
            displayName: matched.display_name,
            role: matched.role,
            matchBy: byCodeOrUser ? '工号/账号匹配' : '姓名精确匹配',
          });
        } else {
          pendingImport.push({
            userid: wx.userid,
            wxName: wx.name,
            department: wx.department,
          });
        }
      }

      const possiblyResigned = sysUsers
        .filter((u) => u.is_active === 1 && u.wecom_userid && !wxIdsLower.has(String(u.wecom_userid).toLowerCase()))
        .map((u) => ({
          userId: u.id,
          username: u.username,
          displayName: u.display_name,
          role: u.role,
          wecomUserid: u.wecom_userid,
        }));

      res.json({
        totalFetched: wxUsers.length,
        alreadyBoundCount,
        autoBindable,
        pendingImport,
        possiblyResigned,
      });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || '预览通讯录差异失败' });
    }
  }
);

wecomRouter.post(
  '/wecom/sync/apply',
  requireAuth,
  requireRoles('admin'),
  (req, res) => {
    const { bindings = [], imports = [], deactivations = [] } = req.body || {};
    const nowStr = getLocalDateTimeStr();
    const todayStr = getLocalDateStr();
    let boundCount = 0;
    let importedCount = 0;
    let deactivatedCount = 0;

    db.exec('BEGIN');
    try {
      for (const b of Array.isArray(bindings) ? bindings : []) {
        const userId = Number(b.userId);
        const uid = String(b.userid || '').trim();
        if (!userId || !uid) continue;
        const target = db
          .prepare(`SELECT id, is_active, wecom_userid FROM users WHERE id = ?`)
          .get(userId) as { id: number; is_active: number; wecom_userid: string | null } | undefined;
        if (!target || target.is_active !== 1) {
          throw new Error(`绑定失败：目标账号 #${userId} 不存在或已停用`);
        }
        if (target.wecom_userid && target.wecom_userid.trim() !== '') {
          throw new Error(`绑定失败：目标账号 #${userId} 已绑定企微账号 ${target.wecom_userid}`);
        }
        const conflict = db
          .prepare(`SELECT id FROM users WHERE LOWER(wecom_userid) = LOWER(?) AND id != ?`)
          .get(uid, userId) as { id: number } | undefined;
        if (conflict) {
          throw new Error(`绑定失败：企微账号 ${uid} 已被其他系统账号绑定`);
        }
        const upd = db
          .prepare(`UPDATE users SET wecom_userid = ?, wecom_bound_at = ? WHERE id = ?`)
          .run(uid, nowStr, userId);
        if (upd.changes > 0) boundCount += 1;
      }

      for (const imp of Array.isArray(imports) ? imports : []) {
        const uid = String(imp.userid || '').trim();
        const name = String(imp.name || imp.wxName || uid).trim();
        const role = (['admin', 'dispatcher', 'pm', 'hr', 'engineer'].includes(imp.role)
          ? imp.role
          : 'engineer') as UserRole;
        const jobRole = String(imp.jobRole || '机械').trim();
        const expLevel = normalizeExpLevel(imp.expLevel) || '工程师';
        const resourceType = imp.resourceType === 'CORE' ? 'CORE' : 'FLOAT';
        const homeBusiness = resourceType === 'CORE' ? String(imp.homeBusiness || '').trim() : '';
        if (!uid || !name) continue;
        if (resourceType === 'CORE' && !homeBusiness) {
          throw new Error(`新成员 ${name} 为 CORE 资源，必须填写归属业务线`);
        }

        const dupUser = db
          .prepare(`SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(wecom_userid) = LOWER(?)`)
          .get(uid, uid);
        if (dupUser) continue;

        const bench = getLevelBenchmark(expLevel);
        const rate = Number(imp.standardRate) > 0 ? Number(imp.standardRate) : bench.benchmarkRate;
        let engineerId: number | null = null;
        if (role === 'engineer' || imp.createEngineer === true) {
          const engCode = nextCode('ENG', 'engineers', 'engineer_code');
          const er = db
            .prepare(
              `INSERT INTO engineers
                (engineer_code, name, job_role, exp_level, resource_type, home_business, standard_rate, status, hire_date, notes)
               VALUES (?, ?, ?, ?, ?, ?, ?, '在岗', ?, '企微通讯录同步建档')`
            )
            .run(engCode, name, jobRole, expLevel, resourceType, homeBusiness, rate, todayStr);
          engineerId = Number(er.lastInsertRowid);
        }

        db.prepare(
          `INSERT INTO users (username, password_hash, display_name, role, engineer_id, department, is_active, wecom_userid, wecom_bound_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
        ).run(
          uid.toLowerCase(),
          hashPassword('Erp@2026'),
          name,
          role,
          engineerId,
          String(imp.department || ''),
          uid,
          nowStr
        );
        importedCount += 1;
      }

      const deactIds = Array.from(
        new Set(
          (Array.isArray(deactivations) ? deactivations : [])
            .map((x: any) => Number(x))
            .filter((n: number) => Number.isFinite(n) && n > 0 && n !== req.user!.userId)
        )
      );
      if (deactIds.length > 0) {
        const activeAdmins = db
          .prepare(`SELECT id FROM users WHERE role = 'admin' AND is_active = 1`)
          .all() as { id: number }[];
        const remainingAdmins = activeAdmins.filter((a) => !deactIds.includes(a.id));
        if (remainingAdmins.length < 1) {
          throw new Error('禁止停用系统中最后一个活跃管理员账号');
        }
        for (const uid of deactIds) {
          const upd = db
            .prepare(`UPDATE users SET is_active = 0, token_version = token_version + 1 WHERE id = ? AND is_active = 1`)
            .run(uid);
          if (upd.changes > 0) deactivatedCount += 1;
        }
      }

      writeAuditLog({
        module: '企业微信集成',
        action: '执行通讯录同步',
        targetCode: 'WECOM_SYNC',
        detail: `绑定已有账号 ${boundCount} 人，新导入建档 ${importedCount} 人，停用离职账号 ${deactivatedCount} 人`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });

      db.exec('COMMIT');
      res.json({ ok: true, boundCount, importedCount, deactivatedCount });
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      res.status(400).json({ error: err?.message || '应用通讯录同步失败' });
    }
  }
);
