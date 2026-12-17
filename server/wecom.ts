import { db } from './db.js';
import { getCurrentMonthCode, getCurrentWeekCode, getLocalDateStr } from '../src/shared/domain.js';

export interface WecomConfigRow {
  id: number;
  enabled: number;
  corp_id: string;
  agent_id: string;
  app_secret: string;
  base_url: string;
  verify_filename: string;
  verify_content: string;
  sync_dept_ids: string;
  notify_enabled: number;
  remind_friday_enabled: number;
  remind_friday_hour: number;
  remind_monthend_enabled: number;
  remind_monthend_hour: number;
  updated_at: string;
}

export function getWecomConfig(): WecomConfigRow {
  const row = db.prepare(`SELECT * FROM wecom_config WHERE id = 1`).get() as unknown as
    | WecomConfigRow
    | undefined;
  if (row) return row;
  db.prepare(`INSERT OR IGNORE INTO wecom_config (id) VALUES (1)`).run();
  return db.prepare(`SELECT * FROM wecom_config WHERE id = 1`).get() as unknown as WecomConfigRow;
}

export function isWecomReady(cfg: WecomConfigRow = getWecomConfig()): boolean {
  return Boolean(
    cfg.enabled === 1 &&
      cfg.corp_id.trim() &&
      cfg.agent_id.trim() &&
      cfg.app_secret.trim()
  );
}

let cachedTokenKey = '';
let cachedAccessToken = '';
let cachedTokenExpiresAt = 0;
let tokenRefreshPromise: Promise<string> | null = null;

function invalidateWecomTokenCache(): void {
  cachedTokenKey = '';
  cachedAccessToken = '';
  cachedTokenExpiresAt = 0;
}

const WECOM_TOKEN_RETRY_CODES = new Set([40001, 40014, 42001]);

async function fetchWecomJsonWithTokenRetry<T extends { errcode?: number }>(
  buildUrl: (token: string) => string,
  init?: RequestInit
): Promise<{ ok: boolean; status: number; data: T }> {
  let token = await getWecomAccessToken();
  let resp = await fetch(buildUrl(token), {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(6000),
  });
  let data = (await resp.json()) as T;
  if (WECOM_TOKEN_RETRY_CODES.has(Number(data?.errcode))) {
    invalidateWecomTokenCache();
    token = await getWecomAccessToken(true);
    resp = await fetch(buildUrl(token), {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(6000),
    });
    data = (await resp.json()) as T;
  }
  return { ok: resp.ok, status: resp.status, data };
}

export async function getWecomAccessToken(forceRefresh = false): Promise<string> {
  const cfg = getWecomConfig();
  if (!cfg.corp_id.trim() || !cfg.app_secret.trim()) {
    throw new Error('企业微信 CorpID 或 AppSecret 尚未配置');
  }
  const key = `${cfg.corp_id.trim()}:${cfg.app_secret.trim()}`;
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    !forceRefresh &&
    cachedTokenKey === key &&
    cachedAccessToken &&
    cachedTokenExpiresAt - 300 > nowSec
  ) {
    return cachedAccessToken;
  }

  if (tokenRefreshPromise) {
    return tokenRefreshPromise;
  }

  tokenRefreshPromise = (async () => {
    const url = `https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${encodeURIComponent(
      cfg.corp_id.trim()
    )}&corpsecret=${encodeURIComponent(cfg.app_secret.trim())}`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(6000) });
    const data = (await resp.json()) as {
      errcode?: number;
      errmsg?: string;
      access_token?: string;
      expires_in?: number;
    };
    if (!resp.ok || data.errcode !== 0 || !data.access_token) {
      throw new Error(
        `获取企业微信 access_token 失败 (${data.errcode ?? resp.status}): ${data.errmsg || '未知错误'}`
      );
    }
    cachedTokenKey = key;
    cachedAccessToken = data.access_token;
    cachedTokenExpiresAt = Math.floor(Date.now() / 1000) + Number(data.expires_in || 7200);
    return cachedAccessToken;
  })();

  try {
    return await tokenRefreshPromise;
  } finally {
    tokenRefreshPromise = null;
  }
}

