/**
 * 从源码自动提取全站菜单权限、核心枚举、业务规则与真实报错目录，
 * 生成 docs/system-knowledge.json，使 AI 助手随代码同步更新认知。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROLE_LABELS,
  JOB_ROLES,
  EXP_LEVELS,
  ENGINEER_STATUSES,
  PROJECT_CATEGORIES,
  WORK_CATEGORIES,
  DEFAULT_LEVEL_CONFIG,
  DEFAULT_INITIAL_PASSWORD,
} from '../src/shared/domain.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

interface ExtractedMenu {
  key: string;
  label: string;
  roles: string[];
}

interface ExtractedError {
  module: string;
  status: number;
  message: string;
}

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const v = String(pkg.version || '2.6.3');
    return v.startsWith('v') ? v : `v${v}`;
  } catch {
    return 'v2.6.3';
  }
}

function extractMenusFromApp(): ExtractedMenu[] {
  const appPath = path.join(ROOT, 'src', 'App.tsx');
  const src = fs.readFileSync(appPath, 'utf8');
  const match = src.match(/const NAV_ITEMS:\s*NavItem\[\]\s*=\s*\[([\s\S]*?)\];/);
  if (!match) return [];
  const block = match[1];
  const itemRe = /\{\s*key:\s*'([^']+)',\s*label:\s*'([^']+)',[\s\S]*?roles:\s*\[([^\]]+)\]/g;
  const menus: ExtractedMenu[] = [];
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(block)) !== null) {
    const roles = m[3]
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
    menus.push({ key: m[1], label: m[2], roles });
  }
  return menus;
}

function extractErrorMessages(): ExtractedError[] {
  const routesDir = path.join(ROOT, 'server', 'routes');
  const files = fs.readdirSync(routesDir).filter((f) => f.endsWith('.ts')).sort();
  const seen = new Set<string>();
  const errors: ExtractedError[] = [];

  for (const file of files) {
    const modName = file.replace(/\.ts$/, '');
    const content = fs.readFileSync(path.join(routesDir, file), 'utf8');
    // 匹配 res.status(4xx).json({ error: '...' }) 或模板字符串中的固定文字
    const re = /res\.status\((4\d\d)\)\.json\(\{\s*error:\s*(['"`])((?:\\.|(?!\2)[\s\S]){3,140})\2/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const status = Number(m[1]);
      let msg = m[3].replace(/\s+/g, ' ').trim();
      // 保留可读结构，将 ${...} 占位符替换为 <...>
      msg = msg.replace(/\$\{[^}]+\}/g, '<...>');
      const key = `${modName}:${status}:${msg}`;
      if (seen.has(key)) continue;
      seen.add(key);
      errors.push({ module: modName, status, message: msg });
    }
  }
  return errors;
}

const knowledge = {
  version: readPackageVersion(),
  generatedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
  menus: extractMenusFromApp(),
  enums: {
    roles: ROLE_LABELS,
    jobRoles: JOB_ROLES,
    expLevels: EXP_LEVELS,
    engineerStatuses: ENGINEER_STATUSES,
    projectCategories: PROJECT_CATEGORIES,
    workCategories: WORK_CATEGORIES,
    defaultEngineerInitialPassword: DEFAULT_INITIAL_PASSWORD,
    levelUtilizationTargets: Object.fromEntries(
      Object.entries(DEFAULT_LEVEL_CONFIG).map(([k, v]) => [k, v.targetUtilization])
    ),
  },
  coreRules: [
    {
      topic: '工时填报与免审直通条件',
      detail:
        '每日/每周报工工时必须为 1~24 正整数小时，单日累计不可超过 24h。项目有效工时必须关联状态为「已派工」的派工单，所属项目不可为「归档/已终止」，且报工日期所在自然周必须与派工单周次一致。同时满足「派工余量内 + 周项目额度内 + 单日累计<=8h + 非周末非勾选加班」时免审直通为「通过」，否则进入「待审」（项目类由所属项目 PM 审批，非项目超预留额度由调度/管理员审批）。',
    },
    {
      topic: '非项目工时与预留免审额度',
      detail:
        '「内部支持」「培训」「待派闲置」不占用项目周派工额度，但共用本周「非项目预留免审额度」（待审和已通过均占额度，驳回或撤回后释放，超额则整笔转资源调度岗或管理员审批）。',
    },
    {
      topic: '周可报工时上限与周推荐额度',
      detail:
        '周可报工时上限 = 周工作日工时(默认40h) - 请假工时 + 已批准周六加班 + 已批准周日加班；周推荐项目额度（周可派工上限）= 周可报工时上限 × 职级目标利用率（助理90% / 工程师80% / 高级70% / 资深60%）。',
    },
    {
      topic: 'Core 跨业务借用红线',
      detail:
        '资源类型为 CORE（核心定向）的工程师进入非归属业务线的项目，必须先发起「Core 借用申请」并经调度岗或管理员批准，审批通过后系统自动将其加入项目组，未获批前禁止立项主责、入组、派工或报工。',
    },
    {
      topic: '项目归档与月末锁月前置校验',
      detail:
        '项目名下仍存在状态为「待审」的报工时，禁止将项目状态改为「归档」或推进至归档/结项阶段。当月在册考勤快照工程师仍存在「待审」报工时，HR 不可点击「锁定本月快照」，也不可确认该员工月度结算。',
    },
    {
      topic: '人力资源主计划五大硬约束',
      detail:
        '1. 项目总周期不可超过 D3 交付日期；2. 阶段严格串联不可重叠或颠倒；3. AI 自动平衡单阶段偏移上限为 ±14 天（人工拖拽不限）；4. 调整不可缩减阶段预算工时；5. 已开工或已有历史派工/报工的阶段起点受保护不可随意挪动。',
    },
    {
      topic: '账号密码与企微绑定规则',
      detail:
        `工程师工号强制必填且作为登录账号（初始密码默认 ${DEFAULT_INITIAL_PASSWORD}），系统按工号优先匹配企业微信通讯录并同步部门树。修改密码强制至少 8 位且同时包含字母与数字，不可使用常见弱口令或与账号相同；改密后旧会话立即失效。`,
    },
  ],
  errorCatalog: extractErrorMessages(),
};

const outPath = path.join(ROOT, 'docs', 'system-knowledge.json');
fs.writeFileSync(outPath, JSON.stringify(knowledge, null, 2) + '\n', 'utf8');
console.log(
  `Knowledge extracted: menus=${knowledge.menus.length}, rules=${knowledge.coreRules.length}, errors=${knowledge.errorCatalog.length} -> docs/system-knowledge.json`
);
