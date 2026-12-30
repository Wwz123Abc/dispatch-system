import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { getRoleSeries, isDefaultKeyRole } from '../src/shared/domain.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export const DB_PATH =
  process.env.ERS_DB_PATH || path.join(DATA_DIR, 'ers_platform.sqlite');

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA synchronous = NORMAL;');
db.exec('PRAGMA foreign_keys = ON;');

export function initSchema(targetDb: DatabaseSync = db): void {
  targetDb.exec(`
    -- 1. 岗位等级工价与目标利用率基准表
    CREATE TABLE IF NOT EXISTS level_benchmarks (
      exp_level TEXT PRIMARY KEY,
      benchmark_rate REAL NOT NULL,
      target_utilization REAL NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 2. 工程师资源档案主表 (A.1)
    CREATE TABLE IF NOT EXISTS engineers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      engineer_code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      job_role TEXT NOT NULL,
      exp_level TEXT NOT NULL,
      resource_type TEXT NOT NULL CHECK (resource_type IN ('CORE', 'FLOAT')),
      home_business TEXT DEFAULT '',
      core_warning_threshold REAL NOT NULL DEFAULT 0.30,
      skill_tags TEXT NOT NULL DEFAULT '[]',
      standard_rate REAL NOT NULL,
      status TEXT NOT NULL DEFAULT '在岗',
      hire_date TEXT NOT NULL,
      contact TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 3. 系统账号与严格 RBAC 表
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'dispatcher', 'pm', 'engineer', 'hr')),
      engineer_id INTEGER REFERENCES engineers(id) ON DELETE SET NULL,
      department TEXT DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      token_version INTEGER NOT NULL DEFAULT 1,
      wecom_userid TEXT DEFAULT NULL,
      wecom_bound_at TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 4a. 岗位模板系列主表 (支持自由新建/重命名/删除整套模板)
    CREATE TABLE IF NOT EXISTS template_sets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      description TEXT DEFAULT '',
      default_project_category TEXT NOT NULL DEFAULT '技术研发类',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 4b. 项目岗位标准模板明细表
    CREATE TABLE IF NOT EXISTS role_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      template_category TEXT NOT NULL,
      project_category TEXT NOT NULL,
      stage_name TEXT NOT NULL,
      job_role TEXT NOT NULL,
      exp_level TEXT NOT NULL,
      standard_headcount INTEGER NOT NULL,
      standard_hours REAL NOT NULL,
      notes TEXT DEFAULT ''
    );

    -- 5. 项目主单 (A.2 + 立项建组字段)
    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL UNIQUE,
      customer_business TEXT NOT NULL,
      project_category TEXT NOT NULL,
      project_type TEXT NOT NULL,
      template_category TEXT NOT NULL,
      current_stage TEXT NOT NULL,
      overview_roles TEXT NOT NULL DEFAULT '[]',
      overview_headcount INTEGER NOT NULL DEFAULT 1,
      overview_level TEXT NOT NULL DEFAULT '工程师',
      plan_start_date TEXT NOT NULL,
      plan_d3_date TEXT NOT NULL,
      budget_hours REAL NOT NULL,
      template_hours REAL NOT NULL DEFAULT 0,
      baseline_quote REAL NOT NULL DEFAULT 0,
      lead_engineer_id INTEGER NOT NULL REFERENCES engineers(id),
      pm_user_id INTEGER REFERENCES users(id),
      pm_name TEXT NOT NULL,
      team_code TEXT NOT NULL UNIQUE,
      team_created_date TEXT NOT NULL,
      is_open_pool INTEGER NOT NULL DEFAULT 0,
      core_borrowed INTEGER NOT NULL DEFAULT 0,
      borrow_approval_code TEXT DEFAULT '',
      actual_accept_date TEXT DEFAULT '',
      accept_score REAL DEFAULT NULL,
      cbb_material_amount REAL NOT NULL DEFAULT 0,
      total_material_amount REAL NOT NULL DEFAULT 0,
      is_presales INTEGER NOT NULL DEFAULT 0,
      promoted_at TEXT NOT NULL DEFAULT '',
      cycle_tag TEXT NOT NULL DEFAULT '标准',
      importance_tag TEXT NOT NULL DEFAULT '标准',
      customer_name TEXT NOT NULL DEFAULT '',
      department_name TEXT NOT NULL DEFAULT '',
      product_name TEXT NOT NULL DEFAULT '',
      bd_name TEXT NOT NULL DEFAULT '',
      bu_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '进行中',
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 6. 项目阶段计划表（用于阶段流转管控与阶段维度差异分析）
    CREATE TABLE IF NOT EXISTS project_stages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      stage_order INTEGER NOT NULL,
      stage_name TEXT NOT NULL,
      planned_hours REAL NOT NULL DEFAULT 0,
      hours_ratio REAL NOT NULL DEFAULT 0,
      cost_ratio REAL NOT NULL DEFAULT 0,
      planned_cost REAL NOT NULL DEFAULT 0,
      plan_start_date TEXT DEFAULT '',
      plan_end_date TEXT DEFAULT '',
      distribution_curve TEXT NOT NULL DEFAULT '均布',
      manual_weekly_overrides TEXT NOT NULL DEFAULT '{}',
      manual_hours_locked INTEGER NOT NULL DEFAULT 0,
      entered_at TEXT DEFAULT '',
      completed_at TEXT DEFAULT '',
      owner_name TEXT DEFAULT '',
      deliverable TEXT DEFAULT '',
      stage_status TEXT NOT NULL DEFAULT '未开始',
      UNIQUE(project_id, stage_name)
    );

    -- 7. 项目阶段流转留痕表
    CREATE TABLE IF NOT EXISTS project_stage_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      from_stage TEXT NOT NULL,
      to_stage TEXT NOT NULL,
      operator_name TEXT NOT NULL,
      deliverable_note TEXT DEFAULT '',
      changed_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 8. Core 资源跨业务借用审批单 (A.8)
    CREATE TABLE IF NOT EXISTS borrow_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      approval_code TEXT NOT NULL UNIQUE,
      engineer_id INTEGER NOT NULL REFERENCES engineers(id),
      from_business TEXT NOT NULL,
      to_project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      start_date TEXT NOT NULL,
      expected_return_date TEXT NOT NULL,
      actual_return_date TEXT DEFAULT '',
      assigned_job_role TEXT NOT NULL DEFAULT '机械',
      risk_assessment TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '待批' CHECK (status IN ('待批', '通过', '驳回', '已归还')),
      applicant_name TEXT NOT NULL,
      approver_name TEXT DEFAULT '',
      approval_comment TEXT DEFAULT '',
      approved_at TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 9. 项目组成员表 (A.9 立项即建组)
    CREATE TABLE IF NOT EXISTS project_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_code TEXT NOT NULL UNIQUE,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      engineer_id INTEGER NOT NULL REFERENCES engineers(id),
      member_role TEXT NOT NULL,
      assigned_job_role TEXT NOT NULL,
      exp_level TEXT NOT NULL,
      join_date TEXT NOT NULL,
      exit_date TEXT DEFAULT '',
      member_status TEXT NOT NULL DEFAULT '在组' CHECK (member_status IN ('在组', '已退出')),
      borrow_request_id INTEGER REFERENCES borrow_requests(id),
      demand_id INTEGER DEFAULT NULL REFERENCES project_role_demands(id) ON DELETE SET NULL,
      estimated_hours REAL DEFAULT NULL,
      change_reason TEXT NOT NULL DEFAULT '立项初始建组',
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 10. 项目岗位等级需求表 (指南第四章：一行一岗一等级)
    CREATE TABLE IF NOT EXISTS project_role_demands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      stage_name TEXT DEFAULT '',
      job_role TEXT NOT NULL,
      exp_level TEXT NOT NULL,
      demand_headcount INTEGER NOT NULL DEFAULT 1,
      demand_hours REAL NOT NULL DEFAULT 0,
      series TEXT NOT NULL DEFAULT '',
      is_key_role INTEGER NOT NULL DEFAULT 0,
      plan_start_date TEXT NOT NULL DEFAULT '',
      plan_end_date TEXT NOT NULL DEFAULT '',
      fulfill_status TEXT NOT NULL DEFAULT '待到位',
      plan_onboard_date TEXT DEFAULT '',
      special_requirements TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 11. 浮动工程师自主认领申请表 (开放项目池)
    CREATE TABLE IF NOT EXISTS project_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      engineer_id INTEGER NOT NULL REFERENCES engineers(id),
      apply_job_role TEXT NOT NULL,
      available_hours_per_week REAL NOT NULL DEFAULT 24,
      apply_note TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT '待确认' CHECK (status IN ('待确认', '已通过', '已拒绝')),
      reviewer_name TEXT DEFAULT '',
      review_comment TEXT DEFAULT '',
      reviewed_at TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 12. 周报工额度与加班审批表 (指南第八、九章)
    CREATE TABLE IF NOT EXISTS weekly_quotas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      engineer_id INTEGER NOT NULL REFERENCES engineers(id),
      week_code TEXT NOT NULL,
      duty_start_date TEXT NOT NULL,
      duty_end_date TEXT NOT NULL,
      weekday_hours REAL NOT NULL DEFAULT 40,
      leave_hours REAL NOT NULL DEFAULT 0,
      sat_overtime_hours REAL NOT NULL DEFAULT 0,
      sat_overtime_reason TEXT DEFAULT '',
      sat_overtime_approver TEXT DEFAULT '',
      sat_overtime_status TEXT NOT NULL DEFAULT '未申请' CHECK (sat_overtime_status IN ('未申请', '待批', '已批准', '驳回')),
      sat_project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      sun_overtime_hours REAL NOT NULL DEFAULT 0,
      sun_overtime_reason TEXT DEFAULT '',
      sun_overtime_approver TEXT DEFAULT '',
      sun_overtime_status TEXT NOT NULL DEFAULT '未申请' CHECK (sun_overtime_status IN ('未申请', '待批', '已批准', '驳回')),
      sun_project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      non_project_reserved_hours REAL DEFAULT NULL,
      notes TEXT DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE(engineer_id, week_code)
    );

    -- 13. 周派工记录表 (A.10 + 指南第六章)
    CREATE TABLE IF NOT EXISTS dispatches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dispatch_code TEXT NOT NULL UNIQUE,
      week_code TEXT NOT NULL,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      stage_name TEXT NOT NULL DEFAULT '',
      engineer_id INTEGER NOT NULL REFERENCES engineers(id),
      job_role TEXT NOT NULL,
      headcount INTEGER NOT NULL DEFAULT 1,
      exp_level TEXT NOT NULL,
      dispatch_hours REAL NOT NULL,
      dispatch_type TEXT NOT NULL CHECK (dispatch_type IN ('周计划', '临时增补')),
      date_type TEXT NOT NULL DEFAULT '工作日',
      dispatch_dates TEXT NOT NULL DEFAULT '[]',
      overtime_reason TEXT DEFAULT '',
      overtime_approver TEXT DEFAULT '',
      overtime_approved INTEGER NOT NULL DEFAULT 0,
      plan_start_date TEXT NOT NULL,
      due_date TEXT NOT NULL,
      report_cycle TEXT NOT NULL,
      dispatch_status TEXT NOT NULL DEFAULT '已派工' CHECK (dispatch_status IN ('待确认', '已派工', '超派工待协调', '已完成', '已撤销')),
      coord_status TEXT NOT NULL DEFAULT '无需协调',
      coord_note TEXT DEFAULT '',
      is_auto_settled INTEGER NOT NULL DEFAULT 0,
      revision_flag TEXT NOT NULL DEFAULT '正常' CHECK (revision_flag IN ('正常', '异常修订')),
      revision_reason TEXT DEFAULT '',
      unit_rate REAL NOT NULL DEFAULT 350,
      overtime_multiplier REAL NOT NULL DEFAULT 1.0,
      created_by TEXT NOT NULL DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 14. 维保工单表 (A.6)
    CREATE TABLE IF NOT EXISTS maintenance_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_code TEXT NOT NULL UNIQUE,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      maintenance_type TEXT NOT NULL,
      engineer_id INTEGER NOT NULL REFERENCES engineers(id),
      start_date TEXT NOT NULL,
      end_date TEXT DEFAULT '',
      description TEXT NOT NULL,
      planned_hours REAL NOT NULL DEFAULT 0,
      has_complaint INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT '待处理' CHECK (status IN ('待处理', '完成', '闭环')),
      customer_feedback TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 15. 工时报工单 (A.3 + 指南第七章最新口径：只填小时数，双拦截)
    CREATE TABLE IF NOT EXISTS timesheets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timesheet_code TEXT NOT NULL UNIQUE,
      report_cycle_type TEXT NOT NULL DEFAULT '每日报工',
      week_code TEXT NOT NULL,
      dispatch_id INTEGER REFERENCES dispatches(id),
      engineer_id INTEGER NOT NULL REFERENCES engineers(id),
      project_id INTEGER REFERENCES projects(id),
      stage_name TEXT DEFAULT '',
      work_date TEXT NOT NULL,
      hours REAL NOT NULL CHECK (hours > 0),
      work_category TEXT NOT NULL CHECK (work_category IN ('项目有效工时', '内部支持', '培训', '待派闲置')),
      work_content TEXT NOT NULL,
      is_overtime INTEGER NOT NULL DEFAULT 0,
      maintenance_order_id INTEGER REFERENCES maintenance_orders(id),
      status TEXT NOT NULL DEFAULT '待审' CHECK (status IN ('待审', '初审通过', '通过', '驳回')),
      first_approver_name TEXT DEFAULT '',
      first_approved_at TEXT DEFAULT '',
      second_approver_name TEXT DEFAULT '',
      second_approved_at TEXT DEFAULT '',
      approver_name TEXT DEFAULT '',
      approved_at TEXT DEFAULT '',
      reject_reason TEXT DEFAULT '',
      submitted_by_name TEXT NOT NULL DEFAULT '',
      is_proxy_submit INTEGER NOT NULL DEFAULT 0,
      approval_trigger_reason TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 16. 投诉与设计质量记录表 (A.7 + LOP/DCN 成本核算)
    CREATE TABLE IF NOT EXISTS quality_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_code TEXT NOT NULL UNIQUE,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      engineer_id INTEGER NOT NULL REFERENCES engineers(id),
      record_type TEXT NOT NULL,
      occur_date TEXT NOT NULL,
      category TEXT NOT NULL,
      description TEXT NOT NULL,
      dcn_material_cost REAL NOT NULL DEFAULT 0,
      dcn_labor_cost REAL NOT NULL DEFAULT 0,
      resolution TEXT DEFAULT '',
      is_closed INTEGER NOT NULL DEFAULT 0,
      penalty_points REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 17. 月度考勤快照表 (A.4 + 指南第十章：独立快照、结算锁定、管理员解锁重刷)
    CREATE TABLE IF NOT EXISTS attendance_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_code TEXT NOT NULL UNIQUE,
      engineer_id INTEGER NOT NULL REFERENCES engineers(id),
      month_code TEXT NOT NULL,
      version_no INTEGER NOT NULL DEFAULT 1,
      version_label TEXT NOT NULL DEFAULT '正式版',
      is_latest INTEGER NOT NULL DEFAULT 1,
      should_attend_hours REAL NOT NULL,
      actual_attend_hours REAL NOT NULL,
      leave_hours REAL NOT NULL DEFAULT 0,
      available_cost_hours REAL NOT NULL,
      import_source TEXT NOT NULL DEFAULT '人事考勤导入',
      checker_name TEXT NOT NULL DEFAULT '',
      is_settled INTEGER NOT NULL DEFAULT 0,
      correction_reason TEXT DEFAULT '',
      updated_by TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 18. 工程师月度绩效结算表 (A.5)
    CREATE TABLE IF NOT EXISTS monthly_settlements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      settlement_code TEXT NOT NULL UNIQUE,
      engineer_id INTEGER NOT NULL REFERENCES engineers(id),
      month_code TEXT NOT NULL,
      snapshot_id INTEGER REFERENCES attendance_snapshots(id),
      attendance_available_hours REAL NOT NULL DEFAULT 0,
      effective_project_hours REAL NOT NULL DEFAULT 0,
      internal_training_hours REAL NOT NULL DEFAULT 0,
      idle_hours REAL NOT NULL DEFAULT 0,
      utilization_rate REAL NOT NULL DEFAULT 0,
      standard_rate REAL NOT NULL DEFAULT 0,
      billing_rate REAL NOT NULL DEFAULT 0,
      weighted_effective_hours REAL NOT NULL DEFAULT 0,
      output_value REAL NOT NULL DEFAULT 0,
      weighted_output_value REAL NOT NULL DEFAULT 0,
      labor_cost REAL NOT NULL DEFAULT 0,
      monthly_profit REAL NOT NULL DEFAULT 0,
      project_count INTEGER NOT NULL DEFAULT 0,
      d3_on_time_count INTEGER NOT NULL DEFAULT 0,
      stage_node_on_time_count INTEGER NOT NULL DEFAULT 0,
      stage_node_overdue_count INTEGER NOT NULL DEFAULT 0,
      complaint_count INTEGER NOT NULL DEFAULT 0,
      quality_issue_count INTEGER NOT NULL DEFAULT 0,
      avg_delivery_deviation_days REAL DEFAULT NULL,
      rework_count INTEGER NOT NULL DEFAULT 0,
      core_home_ratio REAL DEFAULT NULL,
      grade TEXT NOT NULL DEFAULT 'B',
      review_comment TEXT DEFAULT '',
      confirmer_name TEXT DEFAULT '',
      is_confirmed INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE(engineer_id, month_code)
    );

    -- 19. 全链路操作审计日志表
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      module TEXT NOT NULL,
      action TEXT NOT NULL,
      target_code TEXT DEFAULT '',
      detail TEXT NOT NULL,
      operator_name TEXT NOT NULL,
      operator_role TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 19b. 全链路异常与业务拦截日志表
    CREATE TABLE IF NOT EXISTS error_event_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL,
      http_status INTEGER NOT NULL,
      http_method TEXT NOT NULL,
      route_path TEXT NOT NULL,
      module TEXT NOT NULL,
      error_message TEXT NOT NULL,
      internal_detail TEXT NOT NULL DEFAULT '',
      request_summary TEXT NOT NULL DEFAULT '',
      operator_id INTEGER DEFAULT NULL,
      operator_username TEXT NOT NULL DEFAULT '',
      operator_name TEXT NOT NULL DEFAULT '未登录/匿名',
      operator_role TEXT NOT NULL DEFAULT '',
      client_ip TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_error_event_logs_created_at ON error_event_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_error_event_logs_module_status ON error_event_logs(module, http_status);

    -- 20. 业务线主数据字典表
    CREATE TABLE IF NOT EXISTS business_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      description TEXT DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 21. 全局默认阶段模板表
    CREATE TABLE IF NOT EXISTS stage_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_category TEXT NOT NULL,
      stage_order INTEGER NOT NULL,
      stage_name TEXT NOT NULL,
      notes TEXT DEFAULT '',
      UNIQUE(project_category, stage_name)
    );

    -- 22. 钉钉开放平台接入配置表（单例 id=1）
    CREATE TABLE IF NOT EXISTS dingtalk_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      app_key TEXT DEFAULT '',
      app_secret TEXT DEFAULT '',
      agent_id TEXT DEFAULT '',
      corp_id TEXT DEFAULT '',
      sync_enabled INTEGER NOT NULL DEFAULT 0,
      last_sync_at TEXT DEFAULT '',
      last_sync_status TEXT DEFAULT '',
      updated_by TEXT DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 23. 钉钉每日考勤原始记录表
    CREATE TABLE IF NOT EXISTS dingtalk_daily_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      engineer_id INTEGER NOT NULL REFERENCES engineers(id) ON DELETE CASCADE,
      month_code TEXT NOT NULL,
      work_date TEXT NOT NULL,
      dingtalk_user_id TEXT DEFAULT '',
      should_attend_hours REAL NOT NULL DEFAULT 8,
      actual_attend_hours REAL NOT NULL DEFAULT 0,
      overtime_hours REAL NOT NULL DEFAULT 0,
      leave_hours REAL NOT NULL DEFAULT 0,
      check_in_time TEXT DEFAULT '',
      check_out_time TEXT DEFAULT '',
      attendance_status TEXT NOT NULL DEFAULT '正常',
      import_source TEXT NOT NULL DEFAULT '钉钉CSV导入',
      updated_by TEXT DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE(engineer_id, work_date)
    );

    -- 24. 钉钉考勤月度人工核实台账
    CREATE TABLE IF NOT EXISTS dingtalk_reconciliations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      engineer_id INTEGER NOT NULL REFERENCES engineers(id) ON DELETE CASCADE,
      month_code TEXT NOT NULL,
      verify_status TEXT NOT NULL DEFAULT '待核对' CHECK (verify_status IN ('待核对', '已核实一致', '异常待跟进')),
      verify_note TEXT DEFAULT '',
      verified_by TEXT DEFAULT '',
      verified_at TEXT DEFAULT '',
      UNIQUE(engineer_id, month_code)
    );
  `);

  // ==================== 1. 结构迁移（必须先于历史数据规范化与去重合并执行） ====================
  // 1.0 唯一性保障：同一工程师同一时刻仅允许 1 个活跃登录账号
  try {
    targetDb.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_active_engineer_unique
       ON users(engineer_id) WHERE engineer_id IS NOT NULL AND is_active = 1`
    );
  } catch {
    // 兼容历史已存在重复活跃绑定，避免阻断启动
  }
  // 1.1 为旧库 dispatches 补充 dispatch_dates 与 is_auto_settled 列并回填
  const dispCols = targetDb.prepare(`PRAGMA table_info(dispatches)`).all() as { name: string }[];
  if (!dispCols.some((c) => c.name === 'dispatch_dates')) {
    targetDb.exec(`ALTER TABLE dispatches ADD COLUMN dispatch_dates TEXT NOT NULL DEFAULT '[]';`);
  }
  if (!dispCols.some((c) => c.name === 'target_utilization')) {
    targetDb.exec(`ALTER TABLE dispatches ADD COLUMN target_utilization REAL DEFAULT NULL;`);
    targetDb.exec(`
      UPDATE dispatches
      SET target_utilization = (
        SELECT lb.target_utilization
        FROM engineers e
        JOIN level_benchmarks lb ON lb.exp_level = e.exp_level
        WHERE e.id = dispatches.engineer_id
      )
      WHERE target_utilization IS NULL;
    `);
  }
  if (!dispCols.some((c) => c.name === 'is_auto_settled')) {
    targetDb.exec(`ALTER TABLE dispatches ADD COLUMN is_auto_settled INTEGER NOT NULL DEFAULT 0;`);
    targetDb.exec(`
      UPDATE dispatches
      SET is_auto_settled = 1
      WHERE dispatch_status = '已完成'
        AND (
          coord_note LIKE '项目中止自动收口%'
          OR coord_note LIKE '成员退组自动收口%'
          OR coord_note LIKE 'Core借用归还自动收口%'
          OR coord_note LIKE '自动收口工时随报工%'
        );
    `);
  }

  // 1.2 将旧库 users 表 CHECK 约束与角色 'finance' 迁移为 'hr'
  const usersSqlRow = targetDb
    .prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='users'`)
    .get() as { sql?: string } | undefined;
  if (usersSqlRow?.sql && usersSqlRow.sql.includes("'finance'")) {
    targetDb.exec(`PRAGMA foreign_keys = OFF;`);
    targetDb.exec(`BEGIN TRANSACTION;`);
    try {
      targetDb.exec(`
        CREATE TABLE users_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          display_name TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('admin', 'dispatcher', 'pm', 'engineer', 'hr')),
          engineer_id INTEGER REFERENCES engineers(id) ON DELETE SET NULL,
          department TEXT DEFAULT '',
          is_active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
      `);
      const hasHrUsername = targetDb
        .prepare(`SELECT id FROM users WHERE username = 'hr'`)
        .get();
      targetDb.exec(`
        INSERT INTO users_new (id, username, password_hash, display_name, role, engineer_id, department, is_active, created_at)
        SELECT
          id,
          CASE WHEN ${hasHrUsername ? '0' : '1'} = 1 AND username = 'finance' THEN 'hr' ELSE username END,
          password_hash,
          CASE WHEN display_name = '财务核算·李会计' THEN 'HR·人事绩效' ELSE display_name END,
          CASE WHEN role = 'finance' THEN 'hr' ELSE role END,
          engineer_id,
          CASE WHEN department = '财务与绩效部' THEN '人力资源部' ELSE department END,
          is_active,
          created_at
        FROM users;
      `);
      targetDb.exec(`DROP TABLE users;`);
      targetDb.exec(`ALTER TABLE users_new RENAME TO users;`);
      targetDb.exec(`UPDATE audit_logs SET operator_role = 'hr' WHERE operator_role = 'finance';`);
      targetDb.exec(`COMMIT;`);
    } catch (err) {
      targetDb.exec(`ROLLBACK;`);
      throw err;
    } finally {
      targetDb.exec(`PRAGMA foreign_keys = ON;`);
    }
  }

  // 1.3 为旧库 users 补充 token_version 列（用于改密/重置密码后失效旧 JWT）
  const userCols = targetDb.prepare(`PRAGMA table_info(users)`).all() as { name: string }[];
  if (!userCols.some((c) => c.name === 'token_version')) {
    targetDb.exec(`ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1;`);
  }
  if (!userCols.some((c) => c.name === 'wecom_userid')) {
    targetDb.exec(`ALTER TABLE users ADD COLUMN wecom_userid TEXT DEFAULT NULL;`);
  }
  if (!userCols.some((c) => c.name === 'wecom_bound_at')) {
    targetDb.exec(`ALTER TABLE users ADD COLUMN wecom_bound_at TEXT DEFAULT '';`);
  }
  if (!userCols.some((c) => c.name === 'wecom_dept_ids')) {
    targetDb.exec(`ALTER TABLE users ADD COLUMN wecom_dept_ids TEXT DEFAULT '[]';`);
  }

  // 1.3b 为旧库 projects 补充 is_presales、promoted_at、cycle_tag 与 importance_tag 列
  const projCols = targetDb.prepare(`PRAGMA table_info(projects)`).all() as { name: string }[];
  if (!projCols.some((c) => c.name === 'is_presales')) {
    targetDb.exec(`ALTER TABLE projects ADD COLUMN is_presales INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!projCols.some((c) => c.name === 'promoted_at')) {
    targetDb.exec(`ALTER TABLE projects ADD COLUMN promoted_at TEXT NOT NULL DEFAULT '';`);
  }
  if (!projCols.some((c) => c.name === 'cycle_tag')) {
    targetDb.exec(`ALTER TABLE projects ADD COLUMN cycle_tag TEXT NOT NULL DEFAULT '标准';`);
  }
  if (!projCols.some((c) => c.name === 'importance_tag')) {
    targetDb.exec(`ALTER TABLE projects ADD COLUMN importance_tag TEXT NOT NULL DEFAULT '标准';`);
  }
  if (!projCols.some((c) => c.name === 'customer_name')) {
    targetDb.exec(`ALTER TABLE projects ADD COLUMN customer_name TEXT NOT NULL DEFAULT '';`);
  }
  if (!projCols.some((c) => c.name === 'department_name')) {
    targetDb.exec(`ALTER TABLE projects ADD COLUMN department_name TEXT NOT NULL DEFAULT '';`);
  }
  if (!projCols.some((c) => c.name === 'product_name')) {
    targetDb.exec(`ALTER TABLE projects ADD COLUMN product_name TEXT NOT NULL DEFAULT '';`);
  }
  if (!projCols.some((c) => c.name === 'bd_name')) {
    targetDb.exec(`ALTER TABLE projects ADD COLUMN bd_name TEXT NOT NULL DEFAULT '';`);
  }
  if (!projCols.some((c) => c.name === 'bu_name')) {
    targetDb.exec(`ALTER TABLE projects ADD COLUMN bu_name TEXT NOT NULL DEFAULT '';`);
  }

  // 1.3c 为旧库 project_stages 补充 distribution_curve 与 manual_weekly_overrides 列
  const stageCols = targetDb.prepare(`PRAGMA table_info(project_stages)`).all() as { name: string }[];
  if (!stageCols.some((c) => c.name === 'distribution_curve')) {
    targetDb.exec(`ALTER TABLE project_stages ADD COLUMN distribution_curve TEXT NOT NULL DEFAULT '均布';`);
  }
  if (!stageCols.some((c) => c.name === 'manual_weekly_overrides')) {
    targetDb.exec(`ALTER TABLE project_stages ADD COLUMN manual_weekly_overrides TEXT NOT NULL DEFAULT '{}';`);
  }
  if (!stageCols.some((c) => c.name === 'manual_hours_locked')) {
    targetDb.exec(`ALTER TABLE project_stages ADD COLUMN manual_hours_locked INTEGER NOT NULL DEFAULT 0;`);
    targetDb.exec(`UPDATE project_stages SET manual_hours_locked = 1 WHERE planned_hours > 0 OR planned_cost > 0;`);
  }
  // 1.3c-fix 幂等修复旧库或 v2.6.0~v2.6.3 通过 POST /projects 直接填报模式创建的未锁定阶段预算
  const unlockedStageProjects = targetDb
    .prepare(
      `SELECT project_id
       FROM project_stages
       GROUP BY project_id
       HAVING MAX(COALESCE(manual_hours_locked, 0)) = 0
          AND (SUM(COALESCE(planned_hours, 0)) > 0 OR SUM(COALESCE(planned_cost, 0)) > 0)`
    )
    .all() as { project_id: number }[];
  if (unlockedStageProjects.length > 0) {
    const sumDemandStmt = targetDb.prepare(
      `SELECT COALESCE(SUM(demand_hours), 0) as total_h FROM project_role_demands WHERE project_id = ?`
    );
    const stageListStmt = targetDb.prepare(
      `SELECT stage_name, planned_hours, hours_ratio FROM project_stages WHERE project_id = ?`
    );
    const explicitStageDemStmt = targetDb.prepare(
      `SELECT COUNT(*) as c FROM project_role_demands WHERE project_id = ? AND stage_name = ?`
    );
    const lockStagesStmt = targetDb.prepare(
      `UPDATE project_stages SET manual_hours_locked = 1 WHERE project_id = ? AND (planned_hours > 0 OR planned_cost > 0)`
    );
    for (const row of unlockedStageProjects) {
      const pid = Number(row.project_id);
      const stagesForProj = stageListStmt.all(pid) as {
        stage_name: string;
        planned_hours: number;
        hours_ratio: number;
      }[];
      const sumStageH = stagesForProj.reduce((s, st) => s + Number(st.planned_hours || 0), 0);
      const sumDemandH = Number((sumDemandStmt.get(pid) as { total_h: number } | undefined)?.total_h || 0);
      const hasZeroRatioManualStage = stagesForProj.some((st) => {
        if (Number(st.planned_hours || 0) <= 0 || Number(st.hours_ratio || 0) !== 0) return false;
        const explicitCnt = Number(
          (explicitStageDemStmt.get(pid, st.stage_name) as { c: number } | undefined)?.c || 0
        );
        return explicitCnt === 0;
      });
      if (sumDemandH === 0 || Math.abs(sumStageH - sumDemandH) > 0.5 || hasZeroRatioManualStage) {
        lockStagesStmt.run(pid);
      }
    }
  }

  // 1.3d 为旧库 project_role_demands 补充 series、is_key_role、plan_start_date、plan_end_date 并自动回填
  const demandCols = targetDb.prepare(`PRAGMA table_info(project_role_demands)`).all() as { name: string }[];
  if (!demandCols.some((c) => c.name === 'series')) {
    targetDb.exec(`ALTER TABLE project_role_demands ADD COLUMN series TEXT NOT NULL DEFAULT '';`);
  }
  if (!demandCols.some((c) => c.name === 'is_key_role')) {
    targetDb.exec(`ALTER TABLE project_role_demands ADD COLUMN is_key_role INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!demandCols.some((c) => c.name === 'plan_start_date')) {
    targetDb.exec(`ALTER TABLE project_role_demands ADD COLUMN plan_start_date TEXT NOT NULL DEFAULT '';`);
  }
  if (!demandCols.some((c) => c.name === 'plan_end_date')) {
    targetDb.exec(`ALTER TABLE project_role_demands ADD COLUMN plan_end_date TEXT NOT NULL DEFAULT '';`);
  }

  const unmappedDemands = targetDb
    .prepare(`SELECT id, job_role, exp_level FROM project_role_demands WHERE series = ''`)
    .all() as { id: number; job_role: string; exp_level: string }[];
  if (unmappedDemands.length > 0) {
    const updDemStmt = targetDb.prepare(
      `UPDATE project_role_demands SET series = ?, is_key_role = ? WHERE id = ?`
    );
    for (const d of unmappedDemands) {
      updDemStmt.run(
        getRoleSeries(d.job_role),
        isDefaultKeyRole(d.job_role, d.exp_level) ? 1 : 0,
        d.id
      );
    }
  }

  targetDb.exec(`
    CREATE TABLE IF NOT EXISTS future_supply_adjustments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope_type TEXT NOT NULL CHECK (scope_type IN ('week_person', 'month_role')),
      period_key TEXT NOT NULL,
      change_type TEXT NOT NULL CHECK (change_type IN ('请假', '调出', '新入职', '增员', '减员')),
      engineer_id INTEGER DEFAULT NULL REFERENCES engineers(id) ON DELETE CASCADE,
      person_name TEXT NOT NULL DEFAULT '',
      job_role TEXT NOT NULL,
      exp_level TEXT NOT NULL DEFAULT '工程师',
      series TEXT NOT NULL,
      is_key_role INTEGER NOT NULL DEFAULT 0,
      delta_headcount REAL NOT NULL DEFAULT 0,
      delta_base_hours REAL NOT NULL DEFAULT 0,
      notes TEXT NOT NULL DEFAULT '',
      operator_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_future_supply_scope_period
      ON future_supply_adjustments(scope_type, period_key);

    CREATE TABLE IF NOT EXISTS ai_llm_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      api_base_url TEXT NOT NULL DEFAULT 'https://api.deepseek.com/v1',
      api_key TEXT NOT NULL DEFAULT '',
      model_name TEXT NOT NULL DEFAULT 'deepseek-chat',
      timeout_ms INTEGER NOT NULL DEFAULT 15000,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
    INSERT OR IGNORE INTO ai_llm_config (id, enabled) VALUES (1, 0);

    CREATE TABLE IF NOT EXISTS master_plan_scenarios (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scenario_code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      source_type TEXT NOT NULL DEFAULT 'AI建议' CHECK (source_type IN ('AI建议', '手工拖拽', '混合模拟')),
      status TEXT NOT NULL DEFAULT '草稿' CHECK (status IN ('草稿', '已回写', '部分回写', '已作废')),
      params_json TEXT NOT NULL DEFAULT '{}',
      items_json TEXT NOT NULL DEFAULT '[]',
      project_status_changes_json TEXT NOT NULL DEFAULT '[]',
      before_sum_abs_gap_rate REAL NOT NULL DEFAULT 0,
      after_sum_abs_gap_rate REAL NOT NULL DEFAULT 0,
      before_tight_weeks INTEGER NOT NULL DEFAULT 0,
      after_tight_weeks INTEGER NOT NULL DEFAULT 0,
      before_ot_hours REAL NOT NULL DEFAULT 0,
      after_ot_hours REAL NOT NULL DEFAULT 0,
      before_hard_gap_hours REAL NOT NULL DEFAULT 0,
      after_hard_gap_hours REAL NOT NULL DEFAULT 0,
      explanation TEXT NOT NULL DEFAULT '',
      supplementary_json TEXT NOT NULL DEFAULT '[]',
      created_by TEXT NOT NULL DEFAULT '',
      created_by_user_id INTEGER DEFAULT NULL,
      created_role TEXT NOT NULL DEFAULT '',
      applied_by TEXT NOT NULL DEFAULT '',
      applied_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS master_plan_adjustments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      adjustment_code TEXT NOT NULL UNIQUE,
      scenario_id INTEGER DEFAULT NULL REFERENCES master_plan_scenarios(id) ON DELETE SET NULL,
      scenario_code TEXT NOT NULL DEFAULT '',
      source_type TEXT NOT NULL CHECK (source_type IN ('AI建议', '手工拖拽', '混合模拟')),
      source_ref TEXT NOT NULL DEFAULT '',
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      project_code TEXT NOT NULL,
      project_name TEXT NOT NULL,
      stage_id INTEGER NOT NULL,
      stage_name TEXT NOT NULL,
      before_start_date TEXT NOT NULL,
      before_end_date TEXT NOT NULL,
      after_start_date TEXT NOT NULL,
      after_end_date TEXT NOT NULL,
      delta_weeks INTEGER NOT NULL DEFAULT 0,
      change_type TEXT NOT NULL DEFAULT '阶段排期',
      before_status TEXT NOT NULL DEFAULT '',
      after_status TEXT NOT NULL DEFAULT '',
      decision TEXT NOT NULL CHECK (decision IN ('采纳', '驳回', '修改后采纳')),
      reason TEXT NOT NULL DEFAULT '',
      before_gap_metric REAL NOT NULL DEFAULT 0,
      after_gap_metric REAL NOT NULL DEFAULT 0,
      operator_name TEXT NOT NULL,
      operator_role TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_mp_adjustments_project ON master_plan_adjustments(project_id, applied_at);
  `);

  const scnCols = targetDb.prepare(`PRAGMA table_info(master_plan_scenarios)`).all() as { name: string }[];
  if (!scnCols.some((c) => c.name === 'project_status_changes_json')) {
    targetDb.exec(`ALTER TABLE master_plan_scenarios ADD COLUMN project_status_changes_json TEXT NOT NULL DEFAULT '[]';`);
  }
  if (!scnCols.some((c) => c.name === 'created_by_user_id')) {
    targetDb.exec(`ALTER TABLE master_plan_scenarios ADD COLUMN created_by_user_id INTEGER DEFAULT NULL;`);
  }
  const adjCols = targetDb.prepare(`PRAGMA table_info(master_plan_adjustments)`).all() as { name: string }[];
  if (!adjCols.some((c) => c.name === 'change_type')) {
    targetDb.exec(`ALTER TABLE master_plan_adjustments ADD COLUMN change_type TEXT NOT NULL DEFAULT '阶段排期';`);
  }
  if (!adjCols.some((c) => c.name === 'before_status')) {
    targetDb.exec(`ALTER TABLE master_plan_adjustments ADD COLUMN before_status TEXT NOT NULL DEFAULT '';`);
  }
  if (!adjCols.some((c) => c.name === 'after_status')) {
    targetDb.exec(`ALTER TABLE master_plan_adjustments ADD COLUMN after_status TEXT NOT NULL DEFAULT '';`);
  }
  const scnTableSql = (
    targetDb
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'master_plan_scenarios'`)
      .get() as { sql?: string } | undefined
  )?.sql;
  if (scnTableSql && !scnTableSql.includes('混合模拟')) {
    targetDb.exec('PRAGMA foreign_keys = OFF;');
    targetDb.exec('BEGIN;');
    try {
      targetDb.exec(`
        CREATE TABLE master_plan_scenarios_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scenario_code TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          source_type TEXT NOT NULL DEFAULT 'AI建议' CHECK (source_type IN ('AI建议', '手工拖拽', '混合模拟')),
          status TEXT NOT NULL DEFAULT '草稿' CHECK (status IN ('草稿', '已回写', '部分回写', '已作废')),
          params_json TEXT NOT NULL DEFAULT '{}',
          items_json TEXT NOT NULL DEFAULT '[]',
          project_status_changes_json TEXT NOT NULL DEFAULT '[]',
          before_sum_abs_gap_rate REAL NOT NULL DEFAULT 0,
          after_sum_abs_gap_rate REAL NOT NULL DEFAULT 0,
          before_tight_weeks INTEGER NOT NULL DEFAULT 0,
          after_tight_weeks INTEGER NOT NULL DEFAULT 0,
          before_ot_hours REAL NOT NULL DEFAULT 0,
          after_ot_hours REAL NOT NULL DEFAULT 0,
          before_hard_gap_hours REAL NOT NULL DEFAULT 0,
          after_hard_gap_hours REAL NOT NULL DEFAULT 0,
          explanation TEXT NOT NULL DEFAULT '',
          supplementary_json TEXT NOT NULL DEFAULT '[]',
          created_by TEXT NOT NULL DEFAULT '',
          created_role TEXT NOT NULL DEFAULT '',
          created_by_user_id INTEGER DEFAULT NULL,
          applied_by TEXT NOT NULL DEFAULT '',
          applied_at TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        INSERT INTO master_plan_scenarios_new (
          id, scenario_code, name, source_type, status, params_json, items_json,
          project_status_changes_json, before_sum_abs_gap_rate, after_sum_abs_gap_rate,
          before_tight_weeks, after_tight_weeks, before_ot_hours, after_ot_hours,
          before_hard_gap_hours, after_hard_gap_hours, explanation, supplementary_json,
          created_by, created_role, created_by_user_id, applied_by, applied_at, created_at, updated_at
        )
        SELECT
          id, scenario_code, name, source_type, status, params_json, items_json,
          project_status_changes_json, before_sum_abs_gap_rate, after_sum_abs_gap_rate,
          before_tight_weeks, after_tight_weeks, before_ot_hours, after_ot_hours,
          before_hard_gap_hours, after_hard_gap_hours, explanation, supplementary_json,
          created_by, created_role, created_by_user_id, applied_by, applied_at, created_at, updated_at
        FROM master_plan_scenarios;
        DROP TABLE master_plan_scenarios;
        ALTER TABLE master_plan_scenarios_new RENAME TO master_plan_scenarios;
      `);
      targetDb.exec('COMMIT;');
    } catch (err) {
      try {
        targetDb.exec('ROLLBACK;');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      targetDb.exec('PRAGMA foreign_keys = ON;');
    }
  }
  const adjTableSql = (
    targetDb
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'master_plan_adjustments'`)
      .get() as { sql?: string } | undefined
  )?.sql;
  if (adjTableSql && !adjTableSql.includes('混合模拟')) {
    targetDb.exec('PRAGMA foreign_keys = OFF;');
    targetDb.exec('BEGIN;');
    try {
      targetDb.exec(`
        CREATE TABLE master_plan_adjustments_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          adjustment_code TEXT NOT NULL UNIQUE,
          scenario_id INTEGER DEFAULT NULL REFERENCES master_plan_scenarios(id) ON DELETE SET NULL,
          scenario_code TEXT NOT NULL DEFAULT '',
          source_type TEXT NOT NULL CHECK (source_type IN ('AI建议', '手工拖拽', '混合模拟')),
          source_ref TEXT NOT NULL DEFAULT '',
          project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          project_code TEXT NOT NULL,
          project_name TEXT NOT NULL,
          stage_id INTEGER NOT NULL,
          stage_name TEXT NOT NULL,
          before_start_date TEXT NOT NULL,
          before_end_date TEXT NOT NULL,
          after_start_date TEXT NOT NULL,
          after_end_date TEXT NOT NULL,
          delta_weeks INTEGER NOT NULL DEFAULT 0,
          change_type TEXT NOT NULL DEFAULT '阶段排期',
          before_status TEXT NOT NULL DEFAULT '',
          after_status TEXT NOT NULL DEFAULT '',
          decision TEXT NOT NULL CHECK (decision IN ('采纳', '驳回', '修改后采纳')),
          reason TEXT NOT NULL DEFAULT '',
          before_gap_metric REAL NOT NULL DEFAULT 0,
          after_gap_metric REAL NOT NULL DEFAULT 0,
          operator_name TEXT NOT NULL,
          operator_role TEXT NOT NULL,
          applied_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        INSERT INTO master_plan_adjustments_new (
          id, adjustment_code, scenario_id, scenario_code, source_type, source_ref,
          project_id, project_code, project_name, stage_id, stage_name,
          before_start_date, before_end_date, after_start_date, after_end_date,
          delta_weeks, change_type, before_status, after_status,
          decision, reason, before_gap_metric, after_gap_metric,
          operator_name, operator_role, applied_at
        )
        SELECT
          id, adjustment_code, scenario_id, scenario_code, source_type, source_ref,
          project_id, project_code, project_name, stage_id, stage_name,
          before_start_date, before_end_date, after_start_date, after_end_date,
          delta_weeks, change_type, before_status, after_status,
          decision, reason, before_gap_metric, after_gap_metric,
          operator_name, operator_role, applied_at
        FROM master_plan_adjustments;
        DROP TABLE master_plan_adjustments;
        ALTER TABLE master_plan_adjustments_new RENAME TO master_plan_adjustments;
        CREATE INDEX IF NOT EXISTS idx_mp_adjustments_project ON master_plan_adjustments(project_id, applied_at);
      `);
      targetDb.exec('COMMIT;');
    } catch (err) {
      try {
        targetDb.exec('ROLLBACK;');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      targetDb.exec('PRAGMA foreign_keys = ON;');
    }
  }

  targetDb.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wecom_userid
    ON users(LOWER(wecom_userid))
    WHERE wecom_userid IS NOT NULL AND wecom_userid != '';

    CREATE TABLE IF NOT EXISTS wecom_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      corp_id TEXT NOT NULL DEFAULT '',
      agent_id TEXT NOT NULL DEFAULT '',
      app_secret TEXT NOT NULL DEFAULT '',
      base_url TEXT NOT NULL DEFAULT 'https://dispatch.colibri.com.cn:15081',
      verify_filename TEXT NOT NULL DEFAULT '',
      verify_content TEXT NOT NULL DEFAULT '',
      sync_dept_ids TEXT NOT NULL DEFAULT '[]',
      notify_enabled INTEGER NOT NULL DEFAULT 1,
      remind_friday_enabled INTEGER NOT NULL DEFAULT 1,
      remind_friday_hour INTEGER NOT NULL DEFAULT 16,
      remind_monthend_enabled INTEGER NOT NULL DEFAULT 1,
      remind_monthend_hour INTEGER NOT NULL DEFAULT 10,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS wecom_notify_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL,
      biz_key TEXT NOT NULL DEFAULT '',
      receiver_user_id INTEGER DEFAULT NULL,
      receiver_name TEXT DEFAULT '',
      wecom_userid TEXT DEFAULT '',
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '成功',
      error_msg TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE INDEX IF NOT EXISTS idx_wecom_notify_dedup
    ON wecom_notify_logs(event_type, biz_key, receiver_user_id);

    CREATE TABLE IF NOT EXISTS wecom_departments (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      parent_id INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 28. 工程师自定义技能标签组与标签库（零默认预置，由 HR/管理员按需自由创建）
    CREATE TABLE IF NOT EXISTS engineer_tag_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS engineer_tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER DEFAULT NULL REFERENCES engineer_tag_groups(id) ON DELETE CASCADE,
      category TEXT NOT NULL,
      name TEXT NOT NULL UNIQUE,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 29. 全员 AI 智能助手会话与消息留痕
    CREATE TABLE IF NOT EXISTS ai_chat_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      username TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '新对话',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_ai_sessions_user_time ON ai_chat_sessions(user_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS ai_chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES ai_chat_sessions(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      role_sender TEXT NOT NULL CHECK(role_sender IN ('user', 'assistant')),
      content TEXT NOT NULL,
      page_tab TEXT NOT NULL DEFAULT '',
      source_mode TEXT NOT NULL DEFAULT 'local_fallback',
      tools_used_json TEXT NOT NULL DEFAULT '[]',
      citations_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_ai_messages_session ON ai_chat_messages(session_id, id ASC);
    CREATE INDEX IF NOT EXISTS idx_ai_messages_created ON ai_chat_messages(created_at DESC);
  `);
  targetDb.prepare(`INSERT OR IGNORE INTO wecom_config (id) VALUES (1)`).run();

  const engTagCols = targetDb.prepare(`PRAGMA table_info(engineer_tags)`).all() as { name: string }[];
  if (!engTagCols.some((c) => c.name === 'group_id')) {
    targetDb.exec(
      `ALTER TABLE engineer_tags ADD COLUMN group_id INTEGER DEFAULT NULL REFERENCES engineer_tag_groups(id) ON DELETE CASCADE;`
    );
  }
  const orphanTagCats = targetDb
    .prepare(`SELECT DISTINCT category FROM engineer_tags WHERE group_id IS NULL AND TRIM(category) != ''`)
    .all() as { category: string }[];
  if (orphanTagCats.length > 0) {
    const insGrp = targetDb.prepare(
      `INSERT OR IGNORE INTO engineer_tag_groups (name, sort_order) VALUES (?, COALESCE((SELECT MAX(sort_order) FROM engineer_tag_groups), 0) + 1)`
    );
    const getGrp = targetDb.prepare(`SELECT id FROM engineer_tag_groups WHERE LOWER(name) = LOWER(?)`);
    const linkTag = targetDb.prepare(`UPDATE engineer_tags SET group_id = ? WHERE group_id IS NULL AND category = ?`);
    for (const oc of orphanTagCats) {
      const cat = String(oc.category || '').trim();
      if (!cat) continue;
      insGrp.run(cat);
      const grp = getGrp.get(cat) as { id: number } | undefined;
      if (grp) linkTag.run(grp.id, oc.category);
    }
  }
  targetDb
    .prepare(
      `UPDATE wecom_config SET base_url = 'https://dispatch.colibri.com.cn:15081'
       WHERE base_url = 'http://dispatch.colibri.com.cn:15081'`
    )
    .run();

  // 1.3b 为 engineers 补充 is_active 列，并与已停用账号保持同步
  const engCols = targetDb.prepare(`PRAGMA table_info(engineers)`).all() as { name: string }[];
  if (!engCols.some((c) => c.name === 'is_active')) {
    targetDb.exec(`ALTER TABLE engineers ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1;`);
    targetDb.exec(`
      UPDATE engineers
      SET is_active = 0
      WHERE id IN (
        SELECT engineer_id FROM users WHERE engineer_id IS NOT NULL AND is_active = 0
      );
    `);
  }

  // 1.4 为旧库 weekly_quotas 补充 sat_project_id / sun_project_id / non_project_reserved_hours 列
  const wqCols = targetDb.prepare(`PRAGMA table_info(weekly_quotas)`).all() as { name: string }[];
  if (!wqCols.some((c) => c.name === 'sat_project_id')) {
    targetDb.exec(`ALTER TABLE weekly_quotas ADD COLUMN sat_project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL;`);
  }
  if (!wqCols.some((c) => c.name === 'sun_project_id')) {
    targetDb.exec(`ALTER TABLE weekly_quotas ADD COLUMN sun_project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL;`);
  }
  if (!wqCols.some((c) => c.name === 'non_project_reserved_hours')) {
    targetDb.exec(`ALTER TABLE weekly_quotas ADD COLUMN non_project_reserved_hours REAL DEFAULT NULL;`);
  }

  // 1.5 为旧库 timesheets 补充 approval_trigger_reason 列，并将历史 '初审通过' 归为 '待审'
  const tsCols = targetDb.prepare(`PRAGMA table_info(timesheets)`).all() as { name: string }[];
  if (!tsCols.some((c) => c.name === 'approval_trigger_reason')) {
    targetDb.exec(`ALTER TABLE timesheets ADD COLUMN approval_trigger_reason TEXT DEFAULT '';`);
  }
  targetDb.exec(`UPDATE timesheets SET status = '待审' WHERE status = '初审通过';`);

  // 1.5b 为旧库 project_stages 补充阶段节点工时占比、成本占比与阶段预算成本列
  const psCols = targetDb.prepare(`PRAGMA table_info(project_stages)`).all() as { name: string }[];
  if (!psCols.some((c) => c.name === 'hours_ratio')) {
    targetDb.exec(`ALTER TABLE project_stages ADD COLUMN hours_ratio REAL NOT NULL DEFAULT 0;`);
  }
  if (!psCols.some((c) => c.name === 'cost_ratio')) {
    targetDb.exec(`ALTER TABLE project_stages ADD COLUMN cost_ratio REAL NOT NULL DEFAULT 0;`);
  }
  if (!psCols.some((c) => c.name === 'planned_cost')) {
    targetDb.exec(`ALTER TABLE project_stages ADD COLUMN planned_cost REAL NOT NULL DEFAULT 0;`);
  }

  // 1.6 仅在 template_sets 为空时写入默认 A/B/C 三套，避免已删除的默认模板重启复活；同步补充 role_templates 中的自定义系列
  const tplSetCnt = (
    targetDb.prepare(`SELECT COUNT(*) as cnt FROM template_sets`).get() as { cnt: number }
  ).cnt;
  const insTplSet = targetDb.prepare(
    `INSERT OR IGNORE INTO template_sets (name, description, default_project_category, sort_order) VALUES (?, ?, ?, ?)`
  );
  if (tplSetCnt === 0) {
    insTplSet.run('A类-全新研发', '全新非标/核心技术研发项目标准包', '技术研发类', 1);
    insTplSet.run('B类-部分研发', '基于既有平台局部改造研发标准包', '产品设计类', 2);
    insTplSet.run('C类-复制类', '成熟机型复制交付与现场调试标准包', '产品设计类', 3);
  }
  const existingCats = targetDb
    .prepare(`SELECT DISTINCT template_category FROM role_templates`)
    .all() as { template_category: string }[];
  existingCats.forEach((row, idx) => {
    if (row.template_category) {
      insTplSet.run(row.template_category, '自定义岗位模板', '技术研发类', 10 + idx);
    }
  });

  // 1.7 为旧库 project_members 补充 demand_id / estimated_hours 列
  const pmCols = targetDb.prepare(`PRAGMA table_info(project_members)`).all() as { name: string }[];
  if (!pmCols.some((c) => c.name === 'demand_id')) {
    targetDb.exec(
      `ALTER TABLE project_members ADD COLUMN demand_id INTEGER DEFAULT NULL REFERENCES project_role_demands(id) ON DELETE SET NULL;`
    );
  }
  if (!pmCols.some((c) => c.name === 'estimated_hours')) {
    targetDb.exec(`ALTER TABLE project_members ADD COLUMN estimated_hours REAL DEFAULT NULL;`);
  }

  // 1.7c 为旧库 monthly_settlements 补充阶段节点准时/逾期考核列
  const msCols = targetDb.prepare(`PRAGMA table_info(monthly_settlements)`).all() as { name: string }[];
  if (!msCols.some((c) => c.name === 'stage_node_on_time_count')) {
    targetDb.exec(`ALTER TABLE monthly_settlements ADD COLUMN stage_node_on_time_count INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!msCols.some((c) => c.name === 'stage_node_overdue_count')) {
    targetDb.exec(`ALTER TABLE monthly_settlements ADD COLUMN stage_node_overdue_count INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!msCols.some((c) => c.name === 'billing_rate')) {
    targetDb.exec(`ALTER TABLE monthly_settlements ADD COLUMN billing_rate REAL NOT NULL DEFAULT 0;`);
  }
  if (!msCols.some((c) => c.name === 'weighted_effective_hours')) {
    targetDb.exec(`ALTER TABLE monthly_settlements ADD COLUMN weighted_effective_hours REAL NOT NULL DEFAULT 0;`);
  }

  // 1.7b 平滑升级经验等级（职级）字典：初级->助理工程师、中级->工程师、高级->高级工程师、专家->资深工程师
  const levelPairs: [string, string][] = [
    ['初级', '助理工程师'],
    ['中级', '工程师'],
    ['高级', '高级工程师'],
    ['专家', '资深工程师'],
  ];
  for (const [oldLvl, newLvl] of levelPairs) {
    const hasOld = targetDb.prepare(`SELECT 1 FROM level_benchmarks WHERE exp_level = ?`).get(oldLvl);
    if (hasOld) {
      const hasNew = targetDb.prepare(`SELECT 1 FROM level_benchmarks WHERE exp_level = ?`).get(newLvl);
      if (hasNew) {
        targetDb.prepare(`DELETE FROM level_benchmarks WHERE exp_level = ?`).run(oldLvl);
      } else {
        targetDb.prepare(`UPDATE level_benchmarks SET exp_level = ? WHERE exp_level = ?`).run(newLvl, oldLvl);
      }
    }
  }
  const updateLevelTables = [
    ['engineers', 'exp_level'],
    ['role_templates', 'exp_level'],
    ['projects', 'overview_level'],
    ['project_members', 'exp_level'],
    ['project_role_demands', 'exp_level'],
    ['dispatches', 'exp_level'],
  ];
  for (const [tbl, col] of updateLevelTables) {
    for (const [oldLvl, newLvl] of levelPairs) {
      targetDb.prepare(`UPDATE ${tbl} SET ${col} = ? WHERE ${col} = ?`).run(newLvl, oldLvl);
    }
  }

  // 1.8 平滑扁平化迁移：将旧库中按阶段拆分的 role_templates 合并为项目级（同模板+岗位+职级：人数取MAX、工时取SUM）
  const unflatRow = targetDb
    .prepare(
      `SELECT 1 FROM role_templates
       WHERE stage_name != '全周期'
       UNION ALL
       SELECT 1 FROM (
         SELECT template_category, job_role, exp_level, COUNT(*) as cnt
         FROM role_templates
         GROUP BY template_category, job_role, exp_level
         HAVING cnt > 1
       ) LIMIT 1`
    )
    .get();
  if (unflatRow) {
    targetDb.exec('BEGIN');
    try {
      const mergedRows = targetDb
        .prepare(
          `SELECT template_category,
                  MIN(project_category) as project_category,
                  job_role,
                  exp_level,
                  MAX(standard_headcount) as standard_headcount,
                  SUM(standard_hours) as standard_hours,
                  MIN(notes) as notes
           FROM role_templates
           GROUP BY template_category, job_role, exp_level
           ORDER BY MIN(id) ASC`
        )
        .all() as {
          template_category: string;
          project_category: string;
          job_role: string;
          exp_level: string;
          standard_headcount: number;
          standard_hours: number;
          notes: string;
        }[];
      targetDb.exec(`DELETE FROM role_templates`);
      const insFlat = targetDb.prepare(
        `INSERT INTO role_templates
          (template_category, project_category, stage_name, job_role, exp_level, standard_headcount, standard_hours, notes)
         VALUES (?, ?, '全周期', ?, ?, ?, ?, ?)`
      );
      for (const mr of mergedRows) {
        insFlat.run(
          mr.template_category,
          mr.project_category || '技术研发类',
          mr.job_role,
          mr.exp_level,
          mr.standard_headcount,
          mr.standard_hours,
          mr.notes || ''
        );
      }
      targetDb.exec('COMMIT');
    } catch (err) {
      targetDb.exec('ROLLBACK');
      throw err;
    }
  }

  targetDb.prepare(`INSERT OR IGNORE INTO dingtalk_config (id) VALUES (1)`).run();

  // ==================== 2. 历史数据平滑规范化与无损去重合并 ====================
  targetDb.exec(`
    UPDATE dispatches
    SET week_code = UPPER(TRIM(week_code)),
        report_cycle = UPPER(TRIM(report_cycle)),
        plan_start_date = TRIM(plan_start_date),
        due_date = TRIM(due_date)
    WHERE week_code != UPPER(TRIM(week_code))
       OR report_cycle != UPPER(TRIM(report_cycle))
       OR plan_start_date != TRIM(plan_start_date)
       OR due_date != TRIM(due_date);

    UPDATE timesheets
    SET work_date = TRIM(work_date),
        week_code = UPPER(TRIM(week_code))
    WHERE work_date != TRIM(work_date)
       OR week_code != UPPER(TRIM(week_code));

    UPDATE projects
    SET plan_start_date = TRIM(plan_start_date),
        plan_d3_date = TRIM(plan_d3_date),
        actual_accept_date = TRIM(actual_accept_date)
    WHERE plan_start_date != TRIM(plan_start_date)
       OR plan_d3_date != TRIM(plan_d3_date)
       OR actual_accept_date != TRIM(actual_accept_date);

    UPDATE maintenance_orders
    SET start_date = TRIM(start_date),
        end_date = TRIM(end_date)
    WHERE start_date != TRIM(start_date)
       OR end_date != TRIM(end_date);

    UPDATE quality_records
    SET occur_date = TRIM(occur_date)
    WHERE occur_date != TRIM(occur_date);

    UPDATE weekly_quotas
    SET duty_start_date = TRIM(duty_start_date),
        duty_end_date = TRIM(duty_end_date)
    WHERE duty_start_date != TRIM(duty_start_date)
       OR duty_end_date != TRIM(duty_end_date);
  `);

  const OT_STATUS_RANK: Record<string, number> = {
    未申请: 0,
    驳回: 1,
    待批: 2,
    已批准: 3,
  };
  const mergeOtFields = (
    prefix: 'sat' | 'sun',
    canon: Record<string, any>,
    row: Record<string, any>
  ) => {
    const hKey = `${prefix}_overtime_hours`;
    const rKey = `${prefix}_overtime_reason`;
    const aKey = `${prefix}_overtime_approver`;
    const sKey = `${prefix}_overtime_status`;
    const pKey = `${prefix}_project_id`;

    const canonStatus = String(canon[sKey] || '未申请');
    const rowStatus = String(row[sKey] || '未申请');
    const canonRank = OT_STATUS_RANK[canonStatus] ?? 0;
    const rowRank = OT_STATUS_RANK[rowStatus] ?? 0;
    const canonH = Number(canon[hKey] || 0);
    const rowH = Number(row[hKey] || 0);

    const adoptRow =
      rowRank > canonRank || (rowRank === canonRank && rowRank > 0 && rowH > canonH);
    if (adoptRow) {
      return {
        hours: rowH,
        reason: String(row[rKey] || canon[rKey] || ''),
        approver: String(row[aKey] || canon[aKey] || ''),
        status: rowStatus,
        projectId: row[pKey] ?? canon[pKey] ?? null,
      };
    }
    const fillFallback = rowRank === canonRank && rowRank > 0;
    return {
      hours: canonH,
      reason: String(canon[rKey] || (fillFallback ? row[rKey] : '') || ''),
      approver: String(canon[aKey] || (fillFallback ? row[aKey] : '') || ''),
      status: canonStatus,
      projectId: canon[pKey] ?? (fillFallback ? row[pKey] : null) ?? null,
    };
  };

  const nonCanonQuotas = targetDb
    .prepare(`SELECT * FROM weekly_quotas WHERE week_code != UPPER(TRIM(week_code)) ORDER BY id ASC`)
    .all() as Record<string, any>[];
  if (nonCanonQuotas.length > 0) {
    targetDb.exec('BEGIN');
    try {
      for (const row of nonCanonQuotas) {
        const norm = String(row.week_code || '').trim().toUpperCase();
        if (!norm) continue;
        const canon = targetDb
          .prepare(`SELECT * FROM weekly_quotas WHERE engineer_id = ? AND week_code = ?`)
          .get(row.engineer_id, norm) as Record<string, any> | undefined;
        if (!canon) {
          targetDb.prepare(`UPDATE weekly_quotas SET week_code = ? WHERE id = ?`).run(norm, row.id);
        } else {
          const mergedLeave = Math.max(Number(canon.leave_hours || 0), Number(row.leave_hours || 0));
          const canonWeekday = Number(canon.weekday_hours ?? 40);
          const rowWeekday = Number(row.weekday_hours ?? 40);
          const useRowWeekday = canonWeekday === 40 && rowWeekday < 40;
          const mergedWeekday = useRowWeekday ? rowWeekday : canonWeekday;
          const mergedDutyStart = useRowWeekday
            ? String(row.duty_start_date || canon.duty_start_date || '').trim()
            : String(canon.duty_start_date || '').trim();
          const mergedDutyEnd = useRowWeekday
            ? String(row.duty_end_date || canon.duty_end_date || '').trim()
            : String(canon.duty_end_date || '').trim();

          const sat = mergeOtFields('sat', canon, row);
          const sun = mergeOtFields('sun', canon, row);

          const canonNotes = String(canon.notes || '').trim();
          const rowNotes = String(row.notes || '').trim();
          const mergedNotes =
            rowNotes && !canonNotes.includes(rowNotes)
              ? canonNotes
                ? `${canonNotes}；${rowNotes}`
                : rowNotes
              : canonNotes;

          const mergedNonProjReserved =
            canon.non_project_reserved_hours !== null && canon.non_project_reserved_hours !== undefined
              ? canon.non_project_reserved_hours
              : row.non_project_reserved_hours ?? null;

          targetDb
            .prepare(
              `UPDATE weekly_quotas
               SET duty_start_date = ?, duty_end_date = ?, weekday_hours = ?, leave_hours = ?,
                   sat_overtime_hours = ?, sat_overtime_reason = ?, sat_overtime_approver = ?, sat_overtime_status = ?, sat_project_id = ?,
                   sun_overtime_hours = ?, sun_overtime_reason = ?, sun_overtime_approver = ?, sun_overtime_status = ?, sun_project_id = ?,
                   non_project_reserved_hours = ?, notes = ?
               WHERE id = ?`
            )
            .run(
              mergedDutyStart,
              mergedDutyEnd,
              mergedWeekday,
              mergedLeave,
              sat.hours,
              sat.reason,
              sat.approver,
              sat.status,
              sat.projectId,
              sun.hours,
              sun.reason,
              sun.approver,
              sun.status,
              sun.projectId,
              mergedNonProjReserved,
              mergedNotes,
              canon.id
            );
          targetDb.prepare(`DELETE FROM weekly_quotas WHERE id = ?`).run(row.id);
        }
      }
      targetDb.exec('COMMIT');
    } catch (err) {
      targetDb.exec('ROLLBACK');
      throw err;
    }
  }

  // 平滑清理：若历史考勤存在同人同月多条 is_latest = 1，保留 id 最大的一条并建立唯一部分索引
  targetDb.exec(`
    UPDATE attendance_snapshots
    SET is_latest = 0
    WHERE is_latest = 1
      AND id NOT IN (
        SELECT MAX(id) FROM attendance_snapshots WHERE is_latest = 1 GROUP BY engineer_id, month_code
      );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_attendance_one_latest
    ON attendance_snapshots(engineer_id, month_code) WHERE is_latest = 1;
  `);

  // 移除旧库 stage_templates / projects 上硬编码的 project_category CHECK 约束，支持自定义阶段模板分类
  const dropProjectCategoryCheck = (tableName: 'stage_templates' | 'projects') => {
    const row = targetDb
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(tableName) as { sql?: string } | undefined;
    const origSql = row?.sql || '';
    const checkRe = /CHECK\s*\(\s*project_category\s+IN\s*\([^)]*\)\s*\)/i;
    if (!origSql || !checkRe.test(origSql)) return;

    const tmpName = `${tableName}_rebuild_tmp`;
    const createTmpSql = origSql
      .replace(checkRe, '')
      .replace(
        new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?["'\`]?${tableName}["'\`]?`, 'i'),
        `CREATE TABLE ${tmpName}`
      );
    const cols = targetDb.prepare(`PRAGMA table_info(${tableName})`).all() as { name: string }[];
    const colList = cols.map((c) => `"${c.name}"`).join(', ');

    targetDb.exec('PRAGMA foreign_keys = OFF;');
    try {
      targetDb.exec('BEGIN');
      try {
        targetDb.exec(`DROP TABLE IF EXISTS ${tmpName};`);
        targetDb.exec(createTmpSql);
        targetDb.exec(`INSERT INTO ${tmpName} (${colList}) SELECT ${colList} FROM ${tableName};`);
        targetDb.exec(`DROP TABLE ${tableName};`);
        targetDb.exec(`ALTER TABLE ${tmpName} RENAME TO ${tableName};`);
        targetDb.exec('COMMIT');
      } catch (err) {
        try {
          targetDb.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    } finally {
      targetDb.exec('PRAGMA foreign_keys = ON;');
    }

    const fkErrors = targetDb.prepare(`PRAGMA foreign_key_check(${tableName})`).all();
    if (fkErrors.length > 0) {
      throw new Error(`重建表 ${tableName} 后外键完整性校验失败: ${JSON.stringify(fkErrors)}`);
    }
  };
  dropProjectCategoryCheck('stage_templates');
  dropProjectCategoryCheck('projects');

  // 清理历史同项目同工程师重复「在组」脏记录（保留最新 id），并强制部分唯一约束
  targetDb.exec(`
    UPDATE project_members
    SET member_status = '已退出',
        exit_date = CASE WHEN exit_date = '' THEN date('now', '+8 hours') ELSE exit_date END,
        change_reason = CASE WHEN change_reason != '' THEN change_reason || '（系统去重清理）' ELSE '系统去重清理' END
    WHERE member_status = '在组'
      AND id NOT IN (
        SELECT MAX(id) FROM project_members WHERE member_status = '在组' GROUP BY project_id, engineer_id
      );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_project_members_active_uniq ON project_members(project_id, engineer_id) WHERE member_status = '在组';
  `);

  // 高频查询辅助索引
  targetDb.exec(`
    CREATE INDEX IF NOT EXISTS idx_timesheets_eng_date ON timesheets(engineer_id, work_date);
    CREATE INDEX IF NOT EXISTS idx_timesheets_proj_status ON timesheets(project_id, status);
    CREATE INDEX IF NOT EXISTS idx_timesheets_dispatch ON timesheets(dispatch_id);
    CREATE INDEX IF NOT EXISTS idx_timesheets_week ON timesheets(week_code);
    CREATE INDEX IF NOT EXISTS idx_dispatches_eng_week ON dispatches(engineer_id, week_code);
    CREATE INDEX IF NOT EXISTS idx_dispatches_proj_status ON dispatches(project_id, dispatch_status);
    CREATE INDEX IF NOT EXISTS idx_project_members_lookup ON project_members(project_id, engineer_id, member_status);
    CREATE INDEX IF NOT EXISTS idx_attendance_eng_month ON attendance_snapshots(engineer_id, month_code, is_latest);
    CREATE INDEX IF NOT EXISTS idx_settlements_month_eng ON monthly_settlements(month_code, engineer_id);
    CREATE INDEX IF NOT EXISTS idx_dingtalk_month_eng ON dingtalk_daily_records(month_code, engineer_id);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_module_time ON audit_logs(module, created_at);
  `);

  try {
    targetDb.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_lower ON users(LOWER(username));`
    );
  } catch (err) {
    console.warn('[ERS DB] 创建 idx_users_username_lower 跳过（历史库可能存在大小写重名账号）:', err);
  }

  backfillZeroStageCosts(targetDb);
}

export function backfillZeroStageCosts(targetDb: DatabaseSync = db): void {
  // 回填历史/种子项目阶段 planned_cost=0 且 planned_hours>0 的记录，确保阶段预算表与总需求一致
  try {
    const zeroCostProjects = targetDb
      .prepare(
        `SELECT project_id
         FROM project_stages
         GROUP BY project_id
         HAVING COALESCE(SUM(planned_hours), 0) > 0 AND COALESCE(SUM(planned_cost), 0) = 0`
      )
      .all() as { project_id: number }[];
    if (zeroCostProjects.length > 0) {
      const bmRows = targetDb
        .prepare(`SELECT exp_level, benchmark_rate, target_utilization FROM level_benchmarks`)
        .all() as { exp_level: string; benchmark_rate: number; target_utilization: number }[];
      const rateByLvl = new Map<string, number>();
      for (const b of bmRows) {
        const raw = Number(b.benchmark_rate || 0);
        const util = Number(b.target_utilization || 1) || 1;
        if (raw > 0) rateByLvl.set(b.exp_level, Math.round((raw / util) * 100) / 100);
      }
      const fallbackRate = rateByLvl.get('工程师') || 312.5;
      const updStageCost = targetDb.prepare(
        `UPDATE project_stages SET planned_cost = ?, cost_ratio = ? WHERE id = ?`
      );
      for (const zp of zeroCostProjects) {
        const dems = targetDb
          .prepare(`SELECT exp_level, demand_hours FROM project_role_demands WHERE project_id = ?`)
          .all(zp.project_id) as { exp_level: string; demand_hours: number }[];
        let demH = 0;
        let demC = 0;
        for (const d of dems) {
          const h = Math.max(0, Number(d.demand_hours || 0));
          const r = rateByLvl.get(d.exp_level) || fallbackRate;
          demH += h;
          demC += h * r;
        }
        const avgRate = demH > 0 ? demC / demH : fallbackRate;
        const stRows = targetDb
          .prepare(`SELECT id, planned_hours, hours_ratio FROM project_stages WHERE project_id = ?`)
          .all(zp.project_id) as { id: number; planned_hours: number; hours_ratio: number }[];
        const computedCosts = stRows.map((s) => Math.round(Math.max(0, Number(s.planned_hours || 0)) * avgRate));
        const totalC = computedCosts.reduce((a, b) => a + b, 0);
        stRows.forEach((s, idx) => {
          const c = computedCosts[idx];
          const cr = totalC > 0 ? Math.round((c / totalC) * 1000) / 10 : Number(s.hours_ratio || 0);
          updStageCost.run(c, cr, s.id);
        });
      }
    }
  } catch (err) {
    console.warn('[ERS DB] 回填阶段 planned_cost 跳过:', err);
  }
}

export function writeAuditLog(params: {
  module: string;
  action: string;
  targetCode?: string;
  detail: string;
  operatorName: string;
  operatorRole: string;
}): void {
  const stmt = db.prepare(`
    INSERT INTO audit_logs (module, action, target_code, detail, operator_name, operator_role)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    params.module,
    params.action,
    params.targetCode || '',
    params.detail,
    params.operatorName,
    params.operatorRole
  );
}
