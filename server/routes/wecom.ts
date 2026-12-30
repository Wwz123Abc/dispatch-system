import crypto from 'node:crypto';
import { Router } from 'express';
import { db, writeAuditLog } from '../db.js';
import { hashPassword, requireAuth, requireRoles, signToken } from '../auth.js';
import { isWeakDefaultPasswordHash } from './authAndMaster.js';
import { getLevelBenchmark, nextCode } from '../helpers.js';
import {
  buildDeptPath,
  clearWecomDirCache,
  getWecomAccessToken,
  getWecomConfig,
  getWecomUserIdByCode,
  isWecomReady,
  listWecomDepartments,
  listWecomDepartmentUsers,
  loadCachedWecomDepartments,
  saveWecomDepartmentsCache,
  sendWecomTextCard,
  syncWecomOrgTreeCache,
  type WecomDepartment,
} from '../wecom.js';
import {
  DEFAULT_INITIAL_PASSWORD,
  getLocalDateStr,
  getLocalDateTimeStr,
  JOB_ROLES,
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
  'manuals',
  'admin',
]);

// 一次性防 CSRF state 存储（5 分钟过期，上限 5000 条）
const MAX_PENDING_STATES = 5000;
const WECOM_STATE_COOKIE = 'ers_wecom_state';
const pendingStates = new Map<string, { redirectTab: string; nonce: string; expiresAt: number }>();

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}
const authUrlIpWindow = new Map<string, { count: number; resetAt: number }>();

function cleanupExpiredStates(): void {
  const now = Date.now();
  for (const [k, v] of pendingStates.entries()) {
    if (v.expiresAt <= now) pendingStates.delete(k);
  }
}

