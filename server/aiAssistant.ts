import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from './db.js';
import type { AuthPayload } from './auth.js';
import {
  executeAiTool,
  getToolsForRole,
  searchKnowledgeForRole,
  type ManualCitation,
  type ToolExecutionResult,
} from './aiTools.js';
import { ROLE_LABELS, type UserRole } from '../src/shared/domain.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KNOWLEDGE_PATH = path.resolve(__dirname, '..', 'docs', 'system-knowledge.json');

let cachedKnowledgeMtime = 0;
let cachedKnowledge: any = null;

function loadSystemKnowledge(): any {
  try {
    if (!fs.existsSync(KNOWLEDGE_PATH)) return null;
    const stat = fs.statSync(KNOWLEDGE_PATH);
    if (!cachedKnowledge || stat.mtimeMs !== cachedKnowledgeMtime) {
      cachedKnowledge = JSON.parse(fs.readFileSync(KNOWLEDGE_PATH, 'utf8'));
      cachedKnowledgeMtime = stat.mtimeMs;
    }
    return cachedKnowledge;
  } catch {
    return null;
  }
}

export interface SuggestedNav {
  tabKey: string;
  label: string;
}

export type AiStreamEvent =
  | { type: 'session'; sessionId: number; title: string }
  | { type: 'tool'; name: string; label: string }
  | { type: 'delta'; text: string }
  | {
      type: 'done';
      sessionId: number;
      sourceMode: 'llm' | 'local_fallback';
      modelName: string;
      toolsUsed: string[];
      citations: ManualCitation[];
      suggestedNavs: SuggestedNav[];
      fullText: string;
    };

export interface AiLlmConfigRow {
  enabled: number;
  api_base_url: string;
  api_key: string;
  model_name: string;
  timeout_ms: number;
}

export function getAiLlmConfig(): AiLlmConfigRow {
  const row = db.prepare(`SELECT * FROM ai_llm_config WHERE id = 1`).get() as
    | AiLlmConfigRow
    | undefined;
  return (
    row || {
      enabled: 0,
      api_base_url: 'https://api.deepseek.com/v1',
      api_key: '',
      model_name: 'deepseek-chat',
      timeout_ms: 15000,
    }
  );
}

export function isLlmReady(cfg = getAiLlmConfig()): boolean {
  return Number(cfg.enabled) === 1 && Boolean(String(cfg.api_key || '').trim());
}

function decodeHexIpv4Pair(hiHex: string, loHex: string): string {
  const hi = parseInt(hiHex, 16);
  const lo = parseInt(loHex, 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isPrivateOrReservedIp(rawIp: string): boolean {
  let ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  if (!ip) return true;

  // Handle ::ffff:a.b.c.d, ::ffff:XXXX:XXXX, and IPv4-translated ::ffff:0:a.b.c.d / ::ffff:0:XXXX:XXXX
  if (ip.startsWith('::ffff:')) {
    let tail = ip.slice('::ffff:'.length);
    if (tail.startsWith('0:')) tail = tail.slice(2);
    if (net.isIPv4(tail)) {
      ip = tail;
    } else {
      const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
      if (hexMatch) ip = decodeHexIpv4Pair(hexMatch[1], hexMatch[2]);
    }
  } else if (ip.startsWith('64:ff9b::') || ip.startsWith('64:ff9b:1:')) {
    return true; // NAT64 well-known / local-use IPv4-embedded prefixes
  } else if (ip.startsWith('::') && ip !== '::' && ip !== '::1') {
    const tail = ip.slice(2);
    if (net.isIPv4(tail)) {
      ip = tail; // IPv4-compatible ::a.b.c.d
    } else if (/^[0-9a-f]{1,4}$/.test(tail)) {
      return true; // ::0.0.x.y (0.0.0.0/8 IPv4-compatible)
    } else {
      const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
      if (hexMatch) ip = decodeHexIpv4Pair(hexMatch[1], hexMatch[2]);
    }
  }

  if (net.isIPv4(ip)) {
    const octets = ip.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
    return false;
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (/^f[cd][0-9a-f]{0,2}:/.test(ip)) return true; // fc00::/7 unique local
    if (/^fe[89ab][0-9a-f]:/.test(ip)) return true; // fe80::/10 link-local
    if (/^fe[c-f][0-9a-f]:/.test(ip)) return true; // fec0::/10 deprecated site-local
    if (/^ff[0-9a-f]{2}:/.test(ip)) return true; // ff00::/8 multicast
    if (/^0*100::/.test(ip)) return true; // 100::/64 discard-only
    if (/^2001:0*db8:/.test(ip)) return true; // 2001:db8::/32 documentation
    if (ip.startsWith('2002:')) {
      const expandIpv6Groups = (addr: string): string[] | null => {
        const parts = addr.split('::');
        if (parts.length > 2) return null;
        const left = parts[0] ? parts[0].split(':') : [];
        const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
        if (parts.length === 1) return left.length === 8 ? left : null;
        const missing = 8 - (left.length + right.length);
        if (missing < 1) return null;
        return [...left, ...Array(missing).fill('0'), ...right];
      };
      const groups = expandIpv6Groups(ip);
      if (groups && isPrivateOrReservedIp(decodeHexIpv4Pair(groups[1], groups[2]))) {
        return true;
      }
    }
    return false;
  }
  return false;
}

export function validateExternalLlmBaseUrl(
  rawUrl: string
): { ok: true; normalizedUrl: string } | { ok: false; error: string } {
  const normalizedUrl = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!normalizedUrl) {
    return { ok: false, error: 'AI 接口地址不能为空' };
  }
  try {
    const parsedUrl = new URL(normalizedUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return { ok: false, error: 'AI 接口地址仅支持 http 或 https 协议' };
    }
    if (process.env.ERS_ALLOW_PRIVATE_LLM !== '1') {
      const host = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
      const isIpLiteral = net.isIP(host) !== 0;
      const isPrivateOrLocal =
        host === 'localhost' ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        (isIpLiteral && isPrivateOrReservedIp(host));
      if (isPrivateOrLocal) {
        return {
          ok: false,
          error:
            '安全限制：AI 接口地址不允许指向本机或内网私有地址（如需启用私有模型请设置 ERS_ALLOW_PRIVATE_LLM=1）',
        };
      }
    }
    return { ok: true, normalizedUrl };
  } catch {
    return { ok: false, error: `无效的 AI 接口地址：${normalizedUrl}` };
  }
}

export async function assertExternalLlmDnsSafe(
  normalizedUrl: string
): Promise<{ address: string; family: 4 | 6 }[] | null> {
  if (process.env.ERS_ALLOW_PRIVATE_LLM === '1') return null;
  const parsedUrl = new URL(normalizedUrl);
  const host = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (net.isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error('安全限制：AI 接口地址不允许指向本机或内网私有地址');
    }
    return [{ address: host, family: net.isIPv6(host) ? 6 : 4 }];
  }
  const records = await dns.lookup(host, { all: true });
  if (!records || records.length === 0) {
    throw new Error('安全限制：AI 接口域名无法解析到有效 IP 地址');
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error('安全限制：AI 接口域名解析结果指向内网或保留地址，已拦截');
    }
  }
  return [...records]
    .sort((a, b) => (a.family === b.family ? 0 : a.family === 4 ? -1 : 1))
    .map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
}

