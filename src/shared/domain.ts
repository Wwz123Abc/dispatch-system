export type UserRole = 'admin' | 'dispatcher' | 'pm' | 'engineer' | 'hr';

export const DEFAULT_INITIAL_PASSWORD = '123456';

export const ROLE_LABELS: Record<UserRole, string> = {
  admin: '系统管理员',
  dispatcher: '资源调度岗',
  pm: 'PM',
  engineer: '工程师',
  hr: 'HR',
};

export const PROJECT_CATEGORIES = ['技术研发类', '产品设计类'] as const;
export type BuiltinProjectCategory = (typeof PROJECT_CATEGORIES)[number];
export type ProjectCategory = string;

export const STAGE_CHAINS: Record<string, string[]> = {
  技术研发类: [
    '需求调研与方案设计',
    '项目立项与审批',
    '方案验证',
    '样机设计与交付',
    '样机验证',
    '项目归档',
  ],
  产品设计类: [
    '售前方案对接',
    '研发与设计',
    '生产制造与调试支持',
    '客户现场调试',
    '项目验收交付',
    '后期维保维修',
    '项目闭环归档',
  ],
};

export const PROJECT_TYPES = ['新方案'] as const;

export const TEMPLATE_CATEGORIES = [
  'A类-全新研发',
  'B类-部分研发',
  'C类-复制类',
] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

export const TEMPLATE_SUMMARY: Record<
  TemplateCategory,
  { headcount: number; hours: number; desc: string }
> = {
  'A类-全新研发': { headcount: 14, hours: 440, desc: '全新非标/核心技术研发项目标准包' },
  'B类-部分研发': { headcount: 13, hours: 360, desc: '基于既有平台局部改造研发标准包' },
  'C类-复制类': { headcount: 7, hours: 128, desc: '成熟机型复制交付与现场调试标准包' },
};

export const JOB_ROLES = ['项目工程师', '系统工程师', '机械', '电气', '维保调试', '软件'] as const;
export type JobRole = (typeof JOB_ROLES)[number];

export const ROLE_SERIES = ['机械系列', '电气系列', '软件系列', '其他系列'] as const;
export type RoleSeries = (typeof ROLE_SERIES)[number];

export const KEY_ROLE_TYPES = ['机械高工', '电气高工', '软件高工', '系统工程师', '项目管理'] as const;
export type KeyRoleType = (typeof KEY_ROLE_TYPES)[number];

export const PROJECT_CYCLE_TAGS = ['长周期', '标准', '紧急'] as const;
export type ProjectCycleTag = (typeof PROJECT_CYCLE_TAGS)[number];

export const PROJECT_IMPORTANCE_TAGS = ['标准', '重要'] as const;
export type ProjectImportanceTag = (typeof PROJECT_IMPORTANCE_TAGS)[number];

export const STAGE_DISTRIBUTION_CURVES = ['均布', '前紧', '后紧'] as const;
export type StageDistributionCurve = (typeof STAGE_DISTRIBUTION_CURVES)[number];

export const FUTURE_SUPPLY_CHANGE_TYPES = ['请假', '调出', '新入职', '增员', '减员'] as const;
export type FutureSupplyChangeType = (typeof FUTURE_SUPPLY_CHANGE_TYPES)[number];

export function getRoleSeries(jobRole: string): RoleSeries {
  const role = String(jobRole || '').trim();
  if (role === '机械') return '机械系列';
  if (role === '电气' || role === '维保调试') return '电气系列';
  if (role === '软件') return '软件系列';
  return '其他系列';
}

export function isDefaultKeyRole(jobRole: string, expLevel: string): boolean {
  const role = String(jobRole || '').trim();
  const normLvl = normalizeExpLevel(expLevel) || String(expLevel || '').trim();
  const isSenior = normLvl === '高级工程师' || normLvl === '资深工程师';
  if (role === '系统工程师' || role === '项目工程师') return true;
  if ((role === '机械' || role === '电气' || role === '软件') && isSenior) return true;
  return false;
}

export function getKeyRoleLabel(
  jobRole: string,
  expLevel: string,
  isKeyRole?: boolean
): KeyRoleType | '' {
  if (isKeyRole === false) return '';
  const role = String(jobRole || '').trim();
  const normLvl = normalizeExpLevel(expLevel) || String(expLevel || '').trim();
  const isSenior = normLvl === '高级工程师' || normLvl === '资深工程师';
  if (role === '系统工程师') return '系统工程师';
  if (role === '项目工程师') return '项目管理';
  if (role === '机械' && (isSenior || isKeyRole)) return '机械高工';
  if (role === '电气' && (isSenior || isKeyRole)) return '电气高工';
  if (role === '软件' && (isSenior || isKeyRole)) return '软件高工';
  return '';
}

export const EXP_LEVELS = ['助理工程师', '工程师', '高级工程师', '资深工程师'] as const;
export type ExpLevel = (typeof EXP_LEVELS)[number];

export const LEGACY_EXP_LEVEL_MAP: Record<string, ExpLevel> = {
  初级: '助理工程师',
  中级: '工程师',
  高级: '高级工程师',
  专家: '资深工程师',
};