export async function getWecomUserIdByCode(code: string): Promise<string> {
  const cleanCode = String(code || '').trim();
  if (!cleanCode) throw new Error('缺少授权 code');

  const mockPrefix = process.env.ERS_WECOM_MOCK_CODE_PREFIX;
  if (mockPrefix && process.env.NODE_ENV !== 'production' && cleanCode.startsWith(mockPrefix)) {
    const mocked = cleanCode.slice(mockPrefix.length).trim();
    if (!mocked) throw new Error('Mock code 缺少 userid');
    return mocked;
  }

  const { ok, status, data } = await fetchWecomJsonWithTokenRetry<{
    errcode?: number;
    errmsg?: string;
    userid?: string;
    UserId?: string;
    openid?: string;
  }>(
    (token) =>
      `https://qyapi.weixin.qq.com/cgi-bin/auth/getuserinfo?access_token=${encodeURIComponent(
        token
      )}&code=${encodeURIComponent(cleanCode)}`
  );
  if (!ok || data.errcode !== 0) {
    throw new Error(
      `企微授权换取身份失败 (${data.errcode ?? status}): ${data.errmsg || 'code 无效或已过期'}`
    );
  }
  const uid = String(data.userid || data.UserId || '').trim();
  if (!uid) {
    throw new Error('非本企业内部成员（仅获取到 openid，未获取到 userid）');
  }
  return uid;
}

export interface WecomDepartment {
  id: number;
  name: string;
  parentid: number;
  order: number;
}

function isDemoWecomFallback(): boolean {
  if (process.env.ERS_DEMO_MODE !== 'true') return false;
  const cfg = getWecomConfig();
  return !cfg.corp_id.trim() || !cfg.app_secret.trim();
}

const DEMO_WECOM_DEPARTMENTS: WecomDepartment[] = [
  { id: 2, name: 'Colibri Group', parentid: 1, order: 10000 },
  { id: 10, name: '深圳科瑞研发中心', parentid: 2, order: 9000 },
  { id: 20, name: '苏州科瑞', parentid: 2, order: 8000 },
  { id: 30, name: '成都鹰诺', parentid: 2, order: 7000 },
  { id: 40, name: '集团总部职能', parentid: 2, order: 6000 },
  { id: 101, name: '新能源装备事业部', parentid: 10, order: 9500 },
  { id: 102, name: '3C自动化事业部', parentid: 10, order: 9000 },
  { id: 103, name: '半导体封装事业部', parentid: 10, order: 8500 },
  { id: 104, name: '平台软件与视觉部', parentid: 10, order: 8000 },
  { id: 1011, name: '锂电机械设计一组', parentid: 101, order: 9000 },
  { id: 1012, name: '锂电机械设计二组', parentid: 101, order: 8500 },
  { id: 1013, name: '锂电电气控制组', parentid: 101, order: 8000 },
  { id: 1021, name: '3C精密机构组', parentid: 102, order: 9000 },
  { id: 1022, name: '3C测试验证组', parentid: 102, order: 8500 },
  { id: 1031, name: '固晶邦定机械组', parentid: 103, order: 9000 },
  { id: 1032, name: '半导体运动控制组', parentid: 103, order: 8500 },
  { id: 1041, name: '视觉算法组', parentid: 104, order: 9000 },
  { id: 1042, name: '运动控制软件组', parentid: 104, order: 8500 },
  { id: 1043, name: '工业信息化组', parentid: 104, order: 8000 },
  { id: 201, name: '苏州研发工程部', parentid: 20, order: 9000 },
  { id: 2011, name: '苏州机械设计组', parentid: 201, order: 9000 },
  { id: 2012, name: '苏州电气自动化组', parentid: 201, order: 8500 },
  { id: 301, name: '成都精密治具研发部', parentid: 30, order: 9000 },
  { id: 401, name: '人力资源管理部', parentid: 40, order: 9000 },
  { id: 402, name: 'IT信息管理部', parentid: 40, order: 8500 },
];

