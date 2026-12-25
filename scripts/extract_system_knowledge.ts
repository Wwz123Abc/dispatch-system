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

interface ExtractedApiRoute {
  module: string;
  method: string;
  path: string;
  supportsBatch: boolean;
  supportsImport: boolean;
  supportsExport: boolean;
}

function extractApiCapabilities(): ExtractedApiRoute[] {
  const routesDir = path.join(ROOT, 'server', 'routes');
  const files = fs.readdirSync(routesDir).filter((f) => f.endsWith('.ts')).sort();
  const routes: ExtractedApiRoute[] = [];
  const seen = new Set<string>();
  const re = /\.(get|post|patch|put|delete)\(\s*['"`]([^'"`]+)['"`]/g;

  for (const file of files) {
    const modName = file.replace(/\.ts$/, '');
    const content = fs.readFileSync(path.join(routesDir, file), 'utf8');
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const method = m[1].toUpperCase();
      const routePath = m[2];
      const key = `${method}:${routePath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const lower = routePath.toLowerCase();
      routes.push({
        module: modName,
        method,
        path: routePath,
        supportsBatch: lower.includes('batch'),
        supportsImport: lower.includes('import'),
        supportsExport: lower.includes('export') || lower.includes('template'),
      });
    }
  }
  return routes;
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

function extractPageUiLabels(): Record<string, string[]> {
  const pagesDir = path.join(ROOT, 'src', 'pages');
  const files = fs.readdirSync(pagesDir).filter((f) => f.endsWith('.tsx')).sort();
  const out: Record<string, string[]> = {};
  for (const file of files) {
    const content = fs.readFileSync(path.join(pagesDir, file), 'utf8');
    const labels = new Set<string>();
    const labelRe = /<label[^>]*>([^<>{]{2,40})<\/label>/g;
    let m: RegExpExecArray | null;
    while ((m = labelRe.exec(content)) !== null) {
      const txt = m[1].replace(/\s+/g, ' ').trim();
      if (txt && !txt.includes('{')) labels.add(txt);
    }
    if (labels.size > 0) {
      out[file.replace(/\.tsx$/, '')] = Array.from(labels);
    }
  }
  return out;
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
        '每日报工单笔必须为 1~24 正整数小时，单日累计不可超过 24h；每周报工单笔必须为 1~84 正整数小时，且同一自然周累计填报工时不可超过 84h。项目有效工时必须关联状态为「已派工」的派工单，所属项目不可为「暂停/归档/已终止」，且报工日期所在自然周必须与派工单周次一致。同时满足「派工余量内 + 周项目额度内 + 单日累计<=8h（或每周报工未触发加班） + 非周末非勾选加班」时免审直通为「通过」（PM 本人合规报工亦免审直通），否则进入「待审」（普通工程师项目单由所属项目 PM 审批；PM 本人项目待审/周末加班及批量代报本人超额均严禁自批，强制转资源调度岗或管理员审批；非项目超预留额度由调度/管理员审批，调度岗本人单转管理员审批）。',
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
    // 一、资源档案与画像（6 项）
    {
      category: '资源档案与画像',
      field: 'Core 核心工程师 vs Float 浮动工程师',
      aliases: ['CORE', 'FLOAT', '核心绑定', '浮动共享', '资源属性', '资源类型'],
      location: '「资源档案与画像 → 新增工程师档案 / 编辑」及列表属性筛选',
      meaning: 'CORE 代表固定归属某一主责客户/业务线的核心工程师；FLOAT 代表无单一业务线绑定、面向全公司动态调配的弹性工程师。',
      rules: 'CORE 跨业务线进入其他项目必须先提交「Core 借用申请」并获调度岗/管理员批准（先批后入）；FLOAT 可自由入组或通过「开放认领池」主动报名。',
      visibility: '全员可见资源分类标识。',
      managementOnly: false,
    },
    {
      category: '资源档案与画像',
      field: '职级与标准单价',
      aliases: ['职级', '标准单价', '等级工价', '目标利用率', '经验等级', '费率'],
      location: '「资源档案与画像」及「RBAC 与系统配置 → 等级基准」',
      meaning: '全系统统一为 4 档职级（助理工程师 / 工程师 / 高级工程师 / 资深工程师），替代旧称「经验等级」。',
      rules: '个人标准单价由管理员配置的「职级等级工价 ÷ 目标利用率（90%/80%/70%/60%）」统一自动核定，不再手工单独维护个人独立单价。',
      visibility: '单价与基准工价仅对「工程师 (engineer)」角色严格隐藏；PM 仅可看本人项目及近 3 个月退组人员成本明细。',
      managementOnly: true,
    },
    {
      category: '资源档案与画像',
      field: '考勤出勤状态 vs 实时占用状态（待派中/项目占用中）',
      aliases: ['待派中', '项目占用中', '在岗', '出差', '休假', '实时状态', '状态筛选'],
      location: '「资源档案与画像」状态筛选条及工程师卡片徽章',
      meaning: '出勤状态（在岗 / 出差 / 休假）反映人员日常考勤状态；实时占用状态（待派中 / 项目占用中）反映其当前是否承担项目派工或项目组任务。',
      rules: '「待派中 / 项目占用中」由系统按当前在组项目与本周有效派工实时自动联动计算；新建/导入工程师初始默认为「在岗 · 待派中」。',
      visibility: '全员可见（工程师基础名录仅限同项目组在组成员）。',
      managementOnly: false,
    },
    {
      category: '资源档案与画像',
      field: '工程师工号与企微自动绑定',
      aliases: ['工程师工号', '工号', '初始密码', '企微部门树', '企业微信绑定'],
      location: '「资源档案与画像 → 新增工程师档案 / 一键导入档案」及左侧「企微部门树」',
      meaning: '工程师工号是全系统唯一员工标识，建档时强制必填，并同步作为默认系统登录账号与企业微信匹配键。',
      rules: '新建/导入工程师自动开通 engineer 登录账号（账号=工号，初始密码默认 123456），自动按工号匹配企微通讯录并归入对应企微部门树。',
      visibility: 'HR / 调度岗 / PM / 管理员可建档开户；工程师可见本人档案。',
      managementOnly: false,
    },
    {
      category: '资源档案与画像',
      field: '标签组与方案 B 动态模板导入',
      aliases: ['标签组', '标签名称', '标签库管理', '导入模板', '方案B', '动态分列'],
      location: '「资源档案与画像 → 标签库管理 / 下载导入模板 / 一键导入档案」',
      meaning: '零预置默认数据的两级标签体系（标签组 → 标签名称），用于技能、资质或产线经验分类筛选。',
      rules: 'HR/调度/管理员可自由新建标签组与标签；点击「下载导入模板」会自动按当前标签组生成 `标签-<组名>` 动态分列（多标签用顿号/逗号分隔），导入时自动跳过示例行并兼容 Excel 日期格式。',
      visibility: '全部角色可在档案查看与筛选标签，HR/调度/管理员可维护标签库与批量导入。',
      managementOnly: false,
    },
    {
      category: '资源档案与画像',
      field: '安全物理删除',
      aliases: ['物理删除', '删除工程师', '删除账号', '停用'],
      location: '「资源档案与画像」工程师卡片操作区（仅系统管理员可见）',
      meaning: '用于彻底清理误录且尚未产生任何业务流转的工程师档案及关联系统账号。',
      rules: '系统自动校验是否存在项目成员、派工、报工、借用、认领、考勤快照或月结等关联数据；有业务数据则强制拦截并提示改用「停用」，绝不影响企业微信通讯录原数据。',
      visibility: '仅「系统管理员 (admin)」可见与可执行。',
      managementOnly: true,
    },

    // 二、项目立项、阶段与组队（9 项）
    {
      category: '项目立项与组队',
      field: '项目基准报价 (元)',
      aliases: ['基准报价', '基准合同报价', 'baseline_quote', 'quote_ratio', '项目报价'],
      location: '「项目与项目组 → 项目立项登记」（正式项目立项，默认预填 500000）、售前卡片「转为正式项目」、以及「项目详情 → 项目设置、移交与验收」',
      meaning: '该项目面向客户的预计/参考报价金额（元），用于在立项和转正配置人力预算时衡量人力成本占报价的比例。',
      rules:
        '1) 必须为非负数字（可填 0）；2) 售前项目立项时不填此项（表单切换为「售前预估总工时 (h)」，后端强制存 0），待成单「转为正式项目」时再填；3) 立项/转正配置岗位人力时实时计算「预计总人力成本 ÷ 项目基准报价」，超过 60% 触发琥珀色预警（≤60% 绿色）；4) 不影响工时单价、派工额度、绩效打分和 HR 月结盈亏结算。',
      visibility: '仅「工程师 (engineer)」角色隐藏脱敏；PM、资源调度岗、HR、系统管理员均可查看（PM、调度岗、管理员可在立项或项目设置中填写修改）。',
      managementOnly: true,
    },
    {
      category: '项目立项与组队',
      field: 'CBB 复用物料金额与项目物料总金额',
      aliases: ['cbb', '物料总金额', 'cbb_material_amount', 'total_material_amount'],
      location: '「项目与项目组 → 项目详情 → 页签4：项目设置、移交与验收」',
      meaning: '记录项目的物料总金额与其中可复用标准化模块（CBB）金额，用于项目商务参考与 CBB 复用统计。',
      rules: '均须为非负数字，且硬校验「CBB 复用物料金额 ≤ 项目物料总金额」。',
      visibility: '仅「工程师 (engineer)」角色隐藏；PM、调度岗、HR、系统管理员可见。',
      managementOnly: true,
    },
    {
      category: '项目立项与组队',
      field: '项目归属与检索维度（客户/部门/产品/BD/BU）',
      aliases: ['归属维度', '客户', '部门', '产品', 'BD', 'BU'],
      location: '「项目与项目组 → 项目立项登记」顶部与项目列表多维筛选栏',
      meaning: '项目的 5 个商务/组织检索标签，支持历史输入自动补全，方便在项目列表按多维度组合检索。',
      rules: '全部为选填项（非必填），不影响立项校验与工时核算。',
      visibility: '所有有项目查看权限的角色均可见，PM/调度/管理员可维护。',
      managementOnly: false,
    },
    {
      category: '项目立项与组队',
      field: '周期标记与重要度标记',
      aliases: ['周期标记', '重要度标记', '长周期', '紧急', 'cycleTag', 'importanceTag'],
      location: '「项目与项目组 → 项目立项登记」及「项目详情 → 项目设置、移交与验收」',
      meaning: '周期标记（标准 / 长周期 / 紧急）与重要度标记，用于「人力资源主计划」AI 平衡建议与排期调整时的优先级权重排序。',
      rules: '默认均为「标准」，主计划调度优先级会优先保护高重要度/紧急项目。',
      visibility: '全员项目详情可见（仅管理角色在立项/设置中编辑）。',
      managementOnly: false,
    },
    {
      category: '项目立项与组队',
      field: '售前项目 (PRE-) 与转为正式项目',
      aliases: ['售前项目', '售前', '转为正式项目', '转正', 'PRE-'],
      location: '「项目与项目组 → 项目立项登记 → 售前项目登记」与售前项目卡片「转为正式项目」',
      meaning: '用于承接尚未正式签单但已投入人力的售前评估与方案对接，自动生成 PRE- 编号。',
      rules: '售前登记不绑定岗位模板也不填基准报价（系统自动存 0），可正常组队、派工、报工并纳入主计划与月结；成单后点击「转为正式项目」补全模板、基准报价与阶段预算，100% 保留原有成员、派工与历史工时。',
      visibility: '所有角色可见对应看板与 `[售前]` 标识；财务报价仅对工程师隐藏。',
      managementOnly: false,
    },
    {
      category: '项目立项与组队',
      field: 'A/B/C 岗位模板与组队匹配结论（高配/低配/跨岗/超编/计划外）',
      aliases: ['岗位模板', '完全匹配', '高配', '低配', '跨岗', '超编', '计划外', 'A类', 'B类', 'C类'],
      location: '「项目与项目组 → 项目立项登记」及「项目详情 → 项目组成员 / 岗位等级需求」',
      meaning: '标准模板在项目全周期按「岗位 × 职级 × 人数 × 人均工时」展开需求；选人进组时自动对照岗位需求并实时给出匹配结论。',
      rules: '完全匹配=岗位与职级一致；高配=实际职级高于需求职级；低配=实际职级低于需求职级；跨岗=岗位不一致；超编=人数超出该槽位需求；计划外=无对应需求槽位的额外成员。',
      visibility: '匹配结论全员可见，其中附带的「单人/整组估算成本差额」对工程师隐藏。',
      managementOnly: false,
    },
    {
      category: '项目立项与组队',
      field: '阶段节点预计工时/成本与手工锁定',
      aliases: ['阶段预算', '占比', '手工锁定', 'manual_hours_locked', '阶段流转管控'],
      location: '「项目与项目组 → 项目立项登记」及「项目详情 → 阶段流转管控」',
      meaning: '为项目各阶段配置预计工时与预计成本（支持直接填报并自动反算占比），用于在周派工时实时比对阶段预算结余。',
      rules: '在立项或阶段详情手工调整阶段预计工时后，系统标记 `manual_hours_locked` 锁定该阶段工时，防止后续修改全周期需求时意外覆盖；已完成阶段不可调整。',
      visibility: '阶段工时全员可见；阶段预计/已派/已报成本仅对工程师隐藏。',
      managementOnly: false,
    },
    {
      category: '项目立项与组队',
      field: 'D3 交付日与全节点阶段考核（方案 A）',
      aliases: ['D3', 'D3交付日', '阶段考核', '节点考核', '逾期预警', '方案A'],
      location: '「项目与项目组 → 项目详情 → 阶段流转管控」与「工作台总览」',
      meaning: 'D3 为项目计划最终交付日期；系统采用全节点阶段考核（方案 A），对所有已维护计划完成日的阶段节点统一做准时/逾期考核。',
      rules: '各阶段计划结束日不可晚于 D3，阶段严格串联不可重叠；逾期未流转节点会在工作台与项目卡片自动预警。',
      visibility: '项目相关成员与管理角色均可见阶段进度与 D3 预警。',
      managementOnly: false,
    },
    {
      category: '项目立项与组队',
      field: '项目组成员入组方式（单人 / 企微树批量拉人 / CSV 批量导入 / 开放池认领）',
      aliases: ['加入项目组', '批量拉人', '批量入组', '批量导入成员', '项目成员导入', 'CSV导入成员', '开放认领'],
      location: '「项目与项目组 → 点击项目卡片 → 项目详情 → 页签『项目组成员』」',
      meaning: '项目立项后，PM、资源调度岗与管理员可通过「单人选人入组」「企微树批量拉人」「CSV 批量导入成员」三种方式往项目组添加成员；开启「同步开放至“浮动工程师认领池”」的项目还支持浮动工程师自主认领。',
      rules: '1) 单人入组：在「项目组成员」页签选人并点击「+ 加入项目组」；2) 企微树批量拉人：切换「企微树批量拉人」，多选勾选工程师并填写统一入组原因后点「批量入组」；3) CSV 批量导入：点击「CSV 批量导入成员」→「下载项目成员导入模板」→ 填写工号后上传导入（自动跳过 EXAMPLE-* 示例行）；4) 开放池认领：浮动工程师点「我要认领」，由 PM 或资源调度岗（及管理员）审批入组；5) 上述全部方式均受 F01 Core 跨业务借用审批、停用人员与「暂停/已终止/归档」项目状态拦截。',
      visibility: '仅项目负责 PM、资源调度岗、管理员可执行拉人/导入操作；工程师可查看组员及认领开放池项目。',
      managementOnly: false,
    },
    {
      category: '项目立项与组队',
      field: '开放认领池与一键中止/归档/重新启动',
      aliases: ['开放认领池', '一键中止', '归档', '重新启动', '已终止', '暂停'],
      location: '「项目与项目组」项目卡片底部操作栏及「开放认领池」页签',
      meaning: '开放认领池允许 FLOAT 工程师主动报名加入项目；一键中止/归档用于结项或取消项目；重新启动可将暂停/已终止项目恢复为进行中。',
      rules: '归档前必须清零项目名下「待审」报工；中止或归档会自动撤销无报工派工单、将有已批报工的派工单收缩结清并退出在组成员；重启会恢复非跨业务成员（跨业务 Core 仍需有效借用）。',
      visibility: '工程师可浏览与报名开放认领池；立项/中止/归档/重启仅 PM（本人项目）、调度岗、管理员可操作。',
      managementOnly: false,
    },

    // 三、人力资源主计划（6 项）
    {
      category: '人力资源主计划',
      field: '周/月双视角与四大系列（全员/核心工程/关键岗位/Core）',
      aliases: ['主计划', '四大系列', '关键岗位', '全员', '核心工程', '按周滚动', '按月汇总'],
      location: '「人力资源主计划」顶部视角切换与筛选条',
      meaning: '按周滚动用于精准指导派工，按月汇总用于评估中期供需缺口（跨月「每周报工」按周一~周五工作日重叠比例拆分至各自然月；锁月校验整笔拦截跨月每周报工）。',
      rules: '四大系列分别按全员、核心工程、5 类关键岗位（机械/电气/软件/系统工程师/项目工程师）及 Core 资源维度切片统计供需。',
      visibility: 'PM、调度岗、HR、管理员可见（工程师不可访问主计划）。',
      managementOnly: true,
    },
    {
      category: '人力资源主计划',
      field: '紧张周（缺口 >15%）与周末加班测算',
      aliases: ['紧张周', '硬缺口', '缺口率', '周末加班参考'],
      location: '「人力资源主计划 → 需求趋势与缺口看板 / 周末加班参考」',
      meaning: '当某周需求工时超出供给工时的比例大于 15% 时，系统自动标红为「紧张周」并测算建议周末加班人天/小时。',
      rules: '缺口率 = (需求工时 − 供给工时) ÷ 供给工时 × 100%；仅作排期与加班参考，不自动下发实际加班单。',
      visibility: 'PM、调度岗、HR、管理员可见。',
      managementOnly: true,
    },
    {
      category: '人力资源主计划',
      field: '摊分权重曲线与手工覆盖周次',
      aliases: ['摊分曲线', '权重曲线', '手工覆盖', '调排期/覆盖'],
      location: '「人力资源主计划 → 阶段明细 → 调排期/覆盖」及「项目详情 → 阶段流转管控」',
      meaning: '决定阶段计划工时如何按周摊分到主计划（均匀、前重后轻、中峰等），也可对特定周次手工指定覆盖工时。',
      rules: '各周手工覆盖工时之和不可超过该阶段预算工时，剩余未覆盖部分按权重曲线自动摊分到其余周工作日。',
      visibility: '调度岗/管理员可调全项目，PM 仅可调本人负责项目（已完成阶段均锁定不可改）。',
      managementOnly: true,
    },
    {
      category: '人力资源主计划',
      field: '主计划五大硬约束',
      aliases: ['五大硬约束', '硬约束', '串联排期', '阶段重叠'],
      location: '「人力资源主计划 → AI 平衡与拖拽模拟」',
      meaning: '主计划排期模拟与回写时必须严格遵守的 5 条底线校验规则。',
      rules: '1) 项目总周期不可超过 D3 交付日；2) 阶段严格串联不可重叠或颠倒；3) AI 自动平衡单阶段偏移上限 ±14 天（人工拖拽不限周期）；4) 调整不可缩减阶段预算工时；5) 已开工或已有历史派工/报工的阶段起点受保护。',
      visibility: 'PM、调度岗、HR、管理员可见。',
      managementOnly: true,
    },
    {
      category: '人力资源主计划',
      field: 'AI 平衡建议、拖拽模拟、草稿与计划调整单',
      aliases: ['AI平衡', '拖拽模拟', '存盘草稿', '计划调整单', '确认回写'],
      location: '「人力资源主计划 → AI 平衡与拖拽模拟 / 计划调整单」',
      meaning: '提供一键 AI 削峰填谷建议或甘特条拖拽模拟，支持多方案草稿比选、勾选待回写项并生成不可篡改的计划调整单。',
      rules: '模拟草稿不影响正式项目数据，点击「确认并回写主计划」后才正式更新阶段排期（仅系统管理员与资源调度岗可正式回写主计划，PM 仅可模拟与存盘/删本人草稿，HR 仅只读查看）。',
      visibility: '调度岗/管理员可模拟与正式回写主计划，PM 仅可模拟与保存/删除本人草稿，HR 仅只读查看。',
      managementOnly: true,
    },
    {
      category: '人力资源主计划',
      field: '未来供给维护',
      aliases: ['未来供给', '增减员', '新入职', '供给维护'],
      location: '「人力资源主计划 → 未来供给维护」',
      meaning: '由 HR 提前维护未来几周的新入职、调出或计划长假人员，使主计划供需曲线更贴近真实未来产能。',
      rules: '仅影响主计划供给预测曲线，不直接生成正式工程师档案或账号。',
      visibility: 'HR、资源调度岗与管理员可增删改，PM 仅只读查看。',
      managementOnly: true,
    },

    // 四、周派工与借用审批（5 项）
    {
      category: '周派工与借用审批',
      field: '派工类型（工作日/周末加班）与 1.5 倍倍率',
      aliases: ['派工类型', '1.5倍', '加班倍率', '周末派工', '新增周派工'],
      location: '「周派工与借用审批 → 新增周派工」弹窗',
      meaning: '下发周派工时可选择「工作日」或「周六/周日加班」，支持一键载入在组成员并按自由日期批量派工。',
      rules: '若日期类型为周末加班且对应周的周末加班申请已批准，派工计划成本按 1.5 倍系数计算；工作日为 1.0 倍（历史派工成本按派工快照等级锁定）。',
      visibility: 'PM（本人项目）、调度岗、管理员可下发派工；工程师可见本人派工单（不含单价成本）。',
      managementOnly: false,
    },
    {
      category: '周派工与借用审批',
      field: '超派工待协调与五种协调动作（放行/减派/改派拆单/顺延/撤销）',
      aliases: ['超派工待协调', '确认放行', '已减派', '已改派', '拆单', '已顺延', '已撤销'],
      location: '「周派工与借用审批 → 周派工与跨项目冲突 → 协调」',
      meaning: '当某工程师同一自然周跨项目累计派工 > 周可派工上限时，系统自动锁单为「超派工待协调」，禁止工程师直接报工。',
      rules: '协调动作：确认放行（开放报工且后续更新请假不退回；非管理员禁止对本人超派工单点确认放行）；已减派（下调工时）；已改派（若原单已有已报工时则收口为已完成保留原人归属，仅将剩余工时拆单给同组新人）；已顺延（移至目标周释放本周容量）；已撤销（作废）。',
      visibility: '调度岗/管理员可协调全项目，PM 仅可协调本人负责项目；工程师仅可见状态拦截提示。',
      managementOnly: false,
    },
    {
      category: '周派工与借用审批',
      field: '周工作日工时与在岗日期区间',
      aliases: ['周工作日工时', '在岗日期', '出勤区间', '周容量'],
      location: '「周派工与借用审批 → 周容量与周末加班审批」',
      meaning: '决定工程师某一周的基础工作日工时基数（默认 40h），用于新入职或中途休假/调岗按实际在岗天数折算。',
      rules: '若维护了在岗起始/结束日，系统按区间内「周一至周五工作日天数 × 8h」重算工作日工时（上限 40h）；工程师本人不可篡改。',
      visibility: '仅资源调度岗与管理员可调整在岗日期区间；全员可看本人结果。',
      managementOnly: false,
    },
    {
      category: '周派工与借用审批',
      field: 'Core 跨业务借用审批单',
      aliases: ['Core借用', '跨业务借用', '标记归还', '借用申请'],
      location: '「周派工与借用审批 → Core 借用审批单」',
      meaning: '当 CORE 工程师需要支援非本人归属业务线的项目时，必须发起并获批的跨业务借用流程单据。',
      rules: '调度岗/管理员点击「批准」后系统自动将该工程师加入目标项目组（非管理员禁止自批本人借用单）；借用结束点击「标记归还」后自动将其从目标组退组并驳回待审工时。',
      visibility: 'PM 可发起借用申请；调度岗与管理员拥有审批与归还权。',
      managementOnly: false,
    },
    {
      category: '周派工与借用审批',
      field: '派工修订',
      aliases: ['修订', '修订派工', '派工修订'],
      location: '「周派工与借用审批 → 派工行操作列 → 修订」',
      meaning: '对已下发的派工单调整派工工时或任务截止日，并强制记录修订原因留痕。',
      rules: '修订后的派工工时不可低于该单已经获批的报工工时，修订后会自动重算本周是否触发超派工。',
      visibility: 'PM（仅本人项目）、调度岗、管理员可操作。',
      managementOnly: false,
    },
    {
      category: '资源档案与账号',
      field: '新建 PM 兼工程师（一步法 / 标准两步法 / 企微导入）与立项联动',
      aliases: ['PM兼工程师', 'PM 兼工程师', '升为 PM', '标准两步法', '同步将负责PM加入项目组成员'],
      location: '「资源档案 → 新增工程师」「系统管理 → 账号与 RBAC」「企业微信集成」「项目立项弹窗」',
      meaning: '使项目经理同时拥有工程师档案与职级单价，可直接在项目中被派工、报工并参与成本与月结核算，且全程仅保留 1 个工号账号。',
      rules: '① 管理员可在新增工程师时直接勾选「一步创建为 PM 兼工程师」；② 标准两步法：先建工程师档案生成工号账号，再由管理员在账号列表点击「升为 PM」；③ 企微同步导入选择 PM 角色时可勾选「兼工程师建档」；④ 立项时可勾选「同步将负责 PM 加入项目组成员」（跨业务 CORE 仍受 F01 借用红线拦截）。',
      visibility: '管理员可执行一步建 PM 与升为 PM；HR/调度可先建档；立项联动对 PM/调度/管理员可见。',
      managementOnly: true,
    },

    // 五、工时报工与审核（4 项）
    {
      category: '工时报工与审核',
      field: '四类工时口径（项目有效/内部支持/培训/待派闲置）',
      aliases: ['项目有效工时', '内部支持', '培训', '待派闲置', '工时分类'],
      location: '「工时报工与审核 → 工时分类」下拉框',
      meaning: '区分员工工时投入性质：只有「项目有效工时」才计入项目产值与个人有效产出，其余三类属于非项目投入统计。',
      rules: '项目有效工时必须关联「已派工」派工单且报工日期必须落在派工单同一自然周内；非项目三类无需派工单，但受每周非项目免审额度限制。',
      visibility: '全员报工与管理审批均适用。',
      managementOnly: false,
    },
    {
      category: '工时报工与审核',
      field: '周推荐项目额度与非项目预留免审额度',
      aliases: ['周推荐项目额度', '非项目预留免审额度', '可报上限', '免审额度'],
      location: '「工时报工与审核」顶部额度卡片与「周派工与借用审批」',
      meaning: '衡量工程师每周可安排的项目有效工时上限及非项目免审工时配额。',
      rules: '周可报上限 = 周工作日工时(默认40h) - 请假 + 已批周六/周日加班；周推荐项目额度 = 周可报上限 × 职级目标利用率；「培训」「内部支持」「待派闲置」共用自然周非项目免审额度，超出整笔转调度/管理员审批。',
      visibility: '工程师可看本人额度，PM/调度/HR/管理员可看权限范围内人员额度。',
      managementOnly: false,
    },
    {
      category: '工时报工与审核',
      field: '免审直通条件与简化一审路由',
      aliases: ['免审直通', '待审', '改工时', '驳回', '一审'],
      location: '「工时报工与审核」提交校验与待审台账操作列',
      meaning: '正常合规工时提交即自动「通过」；触发多报或加班的单据进入「待审」，按归属路由至对应角色单级审批。',
      rules: '同时满足「派工余量内 + 周项目额度内 + 单日累计≤8h（仅每日报工） + 非周末加班 + 非勾选加班」时免审直通（PM 本人合规报工亦免审直通）；普通工程师项目待审由所属 PM（或管理员）审批，PM 本人项目待审与非项目超额均强制转由资源调度岗或管理员审批（禁止 PM 自批）。',
      visibility: '全员可提交并查看本人状态；PM（限本人项目他人单）/调度（非项目及 PM 本人单）/管理员可执行审批。',
      managementOnly: false,
    },
    {
      category: '工时报工与审核',
      field: '周末加班申请与项目内批量代报/撤回',
      aliases: ['申请周末加班', '批量代报', '撤回', '周六加班', '周日加班'],
      location: '「工时报工与审核」顶部及个人台账操作列',
      meaning: '工程师提交周六/周日加班申请获批后才增加本周可用额度；PM/调度/管理员可为成员批量代报；工程师可撤回本人尚在「待审」或「驳回」的报工单（已通过记录不可撤回）。',
      rules: '周末加班需关联项目并路由对应项目 PM 审批（PM 本人周末加班严禁自批，强制转调度岗或管理员审批）；批量代报仅限项目有效工时且正常行直通「通过」（批量代报 PM 本人超额/加班行不直通，进入待审转调度/管理员审批）；每日报工单笔 1~24h（单日累计 ≤24h），每周报工单笔 1~84h（本周累计 ≤84h），跨月每周报工若任一覆盖月份已锁月/归档则整笔拦截。',
      visibility: '工程师可申请加班与撤回本人待审/驳回单；PM（本人项目）/管理员可批量代报。',
      managementOnly: false,
    },

    // 六、维保与质量归档（2 项）
    {
      category: '维保与质量归档',
      field: '维保工时归属口径与 DCN/质量返工成本',
      aliases: ['维保工单', 'DCN', 'LOP', '返工成本', '维保质量', '交付周期偏差'],
      location: '「维保与质量归档」新建工单与质量登记弹窗',
      meaning: '记录售后维保工单、设计变更（DCN）、未闭环问题清单（LOP）及客户投诉，用于统计项目返工次数、投诉次数与交付偏差。',
      rules: '交付周期偏差 = 实际验收日 − 计划 D3 交付日（负数为提前，正数为延期）；返工次数 = 故障返修维保工单数 + 质量记录数（DCN/投诉/LOP）；维保工单客诉标记（has_complaint = 1）同步计入月结客户投诉次数。',
      visibility: '维保工单与质量记录全员可查（涉及工单成本与物料费用对工程师脱敏）。',
      managementOnly: false,
    },
    {
      category: '维保与质量归档',
      field: '质量与 D3 终身能力回写 vs 月度绩效考核与盈亏结算',
      aliases: ['终身能力回写', 'D3回写', '绩效扣分', '终身回写'],
      location: '「维保与质量归档」与「考勤与月度结算」',
      meaning: '系统区分两套评价维度：「质量与 D3 终身能力回写」看长期累计质量扣分与交付偏差，沉淀在工程师档案履历中；「月度绩效考核与盈亏结算」看当月出勤、有效产出与综合评级。',
      rules: '两者相互关联但独立计算，避免单次长期维保质量事件与当月短期饱和度完全混同。',
      visibility: '工程师可看本人绩效摘要；完整扣分明细与盈亏金额仅管理角色可见。',
      managementOnly: false,
    },

    // 七、考勤、钉钉核对与月结（3 项）
    {
      category: '考勤与月度结算',
      field: '钉钉考勤核对与 4 类异常（超报/漏报/请假冲突/加班不一致）',
      aliases: ['钉钉考勤', '超报', '漏报', '请假冲突', '加班不一致', '同步快照'],
      location: '「考勤与月度结算 → 钉钉考勤核对」',
      meaning: '将钉钉打卡/请假/加班数据（CSV 导入或 API 同步）与系统报工逐日交叉比对，自动识别 4 类考勤异常（含双侧均有加班但时长差 > 0.5h 时同步标记「加班不一致」）。',
      rules: '确认核实无误后可一键「同步写入月度考勤快照」，保留出勤与加班工时之和作为可用成本工时，且半天假不会二次扣减；已锁定快照或已确认月结的个人自动跳过保护，同月漏导人员支持补导写入。',
      visibility: 'HR 与系统管理员可操作；PM 仅可看本人团队相关结果。',
      managementOnly: true,
    },
    {
      category: '考勤与月度结算',
      field: '考勤快照锁定（锁月）与月结已确认归档',
      aliases: ['锁月', '锁定本月快照', '已结算锁定', '已确认归档', '解锁'],
      location: '「考勤与月度结算」顶部操作按钮',
      meaning: '月末结账的双重防篡改锁：先锁定当月考勤快照，再确认月度结算归档。',
      rules: '当月在册快照人员仍存在「待审」报工时禁止锁月；锁定后已锁人员快照不可被 HR CSV 覆盖，但同月漏导人员仍可由 HR 补导后再执行锁月；月结「已确认归档」后自动锁死当月考勤与报工且重算不覆盖；已锁定快照仅「系统管理员」可解锁或另存更正版。',
      visibility: 'HR 可执行锁月与确认月结，解锁仅限管理员；工程师不可操作。',
      managementOnly: true,
    },
    {
      category: '考勤与月度结算',
      field: '个人月度盈亏、实际利用率与 A/B/C/D 综合定级',
      aliases: ['月度盈亏', '实际利用率', '综合定级', '绩效评级', '可用成本工时'],
      location: '「考勤与月度结算」月结汇总表',
      meaning: '衡量工程师当月有效产出价值与可用成本之间的盈亏差额、饱和度（实际利用率）及 HR 复核确认后的 A/B/C/D 等级。',
      rules: '必须先导入当月考勤快照才可重算（严禁默认 168h 兜底）；月结产出价值 = 加权有效工时（含已批准周末加班 1.5 倍系数）× 结算单价（等级工价 ÷ 目标利用率），可用成本 = 可用工时 × 等级工价；跨月「每周报工」按实际工作日重叠比例拆分至对应自然月；钉钉对账对含「每周报工」的周次按整周维度核对；需结合「实际利用率 vs 目标利用率」与「月度盈亏」综合定级（非管理员禁止自审本人月结单与钉钉异常）。',
      visibility: '工程师仅可查看本人个人结果（不展示他人单价与盈亏）；PM 限本人项目及近 3 月退组人员；HR 与管理员看全员。',
      managementOnly: false,
    },

    // 八、四段差异与异常（1 项）
    {
      category: '四段差异与异常',
      field: '四段工时对比（模板/需求/派工/报工）与报工完成率',
      aliases: ['四段对比', '四段差异', '报工完成率', '模板工时', '需求工时', '派工工时', '报工工时'],
      location: '「工作台总览」健康卡片与「四段差异与异常」页面',
      meaning: '追踪项目从「标准模板预算 → 立项岗位需求 → 周实际派工 → 终审通过报工」四个阶段的工时与成本偏差，用于事中控偏与事后复盘。',
      rules: '报工完成率 = 已通过项目有效报工工时 ÷ 有效派工工时 × 100%；支持按全部/正式/售前项目筛选。',
      visibility: 'PM（限本人项目）、调度岗、HR、管理员可见（工程师不可访问）。',
      managementOnly: true,
    },

    // 九、RBAC 与系统运维（2 项）
    {
      category: 'RBAC 与系统运维',
      field: '自定义默认阶段模板分类',
      aliases: ['阶段模板分类', '自定义阶段', '技术研发类', '产品设计类'],
      location: '「RBAC 与系统配置 → 默认阶段模板分类」',
      meaning: '除系统内置「技术研发类（6阶段）」「产品设计类（7阶段）」外，管理员可自由新增、重命名或删除多套默认项目大类与阶段链。',
      rules: '新增的自定义项目大类会在「项目立项登记」与跨类别模板阶段映射中立即生效。',
      visibility: '仅「系统管理员 (admin)」可配置，立项时全管理层可选。',
      managementOnly: true,
    },
    {
      category: 'RBAC 与系统运维',
      field: '企业微信集成与双目录自动热备 / 强密码策略',
      aliases: ['企微免登', '扫码登录', '热备', '双目录灾备', '强密码', '弱口令提醒'],
      location: '「RBAC 与系统配置」各配置页签及左侧底栏「改密码」',
      meaning: '提供企业微信工作台免登/PC 扫码/消息卡片协同（含每周五 16:00 按当周可报工时上限（默认 40h）自动催报）、每日双时段双目录 SQLite 热备灾备（含完整性校验）以及账号强密码安全基线。',
      rules: '改密强制至少 8 位且同时包含字母与数字，不可与账号相同或使用常见弱口令，改密后旧会话立即失效；使用默认密码 123456 登录后顶部自动弹出修改提醒。',
      visibility: '配置与热备仅管理员可操作；改密与企微登录全员适用。',
      managementOnly: false,
    },
    {
      category: 'RBAC 与系统运维',
      field: '异常与拦截日志（全链路 4xx/5xx 与部分拦截自动追溯）',
      aliases: ['异常日志', '拦截日志', '报错追溯', 'error_event_logs', '为什么会拦截', '排查报错'],
      location: '「RBAC 与系统配置 → 异常与拦截日志」',
      meaning: '自动捕获全站所有 API 触发的业务规则拦截（400/部分拦截）、认证失败（401）、权限拒绝（403）、资源不存在（404）、限流（429）与系统异常（5xx），记录触发人、账号、角色、IP、模块、接口、完整报错文案及脱敏后的请求参数，便于管理员事后排查。',
      rules: '1) 密码/密钥/Token 等敏感字段自动脱敏为 [REDACTED]，超长文本/CSV 自动截断；2) 支持按事件类型、业务模块、状态码、日期区间、关键词搜索、展开详情与复制排查信息；3) 支持「导出 CSV」与「清理历史日志」，默认自动滚动留存近 90 天 / 20000 条。',
      visibility: '仅「系统管理员 (admin)」可见、查询、导出与清理，其他角色返回 403。',
      managementOnly: true,
    },
  ],
  capabilityBoundaries: [
    {
      module: '项目组成员入组',
      aliases: ['加入项目组', '项目成员', '拉人', '批量拉人', '导入成员', '批量入组', '开放池', '认领'],
      supported: [
        '单人选人入组（「+ 加入项目组」）',
        '「企微树批量拉人」（支持企微部门树/搜索多选勾选多名工程师批量入组，自动匹配未满需求槽位）',
        '「CSV 批量导入成员」（点击「下载项目成员导入模板」填写工号后上传 CSV 批量导入）',
        '开启「同步开放至“浮动工程师认领池”」后由浮动工程师发起认领，经 PM 或资源调度岗（及管理员）审核通过入组',
      ],
      notSupported: [
        '不支持绕过 Core 跨业务借用审批直接批量强行加入异业 Core 工程师（未批会自动拦截跳过）',
        '不支持向「暂停」「已终止」「归档」状态的项目添加或导入成员',
      ],
      exactUiPaths: '「项目与项目组 → 点击项目卡片 → 项目详情 → 页签『项目组成员』」',
      guards: '受 F01 Core 跨业务借用审批（须先通过借用审批）、工程师停用拦截、已在组去重拦截及项目状态拦截约束。',
    },
    {
      module: '项目立项与阶段',
      aliases: ['项目立项', '批量立项', '导入项目', '售前项目', '转为正式项目'],
      supported: [
        '单项目立项（「项目立项登记」，含正式项目立项与售前项目登记 PRE-）',
        '售前项目一键「转为正式项目」并补全模板、基准报价与阶段预算',
      ],
      notSupported: [
        '当前系统不支持通过 CSV/Excel 模板批量导入立项多个项目',
      ],
      exactUiPaths: '「项目与项目组 → 项目立项登记」',
      guards: '正式立项必须校验 D3 交付日与岗位模板；基准报价必须非负；售前后端强制存报价 0。',
    },
    {
      module: '工程师资源档案与标签',
      aliases: ['工程师档案', '批量导入工程师', '企微同步', '标签', '物理删除'],
      supported: [
        '单个「新增工程师档案」',
        'CSV 批量导入工程师（「下载导入模板」→「一键导入档案」→「开始一键导入」，按当前标签组动态分列）',
        '「企微组织架构与员工同步」中勾选批量导入建档',
        '管理员对无业务数据人员的「安全物理删除」',
      ],
      notSupported: [
        '不支持在系统内反向新增、修改或删除企业微信通讯录原数据（物理删除与停用均不影响企微）',
      ],
      exactUiPaths: '「资源档案与画像 → 下载导入模板 / 一键导入档案 / 新增工程师档案 / 标签库管理」',
      guards: '工号强制必填且作为默认登录账号（初始密码 123456）；已产生业务数据的工程师禁止物理删除。',
    },
    {
      module: '周派工',
      aliases: ['周派工', '批量派工', '导入派工', '借用审批'],
      supported: [
        '单笔「新增周派工」',
        '对已在项目组成员的页面「批量派工」（POST /api/dispatches/batch）',
        '逐笔改派、减派、顺延或撤销',
      ],
      notSupported: [
        '当前系统不支持通过 CSV/Excel 文件批量导入周派工单',
        '不支持对未加入项目组或跨业务未审批的 Core 工程师直接派工',
      ],
      exactUiPaths: '「周派工与借用审批 → 新增周派工 / 批量派工」',
      guards: '派工日期不可混派工作日与周末；超推荐额度触发协调审批流程。',
    },
    {
      module: '工时报工与审核',
      aliases: ['报工', '批量报工', '批量代报', '导入报工', '审核', '锁月'],
      supported: [
        '工程师每日/每周单笔报工',
        '管理员/PM/调度岗使用「批量代报工」（按规则校验权限与类别）与批量审核',
      ],
      notSupported: [
        '当前系统不支持工程师通过 CSV/Excel 文件批量导入工时报工记录',
        '月度结算「已确认归档」的月份，连同管理员也不可直接写、改、删、审该月工时（须先由管理员撤销月结确认）',
      ],
      exactUiPaths: '「工时报工与审核」',
      guards: '每日报工 1~24 正整数小时且单日累计<=24h；每周报工 1~84 正整数小时且周累计<=84h；自然周与派工单周次一致；暂停/归档/已终止项目禁止新报工；已锁定快照禁止非管理员写入。',
    },
    {
      module: '考勤与月度结算',
      aliases: ['考勤', '钉钉', '月结', '锁月', '重算', '快照'],
      supported: [
        '月度考勤快照 CSV 批量导入',
        '钉钉考勤记录 CSV 导入与 API 自动同步及 4 类异常核对',
        '按月重算月结、HR 确认归档、管理员解锁快照与撤销月结确认',
      ],
      notSupported: [
        '不支持在未导入当月考勤快照的情况下按默认工时兜底强行重算月结',
      ],
      exactUiPaths: '「考勤与月度结算」',
      guards: '存在「待审」报工时禁止锁月和确认月结；已确认月结后考勤导入与月结重算均不可覆盖。',
    },
    {
      module: '人力资源主计划',
      aliases: ['主计划', '甘特图', 'AI平衡', '并行', '阶段排期'],
      supported: [
        '人工串联调整项目各阶段时间窗口并保存',
        '生成 AI 平衡建议并勾选回写调整',
      ],
      notSupported: [
        '不支持同一项目各阶段并行重叠或倒置排期（严格串联）',
        '不支持超出 D3 交付日或缩减阶段预算工时',
      ],
      exactUiPaths: '「人力资源主计划」',
      guards: '五大硬约束（D3红线、严格串联、AI单次±14天、预算不可减、已开工阶段受保护）。',
    },
    {
      module: '维保与质量归档',
      aliases: ['维保', '质量', 'DCN', 'LOP', '批量导入维保'],
      supported: [
        '单笔新增售后维保工单与质量记录（客户投诉 / 重复LOP / 低级LOP / DCN设计变更 / 返修异常）',
      ],
      notSupported: [
        '当前系统不支持通过 CSV/Excel 文件批量导入维保工单或质量记录',
      ],
      exactUiPaths: '「维保与质量归档」',
      guards: '交付周期偏差与返工次数自动联动更新；成本与物料金额对工程师角色脱敏。',
    },
  ],
  apiRoutesSummary: extractApiCapabilities(),
  pageUiLabels: extractPageUiLabels(),
  errorCatalog: extractErrorMessages(),
};

const outPath = path.join(ROOT, 'docs', 'system-knowledge.json');
fs.writeFileSync(outPath, JSON.stringify(knowledge, null, 2) + '\n', 'utf8');
console.log(
  `Knowledge extracted: menus=${knowledge.menus.length}, rules=${knowledge.coreRules.length}, glossary=${knowledge.fieldGlossary.length}, uiPages=${Object.keys(knowledge.pageUiLabels).length}, errors=${knowledge.errorCatalog.length} -> docs/system-knowledge.json`
);