export const EXP_LEVEL_ORDER: Record<string, number> = {
  助理工程师: 1,
  工程师: 2,
  高级工程师: 3,
  资深工程师: 4,
};

export function normalizeExpLevel(raw: unknown): ExpLevel | null {
  const s = String(raw || '').trim();
  if ((EXP_LEVELS as readonly string[]).includes(s)) return s as ExpLevel;
  if (s in LEGACY_EXP_LEVEL_MAP) return LEGACY_EXP_LEVEL_MAP[s];
  return null;
}

export const DEFAULT_LEVEL_CONFIG: Record<
  ExpLevel,
  { benchmarkRate: number; targetUtilization: number }
> = {
  助理工程师: { benchmarkRate: 300, targetUtilization: 0.9 },
  工程师: { benchmarkRate: 350, targetUtilization: 0.8 },
  高级工程师: { benchmarkRate: 400, targetUtilization: 0.7 },
  资深工程师: { benchmarkRate: 450, targetUtilization: 0.6 },
};

export function calcStandardRate(benchmarkRate: number, targetUtilization: number): number {
  const rate = Number(benchmarkRate || 0);
  const rawUtil = Number(targetUtilization);
  const safeUtil = Number.isFinite(rawUtil) && rawUtil > 0 && rawUtil <= 1 ? rawUtil : 1;
  return Math.round((rate / safeUtil) * 100) / 100;
}

export function getDefaultStandardRate(level: ExpLevel): number {
  const cfg = DEFAULT_LEVEL_CONFIG[level] || DEFAULT_LEVEL_CONFIG.工程师;
  return calcStandardRate(cfg.benchmarkRate, cfg.targetUtilization);
}

export const ENGINEER_ATTENDANCE_STATUSES = ['在岗', '出差', '休假'] as const;

export const ENGINEER_STATUSES = [
  '在岗',
  '出差',
  '待派中',
  '项目占用中',
  '休假',
] as const;

export const DEFAULT_ENGINEER_TAGS: { category: string; name: string }[] = [
  { category: '机械设计', name: '非标机械' },
  { category: '机械设计', name: '机构仿真' },
  { category: '电气控制', name: '电气PLC' },
  { category: '电气控制', name: '运动控制' },
  { category: '软件算法', name: '上位机软件' },
  { category: '软件算法', name: '机器视觉' },
  { category: '现场交付', name: '现场调试' },
  { category: '现场交付', name: '维保返修' },
  { category: '系统与管理', name: '系统架构' },
  { category: '系统与管理', name: '项目管理' },
];

export const SKILL_TAG_OPTIONS = [
  '非标机械',
  '机构仿真',
  '电气PLC',
  '运动控制',
  '上位机软件',
  '机器视觉',
  '现场调试',
  '维保返修',
  '系统架构',
  '项目管理',
] as const;

export const WORK_CATEGORIES = [
  '项目有效工时',
  '内部支持',
  '培训',
  '待派闲置',
] as const;

export const MEMBER_ROLES = [
  '组长',
  '主责工程师',
  '协助工程师',
  '一般成员',
] as const;

export const DISPATCH_TYPES = ['周计划', '临时增补'] as const;
export const DISPATCH_DATE_TYPES = ['工作日', '周六加班', '周日加班'] as const;
export const COORD_STATUSES = [
  '无需协调',
  '待PM确认',
  '已确认放行',
  '已改派',
  '已减派',
  '已顺延',
] as const;

export const MAINTENANCE_TYPES = ['质保维保', '付费维修', '故障返修'] as const;
export const QUALITY_RECORD_TYPES = [
  '客户投诉',
  '重复LOP',
  '低级LOP',
  'DCN设计变更',
  '返修异常',
] as const;
export const COMPLAINT_CATEGORIES = [
  '延期',
  '质量',
  '沟通',
  '现场问题',
  '设计变更',
] as const;

