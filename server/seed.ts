import { fileURLToPath } from 'node:url';
import { db, initSchema, backfillZeroStageCosts } from './db.js';
import { hashPassword } from './auth.js';
import { syncEngineerWeekOverDispatchStatus } from './helpers.js';
import { calculateMonthlySettlements } from './routes/timesheetsAndSettlement.js';
import { STAGE_CHAINS } from '../src/shared/domain.js';

export function seedDatabase(forceReset = false): void {
  if (forceReset) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE IF EXISTS ai_chat_messages;
      DROP TABLE IF EXISTS ai_chat_sessions;
      DROP TABLE IF EXISTS engineer_tags;
      DROP TABLE IF EXISTS engineer_tag_groups;
      DROP TABLE IF EXISTS wecom_departments;
      DROP TABLE IF EXISTS wecom_notify_logs;
      DROP TABLE IF EXISTS wecom_config;
      DROP TABLE IF EXISTS master_plan_adjustments;
      DROP TABLE IF EXISTS master_plan_scenarios;
      DROP TABLE IF EXISTS ai_llm_config;
      DROP TABLE IF EXISTS future_supply_adjustments;
      DROP TABLE IF EXISTS dingtalk_reconciliations;
      DROP TABLE IF EXISTS dingtalk_daily_records;
      DROP TABLE IF EXISTS dingtalk_config;
      DROP TABLE IF EXISTS stage_templates;
      DROP TABLE IF EXISTS business_lines;
      DROP TABLE IF EXISTS error_event_logs;
      DROP TABLE IF EXISTS audit_logs;
      DROP TABLE IF EXISTS monthly_settlements;
      DROP TABLE IF EXISTS attendance_snapshots;
      DROP TABLE IF EXISTS quality_records;
      DROP TABLE IF EXISTS timesheets;
      DROP TABLE IF EXISTS maintenance_orders;
      DROP TABLE IF EXISTS dispatches;
      DROP TABLE IF EXISTS weekly_quotas;
      DROP TABLE IF EXISTS project_claims;
      DROP TABLE IF EXISTS project_role_demands;
      DROP TABLE IF EXISTS project_members;
      DROP TABLE IF EXISTS borrow_requests;
      DROP TABLE IF EXISTS project_stage_logs;
      DROP TABLE IF EXISTS project_stages;
      DROP TABLE IF EXISTS projects;
      DROP TABLE IF EXISTS role_templates;
      DROP TABLE IF EXISTS template_sets;
      DROP TABLE IF EXISTS users;
      DROP TABLE IF EXISTS engineers;
      DROP TABLE IF EXISTS level_benchmarks;
      PRAGMA foreign_keys = ON;
    `);
  }

  initSchema();

  const existingUsers = (
    db.prepare(`SELECT COUNT(*) as cnt FROM users`).get() as { cnt: number }
  ).cnt;

  if (existingUsers > 0 && !forceReset) {
    return;
  }

  // 1. 等级基准工价与目标利用率
  const benchStmt = db.prepare(
    `INSERT OR IGNORE INTO level_benchmarks (exp_level, benchmark_rate, target_utilization) VALUES (?, ?, ?)`
  );
  benchStmt.run('助理工程师', 300, 0.9);
  benchStmt.run('工程师', 350, 0.8);
  benchStmt.run('高级工程师', 400, 0.7);
  benchStmt.run('资深工程师', 450, 0.6);

  // 1b. 默认业务线字典与全局默认阶段模板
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

  // 2. A/B/C 三套标准岗位模板系列与明细（A: 14人/440h, B: 13人/360h, C: 7人/128h）
  const setStmt = db.prepare(
    `INSERT OR IGNORE INTO template_sets (name, description, default_project_category, sort_order) VALUES (?, ?, ?, ?)`
  );
  setStmt.run('A类-全新研发', '全新非标/核心技术研发项目标准包', '技术研发类', 1);
  setStmt.run('B类-部分研发', '基于既有平台局部改造研发标准包', '产品设计类', 2);
  setStmt.run('C类-复制类', '成熟机型复制交付与现场调试标准包', '产品设计类', 3);

  const tplStmt = db.prepare(
    `INSERT INTO role_templates (template_category, project_category, stage_name, job_role, exp_level, standard_headcount, standard_hours, notes)
     VALUES (?, ?, '全周期', ?, ?, ?, ?, ?)`
  );
  const aRows: [string, string, string, number, number][] = [
    ['技术研发类', '系统工程师', '资深工程师', 1, 40],
    ['技术研发类', '项目工程师', '高级工程师', 1, 32],
    ['技术研发类', '项目工程师', '工程师', 1, 24],
    ['技术研发类', '项目工程师', '助理工程师', 1, 16],
    ['技术研发类', '机械', '高级工程师', 2, 72],
    ['技术研发类', '机械', '工程师', 2, 80],
    ['技术研发类', '电气', '高级工程师', 1, 48],
    ['技术研发类', '电气', '工程师', 2, 56],
    ['技术研发类', '软件', '高级工程师', 2, 48],
    ['技术研发类', '软件', '工程师', 1, 24],
  ];
  for (const r of aRows) tplStmt.run('A类-全新研发', r[0], r[1], r[2], r[3], r[4], 'A类标准包');

  const bRows: [string, string, string, number, number][] = [
    ['产品设计类', '系统工程师', '高级工程师', 1, 32],
    ['产品设计类', '机械', '高级工程师', 2, 80],
    ['产品设计类', '机械', '助理工程师', 2, 60],
    ['产品设计类', '电气', '高级工程师', 2, 48],
    ['产品设计类', '电气', '工程师', 2, 64],
    ['产品设计类', '软件', '工程师', 2, 56],
    ['产品设计类', '项目工程师', '工程师', 1, 20],
  ];
  for (const r of bRows) tplStmt.run('B类-部分研发', r[0], r[1], r[2], r[3], r[4], 'B类标准包');

  const cRows: [string, string, string, number, number][] = [
    ['产品设计类', '项目工程师', '工程师', 1, 16],
    ['产品设计类', '项目工程师', '助理工程师', 1, 12],
    ['产品设计类', '机械', '工程师', 1, 24],
    ['产品设计类', '电气', '工程师', 1, 20],
    ['产品设计类', '电气', '助理工程师', 1, 24],
    ['产品设计类', '软件', '工程师', 2, 32],
  ];
  for (const r of cRows) tplStmt.run('C类-复制类', r[0], r[1], r[2], r[3], r[4], 'C类标准包');

  // 3. 8 位工程师档案（4 Core + 4 Float）
  const engStmt = db.prepare(
    `INSERT INTO engineers
      (engineer_code, name, job_role, exp_level, resource_type, home_business, core_warning_threshold, skill_tags, standard_rate, status, hire_date, contact, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const eng1 = Number(engStmt.run('ENG-001', '林致远', '系统工程师', '资深工程师', 'CORE', '新能源锂电产线', 0.3, JSON.stringify(['系统架构', '非标机械', '项目管理']), 460, '项目占用中', '2021-03-15', '13800138001', '锂电核心线专家（个人单价¥460）').lastInsertRowid);
  const eng2 = Number(engStmt.run('ENG-002', '苏婉清', '电气', '高级工程师', 'CORE', '半导体封装线', 0.3, JSON.stringify(['电气PLC', '运动控制', '现场调试']), 400, '项目占用中', '2022-05-10', '13800138002', '半导体核心电气负责人').lastInsertRowid);
  const eng3 = Number(engStmt.run('ENG-003', '顾明轩', '机械', '高级工程师', 'CORE', '汽车电子装配', 0.3, JSON.stringify(['非标机械', '机构仿真']), 410, '项目占用中', '2021-11-01', '13800138003', '汽车电子核心机械主设').lastInsertRowid);
  const eng4 = Number(engStmt.run('ENG-004', '韩泽宇', '软件', '工程师', 'CORE', '新能源锂电产线', 0.3, JSON.stringify(['上位机软件', '机器视觉']), 350, '在岗', '2023-02-18', '13800138004', '锂电视觉与上位机核心').lastInsertRowid);
  const eng5 = Number(engStmt.run('ENG-005', '周浩然', '机械', '工程师', 'FLOAT', '', 0.3, JSON.stringify(['非标机械', '现场调试', '维保返修']), 350, '项目占用中', '2023-07-03', '13800138005', '浮动机械主力').lastInsertRowid);
  const eng6 = Number(engStmt.run('ENG-006', '许思琪', '软件', '高级工程师', 'FLOAT', '', 0.3, JSON.stringify(['上位机软件', '运动控制', '机器视觉']), 400, '待派中', '2022-09-12', '13800138006', '浮动高级软件工程师').lastInsertRowid);
  const eng7 = Number(engStmt.run('ENG-007', '沈亦辰', '电气', '助理工程师', 'FLOAT', '', 0.3, JSON.stringify(['电气PLC', '现场调试', '维保返修']), 300, '出差', '2024-04-08', '13800138007', '现场调试与维保支援').lastInsertRowid);
  const eng8 = Number(engStmt.run('ENG-008', '唐若曦', '项目工程师', '工程师', 'FLOAT', '', 0.3, JSON.stringify(['项目管理', '现场调试']), 350, '在岗', '2023-08-21', '13800138008', '浮动项目推进与协调').lastInsertRowid);

  // 4. 严格 RBAC 账号（初始密码统一为 Erp@2026）
  const pwd = hashPassword('Erp@2026');
  const userStmt = db.prepare(
    `INSERT INTO users (username, password_hash, display_name, role, engineer_id, department, is_active)
     VALUES (?, ?, ?, ?, ?, ?, 1)`
  );
  userStmt.run('admin', pwd, '系统管理员·张工', 'admin', null, '数字化运营部');
  userStmt.run('dispatcher', pwd, '资源调度·王敏', 'dispatcher', null, '工程资源调度中心');
  userStmt.run('pm_chen', pwd, '项目经理·陈峰', 'pm', null, '交付管理部');
  userStmt.run('hr', pwd, 'HR·人事绩效', 'hr', null, '人力资源部');
  userStmt.run('eng_lin', pwd, '林致远', 'engineer', eng1, '新能源锂电组');
  userStmt.run('eng_su', pwd, '苏婉清', 'engineer', eng2, '半导体封装组');
  userStmt.run('eng_zhou', pwd, '周浩然', 'engineer', eng5, '弹性资源池');
  userStmt.run('eng_xu', pwd, '许思琪', 'engineer', eng6, '弹性资源池');

  // 5. 5 个典型项目（立项同步建组 + 阶段初始化）
  const projStmt = db.prepare(
    `INSERT INTO projects
      (project_code, name, customer_business, project_category, project_type, template_category,
       current_stage, overview_roles, overview_headcount, overview_level,
       plan_start_date, plan_d3_date, budget_hours, template_hours, baseline_quote,
       lead_engineer_id, pm_user_id, pm_name, team_code, team_created_date, is_open_pool,
       core_borrowed, borrow_approval_code, actual_accept_date, accept_score, cbb_material_amount, total_material_amount, status, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const p1 = Number(projStmt.run(
    'PRJ-2026-001', '宁德时代高速叠片视觉研发线', '新能源锂电产线', '技术研发类', '新方案', 'A类-全新研发',
    '样机设计与交付', JSON.stringify(['系统工程师', '机械', '电气', '软件']), 14, '高级工程师',
    '2026-10-15', '2026-12-28', 460, 440, 880000,
    eng1, 3, '项目经理·陈峰', 'GRP-2026-001', '2026-10-15', 0,
    1, 'BRW-0001-101', '', null, 185000, 320000, '进行中', '重点研发项目，跨业务借用了半导体核心电气苏婉清'
  ).lastInsertRowid);

  const p2 = Number(projStmt.run(
    'PRJ-2026-002', '中芯国际晶圆自动上下料产线', '半导体封装线', '产品设计类', '新机调试', 'B类-部分研发',
    '客户现场调试', JSON.stringify(['项目工程师', '机械', '电气', '软件']), 13, '高级工程师',
    '2026-11-01', '2026-12-22', 360, 360, 650000,
    eng2, 3, '项目经理·陈峰', 'GRP-2026-002', '2026-11-01', 1,
    0, '', '', null, 140000, 260000, '进行中', '已开放认领池，欢迎浮动软件/电气工程师报名支援'
  ).lastInsertRowid);

  const p3 = Number(projStmt.run(
    'PRJ-2026-003', '比亚迪车载逆变器自动化装配线', '汽车电子装配', '产品设计类', '改造', 'B类-部分研发',
    '研发与设计', JSON.stringify(['机械', '电气', '软件']), 10, '工程师',
    '2026-11-20', '2027-01-15', 340, 360, 520000,
    eng3, 3, '项目经理·陈峰', 'GRP-2026-003', '2026-11-20', 1,
    0, '', '', null, 95000, 210000, '进行中', '开放项目池项目，急需浮动机械/软件支援'
  ).lastInsertRowid);

  const p4 = Number(projStmt.run(
    'PRJ-2026-004', '极氪电池包模组复制交付线', '新能源锂电产线', '产品设计类', '新机调试', 'C类-复制类',
    '项目验收交付', JSON.stringify(['项目工程师', '机械', '电气']), 7, '工程师',
    '2026-10-08', '2026-11-28', 136, 128, 290000,
    eng5, 3, '项目经理·陈峰', 'GRP-2026-004', '2026-10-08', 0,
    0, '', '2026-11-26', 9.2, 112000, 145000, '已验收', 'D3提前2天准时交付，客户验收评分9.2'
  ).lastInsertRowid);

  const p5 = Number(projStmt.run(
    'PRJ-2026-005', '立讯精密高速视觉检测改造', '消费电子检测', '技术研发类', '改造', 'C类-复制类',
    '方案验证', JSON.stringify(['系统工程师', '软件']), 5, '工程师',
    '2026-12-01', '2027-01-10', 140, 128, 260000,
    eng6, 3, '项目经理·陈峰', 'GRP-2026-005', '2026-12-01', 1,
    0, '', '', null, 0, 0, '进行中', '新立项项目，部分派工与报工尚待补充'
  ).lastInsertRowid);

  // 初始化阶段计划
  const initStagesForProj = (
    projId: number,
    cat: '技术研发类' | '产品设计类',
    curStage: string,
    owner: string,
    stageHoursMap: Record<string, number>
  ) => {
    const chain = STAGE_CHAINS[cat];
    const curIdx = chain.indexOf(curStage);
    const stStmt = db.prepare(
      `INSERT INTO project_stages (project_id, stage_order, stage_name, planned_hours, entered_at, completed_at, owner_name, stage_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    chain.forEach((st, idx) => {
      const status = idx < curIdx ? '已完成' : idx === curIdx ? '进行中' : '未开始';
      stStmt.run(
        projId,
        idx + 1,
        st,
        stageHoursMap[st] || 0,
        idx <= curIdx ? '2026-11-15' : '',
        idx < curIdx ? '2026-11-30' : '',
        owner,
        status
      );
    });
  };

  initStagesForProj(p1, '技术研发类', '样机设计与交付', '林致远', {
    需求调研与方案设计: 72,
    项目立项与审批: 24,
    方案验证: 120,
    样机设计与交付: 184,
    样机验证: 24,
    项目归档: 16,
  });
  initStagesForProj(p2, '产品设计类', '客户现场调试', '苏婉清', {
    售前方案对接: 32,
    研发与设计: 200,
    生产制造与调试支持: 48,
    客户现场调试: 48,
    项目验收交付: 20,
    后期维保维修: 12,
    项目闭环归档: 0,
  });
  initStagesForProj(p3, '产品设计类', '研发与设计', '顾明轩', {
    售前方案对接: 32,
    研发与设计: 200,
    生产制造与调试支持: 48,
    客户现场调试: 48,
    项目验收交付: 20,
    后期维保维修: 12,
  });
  initStagesForProj(p4, '产品设计类', '项目验收交付', '周浩然', {
    售前方案对接: 16,
    研发与设计: 44,
    生产制造与调试支持: 24,
    客户现场调试: 32,
    项目验收交付: 12,
  });
  initStagesForProj(p5, '技术研发类', '方案验证', '许思琪', {
    需求调研与方案设计: 30,
    方案验证: 60,
    样机设计与交付: 50,
  });

  // 6. Core 跨业务借用审批单（含 1 条已通过、1 条软预警待批）
  const brwStmt = db.prepare(
    `INSERT INTO borrow_requests
      (approval_code, engineer_id, from_business, to_project_id, start_date, expected_return_date, assigned_job_role, risk_assessment, status, applicant_name, approver_name, approval_comment, approved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const brw1 = Number(brwStmt.run(
    'BRW-0001-101', eng2, '半导体封装线', p1, '2026-11-10', '2026-12-25', '电气',
    '半导体项目组当前处于调试间隙，借调2周不影响主业交付。', '通过', '项目经理·陈峰', '资源调度·王敏', '同意跨线借调支援', '2026-11-10 10:30:00'
  ).lastInsertRowid);
  brwStmt.run(
    'BRW-0002-102', eng1, '新能源锂电产线', p2, '2026-12-07', '2026-12-20', '系统工程师',
    '林致远跨业务支援半导体项目组架构评审，需先经调度审批通过后方可入组派工。', '待批', '项目经理·陈峰', '', '', ''
  );

  // 7. 项目组成员表（立项即建组）
  const memStmt = db.prepare(
    `INSERT INTO project_members (member_code, project_id, engineer_id, member_role, assigned_job_role, exp_level, join_date, member_status, borrow_request_id, change_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, '在组', ?, ?)`
  );
  memStmt.run('MEM-001', p1, eng1, '组长', '系统工程师', '资深工程师', '2026-10-15', null, '立项初始建组');
  memStmt.run('MEM-002', p1, eng2, '协助工程师', '电气', '高级工程师', '2026-11-10', brw1, 'Core借用审批通过入组');
  memStmt.run('MEM-003', p1, eng4, '一般成员', '软件', '工程师', '2026-10-15', null, '立项初始建组');
  memStmt.run('MEM-004', p1, eng5, '一般成员', '机械', '工程师', '2026-10-18', null, '浮动机械支援入组');

  memStmt.run('MEM-005', p2, eng2, '主责工程师', '电气', '高级工程师', '2026-11-01', null, '立项初始建组');
  memStmt.run('MEM-006', p2, eng5, '协助工程师', '机械', '工程师', '2026-11-05', null, '浮动机械入组');
  memStmt.run('MEM-007', p2, eng7, '一般成员', '电气', '助理工程师', '2026-11-12', null, '现场调试支援');

  memStmt.run('MEM-009', p3, eng3, '主责工程师', '机械', '高级工程师', '2026-11-20', null, '立项初始建组');
  memStmt.run('MEM-010', p3, eng5, '协助工程师', '机械', '工程师', '2026-11-22', null, '浮动支援入组');
  memStmt.run('MEM-011', p3, eng8, '组长', '项目工程师', '工程师', '2026-11-20', null, '立项初始建组');

  memStmt.run('MEM-012', p4, eng5, '主责工程师', '机械', '工程师', '2026-10-08', null, '立项初始建组');
  memStmt.run('MEM-013', p4, eng7, '一般成员', '电气', '助理工程师', '2026-10-10', null, '立项初始建组');

  memStmt.run('MEM-014', p5, eng6, '主责工程师', '软件', '高级工程师', '2026-12-01', null, '立项初始建组');
  memStmt.run('MEM-015', p5, eng8, '组长', '项目工程师', '工程师', '2026-12-01', null, '立项初始建组');

  // 8. 项目岗位需求表（按一行一岗一等级）
  const demStmt = db.prepare(
    `INSERT INTO project_role_demands (project_id, stage_name, job_role, exp_level, demand_headcount, demand_hours, fulfill_status)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  demStmt.run(p1, '需求调研与方案设计', '系统工程师', '资深工程师', 1, 72, '已到位');
  demStmt.run(p1, '样机设计与交付', '机械', '工程师', 2, 160, '已到位');
  demStmt.run(p1, '样机设计与交付', '电气', '高级工程师', 1, 120, '已到位');
  demStmt.run(p1, '样机设计与交付', '软件', '工程师', 2, 108, '已到位');

  demStmt.run(p2, '研发与设计', '电气', '高级工程师', 1, 140, '已到位');
  demStmt.run(p2, '客户现场调试', '机械', '工程师', 1, 120, '已到位');
  demStmt.run(p2, '客户现场调试', '软件', '高级工程师', 1, 100, '待到位');

  demStmt.run(p3, '研发与设计', '机械', '高级工程师', 1, 180, '已到位');
  demStmt.run(p3, '研发与设计', '机械', '工程师', 1, 140, '已到位');

  demStmt.run(p4, '研发与设计', '机械', '工程师', 1, 80, '已到位');
  demStmt.run(p4, '客户现场调试', '电气', '助理工程师', 1, 56, '已到位');

  // 开放项目池认领申请
  db.prepare(
    `INSERT INTO project_claims (project_id, engineer_id, apply_job_role, available_hours_per_week, apply_note, status)
     VALUES (?, ?, '软件', 24, '本周六及下周可投入24h支援晶圆上下料上位机联调', '待确认')`
  ).run(p2, eng6);

  // 9. 周报工额度（2026-W50 及 2026-W49）
  const qStmt = db.prepare(
    `INSERT INTO weekly_quotas
      (engineer_id, week_code, duty_start_date, duty_end_date, weekday_hours, leave_hours,
       sat_overtime_hours, sat_overtime_reason, sat_overtime_approver, sat_overtime_status, sat_project_id,
       sun_overtime_hours, sun_overtime_reason, sun_overtime_approver, sun_overtime_status, sun_project_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  // 周浩然 W50：40h，无请假，目标利用率 80% -> 周可派工上限 32h（故意后面给他派 38h 触发超派工待协调！）
  qStmt.run(eng5, '2026-W50', '2026-12-07', '2026-12-11', 40, 0, 0, '', '', '未申请', null, 0, '', '', '未申请', null);
  // 林致远 W50：专家 60%，40h + 周六已批 8h -> 可报上限 48 * 0.6 = 28.8h
  qStmt.run(eng1, '2026-W50', '2026-12-07', '2026-12-11', 40, 0, 8, '宁德时代样机评审冲刺', '项目经理·陈峰', '已批准', p1, 0, '', '', '未申请', null);
  // 苏婉清 W50：高级 70%，40h，请假 4h -> (40-4)*0.7 = 25.2h
  qStmt.run(eng2, '2026-W50', '2026-12-07', '2026-12-11', 40, 4, 0, '', '', '未申请', null, 0, '', '', '未申请', null);
  // 许思琪 W50：高级 70%，周日加班待批 6h
  qStmt.run(eng6, '2026-W50', '2026-12-07', '2026-12-11', 40, 0, 0, '', '', '未申请', null, 6, '视觉算法现场联调紧急支持', '项目经理·陈峰', '待批', p5);

  // 10. 周派工记录（含 2026-W49 逾期未收口 & 2026-W50 周浩然跨3项目超派工待协调）
  const dspStmt = db.prepare(
    `INSERT INTO dispatches
      (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level,
       dispatch_hours, dispatch_type, date_type, overtime_reason, overtime_approver, overtime_approved,
       plan_start_date, due_date, report_cycle, dispatch_status, coord_status,
       revision_flag, revision_reason, unit_rate, overtime_multiplier, created_by)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1.0, '项目经理·陈峰')`
  );

  // W49 派工（其中一条已到期 2026-12-04 仍未完成，触发逾期提醒）
  const d1 = Number(dspStmt.run('DSP-2026-001', '2026-W49', p1, '样机设计与交付', eng1, '系统工程师', '资深工程师', 24, '周计划', '工作日', '', '', 0, '2026-11-30', '2026-12-04', '2026-W49', '已完成', '无需协调', '正常', '', 460).lastInsertRowid);
  const d2 = Number(dspStmt.run('DSP-2026-002', '2026-W49', p1, '样机设计与交付', eng5, '机械', '工程师', 20, '周计划', '工作日', '', '', 0, '2026-11-30', '2026-12-05', '2026-W49', '已派工', '无需协调', '正常', '', 350).lastInsertRowid);
  const d3 = Number(dspStmt.run('DSP-2026-003', '2026-W49', p2, '客户现场调试', eng2, '电气', '高级工程师', 24, '周计划', '工作日', '', '', 0, '2026-11-30', '2026-12-06', '2026-W49', '已完成', '无需协调', '正常', '', 400).lastInsertRowid);

  // W50 派工：周浩然（eng5）同时被派工 P1(16h) + P2(12h) + P3(10h) = 38h > 上限 32h -> 自动超派工待协调！
  const d4 = Number(dspStmt.run('DSP-2026-004', '2026-W50', p1, '样机设计与交付', eng5, '机械', '工程师', 16, '周计划', '工作日', '', '', 0, '2026-12-07', '2026-12-11', '2026-W50', '已派工', '无需协调', '正常', '', 350).lastInsertRowid);
  const d5 = Number(dspStmt.run('DSP-2026-005', '2026-W50', p2, '客户现场调试', eng5, '机械', '工程师', 12, '周计划', '工作日', '', '', 0, '2026-12-07', '2026-12-10', '2026-W50', '已派工', '无需协调', '正常', '', 350).lastInsertRowid);
  const d6 = Number(dspStmt.run('DSP-2026-006', '2026-W50', p3, '研发与设计', eng5, '机械', '工程师', 10, '临时增补', '工作日', '', '', 0, '2026-12-08', '2026-12-11', '2026-W50', '已派工', '无需协调', '异常修订', '客户紧急插单要求出改造BOM', 350).lastInsertRowid);

  // 林致远 W50（周六已批加班，倍率 1.5）
  const d7 = Number(db.prepare(
    `INSERT INTO dispatches
      (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level,
       dispatch_hours, dispatch_type, date_type, overtime_reason, overtime_approver, overtime_approved,
       plan_start_date, due_date, report_cycle, dispatch_status, coord_status,
       revision_flag, revision_reason, unit_rate, overtime_multiplier, created_by)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1.5, '项目经理·陈峰')`
  ).run('DSP-2026-007', '2026-W50', p1, '样机设计与交付', eng1, '系统工程师', '资深工程师', 20, '周计划', '周六加班', '宁德时代样机评审冲刺', '项目经理·陈峰', 1, '2026-12-07', '2026-12-12', '2026-W50', '已派工', '无需协调', '正常', '', 460).lastInsertRowid);

  // 苏婉清 W50
  const d9 = Number(dspStmt.run('DSP-2026-009', '2026-W50', p2, '客户现场调试', eng2, '电气', '高级工程师', 18, '周计划', '工作日', '', '', 0, '2026-12-07', '2026-12-11', '2026-W50', '已派工', '无需协调', '正常', '', 400).lastInsertRowid);
  const d10 = Number(dspStmt.run('DSP-2026-010', '2026-W50', p5, '方案验证', eng6, '软件', '高级工程师', 20, '周计划', '工作日', '', '', 0, '2026-12-07', '2026-12-11', '2026-W50', '已派工', '无需协调', '正常', '', 400).lastInsertRowid);

  // 同步周浩然的超派工状态
  syncEngineerWeekOverDispatchStatus(eng5, '2026-W50');
  syncEngineerWeekOverDispatchStatus(eng1, '2026-W50');

  // 11. 工时报工单（含 2026-11 历史已通过 + 2026-12 当月已通过/待审 + 非项目工时）
  const tsStmt = db.prepare(
    `INSERT INTO timesheets
      (timesheet_code, report_cycle_type, week_code, dispatch_id, engineer_id, project_id, stage_name,
       work_date, hours, work_category, work_content, is_overtime, status, approver_name, approved_at, submitted_by_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  // 2026-11 历史报工（供 2026-11 结算使用，严格遵循每周 <= 84h 口径拆分 W46/W47）
  tsStmt.run('TS-1101', '每周报工', '2026-W46', null, eng1, p1, '方案验证', '2026-11-11', 56, '项目有效工时', '高速叠片机构与视觉方案仿真验证（W46）', 0, '通过', '项目经理·陈峰', '2026-11-14 18:00:00', '林致远');
  tsStmt.run('TS-1101B', '每周报工', '2026-W47', null, eng1, p1, '方案验证', '2026-11-18', 56, '项目有效工时', '高速叠片机构与视觉方案仿真验证（W47）', 0, '通过', '项目经理·陈峰', '2026-11-20 18:00:00', '林致远');
  tsStmt.run('TS-1102', '每周报工', '2026-W46', null, eng2, p2, '研发与设计', '2026-11-12', 72, '项目有效工时', '晶圆搬运PLC程序与安全回路设计（W46）', 0, '通过', '项目经理·陈峰', '2026-11-15 18:00:00', '苏婉清');
  tsStmt.run('TS-1102B', '每周报工', '2026-W47', null, eng2, p2, '研发与设计', '2026-11-19', 52, '项目有效工时', '晶圆搬运PLC程序与安全回路设计（W47）', 0, '通过', '项目经理·陈峰', '2026-11-20 18:00:00', '苏婉清');
  tsStmt.run('TS-1103', '每周报工', '2026-W47', null, eng2, p1, '方案验证', '2026-11-22', 20, '项目有效工时', '跨业务支援锂电线电气接口评审', 0, '通过', '项目经理·陈峰', '2026-11-25 18:00:00', '苏婉清');
  tsStmt.run('TS-1104', '每周报工', '2026-W46', null, eng3, p3, '研发与设计', '2026-11-13', 65, '项目有效工时', '逆变器装配夹具与工装设计（W46）', 0, '通过', '项目经理·陈峰', '2026-11-16 18:00:00', '顾明轩');
  tsStmt.run('TS-1104B', '每周报工', '2026-W47', null, eng3, p3, '研发与设计', '2026-11-19', 65, '项目有效工时', '逆变器装配夹具与工装设计（W47）', 0, '通过', '项目经理·陈峰', '2026-11-25 18:00:00', '顾明轩');
  tsStmt.run('TS-1105', '每周报工', '2026-W46', null, eng4, p1, '方案验证', '2026-11-14', 64, '项目有效工时', '高速相机采集SDK开发（W46）', 0, '通过', '项目经理·陈峰', '2026-11-16 18:00:00', '韩泽宇');
  tsStmt.run('TS-1105B', '每周报工', '2026-W47', null, eng4, p1, '方案验证', '2026-11-20', 64, '项目有效工时', '高速相机采集SDK开发（W47）', 0, '通过', '项目经理·陈峰', '2026-11-26 18:00:00', '韩泽宇');
  tsStmt.run('TS-1106', '每周报工', '2026-W46', null, eng5, p4, '项目验收交付', '2026-11-14', 68, '项目有效工时', '极氪模组线现场联调与验收交付（W46）', 0, '通过', '项目经理·陈峰', '2026-11-16 18:00:00', '周浩然');
  tsStmt.run('TS-1106B', '每周报工', '2026-W47', null, eng5, p4, '项目验收交付', '2026-11-20', 68, '项目有效工时', '极氪模组线现场联调与验收交付（W47）', 0, '通过', '项目经理·陈峰', '2026-11-26 18:00:00', '周浩然');
  tsStmt.run('TS-1107', '每周报工', '2026-W46', null, eng6, p2, '研发与设计', '2026-11-15', 48, '项目有效工时', '晶圆调度上位机界面开发（W46）', 0, '通过', '项目经理·陈峰', '2026-11-17 18:00:00', '许思琪');
  tsStmt.run('TS-1107B', '每周报工', '2026-W47', null, eng6, p2, '研发与设计', '2026-11-21', 48, '项目有效工时', '晶圆调度上位机界面开发（W47）', 0, '通过', '项目经理·陈峰', '2026-11-27 18:00:00', '许思琪');
  tsStmt.run('TS-1108', '每周报工', '2026-W46', null, eng7, p4, '客户现场调试', '2026-11-15', 55, '项目有效工时', '现场IO点检与气路调试（W46）', 0, '通过', '项目经理·陈峰', '2026-11-17 18:00:00', '沈亦辰');
  tsStmt.run('TS-1108B', '每周报工', '2026-W47', null, eng7, p4, '客户现场调试', '2026-11-21', 55, '项目有效工时', '现场IO点检与气路调试（W47）', 0, '通过', '项目经理·陈峰', '2026-11-27 18:00:00', '沈亦辰');
  tsStmt.run('TS-1109', '每周报工', '2026-W47', null, eng8, p3, '售前方案对接', '2026-11-20', 84, '项目有效工时', '项目里程碑跟踪与客户对接', 0, '通过', '项目经理·陈峰', '2026-11-27 18:00:00', '唐若曦');
  tsStmt.run('TS-1110', '每周报工', '2026-W46', null, eng8, null, '', '2026-11-15', 24, '培训', '新员工项目管理与标准化培训', 0, '通过', '项目经理·陈峰', '2026-11-17 18:00:00', '唐若曦');

  // 2026-12 当月报工（关联真实派工单）
  tsStmt.run('TS-1201', '每日报工', '2026-W49', d1, eng1, p1, '样机设计与交付', '2026-12-03', 24, '项目有效工时', '完成样机核心机构图纸终审', 0, '通过', '项目经理·陈峰', '2026-12-04 18:00:00', '林致远');
  tsStmt.run('TS-1202', '每日报工', '2026-W49', d2, eng5, p1, '样机设计与交付', '2026-12-04', 12, '项目有效工时', '完成叠片机架装配图出图（尚余8h逾期未收口）', 0, '通过', '项目经理·陈峰', '2026-12-05 18:00:00', '周浩然');
  tsStmt.run('TS-1203', '每日报工', '2026-W49', d3, eng2, p2, '客户现场调试', '2026-12-05', 24, '项目有效工时', '半导体现场安全光栅联锁调试完成', 0, '通过', '项目经理·陈峰', '2026-12-06 18:00:00', '苏婉清');

  tsStmt.run('TS-1204', '每日报工', '2026-W50', d4, eng5, p1, '样机设计与交付', '2026-12-08', 8, '项目有效工时', '样机机械传动模组装配调试', 0, '通过', '项目经理·陈峰', '2026-12-08 19:00:00', '周浩然');
  tsStmt.run('TS-1205', '每日报工', '2026-W50', d5, eng5, p2, '客户现场调试', '2026-12-09', 6, '项目有效工时', '晶圆机械手治具微调', 0, '待审', '', '', '周浩然');
  tsStmt.run('TS-1206', '每日报工', '2026-W50', null, eng5, null, '', '2026-12-09', 4, '内部支持', '协助新入职机械工程师熟悉标准件库（不占周项目额度）', 0, '通过', '项目经理·陈峰', '2026-12-09 20:00:00', '周浩然');
  tsStmt.run('TS-1207', '每日报工', '2026-W50', d7, eng1, p1, '样机设计与交付', '2026-12-12', 12, '项目有效工时', '样机高速叠片精度验证', 0, '通过', '项目经理·陈峰', '2026-12-12 18:00:00', '林致远');
  tsStmt.run('TS-1208', '每日报工', '2026-W50', d9, eng2, p2, '客户现场调试', '2026-12-08', 10, '项目有效工时', '现场伺服参数整定', 0, '待审', '', '', '苏婉清');
  db.prepare(`UPDATE timesheets SET approval_trigger_reason = '单日累计 10h 超出 8h' WHERE timesheet_code = 'TS-1208'`).run();
  db.prepare(`UPDATE timesheets SET approval_trigger_reason = '合理工时免审直通' WHERE status = '通过' AND approval_trigger_reason = ''`).run();
  tsStmt.run('TS-1209', '每日报工', '2026-W50', d10, eng6, p5, '方案验证', '2026-12-09', 8, '项目有效工时', '视觉检测算法PoC验证', 0, '通过', '项目经理·陈峰', '2026-12-09 20:30:00', '许思琪');

  // 12. 维保工单与质量/投诉/LOP/DCN记录
  const mntStmt = db.prepare(
    `INSERT INTO maintenance_orders (order_code, project_id, maintenance_type, engineer_id, start_date, end_date, description, planned_hours, has_complaint, status, customer_feedback)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  mntStmt.run('MNT-2026-001', p4, '质保维保', eng7, '2026-12-02', '2026-12-03', '极氪产线光电传感器误触发排查与更换', 8, 0, '闭环', '客户确认响应及时，恢复正常生产');
  mntStmt.run('MNT-2026-002', p2, '故障返修', eng5, '2026-12-08', '', '晶圆抓手气缸行程微偏返修', 6, 0, '待处理', '客户反馈影响节拍，要求本周闭环');

  const qualStmt = db.prepare(
    `INSERT INTO quality_records (record_code, project_id, engineer_id, record_type, occur_date, category, description, dcn_material_cost, dcn_labor_cost, resolution, is_closed, penalty_points)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  qualStmt.run('QLT-2026-001', p1, eng4, 'DCN设计变更', '2026-11-21', '设计变更', '相机触发接口板线序变更导致重制线束', 3200, 1800, '已完成ECN/DCN发布并更换', 1, 1);
  qualStmt.run('QLT-2026-002', p2, eng5, '客户投诉', '2026-12-08', '现场问题', '气缸行程限位未加防松垫片导致微偏', 0, 0, '现场加装防松结构并复检中', 0, 2);
  qualStmt.run('QLT-2026-003', p3, eng3, '低级LOP', '2026-11-26', '质量', '安装底板孔位标注遗漏公差', 800, 600, '已修正图纸', 1, 1);
  qualStmt.run('QLT-2026-004', p1, eng5, '重复LOP', '2026-12-03', '质量', '传感器支架干涉问题同类复发', 1500, 900, '已更新标准化Checklist', 1, 1.5);

  // 13. 两期月度考勤快照（2026-11 已结算锁定；2026-12 进行中）
  const attStmt = db.prepare(
    `INSERT INTO attendance_snapshots
      (snapshot_code, engineer_id, month_code, version_no, version_label, is_latest, should_attend_hours, actual_attend_hours, leave_hours, available_cost_hours, import_source, checker_name, is_settled)
     VALUES (?, ?, ?, 1, '正式版', 1, ?, ?, ?, ?, '人事考勤系统', 'HR·人事绩效', ?)`
  );
  const allEngs = [eng1, eng2, eng3, eng4, eng5, eng6, eng7, eng8];
  allEngs.forEach((eid, idx) => {
    const leaveNov = idx === 2 ? 8 : 0;
    attStmt.run(`ATT-11-${idx + 1}`, eid, '2026-11', 168, 168, leaveNov, 168 - leaveNov, 1);
    const leaveDec = eid === eng2 ? 4 : 0;
    attStmt.run(`ATT-12-${idx + 1}`, eid, '2026-12', 176, 176, leaveDec, 176 - leaveDec, 0);
  });

  // 自动生成 2026-11 与 2026-12 月度结算数据
  calculateMonthlySettlements('2026-11', 'HR·人事绩效');
  calculateMonthlySettlements('2026-12', '系统自动核算');
  db.prepare(`UPDATE monthly_settlements SET is_confirmed = 1, review_comment = '11月结算核对无误归档' WHERE month_code = '2026-11'`).run();

  // 14. 钉钉考勤演示数据（2026-12：覆盖正常一致、超报、漏报/打卡未报工、请假冲突、加班不一致）
  const dtStmt = db.prepare(
    `INSERT INTO dingtalk_daily_records
      (engineer_id, month_code, work_date, should_attend_hours, actual_attend_hours, overtime_hours, leave_hours,
       check_in_time, check_out_time, attendance_status, import_source, updated_by)
     VALUES (?, '2026-12', ?, ?, ?, ?, ?, ?, ?, ?, '钉钉CSV导入', 'HR·人事绩效')`
  );
  // 林致远：12-08 打卡8h+加班4h = 12h（与报工12h一致）
  dtStmt.run(eng1, '2026-12-08', 8, 8, 4, 0, '08:55', '21:10', '正常+加班');
  // 苏婉清：12-08 打卡8h，但报工10h（触发超报）
  dtStmt.run(eng2, '2026-12-08', 8, 8, 0, 0, '09:00', '18:00', '正常');
  // 周浩然：12-08 一致(8h)；12-09 8h+加班2h=10h一致；12-10 打卡8h但未报工（触发漏报）
  dtStmt.run(eng5, '2026-12-08', 8, 8, 0, 0, '08:58', '18:05', '正常');
  dtStmt.run(eng5, '2026-12-09', 8, 8, 2, 0, '08:52', '20:15', '正常+加班');
  dtStmt.run(eng5, '2026-12-10', 8, 8, 0, 0, '09:02', '18:01', '正常');
  // 许思琪：12-09 钉钉全天请假8h，但系统有8h报工（触发请假冲突）
  dtStmt.run(eng6, '2026-12-09', 8, 0, 0, 8, '', '', '请假');
  // 顾明轩：12-08 打卡8h未报工，12-09 打卡8h+加班2h未报工（触发漏报+加班不一致）
  dtStmt.run(eng3, '2026-12-08', 8, 8, 0, 0, '08:50', '18:02', '正常');
  dtStmt.run(eng3, '2026-12-09', 8, 8, 2, 0, '08:54', '20:10', '正常+加班');

  db.prepare(
    `INSERT INTO dingtalk_reconciliations (engineer_id, month_code, verify_status, verify_note, verified_by, verified_at)
     VALUES (?, '2026-12', '已核实一致', '钉钉加班审批单与项目报工核对无误', 'HR·人事绩效', '2026-12-10 18:00:00')`
  ).run(eng1);

  backfillZeroStageCosts(db);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const force = process.argv.includes('--reset');
  seedDatabase(force);
  console.log(`Seed completed (forceReset=${force}).`);
}
