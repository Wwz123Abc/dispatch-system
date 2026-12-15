import { db, initSchema } from './db.js';
import { hashPassword } from './auth.js';
import { STAGE_CHAINS } from '../src/shared/domain.js';

/**
 * 生产环境纯净初始化脚本（不含演示项目/人员业务数据）
 * 仅初始化：4 档位基准配置 + A/B/C 三套标准岗位模板 + 1 个初始系统管理员账号
 * 用法：npm run init:prod
 */
function initProduction() {
  initSchema();

  db.exec(`
    PRAGMA foreign_keys = OFF;
    DELETE FROM stage_templates;
    DELETE FROM business_lines;
    DELETE FROM dingtalk_reconciliations;
    DELETE FROM dingtalk_daily_records;
    DELETE FROM dingtalk_config;
    DELETE FROM audit_logs;
    DELETE FROM monthly_settlements;
    DELETE FROM attendance_snapshots;
    DELETE FROM quality_records;
    DELETE FROM timesheets;
    DELETE FROM maintenance_orders;
    DELETE FROM dispatches;
    DELETE FROM weekly_quotas;
    DELETE FROM project_claims;
    DELETE FROM project_role_demands;
    DELETE FROM project_members;
    DELETE FROM borrow_requests;
    DELETE FROM project_stage_logs;
    DELETE FROM project_stages;
    DELETE FROM projects;
    DELETE FROM role_templates;
    DELETE FROM template_sets;
    DELETE FROM users;
    DELETE FROM engineers;
    DELETE FROM level_benchmarks;
    DELETE FROM sqlite_sequence;
    PRAGMA foreign_keys = ON;
  `);

  // 1. 等级基准工价与目标利用率
  const benchStmt = db.prepare(
    `INSERT INTO level_benchmarks (exp_level, benchmark_rate, target_utilization) VALUES (?, ?, ?)`
  );
  benchStmt.run('初级', 300, 0.9);
  benchStmt.run('中级', 350, 0.8);
  benchStmt.run('高级', 400, 0.7);
  benchStmt.run('专家', 450, 0.6);

  // 1b. 默认业务线字典与全局默认阶段模板（防止纯净库立项时无阶段或无业务线）
  const blStmt = db.prepare(
    `INSERT OR IGNORE INTO business_lines (name, description, is_active, sort_order) VALUES (?, ?, 1, ?)`
  );
  ['新能源锂电产线', '半导体封装线', '汽车电子装配', '消费电子检测'].forEach((bName, idx) => {
    blStmt.run(bName, `${bName}业务线`, idx + 1);
  });

  const stTplStmt = db.prepare(
    `INSERT OR IGNORE INTO stage_templates (project_category, stage_order, stage_name, notes) VALUES (?, ?, ?, ?)`
  );
  (['技术研发类', '产品设计类'] as const).forEach((cat) => {
    STAGE_CHAINS[cat].forEach((stName, idx) => {
      stTplStmt.run(cat, idx + 1, stName, '系统默认阶段');
    });
  });

  db.prepare(`INSERT OR IGNORE INTO dingtalk_config (id) VALUES (1)`).run();

  // 2. A/B/C 三套标准岗位模板
  const setStmt = db.prepare(
    `INSERT OR IGNORE INTO template_sets (name, description, default_project_category, sort_order) VALUES (?, ?, ?, ?)`
  );
  setStmt.run('A类-全新研发', '全新非标/核心技术研发项目标准包', '技术研发类', 1);
  setStmt.run('B类-部分研发', '基于既有平台局部改造研发标准包', '产品设计类', 2);
  setStmt.run('C类-复制类', '成熟机型复制交付与现场调试标准包', '产品设计类', 3);

  const tplStmt = db.prepare(
    `INSERT INTO role_templates (template_category, project_category, stage_name, job_role, exp_level, standard_headcount, standard_hours, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const aRows: [string, string, string, string, number, number][] = [
    ['技术研发类', '需求调研与方案设计', '系统工程师', '专家', 1, 40],
    ['技术研发类', '需求调研与方案设计', '项目工程师', '高级', 1, 32],
    ['技术研发类', '项目立项与审批', '项目工程师', '中级', 1, 24],
    ['技术研发类', '方案验证', '机械', '高级', 2, 72],
    ['技术研发类', '方案验证', '电气', '高级', 1, 48],
    ['技术研发类', '样机设计与交付', '机械', '中级', 2, 80],
    ['技术研发类', '样机设计与交付', '电气', '中级', 2, 56],
    ['技术研发类', '样机设计与交付', '软件', '高级', 2, 48],
    ['技术研发类', '样机验证', '软件', '中级', 1, 24],
    ['技术研发类', '项目归档', '项目工程师', '初级', 1, 16],
  ];
  for (const r of aRows) tplStmt.run('A类-全新研发', r[0], r[1], r[2], r[3], r[4], r[5], 'A类标准包');

  const bRows: [string, string, string, string, number, number][] = [
    ['产品设计类', '售前方案对接', '系统工程师', '高级', 1, 32],
    ['产品设计类', '研发与设计', '机械', '高级', 2, 80],
    ['产品设计类', '研发与设计', '电气', '中级', 2, 64],
    ['产品设计类', '研发与设计', '软件', '中级', 2, 56],
    ['产品设计类', '生产制造与调试支持', '机械', '初级', 2, 48],
    ['产品设计类', '客户现场调试', '电气', '高级', 2, 48],
    ['产品设计类', '项目验收交付', '项目工程师', '中级', 1, 20],
    ['产品设计类', '后期维保维修', '机械', '初级', 1, 12],
  ];
  for (const r of bRows) tplStmt.run('B类-部分研发', r[0], r[1], r[2], r[3], r[4], r[5], 'B类标准包');

  const cRows: [string, string, string, string, number, number][] = [
    ['产品设计类', '售前方案对接', '项目工程师', '中级', 1, 16],
    ['产品设计类', '研发与设计', '机械', '中级', 1, 24],
    ['产品设计类', '研发与设计', '电气', '中级', 1, 20],
    ['产品设计类', '生产制造与调试支持', '电气', '初级', 1, 24],
    ['产品设计类', '客户现场调试', '软件', '中级', 2, 32],
    ['产品设计类', '项目验收交付', '项目工程师', '初级', 1, 12],
  ];
  for (const r of cRows) tplStmt.run('C类-复制类', r[0], r[1], r[2], r[3], r[4], r[5], 'C类标准包');

  // 3. 初始管理员账号
  const initPassword = process.env.ERS_ADMIN_PASSWORD || 'Admin@2026!';
  db.prepare(
    `INSERT INTO users (username, password_hash, display_name, role, engineer_id, department, is_active)
     VALUES ('admin', ?, '系统管理员', 'admin', NULL, '系统管理部', 1)`
  ).run(hashPassword(initPassword));

  console.log('✅ 生产环境纯净库初始化完成！');
  console.log(`   初始管理员账号：admin / ${initPassword}（登录后请立即点击左下角“改密码”）`);
}

initProduction();
