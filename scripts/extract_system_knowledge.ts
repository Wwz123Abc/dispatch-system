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
  fieldGlossary: [
    {
      field: '项目基准报价 (元)',
      aliases: ['基准报价', '基准合同报价', 'baseline_quote', 'quote_ratio', '项目报价'],
      location: '「项目与项目组 → 项目立项登记」（正式项目立项，默认预填 500000）、售前卡片「转为正式项目」、以及「项目详情 → 项目设置、验收与配置」',
      meaning: '该项目面向客户的预计/参考报价金额（元），用于在立项和转正配置人力预算时衡量人力成本占报价的比例。',
      rules:
        '1) 必须为非负数字（可填 0）；2) 售前项目立项时不填此项（表单切换为「售前预估总工时 (h)」，后端强制存 0），待成单「转为正式项目」时再填；3) 立项/转正配置岗位人力时实时计算「预计总人力成本 ÷ 项目基准报价」，超过 60% 触发琥珀色预警（≤60% 绿色）；4) 不影响工时单价、派工额度、绩效打分和 HR 月结盈亏结算。',
      visibility: '仅「工程师 (engineer)」角色隐藏脱敏；PM、资源调度岗、HR、系统管理员均可查看（PM、调度岗、管理员可在立项或项目设置中填写修改）。',
      managementOnly: true,
    },
    {
      field: 'CBB 复用物料金额与项目物料总金额',
      aliases: ['cbb', '物料总金额', 'cbb_material_amount', 'total_material_amount'],
      location: '「项目与项目组 → 项目详情 → 页签4：项目设置、移交与验收」',
      meaning: '记录项目的物料总金额与其中可复用标准化模块（CBB）金额，用于项目商务参考与 CBB 复用统计。',
      rules: '均须为非负数字，且硬校验「CBB 复用物料金额 ≤ 项目物料总金额」。',
      visibility: '仅「工程师 (engineer)」角色隐藏；PM、调度岗、HR、系统管理员可见。',
      managementOnly: true,
    },
    {
      field: '周期标记与重要度标记',
      aliases: ['周期标记', '重要度标记', '长周期', '紧急', 'cycleTag', 'importanceTag'],
      location: '「项目与项目组 → 项目立项登记」及「项目详情 → 项目设置、移交与验收」',
      meaning: '周期标记（标准 / 长周期 / 紧急）与重要度标记，用于「人力资源主计划」AI 平衡建议与排期调整时的优先级权重排序。',
      rules: '默认均为「标准」，主计划调度优先级会优先保护高重要度/紧急项目。',
      visibility: '全员项目详情可见（仅管理角色在立项/设置中编辑）。',
      managementOnly: false,
    },
    {
      field: '项目归属与检索维度（客户/部门/产品/BD/BU）',
      aliases: ['归属维度', '客户', '部门', '产品', 'BD', 'BU'],
      location: '「项目与项目组 → 项目立项登记」顶部与项目列表多维筛选栏',
      meaning: '项目的 5 个商务/组织检索标签，支持历史输入自动补全，方便在项目列表按多维度组合检索。',
      rules: '全部为选填项（非必填），不影响立项校验与工时核算。',
      visibility: '所有有项目查看权限的角色均可见，PM/调度/管理员可维护。',
      managementOnly: false,
    },
    {
      field: '售前项目 (PRE-) 与转为正式项目',
      aliases: ['售前项目', '售前', '转为正式项目', '转正', 'PRE-'],
      location: '「项目与项目组 → 项目立项登记 → 售前项目登记」与售前项目卡片「转为正式项目」',
      meaning: '用于承接尚未正式签单但已投入人力的售前评估与方案对接，自动生成 PRE- 编号。',
      rules: '售前登记不绑定岗位模板也不填基准报价（系统自动存 0），可正常组队、派工、报工并纳入主计划与月结；成单后点击「转为正式项目」补全模板、基准报价与阶段预算，100% 保留原有成员、派工与历史工时。',
      visibility: '所有角色可见对应看板与 `[售前]` 标识；财务报价仅对工程师隐藏。',
      managementOnly: false,
    },
    {
      field: '职级与标准单价',
      aliases: ['职级', '标准单价', '等级工价', '目标利用率', '经验等级'],
      location: '「资源档案与画像」及「RBAC 与系统配置 → 等级基准」',
      meaning: '全系统统一为 4 档职级（助理工程师 / 工程师 / 高级工程师 / 资深工程师），替代旧称「经验等级」。',
      rules: '个人标准单价由管理员配置的「职级等级工价 ÷ 目标利用率（90%/80%/70%/60%）」统一自动核定，不再手工单独维护个人单价。',
      visibility: '单价与基准工价仅对「工程师 (engineer)」角色严格隐藏；PM 仅可看本人项目及近 3 个月退组人员成本明细。',
      managementOnly: true,
    },
    {
      field: '标签组与方案 B 动态模板导入',
      aliases: ['标签组', '标签名称', '标签库管理', '导入模板', '方案B'],
      location: '「资源档案与画像 → 标签库管理 / 下载导入模板 / 一键导入档案」',
      meaning: '零预置默认数据的两级标签体系（标签组 → 标签名称），用于技能、资质或产线经验分类筛选。',
      rules: 'HR/调度/管理员可自由新建标签组与标签；点击「下载导入模板」会自动按当前标签组生成 `标签-<组名>` 动态分列，导入时自动跳过示例行并兼容 Excel 日期格式。',
      visibility: '全部角色可在档案查看标签，HR/调度/管理员可维护标签库与导入。',
      managementOnly: false,
    },
    {
      field: 'D3 交付日与全节点阶段考核（方案 A）',
      aliases: ['D3', 'D3交付日', '阶段考核', '节点考核', '逾期预警'],
      location: '「项目与项目组 → 项目详情 → 阶段流转管控」与「工作台总览」',
      meaning: 'D3 为项目计划最终交付日期；系统采用全节点阶段考核（方案 A），对所有已维护计划完成日的阶段节点统一做准时/逾期考核。',
      rules: '各阶段计划结束日不可晚于 D3，阶段严格串联不可重叠；逾期未流转节点会在工作台与项目卡片自动预警。',
      visibility: '项目相关成员与管理角色均可见阶段进度与 D3 预警。',
      managementOnly: false,
    },
    {
      field: '周推荐项目额度与非项目预留免审额度',
      aliases: ['周推荐项目额度', '非项目预留免审额度', '可报上限', '免审额度'],
      location: '「工时报工与审核」顶部额度卡片与「周派工与借用审批」',
      meaning: '衡量工程师每周可安排的项目有效工时上限及非项目免审工时配额。',
      rules: '周可报上限 = 周工作日工时(默认40h) - 请假 + 已批周六/周日加班；周推荐项目额度 = 周可报上限 × 职级目标利用率；「培训」「内部支持」「待派闲置」共用自然周非项目免审额度，超出整笔转调度/管理员审批。',
      visibility: '工程师可看本人额度，PM/调度/HR/管理员可看权限范围内人员额度。',
      managementOnly: false,
    },
    {
      field: '安全物理删除',
      aliases: ['物理删除', '删除工程师', '删除账号'],
      location: '「资源档案与画像」工程师卡片操作区（仅系统管理员可见）',
      meaning: '用于彻底清理误录且尚未产生任何业务流转的工程师档案及关联系统账号。',
      rules: '系统自动校验是否存在项目成员、派工、报工、借用、认领、考勤快照或月结等关联数据；有业务数据则强制拦截并提示改用「停用」，绝不影响企业微信通讯录原数据。',
      visibility: '仅「系统管理员 (admin)」可见与可执行。',
      managementOnly: true,
    },
  ],
  errorCatalog: extractErrorMessages(),
};

const outPath = path.join(ROOT, 'docs', 'system-knowledge.json');
fs.writeFileSync(outPath, JSON.stringify(knowledge, null, 2) + '\n', 'utf8');
console.log(
  `Knowledge extracted: menus=${knowledge.menus.length}, rules=${knowledge.coreRules.length}, errors=${knowledge.errorCatalog.length} -> docs/system-knowledge.json`
);