export async function safeExternalJsonPost(
  rawUrl: string,
  opts: { headers: Record<string, string>; body: string; timeoutMs: number; signal?: AbortSignal }
): Promise<{ ok: boolean; status: number; text: () => Promise<string>; json: () => Promise<any> }> {
  const urlCheck = validateExternalLlmBaseUrl(rawUrl);
  if (!urlCheck.ok) throw new Error(urlCheck.error);
  const pinned = await assertExternalLlmDnsSafe(urlCheck.normalizedUrl);
  const target = new URL(urlCheck.normalizedUrl);
  const isHttps = target.protocol === 'https:';
  const transport = isHttps ? https : http;
  const safeTimeout = Math.min(60000, Math.max(1000, Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 15000));

  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('请求已取消'));
      return;
    }
    let settled = false;
    let deadlineTimer: NodeJS.Timeout | null = null;
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer) clearTimeout(deadlineTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      reject(err);
    };
    const reqOpts: https.RequestOptions = {
      protocol: target.protocol,
      hostname: target.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, ''),
      port: target.port ? Number(target.port) : isHttps ? 443 : 80,
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      headers: {
        ...opts.headers,
        'Content-Length': String(Buffer.byteLength(opts.body)),
      },
      timeout: safeTimeout,
      ...(pinned
        ? {
            lookup: (_host: string, lookupOpts: any, cb: any) => {
              if (lookupOpts?.all) {
                cb(null, pinned);
              } else {
                cb(null, pinned[0].address, pinned[0].family);
              }
            },
          }
        : {}),
    };
    const MAX_RESP_BYTES = 4 * 1024 * 1024;
    const outReq = transport.request(reqOpts, (res) => {
      const status = Number(res.statusCode || 0);
      if (status >= 300 && status < 400) {
        res.resume();
        outReq.destroy();
        finishErr(new Error(`安全限制：禁止重定向跳转 (HTTP ${status})`));
        return;
      }
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      res.on('data', (c) => {
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
        totalBytes += buf.length;
        if (totalBytes > MAX_RESP_BYTES) {
          res.resume();
          outReq.destroy();
          finishErr(new Error('AI 接口响应体过大，已中止'));
          return;
        }
        chunks.push(buf);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        if (deadlineTimer) clearTimeout(deadlineTimer);
        opts.signal?.removeEventListener('abort', onAbort);
        const rawText = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: status >= 200 && status < 300,
          status,
          text: async () => rawText,
          json: async () => JSON.parse(rawText),
        });
      });
      res.on('error', (err) => finishErr(err));
    });
    deadlineTimer = setTimeout(() => {
      outReq.destroy();
      finishErr(new Error('AI 接口请求超时'));
    }, safeTimeout);
    const onAbort = () => {
      outReq.destroy(new Error('请求已取消'));
      finishErr(new Error('请求已取消'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    outReq.on('timeout', () => {
      outReq.destroy(new Error('请求外部大模型超时'));
      finishErr(new Error('请求外部大模型超时'));
    });
    outReq.on('error', (err) => finishErr(err));
    outReq.write(opts.body);
    outReq.end();
  });
}