function checkAuthUrlRateLimit(ip: string): boolean {
  const now = Date.now();
  const key = ip || 'unknown';
  const rec = authUrlIpWindow.get(key);
  if (!rec || rec.resetAt <= now) {
    if (authUrlIpWindow.size > 2000) {
      for (const [k, v] of authUrlIpWindow.entries()) {
        if (v.resetAt <= now) authUrlIpWindow.delete(k);
      }
    }
    authUrlIpWindow.set(key, { count: 1, resetAt: now + 60 * 1000 });
    return true;
  }
  if (rec.count >= 30) return false;
  rec.count += 1;
  return true;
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
  if (!checkAuthUrlRateLimit(req.ip || '')) {
    res.status(429).json({ error: '请求过于频繁，请 1 分钟后再试' });
    return;
  }
  const cfg = getWecomConfig();
  if (!isWecomReady(cfg)) {
    res.status(400).json({ error: '企业微信登录尚未启用或参数未配置完整' });
    return;
  }
  cleanupExpiredStates();
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldestKey = pendingStates.keys().next().value;
    if (oldestKey === undefined) break;
    pendingStates.delete(oldestKey);
  }
  const mode = String(req.query.mode || 'qr') === 'oauth' ? 'oauth' : 'qr';
  const rawTab = String(req.query.redirectTab || 'dashboard').trim();
  const redirectTab = VALID_TABS.has(rawTab) ? rawTab : 'dashboard';

  const state = crypto.randomBytes(24).toString('hex');
  const nonce = crypto.randomBytes(24).toString('hex');
  pendingStates.set(state, {
    redirectTab,
    nonce,
    expiresAt: Date.now() + 5 * 60 * 1000,
  });

  const isHttps =
    req.secure ||
    String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
  res.setHeader(
    'Set-Cookie',
    `${WECOM_STATE_COOKIE}=${nonce}; Path=/; HttpOnly; SameSite=Lax; Max-Age=300${isHttps ? '; Secure' : ''}`
  );

  const baseUrl = (cfg.base_url || 'https://dispatch.colibri.com.cn:15081').replace(/\/+$/, '');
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
  if (!checkAuthUrlRateLimit(req.ip || '')) {
    res.status(429).json({ error: '登录请求过于频繁，请 1 分钟后再试' });
    return;
  }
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
  const cookies = parseCookies(req.headers.cookie);
  const cookieNonce = String(cookies[WECOM_STATE_COOKIE] || '');
  const expectedBuf = Buffer.from(stateRecord.nonce, 'utf8');
  const actualBuf = Buffer.from(cookieNonce, 'utf8');
  const nonceValid =
    cookieNonce.length > 0 &&
    expectedBuf.length === actualBuf.length &&
    crypto.timingSafeEqual(expectedBuf, actualBuf);
  if (!nonceValid) {
    res.status(400).json({ error: '企业微信登录会话校验失败（CSRF 防护），请重新发起扫码或免登' });
    return;
  }
  pendingStates.delete(String(state));
  const isHttps =
    req.secure ||
    String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
  res.setHeader(
    'Set-Cookie',
    `${WECOM_STATE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? '; Secure' : ''}`
  );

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
      isWeakDefaultPassword: isWeakDefaultPasswordHash(user.password_hash),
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
      ? String(baseUrl).trim().replace(/\/+$/, '') || 'https://dispatch.colibri.com.cn:15081'
      : cur.base_url;
  try {
    const parsedUrl = new URL(nextBaseUrl);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      res.status(400).json({ error: '系统访问域名格式无效，必须以 http:// 或 https:// 开头' });
      return;
    }
  } catch {
    res.status(400).json({ error: '系统访问域名格式无效，请填写完整 URL（如 https://dispatch.colibri.com.cn:15081）' });
    return;
  }

  const nextAgentId = agentId !== undefined ? String(agentId).trim() : cur.agent_id;
  if (nextAgentId && !/^\d+$/.test(nextAgentId)) {
    res.status(400).json({ error: '企业微信 AgentId 必须为纯数字' });
    return;
  }

  const nextFridayHour =
    remindFridayHour !== undefined ? Number(remindFridayHour) : Number(cur.remind_friday_hour ?? 16);
  const nextMonthendHour =
    remindMonthendHour !== undefined ? Number(remindMonthendHour) : Number(cur.remind_monthend_hour ?? 10);
  if (
    !Number.isInteger(nextFridayHour) ||
    nextFridayHour < 0 ||
    nextFridayHour > 23 ||
    !Number.isInteger(nextMonthendHour) ||
    nextMonthendHour < 0 ||
    nextMonthendHour > 23
  ) {
    res.status(400).json({ error: '定时提醒小时数必须为 0 ~ 23 之间的整数' });
    return;
  }

  const nextSecret =
    appSecret !== undefined && String(appSecret).trim() !== ''
      ? String(appSecret).trim()
      : cur.app_secret;

  const nextSyncDepts = Array.isArray(syncDeptIds)
    ? JSON.stringify(
        Array.from(
          new Set(syncDeptIds.map((x: any) => Number(x)).filter((n: number) => Number.isFinite(n) && n > 0))
        )
      )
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
    nextAgentId,
    nextSecret,
    nextBaseUrl,
    nextVerifyFile,
    verifyContent !== undefined ? String(verifyContent).trim() : cur.verify_content,
    nextSyncDepts,
    notifyEnabled !== undefined ? (notifyEnabled ? 1 : 0) : cur.notify_enabled,
    remindFridayEnabled !== undefined ? (remindFridayEnabled ? 1 : 0) : cur.remind_friday_enabled,
    nextFridayHour,
    remindMonthendEnabled !== undefined ? (remindMonthendEnabled ? 1 : 0) : cur.remind_monthend_enabled,
    nextMonthendHour,
    getLocalDateTimeStr()
  );
  clearWecomDirCache();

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
      const cfgNow = getWecomConfig();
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
        bypassEnabledCheck: true,
      });
      const toggleHint =
        cfgNow.enabled !== 1 || cfgNow.notify_enabled !== 1
          ? '（提示：当前企微登录或消息推送总开关尚未打开，正式通知暂未启用）'
          : '';
      cardMsg =
        r.sentCount > 0
          ? `AccessToken 获取成功，并已向 ${adminUser.wecom_userid} 发送测试卡片${toggleHint}`
          : `AccessToken 获取成功，但测试卡片发送失败（请查看投递日志或检查可信 IP）`;
    }
    res.json({ ok: true, message: cardMsg });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || '企业微信连通性测试失败' });
  }
});