const DEMO_WECOM_USERS: WecomMemberBasic[] = [
  { userid: 'linzhiyuan', name: '林致远', department: [101, 1011] },
  { userid: 'suwanqing', name: '苏婉清', department: [103, 1032] },
  { userid: 'zhouhaoran', name: '周浩然', department: [101, 1012] },
  { userid: 'xusiqi', name: '许思琪', department: [104, 1041] },
  { userid: 'pm_chen', name: '陈峰', department: [101] },
  { userid: 'dispatcher', name: '王敏', department: [10] },
  { userid: 'zhangminghao', name: '张明浩', department: [1013] },
  { userid: 'liuyuting', name: '刘雨婷', department: [1042] },
  { userid: 'chenzexi', name: '陈泽西', department: [1021] },
  { userid: 'huangjiawei', name: '黄家伟', department: [2011] },
  { userid: 'wuhongyu', name: '吴宏宇', department: [301] },
];

export async function listWecomDepartments(): Promise<WecomDepartment[]> {
  if (isDemoWecomFallback()) {
    return DEMO_WECOM_DEPARTMENTS;
  }
  const { ok, data } = await fetchWecomJsonWithTokenRetry<{
    errcode?: number;
    errmsg?: string;
    department_id?: { id: number; parentid: number; order: number }[];
  }>(
    (token) =>
      `https://qyapi.weixin.qq.com/cgi-bin/department/simplelist?access_token=${encodeURIComponent(token)}`
  );
  if (ok && data.errcode === 0 && Array.isArray(data.department_id)) {
    // 尝试补充部门名称（若接口有权限）
    try {
      const fRes = await fetchWecomJsonWithTokenRetry<{
        errcode?: number;
        department?: WecomDepartment[];
      }>(
        (token) =>
          `https://qyapi.weixin.qq.com/cgi-bin/department/list?access_token=${encodeURIComponent(token)}`
      );
      if (fRes.ok && fRes.data.errcode === 0 && Array.isArray(fRes.data.department)) {
        return fRes.data.department;
      }
    } catch {
      // ignore fallback to simplelist
    }
    return data.department_id.map((d) => ({
      id: d.id,
      name: d.id === 1 ? '全公司 / 根部门' : `部门 #${d.id}`,
      parentid: d.parentid,
      order: d.order,
    }));
  }

  const lRes = await fetchWecomJsonWithTokenRetry<{
    errcode?: number;
    errmsg?: string;
    department?: WecomDepartment[];
  }>(
    (token) =>
      `https://qyapi.weixin.qq.com/cgi-bin/department/list?access_token=${encodeURIComponent(token)}`
  );
  if (!lRes.ok || lRes.data.errcode !== 0 || !Array.isArray(lRes.data.department)) {
    throw new Error(
      `拉取企业微信部门列表失败 (${lRes.data.errcode ?? lRes.status}): ${lRes.data.errmsg || '请确认应用可见范围及通讯录权限'}`
    );
  }
  return lRes.data.department;
}

export interface WecomMemberBasic {
  userid: string;
  name: string;
  department: number[];
}