const TAB_LABELS: Record<string, { label: string; roles: UserRole[] }> = {
  dashboard: { label: '工作台总览', roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'] },
  engineers: { label: '资源档案与画像', roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'] },
  projects: { label: '项目与项目组', roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'] },
  'master-plan': { label: '人力资源主计划', roles: ['admin', 'dispatcher', 'pm', 'hr'] },
  dispatch: { label: '周派工与借用审批', roles: ['admin', 'dispatcher', 'pm'] },
  timesheets: { label: '工时报工与审核', roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'] },
  maintenance: { label: '维保与质量归档', roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'] },
  settlement: { label: '考勤与月度结算', roles: ['admin', 'hr', 'pm', 'engineer'] },
  reports: { label: '四段差异与异常', roles: ['admin', 'dispatcher', 'pm', 'hr'] },
  admin: { label: 'RBAC 与系统配置', roles: ['admin'] },
  manuals: { label: '帮助与手册', roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'] },
};

export function getQuickPromptsForUser(role: UserRole, currentTab: string): string[] {
  if (role === 'engineer') {
    if (currentTab === 'timesheets') {
      return [
        '我本周还剩多少可报工时，现在能报工吗？',
        '为什么报工会出现「超派工待协调」或进入待审？',
        '如何申请周六/周日加班，审批后额度怎么算？',
        '非项目工时（培训/内部支持）有免审额度吗？',
      ];
    }
    if (currentTab === 'projects') {
      return [
        '我在「开放认领池」认领项目要注意什么？',
        '为什么我看不到项目预算金额和同事单价？',
        '我目前在组哪些项目，D3 交付日分别是什么时候？',
        '项目归档后我还能补报工时吗？',
      ];
    }
    return [
      '帮我检查我本周派工、剩余额度与待审报工状态',
      '为什么我今天报不了工？系统有哪些硬拦截条件？',
      '怎么改密码，为什么系统提示我弱密码提醒？',
      '钉钉打卡和系统报工不一致（漏报/超报）怎么处理？',
    ];
  }

  if (role === 'pm') {
    if (currentTab === 'projects') {
      return [
        '帮我检查我名下项目有哪些待审工时或归档阻塞项',
        '如何把「售前项目」一键转为「正式项目」？',
        '为什么拉不了某位 Core 工程师进我的项目组？',
        '如何移交项目 PM，移交后权限怎么变化？',
      ];
    }
    if (currentTab === 'master-plan') {
      return [
        '帮我看看未来 6 周主计划有哪些紧张周和缺口岗位',
        '我在主计划里可以修改哪些项目的排期？',
        '主计划五大硬约束分别是什么？',
        'PM 和调度岗在主计划上的权限有什么区别？',
      ];
    }
    return [
      '帮我查一下我名下现在有哪些待审核的报工、认领和加班',
      '项目归档报错「存在待审报工」该怎么处理？',
      '怎么给项目成员批量下发周派工？',
      '如何查看团队成员的月度考勤与绩效评级？',
    ];
  }

  if (role === 'dispatcher') {
    return [
      '帮我查看当前全局待批 Core 借用、超派工协调与非项目待审',
      '帮我分析未来 6 周主计划的紧张周与瓶颈岗位',
      '如何为某位工程师调整周请假或非项目预留额度？',
      '主计划 AI 平衡建议和人工拖拽回写有什么区别？',
    ];
  }

  if (role === 'hr') {
    return [
      '帮我检查本月考勤锁月与月结目前有哪些阻塞项',
      '如何先建标签组，再用方案 B 动态模板批量导入工程师？',
      '钉钉考勤核对后一键同步快照，请假会重复扣减吗？',
      '如何在人力资源主计划里维护新入职与未来增减员？',
    ];
  }

  // admin
  return [
    '帮我检查当前系统运行健康状态、数据库完整性与最新热备',
    '帮我查看当前全局待批 Core 借用、超派工和非项目待审',
    '管理员如何配置企业微信集成与安全物理删除误建档案？',
    '如何给新同事开通账号，弱密码策略和服务器安全机制是什么？',
  ];
}

export function suggestNavigationTabs(
  role: UserRole,
  query: string,
  toolsUsed: string[]
): SuggestedNav[] {
  const q = query.toLowerCase();
  const candidates: string[] = [];

  if (q.includes('报工') || q.includes('加班') || q.includes('待审') || q.includes('额度')) {
    candidates.push('timesheets');
  }
  if (q.includes('派工') || q.includes('借用') || q.includes('协调') || q.includes('core')) {
    candidates.push('dispatch');
  }
  if (q.includes('项目') || q.includes('归档') || q.includes('售前') || q.includes('入组') || q.includes('认领')) {
    candidates.push('projects');
  }
  if (q.includes('主计划') || q.includes('甘特') || q.includes('紧张') || q.includes('供给')) {
    candidates.push('master-plan');
  }
  if (q.includes('考勤') || q.includes('钉钉') || q.includes('锁月') || q.includes('月结')) {
    candidates.push('settlement');
  }
  if (q.includes('档案') || q.includes('标签') || q.includes('模板') || q.includes('导入') || q.includes('工号')) {
    candidates.push('engineers');
  }
  if (q.includes('备份') || q.includes('企微') || q.includes('账号') || q.includes('配置') || toolsUsed.includes('inspect_system_health')) {
    candidates.push('admin');
  }

  const out: SuggestedNav[] = [];
  const seen = new Set<string>();
  for (const key of candidates) {
    if (seen.has(key)) continue;
    const meta = TAB_LABELS[key];
    if (meta && meta.roles.includes(role)) {
      seen.add(key);
      out.push({ tabKey: key, label: meta.label });
      if (out.length >= 2) break;
    }
  }
  return out;
}

function buildSystemPrompt(user: AuthPayload, currentTab: string): string {
  const tabLabel = TAB_LABELS[currentTab]?.label || currentTab || '工作台总览';
  const k = loadSystemKnowledge();
  const visibleMenus = (k?.menus || [])
    .filter((m: any) => Array.isArray(m.roles) && m.roles.includes(user.role))
    .map((m: any) => `「${m.label}」`)
    .join('、');
  const coreRulesBlock = (k?.coreRules || [])
    .map((r: any, idx: number) => `${idx + 1}. 【${r.topic}】${r.detail}`)
    .join('\n');
  const boundariesBlock = (k?.capabilityBoundaries || [])
    .map(
      (b: any) =>
        `- 【${b.module}】(${b.exactUiPaths}) 支持：${(b.supported || []).join('；')} ｜ **不支持**：${(b.notSupported || []).join('；')}`
    )
    .join('\n');

  const enums = k?.enums || {};
  const jobRolesStr = Array.isArray(enums.jobRoles) ? enums.jobRoles.join(' / ') : '机械 / 电气 / 软件 / 系统工程师 / 项目工程师 / 维保调试';
  const expLevelsStr = Array.isArray(enums.expLevels) ? enums.expLevels.join(' / ') : '助理工程师 / 工程师 / 高级工程师 / 资深工程师';

  return [
    `你是《工程资源调度与工时绩效结算系统（v2.6.3）》内置的专属智能系统助手。`,
    `当前登录用户：${user.displayName}（账号：${user.username}，角色：${ROLE_LABELS[user.role]} / ${user.role}），当前停留在页面：「${tabLabel}」。`,
    ``,
    `【当前角色可见导航菜单（共 ${visibleMenus ? visibleMenus.split('、').length : 0} 个）】`,
    visibleMenus || '工作台总览、资源档案与画像、项目与项目组、工时报工与审核、维保与质量归档、帮助与手册',
    ``,
    `【系统固定全局入口与字典】`,
    `- 全系统固定 5 大角色：系统管理员 (admin)、资源调度岗 (dispatcher)、PM (pm)、HR (hr)、工程师 (engineer)。**严禁编造**不存在的角色或权限名称（如“高阶项目/财务权限”等）。`,
    `- 左侧导航顶部右侧：一键「收起/展开侧边栏」按钮；左侧最底项：「帮助与手册」；左侧底栏：「改密码」「退出」。`,
    `- 「项目与项目组」主按钮：「项目立项登记」（非“新增项目立项”），支持「正式项目立项」与「售前项目登记（PRE-）」，售前卡片支持「转为正式项目」。`,
    `- 「周派工与借用审批」主按钮：「新增周派工」。`,
    `- 「资源档案与画像」：左侧为「企微组织架构」部门树；右上角提供「下载导入模板」「一键导入档案」「新增工程师档案」「标签库管理」。`,
    `- 6 大主岗位：${jobRolesStr}；4 档职级：${expLevelsStr}（对应利用率目标 90%/80%/70%/60%）。`,
    ``,
    `【系统核心业务规则速查】`,
    coreRulesBlock || '请调用 search_system_knowledge 查询最新规则。',
    ``,
    `【系统真实功能边界与批量能力速查（严禁脑补超出范围的功能）】`,
    boundariesBlock || '请调用 search_system_knowledge 核实功能支持边界。',
    ``,
    `【核心行为准则】`,
    `1. 零幻觉铁律（必须先查再答、严禁编造）：系统已内置涵盖全站模块的「功能边界清单（capabilityBoundaries）」与「权威字段词典（fieldGlossary）」。`,
    `   - 凡涉及实时数据（「我的额度/派工、有哪些项目/归档阻塞、有哪些空闲人员/入组限制、待审待办、主计划紧张周、系统健康」），**必须先调用对应 inspect_* 工具核实实时数据库**；`,
    `   - 凡用户问及「能不能 / 支不支持 / 如何批量操作 / 按钮在哪里 / 字段含义 / 公式阈值 / 报错原因」，**必须先调用 search_system_knowledge 核对 matchedCapabilityBoundaries、matchedFieldGlossary 与手册原文**；`,
    `   - **严禁编造不存在的按钮名、页签名、开关名或批量导入功能**！如果功能边界清单明确标注「不支持」，或知识库与手册未明确记载，必须第一句明确回答「当前系统暂不支持」，再说明真实支持的操作路径。`,
    `2. 严格区分「系统页面权限」与「AI 对话零财务脱敏」：`,
    `   - 系统页面权限：单价、项目基准报价、项目成本、月结盈亏等字段在系统界面中仅对「工程师 (engineer)」角色隐藏脱敏；PM（限本人项目及近 3 月成员）、调度岗、HR、管理员在各自系统界面中可正常查看/维护对应字段。`,
    `   - AI 助手边界：AI 工具绝不读取或发送具体某员工/某项目的真实金额数字，严禁泄露或编造任何真实报价/单价/薪资/盈亏数字；但当管理角色询问字段含义、计算公式、阈值（如 60% 占比预警）或录入位置时，应依据 search_system_knowledge 准确解答。`,
    `3. 清晰可直接操作：回答尽量简洁分点，明确写出真实菜单路径与按钮名称（用「」标出），并说明前置条件。`,
  ].join('\n');
}

function extractKeywordForEntity(message: string, kind: 'project' | 'engineer'): string {
  // 提取引号内关键字，如「xxx」或"xxx"（忽略常见 UI 菜单/状态/操作词）
  const UI_QUOTED_STOPWORDS = new Set([
    '已派工', '待确认', '超派工待协调', '已撤销', '已完成', '待审', '通过', '驳回',
    '进行中', '暂停', '已验收', '归档', '已终止', '待派中', '项目占用中', '在岗', '出差', '休假',
    '工时报工与审核', '周派工与借用审批', '项目与项目组', '工程师档案', '考勤与月度结算',
    '帮助与手册', '工作台总览', '四段差异与异常', '系统设置与主数据', 'Core 借用申请',
    '每日报工', '每周报工', '项目有效工时', '内部支持', '培训', '待派闲置',
  ]);
  const quoted = message.match(/[「"“]([^「」"”]{2,30})[」"”]/);
  if (quoted?.[1] && !UI_QUOTED_STOPWORDS.has(quoted[1].trim())) return quoted[1].trim();
  if (kind === 'project') {
    const code = message.match(/\b(PRJ-\d+|PRE-\d+)\b/i);
    if (code?.[1]) return code[1];
    const m = message.match(/项目\s*([A-Za-z0-9\u4e00-\u9fa5_-]{2,20})/);
    if (m?.[1] && !['为什么', '怎么', '如何', '可以', '归档'].some((w) => m[1].startsWith(w))) {
      return m[1];
    }
  }
  if (kind === 'engineer') {
    const empCode = message.match(/\b(\d{5,8})\b/);
    if (empCode?.[1]) return empCode[1];
    const m = message.match(/(?:拉|查|工程师|成员|员工)\s*([\u4e00-\u9fa5]{2,4})/);
    if (m?.[1]) return m[1];
  }
  return '';
}

function runLocalFallbackEngine(
  user: AuthPayload,
  message: string,
  onEvent: (ev: AiStreamEvent) => void
): {
  fullText: string;
  toolsUsed: string[];
  citations: ManualCitation[];
} {
  const q = message.toLowerCase();
  const executed: ToolExecutionResult[] = [];
  const runTool = (name: string, args: Record<string, any> = {}) => {
    const res = executeAiTool(name, args, user);
    onEvent({ type: 'tool', name, label: res.summaryLabel });
    executed.push(res);
    return res;
  };

  // 1. 意图识别触发实时查库工具
  if (
    q.includes('我') ||
    q.includes('报工') ||
    q.includes('报不了') ||
    q.includes('额度') ||
    q.includes('派工') ||
    q.includes('加班')
  ) {
    runTool('inspect_my_work_status');
  }

  if (
    q.includes('待审') ||
    q.includes('待批') ||
    q.includes('待办') ||
    q.includes('锁月') ||
    q.includes('协调') ||
    q.includes('认领')
  ) {
    runTool('inspect_pending_approvals');
  }

  if (q.includes('项目') || q.includes('归档') || q.includes('售前') || /PRJ-|PRE-/i.test(message)) {
    const kw = extractKeywordForEntity(message, 'project');
    if (kw) {
      runTool('inspect_project', { keyword: kw });
    } else if (q.includes('哪些') || q.includes('列表') || q.includes('多少') || q.includes('几个')) {
      runTool('inspect_project', {});
    }
  }

  if (
    q.includes('入组') ||
    q.includes('借用') ||
    q.includes('core') ||
    q.includes('空闲') ||
    q.includes('待派') ||
    q.includes('工程师') ||
    /\b\d{5,8}\b/.test(message)
  ) {
    const kw = extractKeywordForEntity(message, 'engineer');
    if (kw) {
      runTool('inspect_engineer', { keyword: kw });
    } else if (user.role !== 'engineer' && (q.includes('哪些') || q.includes('空闲') || q.includes('待派') || q.includes('多少'))) {
      runTool('inspect_engineer', { onlyAvailable: q.includes('空闲') || q.includes('待派') });
    }
  }

  if (
    (q.includes('主计划') || q.includes('紧张') || q.includes('缺口') || q.includes('甘特')) &&
    ['admin', 'dispatcher', 'pm', 'hr'].includes(user.role)
  ) {
    runTool('inspect_master_plan_bottleneck');
  }

  if (
    (q.includes('健康') || q.includes('备份') || q.includes('数据库') || q.includes('系统状态')) &&
    user.role === 'admin'
  ) {
    runTool('inspect_system_health');
  }

  // 2. 必查源码知识与本角色手册
  const know = runTool('search_system_knowledge', { query: message });

  // 3. 拼装清晰、结构化、可直接操作的诊断回复
  const sections: string[] = [];
  sections.push(`> 当前处于 **本地系统智能诊断模式**（管理员在「RBAC 与系统配置 → AI 大模型配置」启用 API Key 后可切换为大模型自然对话模式）。\n`);

  for (const res of executed) {
    if (res.toolName === 'inspect_my_work_status' && res.data?.weeklyQuota) {
      const wq = res.data.weeklyQuota;
      const disps = (res.data.dispatches || []) as any[];
      const blockedDisps = disps.filter((d) => !d.canReport);
      const pendings = (res.data.pendingOrRejectedTimesheets || []) as any[];
      sections.push(`### 一、您的实时工时与派工诊断（${wq.weekCode}）`);
      sections.push(
        `- **周可报上限**：\`${wq.maxReportableHours}h\` ｜ **周推荐项目额度**：\`${wq.recommendedProjectQuota}h\`（已报 \`${wq.reportedProjectHours}h\`，剩余 \`${wq.remainingProjectQuota}h\`）`
      );
      sections.push(
        `- **非项目预留免审额度**：\`${wq.nonProjectReservedHours}h\`（已占 \`${wq.nonProjectReportedHours}h\`，剩余 \`${wq.nonProjectRemainingQuota}h\`）`
      );
      sections.push(`- **本周派工单**：共 ${disps.length} 笔（可报工 ${disps.length - blockedDisps.length} 笔${blockedDisps.length > 0 ? `，**${blockedDisps.length} 笔受阻**` : ''}）`);
      for (const bd of blockedDisps.slice(0, 3)) {
        sections.push(`  - ⚠️ \`${bd.dispatchCode}\`（${bd.projectName} · ${bd.stageName}）状态：**${bd.dispatchStatus}**，项目状态：**${bd.projectStatus}**`);
      }
      if (pendings.length > 0) {
        sections.push(`- **待审 / 驳回工时**：近期有 ${pendings.length} 条记录：`);
        for (const pt of pendings.slice(0, 3)) {
          sections.push(
            `  - ${pt.work_date} ${pt.project_name || pt.work_category} ${pt.hours}h → **${pt.status}**（${pt.approval_trigger_reason || pt.review_comment || '等待审核'}）`
          );
        }
      }
      sections.push('');
    } else if (res.toolName === 'inspect_project' && res.data?.projects?.length) {
      const p = res.data.projects[0];
      if (res.data.total !== undefined && !p.archiveBlockers) {
        sections.push(`### 实时项目列表概览（权限内共 ${res.data.total} 个）`);
        for (const item of res.data.projects.slice(0, 6)) {
          const memberPart =
            item.activeMembersCount !== null && item.activeMembersCount !== undefined
              ? ` · 在组 ${item.activeMembersCount} 人`
              : '';
          const pendingPart =
            item.pendingTimesheetsCount !== null &&
            item.pendingTimesheetsCount !== undefined &&
            item.pendingTimesheetsCount > 0
              ? ` · ⚠️ 待审 ${item.pendingTimesheetsCount} 条`
              : '';
          sections.push(
            `- **${item.name}**（\`${item.projectCode}\`）：${item.status} · 阶段「${item.currentStage}」· D3 \`${item.planD3Date}\`${memberPart}${pendingPart}`
          );
        }
        sections.push('');
      } else {
        sections.push(`### 实时项目诊断：${p.name}（\`${p.projectCode}\`）`);
        sections.push(
          `- **状态**：\`${p.status}\` ｜ **当前阶段**：\`${p.currentStage}\` ｜ **D3 交付日**：\`${p.planD3Date}\` ｜ **PM**：${p.pmName || '未指定'}`
        );
        const blk = p.archiveBlockers;
        if (blk?.pendingTimesheetsCount > 0) {
          sections.push(`- ⚠️ **存在 ${blk.pendingTimesheetsCount} 条待审报工**（当前状态禁止直接归档，需 PM 先处理）：`);
          for (const ts of blk.pendingTimesheets.slice(0, 5)) {
            sections.push(`  - ${ts.engineer_name}（${ts.work_date}，${ts.hours}h）：${ts.approval_trigger_reason || '待审'}`);
          }
        } else {
          sections.push(`- ✅ 名下暂无待审报工阻塞。`);
        }
        sections.push('');
      }
    } else if (res.toolName === 'inspect_engineer' && res.data?.engineers?.length) {
      if (res.data.total !== undefined) {
        sections.push(`### 实时工程师资源概览（匹配 ${res.data.total} 人）`);
        for (const item of res.data.engineers.slice(0, 8)) {
          sections.push(
            `- **${item.name}**（\`${item.engineerCode}\`）：${item.jobRole} · ${item.expLevel} · ${item.resourceType} · **${item.liveOccupancy}** · 本周余 \`${item.remainingDispatchCapacity}h\``
          );
        }
        sections.push('');
      } else {
        const e = res.data.engineers[0];
        sections.push(`### 实时工程师诊断：${e.name}（\`${e.engineerCode}\`）`);
        sections.push(
          `- **岗位/职级**：${e.jobRole} · ${e.expLevel} ｜ **资源类型**：\`${e.resourceType}\`（归属：${e.homeBusiness}） ｜ **实时状态**：${e.attendanceStatus} · **${e.liveOccupancy}**`
        );
        sections.push(
          `- **${e.currentWeek.weekCode} 负荷**：已派工 \`${e.currentWeek.dispatchedHours}h\` / 推荐上限 \`${e.currentWeek.recommendedQuota}h\`（剩余可派 \`${e.currentWeek.remainingDispatchCapacity}h\`）`
        );
        if (e.activeOrPendingCoreBorrows?.length > 0) {
          sections.push(`- **Core 借用单**：${e.activeOrPendingCoreBorrows.map((b: any) => `${b.target_project}(${b.status})`).join('、')}`);
        } else if (e.resourceType === 'CORE') {
          sections.push(`- 💡 **提示**：该员工为 Core 核心资源，若需进入非「${e.homeBusiness}」项目，须先发起并批准 Core 跨业务借用申请。`);
        }
        sections.push('');
      }
    } else if (res.toolName === 'inspect_pending_approvals') {
      const d = res.data || {};
      if (user.role === 'hr') {
        sections.push(`### ${d.monthCode} 考勤锁月与月结阻塞检查`);
        sections.push(`- 本月已导入考勤快照：**${d.snapshotCount}** 人（已锁定 **${d.lockedSnapshotCount}** 人），未确认月结：**${d.unconfirmedSettlementCount}** 人。`);
        if (d.blockingPendingTimesheets?.length > 0) {
          sections.push(`- ⚠️ 以下在册人员仍有 **待审报工** 阻塞锁月：${d.blockingPendingTimesheets.map((x: any) => `${x.engineer_name}(${x.pending_cnt}条)`).join('、')}`);
        }
        sections.push('');
      } else if (user.role === 'pm') {
        sections.push(`### PM 名下实时待办汇总`);
        sections.push(
          `- 待审项目报工：**${(d.pendingTimesheets || []).length}** 条 ｜ 待审开放池认领：**${(d.pendingClaims || []).length}** 条 ｜ 待批周末加班：**${(d.pendingWeekendOvertime || []).length}** 条`
        );
        sections.push('');
      } else if (user.role === 'dispatcher' || user.role === 'admin') {
        sections.push(`### 全局待协调与待批汇总`);
        sections.push(
          `- 待批 Core 借用：**${(d.pendingBorrows || []).length}** 笔 ｜ 超派工待协调：**${(d.overDispatches || []).length}** 笔 ｜ 待审非项目报工：**${(d.pendingNonProjectTimesheets || []).length}** 笔 ｜ 待审 PM 本人报工：**${(d.pendingPmSelfTimesheets || []).length}** 笔 ｜ 待批 PM 本人周末加班：**${(d.pendingPmSelfOvertime || []).length}** 笔`
        );
        sections.push('');
      }
    } else if (res.toolName === 'inspect_master_plan_bottleneck' && res.data?.kpis) {
      sections.push(`### 人力资源主计划（${res.data.startWeek} 起未来 6 周）`);
      if (res.data.tenseWeeks?.length > 0) {
        sections.push(`- 发现 **${res.data.tenseWeeks.length}** 个紧张/缺口周次：`);
        for (const tw of res.data.tenseWeeks.slice(0, 4)) {
          sections.push(`  - \`${tw.periodKey}\`：需求 \`${tw.demandHours}h\` vs 供给 \`${tw.supplyHours}h\`（缺口 \`${tw.gapHours}h\`，缺口率 \`${tw.gapRatePct}%\`）`);
        }
      } else {
        sections.push(`- ✅ 未来 6 周供需总体平稳，暂无明显超载缺口。`);
      }
      if (res.data.bottleneckRoles?.length > 0) {
        sections.push(
          `- **主要瓶颈岗位**：${res.data.bottleneckRoles
            .map((r: any) => `${r.jobRole}（累计缺口 \`${r.totalGapHours}h\`，峰值 \`${r.peakGapWeek}\` \`${r.peakGapHours}h\`）`)
            .join('；')}`
        );
      }
      sections.push('');
    } else if (res.toolName === 'inspect_system_health' && res.data?.dbIntegrity) {
      sections.push(`### 系统运行健康状态`);
      sections.push(
        `- SQLite 完整性：\`${res.data.dbIntegrity}\` ｜ 在职工程师：**${res.data.activeEngineersCount}** ｜ 进行中项目：**${res.data.ongoingProjectsCount}**`
      );
      sections.push(
        `- 定时热备策略：${res.data.backupConfig}${res.data.latestBackup ? `（最新：\`${res.data.latestBackup.filename}\` @ ${res.data.latestBackup.createdAt}）` : ''}`
      );
      sections.push('');
    }
  }

  const glossaryHits = know.data?.matchedFieldGlossary || [];
  const boundaryHits = know.data?.matchedCapabilityBoundaries || [];
  const rules = know.data?.matchedCoreRules || [];
  const manualHits = know.data?.matchedManualSections || [];
  const guardErrors = know.data?.matchedBackendGuards || [];

  if (boundaryHits.length > 0) {
    sections.push(`### 系统真实功能边界与批量能力核实`);
    for (const b of boundaryHits.slice(0, 2)) {
      sections.push(`- **${b.module}**（入口：${b.exactUiPaths}）`);
      if (b.supported?.length) {
        sections.push(`  - ✅ 支持能力：${b.supported.join('；')}`);
      }
      if (b.notSupported?.length) {
        sections.push(`  - ⛔ 明确不支持：${b.notSupported.join('；')}`);
      }
      if (b.guards) {
        sections.push(`  - 校验红线：${b.guards}`);
      }
    }
    sections.push('');
  }

  if (glossaryHits.length > 0) {
    sections.push(`### 关键术语、字段与功能作用速查`);
    for (const g of glossaryHits) {
      sections.push(`- **${g.field}**${g.category ? `（${g.category}）` : ''} — 入口：${g.location}`);
      sections.push(`  - 含义与作用：${g.meaning}`);
      sections.push(`  - 规则与口径：${g.rules}`);
      sections.push(`  - 可见权限：${g.visibility}`);
    }
    sections.push('');
  }

  if (rules.length > 0) {
    sections.push(`### 系统核心规则参考`);
    for (const r of rules) {
      sections.push(`- **${r.topic}**：${r.detail}`);
    }
    sections.push('');
  }

  if (guardErrors.length > 0) {
    sections.push(`### 相关系统拦截提示说明`);
    for (const g of guardErrors.slice(0, 4)) {
      sections.push(`- \`HTTP ${g.status}\`：${g.message}`);
    }
    sections.push('');
  }

  if (manualHits.length > 0) {
    sections.push(`### 操作手册相关章节摘要`);
    for (const m of manualHits.slice(0, 2)) {
      sections.push(`**《${m.title} · ${m.section}》**`);
      sections.push(m.excerpt.replace(/\n{3,}/g, '\n\n'));
      sections.push('');
    }
  }

  const allCitations: ManualCitation[] = [];
  const seenCit = new Set<string>();
  for (const res of executed) {
    for (const c of res.citations) {
      if (!seenCit.has(c.id)) {
        seenCit.add(c.id);
        allCitations.push(c);
      }
    }
  }

  return {
    fullText: sections.join('\n').trim(),
    toolsUsed: executed.map((e) => e.toolName),
    citations: allCitations.slice(0, 4),
  };
}

export async function runAiAssistantStream(params: {
  user: AuthPayload;
  message: string;
  currentTab: string;
  history: { role: 'user' | 'assistant'; content: string }[];
  sessionId: number;
  signal?: AbortSignal;
  onEvent: (ev: AiStreamEvent) => void;
}): Promise<{
  fullText: string;
  sourceMode: 'llm' | 'local_fallback';
  modelName: string;
  toolsUsed: string[];
  citations: ManualCitation[];
  suggestedNavs: SuggestedNav[];
}> {
  const { user, message, currentTab, history, sessionId, signal, onEvent } = params;
  const cfg = getAiLlmConfig();
  const toolsUsedSet = new Set<string>();
  const citationsMap = new Map<string, ManualCitation>();

  if (isLlmReady(cfg)) {
    const baseUrl = String(cfg.api_base_url || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
    const modelName = String(cfg.model_name || 'deepseek-chat').trim();
    const timeoutMs = Math.min(60000, Math.max(3000, Number(cfg.timeout_ms || 15000)));
    const tools = getToolsForRole(user.role);

    const messages: any[] = [
      { role: 'system', content: buildSystemPrompt(user, currentTab) },
      ...history.slice(-12).map((h) => ({ role: h.role, content: h.content })),
      { role: 'user', content: message },
    ];

    try {
      const urlCheck = validateExternalLlmBaseUrl(baseUrl);
      if (!urlCheck.ok) {
        throw new Error(urlCheck.error);
      }
      let finalAnswer = '';
      for (let round = 0; round < 4; round++) {
        if (signal?.aborted) throw new Error('请求已取消');
        const resp = await safeExternalJsonPost(`${urlCheck.normalizedUrl}/chat/completions`, {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${String(cfg.api_key).trim()}`,
          },
          body: JSON.stringify({
            model: modelName,
            temperature: 0.2,
            max_tokens: 1600,
            messages,
            tools,
            tool_choice: round < 3 ? 'auto' : 'none',
          }),
          timeoutMs,
          signal,
        });
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        const json = (await resp.json()) as any;
        const choice = json?.choices?.[0]?.message;
        if (!choice) throw new Error('模型未返回有效回复');

        const toolCalls = Array.isArray(choice.tool_calls) ? choice.tool_calls : [];
        if (toolCalls.length === 0) {
          finalAnswer = String(choice.content || '').trim();
          break;
        }

        // 原样保留 choice（含 Gemini 3.x 可能附带的 extra_content/thought_signature），防止多轮工具调用报错
        messages.push(choice);

        for (const tc of toolCalls) {
          const fnName = String(tc?.function?.name || '');
          let parsedArgs: Record<string, any> = {};
          try {
            parsedArgs = tc?.function?.arguments ? JSON.parse(tc.function.arguments) : {};
          } catch {
            parsedArgs = {};
          }
          const result = executeAiTool(fnName, parsedArgs, user);
          toolsUsedSet.add(fnName);
          onEvent({ type: 'tool', name: fnName, label: result.summaryLabel });
          for (const c of result.citations) {
            if (!citationsMap.has(c.id)) citationsMap.set(c.id, c);
          }
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify(result.data),
          });
        }
      }

      if (!finalAnswer) {
        if (signal?.aborted) throw new Error('请求已取消');
        // 若最后一轮仍未给正文，再做一次无 tool 的总结调用
        const finalResp = await safeExternalJsonPost(`${urlCheck.normalizedUrl}/chat/completions`, {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${String(cfg.api_key).trim()}`,
          },
          body: JSON.stringify({
            model: modelName,
            temperature: 0.2,
            max_tokens: 1600,
            messages,
          }),
          timeoutMs,
          signal,
        });
        if (!finalResp.ok) throw new Error(`HTTP ${finalResp.status}`);
        const finalJson = (await finalResp.json()) as any;
        finalAnswer = String(finalJson?.choices?.[0]?.message?.content || '').trim();
      }

      if (finalAnswer) {
        // 平滑按词块推送 SSE delta
        const chunkSize = 24;
        for (let i = 0; i < finalAnswer.length; i += chunkSize) {
          onEvent({ type: 'delta', text: finalAnswer.slice(i, i + chunkSize) });
        }
        const toolsUsed = Array.from(toolsUsedSet);
        const citations = Array.from(citationsMap.values()).slice(0, 4);
        const suggestedNavs = suggestNavigationTabs(user.role, message, toolsUsed);
        onEvent({
          type: 'done',
          sessionId,
          sourceMode: 'llm',
          modelName,
          toolsUsed,
          citations,
          suggestedNavs,
          fullText: finalAnswer,
        });
        return {
          fullText: finalAnswer,
          sourceMode: 'llm',
          modelName,
          toolsUsed,
          citations,
          suggestedNavs,
        };
      }
    } catch (err: any) {
      if (signal?.aborted) throw err;
      console.warn('[AI Assistant] LLM 调用失败，自动降级为本地智能诊断:', err?.message || err);
    }
  }

  if (signal?.aborted) throw new Error('请求已取消');

  // 未启用/未配置 Key/异常时自动无缝降级为本地智能诊断
  const localRes = runLocalFallbackEngine(user, message, onEvent);
  const chunkSize = 48;
  for (let i = 0; i < localRes.fullText.length; i += chunkSize) {
    onEvent({ type: 'delta', text: localRes.fullText.slice(i, i + chunkSize) });
  }
  const suggestedNavs = suggestNavigationTabs(user.role, message, localRes.toolsUsed);
  onEvent({
    type: 'done',
    sessionId,
    sourceMode: 'local_fallback',
    modelName: '本地系统智能诊断',
    toolsUsed: localRes.toolsUsed,
    citations: localRes.citations,
    suggestedNavs,
    fullText: localRes.fullText,
  });
  return {
    fullText: localRes.fullText,
    sourceMode: 'local_fallback',
    modelName: '本地系统智能诊断',
    toolsUsed: localRes.toolsUsed,
    citations: localRes.citations,
    suggestedNavs,
  };
}