// 6. 消息投递日志查询
wecomRouter.get('/wecom/notify-logs', requireAuth, requireRoles('admin'), (req, res) => {
  const rawLimit =
    req.query.limit !== undefined && String(req.query.limit).trim() !== '' ? Number(req.query.limit) : 50;
  const limit = Math.min(200, Math.max(10, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 50));
  const logs = db
    .prepare(`SELECT * FROM wecom_notify_logs ORDER BY id DESC LIMIT ?`)
    .all(limit);
  res.json({ logs });
});

// 7. 部门列表与限定部门通讯录同步向导（严格限管理员）
wecomRouter.get(
  '/wecom/org-tree',
  requireAuth,
  requireRoles('admin', 'dispatcher', 'pm', 'hr'),
  async (req, res) => {
    try {
      const forceRefresh = String(req.query.refresh || '') === '1';
      const result = await syncWecomOrgTreeCache(forceRefresh, { allowAutoBind: false });
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || '加载企业微信组织架构树失败' });
    }
  }
);

wecomRouter.get(
  '/wecom/departments',
  requireAuth,
  requireRoles('admin'),
  async (_req, res) => {
    try {
      const departments = await listWecomDepartments();
      saveWecomDepartmentsCache(departments);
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
      let depts = loadCachedWecomDepartments().departments;
      if (depts.length === 0) {
        try {
          depts = await listWecomDepartments();
          if (depts.length > 0) saveWecomDepartmentsCache(depts);
        } catch {
          depts = [];
        }
      }
      const deptMap = new Map<number, WecomDepartment>();
      for (const d of depts) deptMap.set(d.id, d);

      const sysUsers = db
        .prepare(
          `SELECT u.id, u.username, u.display_name, u.role, u.is_active, u.wecom_userid,
                  e.engineer_code, e.name as engineer_name
           FROM users u
           LEFT JOIN engineers e ON e.id = u.engineer_id`
        )
        .all() as Record<string, any>[];

      const boundByWecom = new Map<string, Record<string, any>>();
      const byUsernameLower = new Map<string, Record<string, any>>();
      for (const su of sysUsers) {
        if (su.wecom_userid) boundByWecom.set(String(su.wecom_userid).toLowerCase(), su);
        if (su.username) byUsernameLower.set(String(su.username).toLowerCase(), su);
      }
      const allEngineers = db
        .prepare(`SELECT id, engineer_code, name FROM engineers`)
        .all() as { id: number; engineer_code: string; name: string }[];
      const engByCodeLower = new Map<string, { id: number; engineer_code: string; name: string }>();
      for (const eng of allEngineers) {
        if (eng.engineer_code) engByCodeLower.set(String(eng.engineer_code).toLowerCase(), eng);
      }

      const unBound = sysUsers.filter((u) => !u.wecom_userid && u.is_active === 1);
      const wxIdsLower = new Set(wxUsers.map((w) => w.userid.toLowerCase()));
      const autoCandidates: {
        userid: string;
        wxName: string;
        empNo: string;
        department: number[];
        deptPath: string;
        matched: Record<string, any>;
        matchBy: string;
      }[] = [];
      const matchCountByUserId = new Map<number, number>();
      const pendingImport: any[] = [];
      let alreadyBoundCount = 0;

      for (const wx of wxUsers) {
        const lowId = wx.userid.toLowerCase();
        const empNoClean = String(wx.empNo || '').trim();
        const lowEmp = empNoClean.toLowerCase();
        const deptPath = buildDeptPath(wx.department || [], deptMap);
        if (boundByWecom.has(lowId)) {
          alreadyBoundCount += 1;
          continue;
        }
        const byEmpNo = lowEmp
          ? unBound.find(
              (u) =>
                String(u.username || '').toLowerCase() === lowEmp ||
                String(u.engineer_code || '').toLowerCase() === lowEmp
            )
          : undefined;
        const byCodeOrUser = !byEmpNo
          ? unBound.find(
              (u) =>
                String(u.username || '').toLowerCase() === lowId ||
                String(u.engineer_code || '').toLowerCase() === lowId
            )
          : undefined;
        const byExactName =
          wx.name && wx.name !== wx.userid
            ? unBound.filter((u) => u.display_name === wx.name || u.engineer_name === wx.name)
            : [];
        const matched = byEmpNo || byCodeOrUser || (byExactName.length === 1 ? byExactName[0] : null);
        if (matched) {
          const mid = Number(matched.id);
          matchCountByUserId.set(mid, (matchCountByUserId.get(mid) || 0) + 1);
          autoCandidates.push({
            userid: wx.userid,
            wxName: wx.name,
            empNo: empNoClean,
            department: wx.department,
            deptPath,
            matched,
            matchBy: byEmpNo ? '企微工号匹配' : byCodeOrUser ? '账号匹配' : '姓名精确匹配',
          });
        } else {
          const resolvedUsername = (empNoClean || wx.userid).toLowerCase();
          const existingSameUser = byUsernameLower.get(resolvedUsername) || byUsernameLower.get(lowId);
          let conflictHint = '';
          if (existingSameUser) {
            conflictHint =
              existingSameUser.is_active !== 1
                ? `系统已存在同名已停用账号 ${existingSameUser.username}，请先在「账号与 RBAC」启用或绑定`
                : `系统同名账号 ${existingSameUser.username} 已绑定其他企微 (${existingSameUser.wecom_userid || '-'})`;
          } else if (lowEmp && engByCodeLower.has(lowEmp)) {
            const existEng = engByCodeLower.get(lowEmp)!;
            conflictHint = `系统已存在工号 ${existEng.engineer_code}（${existEng.name}）的工程师档案但未建登录账号，请在「账号与 RBAC」直接新建账号并绑定该档案`;
          }
          pendingImport.push({
            userid: wx.userid,
            wxName: wx.name,
            empNo: empNoClean,
            department: wx.department,
            deptPath,
            conflictHint,
          });
        }
      }

      const autoBindable: any[] = [];
      for (const c of autoCandidates) {
        const mid = Number(c.matched.id);
        if ((matchCountByUserId.get(mid) || 0) > 1) {
          pendingImport.push({
            userid: c.userid,
            wxName: c.wxName,
            empNo: c.empNo,
            department: c.department,
            deptPath: c.deptPath,
            conflictHint: `多位企微成员同名匹配系统账号「${c.matched.display_name} (${c.matched.username})」，请人工核对`,
          });
        } else {
          autoBindable.push({
            userid: c.userid,
            wxName: c.wxName,
            empNo: c.empNo,
            deptIds: c.department,
            deptPath: c.deptPath,
            userId: c.matched.id,
            username: c.matched.username,
            displayName: c.matched.display_name,
            role: c.matched.role,
            matchBy: c.matchBy,
          });
        }
      }

      const cfgNow = getWecomConfig();
      let savedDepts: number[] = [];
      try {
        const parsed = JSON.parse(cfgNow.sync_dept_ids || '[]');
        if (Array.isArray(parsed)) savedDepts = parsed.map(Number).filter((n) => n > 0);
      } catch {
        savedDepts = [];
      }
      const reqDeptSet = new Set(deptIds);
      const isPartialScope =
        !reqDeptSet.has(1) &&
        (savedDepts.length === 0 || savedDepts.some((sd) => !reqDeptSet.has(sd)));

      const possiblyResigned = sysUsers
        .filter(
          (u) =>
            u.is_active === 1 &&
            u.role !== 'admin' &&
            u.wecom_userid &&
            !wxIdsLower.has(String(u.wecom_userid).toLowerCase())
        )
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
        isPartialScope,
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
    const skipped: { userid: string; name: string; reason: string }[] = [];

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
        const deptIdsJson = Array.isArray(b.deptIds)
          ? JSON.stringify(b.deptIds.map((x: any) => Number(x)).filter((n: number) => Number.isFinite(n) && n > 0))
          : null;
        const bDeptPath = String(b.department || b.deptPath || '').trim();
        const upd = deptIdsJson
          ? db
              .prepare(
                `UPDATE users
                 SET wecom_userid = ?, wecom_bound_at = ?, wecom_dept_ids = ?,
                     department = CASE WHEN TRIM(?) != '' THEN ? ELSE department END
                 WHERE id = ?`
              )
              .run(uid, nowStr, deptIdsJson, bDeptPath, bDeptPath, userId)
          : db
              .prepare(
                `UPDATE users
                 SET wecom_userid = ?, wecom_bound_at = ?,
                     department = CASE WHEN TRIM(?) != '' THEN ? ELSE department END
                 WHERE id = ?`
              )
              .run(uid, nowStr, bDeptPath, bDeptPath, userId);
        if (upd.changes > 0) boundCount += 1;
      }

      for (const imp of Array.isArray(imports) ? imports : []) {
        const uid = String(imp.userid || '').trim();
        const name = String(imp.name || imp.wxName || uid).trim();
        const role = (['admin', 'dispatcher', 'pm', 'hr', 'engineer'].includes(imp.role)
          ? imp.role
          : 'engineer') as UserRole;
        const willCreateEngineer = role === 'engineer' || imp.createEngineer === true;
        const jobRole = String(imp.jobRole || '机械').trim();
        if (willCreateEngineer && !(JOB_ROLES as readonly string[]).includes(jobRole)) {
          throw new Error(`新成员 ${name} 的主岗位「${jobRole}」不在合法岗位列表中`);
        }
        const expLevel =
          imp.expLevel !== undefined && String(imp.expLevel).trim() !== ''
            ? normalizeExpLevel(imp.expLevel)
            : '工程师';
        if (willCreateEngineer && !expLevel) {
          throw new Error(`新成员 ${name} 的职级「${imp.expLevel}」无效`);
        }
        const resourceType = imp.resourceType === 'CORE' ? 'CORE' : 'FLOAT';
        const homeBusiness = resourceType === 'CORE' ? String(imp.homeBusiness || '').trim() : '';
        if (!uid || !name) continue;
        if (willCreateEngineer && resourceType === 'CORE' && !homeBusiness) {
          throw new Error(`新成员 ${name} 为 CORE 资源，必须填写归属业务线`);
        }
        if (
          imp.standardRate !== undefined &&
          imp.standardRate !== null &&
          String(imp.standardRate).trim() !== ''
        ) {
          const parsedRate = Number(imp.standardRate);
          if (!Number.isFinite(parsedRate) || parsedRate <= 0) {
            throw new Error(`新成员 ${name} 的标准单价必须为大于 0 的有效数字`);
          }
        }

        const cleanEmpNo = String(imp.empNo || '').trim();
        const loginUsername = (cleanEmpNo || uid).toLowerCase();

        const dupUser = db
          .prepare(
            `SELECT id, username, is_active, wecom_userid FROM users
             WHERE LOWER(username) = LOWER(?) OR LOWER(wecom_userid) = LOWER(?)`
          )
          .get(loginUsername, uid) as
          | { id: number; username: string; is_active: number; wecom_userid: string | null }
          | undefined;
        if (dupUser) {
          const reason =
            dupUser.is_active !== 1
              ? `系统已存在同名已停用账号 ${dupUser.username}，请在「账号与 RBAC」重新启用并绑定`
              : `账号 ${dupUser.username} 或企微 ${uid} 已存在`;
          skipped.push({ userid: uid, name, reason });
          continue;
        }

        const finalExpLevel = expLevel || '工程师';
        const bench = getLevelBenchmark(finalExpLevel);
        const rate = bench.benchmarkRate;
        let engineerId: number | null = null;
        if (willCreateEngineer) {
          if (cleanEmpNo) {
            const dupEng = db
              .prepare(`SELECT id FROM engineers WHERE LOWER(engineer_code) = LOWER(?)`)
              .get(cleanEmpNo);
            if (dupEng) {
              skipped.push({ userid: uid, name, reason: `工程师工号 ${cleanEmpNo} 已存在` });
              continue;
            }
          }
          if (resourceType === 'CORE' && homeBusiness) {
            db.prepare(`INSERT OR IGNORE INTO business_lines (name, is_active) VALUES (?, 1)`).run(homeBusiness);
          }
          const engCode = cleanEmpNo || nextCode('ENG', 'engineers', 'engineer_code');
          const er = db
            .prepare(
              `INSERT INTO engineers
                (engineer_code, name, job_role, exp_level, resource_type, home_business, standard_rate, status, hire_date, notes)
               VALUES (?, ?, ?, ?, ?, ?, ?, '在岗', ?, '企微通讯录同步建档')`
            )
            .run(engCode, name, jobRole, finalExpLevel, resourceType, homeBusiness, rate, todayStr);
          engineerId = Number(er.lastInsertRowid);
        }

        const customInitPwd = String(imp.initialPassword || '').trim();
        if (customInitPwd && customInitPwd.length < 6) {
          throw new Error(`成员「${name}」指定的初始密码长度不能少于 6 位`);
        }
        const rawPassword =
          customInitPwd.length >= 6 ? customInitPwd : DEFAULT_INITIAL_PASSWORD;

        const impDeptIdsJson = Array.isArray(imp.deptIds)
          ? JSON.stringify(imp.deptIds.map((x: any) => Number(x)).filter((n: number) => Number.isFinite(n) && n > 0))
          : '[]';

        db.prepare(
          `INSERT INTO users (username, password_hash, display_name, role, engineer_id, department, is_active, wecom_userid, wecom_bound_at, wecom_dept_ids)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
        ).run(
          loginUsername,
          hashPassword(rawPassword),
          name,
          role,
          engineerId,
          String(imp.department || ''),
          uid,
          nowStr,
          impDeptIdsJson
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
          const targetUser = db
            .prepare(`SELECT engineer_id FROM users WHERE id = ?`)
            .get(uid) as { engineer_id: number | null } | undefined;
          const upd = db
            .prepare(`UPDATE users SET is_active = 0, token_version = token_version + 1 WHERE id = ? AND is_active = 1`)
            .run(uid);
          if (upd.changes > 0) {
            deactivatedCount += 1;
            if (targetUser?.engineer_id) {
              db.prepare(`UPDATE engineers SET is_active = 0 WHERE id = ?`).run(targetUser.engineer_id);
            }
          }
        }
      }

      writeAuditLog({
        module: '企业微信集成',
        action: '执行通讯录同步',
        targetCode: 'WECOM_SYNC',
        detail: `绑定已有账号 ${boundCount} 人，新导入建档 ${importedCount} 人，停用离职账号 ${deactivatedCount} 人${
          skipped.length > 0 ? `，跳过 ${skipped.length} 人` : ''
        }`,
        operatorName: req.user!.displayName,
        operatorRole: req.user!.role,
      });

      db.exec('COMMIT');
      res.json({ ok: true, boundCount, importedCount, deactivatedCount, skipped });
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
