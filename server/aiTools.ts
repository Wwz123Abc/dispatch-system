import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from './db.js';
import type { AuthPayload } from './auth.js';
import { getEngineerWeeklyQuotaSummary, isValidWeekCode, normalizeWeekCode } from './helpers.js';
import { buildDemandSupplyPlan } from './masterPlanDemand.js';
import { listBackupSnapshots } from './backup.js';
import { getCurrentMonthCode, getCurrentWeekCode, getMonthOverlappingWeeks, type UserRole } from '../src/shared/domain.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCS_DIR = path.resolve(__dirname, '..', 'docs');

export interface ManualCitation {
  id: string;
  title: string;
  section?: string;
}

export interface ToolExecutionResult {
  toolName: string;
  summaryLabel: string;
  data: any;
  citations: ManualCitation[];
}

export interface OpenAiToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, any>;
  };
}

const ALL_TOOL_SCHEMAS: (OpenAiToolSchema & { roles: UserRole[] })[] = [
  {
    type: 'function',
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
    function: {
      name: 'inspect_my_work_status',
      description:
        '查询当前登录账号本人的工作状态：本周可报上限、周推荐项目额度、非项目预留额度余量、本周派工单及是否超派工待协调、近期被驳回或待审报工及触发原因、当前在组项目。',
      parameters: {
        type: 'object',
        properties: {
          weekCode: { type: 'string', description: '可选 ISO 周次，如 2026-W52，留空默认本周' },
        },
      },
    },
  },
  {
    type: 'function',
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
    function: {
      name: 'inspect_project',
      description:
        '查询项目实时状态或项目列表：若提供 keyword 则查指定项目的阶段排期、成员、归档阻塞；若不提供 keyword 则按权限返回当前项目清单与各状态统计（不含财务金额）。',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '可选，项目名称或编号关键字（留空则返回项目列表概览）' },
          status: { type: 'string', description: '可选，按状态筛选：进行中 / 暂停 / 售前 / 已终止 / 归档' },
        },
      },
    },
  },
  {
    type: 'function',
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
    function: {
      name: 'inspect_engineer',
      description:
        '查询工程师实时状态或人员列表：若提供 keyword 则查指定人员的档案、实时占用(待派中/项目占用中)、企微绑定、本周剩余可派工时与Core借用单；若不提供 keyword 则可按岗位/空闲状态列出人员统计与清单（工程师仅限查本人；不含单价与盈亏）。',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '可选，工程师姓名或工号（留空则返回汇总与列表）' },
          jobRole: { type: 'string', description: '可选，按主岗位筛选：机械/电气/软件/系统工程师/项目工程师/维保调试' },
          onlyAvailable: { type: 'boolean', description: '可选，设为 true 仅筛选在岗且待派中人员' },
          onlyUnboundWecom: { type: 'boolean', description: '可选，设为 true 仅筛选尚未绑定企业微信的人员' },
        },
      },
    },
  },
  {
    type: 'function',
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
    function: {
      name: 'inspect_pending_approvals',
      description:
        '查询当前角色职责范围内的实时待办与阻塞项：待审报工、待批周末加班、超派工待协调、Core跨业务借用待批、开放池认领待审、本月考勤快照锁月阻塞情况。',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function',
    roles: ['admin', 'dispatcher', 'pm', 'hr'],
    function: {
      name: 'inspect_master_plan_bottleneck',
      description:
        '查询人力资源主计划未来 6 周的供需平衡、紧张周次(>15%缺口)、主要瓶颈岗位、是否需要周末加班以及草稿/调整单数量。',
      parameters: {
        type: 'object',
        properties: {
          startWeek: { type: 'string', description: '可选起始周次，留空默认当前周' },
        },
      },
    },
  },
  {
    type: 'function',
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
    function: {
      name: 'search_system_knowledge',
      description:
        '检索系统关键表单字段词典（精确按钮名、计算公式、预警阈值、可见权限）、功能边界清单（明确哪些支持批量/导入、哪些不支持）、核心业务规则、菜单权限、源码真实报错拦截原因以及当前登录角色可见的操作手册原文。凡被问及系统是否支持某功能、能否批量导入/操作、表单字段含义、按钮位置、权限归属或报错原因时必须优先调用。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '问题关键词或系统报错提示词' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    roles: ['admin'],
    function: {
      name: 'inspect_system_health',
      description:
        '（仅系统管理员可用）查询系统运行健康状态、数据库完整性、企微与大模型启用状态、最新数据库热备及手册清单同步版本。',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
];

export function getToolsForRole(role: UserRole): OpenAiToolSchema[] {
  return ALL_TOOL_SCHEMAS.filter((t) => t.roles.includes(role)).map(({ type, function: fn }) => ({
    type,
    function: fn,
  }));
}

function loadCatalogForRole(role: UserRole): {
  id: string;
  title: string;
  mdFile: string;
  category: string;
  summary: string;
}[] {
  const catalogPath = path.join(DOCS_DIR, 'manuals-catalog.json');
  if (!fs.existsSync(catalogPath)) return [];
  try {
    const all = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as {
      id: string;
      title: string;
      mdFile: string;
      category: string;
      summary: string;
      roles: UserRole[];
      order: number;
    }[];
    return Array.isArray(all)
      ? all.filter((x) => Array.isArray(x.roles) && x.roles.includes(role)).sort((a, b) => a.order - b.order)
      : [];
  } catch {
    return [];
  }
}

const SYNONYM_GROUPS: string[][] = [
  ['报工', '工时', '填报', '报不了', '不能报', '超派工', '待审', '驳回', '免审', '直通', '批量代报', '撤回'],
  ['请假', '额度', '加班', '周六', '周日', '可用上限', '非项目', '预留', '1.5倍', '倍率', '在岗'],
  ['归档', '结项', '验收', '暂停', '终止', '重启', '中止'],
  ['立项', '项目立项登记', '基准报价', '报价', '售前', '转正', '转为正式项目', 'cbb', '物料', '周期标记', '重要度', 'd3', 'bd', 'bu', '归属维度'],
  ['入组', '成员', '借用', 'core', 'float', '跨业务', '认领', '开放池', '高配', '低配', '超编', '跨岗', '计划外', '完全匹配', '批量拉人', '导入成员'],
  ['批量', '导入', '多选', '模板', 'csv', 'excel', '加入项目', '拉人', '能不能', '支不支持', '可以吗', '支持吗'],
  ['派工', '协调', '放行', '减派', '改派', '拆单', '顺延', '撤销', '修订', '待派中', '项目占用中'],
  ['标签', '标签组', '模板', '导入', 'csv', 'excel', '工号', '职级', '单价', '物理删除'],
  ['企微', '企业微信', '扫码', '免登', '部门树', '通讯录'],
  ['钉钉', '考勤', '锁月', '快照', '月结', '结算', '绩效', '盈亏', '利用率', '定级', '超报', '漏报'],
  ['维保', '质量', 'dcn', 'lop', '返工', '终身', '能力回写', '交付周期偏差'],
  ['四段差异', '四段对比', '报工完成率', '模板工时', '需求工时'],
  ['主计划', '甘特', '拖拽', 'ai平衡', '紧张周', '硬缺口', '草稿', '调整单', '四大系列', '关键岗位', '摊分', '覆盖', '未来供给', '硬约束'],
  ['备份', '热备', '双目录', '恢复', '弱密码', '改密码', '密码', '限流', '阶段模板分类'],
];

const SHORT_DOMAIN_TERMS = new Set(['d3', 'bd', 'bu', 'pm', 'hr', 'cbb', 'dcn', 'lop']);

function buildQueryTerms(query: string): string[] {
  const clean = query.trim().toLowerCase();
  const baseTerms = new Set<string>();
  const tokens = clean.split(/[\s,，。？！?!、:：;；()（）/]+/).filter((t) => t.length >= 2);
  for (const t of tokens) {
    baseTerms.add(t);
    // 中文二元组切分提升长句召回率
    if (/[\u4e00-\u9fa5]{3,}/.test(t)) {
      for (let i = 0; i <= t.length - 2; i++) {
        baseTerms.add(t.slice(i, i + 2));
      }
    }
  }
  for (const shortTerm of SHORT_DOMAIN_TERMS) {
    if (clean.includes(shortTerm)) baseTerms.add(shortTerm);
  }
  for (const grp of SYNONYM_GROUPS) {
    if (grp.some((w) => clean.includes(w))) {
      for (const w of grp) baseTerms.add(w);
    }
  }
  if (baseTerms.size === 0 && clean) baseTerms.add(clean);
  return Array.from(baseTerms).slice(0, 32);
}

export function searchKnowledgeForRole(role: UserRole, query: string) {
  const terms = buildQueryTerms(query);
  const visibleCatalog = loadCatalogForRole(role);

  interface SectionHit {
    manualId: string;
    title: string;
    section: string;
    score: number;
    excerpt: string;
  }
  const sectionHits: SectionHit[] = [];

  for (const item of visibleCatalog) {
    const mdPath = path.join(DOCS_DIR, item.mdFile);
    if (!fs.existsSync(mdPath)) continue;
    const raw = fs.readFileSync(mdPath, 'utf8');
    const lines = raw.split(/\r?\n/);

    let currentSec = '概览';
    let buffer: string[] = [];
    const flush = () => {
      const text = buffer.join('\n').trim();
      if (!text) return;
      const hay = `${item.title}\n${currentSec}\n${text}`.toLowerCase();
      let score = 0;
      const cleanQ = query.trim().toLowerCase();
      if (cleanQ.length >= 2 && hay.includes(cleanQ)) {
        score += 5;
      }
      for (const term of terms) {
        if (hay.includes(term)) {
          score += term.length >= 3 ? 3 : 1.5;
          if (currentSec.toLowerCase().includes(term)) score += 2;
        }
      }
      if (score > 0) {
        sectionHits.push({
          manualId: item.id,
          title: item.title,
          section: currentSec,
          score,
          excerpt: text.slice(0, 1500),
        });
      }
    };

    for (const line of lines) {
      const h = line.trim().match(/^#{2,3}\s+(.+)$/);
      if (h) {
        flush();
        currentSec = h[1].replace(/[`*]/g, '').trim();
        buffer = [];
      } else {
        buffer.push(line);
      }
    }
    flush();
  }

  sectionHits.sort((a, b) => b.score - a.score);
  const topSections = sectionHits.slice(0, 4);

  // 同时检索源码提取的 system-knowledge.json（字段词典 + 规则 + 真实拦截错误目录）
  const knowledgePath = path.join(DOCS_DIR, 'system-knowledge.json');
  let matchedGlossary: {
    category?: string;
    field: string;
    location: string;
    meaning: string;
    rules: string;
    visibility: string;
  }[] = [];
  let matchedRules: { topic: string; detail: string }[] = [];
  let matchedErrors: { module: string; status: number; message: string }[] = [];
  let matchedBoundaries: {
    module: string;
    supported: string[];
    notSupported: string[];
    exactUiPaths: string;
    guards: string;
  }[] = [];
  let menusSummary: { key: string; label: string }[] = [];

  if (fs.existsSync(knowledgePath)) {
    try {
      const k = JSON.parse(fs.readFileSync(knowledgePath, 'utf8'));
      menusSummary = (k.menus || [])
        .filter((m: any) => Array.isArray(m.roles) && m.roles.includes(role))
        .map((m: any) => ({ key: m.key, label: m.label }));

      const cleanQ = query.trim().toLowerCase();
      matchedGlossary = (k.fieldGlossary || [])
        .map((g: any) => {
          const aliases = Array.isArray(g.aliases) ? g.aliases.join(' ') : '';
          const fieldHay = `${g.field} ${aliases}`.toLowerCase();
          const fullHay = `${fieldHay} ${g.location} ${g.meaning} ${g.rules}`.toLowerCase();
          let sc = 0;
          if (cleanQ.length >= 2 && fieldHay.includes(cleanQ)) sc += 8;
          for (const t of terms) {
            if (fieldHay.includes(t)) sc += 4;
            else if (fullHay.includes(t)) sc += 1.5;
          }
          return { g, sc };
        })
        .filter((x: any) => x.sc > 0)
        .sort((a: any, b: any) => b.sc - a.sc)
        .slice(0, 4)
        .map((x: any) => {
          const g = x.g;
          if (role === 'engineer' && g.managementOnly) {
            return {
              category: g.category || '管理侧配置',
              field: g.field,
              location: '管理侧项目立项/档案配置表单（不对工程师角色开放）',
              meaning: '该字段或功能属于管理侧商务/核算/配置项，系统已对「工程师」角色自动隐藏脱敏，不影响您的日常入组与报工操作。',
              rules: '如需了解具体项目工时或阶段安排，可在「项目与项目组」查看阶段工时计划或联系项目 PM。',
              visibility: g.visibility,
            };
          }
          return {
            category: g.category || '通用',
            field: g.field,
            location: g.location,
            meaning: g.meaning,
            rules: g.rules,
            visibility: g.visibility,
          };
        });

      matchedRules = (k.coreRules || [])
        .map((r: any) => {
          const hay = `${r.topic} ${r.detail}`.toLowerCase();
          const sc = terms.reduce((acc, t) => (hay.includes(t) ? acc + 1 : acc), 0);
          return { r, sc };
        })
        .filter((x: any) => x.sc > 0)
        .sort((a: any, b: any) => b.sc - a.sc)
        .slice(0, 3)
        .map((x: any) => x.r);

      matchedErrors = (k.errorCatalog || [])
        .map((e: any) => {
          const hay = String(e.message || '').toLowerCase();
          const sc = terms.reduce((acc, t) => (hay.includes(t) ? acc + 1 : acc), 0);
          return { e, sc };
        })
        .filter((x: any) => x.sc > 0)
        .sort((a: any, b: any) => b.sc - a.sc)
        .slice(0, 6)
        .map((x: any) => x.e);

      matchedBoundaries = (k.capabilityBoundaries || [])
        .map((b: any) => {
          const aliases = Array.isArray(b.aliases) ? b.aliases.join(' ') : '';
          const modHay = `${b.module} ${aliases}`.toLowerCase();
          const fullHay = `${modHay} ${(b.supported || []).join(' ')} ${(b.notSupported || []).join(' ')} ${b.exactUiPaths || ''}`.toLowerCase();
          let sc = 0;
          if (cleanQ.length >= 2 && modHay.includes(cleanQ)) sc += 8;
          for (const t of terms) {
            if (modHay.includes(t)) sc += 4;
            else if (fullHay.includes(t)) sc += 1.5;
          }
          return { b, sc };
        })
        .filter((x: any) => x.sc > 0)
        .sort((a: any, b: any) => b.sc - a.sc)
        .slice(0, 4)
        .map((x: any) => ({
          module: x.b.module,
          supported: x.b.supported || [],
          notSupported: x.b.notSupported || [],
          exactUiPaths: x.b.exactUiPaths || '',
          guards: x.b.guards || '',
        }));
    } catch {
      // ignore parse failure
    }
  }

  const citations: ManualCitation[] = [];
  const seenCit = new Set<string>();
  for (const hit of topSections) {
    if (!seenCit.has(hit.manualId)) {
      seenCit.add(hit.manualId);
      citations.push({ id: hit.manualId, title: hit.title, section: hit.section });
    }
  }

  return {
    citations,
    data: {
      visibleMenusForCurrentRole: menusSummary,
      matchedCapabilityBoundaries: matchedBoundaries,
      matchedFieldGlossary: matchedGlossary,
      matchedCoreRules: matchedRules,
      matchedBackendGuards: matchedErrors,
      matchedManualSections: topSections,
    },
  };
}

export function executeAiTool(
  toolName: string,
  args: Record<string, any>,
  user: AuthPayload
): ToolExecutionResult {
  const role = user.role;
  const rawWeek = String(args?.weekCode || '').trim();
  const normWeek = rawWeek ? normalizeWeekCode(rawWeek) : '';
  const weekCode = normWeek && isValidWeekCode(normWeek) ? normWeek : getCurrentWeekCode();
  const monthCode = getCurrentMonthCode();

  if (toolName === 'inspect_my_work_status') {
    if (!user.engineerId) {
      const pendingOverview = executeAiTool('inspect_pending_approvals', {}, user);
      return {
        toolName,
        summaryLabel: '已核查当前账号状态与待办',
        citations: [{ id: 'overview', title: '00-总览与通用入门手册' }],
        data: {
          note: '当前账号未绑定工程师档案（属于管理/职能角色账号）。',
          role,
          ...pendingOverview.data,
        },
      };
    }

    const eng = db
      .prepare(
        `SELECT id, engineer_code, name, job_role, exp_level, resource_type, home_business, status, is_active
         FROM engineers WHERE id = ?`
      )
      .get(user.engineerId) as Record<string, any> | undefined;

    if (!eng) {
      return {
        toolName,
        summaryLabel: '未找到关联工程师档案',
        citations: [],
        data: { error: '关联的工程师档案不存在' },
      };
    }

    const quota = getEngineerWeeklyQuotaSummary(eng.id, weekCode, { readonly: true });
    const dispatches = db
      .prepare(
        `SELECT d.dispatch_code, p.project_code, p.name as project_name, p.status as project_status,
                d.stage_name, d.dispatch_hours, d.dispatch_status, d.plan_start_date, d.due_date,
                COALESCE((
                  SELECT SUM(t.hours) FROM timesheets t
                  WHERE t.dispatch_id = d.id AND t.work_category = '项目有效工时' AND t.status != '驳回'
                ), 0) as used_hours
         FROM dispatches d
         JOIN projects p ON p.id = d.project_id
         WHERE d.engineer_id = ? AND UPPER(TRIM(d.week_code)) = ? AND d.dispatch_status != '已撤销'
         ORDER BY d.id DESC`
      )
      .all(eng.id, quota.weekCode) as Record<string, any>[];

    const recentIssues = db
      .prepare(
        `SELECT t.timesheet_code, t.work_date, t.work_category, t.hours, t.status, t.approval_trigger_reason, t.reject_reason as review_comment,
                p.name as project_name
         FROM timesheets t
         LEFT JOIN projects p ON p.id = t.project_id
         WHERE t.engineer_id = ? AND t.status IN ('待审', '驳回')
         ORDER BY t.id DESC LIMIT 8`
      )
      .all(eng.id) as Record<string, any>[];

    const activeProjects = db
      .prepare(
        `SELECT p.project_code, p.name, p.status, p.current_stage, p.plan_d3_date, pm.member_role
         FROM project_members pm
         JOIN projects p ON p.id = pm.project_id
         WHERE pm.engineer_id = ? AND pm.member_status = '在组' AND p.status NOT IN ('已终止', '归档')`
      )
      .all(eng.id) as Record<string, any>[];

    const snap = db
      .prepare(
        `SELECT is_settled, available_cost_hours FROM attendance_snapshots
         WHERE engineer_id = ? AND month_code = ? AND is_latest = 1`
      )
      .get(eng.id, monthCode) as { is_settled: number; available_cost_hours: number } | undefined;

    const roleCitation =
      user.role === 'pm'
        ? { id: 'pm', title: '02-PM操作手册', section: '工时报工与审核' }
        : user.role === 'dispatcher'
        ? { id: 'dispatcher', title: '03-资源调度岗操作手册', section: '周派工与借用审批' }
        : user.role === 'admin'
        ? { id: 'admin', title: '05-系统管理员操作手册', section: '工时报工与审核' }
        : { id: 'engineer', title: '01-工程师操作手册', section: '工时报工与审核' };
    return {
      toolName,
      summaryLabel: `已查询本人 ${quota.weekCode} 额度与派工状态`,
      citations: [roleCitation],
      data: {
        engineer: {
          name: eng.name,
          code: eng.engineer_code,
          jobRole: eng.job_role,
          expLevel: eng.exp_level,
          resourceType: eng.resource_type,
          homeBusiness: eng.home_business,
          attendanceStatus: eng.status,
          isActive: Number(eng.is_active) === 1,
        },
        weeklyQuota: {
          weekCode: quota.weekCode,
          maxReportableHours: quota.maxReportableHours,
          recommendedProjectQuota: quota.recommendedQuota,
          dispatchedHours: quota.dispatchedHours,
          reportedProjectHours: quota.reportedHours,
          remainingProjectQuota: quota.remainingReportQuota,
          nonProjectReservedHours: quota.nonProjectReservedHours,
          nonProjectReportedHours: quota.nonProjectReportedHours,
          nonProjectRemainingQuota: quota.nonProjectRemainingQuota,
          leaveHours: quota.leaveHours,
          satOvertime: `${quota.satOvertimeHours}h (${quota.satOvertimeStatus})`,
          sunOvertime: `${quota.sunOvertimeHours}h (${quota.sunOvertimeStatus})`,
        },
        dispatches: dispatches.map((d) => ({
          dispatchCode: d.dispatch_code,
          projectName: d.project_name,
          projectStatus: d.project_status,
          stageName: d.stage_name,
          dispatchHours: d.dispatch_hours,
          usedHours: d.used_hours,
          remainingHours: Math.max(0, Number(d.dispatch_hours) - Number(d.used_hours)),
          dispatchStatus: d.dispatch_status,
          canReport:
            d.dispatch_status === '已派工' &&
            !['暂停', '已终止', '归档'].includes(String(d.project_status || '')),
          period: `${d.plan_start_date} ~ ${d.due_date}`,
        })),
        activeProjects,
        pendingOrRejectedTimesheets: recentIssues,
        currentMonthAttendance: {
          monthCode,
          hasSnapshot: Boolean(snap),
          isLocked: Boolean(snap?.is_settled),
        },
      },
    };
  }

  if (toolName === 'inspect_project') {
    const kw = String(args?.keyword || '').trim();
    const statusFilter = String(args?.status || '').trim();

    const conds: string[] = [];
    const sqlParams: any[] = [];
    if (kw) {
      const escapedKw = kw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      const like = `%${escapedKw}%`;
      conds.push(`(p.project_code LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\')`);
      sqlParams.push(like, like);
    }
    if (role === 'engineer') {
      const engId = user.engineerId || -1;
      conds.push(
        `(EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.id AND pm.engineer_id = ? AND pm.member_status = '在组') OR (COALESCE(p.is_open_pool, 0) = 1 AND p.status = '进行中'))`
      );
      sqlParams.push(engId);
    } else if (role === 'pm') {
      conds.push(`p.pm_user_id = ?`);
      sqlParams.push(user.userId);
    }
    if (statusFilter && statusFilter !== '全部') {
      if (statusFilter === '售前') {
        conds.push(`COALESCE(p.is_presales, 0) = 1`);
      } else {
        conds.push(`p.status = ?`);
        sqlParams.push(statusFilter);
      }
    }
    const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const limitVal = kw ? 5 : 30;
    const projects = db
      .prepare(
        `SELECT p.id, p.project_code, p.name, p.customer_business, p.project_category, p.is_presales, p.status,
                p.current_stage, p.plan_start_date, p.plan_d3_date, p.pm_user_id, p.pm_name, p.is_open_pool
         FROM projects p
         ${whereSql}
         ORDER BY p.id DESC LIMIT ?`
      )
      .all(...sqlParams, limitVal) as Record<string, any>[];

    if (projects.length === 0) {
      return {
        toolName,
        summaryLabel: kw ? `未找到权限内匹配「${kw}」的项目` : '权限范围内暂无项目',
        citations: [{ id: 'overview', title: '00-总览与通用入门手册' }],
        data: {
          found: 0,
          note: '未找到符合条件且在当前账号权限范围内的项目（若为他人项目，PM 与工程师账号不可跨权查阅）。',
        },
      };
    }

    // 无关键字时返回紧凑列表与各状态聚合统计（先全量统计再截取前 12 条明细）
    if (!kw) {
      const allStatusRows = db
        .prepare(`SELECT p.is_presales, p.status FROM projects p ${whereSql}`)
        .all(...sqlParams) as { is_presales: number; status: string }[];
      const total = allStatusRows.length;
      const statusCounts: Record<string, number> = {};
      for (const p of allStatusRows) {
        const key = Number(p.is_presales) === 1 ? `售前(${p.status})` : p.status;
        statusCounts[key] = (statusCounts[key] || 0) + 1;
      }
      const list = projects.slice(0, 12).map((p) => {
        const isEngNonMember =
          role === 'engineer' &&
          !db
            .prepare(
              `SELECT 1 FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
            )
            .get(p.id, user.engineerId || -1);
        const pendingCnt = isEngNonMember
          ? null
          : role === 'engineer'
            ? (
                db
                  .prepare(`SELECT COUNT(*) as c FROM timesheets WHERE project_id = ? AND engineer_id = ? AND status = '待审'`)
                  .get(p.id, user.engineerId || -1) as { c: number }
              ).c
            : (
                db
                  .prepare(`SELECT COUNT(*) as c FROM timesheets WHERE project_id = ? AND status = '待审'`)
                  .get(p.id) as { c: number }
              ).c;
        const memberCnt = isEngNonMember
          ? null
          : (
              db
                .prepare(`SELECT COUNT(*) as c FROM project_members WHERE project_id = ? AND member_status = '在组'`)
                .get(p.id) as { c: number }
            ).c;
        return {
          projectCode: p.project_code,
          name: p.name,
          isPresales: Number(p.is_presales) === 1,
          businessLine: p.customer_business,
          status: p.status,
          currentStage: p.current_stage,
          planD3Date: p.plan_d3_date,
          pmName: p.pm_name,
          activeMembersCount: memberCnt,
          pendingTimesheetsCount: pendingCnt,
        };
      });
      return {
        toolName,
        summaryLabel: `已查询权限内项目列表（共 ${total} 个）`,
        citations: [],
        data: { total, statusCounts, projects: list },
      };
    }

    const details = projects.slice(0, 3).map((p) => {
      const isEngNonMember =
        role === 'engineer' &&
        !db
          .prepare(
            `SELECT 1 FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`
          )
          .get(p.id, user.engineerId || -1);

      const pendingTs = isEngNonMember
        ? []
        : role === 'engineer'
          ? (db
              .prepare(
                `SELECT t.timesheet_code, e.name as engineer_name, t.work_date, t.hours, t.approval_trigger_reason
                 FROM timesheets t
                 JOIN engineers e ON e.id = t.engineer_id
                 WHERE t.project_id = ? AND t.engineer_id = ? AND t.status = '待审'
                 ORDER BY t.work_date DESC LIMIT 10`
              )
              .all(p.id, user.engineerId || -1) as Record<string, any>[])
          : (db
              .prepare(
                `SELECT t.timesheet_code, e.name as engineer_name, t.work_date, t.hours, t.approval_trigger_reason
                 FROM timesheets t
                 JOIN engineers e ON e.id = t.engineer_id
                 WHERE t.project_id = ? AND t.status = '待审'
                 ORDER BY t.work_date DESC LIMIT 10`
              )
              .all(p.id) as Record<string, any>[]);

      const pendingClaims =
        isEngNonMember || role === 'engineer'
          ? 0
          : (
              db
                .prepare(`SELECT COUNT(*) as c FROM project_claims WHERE project_id = ? AND status = '待确认'`)
                .get(p.id) as { c: number }
            ).c;

      const activeBorrows =
        isEngNonMember || role === 'engineer'
          ? 0
          : (
              db
                .prepare(
                  `SELECT COUNT(*) as c FROM borrow_requests WHERE to_project_id = ? AND status IN ('待批', '通过')`
                )
                .get(p.id) as { c: number }
            ).c;

      const stages = db
        .prepare(
          `SELECT stage_order, stage_name, stage_status, planned_hours, plan_start_date, plan_end_date
           FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`
        )
        .all(p.id) as Record<string, any>[];

      const members = isEngNonMember
        ? []
        : (db
            .prepare(
              `SELECT e.name, e.engineer_code, pm.member_role, pm.assigned_job_role, pm.member_status
               FROM project_members pm
               JOIN engineers e ON e.id = pm.engineer_id
               WHERE pm.project_id = ? AND pm.member_status = '在组'`
            )
            .all(p.id) as Record<string, any>[]);

      return {
        projectCode: p.project_code,
        name: p.name,
        isPresales: Number(p.is_presales) === 1,
        businessLine: p.customer_business,
        status: p.status,
        currentStage: p.current_stage,
        planStartDate: p.plan_start_date,
        planD3Date: p.plan_d3_date,
        pmName: p.pm_name,
        isOpenPool: Number(p.is_open_pool) === 1,
        archiveBlockers: {
          pendingTimesheetsCount: pendingTs.length,
          pendingTimesheets: pendingTs,
          pendingClaimsCount: pendingClaims,
          activeOrPendingBorrowsCount: activeBorrows,
        },
        stages,
        activeMembersCount: isEngNonMember ? '未入组脱敏' : members.length,
        activeMembers: members,
      };
    });

    return {
      toolName,
      summaryLabel: `已实时查验项目「${details[0].name}」状态与阻塞项`,
      citations: [{ id: 'standards', title: '06-系统标准口径与核心逻辑表' }].filter((c) =>
        role === 'engineer' ? false : true
      ),
      data: { found: details.length, projects: details },
    };
  }

  if (toolName === 'inspect_engineer') {
    const kw = String(args?.keyword || '').trim();
    const jobRoleFilter = String(args?.jobRole || '').trim();
    const onlyAvailable = Boolean(args?.onlyAvailable);
    const onlyUnboundWecom = Boolean(args?.onlyUnboundWecom);
    if (role === 'engineer') {
      return executeAiTool('inspect_my_work_status', {}, user);
    }

    let rows: Record<string, any>[] = [];
    const singleUserJoin = `LEFT JOIN users u ON u.id = (
      SELECT id FROM users WHERE engineer_id = e.id ORDER BY is_active DESC, id DESC LIMIT 1
    )`;
    if (kw) {
      const escapedKw = kw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      const like = `%${escapedKw}%`;
      rows = db
        .prepare(
          `SELECT e.id, e.engineer_code, e.name, e.job_role, e.exp_level, e.resource_type, e.home_business,
                  e.status, e.is_active, e.skill_tags, u.department,
                  u.wecom_userid
           FROM engineers e
           ${singleUserJoin}
           WHERE e.name LIKE ? ESCAPE '\\' OR e.engineer_code LIKE ? ESCAPE '\\'
           ORDER BY e.is_active DESC, e.id DESC LIMIT 5`
        )
        .all(like, like) as Record<string, any>[];
    } else {
      const conds: string[] = [`e.is_active = 1`];
      const params: any[] = [];
      if (jobRoleFilter) {
        conds.push(`e.job_role = ?`);
        params.push(jobRoleFilter);
      }
      if (onlyUnboundWecom) {
        conds.push(`(u.wecom_userid IS NULL OR TRIM(u.wecom_userid) = '')`);
      }
      rows = db
        .prepare(
          `SELECT e.id, e.engineer_code, e.name, e.job_role, e.exp_level, e.resource_type, e.home_business,
                  e.status, e.is_active, e.skill_tags, u.department,
                  u.wecom_userid
           FROM engineers e
           ${singleUserJoin}
           WHERE ${conds.join(' AND ')}
           ORDER BY e.id DESC`
        )
        .all(...params) as Record<string, any>[];
    }

    if (rows.length === 0) {
      return {
        toolName,
        summaryLabel: kw ? `未找到匹配「${kw}」的工程师` : '暂无符合条件的在职工程师',
        citations: [{ id: 'hr-import', title: '12-HR录入与导入工程师操作手册' }].filter(() =>
          ['admin', 'hr', 'dispatcher'].includes(role)
        ),
        data: { found: 0 },
      };
    }

    const currWeek = getCurrentWeekCode();
    const pmMemberProjectIds =
      role === 'pm' && user.engineerId
        ? new Set(
            (
              db
                .prepare(
                  `SELECT project_id FROM project_members WHERE engineer_id = ? AND member_status = '在组'`
                )
                .all(user.engineerId) as { project_id: number }[]
            ).map((r) => Number(r.project_id))
          )
        : new Set<number>();

    const mapped = rows.map((e) => {
      const quota = getEngineerWeeklyQuotaSummary(e.id, currWeek, { readonly: true });
      const allActiveProjects = db
        .prepare(
          `SELECT p.id, p.project_code, p.name, p.status, p.pm_user_id, p.is_open_pool, pm.member_role
           FROM project_members pm
           JOIN projects p ON p.id = pm.project_id
           WHERE pm.engineer_id = ? AND pm.member_status = '在组' AND p.status NOT IN ('暂停', '已验收', '已完成', '已终止', '归档')`
        )
        .all(e.id) as Record<string, any>[];
      const visibleProjects =
        role === 'pm'
          ? allActiveProjects.filter(
              (p) =>
                Number(p.pm_user_id) === Number(user.userId) ||
                (Number(p.is_open_pool || 0) === 1 && p.status === '进行中') ||
                pmMemberProjectIds.has(Number(p.id))
            )
          : allActiveProjects;
      const otherActiveProjectCount =
        role === 'pm' ? Math.max(0, allActiveProjects.length - visibleProjects.length) : 0;
      const activeProjects = visibleProjects.map(({ id: _pid, pm_user_id: _pmu, is_open_pool: _iop, ...rest }) => rest);

      const borrows = (
        role === 'pm'
          ? db
              .prepare(
                `SELECT br.approval_code as borrow_code, p.name as target_project, br.status, br.start_date, br.expected_return_date
                 FROM borrow_requests br
                 JOIN projects p ON p.id = br.to_project_id
                 WHERE br.engineer_id = ? AND br.status IN ('待批', '通过') AND p.pm_user_id = ?
                 ORDER BY br.id DESC LIMIT 5`
              )
              .all(e.id, user.userId)
          : db
              .prepare(
                `SELECT br.approval_code as borrow_code, p.name as target_project, br.status, br.start_date, br.expected_return_date
                 FROM borrow_requests br
                 JOIN projects p ON p.id = br.to_project_id
                 WHERE br.engineer_id = ? AND br.status IN ('待批', '通过')
                 ORDER BY br.id DESC LIMIT 5`
              )
              .all(e.id)
      ) as Record<string, any>[];

      const hasInProgressDispatch = Boolean(
        db
          .prepare(
            `SELECT 1
             FROM dispatches d
             JOIN projects p ON p.id = d.project_id
             WHERE d.engineer_id = ?
               AND UPPER(TRIM(d.week_code)) = ?
               AND d.dispatch_hours > 0
               AND d.dispatch_status NOT IN ('已完成', '已撤销', '已顺延')
               AND p.status NOT IN ('已终止', '归档')
             LIMIT 1`
          )
          .get(e.id, currWeek)
      );

      const liveOccupancy =
        Number(e.is_active) === 0
          ? '已停用'
          : e.status === '休假'
            ? '休假'
            : allActiveProjects.length > 0 || hasInProgressDispatch
              ? '项目占用中'
              : '待派中';

      return {
        engineerCode: e.engineer_code,
        name: e.name,
        jobRole: e.job_role,
        expLevel: e.exp_level,
        resourceType: e.resource_type,
        homeBusiness: e.home_business || '无（浮动资源）',
        attendanceStatus: e.status,
        liveOccupancy,
        isActive: Number(e.is_active) === 1,
        wecomBound: Boolean(e.wecom_userid),
        department: e.department || '未关联企微部门',
        tags: (() => {
          try {
            return JSON.parse(e.skill_tags || '[]');
          } catch {
            return [];
          }
        })(),
        currentWeek: {
          weekCode: currWeek,
          dispatchedHours: quota.dispatchedHours,
          recommendedQuota: quota.recommendedQuota,
          remainingDispatchCapacity: quota.dispatchRemainingCapacity,
        },
        activeProjects,
        ...(role === 'pm' ? { otherActiveProjectCount } : {}),
        activeOrPendingCoreBorrows: borrows,
      };
    });

    const filtered = onlyAvailable
      ? mapped.filter((e) => e.isActive && e.attendanceStatus === '在岗' && e.liveOccupancy === '待派中')
      : mapped;

    if (!kw) {
      const byRole: Record<string, number> = {};
      const byOccupancy: Record<string, number> = {};
      for (const e of filtered) {
        byRole[e.jobRole] = (byRole[e.jobRole] || 0) + 1;
        byOccupancy[e.liveOccupancy] = (byOccupancy[e.liveOccupancy] || 0) + 1;
      }
      return {
        toolName,
        summaryLabel: `已实时统计并检索在职工程师（共 ${filtered.length} 人）`,
        citations: [],
        data: {
          total: filtered.length,
          byRole,
          byOccupancy,
          engineers: filtered.slice(0, 15).map((e) => ({
            engineerCode: e.engineerCode,
            name: e.name,
            jobRole: e.jobRole,
            expLevel: e.expLevel,
            resourceType: e.resourceType,
            liveOccupancy: e.liveOccupancy,
            wecomBound: e.wecomBound,
            remainingDispatchCapacity: e.currentWeek.remainingDispatchCapacity,
            tags: e.tags,
          })),
        },
      };
    }

    return {
      toolName,
      summaryLabel: `已查验工程师「${filtered[0]?.name || kw}」状态与借用记录`,
      citations: [],
      data: { found: filtered.length, engineers: filtered.slice(0, 3) },
    };
  }

  if (toolName === 'inspect_pending_approvals') {
    if (role === 'engineer') {
      const engId = user.engineerId || -1;
      const pendingTs = db
        .prepare(
          `SELECT t.timesheet_code, t.work_date, t.work_category, t.hours, t.approval_trigger_reason, p.name as project_name
           FROM timesheets t LEFT JOIN projects p ON p.id = t.project_id
           WHERE t.engineer_id = ? AND t.status = '待审' ORDER BY t.id DESC LIMIT 10`
        )
        .all(engId);
      const rejectedTs = db
        .prepare(
          `SELECT t.timesheet_code, t.work_date, t.hours, t.reject_reason as review_comment, p.name as project_name
           FROM timesheets t LEFT JOIN projects p ON p.id = t.project_id
           WHERE t.engineer_id = ? AND t.status = '驳回' ORDER BY t.id DESC LIMIT 5`
        )
        .all(engId);
      const overDisp = db
        .prepare(
          `SELECT d.dispatch_code, d.week_code, p.name as project_name, d.dispatch_hours
           FROM dispatches d JOIN projects p ON p.id = d.project_id
           WHERE d.engineer_id = ? AND d.dispatch_status = '超派工待协调' ORDER BY d.id DESC LIMIT 5`
        )
        .all(engId);
      return {
        toolName,
        summaryLabel: '已核查本人待审、驳回与超派工提醒',
        citations: [{ id: 'engineer', title: '01-工程师操作手册' }],
        data: { pendingTimesheets: pendingTs, rejectedTimesheets: rejectedTs, overDispatches: overDisp },
      };
    }

    if (role === 'pm') {
      const selfEngId = user.engineerId || -1;
      const pendingTs = db
        .prepare(
          `SELECT t.timesheet_code, e.name as engineer_name, p.name as project_name, t.work_date, t.hours, t.approval_trigger_reason
           FROM timesheets t
           JOIN projects p ON p.id = t.project_id
           JOIN engineers e ON e.id = t.engineer_id
           WHERE p.pm_user_id = ? AND t.engineer_id != ? AND t.status = '待审' AND t.work_category = '项目有效工时'
           ORDER BY t.id DESC LIMIT 15`
        )
        .all(user.userId, selfEngId);
      const pendingClaims = db
        .prepare(
          `SELECT pc.id as claim_id, e.name as engineer_name, p.name as project_name, pc.available_hours_per_week as weekly_hours
           FROM project_claims pc
           JOIN projects p ON p.id = pc.project_id
           JOIN engineers e ON e.id = pc.engineer_id
           WHERE p.pm_user_id = ? AND pc.engineer_id != ? AND pc.status = '待确认'`
        )
        .all(user.userId, selfEngId);
      const pendingOt = db
        .prepare(
          `SELECT q.week_code, e.name as engineer_name,
                  CASE WHEN q.sat_overtime_status = '待批' AND sp.pm_user_id = ? THEN q.sat_overtime_hours ELSE 0 END as sat_h,
                  CASE WHEN q.sun_overtime_status = '待批' AND sup.pm_user_id = ? THEN q.sun_overtime_hours ELSE 0 END as sun_h
           FROM weekly_quotas q
           JOIN engineers e ON e.id = q.engineer_id
           LEFT JOIN projects sp ON sp.id = q.sat_project_id
           LEFT JOIN projects sup ON sup.id = q.sun_project_id
           WHERE q.engineer_id != ?
             AND ((q.sat_overtime_status = '待批' AND sp.pm_user_id = ?)
               OR (q.sun_overtime_status = '待批' AND sup.pm_user_id = ?))`
        )
        .all(user.userId, user.userId, selfEngId, user.userId, user.userId);
      return {
        toolName,
        summaryLabel: '已核查 PM 名下项目待审报工、认领与加班',
        citations: [{ id: 'pm', title: '02-PM操作手册' }],
        data: { pendingTimesheets: pendingTs, pendingClaims, pendingWeekendOvertime: pendingOt },
      };
    }

    if (role === 'hr') {
      const snaps = db
        .prepare(
          `SELECT COUNT(*) as total,
                  SUM(CASE WHEN is_settled = 1 THEN 1 ELSE 0 END) as locked_cnt
           FROM attendance_snapshots WHERE month_code = ? AND is_latest = 1`
        )
        .get(monthCode) as { total: number; locked_cnt: number };
      const overlapWks = getMonthOverlappingWeeks(monthCode).map((w: { weekCode: string }) => w.weekCode);
      const wkCond =
        overlapWks.length > 0
          ? `(substr(TRIM(t.work_date), 1, 7) = ? OR (t.report_cycle_type = '每周报工' AND UPPER(TRIM(t.week_code)) IN (${overlapWks.map(() => '?').join(',')})))`
          : `substr(TRIM(t.work_date), 1, 7) = ?`;
      const blockingPending = db
        .prepare(
          `SELECT DISTINCT e.name as engineer_name, e.engineer_code, COUNT(t.id) as pending_cnt
           FROM attendance_snapshots a
           JOIN engineers e ON e.id = a.engineer_id
           JOIN timesheets t ON t.engineer_id = a.engineer_id
           WHERE a.month_code = ? AND a.is_latest = 1
             AND ${wkCond} AND t.status = '待审'
           GROUP BY e.id LIMIT 15`
        )
        .all(monthCode, monthCode, ...overlapWks);
      const unconfirmedSettlement = (
        db
          .prepare(`SELECT COUNT(*) as c FROM monthly_settlements WHERE month_code = ? AND is_confirmed = 0`)
          .get(monthCode) as { c: number }
      ).c;
      return {
        toolName,
        summaryLabel: `已核查 ${monthCode} 考勤锁月与月结阻塞情况`,
        citations: [{ id: 'hr', title: '04-HR操作手册' }],
        data: {
          monthCode,
          snapshotCount: snaps?.total || 0,
          lockedSnapshotCount: snaps?.locked_cnt || 0,
          blockingPendingTimesheets: blockingPending,
          unconfirmedSettlementCount: unconfirmedSettlement,
        },
      };
    }

    // dispatcher / admin
    const dispSelfEngId = role === 'dispatcher' && user.engineerId ? Number(user.engineerId) : -1;
    const pendingBorrows = db
      .prepare(
        `SELECT br.approval_code as borrow_code, e.name as engineer_name, p.name as target_project, br.start_date, br.expected_return_date
         FROM borrow_requests br
         JOIN engineers e ON e.id = br.engineer_id
         JOIN projects p ON p.id = br.to_project_id
         WHERE br.status = '待批' AND br.engineer_id != ? ORDER BY br.id DESC LIMIT 10`
      )
      .all(dispSelfEngId);
    const overDispatches = db
      .prepare(
        `SELECT d.dispatch_code, d.week_code, e.name as engineer_name, p.name as project_name, d.dispatch_hours
         FROM dispatches d
         JOIN engineers e ON e.id = d.engineer_id
         JOIN projects p ON p.id = d.project_id
         WHERE d.dispatch_status = '超派工待协调' ORDER BY d.id DESC LIMIT 10`
      )
      .all();
    const pendingNonProjTs = db
      .prepare(
        `SELECT t.timesheet_code, e.name as engineer_name, t.work_category, t.work_date, t.hours, t.approval_trigger_reason
         FROM timesheets t
         JOIN engineers e ON e.id = t.engineer_id
         WHERE t.status = '待审' AND t.work_category != '项目有效工时' AND t.engineer_id != ?
         ORDER BY t.id DESC LIMIT 10`
      )
      .all(dispSelfEngId);
    const pendingPmSelfClaims = db
      .prepare(
        `SELECT pc.id as claim_id, e.name as engineer_name, p.name as project_name, pc.available_hours_per_week as weekly_hours
         FROM project_claims pc
         JOIN projects p ON p.id = pc.project_id
         JOIN users pmu ON pmu.id = p.pm_user_id
         JOIN engineers e ON e.id = pc.engineer_id
         WHERE pc.status = '待确认' AND pmu.engineer_id = pc.engineer_id AND pc.engineer_id != ?`
      )
      .all(dispSelfEngId);
    const pendingPmSelfTimesheets = db
      .prepare(
        `SELECT t.timesheet_code, e.name as engineer_name, p.name as project_name, t.work_date, t.hours, t.approval_trigger_reason
         FROM timesheets t
         JOIN projects p ON p.id = t.project_id
         JOIN users pmu ON pmu.id = p.pm_user_id
         JOIN engineers e ON e.id = t.engineer_id
         WHERE t.status = '待审' AND pmu.engineer_id = t.engineer_id AND t.engineer_id != ?
         ORDER BY t.id DESC LIMIT 10`
      )
      .all(dispSelfEngId);
    const pendingPmSelfOvertime = db
      .prepare(
        `SELECT q.week_code, e.name as engineer_name,
                CASE WHEN q.sat_overtime_status = '待批' AND spm.engineer_id = q.engineer_id THEN q.sat_overtime_hours ELSE 0 END as sat_h,
                CASE WHEN q.sun_overtime_status = '待批' AND supm.engineer_id = q.engineer_id THEN q.sun_overtime_hours ELSE 0 END as sun_h
         FROM weekly_quotas q
         JOIN engineers e ON e.id = q.engineer_id
         LEFT JOIN projects sp ON sp.id = q.sat_project_id
         LEFT JOIN users spm ON spm.id = sp.pm_user_id
         LEFT JOIN projects sup ON sup.id = q.sun_project_id
         LEFT JOIN users supm ON supm.id = sup.pm_user_id
         WHERE ((q.sat_overtime_status = '待批' AND spm.engineer_id = q.engineer_id)
            OR (q.sun_overtime_status = '待批' AND supm.engineer_id = q.engineer_id))
           AND q.engineer_id != ?`
      )
      .all(dispSelfEngId);

    return {
      toolName,
      summaryLabel: '已核查全局待批 Core 借用、超派工协调、非项目及 PM 本人待审',
      citations: [{ id: role === 'admin' ? 'admin' : 'dispatcher', title: role === 'admin' ? '05-系统管理员操作手册' : '03-资源调度岗操作手册' }],
      data: {
        pendingBorrows,
        overDispatches,
        pendingNonProjectTimesheets: pendingNonProjTs,
        pendingPmSelfClaims,
        pendingPmSelfTimesheets,
        pendingPmSelfOvertime,
      },
    };
  }

  if (toolName === 'inspect_master_plan_bottleneck') {
    if (!['admin', 'dispatcher', 'pm', 'hr'].includes(role)) {
      return {
        toolName,
        summaryLabel: '无权访问人力资源主计划',
        citations: [],
        data: { error: '权限不足：工程师角色无权查看公司级人力资源主计划' },
      };
    }
    const sw = String(args?.startWeek || '').trim() || getCurrentWeekCode();
    const plan = buildDemandSupplyPlan({ granularity: 'week', startWeek: sw, horizon: 6 });
    const rawSummary = (plan as any).summary || {};
    // 严格零财务脱敏：剔除 totalDemandCost，仅保留工时、人头与紧张/闲置计数
    const kpis = {
      totalDemandHours: Number(rawSummary.totalDemandHours || 0),
      totalNormalSupplyHours: Number(rawSummary.totalNormalSupplyHours || 0),
      totalEffectiveSupplyHours: Number(rawSummary.totalEffectiveSupplyHours || 0),
      totalHardGapHours: Number(rawSummary.totalHardGapHours || 0),
      tightCount: Number(rawSummary.tightCount || 0),
      idleCount: Number(rawSummary.idleCount || 0),
      avgDemandHeadcount: Number(rawSummary.avgDemandHeadcount || 0),
      avgSupplyHeadcount: Number(rawSummary.avgSupplyHeadcount || 0),
    };
    const buckets = Array.isArray((plan as any).buckets) ? (plan as any).buckets : [];
    const tenseWeeks = buckets
      .filter((b: any) => b.tensionStatus === '紧张' || Number(b.normalGapHours || 0) > 0)
      .slice(0, 6)
      .map((b: any) => ({
        periodKey: b.weekCode,
        demandHours: Number(b.demandHours || 0),
        supplyHours: Number(b.normalSupplyHours || 0),
        gapHours: Number(b.normalGapHours || 0),
        gapRatePct: Number((Number(b.normalGapRate || 0) * 100).toFixed(1)),
        hardGapHours: Number(b.remainingHardGapHours || 0),
        tensionStatus: b.tensionStatus,
      }));
    const roleGapAcc = new Map<string, { totalGapHours: number; peakGapWeek: string; peakGapHours: number }>();
    for (const r of (plan as any).overtimeByRole || []) {
      const gap = Number(r.normalGapHours || 0);
      if (gap <= 0) continue;
      const roleName = String(r.category || '').trim();
      if (!roleName) continue;
      const prev = roleGapAcc.get(roleName) || { totalGapHours: 0, peakGapWeek: '', peakGapHours: 0 };
      prev.totalGapHours = Math.round((prev.totalGapHours + gap) * 10) / 10;
      if (gap > prev.peakGapHours) {
        prev.peakGapHours = Math.round(gap * 10) / 10;
        prev.peakGapWeek = String(r.weekCode || '');
      }
      roleGapAcc.set(roleName, prev);
    }
    const bottleneckRoles = Array.from(roleGapAcc.entries())
      .sort((a, b) => b[1].totalGapHours - a[1].totalGapHours)
      .slice(0, 3)
      .map(([jobRole, stat]) => ({ jobRole, ...stat }));
    const scenarioCnt =
      role === 'pm'
        ? (
            db
              .prepare(
                `SELECT COUNT(*) as c FROM master_plan_scenarios
                 WHERE created_by_user_id = ? OR (created_by_user_id IS NULL AND created_by = ?)`
              )
              .get(user.userId, user.displayName) as { c: number }
          ).c
        : (db.prepare(`SELECT COUNT(*) as c FROM master_plan_scenarios`).get() as { c: number }).c;
    const adjCnt =
      role === 'pm'
        ? (
            db
              .prepare(
                `SELECT COUNT(*) as c FROM master_plan_adjustments a
                 JOIN projects p ON p.id = a.project_id
                 WHERE p.pm_user_id = ?`
              )
              .get(user.userId) as { c: number }
          ).c
        : (db.prepare(`SELECT COUNT(*) as c FROM master_plan_adjustments`).get() as { c: number }).c;

    return {
      toolName,
      summaryLabel: `已实时测算 ${plan.startWeek} 起未来 6 周主计划负荷`,
      citations: [{ id: 'master-plan', title: '10-人力资源主计划与派工指引使用说明' }],
      data: {
        startWeek: plan.startWeek,
        kpis,
        tenseWeeks,
        bottleneckRoles,
        savedScenariosCount: scenarioCnt,
        appliedAdjustmentsCount: adjCnt,
      },
    };
  }

  if (toolName === 'search_system_knowledge') {
    const q = String(args?.query || '').trim();
    const hit = searchKnowledgeForRole(role, q);
    return {
      toolName,
      summaryLabel: '已检索系统规则与当前角色操作手册',
      citations: hit.citations,
      data: hit.data,
    };
  }

  if (toolName === 'inspect_system_health') {
    if (role !== 'admin') {
      return {
        toolName,
        summaryLabel: '权限不足',
        citations: [],
        data: { error: '仅系统管理员可查询系统运维与健康状态' },
      };
    }
    const integrity = (db.prepare(`PRAGMA integrity_check`).get() as { integrity_check: string }).integrity_check;
    const engCnt = (db.prepare(`SELECT COUNT(*) as c FROM engineers WHERE is_active = 1`).get() as { c: number }).c;
    const projCnt = (db.prepare(`SELECT COUNT(*) as c FROM projects WHERE status = '进行中'`).get() as { c: number }).c;
    const userCnt = (db.prepare(`SELECT COUNT(*) as c FROM users WHERE is_active = 1`).get() as { c: number }).c;
    const wecomCfg = db.prepare(`SELECT enabled FROM wecom_config WHERE id = 1`).get() as { enabled: number } | undefined;
    const aiCfg = db.prepare(`SELECT enabled, model_name, api_key FROM ai_llm_config WHERE id = 1`).get() as
      | { enabled: number; model_name: string; api_key: string }
      | undefined;
    const backups = listBackupSnapshots();
    const latestBk = backups.backups[0] || null;
    const manifestPath = path.join(DOCS_DIR, 'manuals-manifest.json');
    let manifest: any = null;
    if (fs.existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      } catch {
        manifest = null;
      }
    }

    return {
      toolName,
      summaryLabel: '已检查系统健康、热备与配置状态',
      citations: [
        { id: 'admin', title: '05-系统管理员操作手册' },
        { id: 'tech', title: '11-项目技术说明手册' },
      ],
      data: {
        dbIntegrity: integrity,
        activeEngineersCount: engCnt,
        ongoingProjectsCount: projCnt,
        activeUsersCount: userCnt,
        wecomEnabled: Number(wecomCfg?.enabled || 0) === 1,
        aiLlmEnabled: Number(aiCfg?.enabled || 0) === 1 && Boolean(aiCfg?.api_key),
        aiModelName: aiCfg?.model_name || '',
        backupConfig: backups.config.scheduleText,
        latestBackup: latestBk
          ? { filename: latestBk.filename, createdAt: latestBk.createdAt, sizeBytes: latestBk.sizeBytes }
          : null,
        docsManifest: manifest ? { version: manifest.version, count: manifest.count, syncedAt: manifest.syncedAt } : null,
      },
    };
  }

  return {
    toolName,
    summaryLabel: '未知工具',
    citations: [],
    data: { error: `不支持的工具: ${toolName}` },
  };
}