export async function listWecomDepartmentUsers(deptIds: number[]): Promise<WecomMemberBasic[]> {
  if (isDemoWecomFallback()) {
    const allowed = new Set<number>(deptIds.length > 0 ? deptIds : [2]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const d of DEMO_WECOM_DEPARTMENTS) {
        if (allowed.has(d.parentid) && !allowed.has(d.id)) {
          allowed.add(d.id);
          changed = true;
        }
      }
    }
    return DEMO_WECOM_USERS.filter((u) => u.department.some((did) => allowed.has(did)));
  }
  const seen = new Map<string, WecomMemberBasic>();
  const targets = deptIds.length > 0 ? deptIds : [1];

  for (const deptId of targets) {
    const { ok, status, data } = await fetchWecomJsonWithTokenRetry<{
      errcode?: number;
      errmsg?: string;
      userlist?: { userid: string; name?: string; department?: number[] }[];
    }>(
      (token) =>
        `https://qyapi.weixin.qq.com/cgi-bin/user/simplelist?access_token=${encodeURIComponent(
          token
        )}&department_id=${encodeURIComponent(String(deptId))}&fetch_child=1`
    );
    if (!ok || data.errcode !== 0) {
      throw new Error(
        `拉取部门 #${deptId} 成员失败 (${data.errcode ?? status}): ${data.errmsg || '请确认该部门在应用可见范围内'}`
      );
    }
    for (const u of data.userlist || []) {
      const uid = String(u.userid || '').trim();
      if (!uid) continue;
      if (!seen.has(uid)) {
        seen.set(uid, {
          userid: uid,
          name: String(u.name || uid).trim(),
          department: Array.isArray(u.department) ? u.department : [deptId],
        });
      }
    }
  }
  return Array.from(seen.values());
}

export interface WecomRecipient {
  userId?: number | null;
  displayName?: string;
  wecomUserid: string;
}