export function getLocalDateStr(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getLocalDateOffsetStr(daysOffset: number, base: Date = new Date()): string {
  const d = new Date(base.getTime());
  d.setDate(d.getDate() + daysOffset);
  return getLocalDateStr(d);
}

export function getLocalDateTimeStr(date: Date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${getLocalDateStr(date)} ${hh}:${mm}:${ss}`;
}

export function getCurrentMonthCode(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

export function getCurrentWeekCode(): string {
  const d = new Date();
  const target = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((target.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${target.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function dateStrToWeekCode(dateStr: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((dateStr || '').trim());
  if (!m) return '';
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const target = new Date(Date.UTC(y, mo - 1, d));
  if (
    target.getUTCFullYear() !== y ||
    target.getUTCMonth() !== mo - 1 ||
    target.getUTCDate() !== d
  ) {
    return '';
  }
  const dayNum = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((target.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${target.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function formatWeekCodeRange(weekCode: string): string {
  const m = /^(\d{4})-W(\d{1,2})$/i.exec((weekCode || '').trim());
  if (!m) return '';
  const year = Number(m[1]);
  const week = Number(m[2]);
  if (week < 1 || week > getIsoWeeksInYear(year)) return '';
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const dayOfWeek = jan4.getUTCDay() || 7;
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - dayOfWeek + 1 + (week - 1) * 7);
  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);
  const fmt = (d: Date) =>
    `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
  return `${fmt(monday)} ~ ${fmt(sunday)}`;
}

export function getIsoWeeksInYear(year: number): number {
  const dec28 = new Date(Date.UTC(year, 11, 28));
  const dayNum = dec28.getUTCDay() || 7;
  dec28.setUTCDate(dec28.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(dec28.getUTCFullYear(), 0, 1));
  return Math.ceil(((dec28.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

export function getIsoWeekDays(weekCode: string): string[] {
  const m = /^(\d{4})-W(\d{1,2})$/i.exec((weekCode || '').trim());
  if (!m) return [];
  const year = Number(m[1]);
  const week = Number(m[2]);
  if (week < 1 || week > getIsoWeeksInYear(year)) return [];
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const dayOfWeek = jan4.getUTCDay() || 7;
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - dayOfWeek + 1 + (week - 1) * 7);
  const days: string[] = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(monday);
    d.setUTCDate(monday.getUTCDate() + i);
    days.push(d.toISOString().slice(0, 10));
  }
  return days;
}

/**
 * 计算 ISO 周次在指定自然月（YYYY-MM）内的工作日（周一~周五）占比：
 * 返回 monthWeekdays / 5（0 ~ 1）。用于跨月「每周报工」按实际工作日比例拆分至各月。
 */
export function getWeekMonthOverlapRatio(weekCode: string, monthCode: string): number {
  const days = getIsoWeekDays(weekCode);
  if (days.length === 0 || !/^\d{4}-\d{2}$/.test(monthCode)) return 0;
  let inMonth = 0;
  for (let i = 0; i < 5; i++) {
    if (days[i].slice(0, 7) === monthCode) inMonth++;
  }
  return inMonth / 5;
}

/** 获取在指定自然月内至少包含 1 个工作日（周一~周五）的所有 ISO 周次及其占比 */
export function getMonthOverlappingWeeks(monthCode: string): Array<{ weekCode: string; ratio: number }> {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec((monthCode || '').trim());
  if (!m) return [];
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const counts = new Map<string, number>();
  for (let day = 1; day <= daysInMonth; day++) {
    const dt = new Date(Date.UTC(y, mo - 1, day));
    const dow = dt.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const wk = dateStrToWeekCode(dt.toISOString().slice(0, 10));
    if (wk) counts.set(wk, (counts.get(wk) || 0) + 1);
  }
  return Array.from(counts.entries()).map(([weekCode, cnt]) => ({
    weekCode,
    ratio: cnt / 5,
  }));
}

export const DEFAULT_STAGE_RATIOS: Record<string, number> = {
  // 技术研发类（6 阶段，合计 100%）
  需求调研与方案设计: 15,
  项目立项与审批: 5,
  方案验证: 20,
  样机设计与交付: 35,
  样机验证: 20,
  项目归档: 5,
  // 产品设计类（7 阶段，合计 100%）
  售前方案对接: 10,
  研发与设计: 30,
  生产制造与调试支持: 20,
  客户现场调试: 20,
  项目验收交付: 10,
  后期维保维修: 5,
  项目闭环归档: 5,
};

export interface StageAllocationItem {
  stageId?: number;
  stageName: string;
  hoursRatio: number;
  costRatio: number;
  plannedHours?: number;
  plannedCost?: number;
}

export function buildDefaultStageAllocations(stageNames: string[]): StageAllocationItem[] {
  if (stageNames.length === 0) return [];
  const raw = stageNames.map((name) => Number(DEFAULT_STAGE_RATIOS[name] ?? 0));
  const rawSum = raw.reduce((s, v) => s + v, 0);
  if (raw.every((v) => v > 0) && Math.abs(rawSum - 100) < 0.01) {
    return stageNames.map((stageName, i) => ({
      stageName,
      hoursRatio: raw[i],
      costRatio: raw[i],
    }));
  }

  let ratios: number[];
  if (rawSum > 0) {
    ratios = raw.map((v) => Math.round(((v > 0 ? v : 10) / (rawSum + raw.filter((x) => x <= 0).length * 10)) * 1000) / 10);
  } else {
    const avg = Math.round((100 / stageNames.length) * 10) / 10;
    ratios = stageNames.map(() => avg);
  }
  const diff = Math.round((100 - ratios.reduce((s, v) => s + v, 0)) * 10) / 10;
  if (diff !== 0) {
    const maxIdx = ratios.reduce((best, val, idx, arr) => (val > arr[best] ? idx : best), 0);
    ratios[maxIdx] = Math.max(0, Math.round((ratios[maxIdx] + diff) * 10) / 10);
  }
  return stageNames.map((stageName, i) => ({
    stageName,
    hoursRatio: ratios[i],
    costRatio: ratios[i],
  }));
}