export async function sendWecomTextCard(params: {
  toUsers: WecomRecipient[];
  title: string;
  description: string;
  tab: string;
  eventType: string;
  bizKey?: string;
  btntxt?: string;
  bypassEnabledCheck?: boolean;
}): Promise<{ sentCount: number; failedCount: number }> {
  const cfg = getWecomConfig();
  const hasCreds = Boolean(cfg.corp_id.trim() && cfg.agent_id.trim() && cfg.app_secret.trim());
  if (params.bypassEnabledCheck ? !hasCreds : !isWecomReady(cfg) || cfg.notify_enabled !== 1) {
    return { sentCount: 0, failedCount: 0 };
  }
  const cleanUsers = params.toUsers.filter((u) => String(u.wecomUserid || '').trim() !== '');
  if (cleanUsers.length === 0) return { sentCount: 0, failedCount: 0 };

  const baseUrl = (cfg.base_url || 'https://dispatch.colibri.com.cn:15081').replace(/\/+$/, '');
  const jumpUrl = `${baseUrl}/?tab=${encodeURIComponent(params.tab)}`;

  try {
    await getWecomAccessToken();
  } catch (err: any) {
    const errMsg = err?.message || '获取 token 失败';
    for (const u of cleanUsers) {
      db.prepare(
        `INSERT INTO wecom_notify_logs (event_type, biz_key, receiver_user_id, receiver_name, wecom_userid, title, content, status, error_msg)
         VALUES (?, ?, ?, ?, ?, ?, ?, '失败', ?)`
      ).run(
        params.eventType,
        params.bizKey || '',
        u.userId ?? null,
        u.displayName || '',
        u.wecomUserid,
        params.title,
        params.description,
        errMsg
      );
    }
    return { sentCount: 0, failedCount: cleanUsers.length };
  }

  let sentCount = 0;
  let failedCount = 0;
  for (const u of cleanUsers) {
    try {
      const { ok, status, data: resData } = await fetchWecomJsonWithTokenRetry<{
        errcode?: number;
        errmsg?: string;
      }>(
        (token) =>
          `https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            touser: u.wecomUserid,
            msgtype: 'textcard',
            agentid: Number(cfg.agent_id),
            textcard: {
              title: params.title,
              description: params.description,
              url: jumpUrl,
              btntxt: params.btntxt || '进入处理',
            },
          }),
          signal: AbortSignal.timeout(6000),
        }
      );
      if (!ok || resData.errcode !== 0) {
        failedCount += 1;
        db.prepare(
          `INSERT INTO wecom_notify_logs (event_type, biz_key, receiver_user_id, receiver_name, wecom_userid, title, content, status, error_msg)
           VALUES (?, ?, ?, ?, ?, ?, ?, '失败', ?)`
        ).run(
          params.eventType,
          params.bizKey || '',
          u.userId ?? null,
          u.displayName || '',
          u.wecomUserid,
          params.title,
          params.description,
          `${resData.errcode ?? status}: ${resData.errmsg || '发送失败'}`
        );
      } else {
        sentCount += 1;
        db.prepare(
          `INSERT INTO wecom_notify_logs (event_type, biz_key, receiver_user_id, receiver_name, wecom_userid, title, content, status, error_msg)
           VALUES (?, ?, ?, ?, ?, ?, ?, '成功', '')`
        ).run(
          params.eventType,
          params.bizKey || '',
          u.userId ?? null,
          u.displayName || '',
          u.wecomUserid,
          params.title,
          params.description
        );
      }
    } catch (err: any) {
      failedCount += 1;
      db.prepare(
        `INSERT INTO wecom_notify_logs (event_type, biz_key, receiver_user_id, receiver_name, wecom_userid, title, content, status, error_msg)
         VALUES (?, ?, ?, ?, ?, ?, ?, '失败', ?)`
      ).run(
        params.eventType,
        params.bizKey || '',
        u.userId ?? null,
        u.displayName || '',
        u.wecomUserid,
        params.title,
        params.description,
        err?.message || '网络异常'
      );
    }
  }
  return { sentCount, failedCount };
}

function getBoundUsersByIds(userIds: number[]): WecomRecipient[] {
  const valid = userIds.filter((id) => Number.isFinite(id) && id > 0);
  if (valid.length === 0) return [];
  const placeholders = valid.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT id, display_name, wecom_userid
       FROM users
       WHERE id IN (${placeholders}) AND is_active = 1 AND wecom_userid IS NOT NULL AND wecom_userid != ''`
    )
    .all(...valid) as { id: number; display_name: string; wecom_userid: string }[];
  return rows.map((r) => ({
    userId: r.id,
    displayName: r.display_name,
    wecomUserid: r.wecom_userid,
  }));
}

function getBoundUsersByRoles(roles: string[]): WecomRecipient[] {
  if (roles.length === 0) return [];
  const placeholders = roles.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT id, display_name, wecom_userid
       FROM users
       WHERE role IN (${placeholders}) AND is_active = 1 AND wecom_userid IS NOT NULL AND wecom_userid != ''`
    )
    .all(...roles) as { id: number; display_name: string; wecom_userid: string }[];
  return rows.map((r) => ({
    userId: r.id,
    displayName: r.display_name,
    wecomUserid: r.wecom_userid,
  }));
}

function getBoundUsersByEngineerId(engineerId: number): WecomRecipient[] {
  const rows = db
    .prepare(
      `SELECT id, display_name, wecom_userid
       FROM users
       WHERE engineer_id = ? AND is_active = 1 AND wecom_userid IS NOT NULL AND wecom_userid != ''`
    )
    .all(engineerId) as { id: number; display_name: string; wecom_userid: string }[];
  return rows.map((r) => ({
    userId: r.id,
    displayName: r.display_name,
    wecomUserid: r.wecom_userid,
  }));
}

export function notifyTimesheetPendingReview(params: {
  timesheetId: number;
  engineerName: string;
  projectId: number | null;
  projectName?: string;
  workDate: string;
  hours: number;
  reason: string;
}): void {
  const targets =
    params.projectId && params.projectId > 0
      ? (() => {
          const p = db
            .prepare(`SELECT pm_user_id FROM projects WHERE id = ?`)
            .get(params.projectId) as { pm_user_id: number | null } | undefined;
          return p?.pm_user_id
            ? getBoundUsersByIds([Number(p.pm_user_id)])
            : getBoundUsersByRoles(['admin']);
        })()
      : getBoundUsersByRoles(['dispatcher', 'admin']);

  if (targets.length === 0) return;
  const projLabel = params.projectName || (params.projectId ? `项目 #${params.projectId}` : '非项目工时');
  void sendWecomTextCard({
    toUsers: targets,
    title: `工时待审批：${params.engineerName}（${params.hours}h）`,
    description: `项目：${projLabel}\n日期：${params.workDate}\n触发原因：${params.reason}`,
    tab: 'timesheets',
    eventType: 'timesheet_pending',
    bizKey: `ts_${params.timesheetId}`,
    btntxt: '立即审批',
  }).catch((err) => console.error('[WeCom Notify Error]', err));
}

export function notifyTimesheetReviewed(params: {
  timesheetId: number;
  engineerId: number;
  decision: string;
  workDate: string;
  hours: number;
  reviewerName: string;
  comment?: string;
}): void {
  const targets = getBoundUsersByEngineerId(params.engineerId);
  if (targets.length === 0) return;
  void sendWecomTextCard({
    toUsers: targets,
    title: `工时审批${params.decision}（${params.workDate} · ${params.hours}h）`,
    description: `审批人：${params.reviewerName}\n结果：${params.decision}${
      params.comment ? `\n说明：${params.comment}` : ''
    }`,
    tab: 'timesheets',
    eventType: 'timesheet_reviewed',
    bizKey: `ts_rev_${params.timesheetId}`,
    btntxt: '查看详情',
  }).catch((err) => console.error('[WeCom Notify Error]', err));
}

export function notifyDispatchAssigned(params: {
  dispatchCode?: string;
  engineerId: number;
  projectName: string;
  weekCode: string;
  hours: number;
  jobRole: string;
  stageName?: string;
}): void {
  const targets = getBoundUsersByEngineerId(params.engineerId);
  if (targets.length === 0) return;
  void sendWecomTextCard({
    toUsers: targets,
    title: `新派工任务：${params.projectName}`,
    description: `派工周次：${params.weekCode}\n承担岗位：${params.jobRole}${
      params.stageName ? `（${params.stageName}）` : ''
    }\n计划工时：${params.hours}h`,
    tab: 'timesheets',
    eventType: 'dispatch_assigned',
    bizKey: params.dispatchCode
      ? `disp_${params.dispatchCode}`
      : `disp_${params.engineerId}_${params.weekCode}`,
    btntxt: '前往报工',
  }).catch((err) => console.error('[WeCom Notify Error]', err));
}

export function notifyBorrowSubmitted(params: {
  approvalCode: string;
  engineerName: string;
  fromBusiness: string;
  toProjectName: string;
  startDate: string;
  expectedReturnDate: string;
}): void {
  const targets = getBoundUsersByRoles(['dispatcher', 'admin']);
  if (targets.length === 0) return;
  void sendWecomTextCard({
    toUsers: targets,
    title: `Core 跨业务借用待审批：${params.engineerName}`,
    description: `单号：${params.approvalCode}\n归属：${params.fromBusiness} → 目标：${params.toProjectName}\n借用期：${params.startDate} ~ ${params.expectedReturnDate}`,
    tab: 'dispatch',
    eventType: 'borrow_submitted',
    bizKey: params.approvalCode,
    btntxt: '前往审批',
  }).catch((err) => console.error('[WeCom Notify Error]', err));
}

export function notifyBorrowReviewed(params: {
  approvalCode: string;
  engineerId: number;
  engineerName: string;
  toProjectName: string;
  decision: string;
  reviewerName: string;
}): void {
  const targets = getBoundUsersByEngineerId(params.engineerId);
  if (targets.length === 0) return;
  void sendWecomTextCard({
    toUsers: targets,
    title: `Core 借用审批${params.decision}：${params.toProjectName}`,
    description: `单号：${params.approvalCode}\n人员：${params.engineerName}\n审批人：${params.reviewerName}`,
    tab: 'projects',
    eventType: 'borrow_reviewed',
    bizKey: `${params.approvalCode}_${params.decision}`,
    btntxt: '查看项目',
  }).catch((err) => console.error('[WeCom Notify Error]', err));
}

function getShanghaiClock(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const getPart = (t: string) => parts.find((p) => p.type === t)?.value || '';
  const year = Number(getPart('year'));
  const month = Number(getPart('month'));
  const day = Number(getPart('day'));
  const hour = Number(getPart('hour')) % 24;
  const wdStr = getPart('weekday');
  const wdMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  const dayOfWeek = wdMap[wdStr] ?? now.getDay();
  const todayStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const monthCode = `${year}-${String(month).padStart(2, '0')}`;
  return { year, month, day, dayOfWeek, hour, todayStr, monthCode };
}

function shouldSkipReminderSend(eventType: string, bizKey: string, receiverUserId: number): boolean {
  const sent = db
    .prepare(
      `SELECT 1 FROM wecom_notify_logs
       WHERE event_type = ? AND biz_key = ? AND receiver_user_id = ? AND status = '成功'
       LIMIT 1`
    )
    .get(eventType, bizKey, receiverUserId);
  if (sent) return true;
  const failAgg = db
    .prepare(
      `SELECT COUNT(*) as cnt FROM wecom_notify_logs
       WHERE event_type = ? AND biz_key = ? AND receiver_user_id = ? AND status = '失败'`
    )
    .get(eventType, bizKey, receiverUserId) as { cnt: number };
  return Number(failAgg?.cnt || 0) >= 3;
}

let reminderInFlight = false;

async function runWecomRemindersTick(): Promise<void> {
  if (process.env.ERS_DISABLE_WECOM_SCHEDULER === '1' || reminderInFlight) return;
  reminderInFlight = true;
  try {
    const cfg = getWecomConfig();
    if (!isWecomReady(cfg) || cfg.notify_enabled !== 1) return;

    const { year, month, day, dayOfWeek, hour, monthCode } = getShanghaiClock();
    const fridayHour = Number.isFinite(Number(cfg.remind_friday_hour))
      ? Number(cfg.remind_friday_hour ?? 16)
      : 16;
    const monthendHour = Number.isFinite(Number(cfg.remind_monthend_hour))
      ? Number(cfg.remind_monthend_hour ?? 10)
      : 10;

    // 1. 周五下午提醒未补全本周工时的工程师（本周累计 < 32h）
    if (cfg.remind_friday_enabled === 1 && dayOfWeek === 5 && hour >= fridayHour) {
      const weekCode = getCurrentWeekCode();
      const bizKey = `friday_${weekCode}`;
      const engUsers = db
        .prepare(
          `SELECT u.id as user_id, u.display_name, u.wecom_userid, u.engineer_id,
                  COALESCE((
                    SELECT SUM(t.hours) FROM timesheets t
                    WHERE t.engineer_id = u.engineer_id AND t.week_code = ? AND t.status != '驳回'
                  ), 0) as week_hours
           FROM users u
           JOIN engineers e ON e.id = u.engineer_id
           WHERE u.role = 'engineer' AND u.is_active = 1
             AND u.wecom_userid IS NOT NULL AND u.wecom_userid != ''
             AND e.status != '休假'`
        )
        .all(weekCode) as {
        user_id: number;
        display_name: string;
        wecom_userid: string;
        engineer_id: number;
        week_hours: number;
      }[];

      for (const eu of engUsers) {
        if (Number(eu.week_hours || 0) >= 32) continue;
        if (shouldSkipReminderSend('friday_remind', bizKey, eu.user_id)) continue;
        await sendWecomTextCard({
          toUsers: [{ userId: eu.user_id, displayName: eu.display_name, wecomUserid: eu.wecom_userid }],
          title: `周五报工提醒（${weekCode}）`,
          description: `您本周已填报工时 ${Number(eu.week_hours || 0)}h，请在下班前及时补全本周工时记录。`,
          tab: 'timesheets',
          eventType: 'friday_remind',
          bizKey,
          btntxt: '立即补报',
        });
      }
    }

    // 2. 月底最后 2 天提醒 PM（以及调度/管理员的非项目工时）清理当月待审工时
    const lastDayOfMonth = new Date(year, month, 0).getDate();
    if (cfg.remind_monthend_enabled === 1 && day >= lastDayOfMonth - 1 && hour >= monthendHour) {
      const bizKey = `monthend_${monthCode}`;
      const pmPending = db
        .prepare(
          `SELECT u.id as user_id, u.display_name, u.wecom_userid, COUNT(t.id) as pending_cnt
           FROM timesheets t
           JOIN projects p ON p.id = t.project_id
           JOIN users u ON u.id = p.pm_user_id
           WHERE t.status = '待审'
             AND substr(TRIM(t.work_date), 1, 7) = ?
             AND u.is_active = 1
             AND u.wecom_userid IS NOT NULL AND u.wecom_userid != ''
           GROUP BY u.id`
        )
        .all(monthCode) as {
        user_id: number;
        display_name: string;
        wecom_userid: string;
        pending_cnt: number;
      }[];

      for (const pm of pmPending) {
        if (shouldSkipReminderSend('monthend_remind', bizKey, pm.user_id)) continue;
        await sendWecomTextCard({
          toUsers: [{ userId: pm.user_id, displayName: pm.display_name, wecomUserid: pm.wecom_userid }],
          title: `月底待审工时清零提醒（${monthCode}）`,
          description: `您负责的项目尚有 ${pm.pending_cnt} 笔待审工时，请在月底前及时审批，以免影响项目归档与月度考勤锁账。`,
          tab: 'timesheets',
          eventType: 'monthend_remind',
          bizKey,
          btntxt: '前往审批',
        });
      }

      const nonProjPending = db
        .prepare(
          `SELECT COUNT(*) as cnt FROM timesheets
           WHERE status = '待审' AND project_id IS NULL AND substr(TRIM(work_date), 1, 7) = ?`
        )
        .get(monthCode) as { cnt: number };
      if (Number(nonProjPending?.cnt || 0) > 0) {
        const nonProjBizKey = `monthend_nonproj_${monthCode}`;
        const dispatchAdmins = getBoundUsersByRoles(['dispatcher', 'admin']);
        for (const da of dispatchAdmins) {
          if (!da.userId || shouldSkipReminderSend('monthend_remind', nonProjBizKey, da.userId)) continue;
          await sendWecomTextCard({
            toUsers: [da],
            title: `月底非项目待审工时提醒（${monthCode}）`,
            description: `系统尚有 ${nonProjPending.cnt} 笔非项目待审工时待调度/管理员处理，请及时审批以免影响月度考勤锁账。`,
            tab: 'timesheets',
            eventType: 'monthend_remind',
            bizKey: nonProjBizKey,
            btntxt: '前往审批',
          });
        }
      }
    }
  } finally {
    reminderInFlight = false;
  }
}

let schedulerStarted = false;
export function startWecomReminderScheduler(): { stop: () => void } {
  if (schedulerStarted || process.env.ERS_DISABLE_WECOM_SCHEDULER === '1') {
    return { stop: () => {} };
  }
  schedulerStarted = true;
  const timer = setInterval(() => {
    void runWecomRemindersTick().catch((err) => {
      console.error('[WeCom Reminder Error]', err);
    });
  }, 15 * 60 * 1000);
  timer.unref();
  return {
    stop: () => {
      clearInterval(timer);
      schedulerStarted = false;
    },
  };
}
