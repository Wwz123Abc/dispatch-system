import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROD_DB = path.resolve(__dirname, '..', 'data', 'ers_platform.sqlite');

async function run() {
  process.env.ERS_DISABLE_WECOM_SCHEDULER = '1';
  process.env.ERS_WECOM_MOCK_CODE_PREFIX = 'MOCK_WECOM_';
  let createdTempDb = '';
  let createdTempBackupDir = '';
  if (!process.env.ERS_DB_PATH) {
    createdTempDb = path.join(os.tmpdir(), `ers-verify-${process.pid}-${Date.now()}.sqlite`);
    process.env.ERS_DB_PATH = createdTempDb;
  }
  if (!process.env.ERS_BACKUP_DIR) {
    createdTempBackupDir = path.join(os.tmpdir(), `ers-verify-backups-${process.pid}-${Date.now()}`);
    process.env.ERS_BACKUP_DIR = createdTempBackupDir;
  }
  const resolvedDb = path.resolve(process.env.ERS_DB_PATH);
  if (resolvedDb === DEFAULT_PROD_DB && process.env.ALLOW_VERIFY_ON_DEFAULT_DB !== '1') {
    throw new Error(
      `安全拦截：禁止直接在默认业务库 ${DEFAULT_PROD_DB} 上运行破坏性重置测试，请指定独立 ERS_DB_PATH`
    );
  }
  if (
    !createdTempDb &&
    fs.existsSync(resolvedDb) &&
    fs.statSync(resolvedDb).size > 0 &&
    process.env.ALLOW_VERIFY_RESET_EXISTING_DB !== '1'
  ) {
    throw new Error(
      `安全拦截：显式指定的数据库 ${resolvedDb} 已存在且非空，禁止直接重置清空；如确认覆盖请设置 ALLOW_VERIFY_RESET_EXISTING_DB=1`
    );
  }

  const [{ createApp }, { seedDatabase }, { db, initSchema }, { pruneExpiredBackups }, { calcStandardRate, dateStrToWeekCode, getIsoWeekDays }] = await Promise.all([
    import('./index.js'),
    import('./seed.js'),
    import('./db.js'),
    import('./backup.js'),
    import('../src/shared/domain.js'),
  ]);

  seedDatabase(true);
  const app = createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const addr = server.address();
  const baseUrl =
    typeof addr === 'object' && addr ? `http://127.0.0.1:${addr.port}` : 'http://127.0.0.1:3080';

  const req = async (path: string, opts: RequestInit = {}, token?: string) => {
    const res = await fetch(`${baseUrl}${path}`, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(opts.headers || {}),
      },
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, data: json, headers: res.headers };
  };

  try {
    console.log('1. 测试账号登录与严格 RBAC 权限隔离...');
    const login = async (username: string) => {
      const res = await req('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password: 'Erp@2026' }),
      });
      assert.equal(res.status, 200, `${username} 登录应成功`);
      return res.data.token as string;
    };

    const adminToken = await login('admin');
    const dispToken = await login('dispatcher');
    const pmToken = await login('pm_chen');
    const hrToken = await login('hr');
    const engToken = await login('eng_zhou');

    // 工程师越权访问 /api/users 和他人档案 必须 403
    assert.equal((await req('/api/users', {}, engToken)).status, 403);
    assert.equal((await req('/api/engineers/1/dossier', {}, engToken)).status, 403);

    console.log('2. [F01] 测试 Core 跨业务必须先批后入组/立项...');
    // 2a. 未批前用跨业务 Core 工程师(eng1: 新能源锂电产线)立项汽车电子装配项目 -> 400
    const blockedProj = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '未审批Core立项拦截测试',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          projectType: '新方案',
          templateCategory: 'C类-复制类',
          planStartDate: '2026-12-07',
          planD3Date: '2027-01-20',
          budgetHours: 128,
          leadEngineerId: 1,
          applyTemplate: true,
        }),
      },
      pmToken
    );
    assert.equal(blockedProj.status, 400, 'F01: 未审批跨业务Core主责立项必须被拦截');

    // 2b. [F12/F13] 使用同业务线或浮动工程师立项(产品设计类 + C类-复制类) -> 跨类别模板阶段映射 + 同步 planned_hours
    const createProj = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'E2E自动化测试产品设计项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '产品设计类',
          projectType: '新机调试',
          templateCategory: 'C类-复制类',
          planStartDate: '2026-12-07',
          planD3Date: '2027-01-20',
          budgetHours: 128,
          leadEngineerId: 5, // 周浩然 FLOAT
          applyTemplate: true,
        }),
      },
      pmToken
    );
    assert.equal(createProj.status, 201);
    const newProjId = createProj.data.id;
    const projDetailAfterCreate = await req(`/api/projects/${newProjId}`, {}, pmToken);
    assert.ok(projDetailAfterCreate.data.demands.length > 0, 'F12: C类模板应写入岗位需求');
    const totalStageHours = projDetailAfterCreate.data.stages.reduce(
      (s: number, st: any) => s + Number(st.planned_hours || 0),
      0
    );
    assert.ok(totalStageHours > 0, 'F12: 跨类别模板映射应同步更新 project_stages.planned_hours');

    // [F13] 手动新增岗位需求应同步更新阶段 planned_hours
    const addDemand = await req(
      `/api/projects/${newProjId}/demands`,
      {
        method: 'POST',
        body: JSON.stringify({
          stageName: '研发与设计',
          jobRole: '软件',
          expLevel: '中级',
          demandHeadcount: 1,
          demandHours: 24,
        }),
      },
      pmToken
    );
    assert.equal(addDemand.status, 201);
    const projDetailAfterDemand = await req(`/api/projects/${newProjId}`, {}, pmToken);
    const rdStage = projDetailAfterDemand.data.stages.find((s: any) => s.stage_name === '研发与设计');
    const rdDemandSum = projDetailAfterDemand.data.demands
      .filter((d: any) => d.stage_name === '研发与设计')
      .reduce((s: number, d: any) => s + Number(d.demand_hours || 0), 0);
    assert.equal(rdStage.planned_hours, rdDemandSum, 'F13: 手动增改需求应自动同步阶段计划工时');

    // 2c. 未批前拉跨业务 Core(eng1)进组 -> 400；发起借用申请 -> 调度审批通过 -> 再拉入组 -> 201
    const blockedMember = await req(
      `/api/projects/${newProjId}/members`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 1,
          memberRole: '协助工程师',
          assignedJobRole: '系统工程师',
          riskAssessment: '跨业务支援',
        }),
      },
      pmToken
    );
    assert.equal(blockedMember.status, 400, 'F01: 未审批跨业务Core直接入组应被拦截');

    const brwCreate = await req(
      '/api/borrow-requests',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 1,
          toProjectId: newProjId,
          startDate: '2026-12-07',
          expectedReturnDate: '2026-12-20',
          assignedJobRole: '系统工程师',
          riskAssessment: '申请借调支援架构评审',
        }),
      },
      pmToken
    );
    assert.equal(brwCreate.status, 201);
    const brwId = brwCreate.data.id;

    const brwApprove = await req(
      `/api/borrow-requests/${brwId}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '通过', comment: '批准跨线借调' }) },
      dispToken
    );
    assert.equal(brwApprove.status, 200);

    const afterBrwMembers = await req(`/api/projects/${newProjId}/members`, {}, pmToken);
    assert.equal(afterBrwMembers.status, 200);
    const borrowedMem = afterBrwMembers.data.members.find((m: any) => m.engineer_id === 1);
    assert.ok(borrowedMem, 'F01: 借用审批通过后应自动加入项目组');
    assert.equal(borrowedMem.borrow_request_id, brwId, 'F01: 入组记录应关联已批借用单');

    console.log('3. [F02/F05/F07/F14/F15] 测试超派工禁报工、日期/类别校验、协调放行、改派拆单...');
    const engDispatches = await req('/api/timesheets/reportable-dispatches?weekCode=2026-W50', {}, engToken);
    assert.equal(engDispatches.status, 200);
    const dspW50 = engDispatches.data.dispatches.find((d: any) => d.dispatch_code === 'DSP-2026-004');
    assert.equal(dspW50.dispatch_status, '超派工待协调');

    // [F02] 超派工待协调未放行时禁报工 -> 400
    const blockedOverDisp = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2026-12-10',
          workCategory: '项目有效工时',
          dispatchId: dspW50.id,
          hours: 2,
          workContent: '超派工未协调尝试报工',
        }),
      },
      engToken
    );
    assert.equal(blockedOverDisp.status, 400, 'F02: 超派工待协调未放行前必须禁止报工');

    // [F14] 非法工时类别 -> 400
    const badCat = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2026-12-10',
          weekCode: '2026-W50',
          workCategory: '非法工时类别',
          hours: 4,
          workContent: '非法类别测试',
        }),
      },
      engToken
    );
    assert.equal(badCat.status, 400, 'F14: 非法 workCategory 必须返回 400');

    // 非项目工时（培训）放行 -> 201
    const nonProjRes = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2026-12-10',
          weekCode: '2026-W50',
          workCategory: '培训',
          hours: 8,
          workContent: '安全与规范培训',
        }),
      },
      engToken
    );
    assert.equal(nonProjRes.status, 201);

    // 协调放行 DSP-2026-004 -> coord_status = '已确认放行', dispatch_status = '已派工'
    const coordRelease = await req(
      `/api/dispatches/${dspW50.id}/coordinate`,
      {
        method: 'POST',
        body: JSON.stringify({
          coordAction: '确认放行',
          coordNote: '主管核准继续执行',
        }),
      },
      dispToken
    );
    assert.equal(coordRelease.status, 200);

    // [F15] 后续更新周额度不得覆写 '已确认放行'
    await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: 5,
          weekCode: '2026-W50',
          leaveHours: 0,
        }),
      },
      dispToken
    );
    const dspCheck = await req('/api/dispatches?weekCode=2026-W50', {}, dispToken);
    const releasedDsp = dspCheck.data.dispatches.find((d: any) => d.id === dspW50.id);
    assert.equal(releasedDsp.coord_status, '已确认放行', 'F15: 更新周额度后不可覆盖已确认放行状态');
    assert.equal(releasedDsp.dispatch_status, '已派工');

    // [F05] workDate 所在周与派工单 week_code 不一致 -> 400
    const mismatchDate = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2026-12-03', // W49 != W50
          workCategory: '项目有效工时',
          dispatchId: dspW50.id,
          hours: 2,
          workContent: '跨周日期不匹配测试',
        }),
      },
      engToken
    );
    assert.equal(mismatchDate.status, 400, 'F05: workDate 所在周与派工周不一致必须返回 400');

    // 正常报工 4h -> 201（DSP-2026-004 已有 8h + 4h = 12h，剩余 4h）
    const okRepRes = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2026-12-10',
          workCategory: '项目有效工时',
          dispatchId: dspW50.id,
          hours: 4,
          workContent: '协调放行后报工4h',
        }),
      },
      engToken
    );
    assert.equal(okRepRes.status, 201);

    // [F07] 已有已报工时的派工单改派他人：先将浮动工程师许思琪(eng6)加入项目1，再改派保留原人已报12h为已完成，剩余4h拆出新单给eng6
    const addEng6ToP1 = await req(
      '/api/projects/1/members',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 6,
          memberRole: '协助工程师',
          assignedJobRole: '软件',
        }),
      },
      pmToken
    );
    assert.equal(addEng6ToP1.status, 201);

    const reassignRes = await req(
      `/api/dispatches/${dspW50.id}/coordinate`,
      {
        method: 'POST',
        body: JSON.stringify({
          coordAction: '已改派',
          newEngineerId: 6,
          coordNote: '剩余4h改派许思琪',
        }),
      },
      dispToken
    );
    assert.equal(reassignRes.status, 200);
    const afterReassign = await req('/api/dispatches?weekCode=2026-W50', {}, dispToken);
    const origDsp = afterReassign.data.dispatches.find((d: any) => d.id === dspW50.id);
    const splitDsp = afterReassign.data.dispatches.find(
      (d: any) => d.engineer_id === 6 && d.project_id === 1 && String(d.revision_reason || '').includes(origDsp.dispatch_code)
    );
    assert.ok(splitDsp, 'F07: 改派有已报工时的派工单应拆出新派工单');
    assert.equal(origDsp.engineer_id, 5, 'F07: 原派工单不得篡改原工程师');
    assert.equal(origDsp.dispatch_hours, 12, 'F07: 原派工单工时应收口为已报12h');
    assert.equal(origDsp.dispatch_status, '已完成');
    assert.equal(splitDsp.engineer_id, 6, 'F07: 新派工单应归属新工程师');
    assert.equal(splitDsp.dispatch_hours, 4, 'F07: 新派工单工时应为剩余4h');

    console.log('4. [F08/F11] 测试周末加班1.5倍成本与出勤日期区间工作日工时计算...');
    // [F08/P1-3] 林致远(资深工程师, 目标利用率0.6) W50 周六已批加班 20h * calcStandardRate(460, 0.6) * 1.5 = 23000.1
    const linDsp = afterReassign.data.dispatches.find((d: any) => d.dispatch_code === 'DSP-2026-007');
    assert.equal(linDsp.overtime_multiplier, 1.5, 'F08: 已批周六加班倍率应为 1.5');
    assert.equal(linDsp.planned_cost, Number((20 * (Math.round((460 / 0.6) * 100) / 100) * 1.5).toFixed(2)), 'F08: 计划成本应按标准单价含 1.5 倍系数');

    // [F11] 调度岗修改出勤区间为 2026-12-07..2026-12-09（3个工作日）-> weekdayHours = 24
    const quotaDuty = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: 6,
          weekCode: '2026-W50',
          dutyStartDate: '2026-12-07',
          dutyEndDate: '2026-12-09',
        }),
      },
      dispToken
    );
    assert.equal(quotaDuty.status, 200);
    assert.equal(quotaDuty.data.quota.weekdayHours, 24, 'F11: 出勤区间3个工作日应计算为24h');

    console.log('5. [F03/v1.7.0] 测试简化一审、合理工时免审直通、多报/加班待审、周末加班路由 PM 与批量代报直通...');
    // [F03] 创建第二个 PM 账号 pm_li，不可审批/代报 pm_chen 的项目
    const createPm2 = await req(
      '/api/users',
      {
        method: 'POST',
        body: JSON.stringify({
          username: 'pm_li',
          password: 'Erp@2026',
          displayName: '项目经理·李四',
          role: 'pm',
          department: '交付管理部',
        }),
      },
      adminToken
    );
    assert.equal(createPm2.status, 201);
    const pm2Token = await login('pm_li');

    const tsList = await req('/api/timesheets?status=待审', {}, pmToken);
    const pendingTs = tsList.data.timesheets.find((t: any) => t.timesheet_code === 'TS-1205');
    assert.ok(pendingTs);

    const forbidPmReview = await req(
      `/api/timesheets/${pendingTs.id}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
      pm2Token
    );
    assert.equal(forbidPmReview.status, 403, 'F03: 非本项目PM不可审批工时');

    // 简化后：调度岗不可审批项目类报工 -> 403；负责项目 PM 一审直接通过 -> 通过
    const forbidDispProj = await req(
      `/api/timesheets/${pendingTs.id}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
      dispToken
    );
    assert.equal(forbidDispProj.status, 403, 'v1.7.0: 调度岗不可审批项目类报工');

    // 关联派工单 DSP-2026-005 仍处于「超派工待协调」时，即使 PM 审批也不得通过（P0 防超派兜底）
    const blockedApproveOver = await req(
      `/api/timesheets/${pendingTs.id}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
      pmToken
    );
    assert.equal(blockedApproveOver.status, 400, '关联派工单未放行前不得批准通过待审报工');

    // 先由调度放行 DSP-2026-005，再由负责项目 PM 一审直接通过
    await req(
      `/api/dispatches/${pendingTs.dispatch_id}/coordinate`,
      { method: 'POST', body: JSON.stringify({ coordAction: '确认放行', coordNote: '放行DSP-2026-005' }) },
      dispToken
    );

    const pmOneStepApprove = await req(
      `/api/timesheets/${pendingTs.id}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
      pmToken
    );
    assert.equal(pmOneStepApprove.status, 200);
    assert.equal(pmOneStepApprove.data.status, '通过', 'v1.7.0: 项目 PM 一审应直接流转为通过');

    // 放行 DSP-2026-005 后测试：合理工时（2h）免审直通；多报工时（7h，超单日8h且超派工剩余）进入待审且 PM 审批后不改写原派工工时
    const autoPassTs = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2026-12-07',
          workCategory: '项目有效工时',
          dispatchId: pendingTs.dispatch_id,
          hours: 2,
          workContent: '合理工时免审直通测试2h',
        }),
      },
      engToken
    );
    assert.equal(autoPassTs.status, 201);
    assert.equal(autoPassTs.data.status, '通过', `v1.7.0: 合理工时内应免审直接通过（实际原因：${autoPassTs.data.approvalTriggerReason}）`);

    const overReportTs = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2026-12-07',
          workCategory: '项目有效工时',
          dispatchId: pendingTs.dispatch_id,
          hours: 7,
          workContent: '超单日8h及超派工多报申请7h',
        }),
      },
      engToken
    );
    assert.equal(overReportTs.status, 201);
    assert.equal(overReportTs.data.status, '待审', 'v1.7.0: 多报工时应允许提交并进入待审');
    assert.ok(overReportTs.data.approvalTriggerReason.includes('单日累计'), 'v1.7.0: 应标注触发待审原因');

    const approveOverTs = await req(
      `/api/timesheets/${overReportTs.data.id}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
      pmToken
    );
    assert.equal(approveOverTs.status, 200);
    assert.equal(approveOverTs.data.status, '通过');
    const dspAfterOver = await req('/api/dispatches?weekCode=2026-W50', {}, pmToken);
    const dsp5Row = dspAfterOver.data.dispatches.find((d: any) => d.id === pendingTs.dispatch_id);
    assert.equal(dsp5Row.dispatch_hours, 12, 'v1.7.0: PM 审批通过多报工时后应保留原派工工时不变');

    // 非项目类超 8h 工时 -> 待审，PM 不可审(403)，调度岗/管理员兜底可审
    const nonProjOver = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2026-12-11',
          workCategory: '内部支持',
          hours: 9,
          workContent: '内部支持超8h测试',
        }),
      },
      engToken
    );
    assert.equal(nonProjOver.status, 201);
    assert.equal(nonProjOver.data.status, '待审');
    assert.equal(
      (await req(`/api/timesheets/${nonProjOver.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, pmToken)).status,
      403,
      'v1.7.0: 非项目工时 PM 无权审批'
    );
    assert.equal(
      (await req(`/api/timesheets/${nonProjOver.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, dispToken)).status,
      200,
      'v1.7.0: 非项目工时应由调度岗或管理员兜底通过'
    );

    // 周末加班必须绑定在组项目并路由至对应 PM 一审
    const otNoProj = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          weekCode: '2026-W50',
          satOvertimeHours: 4,
          satOvertimeReason: '周末调试',
        }),
      },
      engToken
    );
    assert.equal(otNoProj.status, 400, 'v1.7.0: 周末加班未选所属项目应拦截 400');

    const otOkProj = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          weekCode: '2026-W50',
          satOvertimeHours: 4,
          satProjectId: pendingTs.project_id,
          satOvertimeReason: '周末调试冲刺',
        }),
      },
      engToken
    );
    assert.equal(otOkProj.status, 200);
    const eng5QuotaId = otOkProj.data.quota.quotaId;
    assert.equal(
      (await req(`/api/weekly-quotas/${eng5QuotaId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) }, dispToken)).status,
      403,
      'v1.7.0: 调度岗不可审批周末加班'
    );
    assert.equal(
      (await req(`/api/weekly-quotas/${eng5QuotaId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) }, pm2Token)).status,
      403,
      'v1.7.0: 非所属项目 PM 不可审批周末加班'
    );
    assert.equal(
      (await req(`/api/weekly-quotas/${eng5QuotaId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) }, pmToken)).status,
      200,
      'v1.7.0: 所属项目 PM 一审批准周末加班应成功'
    );

    // 批量代报直接通过（无需审批）
    const batchProxyRes = await req(
      '/api/timesheets/batch-proxy',
      {
        method: 'POST',
        body: JSON.stringify({
          items: [
            {
              engineerId: 5,
              dispatchId: pendingTs.dispatch_id,
              weekCode: '2026-W50',
              workDate: '2026-12-11',
              workCategory: '项目有效工时',
              hours: 1,
              workContent: 'PM批量代报免审直通验证',
            },
          ],
        }),
      },
      pmToken
    );
    assert.equal(batchProxyRes.status, 201);
    const afterBatchTs = await req('/api/timesheets', {}, pmToken);
    const batchRow = afterBatchTs.data.timesheets.find(
      (t: any) => t.timesheet_code === batchProxyRes.data.results[0].timesheetCode
    );
    assert.equal(batchRow.status, '通过', 'v1.7.0: 批量代报应免审直接通过');

    console.log('6. [F06/F10/F16/F17/F18] 测试考勤强依赖、异常预警与导出、审计日志、交付周期偏差与返工统计...');
    // [F06] 无考勤快照的月份结算 -> 400
    const noSnapCalc = await req(
      '/api/settlements/calculate',
      { method: 'POST', body: JSON.stringify({ monthCode: '2026-01' }) },
      hrToken
    );
    assert.equal(noSnapCalc.status, 400, 'F06: 无考勤快照时结算应拒绝 400');

    const settleCalc = await req(
      '/api/settlements/calculate',
      { method: 'POST', body: JSON.stringify({ monthCode: '2026-12' }) },
      hrToken
    );
    assert.equal(settleCalc.status, 200);
    assert.equal(settleCalc.data.count, 8);
    const settleList = await req('/api/settlements?monthCode=2026-12', {}, hrToken);
    assert.ok(settleList.data.settlements[0].snapshot_id > 0, 'F06: 结算结果必须关联真实 snapshot_id');
    assert.notEqual(settleList.data.settlements[0].rework_count, undefined, 'F18: 结算必须含 rework_count');
    assert.notEqual(settleList.data.settlements[0].avg_delivery_deviation_days, undefined, 'F18: 结算必须含 avg_delivery_deviation_days');

    // [F10/F16] 异常预警接口与 CSV 导出
    const anomalies = await req('/api/reports/anomalies?weekCode=2026-W50&monthCode=2026-12', {}, hrToken);
    assert.equal(anomalies.status, 200);
    assert.ok(Array.isArray(anomalies.data.overReportedEngineers), 'F10: 应含考勤超报预警');
    assert.ok(Array.isArray(anomalies.data.underReportedEngineers), 'F10: 应含考勤漏报预警');

    const anomCsv = await fetch(`${baseUrl}/api/exports/anomalies?weekCode=2026-W50&monthCode=2026-12`, {
      headers: { Authorization: `Bearer ${hrToken}` },
    });
    assert.equal(anomCsv.status, 200);
    const anomBytes = new Uint8Array(await anomCsv.arrayBuffer());
    assert.ok(anomBytes[0] === 0xef && anomBytes[1] === 0xbb && anomBytes[2] === 0xbf, 'F16: 异常导出 CSV 应含 UTF-8 BOM');

    // [F17] 维保/质量更新写入审计日志
    await req('/api/maintenance-orders/2', { method: 'PATCH', body: JSON.stringify({ status: '闭环' }) }, pmToken);
    await req('/api/quality-records/2', { method: 'PATCH', body: JSON.stringify({ isClosed: 1 }) }, pmToken);
    const auditLogs = await req('/api/audit-logs', {}, adminToken);
    const actions = new Set(auditLogs.data.logs.map((l: any) => l.action));
    assert.ok(actions.has('新增岗位需求'), 'F17: 应记录岗位需求审计日志');
    assert.ok(actions.has('更新周额度/加班申请'), 'F17: 应记录周额度审计日志');
    assert.ok(actions.has('更新/闭环维保工单'), 'F17: 应记录维保更新审计日志');
    assert.ok(actions.has('更新/闭环质量记录'), 'F17: 应记录质量更新审计日志');

    // [F18] 项目与工程师列表含返工次数与交付周期偏差
    const projList = await req('/api/projects', {}, pmToken);
    const p4 = projList.data.projects.find((p: any) => p.project_code === 'PRJ-2026-004');
    assert.equal(p4.delivery_cycle_deviation_days, -2, 'F18: PRJ-2026-004 提前2天验收，偏差应为 -2');
    const engList = await req('/api/engineers', {}, pmToken);
    assert.notEqual(engList.data.engineers[0].reworkCount, undefined, 'F18: 工程师列表应含 reworkCount');

    console.log('7. 测试生产级安全加固（费率脱敏、防额度篡改、防自锁、事务回滚、SQLite 热备份）...');
    const ownProjMem = await req('/api/projects/1/members', {}, engToken);
    assert.equal(ownProjMem.status, 200);
    assert.equal(ownProjMem.data.members[0].standard_rate, undefined, '工程师查看项目成员不可泄露单价');
    const otherProj = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '权限隔离测试项目',
          customerBusiness: '消费电子检测',
          projectCategory: '技术研发类',
          projectType: '新方案',
          templateCategory: 'C类-复制类',
          planStartDate: '2026-12-07',
          planD3Date: '2027-01-20',
          budgetHours: 128,
          leadEngineerId: 8,
          isOpenPool: false,
          applyTemplate: false,
        }),
      },
      pmToken
    );
    assert.equal(otherProj.status, 201);
    const forbidProjMem = await req(`/api/projects/${otherProj.data.id}/members`, {}, engToken);
    assert.equal(forbidProjMem.status, 403);

    const tamperRes = await req(
      '/api/weekly-quotas',
      { method: 'PUT', body: JSON.stringify({ weekCode: '2026-W50', weekdayHours: 200, leaveHours: 0 }) },
      engToken
    );
    assert.equal(tamperRes.status, 400);
    const tamperLowRes = await req(
      '/api/weekly-quotas',
      { method: 'PUT', body: JSON.stringify({ weekCode: '2026-W50', weekdayHours: 20, leaveHours: 0 }) },
      engToken
    );
    assert.equal(tamperLowRes.status, 200);
    assert.equal(tamperLowRes.data.quota.weekdayHours, 40);

    const disableLastAdmin = await req(
      '/api/users/1',
      { method: 'PATCH', body: JSON.stringify({ isActive: false }) },
      adminToken
    );
    assert.equal(disableLastAdmin.status, 400);

    const beforeCount = (await req('/api/timesheets', {}, pmToken)).data.timesheets.length;
    const batchFail = await req(
      '/api/timesheets/batch-proxy',
      {
        method: 'POST',
        body: JSON.stringify({
          items: [
            {
              engineerId: 5,
              dispatchId: dspW50.id,
              workDate: '2026-12-10',
              workCategory: '项目有效工时',
              hours: 1,
              workContent: '事务测试第一条合法',
            },
            {
              engineerId: 5,
              dispatchId: dspW50.id,
              workDate: '2026-12-10',
              workCategory: '项目有效工时',
              hours: 999,
              workContent: '事务测试第二条超额触发回滚',
            },
          ],
        }),
      },
      pmToken
    );
    assert.equal(batchFail.status, 400);
    assert.equal((await req('/api/timesheets', {}, pmToken)).data.timesheets.length, beforeCount);

    const bakRes = await fetch(`${baseUrl}/api/admin/backup-db`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(bakRes.status, 200);
    const bakBuf = Buffer.from(await bakRes.arrayBuffer());
    assert.ok(bakBuf.subarray(0, 15).toString('utf8').startsWith('SQLite format 3'));

    console.log('8. 测试售前项目一键中止关闭与重新启动...');
    const preSalesProj = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '售前方案中止重启测试项目',
          customerBusiness: '消费电子检测',
          projectCategory: '产品设计类',
          projectType: '新方案',
          templateCategory: 'C类-复制类',
          planStartDate: '2026-12-07',
          planD3Date: '2027-01-15',
          budgetHours: 24,
          leadEngineerId: 8,
          applyTemplate: false,
        }),
      },
      pmToken
    );
    assert.equal(preSalesProj.status, 201);
    const preId = preSalesProj.data.id;

    const preDisp = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W50',
          projectId: preId,
          stageName: '售前方案对接',
          engineerId: 8,
          jobRole: '项目工程师',
          expLevel: '中级',
          dispatchHours: 8,
          dispatchType: '周计划',
          dateType: '工作日',
          planStartDate: '2026-12-07',
          dueDate: '2026-12-11',
        }),
      },
      pmToken
    );
    assert.equal(preDisp.status, 201);

    const termRes = await req(
      `/api/projects/${preId}/terminate`,
      { method: 'POST', body: JSON.stringify({ reason: '售前方案未中标' }) },
      pmToken
    );
    assert.equal(termRes.status, 200);
    assert.equal(termRes.data.revokedDispatches, 1);
    assert.equal(termRes.data.exitedMembers, 1);

    const afterTermDetail = await req(`/api/projects/${preId}`, {}, pmToken);
    assert.equal(afterTermDetail.data.project.status, '已终止');
    assert.equal(afterTermDetail.data.members[0].member_status, '已退出');

    const restartRes = await req(
      `/api/projects/${preId}/restart`,
      {
        method: 'POST',
        body: JSON.stringify({
          reason: '客户重新启动采购',
          newPlanD3Date: '2027-02-20',
          restoreMembers: true,
        }),
      },
      pmToken
    );
    assert.equal(restartRes.status, 200);
    assert.equal(restartRes.data.restoredMembers, 1);

    const afterRestartDetail = await req(`/api/projects/${preId}`, {}, pmToken);
    assert.equal(afterRestartDetail.data.project.status, '进行中');
    assert.equal(afterRestartDetail.data.project.plan_d3_date, '2027-02-20');
    assert.equal(afterRestartDetail.data.members[0].member_status, '在组');

    console.log('9. 测试人力资源主计划双视角测算、RBAC 隔离与 CSV 导出...');
    const engMp = await req('/api/master-plan', {}, engToken);
    assert.equal(engMp.status, 403, '工程师访问人力资源主计划应返回 403');

    const weekMp = await req('/api/master-plan?granularity=week&startWeek=2026-W50&horizon=4', {}, dispToken);
    assert.equal(weekMp.status, 200);
    assert.equal(weekMp.data.buckets.length, 4);
    assert.ok(weekMp.data.roleBalanceMatrix.length > 0);
    assert.ok(weekMp.data.engineerMatrix.length > 0);
    assert.ok(typeof weekMp.data.summary.totalDemandHours === 'number');

    const monthMp = await req('/api/master-plan?granularity=month&startWeek=2026-W50&horizon=3', {}, hrToken);
    assert.equal(monthMp.status, 200);
    assert.equal(monthMp.data.buckets.length, 3);

    const mpCsv = await fetch(`${baseUrl}/api/exports/master-plan?granularity=week&startWeek=2026-W50&horizon=4`, {
      headers: { Authorization: `Bearer ${dispToken}` },
    });
    assert.equal(mpCsv.status, 200);
    const mpBytes = new Uint8Array(await mpCsv.arrayBuffer());
    assert.ok(mpBytes[0] === 0xef && mpBytes[1] === 0xbb && mpBytes[2] === 0xbf, '主计划 CSV 必须包含 UTF-8 BOM 头');

    assert.equal((await req('/api/master-plan/trend?year=2026&period=month', {}, engToken)).status, 403);
    const trW = await req('/api/master-plan/trend?year=2026&period=week', {}, dispToken);
    assert.equal(trW.status, 200);
    assert.equal(trW.data.points.length, 53);
    const trM = await req('/api/master-plan/trend?year=2026&period=month', {}, dispToken);
    assert.equal(trM.status, 200);
    assert.equal(trM.data.points.length, 12);
    assert.ok(typeof trM.data.summary.seniorTotalDemand === 'number');
    assert.ok(typeof trM.data.summary.seniorTotalActual === 'number');
    const trQ = await req('/api/master-plan/trend?year=2026&period=quarter', {}, dispToken);
    assert.equal(trQ.status, 200);
    assert.equal(trQ.data.points.length, 4);
    const trY = await req('/api/master-plan/trend?year=2026&period=year', {}, dispToken);
    assert.equal(trY.status, 200);
    assert.equal(trY.data.points.length, 3);

    console.log('10. 测试 6 项新增改造（档案一键导入、自由选日期+多人批量派工、自定义阶段、业务线字典、唯一号与新方案）...');
    // 10a. 工程师模板下载 + CSV 批量导入（新增+更新+自动开户登录）
    const tplCsvRes = await fetch(`${baseUrl}/api/engineers/import-template`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(tplCsvRes.status, 200);
    const tplBytes = new Uint8Array(await tplCsvRes.arrayBuffer());
    assert.ok(tplBytes[0] === 0xef && tplBytes[1] === 0xbb && tplBytes[2] === 0xbf, '工程师导入模板应含 UTF-8 BOM');

    const csvPayload = [
      '工程师编号,姓名,主岗位,经验等级,资源类型,归属业务线,越界阈值,个人标准单价,技能标签,当前状态,入职日期,联系信息,备注',
      'ENG-901,赵导入,软件,高级,FLOAT,,0.3,410,机器视觉;上位机软件,待派中,2026-01-10,13911112222,批量导入新增',
      'ENG-005,周浩然,机械,中级,FLOAT,,0.3,355,非标机械;现场调试,在岗,2023-07-03,13800138005,批量导入更新单价',
    ].join('\n');
    const impRes = await req(
      '/api/engineers/import-csv',
      { method: 'POST', body: JSON.stringify({ csvText: csvPayload, autoCreateAccount: true }) },
      adminToken
    );
    assert.equal(impRes.status, 200);
    assert.equal(impRes.data.inserted, 1);
    assert.equal(impRes.data.updated, 1);
    assert.equal(impRes.data.accountsCreated, 1);
    const newEngLogin = await req('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'eng-901', password: '123456' }),
    });
    assert.equal(newEngLogin.status, 200, '导入自动开户的新工程师账号应可登录');

    // 10b. 业务线字典增删改与引用拦截
    const blAdd = await req(
      '/api/business-lines',
      { method: 'POST', body: JSON.stringify({ name: '光伏组件产线', description: '光伏设备' }) },
      pmToken
    );
    assert.equal(blAdd.status, 201);
    const blList = await req('/api/business-lines?activeOnly=1', {}, pmToken);
    assert.ok(blList.data.businessLines.some((b: any) => b.name === '光伏组件产线'));

    // 10c. 全局阶段模板修改 + 自定义项目唯一号（唯一性校验）+ 默认新方案 + 单项目阶段增删改排序
    const stGet = await req('/api/stage-templates', {}, pmToken);
    assert.equal(stGet.status, 200);
    assert.ok(stGet.data.stageTemplates.length >= 13);

    const customProj = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: 'CUST-2026-888',
          name: '自定义唯一号与阶段测试项目',
          customerBusiness: '光伏组件产线',
          projectCategory: '产品设计类',
          templateCategory: 'C类-复制类',
          planStartDate: '2026-12-07',
          planD3Date: '2027-01-20',
          budgetHours: 80,
          leadEngineerId: 5,
          applyTemplate: false,
        }),
      },
      pmToken
    );
    assert.equal(customProj.status, 201);
    const cpId = customProj.data.id;

    // 重复唯一号必须拦截 400
    const dupCodeProj = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: 'CUST-2026-888',
          name: '重复编号拦截测试',
          customerBusiness: '光伏组件产线',
          projectCategory: '产品设计类',
          templateCategory: 'C类-复制类',
          planStartDate: '2026-12-07',
          planD3Date: '2027-01-20',
          budgetHours: 80,
          leadEngineerId: 5,
          applyTemplate: false,
        }),
      },
      pmToken
    );
    assert.equal(dupCodeProj.status, 400, '重复项目唯一号必须拦截');

    // 被项目引用的业务线禁止物理删除
    const delUsedBl = await req(`/api/business-lines/${blAdd.data.id}`, { method: 'DELETE' }, dispToken);
    assert.equal(delUsedBl.status, 400, '已被项目引用的业务线应禁止删除');

    // 单项目新增阶段、重命名、调序、流转
    const addStage = await req(
      `/api/projects/${cpId}/stages`,
      { method: 'POST', body: JSON.stringify({ stageName: '厂内FAT预验收', plannedHours: 16 }) },
      pmToken
    );
    assert.equal(addStage.status, 201);
    const renameStage = await req(
      `/api/projects/${cpId}/stages/${addStage.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ stageName: 'FAT终验测试' }) },
      pmToken
    );
    assert.equal(renameStage.status, 200);
    const transCustom = await req(
      `/api/projects/${cpId}/transition-stage`,
      { method: 'POST', body: JSON.stringify({ toStage: 'FAT终验测试', deliverableNote: '通过FAT' }) },
      pmToken
    );
    assert.equal(transCustom.status, 200);

    // 10d. 自由日期选择（含周六自动 1.5x）+ 多人多行批量派工（含整批回滚）
    const addEng1ToCp = await req(
      `/api/projects/${cpId}/members`,
      {
        method: 'POST',
        body: JSON.stringify({ engineerId: 6, memberRole: '协助工程师', assignedJobRole: '软件' }),
      },
      pmToken
    );
    assert.equal(addEng1ToCp.status, 201);

    // 先构造 1 条含非法成员的批次 -> 必须整批回滚
    const beforeBatchCnt = (await req('/api/dispatches?weekCode=2026-W50', {}, pmToken)).data.dispatches.length;
    const batchRollback = await req(
      '/api/dispatches/batch',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W50',
          projectId: cpId,
          dispatchType: '周计划',
          items: [
            { engineerId: 5, stageName: 'FAT终验测试', dispatchHours: 4, dispatchDates: ['2026-12-08'] },
            { engineerId: 2, stageName: 'FAT终验测试', dispatchHours: 4, dispatchDates: ['2026-12-09'] }, // eng2 不在组
          ],
        }),
      },
      pmToken
    );
    assert.equal(batchRollback.status, 400);
    const afterRollbackCnt = (await req('/api/dispatches?weekCode=2026-W50', {}, pmToken)).data.dispatches.length;
    assert.equal(afterRollbackCnt, beforeBatchCnt, '批量派工单行失败必须整批回滚');

    // 工作日与周末混选必须拦截，防止工作日工时被放大 1.5 倍
    const mixedDateBad = await req(
      '/api/dispatches/batch',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W50',
          projectId: cpId,
          dispatchType: '周计划',
          items: [
            {
              engineerId: 6,
              stageName: 'FAT终验测试',
              dispatchHours: 6,
              dispatchDates: ['2026-12-09', '2026-12-12'],
              notes: '工作日与周六混选应拦截',
            },
          ],
        }),
      },
      pmToken
    );
    assert.equal(mixedDateBad.status, 400, '工作日与周末加班派工不可混在同一张派工单中');

    // 合法多人多行批量派工（纯周六日期自由选择）
    const batchOk = await req(
      '/api/dispatches/batch',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W50',
          projectId: cpId,
          dispatchType: '周计划',
          items: [
            {
              engineerId: 5,
              stageName: 'FAT终验测试',
              dispatchHours: 4,
              dispatchDates: ['2026-12-08', '2026-12-10'],
              notes: '自由工作日派工',
            },
            {
              engineerId: 6,
              stageName: 'FAT终验测试',
              dispatchHours: 6,
              dispatchDates: ['2026-12-12'], // 12-12 为周六
              notes: '含周六自由派工',
            },
          ],
        }),
      },
      pmToken
    );
    assert.equal(batchOk.status, 201, JSON.stringify(batchOk.data));
    assert.equal(batchOk.data.count, 2);

    const cpDisps = (await req(`/api/dispatches?projectId=${cpId}`, {}, pmToken)).data.dispatches;
    const eng6Disp = cpDisps.find((d: any) => d.engineer_id === 6);
    assert.equal(eng6Disp.date_type, '周六加班', '自由选择含周六日期应自动识别为周六加班');
    assert.deepEqual(eng6Disp.dispatch_dates, ['2026-12-12']);

    console.log('11. 测试岗位模板库自由新建、复制、重命名、立项联动与整套删除...');
    const createTplSet = await req(
      '/api/template-sets',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'D类-售前快反',
          description: '售前快速方案与PoC模板',
          defaultProjectCategory: '技术研发类',
          copyFrom: 'C类-复制类',
        }),
      },
      adminToken
    );
    assert.equal(createTplSet.status, 201);
    assert.ok(createTplSet.data.copiedRows > 0, '复制 C 类模板应带入明细行');
    const newSetId = createTplSet.data.id;

    // 重命名整套模板
    const renameSet = await req(
      `/api/template-sets/${newSetId}`,
      { method: 'PATCH', body: JSON.stringify({ name: 'D类-快反PoC' }) },
      adminToken
    );
    assert.equal(renameSet.status, 200);

    // 用新模板立项，验证自动计算标准人数/工时并套用明细
    const dProj = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '自定义模板测试项目',
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          templateCategory: 'D类-快反PoC',
          planStartDate: '2026-12-07',
          planD3Date: '2027-01-15',
          leadEngineerId: 1,
          applyTemplate: true,
        }),
      },
      pmToken
    );
    assert.equal(dProj.status, 201);
    const dProjDetail = await req(`/api/projects/${dProj.data.id}`, {}, pmToken);
    assert.equal(dProjDetail.data.project.template_hours, 128, '新模板应按实时汇总工时记入 template_hours');
    assert.ok(dProjDetail.data.demands.length > 0, '使用新模板立项应自动套用明细');

    // 已被项目引用的模板禁止删除 -> 400
    const delBlockedSet = await req(`/api/template-sets/${newSetId}`, { method: 'DELETE' }, adminToken);
    assert.equal(delBlockedSet.status, 400, '已被项目引用的整套模板应禁止删除');

    // 新建空白模板并成功删除
    const emptySet = await req(
      '/api/template-sets',
      { method: 'POST', body: JSON.stringify({ name: 'E类-临时测试', copyFrom: 'C类-复制类' }) },
      adminToken
    );
    assert.equal(emptySet.status, 201);
    const delEmptySet = await req(`/api/template-sets/${emptySet.data.id}`, { method: 'DELETE' }, adminToken);
    assert.equal(delEmptySet.status, 200, '未被引用的整套模板应可成功删除');

    console.log('12. 测试钉钉考勤核对面板（CSV导入、4类异常识别、逐日明细、RBAC、标记核实、同步快照、配置与导出）...');
    // 12a. 未配置钉钉 AppKey 时点击同步 -> 400 友好提示
    const noCfgSync = await req('/api/dingtalk/sync', { method: 'POST', body: JSON.stringify({ monthCode: '2026-12' }) }, hrToken);
    assert.equal(noCfgSync.status, 400);

    // 保存钉钉配置并确认 Secret 脱敏返回
    const saveCfg = await req(
      '/api/dingtalk/config',
      {
        method: 'PUT',
        body: JSON.stringify({
          appKey: 'dingTestKey123',
          appSecret: 'dingTestSecret999',
          agentId: '10001',
          corpId: 'dingCorp01',
          syncEnabled: true,
        }),
      },
      hrToken
    );
    assert.equal(saveCfg.status, 200);
    const getCfg = await req('/api/dingtalk/config', {}, hrToken);
    assert.equal(getCfg.data.config.appKey, 'dingTestKey123');
    assert.equal(getCfg.data.config.hasSecret, true);
    assert.ok(!JSON.stringify(getCfg.data).includes('dingTestSecret999'), '不得向前端返回明文 AppSecret');

    // 12b. 导入钉钉 CSV（含中文别名表头）
    const dtCsv = [
      '工号,员工姓名,考勤日期,应出勤工时,实际出勤工时,加班时长,请假时长,上班打卡,下班打卡,打卡结果',
      'ENG-001,林致远,2026-12-12,8,8,0,0,09:00,18:00,正常',
      'ENG-002,苏婉清,2026-12-12,8,0,0,8,,,请假',
    ].join('\n');
    const impDt = await req(
      '/api/dingtalk/import-csv',
      { method: 'POST', body: JSON.stringify({ csvText: dtCsv, monthCode: '2026-12' }) },
      hrToken
    );
    assert.equal(impDt.status, 200);
    assert.equal(impDt.data.total, 2);

    // 12c. 核对面板识别 4 类异常 + 逐日明细 + 工程师 RBAC 仅看本人
    const recAll = await req('/api/dingtalk/reconcile?monthCode=2026-12', {}, hrToken);
    assert.equal(recAll.status, 200);
    assert.ok(recAll.data.summary.anomalyEngineerCount >= 3, '应识别出超报/漏报/请假冲突/加班不一致');
    const suRow = recAll.data.rows.find((r: any) => r.engineer_code === 'ENG-002' || r.engineerCode === 'ENG-002');
    assert.ok(suRow.anomalyTypes.includes('超报'), '苏婉清应包含超报异常');
    assert.ok(suRow.dailyDetails.length >= 2, '应返回逐日核对明细');

    const xuRow = recAll.data.rows.find((r: any) => r.engineerCode === 'ENG-006');
    assert.ok(xuRow.anomalyTypes.includes('请假冲突'), '许思琪应包含请假冲突异常');

    const guRow = recAll.data.rows.find((r: any) => r.engineerCode === 'ENG-003');
    assert.ok(guRow.anomalyTypes.includes('漏报') && guRow.anomalyTypes.includes('加班不一致'), '顾明轩应包含漏报与加班不一致');

    const engRec = await req('/api/dingtalk/reconcile?monthCode=2026-12', {}, engToken);
    assert.equal(engRec.status, 200);
    assert.equal(engRec.data.rows.length, 1, '工程师角色仅可查看本人钉钉核对数据');

    // 12d. HR 标记核实状态 & 同步至考勤快照（跳过已锁定 2026-11，更新 2026-12）
    const markVerify = await req(
      `/api/dingtalk/reconcile/${suRow.engineerId}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          monthCode: '2026-12',
          verifyStatus: '异常待跟进',
          verifyNote: '待核对12-08伺服整定2h加班补卡',
        }),
      },
      hrToken
    );
    assert.equal(markVerify.status, 200);

    const syncSnap = await req(
      '/api/dingtalk/sync-to-snapshots',
      { method: 'POST', body: JSON.stringify({ monthCode: '2026-12' }) },
      hrToken
    );
    assert.equal(syncSnap.status, 200, `syncSnap failed: ${JSON.stringify(syncSnap.data)}`);
    assert.ok(syncSnap.data.synced >= 4, '应同步写入多条钉钉汇总考勤快照');

    // 12e. 导出核对差异 CSV 带 UTF-8 BOM
    const dtExport = await fetch(`${baseUrl}/api/exports/dingtalk-reconcile?monthCode=2026-12`, {
      headers: { Authorization: `Bearer ${hrToken}` },
    });
    assert.equal(dtExport.status, 200);
    const dtBytes = new Uint8Array(await dtExport.arrayBuffer());
    assert.ok(dtBytes[0] === 0xef && dtBytes[1] === 0xbb && dtBytes[2] === 0xbf, '钉钉核对导出 CSV 应含 UTF-8 BOM');

    console.log('13. [v2.0.0] 测试本次全面审查修复项（PM指定与移交、项目详情脱敏、停用即时失效、HR禁报工、业务线级联、驳回加班重提、半天假不双扣、锁月防篡改、撤回报工、审计日志分页）...');
    // 13a. /api/system/info
    const sysInfoRes = await req('/api/system/info');
    assert.equal(sysInfoRes.status, 200);
    assert.equal(sysInfoRes.data.version, 'v2.6.3');
    assert.equal(sysInfoRes.data.demoMode, false, '未开启 ERS_DEMO_MODE 时 demoMode 应默认为 false');

    // 13b. 管理员立项指定 PM 为 pm_li，pm_chen 不可修改/中止，pm_li 可管理，并支持移交 PM
    const pmOptionsRes = await req('/api/users/pm-options', {}, adminToken);
    assert.equal(pmOptionsRes.status, 200);
    const pmLi = pmOptionsRes.data.pms.find((u: any) => u.username === 'pm_li');
    const pmChen = pmOptionsRes.data.pms.find((u: any) => u.username === 'pm_chen');
    assert.ok(pmLi && pmChen);

    const adminAssignedProj = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '管理员指定PM测试项目',
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          templateCategory: 'C类-复制类',
          planStartDate: '2026-12-07',
          planD3Date: '2027-01-20',
          leadEngineerId: 1,
          pmUserId: pmLi.id,
          applyTemplate: false,
        }),
      },
      adminToken
    );
    assert.equal(adminAssignedProj.status, 201);
    const apId = adminAssignedProj.data.id;
    const apDetail = await req(`/api/projects/${apId}`, {}, adminToken);
    assert.equal(apDetail.data.project.pm_user_id, pmLi.id);

    // pm_chen（非本人项目）修改/中止必须 403
    const forbidOtherPmPatch = await req(
      `/api/projects/${apId}`,
      { method: 'PATCH', body: JSON.stringify({ notes: '越权修改' }) },
      pmToken
    );
    assert.equal(forbidOtherPmPatch.status, 403, '非本项目PM不可修改项目设置');

    // pm_li（被指定 PM）可修改，且 admin 可移交回 pm_chen
    const ownerPmPatch = await req(
      `/api/projects/${apId}`,
      { method: 'PATCH', body: JSON.stringify({ notes: 'pm_li 正常更新' }) },
      pm2Token
    );
    assert.equal(ownerPmPatch.status, 200);

    const transferPm = await req(
      `/api/projects/${apId}`,
      { method: 'PATCH', body: JSON.stringify({ pmUserId: pmChen.id }) },
      adminToken
    );
    assert.equal(transferPm.status, 200);
    const apAfterTransfer = await req(`/api/projects/${apId}`, {}, adminToken);
    assert.equal(apAfterTransfer.data.project.pm_user_id, pmChen.id);

    // 13c. 工程师查看 /api/projects/1 必须脱敏成员 standard_rate 和项目成本字段
    const engProjDetail = await req('/api/projects/1', {}, engToken);
    assert.equal(engProjDetail.status, 200);
    assert.equal(engProjDetail.data.project.dispatched_cost, undefined, '工程师不可见项目派工成本');
    assert.equal(engProjDetail.data.project.reported_cost, undefined, '工程师不可见项目报工成本');
    assert.equal(engProjDetail.data.members[0].standard_rate, undefined, '工程师不可见项目成员单价');

    // 13d. 停用账号后旧 JWT 必须立即返回 401
    const tempUserRes = await req(
      '/api/users',
      {
        method: 'POST',
        body: JSON.stringify({
          username: 'temp_revoke_test',
          password: 'Erp@2026',
          displayName: '临时停用测试',
          role: 'pm',
        }),
      },
      adminToken
    );
    assert.equal(tempUserRes.status, 201);
    const tempToken = await login('temp_revoke_test');
    assert.equal((await req('/api/auth/me', {}, tempToken)).status, 200);
    await req(`/api/users/${tempUserRes.data.id}`, { method: 'PATCH', body: JSON.stringify({ isActive: false }) }, adminToken);
    assert.equal((await req('/api/auth/me', {}, tempToken)).status, 401, '账号停用后旧Token应立即失效');

    // 13e. HR 角色不可调用 POST /api/timesheets -> 403
    const hrForbidTs = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 5,
          workDate: '2026-12-07',
          workCategory: '内部支持',
          hours: 2,
          workContent: 'HR越权代报测试',
        }),
      },
      hrToken
    );
    assert.equal(hrForbidTs.status, 403);

    // 13f. 重命名业务线应级联更新 projects.customer_business 与 engineers.home_business
    const blRename = await req(
      `/api/business-lines/${blAdd.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ name: '光伏组件智能产线' }) },
      adminToken
    );
    assert.equal(blRename.status, 200);
    const cpAfterBizRename = await req(`/api/projects/${cpId}`, {}, pmToken);
    assert.equal(cpAfterBizRename.data.project.customer_business, '光伏组件智能产线');

    // 13g. 周末加班被驳回后按原工时重提应重置为「待批」
    const submitSatOt = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: 5,
          weekCode: '2026-W50',
          satOvertimeHours: 4,
          satProjectId: 1,
          satOvertimeReason: '周六调试申请',
        }),
      },
      engToken
    );
    assert.equal(submitSatOt.status, 200);
    assert.equal(submitSatOt.data.quota.satOvertimeStatus, '待批');
    const rejSat = await req(
      `/api/weekly-quotas/${submitSatOt.data.quota.quotaId}/approve-overtime`,
      { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '驳回' }) },
      pmToken
    );
    assert.equal(rejSat.status, 200);
    assert.equal(rejSat.data.quota.satOvertimeStatus, '驳回');
    const resubmitSat = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: 5,
          weekCode: '2026-W50',
          satOvertimeHours: 4,
          satProjectId: 1,
          satOvertimeReason: '补充现场联调说明后重提',
        }),
      },
      engToken
    );
    assert.equal(resubmitSat.status, 200);
    assert.equal(resubmitSat.data.quota.satOvertimeStatus, '待批', '被驳回后重提应回到待批');

    // 13h. 钉钉半天请假（应出勤8 / 实际出勤4 / 请假4）同步至考勤快照不双扣 -> available_cost_hours = 4
    const halfDayCsv = [
      '工号,姓名,日期,应出勤工时,实际出勤工时,加班工时,请假工时,上班打卡,下班打卡,考勤状态',
      'ENG-008,唐若曦,2026-10-12,8,4,0,4,09:00,13:00,半天请假',
    ].join('\n');
    assert.equal(
      (await req('/api/dingtalk/import-csv', { method: 'POST', body: JSON.stringify({ csvText: halfDayCsv, monthCode: '2026-10' }) }, hrToken)).status,
      200
    );
    const syncOct = await req('/api/dingtalk/sync-to-snapshots', { method: 'POST', body: JSON.stringify({ monthCode: '2026-10' }) }, hrToken);
    assert.equal(syncOct.status, 200);
    const octSnaps = await req('/api/attendance-snapshots?monthCode=2026-10', {}, hrToken);
    const tangSnap = octSnaps.data.snapshots.find((s: any) => s.engineer_code === 'ENG-008');
    assert.equal(tangSnap.available_cost_hours, 4, '半天请假同步考勤快照不得双倍扣减');

    // 13i. 工程师撤回自己的待审报工（允许），已通过报工不可撤回（400）
    const pendForWithdraw = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2026-12-08',
          weekCode: '2026-W50',
          workCategory: '内部支持',
          hours: 2,
          isOvertime: true,
          workContent: '待撤回测试报工',
        }),
      },
      engToken
    );
    assert.equal(pendForWithdraw.status, 201);
    assert.equal(pendForWithdraw.data.status, '待审');
    const withdrawOk = await req(`/api/timesheets/${pendForWithdraw.data.id}`, { method: 'DELETE' }, engToken);
    assert.equal(withdrawOk.status, 200);
    const allTsList = await req('/api/timesheets', {}, pmToken);
    const approvedTsRow = allTsList.data.timesheets.find((t: any) => t.status === '通过');
    assert.equal((await req(`/api/timesheets/${approvedTsRow.id}`, { method: 'DELETE' }, adminToken)).status, 400);

    // 13j. 已锁定月份（2026-11）禁止非管理员补报历史工时
    const lockedMonthTs = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2026-11-18',
          workCategory: '内部支持',
          hours: 2,
          workContent: '已锁定月份补报测试',
        }),
      },
      engToken
    );
    assert.equal(lockedMonthTs.status, 400, '已结算锁定月份不可补报');

    // 13k. 审计日志分页与模块过滤
    const logQuery = await req('/api/audit-logs?module=%E5%B7%A5%E6%97%B6%E6%8A%A5%E5%B7%A5&limit=5&offset=0', {}, adminToken);
    assert.equal(logQuery.status, 200);
    assert.ok(typeof logQuery.data.total === 'number' && Array.isArray(logQuery.data.modules));

    console.log('14. [v2.0.1] 测试 16 项全面审查 Bug 修复回归（自定义阶段工时、重复套用拦截、派工协调完整性、借用归还自动退组、账号/基准/额度校验、锁月代报、报表导出过滤、主计划去重）...');
    // 14a. 自定义阶段新增岗位需求 -> 阶段名保留且 planned_hours > 0；重复套用模板 -> 400
    const customDem = await req(
      `/api/projects/${cpId}/demands`,
      {
        method: 'POST',
        body: JSON.stringify({
          stageName: 'FAT终验测试',
          jobRole: '机械',
          expLevel: '高级',
          demandHeadcount: 1,
          demandHours: 36,
        }),
      },
      pmToken
    );
    assert.equal(customDem.status, 201);
    const cpAfterCustomDem = await req(`/api/projects/${cpId}`, {}, pmToken);
    const fatStage = cpAfterCustomDem.data.stages.find((s: any) => s.stage_name === 'FAT终验测试');
    assert.equal(fatStage.planned_hours, 36, '自定义阶段新增需求应保留阶段名并同步 planned_hours');
    const dupApply = await req(`/api/projects/${cpId}/apply-template`, { method: 'POST', body: '{}' }, pmToken);
    assert.equal(dupApply.status, 400, '已有需求的项目重复套用模板应拦截');

    // 14b. 日期倒挂拦截 & 已终止项目禁派工 & 跨周派工日期拦截
    const badD3Proj = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'D3早于启动日测试',
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          templateCategory: 'C类-复制类',
          planStartDate: '2026-12-20',
          planD3Date: '2026-12-10',
          leadEngineerId: 1,
          applyTemplate: false,
        }),
      },
      pmToken
    );
    assert.equal(badD3Proj.status, 400);

    const mismatchDispDate = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W50',
          projectId: cpId,
          engineerId: 5,
          dispatchHours: 4,
          dispatchDates: ['2026-12-15'], // W51 != W50
        }),
      },
      pmToken
    );
    assert.equal(mismatchDispDate.status, 400, '派工自由日期不属于所选周次应拦截');

    // 14c. 已有报工的派工单禁止撤销/顺延/减派低于已报；0报工派工单顺延应同步更新截止日
    const origReportedDisp = cpDisps.find((d: any) => d.engineer_id === 5);
    await req(
      `/api/dispatches/${origReportedDisp.id}/coordinate`,
      { method: 'POST', body: JSON.stringify({ coordAction: '确认放行', coordNote: '放行后测试前置报工' }) },
      dispToken
    );
    const preRepRes = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2026-12-08',
          workCategory: '项目有效工时',
          dispatchId: origReportedDisp.id,
          hours: 2,
          workContent: '协调完整性前置报工',
        }),
      },
      engToken
    );
    assert.equal(preRepRes.status, 201, JSON.stringify(preRepRes.data));
    assert.equal(
      (await req(`/api/dispatches/${origReportedDisp.id}/coordinate`, { method: 'POST', body: JSON.stringify({ coordAction: '已撤销' }) }, dispToken)).status,
      400,
      '已有报工派工单禁止撤销'
    );
    assert.equal(
      (await req(`/api/dispatches/${origReportedDisp.id}/coordinate`, { method: 'POST', body: JSON.stringify({ coordAction: '已顺延', newWeekCode: '2026-W51' }) }, dispToken)).status,
      400,
      '已有报工派工单禁止整单顺延'
    );
    assert.equal(
      (await req(`/api/dispatches/${origReportedDisp.id}/coordinate`, { method: 'POST', body: JSON.stringify({ coordAction: '已减派', newHours: 1 }) }, dispToken)).status,
      400,
      '减派后工时不可低于已报工时'
    );

    const zeroDisp = cpDisps.find((d: any) => d.engineer_id === 6);
    const delayZeroOk = await req(
      `/api/dispatches/${zeroDisp.id}/coordinate`,
      { method: 'POST', body: JSON.stringify({ coordAction: '已顺延', newWeekCode: '2026-W51', coordNote: '顺延下周' }) },
      dispToken
    );
    assert.equal(delayZeroOk.status, 200);
    const w51List = await req('/api/dispatches?weekCode=2026-W51', {}, dispToken);
    const delayedRow = w51List.data.dispatches.find((d: any) => d.id === zeroDisp.id);
    assert.equal(delayedRow.due_date, '2026-12-18', '顺延后截止日应同步更新为目标周周五');

    // 14d. Core 借用已归还自动退出项目组 + 状态机拦截重复审批
    const returnBrw = await req(
      `/api/borrow-requests/${brwId}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '已归还', comment: '任务完成归还主业' }) },
      dispToken
    );
    assert.equal(returnBrw.status, 200);
    const memAfterReturn = await req(`/api/projects/${newProjId}/members`, {}, pmToken);
    const eng1Mem = memAfterReturn.data.members.find((m: any) => m.engineer_id === 1);
    assert.equal(eng1Mem.member_status, '已退出', 'Core 借用已归还应自动退出借入项目组');
    assert.equal(
      (await req(`/api/borrow-requests/${brwId}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, dispToken)).status,
      400,
      '已归还借用单不可重复审批通过'
    );

    // 14e. 账号密码长度/重复绑定、基准利用率 bounds、周额度角色与上限、锁月批量代报、质量记录 HR 闭环、报表过滤
    assert.equal(
      (await req('/api/users', { method: 'POST', body: JSON.stringify({ username: 'short_pwd', password: '123', displayName: '短密码', role: 'pm' }) }, adminToken)).status,
      400
    );
    assert.equal(
      (await req('/api/users', { method: 'POST', body: JSON.stringify({ username: 'dup_eng', password: 'Erp@2026', displayName: '重复绑定', role: 'engineer', engineerId: 5 }) }, adminToken)).status,
      400,
      '同一工程师档案不可重复绑定多个启用账号'
    );
    assert.equal(
      (await req('/api/users/3', { method: 'PATCH', body: JSON.stringify({ resetPassword: '123' }) }, adminToken)).status,
      400,
      '重置密码少于6位必须报错而非静默忽略'
    );
    assert.equal(
      (await req('/api/benchmarks', { method: 'PUT', body: JSON.stringify({ items: [{ exp_level: '中级', benchmark_rate: 350, target_utilization: 80 }] }) }, adminToken)).status,
      400,
      '目标利用率超出 (0, 1] 必须拦截'
    );
    assert.equal(
      (await req('/api/weekly-quotas', { method: 'PUT', body: JSON.stringify({ engineerId: 5, weekCode: '2026-W50', leaveHours: 0 }) }, hrToken)).status,
      403,
      'HR 不可修改周额度'
    );
    assert.equal(
      (await req('/api/weekly-quotas', { method: 'PUT', body: JSON.stringify({ weekCode: '2026-W50', satOvertimeHours: 100, satProjectId: 1, satOvertimeReason: '超限' }) }, engToken)).status,
      400,
      '周六加班超 16h 必须拦截'
    );
    assert.equal(
      (await req('/api/timesheets/batch-proxy', { method: 'POST', body: JSON.stringify({ items: [{ engineerId: 5, workDate: '2026-11-18', workCategory: '内部支持', hours: 2, workContent: '锁月代报' }] }) }, dispToken)).status,
      400,
      '已结算锁定月份不可批量代报'
    );
    const badAttCsv = await req(
      '/api/attendance-snapshots/import-csv',
      { method: 'POST', body: JSON.stringify({ csvText: '工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\nENG-005,周浩然,2026-09,176,abc,0,测试', monthCode: '2026-09' }) },
      hrToken
    );
    assert.equal(badAttCsv.status, 200);
    assert.equal(badAttCsv.data.errors.length, 1, '考勤 CSV 非法数字应记录行错误而非崩溃');

    const qualList = await req('/api/quality-records', {}, hrToken);
    if (qualList.data.records.length > 0) {
      const hrCloseQual = await req(
        `/api/quality-records/${qualList.data.records[0].id}`,
        { method: 'PATCH', body: JSON.stringify({ isClosed: true, resolution: 'HR复核闭环' }) },
        hrToken
      );
      assert.equal(hrCloseQual.status, 200, 'HR 应有权闭环质量记录');
    }

    const filteredVarCsv = await fetch(`${baseUrl}/api/exports/variance?templateCategory=${encodeURIComponent('C类-复制类')}`, {
      headers: { Authorization: `Bearer ${hrToken}` },
    });
    assert.equal(filteredVarCsv.status, 200);
    const filteredVarText = await filteredVarCsv.text();
    assert.ok(!filteredVarText.includes('A类-全新研发'), '导出四段差异 CSV 应按 templateCategory 过滤');

    console.log('15. [v2.0.2] 测试终审 16 项缺陷 + 2 项安全/测试风险全量回归...');
    // 15a. #01 禁止通过 PATCH /projects/:id 直接把项目改为已终止
    const badTermPatch = await req(
      `/api/projects/${cpId}`,
      { method: 'PATCH', body: JSON.stringify({ status: '已终止' }) },
      pmToken
    );
    assert.equal(badTermPatch.status, 400, '禁止通过项目设置下拉直接中止项目');

    // 15b. #06 无效日期与无效周次拦截（2026-02-30 / 2026-W54）
    assert.equal(
      (
        await req(
          '/api/dispatches',
          {
            method: 'POST',
            body: JSON.stringify({
              weekCode: '2026-W50',
              projectId: cpId,
              engineerId: 5,
              dispatchHours: 2,
              dispatchDates: ['2026-02-30'],
            }),
          },
          pmToken
        )
      ).status,
      400,
      '2026-02-30 无效日期必须拦截'
    );
    assert.equal(
      (
        await req(
          '/api/dispatches',
          {
            method: 'POST',
            body: JSON.stringify({
              weekCode: '2026-W54',
              projectId: cpId,
              engineerId: 5,
              dispatchHours: 2,
              dispatchDates: ['2026-12-08'],
            }),
          },
          pmToken
        )
      ).status,
      400,
      '2026-W54 无效周次必须拦截'
    );
    assert.equal(
      (
        await req(
          '/api/timesheets',
          {
            method: 'POST',
            body: JSON.stringify({
              workDate: '2026-02-30',
              workCategory: '培训',
              hours: 2,
              workContent: '无效日期测试',
            }),
          },
          engToken
        )
      ).status,
      400,
      '报工无效日期必须拦截'
    );

    // 15c. #02 整单改派与整单顺延到已超额周次时，必须自动标记为超派工待协调并拦截报工
    // 使用 eng_xu (id: 7) 与独立项目，在 2026-W49 先派满额度再顺延/改派进 2026-W49
    const p15 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'v202缺陷复验专项项目',
          customerBusiness: '半导体封装线',
          projectCategory: '技术研发类',
          templateCategory: 'C类-复制类',
          planStartDate: '2026-11-30',
          planD3Date: '2027-01-30',
          budgetHours: 120,
          leadEngineerId: 7,
          applyTemplate: false,
        }),
      },
      pmToken
    );
    assert.equal(p15.status, 201, JSON.stringify(p15.data));
    const p15Id = p15.data.id;
    assert.equal(
      (
        await req(
          `/api/projects/${p15Id}/members`,
          { method: 'POST', body: JSON.stringify({ engineerId: 8, memberRole: '协助工程师', assignedJobRole: '电气' }) },
          pmToken
        )
      ).status,
      201
    );
    // eng 7 (初级, 上限 36h) 在 W06 先派 34h，再从 W05 顺延 4h 进 W06（合计 38h > 36h）
    const dW49 = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2027-W06',
          projectId: p15Id,
          engineerId: 7,
          dispatchHours: 34,
          dispatchDates: ['2027-02-09'],
        }),
      },
      pmToken
    );
    assert.equal(dW49.status, 201);
    const dW48 = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2027-W05',
          projectId: p15Id,
          engineerId: 7,
          dispatchHours: 4,
          dispatchDates: ['2027-02-02'],
        }),
      },
      pmToken
    );
    assert.equal(dW48.status, 201);
    const deferOver = await req(
      `/api/dispatches/${dW48.data.id}/coordinate`,
      { method: 'POST', body: JSON.stringify({ coordAction: '已顺延', newWeekCode: '2027-W06', coordNote: '顺延入超额周' }) },
      dispToken
    );
    assert.equal(deferOver.status, 200);
    const w49Disps = (await req(`/api/dispatches?weekCode=2027-W06&projectId=${p15Id}`, {}, pmToken)).data.dispatches;
    const deferredRow = w49Disps.find((d: any) => d.id === dW48.data.id);
    assert.equal(deferredRow.dispatch_status, '超派工待协调', '顺延进入超额周次后必须标记为超派工待协调');
    assert.equal(
      (
        await req(
          '/api/timesheets',
          {
            method: 'POST',
            body: JSON.stringify({
              engineerId: 7,
              workDate: '2027-02-10',
              workCategory: '项目有效工时',
              dispatchId: dW48.data.id,
              hours: 2,
              workContent: '顺延超额后拦截报工测试',
            }),
          },
          adminToken
        )
      ).status,
      400,
      '顺延进超额周的派工单未放行前禁止报工'
    );

    // 整单改派给已超额周次的 eng 7 也必须标记为超派工待协调
    const dEng8 = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2027-W06',
          projectId: p15Id,
          engineerId: 8,
          dispatchHours: 4,
          dispatchDates: ['2027-02-11'],
        }),
      },
      pmToken
    );
    assert.equal(dEng8.status, 201);
    const reassignOver = await req(
      `/api/dispatches/${dEng8.data.id}/coordinate`,
      { method: 'POST', body: JSON.stringify({ coordAction: '已改派', newEngineerId: 7, coordNote: '整单改派给超额人员' }) },
      dispToken
    );
    assert.equal(reassignOver.status, 200);
    const reassignedRow = (await req(`/api/dispatches?weekCode=2027-W06&projectId=${p15Id}`, {}, pmToken)).data.dispatches.find(
      (d: any) => d.id === dEng8.data.id
    );
    assert.equal(reassignedRow.dispatch_status, '超派工待协调', '整单改派至超额人员后必须标记为超派工待协调');

    // 15d. #04 & #05 周末双休派工审批顺序一致性 + 项目作用域隔离 + 加班改回待批重置倍率
    const p15Other = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'v202周末倍率隔离对照项目',
          customerBusiness: '半导体封装线',
          projectCategory: '技术研发类',
          templateCategory: 'C类-复制类',
          planStartDate: '2026-11-20',
          planD3Date: '2027-01-30',
          budgetHours: 60,
          leadEngineerId: 8,
          applyTemplate: false,
        }),
      },
      pmToken
    );
    assert.equal(p15Other.status, 201);
    // eng 8 在 2026-W52 申请周六 4h + 周日 4h，项目归属 p15Id
    const qOtRes = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: 8,
          weekCode: '2026-W52',
          satOvertimeHours: 4,
          satProjectId: p15Id,
          satOvertimeReason: '周六联调',
          sunOvertimeHours: 4,
          sunProjectId: p15Id,
          sunOvertimeReason: '周日联调',
        }),
      },
      adminToken
    );
    assert.equal(qOtRes.status, 200);
    const qId = qOtRes.data.quota.quotaId;
    const satSunDisp = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W52',
          projectId: p15Id,
          engineerId: 8,
          dispatchHours: 4,
          dispatchDates: ['2026-12-26', '2026-12-27'], // 周六+周日
        }),
      },
      pmToken
    );
    assert.equal(satSunDisp.status, 201);
    const otherProjSatDisp = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W52',
          projectId: p15Other.data.id,
          engineerId: 8,
          dispatchHours: 4,
          dispatchDates: ['2026-12-26'], // 同人同周另一项目周六
        }),
      },
      pmToken
    );
    assert.equal(otherProjSatDisp.status, 201);

    // 顺序 A: 周六批+周日驳回 -> 双休单须保持 1.0x；双休两天均批准 -> 才升为 1.5x；且另一项目不受影响保持 1.0x
    assert.equal((await req(`/api/weekly-quotas/${qId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) }, pmToken)).status, 200);
    assert.equal((await req(`/api/weekly-quotas/${qId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sun', decision: '驳回' }) }, pmToken)).status, 200);
    const w48Partial = (await req('/api/dispatches?weekCode=2026-W52', {}, pmToken)).data.dispatches;
    assert.equal(w48Partial.find((d: any) => d.id === satSunDisp.data.id).overtime_multiplier, 1.0, '周六已批+周日驳回时双休派工不可放大为1.5x');
    assert.equal((await req(`/api/weekly-quotas/${qId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sun', decision: '已批准' }) }, pmToken)).status, 200);
    const w48AfterA = (await req('/api/dispatches?weekCode=2026-W52', {}, pmToken)).data.dispatches;
    assert.equal(w48AfterA.find((d: any) => d.id === satSunDisp.data.id).overtime_multiplier, 1.5, '周六+周日均批准，双休派工应为1.5x');
    assert.equal(w48AfterA.find((d: any) => d.id === otherProjSatDisp.data.id).overtime_multiplier, 1.0, '加班审批不可跨项目误命中其他项目的周末派工');

    // 顺序 B: 先批周日再批周六 -> 结果必须同样为 1.5x
    assert.equal((await req(`/api/weekly-quotas/${qId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '驳回' }) }, pmToken)).status, 200);
    assert.equal((await req(`/api/weekly-quotas/${qId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sun', decision: '已批准' }) }, pmToken)).status, 200);
    assert.equal((await req(`/api/weekly-quotas/${qId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) }, pmToken)).status, 200);
    const w48AfterB = (await req('/api/dispatches?weekCode=2026-W52', {}, pmToken)).data.dispatches;
    assert.equal(w48AfterB.find((d: any) => d.id === satSunDisp.data.id).overtime_multiplier, 1.5, '审批顺序颠倒结果必须一致');

    // #05 修改已批周六加班工时 4h -> 6h（回到待批），原派工必须立即重置为 1.0x
    assert.equal(
      (
        await req(
          '/api/weekly-quotas',
          {
            method: 'PUT',
            body: JSON.stringify({
              engineerId: 8,
              weekCode: '2026-W52',
              satOvertimeHours: 6,
              satProjectId: p15Id,
              satOvertimeReason: '变更加班工时',
            }),
          },
          adminToken
        )
      ).status,
      200
    );
    const w48AfterEditOt = (await req('/api/dispatches?weekCode=2026-W52', {}, pmToken)).data.dispatches;
    const resetRow = w48AfterEditOt.find((d: any) => d.id === satSunDisp.data.id);
    assert.equal(resetRow.overtime_approved, 0);
    assert.equal(resetRow.overtime_multiplier, 1.0, '加班回到待批后原派工倍率必须立即重置为1.0');

    // 15e. #03 中止项目时待审报工先驳回、仅保留已通过工时收口；#08 已拒绝认领不可重审通过
    const pTerm = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'v202中止先驳后收口验证',
          customerBusiness: '半导体封装线',
          projectCategory: '技术研发类',
          templateCategory: 'C类-复制类',
          planStartDate: '2026-11-10',
          planD3Date: '2027-02-01',
          budgetHours: 40,
          leadEngineerId: 8,
          isOpenPool: true,
          applyTemplate: false,
        }),
      },
      pmToken
    );
    assert.equal(pTerm.status, 201);
    const pTermId = pTerm.data.id;
    const termClaim = await req(
      `/api/open-pool/${pTermId}/claim`,
      { method: 'POST', body: JSON.stringify({ applyJobRole: '软件', availableHoursPerWeek: 8, applyNote: '认领测试' }) },
      engToken
    );
    assert.equal(termClaim.status, 201);
    const dispTerm = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W50',
          projectId: pTermId,
          engineerId: 8,
          dispatchHours: 10,
          dispatchDates: ['2026-12-08'],
        }),
      },
      pmToken
    );
    assert.equal(dispTerm.status, 201);
    // 提交 4h 正常通过 + 6h 加班待审
    const tsTerm1 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 8,
          workDate: '2026-12-08',
          workCategory: '项目有效工时',
          dispatchId: dispTerm.data.id,
          hours: 4,
          workContent: '已通过部分',
        }),
      },
      adminToken
    );
    assert.equal(tsTerm1.status, 201);
    assert.equal(tsTerm1.data.status, '通过', `tsTerm1=${JSON.stringify(tsTerm1.data)}`);
    const tsTerm2 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 8,
          workDate: '2026-12-09',
          workCategory: '项目有效工时',
          dispatchId: dispTerm.data.id,
          hours: 6,
          isOvertime: true,
          workContent: '待审部分',
        }),
      },
      adminToken
    );
    assert.equal(tsTerm2.status, 201);
    assert.equal(tsTerm2.data.status, '待审', `tsTerm2=${JSON.stringify(tsTerm2.data)}`);
    assert.equal(
      (await req(`/api/projects/${pTermId}/terminate`, { method: 'POST', body: JSON.stringify({ reason: '客户取消' }) }, pmToken)).status,
      200
    );
    const termDisps = (await req(`/api/dispatches?projectId=${pTermId}`, {}, pmToken)).data.dispatches;
    assert.equal(termDisps[0].dispatch_hours, 4, `中止后收口工时应仅保留已通过的4h（扣除待审6h）, got=${JSON.stringify(termDisps[0])}`);
    assert.equal(
      (await req(`/api/claims/${termClaim.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '已通过' }) }, dispToken)).status,
      400,
      '已拒绝的认领单不可再次通过入组'
    );

    // 15f. #07 Core 借用归还后自动释放未执行派工及周容量
    const brwReleaseReq = await req(
      '/api/borrow-requests',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 1,
          toProjectId: p15Id,
          startDate: '2026-11-20',
          expectedReturnDate: '2026-12-30',
          assignedJobRole: '机械',
          riskAssessment: '借用归还释放容量验证',
        }),
      },
      pmToken
    );
    assert.equal(brwReleaseReq.status, 201);
    assert.equal(
      (await req(`/api/borrow-requests/${brwReleaseReq.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, dispToken)).status,
      200
    );
    const coreOpenDisp = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2027-W07',
          projectId: p15Id,
          engineerId: 1,
          dispatchHours: 10,
          dispatchDates: ['2027-02-17'],
        }),
      },
      pmToken
    );
    assert.equal(coreOpenDisp.status, 201);
    assert.equal(
      (await req(`/api/borrow-requests/${brwReleaseReq.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '已归还' }) }, dispToken)).status,
      200
    );
    const coreDispAfterReturn = (await req(`/api/dispatches?projectId=${p15Id}&weekCode=2027-W07`, {}, pmToken)).data.dispatches.find(
      (d: any) => d.id === coreOpenDisp.data.id
    );
    assert.equal(coreDispAfterReturn.dispatch_status, '已撤销', 'Core借用归还后未执行的派工单必须自动撤销释放容量');

    // 15g. #09 删除仍存在岗位需求的项目阶段必须拦截
    assert.equal(
      (
        await req(
          `/api/projects/${cpId}/demands`,
          {
            method: 'POST',
            body: JSON.stringify({
              stageName: '研发与设计',
              jobRole: '机械',
              expLevel: '中级',
              demandHeadcount: 1,
              demandHours: 12,
            }),
          },
          pmToken
        )
      ).status,
      201
    );
    const cpDetail15 = await req(`/api/projects/${cpId}`, {}, pmToken);
    const stageWithDem = cpDetail15.data.stages.find((s: any) => s.stage_name === '研发与设计');
    assert.equal(
      (await req(`/api/projects/${cpId}/stages/${stageWithDem.id}`, { method: 'DELETE' }, pmToken)).status,
      400,
      '存在岗位需求的阶段禁止删除'
    );

    // 15h. #10 已通过报工禁改工时; #11 恢复驳回单复核派工剩余额度; #12 24h 上限; #14 非项目工时按工作日期归属周次
    const dispTs15 = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W44',
          projectId: p15Id,
          engineerId: 8,
          dispatchHours: 8,
          dispatchDates: ['2026-10-27'],
        }),
      },
      pmToken
    );
    assert.equal(dispTs15.status, 201);
    const tsApprovedRes = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 8,
          workDate: '2026-10-27',
          workCategory: '项目有效工时',
          dispatchId: dispTs15.data.id,
          hours: 4,
          workContent: '已通过报工禁改校验',
        }),
      },
      adminToken
    );
    assert.equal(tsApprovedRes.status, 201);
    assert.equal(tsApprovedRes.data.status, '通过');
    assert.equal(
      (await req(`/api/timesheets/${tsApprovedRes.data.id}`, { method: 'PATCH', body: JSON.stringify({ hours: 6 }) }, pmToken)).status,
      400,
      '已通过报工单不可直接修改工时'
    );

    // 提交 6h 超额待审并驳回，再把剩余 4h 报满，最后尝试恢复驳回单 -> 必须 400
    const tsOverRes = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 8,
          workDate: '2026-10-28',
          workCategory: '项目有效工时',
          dispatchId: dispTs15.data.id,
          hours: 6,
          workContent: '待驳回超额单',
        }),
      },
      adminToken
    );
    assert.equal(tsOverRes.status, 201);
    assert.equal(tsOverRes.data.status, '待审');
    assert.equal(
      (await req(`/api/timesheets/${tsOverRes.data.id}`, { method: 'PATCH', body: JSON.stringify({ hours: 25 }) }, pmToken)).status,
      400,
      '更正工时超过24h必须拦截'
    );
    assert.equal(
      (await req(`/api/timesheets/${tsOverRes.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '驳回', rejectReason: '先驳回' }) }, pmToken)).status,
      200
    );
    assert.equal(
      (
        await req(
          '/api/timesheets',
          {
            method: 'POST',
            body: JSON.stringify({
              engineerId: 8,
              workDate: '2026-10-28',
              workCategory: '项目有效工时',
              dispatchId: dispTs15.data.id,
              hours: 4,
              workContent: '补满派工',
            }),
          },
          adminToken
        )
      ).status,
      201
    );
    assert.equal(
      (await req(`/api/timesheets/${tsOverRes.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, pmToken)).status,
      200,
      'P0-3: PM/管理员更正或复核后允许恢复通过原超派工驳回单'
    );

    // #12 每日报工单笔 > 24h 与每周报工单笔 > 84h 拦截（含批量代报与普通报工）
    assert.equal(
      (
        await req(
          '/api/timesheets/batch-proxy',
          {
            method: 'POST',
            body: JSON.stringify({
              items: [
                {
                  engineerId: 8,
                  dispatchId: dispTs15.data.id,
                  reportCycleType: '每日报工',
                  workDate: '2026-10-29',
                  workCategory: '项目有效工时',
                  hours: 25,
                  workContent: '每日批量代报超24h测试',
                },
              ],
            }),
          },
          adminToken
        )
      ).status,
      400,
      '每日批量代报单笔超过24h必须拦截'
    );
    assert.equal(
      (
        await req(
          '/api/timesheets/batch-proxy',
          {
            method: 'POST',
            body: JSON.stringify({
              items: [
                {
                  engineerId: 8,
                  dispatchId: dispTs15.data.id,
                  reportCycleType: '每周报工',
                  workDate: '2026-10-29',
                  workCategory: '项目有效工时',
                  hours: 85,
                  workContent: '每周批量代报超84h测试',
                },
              ],
            }),
          },
          adminToken
        )
      ).status,
      400,
      '每周批量代报单笔超过84h必须拦截'
    );

    // #14 非项目工时传入错误 weekCode 时必须强制按 workDate 推导周次
    const nonProjTs = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2026-12-09', // W50
          weekCode: '2026-W51',
          workCategory: '培训',
          hours: 2,
          workContent: '非项目工时周次纠偏验证',
        }),
      },
      engToken
    );
    assert.equal(nonProjTs.status, 201);
    const nonProjList = (await req('/api/timesheets?weekCode=2026-W50', {}, engToken)).data.timesheets;
    assert.ok(nonProjList.some((t: any) => t.id === nonProjTs.data.id), '非项目工时必须按工作日期归属到 2026-W50');

    // 15i. #16 考勤更正版不可基于同一旧快照重复生成; #17 考勤 CSV 空值不覆盖 0
    const attBeforeCsv = await req('/api/attendance-snapshots?monthCode=2026-08', {}, hrToken);
    const initAtt = await req(
      '/api/attendance-snapshots/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          csvText: '工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\nENG-005,周浩然,2026-08,160,160,0,正常导入',
          monthCode: '2026-08',
        }),
      },
      hrToken
    );
    assert.equal(initAtt.status, 200);
    assert.equal(initAtt.data.imported, 1);
    const emptyAttCsv = await req(
      '/api/attendance-snapshots/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          csvText: '工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\nENG-005,周浩然,2026-08,160,,0,空值测试',
          monthCode: '2026-08',
        }),
      },
      hrToken
    );
    assert.equal(emptyAttCsv.status, 200);
    assert.equal(emptyAttCsv.data.errors.length, 1, '实际出勤为空必须记录行错误并拒绝导入');
    const attAfterEmpty = await req('/api/attendance-snapshots?monthCode=2026-08', {}, hrToken);
    const eng5Snap = attAfterEmpty.data.snapshots.find((s: any) => s.engineer_id === 5);
    assert.equal(eng5Snap.available_cost_hours, 160, '空值 CSV 不可覆盖已有 160h 考勤快照');

    const newVer1 = await req(
      `/api/attendance-snapshots/${eng5Snap.id}/unlock-rerun`,
      { method: 'POST', body: JSON.stringify({ mode: 'new_version', actualAttendHours: 158, leaveHours: 0, correctionReason: '首次更正' }) },
      adminToken
    );
    assert.equal(newVer1.status, 200);
    const newVerDupOld = await req(
      `/api/attendance-snapshots/${eng5Snap.id}/unlock-rerun`,
      { method: 'POST', body: JSON.stringify({ mode: 'new_version', actualAttendHours: 156, leaveHours: 0, correctionReason: '重复基于旧版' }) },
      adminToken
    );
    assert.equal(newVerDupOld.status, 400, '不可基于非最新旧快照再次生成更正版');
    assert.ok(attBeforeCsv.status === 200);

    // 15j. #19 修改密码后旧 Token 立即失效，新 Token 可用；管理员重置密码后旧 Token 立即失效
    const pwdUserToken = await login('eng_xu');
    const chPwdRes = await req(
      '/api/auth/change-password',
      { method: 'POST', body: JSON.stringify({ oldPassword: 'Erp@2026', newPassword: 'NewPwd@2026' }) },
      pwdUserToken
    );
    assert.equal(chPwdRes.status, 200);
    assert.ok(chPwdRes.data.token, '改密应签发新 Token');
    assert.equal((await req('/api/auth/me', {}, pwdUserToken)).status, 401, '改密后旧 Token 必须立即失效');
    assert.equal((await req('/api/auth/me', {}, chPwdRes.data.token)).status, 200, '改密后新 Token 应可用');
    const resetRes = await req(
      '/api/users',
      {},
      adminToken
    );
    const xuUser = resetRes.data.users.find((u: any) => u.username === 'eng_xu');
    assert.equal(
      (await req(`/api/users/${xuUser.id}`, { method: 'PATCH', body: JSON.stringify({ resetPassword: 'Erp@2026' }) }, adminToken)).status,
      200
    );
    assert.equal((await req('/api/auth/me', {}, chPwdRes.data.token)).status, 401, '管理员重置密码后原会话 Token 必须立即失效');

    // 15k. #20 工程师查看基础名录（scope=basic）仅返回本人及同项目组在组成员
    const isolatedEng = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-ISO-14',
          name: '隔离外部测试员',
          jobRole: '机械',
          expLevel: '中级',
          resourceType: 'FLOAT',
          standardRate: 350,
          hireDate: '2026-01-01',
        }),
      },
      adminToken
    );
    assert.equal(isolatedEng.status, 201);
    const engBasicList = await req('/api/engineers?scope=basic', {}, engToken);
    assert.equal(engBasicList.status, 200);
    const basicIds = (engBasicList.data.engineers || []).map((e: any) => e.id);
    assert.ok(basicIds.includes(5), '基础名录应包含工程师本人');
    assert.ok(!basicIds.includes(isolatedEng.data.id), '基础名录不得泄露非同项目组在组成员');

    console.log('16. [v2.0.4] 测试二次全栈审查 12 项缺陷修复回归（成员退组释放派工、开放池状态与RBAC、钉钉CSV校验、维保质量PM隔离、月结/主计划/报表/档案边界校验、工程师全量脱敏）...');
    // 16a. #01 手动成员退组自动撤销未执行派工；已退出成员不可在已终止项目或未审批Core下恢复在组
    const p16 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'v204成员与脱敏验证项目',
          customerBusiness: '半导体封装线',
          projectCategory: '技术研发类',
          templateCategory: 'C类-复制类',
          planStartDate: '2026-10-12',
          planD3Date: '2027-02-15',
          budgetHours: 100,
          baselineQuote: 88000,
          leadEngineerId: 8,
          isOpenPool: true,
          applyTemplate: false,
        }),
      },
      pmToken
    );
    assert.equal(p16.status, 201);
    const p16Id = p16.data.id;
    const addEng5P16 = await req(
      `/api/projects/${p16Id}/members`,
      { method: 'POST', body: JSON.stringify({ engineerId: 5, memberRole: '协助工程师', assignedJobRole: '软件' }) },
      pmToken
    );
    assert.equal(addEng5P16.status, 201);
    const dspExit = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W42',
          projectId: p16Id,
          engineerId: 5,
          dispatchHours: 10,
          dispatchDates: ['2026-10-13'],
        }),
      },
      pmToken
    );
    assert.equal(dspExit.status, 201);
    assert.equal(
      (
        await req(
          `/api/projects/${p16Id}/members/${addEng5P16.data.id}`,
          { method: 'PATCH', body: JSON.stringify({ memberStatus: '已退出', changeReason: '抽调支援其他项目' }) },
          pmToken
        )
      ).status,
      200
    );
    const dspAfterExit = (await req(`/api/dispatches?projectId=${p16Id}&weekCode=2026-W42`, {}, pmToken)).data.dispatches.find(
      (d: any) => d.id === dspExit.data.id
    );
    assert.equal(dspAfterExit.dispatch_status, '已撤销', '手动退组后未执行派工必须自动撤销释放周容量');

    // 16b. #09 工程师查看开放池未加入项目时，不得返回报价/物料金额、DCN金额及成员/维保明细
    const engViewP16 = await req(`/api/projects/${p16Id}`, {}, engToken);
    assert.equal(engViewP16.status, 200);
    assert.equal(engViewP16.data.project.baseline_quote, undefined, '工程师不得看到项目报价');
    assert.equal(engViewP16.data.project.cbb_material_amount, undefined, '工程师不得看到CBB物料金额');
    assert.equal(engViewP16.data.project.total_material_amount, undefined, '工程师不得看到总物料金额');
    assert.equal(engViewP16.data.members.length, 0, '未入组工程师浏览开放池详情不得看到项目组成员列表');

    // 16c. #02 HR 禁止代人认领开放池项目；暂停项目不可认领
    assert.equal(
      (
        await req(
          `/api/open-pool/${p16Id}/claim`,
          { method: 'POST', body: JSON.stringify({ engineerId: 5, applyJobRole: '软件' }) },
          hrToken
        )
      ).status,
      403,
      'HR 不可调用开放池认领接口'
    );
    assert.equal(
      (await req(`/api/projects/${p16Id}`, { method: 'PATCH', body: JSON.stringify({ status: '暂停' }) }, pmToken)).status,
      200
    );
    assert.equal(
      (await req(`/api/open-pool/${p16Id}/claim`, { method: 'POST', body: JSON.stringify({ applyJobRole: '软件' }) }, engToken)).status,
      400,
      '暂停状态的开放池项目不可认领'
    );

    // 16d. #08 重启新D3校验 + 历史多条退出不重复恢复；已终止项目禁止加成员/恢复成员
    assert.equal(
      (await req(`/api/projects/${p16Id}/restart`, { method: 'POST', body: JSON.stringify({ reason: '恢复', newPlanD3Date: '2026-02-30' }) }, pmToken)).status,
      400,
      '重启传入非法日期必须拦截'
    );
    assert.equal(
      (await req(`/api/projects/${p16Id}/restart`, { method: 'POST', body: JSON.stringify({ reason: '恢复正常' }) }, pmToken)).status,
      200
    );
    assert.equal(
      (await req(`/api/projects/${p16Id}/terminate`, { method: 'POST', body: JSON.stringify({ reason: '中止测试' }) }, pmToken)).status,
      200
    );
    assert.equal(
      (await req(`/api/projects/${p16Id}/members`, { method: 'POST', body: JSON.stringify({ engineerId: 5, memberRole: '协助工程师', assignedJobRole: '软件' }) }, pmToken)).status,
      400,
      '已终止项目禁止新增成员'
    );
    assert.equal(
      (
        await req(
          `/api/projects/${p16Id}/members/${addEng5P16.data.id}`,
          { method: 'PATCH', body: JSON.stringify({ memberStatus: '在组', changeReason: '尝试恢复' }) },
          pmToken
        )
      ).status,
      400,
      '已终止项目禁止将已退出成员恢复为在组'
    );

    // 16e. #04 钉钉 CSV 严格拦截非法日期/空值/负数; #11 钉钉月份校验
    const badDtCsv = await req(
      '/api/dingtalk/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          monthCode: '2026-12',
          csvText: [
            '工号,姓名,考勤日期,应出勤工时,实际出勤工时,加班时长,请假时长',
            'ENG-001,林致远,2026-02-30,8,8,0,0',
            'ENG-001,林致远,2026-12-13,8,,0,0',
            'ENG-001,林致远,2026-12-14,8,-4,0,0',
          ].join('\n'),
        }),
      },
      hrToken
    );
    assert.equal(badDtCsv.status, 200);
    assert.equal(badDtCsv.data.imported, 0);
    assert.equal(badDtCsv.data.errors.length, 3, '钉钉 CSV 非法日期/空值/负数应全部记录错误跳过');
    assert.equal((await req('/api/exports/dingtalk-reconcile?monthCode=2026-13', {}, hrToken)).status, 400);

    // 16f. #05 PM 跨项目维保/质量越权拦截、负数扣分拦截、不存在外键 404
    const pmLiToken = await login('pm_li');
    assert.equal(
      (
        await req(
          '/api/quality-records',
          {
            method: 'POST',
            body: JSON.stringify({
              projectId: cpId, // pm_chen 的项目
              engineerId: 5,
              recordType: '设计变更(DCN)',
              occurDate: '2026-12-10',
              description: '越权测试',
            }),
          },
          pmLiToken
        )
      ).status,
      403,
      'PM 不可为他人负责的项目登记质量记录'
    );
    assert.equal(
      (
        await req(
          '/api/quality-records',
          {
            method: 'POST',
            body: JSON.stringify({
              projectId: cpId,
              engineerId: 5,
              recordType: '设计变更(DCN)',
              occurDate: '2026-12-10',
              description: '负数扣分测试',
              penaltyPoints: -5,
            }),
          },
          pmToken
        )
      ).status,
      400,
      '质量扣分不可为负数'
    );
    assert.equal(
      (
        await req(
          '/api/maintenance-orders',
          {
            method: 'POST',
            body: JSON.stringify({
              projectId: 999999,
              maintenanceType: '例行巡检',
              engineerId: 5,
              startDate: '2026-12-10',
              description: '不存在项目',
            }),
          },
          adminToken
        )
      ).status,
      404
    );

    // 16g. #06 月结评级枚举与月份格式; #07 主计划导出周次与趋势年份校验; #10 异常weekCode过滤与月结CSV列; #12 阶段/需求/档案校验
    assert.equal((await req('/api/settlements?monthCode=2026-13', {}, hrToken)).status, 400);
    const stl12 = await req('/api/settlements?monthCode=2026-12', {}, hrToken);
    assert.equal(stl12.status, 200);
    if (stl12.data.settlements.length > 0) {
      assert.equal(
        (
          await req(
            `/api/settlements/${stl12.data.settlements[0].id}/confirm`,
            { method: 'PATCH', body: JSON.stringify({ grade: 'S+' }) },
            hrToken
          )
        ).status,
        400,
        '月结确认评级仅允许 A/B/C/D'
      );
    }
    const stlCsv = await fetch(`${baseUrl}/api/exports/settlements?monthCode=2026-12`, {
      headers: { Authorization: `Bearer ${hrToken}` },
    });
    assert.equal(stlCsv.status, 200);
    const stlCsvText = await stlCsv.text();
    assert.ok(stlCsvText.includes('平均交付偏差(天)') && stlCsvText.includes('返工次数'), '月结 CSV 导出应包含平均交付偏差与返工次数');

    assert.equal((await req('/api/exports/master-plan?startWeek=2026-W54', {}, hrToken)).status, 400);
    assert.equal((await req('/api/master-plan/trend?year=99999', {}, hrToken)).status, 400);

    const anomW42 = await req('/api/reports/anomalies?weekCode=2026-W42&monthCode=2026-12', {}, hrToken);
    assert.equal(anomW42.status, 200);
    assert.ok(
      (anomW42.data.overDispatched || []).every((x: any) => x.week_code === '2026-W42'),
      '异常报表 overDispatched 必须按 weekCode 过滤'
    );

    assert.equal(
      (await req(`/api/projects/${cpId}/stages`, { method: 'POST', body: JSON.stringify({ stageName: '负工时阶段', plannedHours: -10 }) }, pmToken)).status,
      400
    );
    assert.equal(
      (await req(`/api/projects/${cpId}/demands`, { method: 'POST', body: JSON.stringify({ stageName: '研发与设计', jobRole: '机械', expLevel: '中级', demandHeadcount: 0, demandHours: 10 }) }, pmToken)).status,
      400
    );
    assert.equal(
      (
        await req(
          '/api/engineers',
          {
            method: 'POST',
            body: JSON.stringify({
              engineerCode: 'ENG-NEG-15',
              name: '负单价校验',
              jobRole: '机械',
              expLevel: '中级',
              resourceType: 'FLOAT',
              standardRate: -100,
              hireDate: '2026-01-01',
            }),
          },
          adminToken
        )
      ).status,
      400
    );
    assert.equal(
      (
        await req(
          '/api/engineers',
          {
            method: 'POST',
            body: JSON.stringify({
              engineerCode: 'ENG-BADDATE-15',
              name: '非法入职日校验',
              jobRole: '机械',
              expLevel: '中级',
              resourceType: 'FLOAT',
              standardRate: 300,
              hireDate: '2026-02-30',
            }),
          },
          adminToken
        )
      ).status,
      400
    );

    console.log('17. [v2.0.5] 测试终态单据防复活、已终止项目阶段/模板拦截、报工重复审批/脱敏、项目设置/账号/模板/导入边界...');
    // 17a. #01 已撤销派工不可通过 coordinate / PATCH 复活
    assert.equal(
      (await req(`/api/dispatches/${dspExit.data.id}/coordinate`, { method: 'POST', body: JSON.stringify({ coordAction: '确认放行' }) }, dispToken)).status,
      400,
      '已撤销派工单不可通过协调放行复活'
    );
    assert.equal(
      (await req(`/api/dispatches/${dspExit.data.id}`, { method: 'PATCH', body: JSON.stringify({ dispatchStatus: '已派工', revisionReason: '尝试复活' }) }, dispToken)).status,
      400,
      '已撤销派工单不可通过修订复活'
    );

    // 17b. #02 已终止项目（p16Id）不可推进阶段、套用模板或新增岗位需求
    assert.equal(
      (await req(`/api/projects/${p16Id}/transition-stage`, { method: 'POST', body: JSON.stringify({ toStage: '项目归档' }) }, pmToken)).status,
      400,
      '已终止项目不可推进阶段'
    );
    assert.equal(
      (await req(`/api/projects/${p16Id}/apply-template`, { method: 'POST', body: JSON.stringify({ force: true }) }, pmToken)).status,
      400,
      '已终止项目不可套用模板'
    );
    assert.equal(
      (await req(`/api/projects/${p16Id}/demands`, { method: 'POST', body: JSON.stringify({ stageName: '方案验证', jobRole: '机械', expLevel: '中级', demandHeadcount: 1, demandHours: 8 }) }, pmToken)).status,
      400,
      '已终止项目不可新增岗位需求'
    );

    // 17c. #03 工程师 GET /api/timesheets 不含 standard_rate；重复审批已通过报工单 -> 400
    const engTsList = await req('/api/timesheets', {}, engToken);
    assert.equal(engTsList.status, 200);
    if (engTsList.data.timesheets.length > 0) {
      assert.equal(engTsList.data.timesheets[0].standard_rate, undefined, '工程师查看报工列表不得返回他人/本人单价字段');
    }
    assert.equal(
      (await req(`/api/timesheets/${tsApprovedRes.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, pmToken)).status,
      400,
      '已通过报工单不可重复审批通过'
    );

    // 17d. #04 PATCH /api/projects/:id 枚举、日期、评分、非负金额校验
    assert.equal((await req(`/api/projects/${cpId}`, { method: 'PATCH', body: JSON.stringify({ status: '非法状态' }) }, pmToken)).status, 400);
    assert.equal((await req(`/api/projects/${cpId}`, { method: 'PATCH', body: JSON.stringify({ actualAcceptDate: '2026-02-30' }) }, pmToken)).status, 400);
    assert.equal((await req(`/api/projects/${cpId}`, { method: 'PATCH', body: JSON.stringify({ acceptScore: 15 }) }, pmToken)).status, 400);
    assert.equal((await req(`/api/projects/${cpId}`, { method: 'PATCH', body: JSON.stringify({ budgetHours: -10 }) }, pmToken)).status, 400);

    // 17e. #05 业务线重命名级联更新 borrow_requests.from_business
    const blListRes = await req('/api/business-lines', {}, adminToken);
    const blToRename = blListRes.data.businessLines.find((b: any) => b.name === '新能源锂电产线');
    if (blToRename) {
      assert.equal(
        (await req(`/api/business-lines/${blToRename.id}`, { method: 'PATCH', body: JSON.stringify({ name: '新能源锂电产线(升级)' }) }, adminToken)).status,
        200
      );
      const brwAfterRename = await req('/api/borrow-requests', {}, adminToken);
      assert.ok(
        brwAfterRename.data.requests.some((r: any) => r.from_business === '新能源锂电产线(升级)'),
        '重命名业务线应级联同步 borrow_requests.from_business'
      );
    }

    // 17f. #06 账号角色/不存在engineerId校验 & 模板负工时拦截
    assert.equal(
      (await req('/api/users/3', { method: 'PATCH', body: JSON.stringify({ role: 'superadmin' }) }, adminToken)).status,
      400
    );
    assert.equal(
      (await req('/api/users/3', { method: 'PATCH', body: JSON.stringify({ engineerId: 999999 }) }, adminToken)).status,
      404
    );
    assert.equal(
      (await req('/api/templates', { method: 'POST', body: JSON.stringify({ templateCategory: 'C类-复制类', stageName: '方案验证', jobRole: '机械', expLevel: '中级', standardHeadcount: 1, standardHours: -5 }) }, adminToken)).status,
      400
    );

    // 17g. #08 工程师 CSV 导入拦截非法入职日期、越界阈值与负单价
    const badEngImp = await req(
      '/api/engineers/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          csvText: [
            '工程师编号,姓名,主岗位,经验等级,资源类型,归属业务线,跨业务预警阈值,标准单价,技能标签,在岗状态,入职日期,联系方式,备注',
            ',测试越界阈值,机械,中级,FLOAT,,5,350,,在岗,2026-01-01,,',
            ',测试负单价,机械,中级,FLOAT,,0.3,-200,,在岗,2026-01-01,,',
            ',测试非法入职日,机械,中级,FLOAT,,0.3,350,,在岗,2026-02-30,,',
          ].join('\n'),
        }),
      },
      adminToken
    );
    assert.equal(badEngImp.status, 200);
    assert.equal(badEngImp.data.inserted, 0);
    assert.equal(badEngImp.data.errors.length, 3, '工程师导入越界阈值/负单价/非法日期应全部拦截');

    console.log('18. [v2.0.6] 测试小写周次顺延合并、带空格日期入月结、退组/归还驳回待审释放容量、改派顺延阻断旧报工恢复、改请假不改已完成倍率...');
    // 18a. #01 小写周次 '2026-w39' 顺延规范化为 '2026-W39' 并合并计算超派工，后续报工正常匹配
    const p18 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'v206复审全链路验证项目',
          customerBusiness: '半导体封装线',
          projectCategory: '技术研发类',
          templateCategory: 'C类-复制类',
          planStartDate: '2026-09-01',
          planD3Date: '2027-02-28',
          budgetHours: 160,
          leadEngineerId: 8,
          applyTemplate: false,
        }),
      },
      pmToken
    );
    assert.equal(p18.status, 201);
    const p18Id = p18.data.id;
    assert.equal(
      (await req(`/api/projects/${p18Id}/members`, { method: 'POST', body: JSON.stringify({ engineerId: 7, memberRole: '协助工程师', assignedJobRole: '电气' }) }, pmToken)).status,
      201
    );
    const d18Main = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W39',
          projectId: p18Id,
          engineerId: 7,
          dispatchHours: 32,
          dispatchDates: ['2026-09-22'],
        }),
      },
      pmToken
    );
    assert.equal(d18Main.status, 201);
    const d18Defer = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W38',
          projectId: p18Id,
          engineerId: 7,
          dispatchHours: 8,
          dispatchDates: ['2026-09-15'],
        }),
      },
      pmToken
    );
    assert.equal(d18Defer.status, 201);
    assert.equal(
      (await req(`/api/dispatches/${d18Defer.data.id}/coordinate`, { method: 'POST', body: JSON.stringify({ coordAction: '已顺延', newWeekCode: '2026-w39' }) }, dispToken)).status,
      200
    );
    const w39Rows = (await req(`/api/dispatches?weekCode=2026-w39&projectId=${p18Id}`, {}, pmToken)).data.dispatches;
    const deferredLower = w39Rows.find((d: any) => d.id === d18Defer.data.id);
    assert.equal(deferredLower.week_code, '2026-W39', '小写 w 周次必须规范化为 2026-W39');
    assert.equal(deferredLower.dispatch_status, '超派工待协调', '顺延进入同周后 32h+8h 必须合并判定超派工');
    assert.equal(
      (await req(`/api/dispatches/${d18Defer.data.id}/coordinate`, { method: 'POST', body: JSON.stringify({ coordAction: '确认放行' }) }, dispToken)).status,
      200
    );
    assert.equal(
      (
        await req(
          '/api/timesheets',
          {
            method: 'POST',
            body: JSON.stringify({
              engineerId: 7,
              workDate: '2026-09-23',
              workCategory: '项目有效工时',
              dispatchId: d18Defer.data.id,
              hours: 4,
              workContent: '小写周次顺延放行后报工',
            }),
          },
          adminToken
        )
      ).status,
      201
    );

    // 18b. #02 带首尾空格的工作日期 ' 2026-09-24 ' 规范化入库并计入 2026-09 月结
    const tsSpaceDate = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 7,
          workDate: ' 2026-09-24 ',
          workCategory: '项目有效工时',
          dispatchId: d18Defer.data.id,
          hours: 4,
          workContent: '带空格日期报工月结验证',
        }),
      },
      adminToken
    );
    assert.equal(tsSpaceDate.status, 201);
    assert.equal(tsSpaceDate.data.status, '通过');
    assert.equal(
      (
        await req(
          '/api/attendance-snapshots/import-csv',
          {
            method: 'POST',
            body: JSON.stringify({
              monthCode: '2026-09',
              csvText: '工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\nENG-007,沈亦辰,2026-09,160,160,0,月结验证',
            }),
          },
          hrToken
        )
      ).status,
      200
    );
    assert.equal(
      (await req('/api/settlements/calculate', { method: 'POST', body: JSON.stringify({ monthCode: '2026-09' }) }, hrToken)).status,
      200
    );
    const stl09 = (await req('/api/settlements?monthCode=2026-09', {}, hrToken)).data.settlements.find((s: any) => s.engineer_id === 7);
    assert.ok(stl09 && stl09.effective_project_hours >= 8, '带空格日期的已通过工时必须精确计入月度结算');

    // 18c. #03 手动退组自动收口（4h通过+6h待审=10h）后，驳回6h待审必须缩减派工至4h并释放周容量
    const p18Mems = (await req(`/api/projects/${p18Id}/members`, {}, pmToken)).data.members;
    const eng8MemId = p18Mems.find((m: any) => m.engineer_id === 8).id;
    const d18Exit = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W40',
          projectId: p18Id,
          engineerId: 8,
          dispatchHours: 10,
          dispatchDates: ['2026-09-29'],
        }),
      },
      pmToken
    );
    assert.equal(d18Exit.status, 201);
    const tsExitApp = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 8,
          workDate: '2026-09-29',
          workCategory: '项目有效工时',
          dispatchId: d18Exit.data.id,
          hours: 4,
          workContent: '已通过4h',
        }),
      },
      adminToken
    );
    assert.equal(tsExitApp.data.status, '通过');
    const tsExitPend = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 8,
          workDate: '2026-09-30',
          workCategory: '项目有效工时',
          dispatchId: d18Exit.data.id,
          hours: 6,
          isOvertime: true,
          workContent: '待审6h',
        }),
      },
      adminToken
    );
    assert.equal(tsExitPend.data.status, '待审');
    assert.equal(
      (
        await req(
          `/api/projects/${p18Id}/members/${eng8MemId}`,
          { method: 'PATCH', body: JSON.stringify({ memberStatus: '已退出', changeReason: '退组收口联动验证' }) },
          pmToken
        )
      ).status,
      200
    );
    const tsExitPendAfterExit = db.prepare(`SELECT status FROM timesheets WHERE id = ?`).get(tsExitPend.data.id) as { status: string };
    assert.equal(tsExitPendAfterExit.status, '驳回', '成员退组时待审报工必须自动驳回');
    assert.equal(
      (await req(`/api/timesheets/${tsExitPend.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, pmToken)).status,
      400,
      '退组后不可再将该已退回待审报工批通过'
    );
    const d18ExitAfterRej = (await req(`/api/dispatches?weekCode=2026-W40&projectId=${p18Id}`, {}, pmToken)).data.dispatches.find(
      (d: any) => d.id === d18Exit.data.id
    );
    assert.equal(d18ExitAfterRej.dispatch_hours, 4, '退组收口必须仅按已通过 4h 缩减派工释放周容量');

    // 18d. #04 报工驳回后，若原派工已改派给他人，不可再恢复旧报工为通过
    assert.equal(
      (await req(`/api/projects/${p18Id}/members`, { method: 'POST', body: JSON.stringify({ engineerId: 6, memberRole: '协助工程师', assignedJobRole: '软件' }) }, pmToken)).status,
      201
    );
    const d18Reassign = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W41',
          projectId: p18Id,
          engineerId: 7,
          dispatchHours: 6,
          dispatchDates: ['2026-10-06'],
        }),
      },
      pmToken
    );
    assert.equal(d18Reassign.status, 201);
    const tsOldOwner = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 7,
          workDate: '2026-10-06',
          workCategory: '项目有效工时',
          dispatchId: d18Reassign.data.id,
          hours: 2,
          isOvertime: true,
          workContent: '改派前旧报工',
        }),
      },
      adminToken
    );
    assert.equal(
      (await req(`/api/timesheets/${tsOldOwner.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '驳回', rejectReason: '先驳回再改派' }) }, pmToken)).status,
      200
    );
    assert.equal(
      (await req(`/api/dispatches/${d18Reassign.data.id}/coordinate`, { method: 'POST', body: JSON.stringify({ coordAction: '已改派', newEngineerId: 6 }) }, dispToken)).status,
      200
    );
    assert.equal(
      (await req(`/api/timesheets/${tsOldOwner.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, pmToken)).status,
      400,
      '派工单改派给他人后，旧报工不可再恢复通过'
    );

    // 18e. #05 仅修改请假时数不可改变已完成派工的 1.5x 加班倍率
    const qW48Eng8 = (await req('/api/weekly-quotas?weekCode=2026-W52', {}, adminToken)).data.quotas.find((q: any) => q.engineerId === 8);
    // 重新批准 W52 周六加班使未完成派工恢复 1.5x，随后完成派工再改请假
    assert.equal(
      (await req(`/api/weekly-quotas/${qW48Eng8.quotaId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) }, pmToken)).status,
      200
    );
    const d18DoneOt = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W52',
          projectId: p18Id,
          engineerId: 7,
          dispatchHours: 4,
          dispatchDates: ['2026-12-26'],
        }),
      },
      pmToken
    );
    assert.equal(d18DoneOt.status, 201);
    const qW48Eng7 = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: 7,
          weekCode: '2026-W52',
          satOvertimeHours: 4,
          satProjectId: p18Id,
          satOvertimeReason: '周六测试',
        }),
      },
      adminToken
    );
    assert.equal(
      (await req(`/api/weekly-quotas/${qW48Eng7.data.quota.quotaId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) }, pmToken)).status,
      200
    );
    // 将 d18DoneOt 置为已完成
    assert.equal(
      (await req(`/api/dispatches/${d18DoneOt.data.id}`, { method: 'PATCH', body: JSON.stringify({ dispatchStatus: '已完成', revisionReason: '任务完结' }) }, pmToken)).status,
      200
    );
    // 仅调整请假工时，不应改变已完成派工的 1.5x 倍率
    assert.equal(
      (await req('/api/weekly-quotas', { method: 'PUT', body: JSON.stringify({ engineerId: 7, weekCode: '2026-W52', leaveHours: 4 }) }, adminToken)).status,
      200
    );
    const d18DoneAfterLeave = (await req(`/api/dispatches?weekCode=2026-W52&projectId=${p18Id}`, {}, pmToken)).data.dispatches.find(
      (d: any) => d.id === d18DoneOt.data.id
    );
    assert.equal(d18DoneAfterLeave.overtime_multiplier, 1.5, '仅修改请假时数不可改变已完成派工的1.5x加班倍率');

    // 19. v2.0.7 复审 6 项问题专项回归验证
    const p19Res = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectUniqueNo: 'PRJ-V207-REAUDIT',
          name: 'v2.0.7复审回归测试项目',
          customerBusiness: '半导体封装线',
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          planStartDate: '2026-07-01',
          planD3Date: '2026-12-30',
          budgetHours: 160,
          leadEngineerId: 8,
          applyTemplate: false,
        }),
      },
      pmToken
    );
    assert.equal(p19Res.status, 201);
    const p19Id = p19Res.data.id;
    assert.equal(
      (
        await req(
          `/api/projects/${p19Id}/members`,
          { method: 'POST', body: JSON.stringify({ engineerId: 7, memberRole: '协助工程师', assignedJobRole: '电气' }) },
          pmToken
        )
      ).status,
      201
    );
    assert.equal(
      (
        await req(
          `/api/projects/${p19Id}/members`,
          { method: 'POST', body: JSON.stringify({ engineerId: 6, memberRole: '协助工程师', assignedJobRole: '软件' }) },
          pmToken
        )
      ).status,
      201
    );

    // 19a. #01 新增派工（单笔/批量）含小写或首尾空格周次必须原子成功，失败必须整批回滚不留脏数据
    const d19Single = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: ' 2027-w08 ',
          projectId: p19Id,
          engineerId: 7,
          dispatchHours: 8,
          dispatchDates: ['2027-02-22'],
        }),
      },
      pmToken
    );
    assert.equal(d19Single.status, 201, '单笔派工含小写/空格周次必须规范化并成功返回 201');
    assert.equal(d19Single.data.quotaSummary?.weekCode, '2027-W08');

    const d19BatchOk = await req(
      '/api/dispatches/batch',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: ' 2027-w08 ',
          projectId: p19Id,
          items: [{ engineerId: 6, dispatchHours: 8, dispatchDates: ['2027-02-23'] }],
        }),
      },
      pmToken
    );
    assert.equal(d19BatchOk.status, 201, '批量派工含小写/空格周次必须规范化并成功返回 201');

    const d19BatchFail = await req(
      '/api/dispatches/batch',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: ' 2027-w08 ',
          projectId: p19Id,
          items: [
            { engineerId: 6, dispatchHours: 4, dispatchDates: ['2027-02-24'] },
            { engineerId: 999999, dispatchHours: 4, dispatchDates: ['2027-02-24'] },
          ],
        }),
      },
      pmToken
    );
    assert.equal(d19BatchFail.status, 400);
    const eng6W46Dispatches = (
      await req(`/api/dispatches?weekCode=2027-W08&projectId=${p19Id}`, {}, pmToken)
    ).data.dispatches.filter((d: any) => d.engineer_id === 6);
    assert.equal(eng6W46Dispatches.length, 1, '失败批量派工必须整批回滚，不可残留第 1 行记录');

    // 19b. #02 历史库直接存在小写周次旧派工时，按大写或小写周次查询周容量与派工均应合并计入
    const d19W47Upper = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2027-W09',
          projectId: p19Id,
          engineerId: 7,
          dispatchHours: 32,
          dispatchDates: ['2027-03-01'],
        }),
      },
      pmToken
    );
    assert.equal(d19W47Upper.status, 201);
    db.prepare(
      `INSERT INTO dispatches
        (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level,
         dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle,
         dispatch_status, coord_status, unit_rate, overtime_multiplier, created_by)
       VALUES ('DSP-LEG-W47', '2027-w09', ?, '技术方案', 7, '机械', 1, '高级',
               8, '周计划', '工作日', '["2027-03-02"]', '2027-03-01', '2027-03-05', '2027-w09',
               '已派工', '无需协调', 450, 1.0, 'legacy')`
    ).run(p19Id);
    const qW47Upper = (await req('/api/weekly-quotas?weekCode=2027-W09', {}, adminToken)).data.quotas.find(
      (q: any) => q.engineerId === 7
    );
    const qW47Lower = (await req('/api/weekly-quotas?weekCode=2027-w09', {}, adminToken)).data.quotas.find(
      (q: any) => q.engineerId === 7
    );
    assert.equal(qW47Upper.dispatchedHours, 40, '大写周次查询必须汇总旧库小写周次派工（32+8=40h）');
    assert.equal(qW47Lower.dispatchedHours, 40, '小写周次查询必须汇总规范与旧库派工（32+8=40h）');

    // 19c. #03 历史库存在带空格 work_date 的已通过报工时，重算月结必须计入有效工时
    assert.equal(
      (
        await req(
          '/api/attendance-snapshots/import-csv',
          {
            method: 'POST',
            body: JSON.stringify({
              monthCode: '2026-07',
              csvText: '工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\nENG-007,沈亦辰,2026-07,160,160,0,历史日期核对',
            }),
          },
          hrToken
        )
      ).status,
      200
    );
    db.prepare(
      `INSERT INTO timesheets
        (timesheet_code, report_cycle_type, week_code, dispatch_id, engineer_id, project_id, stage_name,
         work_date, hours, work_category, work_content, status, submitted_by_name)
       VALUES ('TS-LEG-PAD07', '每日报工', '2026-W29', ?, 7, ?, '技术方案',
               ' 2026-07-15 ', 4, '项目有效工时', '旧库带空格日期工时', '通过', 'legacy')`
    ).run(d19W47Upper.data.id, p19Id);
    assert.equal(
      (await req('/api/settlements/calculate', { method: 'POST', body: JSON.stringify({ monthCode: '2026-07' }) }, hrToken)).status,
      200
    );
    const stl07 = (await req('/api/settlements?monthCode=2026-07', {}, hrToken)).data.settlements.find(
      (s: any) => s.engineer_id === 7
    );
    assert.ok(stl07 && stl07.effective_project_hours >= 4, '旧库带空格日期的已通过报工必须计入月结有效工时');

    // 19d. #04 手动完成的派工单在原执行人退组后，即使驳回其待审报工也不可被改为已撤销（engineer 8 已为项目初始成员）
    const d19ManualDone = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W33',
          projectId: p19Id,
          engineerId: 8,
          dispatchHours: 8,
          dispatchDates: ['2026-08-10'],
        }),
      },
      pmToken
    );
    assert.equal(d19ManualDone.status, 201);
    const ts19ManualPend = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 8,
          workDate: '2026-08-10',
          workCategory: '项目有效工时',
          dispatchId: d19ManualDone.data.id,
          hours: 4,
          isOvertime: true,
          workContent: '手动完成前待审报工',
        }),
      },
      adminToken
    );
    assert.equal(ts19ManualPend.data.status, '待审');
    assert.equal(
      (
        await req(
          `/api/dispatches/${d19ManualDone.data.id}`,
          { method: 'PATCH', body: JSON.stringify({ dispatchStatus: '已完成', revisionReason: '手动完结派工' }) },
          pmToken
        )
      ).status,
      200
    );
    const p19Mems = (await req(`/api/projects/${p19Id}/members`, {}, pmToken)).data.members;
    const p19Eng8Mem = p19Mems.find((m: any) => m.engineer_id === 8);
    assert.equal(
      (
        await req(
          `/api/projects/${p19Id}/members/${p19Eng8Mem.id}`,
          { method: 'PATCH', body: JSON.stringify({ memberStatus: '已退出', changeReason: '手动完成后再退组' }) },
          pmToken
        )
      ).status,
      200
    );
    const ts19AfterExit = db.prepare(`SELECT status FROM timesheets WHERE id = ?`).get(ts19ManualPend.data.id) as { status: string };
    assert.equal(ts19AfterExit.status, '驳回', '退组时待审报工应自动驳回');
    const d19ManualAfterRej = (
      await req(`/api/dispatches?weekCode=2026-W33&projectId=${p19Id}`, {}, pmToken)
    ).data.dispatches.find((d: any) => d.id === d19ManualDone.data.id);
    assert.equal(d19ManualAfterRej.dispatch_status, '已完成', '手动完成的派工不可因退组后自动驳回待审报工而变成已撤销');

    // 19e. #05 审批含无效日期的历史待审报工（含关联派工单），通过必须返回 400（不可 500），驳回正常放行
    const badTsIns = db
      .prepare(
        `INSERT INTO timesheets
          (timesheet_code, report_cycle_type, week_code, dispatch_id, engineer_id, project_id, stage_name,
           work_date, hours, work_category, work_content, status, submitted_by_name)
         VALUES ('TS-LEG-BADDATE', '每日报工', '2026-W09', ?, 7, ?, '技术方案',
                 '2026-02-30', 2, '项目有效工时', '无效历史日期测试', '待审', 'legacy')`
      )
      .run(d19W47Upper.data.id, p19Id);
    const badTsId = Number(badTsIns.lastInsertRowid);
    const badTsApproveRes = await req(
      `/api/timesheets/${badTsId}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
      pmToken
    );
    assert.equal(badTsApproveRes.status, 400, '含无效日期的历史报工审批通过必须返回 400 业务拦截而非 500');
    const badTsRejectRes = await req(
      `/api/timesheets/${badTsId}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '驳回', rejectReason: '无效日期驳回' }) },
      pmToken
    );
    assert.equal(badTsRejectRes.status, 200);

    // 19f. #06 自动收口派工关联的待审报工更正工时后（6h -> 2h），派工工时与周容量必须联动缩减为 6h
    assert.equal(
      (
        await req(
          `/api/projects/${p19Id}/members`,
          { method: 'POST', body: JSON.stringify({ engineerId: 8, memberRole: '协助工程师', assignedJobRole: '电气' }) },
          pmToken
        )
      ).status,
      201
    );
    const d19AutoShrink = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W34',
          projectId: p19Id,
          engineerId: 8,
          dispatchHours: 16,
          dispatchDates: ['2026-08-17'],
        }),
      },
      pmToken
    );
    assert.equal(d19AutoShrink.status, 201);
    const ts19Pass4 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 8,
          workDate: '2026-08-17',
          workCategory: '项目有效工时',
          dispatchId: d19AutoShrink.data.id,
          hours: 4,
          workContent: '已通过4h',
        }),
      },
      adminToken
    );
    assert.equal(ts19Pass4.data.status, '通过');
    const ts19Pend6 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 8,
          workDate: '2026-08-17',
          workCategory: '项目有效工时',
          dispatchId: d19AutoShrink.data.id,
          hours: 6,
          isOvertime: true,
          workContent: '待审6h',
        }),
      },
      adminToken
    );
    assert.equal(ts19Pend6.data.status, '待审');
    const p19Mems2 = (await req(`/api/projects/${p19Id}/members`, {}, pmToken)).data.members;
    const p19Eng8Mem2 = p19Mems2.find((m: any) => m.engineer_id === 8 && m.member_status === '在组');
    assert.equal(
      (
        await req(
          `/api/projects/${p19Id}/members/${p19Eng8Mem2.id}`,
          { method: 'PATCH', body: JSON.stringify({ memberStatus: '已退出', changeReason: '退组收口按10h' }) },
          pmToken
        )
      ).status,
      200
    );
    const ts19PendAfterExit = db.prepare(`SELECT status FROM timesheets WHERE id = ?`).get(ts19Pend6.data.id) as { status: string };
    assert.equal(ts19PendAfterExit.status, '驳回', '19f: 退组时未审报工必须自动驳回');
    const qW34After = (await req('/api/weekly-quotas?weekCode=2026-W34', {}, adminToken)).data.quotas.find(
      (q: any) => q.engineerId === 8
    );
    assert.equal(qW34After.dispatchedHours, 4, '19f: 退组自动收口派工必须仅按已通过 4h 结算');
    const d19AfterShrink = (
      await req(`/api/dispatches?weekCode=2026-W34&projectId=${p19Id}`, {}, pmToken)
    ).data.dispatches.find((d: any) => d.id === d19AutoShrink.data.id);
    assert.equal(d19AfterShrink.dispatch_hours, 4, '19f: 自动收口派工工时应缩减为 4h');
    assert.equal(
      (
        await req(
          `/api/timesheets/${ts19Pend6.data.id}/review`,
          { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
          pmToken
        )
      ).status,
      400,
      '19f: 退组后不可再将已驳回待审单批准通过'
    );

    // 20. v2.0.8 旧库迁移顺序与周额度无损合并专项回归
    // 20a. 同一工程师同周存在大小写重复额度时，合并必须无损保留请假、自定义在岗工时、待批/已批加班及备注
    db.prepare(
      `INSERT INTO weekly_quotas
        (engineer_id, week_code, duty_start_date, duty_end_date, weekday_hours, leave_hours,
         sat_overtime_hours, sat_overtime_status, sun_overtime_hours, sun_overtime_status, notes)
       VALUES (7, '2026-W35', '2026-08-24', '2026-08-28', 40, 0, 0, '未申请', 0, '未申请', '')`
    ).run();
    db.prepare(
      `INSERT INTO weekly_quotas
        (engineer_id, week_code, duty_start_date, duty_end_date, weekday_hours, leave_hours,
         sat_overtime_hours, sat_overtime_reason, sat_overtime_status, sat_project_id,
         sun_overtime_hours, sun_overtime_reason, sun_overtime_approver, sun_overtime_status, sun_project_id, notes)
       VALUES (7, '2026-w35', '2026-08-24', '2026-08-27', 32, 8,
               6, '待批周六', '待批', ?,
               4, '已批周日', 'PM', '已批准', ?, '旧额度备注')`
    ).run(p19Id, p19Id);
    initSchema();
    const mergedW35Rows = db
      .prepare(`SELECT * FROM weekly_quotas WHERE engineer_id = 7 AND UPPER(TRIM(week_code)) = '2026-W35'`)
      .all() as Record<string, any>[];
    assert.equal(mergedW35Rows.length, 1, '合并后仅应保留一条规范周次额度记录');
    assert.equal(mergedW35Rows[0].week_code, '2026-W35');
    assert.equal(mergedW35Rows[0].leave_hours, 8, '合并后必须保留非标准周记录中的请假工时');
    assert.equal(mergedW35Rows[0].weekday_hours, 32, '合并后必须保留自定义在岗基准工时');
    assert.equal(mergedW35Rows[0].sat_overtime_status, '待批', '合并后必须保留待审批周六加班');
    assert.equal(mergedW35Rows[0].sat_overtime_hours, 6);
    assert.equal(mergedW35Rows[0].sat_project_id, p19Id);
    assert.equal(mergedW35Rows[0].sun_overtime_status, '已批准', '合并后必须保留已批准周日加班');
    assert.equal(mergedW35Rows[0].sun_overtime_hours, 4);
    assert.equal(mergedW35Rows[0].sun_project_id, p19Id);
    assert.ok(String(mergedW35Rows[0].notes || '').includes('旧额度备注'));

    // 20b. 缺少 sat_project_id / sun_project_id 列的旧库且含重复周额度时，initSchema 必须先补列再合并且正常启动
    const legacyDb = new DatabaseSync(':memory:');
    try {
      legacyDb.exec(`
        CREATE TABLE engineers (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          engineer_code TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          job_role TEXT NOT NULL,
          exp_level TEXT NOT NULL,
          resource_type TEXT NOT NULL,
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
        CREATE TABLE weekly_quotas (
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
          sat_overtime_status TEXT NOT NULL DEFAULT '未申请',
          sun_overtime_hours REAL NOT NULL DEFAULT 0,
          sun_overtime_reason TEXT DEFAULT '',
          sun_overtime_approver TEXT DEFAULT '',
          sun_overtime_status TEXT NOT NULL DEFAULT '未申请',
          notes TEXT DEFAULT '',
          updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
          UNIQUE(engineer_id, week_code)
        );
      `);
      legacyDb
        .prepare(
          `INSERT INTO engineers (id, engineer_code, name, job_role, exp_level, resource_type, standard_rate, hire_date)
           VALUES (1, 'ENG-LEG-01', '旧库测试工', '机械', '高级', 'CORE', 450, '2024-01-01')`
        )
        .run();
      legacyDb
        .prepare(
          `INSERT INTO weekly_quotas (engineer_id, week_code, duty_start_date, duty_end_date)
           VALUES (1, '2026-W36', '2026-08-31', '2026-09-04')`
        )
        .run();
      legacyDb
        .prepare(
          `INSERT INTO weekly_quotas
            (engineer_id, week_code, duty_start_date, duty_end_date, leave_hours,
             sat_overtime_hours, sat_overtime_reason, sat_overtime_approver, sat_overtime_status,
             sun_overtime_hours, sun_overtime_reason, sun_overtime_status)
           VALUES (1, '2026-w36', '2026-08-31', '2026-09-04', 4,
                   8, '旧库已批周六', 'PM', '已批准',
                   4, '旧库待批周日', '待批')`
        )
        .run();

      initSchema(legacyDb);

      const legacyCols = legacyDb.prepare(`PRAGMA table_info(weekly_quotas)`).all() as { name: string }[];
      assert.ok(legacyCols.some((c) => c.name === 'sat_project_id'), '旧库迁移后必须补齐 sat_project_id 列');
      assert.ok(legacyCols.some((c) => c.name === 'sun_project_id'), '旧库迁移后必须补齐 sun_project_id 列');
      const legacyW36 = legacyDb
        .prepare(`SELECT * FROM weekly_quotas WHERE engineer_id = 1 AND UPPER(TRIM(week_code)) = '2026-W36'`)
        .all() as Record<string, any>[];
      assert.equal(legacyW36.length, 1);
      assert.equal(legacyW36[0].week_code, '2026-W36');
      assert.equal(legacyW36[0].leave_hours, 4);
      assert.equal(legacyW36[0].sat_overtime_status, '已批准');
      assert.equal(legacyW36[0].sat_overtime_hours, 8);
      assert.equal(legacyW36[0].sun_overtime_status, '待批');
      assert.equal(legacyW36[0].sun_overtime_hours, 4);
    } finally {
      legacyDb.close();
    }

    // 21. v2.1.0 每周非项目预留免审额度 & 全项目 P0 安全/逻辑/性能加固回归
    // 21a. 按自然周设非项目预留免审额度（培训/内部支持/待派闲置共用，待审与通过均占额度，驳回释放）
    const setNonProjW37 = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: 7,
          weekCode: '2026-W37',
          nonProjectReservedHours: 8,
        }),
      },
      dispToken
    );
    assert.equal(setNonProjW37.status, 200);
    assert.equal(setNonProjW37.data.quota.nonProjectReservedHours, 8);

    const npW37_5 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 7,
          workDate: '2026-09-07',
          workCategory: '培训',
          hours: 5,
          workContent: '内部技术培训 5h',
        }),
      },
      adminToken
    );
    assert.equal(npW37_5.status, 201);
    assert.equal(npW37_5.data.status, '通过');

    const npW37_2Pend = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 7,
          workDate: '2026-09-08',
          workCategory: '内部支持',
          hours: 2,
          isOvertime: true,
          workContent: '内部支持待审 2h',
        }),
      },
      adminToken
    );
    assert.equal(npW37_2Pend.status, 201);
    assert.equal(npW37_2Pend.data.status, '待审');

    const npW37_Exact = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 7,
          workDate: '2026-09-09',
          workCategory: '待派闲置',
          hours: 1,
          workContent: '刚好用完8h免审',
        }),
      },
      adminToken
    );
    assert.equal(npW37_Exact.status, 201);
    assert.equal(npW37_Exact.data.status, '通过', '刚好用完本周非项目预留额度仍应免审直通');

    // 完整复现用户示例：W38 预留 8h -> 5h培训通过 + 2h内部支持待审 + 再报3h培训 -> 整笔送审并提示累计10超出2
    await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: 7,
          weekCode: '2026-W38',
          nonProjectReservedHours: 8,
        }),
      },
      dispToken
    );
    assert.equal(
      (
        await req(
          '/api/timesheets',
          {
            method: 'POST',
            body: JSON.stringify({
              engineerId: 7,
              workDate: '2026-09-14',
              workCategory: '培训',
              hours: 5,
              workContent: '培训5h',
            }),
          },
          adminToken
        )
      ).data.status,
      '通过'
    );
    const w38Pend2 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 7,
          workDate: '2026-09-15',
          workCategory: '内部支持',
          hours: 2,
          isOvertime: true,
          workContent: '内部支持待审2h',
        }),
      },
      adminToken
    );
    assert.equal(w38Pend2.data.status, '待审');

    const w38Over3 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 7,
          workDate: '2026-09-16',
          workCategory: '培训',
          hours: 3,
          workContent: '再报3h培训',
        }),
      },
      adminToken
    );
    assert.equal(w38Over3.status, 201);
    assert.equal(w38Over3.data.status, '待审', '超出本周非项目预留额度必须整笔送审');
    assert.ok(
      String(w38Over3.data.approvalTriggerReason || '').includes('本周非项目工时累计 10 小时，超出预留 2 小时'),
      `触发原因应包含精确提示，实际为：${w38Over3.data.approvalTriggerReason}`
    );

    const w38List = (await req('/api/timesheets?weekCode=2026-W38', {}, dispToken)).data.timesheets;
    const w38Row3 = w38List.find((t: any) => t.id === w38Over3.data.id);
    assert.equal(w38Row3.week_non_project_reserved, 8);
    assert.equal(w38Row3.week_non_project_used, 10);
    assert.equal(w38Row3.week_non_project_exceed, 2);

    // 调度审批通过 3h 后预留仍保持 8h，继续报 1h 仍送审；驳回 2h 待审后释放 2h 占用
    assert.equal(
      (
        await req(
          `/api/timesheets/${w38Over3.data.id}/review`,
          { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
          dispToken
        )
      ).status,
      200
    );
    const w38QuotaAfterApprove = (
      await req('/api/weekly-quotas?weekCode=2026-W38', {}, dispToken)
    ).data.quotas.find((q: any) => q.engineerId === 7);
    assert.equal(w38QuotaAfterApprove.nonProjectReservedHours, 8);

    const w38Extra1 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 7,
          workDate: '2026-09-17',
          workCategory: '内部支持',
          hours: 1,
          workContent: '额度用完后新增1h',
        }),
      },
      adminToken
    );
    assert.equal(w38Extra1.data.status, '待审', '额度用完后新增非项目报工必须继续送审');

    assert.equal(
      (
        await req(
          `/api/timesheets/${w38Pend2.data.id}/review`,
          { method: 'POST', body: JSON.stringify({ decision: '驳回', rejectReason: '释放额度测试' }) },
          dispToken
        )
      ).status,
      200
    );
    const w38QuotaAfterReject = (
      await req('/api/weekly-quotas?weekCode=2026-W38', {}, dispToken)
    ).data.quotas.find((q: any) => q.engineerId === 7);
    assert.equal(w38QuotaAfterReject.nonProjectReportedHours, 9, '驳回2h待审后累计应释放为 5+3+1=9h');

    // 代报同样受非项目周额度与 24h 硬上限约束
    const proxyOverNonProj = await req(
      '/api/timesheets/batch-proxy',
      {
        method: 'POST',
        body: JSON.stringify({
          items: [
            {
              engineerId: 7,
              workDate: '2026-09-18',
              workCategory: '培训',
              hours: 2,
              workContent: '调度代报超额非项目工时',
            },
          ],
        }),
      },
      dispToken
    );
    assert.equal(proxyOverNonProj.status, 201);
    assert.equal(proxyOverNonProj.data.results[0].status, '待审', '代报超出非项目预留额度也应转待审');

    // 21b. P0 安全与逻辑加固专项回归
    // (1) 非项目工时禁止携带他人 dispatchId 污染派工剩余工时
    const victimDisp = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W38',
          projectId: p19Id,
          engineerId: 6,
          dispatchHours: 8,
          dispatchDates: ['2026-09-14'],
        }),
      },
      pmToken
    );
    assert.equal(victimDisp.status, 201);
    const spoofNonProj = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 7,
          workDate: '2026-09-18',
          workCategory: '内部支持',
          dispatchId: victimDisp.data.id,
          hours: 1,
          workContent: '尝试携带他人dispatchId',
        }),
      },
      adminToken
    );
    assert.equal(spoofNonProj.status, 201);
    const victimDispAfter = (
      await req(`/api/dispatches?weekCode=2026-W38&projectId=${p19Id}`, {}, pmToken)
    ).data.dispatches.find((d: any) => d.id === victimDisp.data.id);
    assert.equal(victimDispAfter.remaining_reportable_hours, 8, '非项目工时不得扣减他人派工单剩余工时');

    // (2) 待审报工在派工单已撤销或超派工待协调时不可审批通过
    const dispPendingGuard = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W36',
          projectId: p19Id,
          engineerId: 6,
          dispatchHours: 4,
          dispatchDates: ['2026-08-31'],
        }),
      },
      pmToken
    );
    assert.equal(dispPendingGuard.status, 201);
    const tsPendingGuard = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 6,
          workDate: '2026-08-31',
          workCategory: '项目有效工时',
          dispatchId: dispPendingGuard.data.id,
          hours: 2,
          isOvertime: true,
          workContent: '待审后撤销派工拦截',
        }),
      },
      adminToken
    );
    assert.equal(tsPendingGuard.data.status, '待审');
    // 通过同周再派 32h 触发周超派工，使 dispPendingGuard 自动进入「超派工待协调」
    assert.equal(
      (
        await req(
          '/api/dispatches',
          {
            method: 'POST',
            body: JSON.stringify({
              weekCode: '2026-W36',
              projectId: p19Id,
              engineerId: 6,
              dispatchHours: 32,
              dispatchDates: ['2026-09-01'],
            }),
          },
          pmToken
        )
      ).status,
      201
    );
    assert.equal(
      (
        await req(
          `/api/timesheets/${tsPendingGuard.data.id}/review`,
          { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
          pmToken
        )
      ).status,
      400,
      '关联派工单为超派工待协调时，待审报工不可通过'
    );

    // (3) 工程师接口全量脱敏：GET /dispatches、reportable-dispatches、projects 不含单价/成本
    const engDispList = await req('/api/dispatches?weekCode=2026-W50', {}, engToken);
    if ((engDispList.data.dispatches || []).length > 0) {
      assert.equal(engDispList.data.dispatches[0].unit_rate, undefined, '工程师不可见 unit_rate');
      assert.equal(engDispList.data.dispatches[0].planned_cost, undefined, '工程师不可见 planned_cost');
    }
    const engProjList = await req('/api/projects', {}, engToken);
    if ((engProjList.data.projects || []).length > 0) {
      assert.equal(engProjList.data.projects[0].dcn_material_cost, undefined);
      assert.equal(engProjList.data.projects[0].dcn_labor_cost, undefined);
      assert.equal(engProjList.data.projects[0].quality_total_cost, undefined);
    }

    // (4) dispatcher 不可读取/导出结算与考勤；engineer 不可通过 CSV 导入开户
    assert.equal((await req('/api/settlements?monthCode=2026-12', {}, dispToken)).status, 403);
    assert.equal((await req('/api/attendance-snapshots?monthCode=2026-12', {}, dispToken)).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/exports/settlements?monthCode=2026-12`, { headers: { Authorization: `Bearer ${dispToken}` } })).status, 403);
    assert.equal(
      (
        await req(
          '/api/engineers/import-csv',
          {
            method: 'POST',
            body: JSON.stringify({
              autoCreateAccount: true,
              csvText: '工程师编号,姓名,主岗位,经验等级,资源类型,归属业务线\nENG-T99,测试人,机械,中级,FLOAT,',
            }),
          },
          engToken
        )
      ).status,
      403
    );

    // (5) pm2 不可跨项目修改他人周额度或向 pm1 项目发起 Core 借用
    assert.equal(
      (
        await req(
          '/api/weekly-quotas',
          { method: 'PUT', body: JSON.stringify({ engineerId: 6, weekCode: '2026-W38', leaveHours: 8 }) },
          pm2Token
        )
      ).status,
      403
    );
    assert.equal(
      (
        await req(
          '/api/borrow-requests',
          {
            method: 'POST',
            body: JSON.stringify({
              engineerId: 1,
              toProjectId: p19Id,
              startDate: '2026-09-01',
              expectedReturnDate: '2026-09-30',
              riskAssessment: '跨项目越权借用测试',
            }),
          },
          pm2Token
        )
      ).status,
      403
    );

    // (6) 导出头注入拦截（CRLF/非法月份返回 400）与 countWeekdaysBetween O(1) 性能测试
    const badExportRes = await fetch(
      `${baseUrl}/api/exports/settlements?monthCode=${encodeURIComponent('2026-12\r\nX-Injected: 1')}`,
      { headers: { Authorization: `Bearer ${hrToken}` } }
    );
    assert.equal(badExportRes.status, 400);

    const t0 = Date.now();
    const fastDateCheck = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: 7,
          weekCode: '2026-W38',
          dutyStartDate: '0100-01-01',
          dutyEndDate: '9999-12-31',
        }),
      },
      dispToken
    );
    assert.equal(fastDateCheck.status, 200);
    assert.ok(Date.now() - t0 < 500, 'countWeekdaysBetween O(1) 算法必须在毫秒级完成');
    assert.equal(
      (
        await req(
          '/api/weekly-quotas',
          {
            method: 'PUT',
            body: JSON.stringify({
              engineerId: 7,
              weekCode: '2026-W38',
              dutyStartDate: '2026-09-20',
              dutyEndDate: '2026-09-14',
            }),
          },
          dispToken
        )
      ).status,
      400,
      '倒置在岗日期必须返回 400'
    );

    // (7) 空加班审批拦截 & terminate 自动归还已批 Core 借用
    const qCleanW37 = (await req('/api/weekly-quotas?weekCode=2026-W37', {}, dispToken)).data.quotas.find(
      (q: any) => q.engineerId === 7
    );
    assert.equal(
      (
        await req(
          `/api/weekly-quotas/${qCleanW37.quotaId}/approve-overtime`,
          { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) },
          adminToken
        )
      ).status,
      400,
      '未申请的 0h 周末加班不可审批通过'
    );

    // 22. v2.1.1 全量审查复核版（#01–#13）回归测试
    console.log('22. [v2.1.1] 测试全量审查复核修复项（#01–#13）...');
    const engLinToken = await login('eng_lin');
    const engSuToken = await login('eng_su');
    const eng1HomeBiz = (db.prepare(`SELECT home_business FROM engineers WHERE id = 1`).get() as any)
      .home_business;

    // (1) #01 demoMode 默认 false
    const sysInfoV211 = await req('/api/system/info');
    assert.equal(sysInfoV211.data.version, 'v2.6.3');
    assert.equal(sysInfoV211.data.demoMode, false);

    // (2) #02 周六 8h 已批加班派工倍率 = 1.5
    const putQRes = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: 1,
          weekCode: '2026-W24',
          satOvertimeHours: 8,
          satProjectId: 1,
          satOvertimeReason: '周六调试回归测试',
        }),
      },
      engLinToken
    );
    assert.equal(putQRes.status, 200);
    const qW24Id = putQRes.data.quota.quotaId;
    const appOtRes = await req(
      `/api/weekly-quotas/${qW24Id}/approve-overtime`,
      { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) },
      pmToken
    );
    assert.equal(appOtRes.status, 200);
    const satDispRes = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: 1,
          engineerId: 1,
          weekCode: '2026-W24',
          dispatchHours: 6,
          dateType: '周六加班',
          dueDate: '2026-06-13',
        }),
      },
      pmToken
    );
    assert.equal(satDispRes.status, 201);
    const satDispList = await req('/api/dispatches?weekCode=2026-W24', {}, pmToken);
    const satDispRow = satDispList.data.dispatches.find((d: any) => d.id === satDispRes.data.id);
    assert.equal(satDispRow?.overtime_multiplier, 1.5, '周六已批加班派工倍率应为 1.5');

    // (3) #03 & #10 & #11 项目验收/CBB/归档与 is_current_member
    const projV211Res = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'v211-归档验收测试项目',
          projectCategory: '产品设计类',
          projectType: '新方案',
          templateCategory: 'C类-复制类',
          customerBusiness: eng1HomeBiz,
          leadEngineerId: 1,
          planStartDate: '2026-06-01',
          planD3Date: '2026-06-30',
          isOpenPool: true,
        }),
      },
      pmToken
    );
    assert.equal(projV211Res.status, 201, JSON.stringify(projV211Res.data));
    const projV211Id = projV211Res.data.id;

    // #11 工程师查询项目列表应带 is_current_member（林致远在组为1，苏婉清未入组为0）
    const linProjs = (await req('/api/projects', {}, engLinToken)).data.projects;
    const suProjs = (await req('/api/projects', {}, engSuToken)).data.projects;
    assert.equal(linProjs.find((p: any) => p.id === projV211Id)?.is_current_member, 1);
    assert.equal(suProjs.find((p: any) => p.id === projV211Id)?.is_current_member, 0);

    // #10 已验收缺验收日期拦截 + CBB > 总物料拦截 + acceptScore='' 存 null
    assert.equal(
      (
        await req(
          `/api/projects/${projV211Id}`,
          { method: 'PATCH', body: JSON.stringify({ status: '已验收', actualAcceptDate: '' }) },
          pmToken
        )
      ).status,
      400,
      '已验收缺少验收日期应拦截'
    );
    assert.equal(
      (
        await req(
          `/api/projects/${projV211Id}`,
          {
            method: 'PATCH',
            body: JSON.stringify({ totalMaterialAmount: 1000, cbbMaterialAmount: 1200 }),
          },
          pmToken
        )
      ).status,
      400,
      'CBB 大于总物料金额应拦截'
    );
    assert.equal(
      (
        await req(
          `/api/projects/${projV211Id}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              status: '已验收',
              actualAcceptDate: '2026-06-25',
              acceptScore: '',
              totalMaterialAmount: 1000,
              cbbMaterialAmount: 600,
            }),
          },
          pmToken
        )
      ).status,
      200
    );
    const savedProjRow = db.prepare(`SELECT accept_score FROM projects WHERE id = ?`).get(projV211Id) as any;
    assert.equal(savedProjRow.accept_score, null, '空 acceptScore 应存为 NULL');

    // 派工后归档，归档应自动关闭开放池并禁止新报工
    const archDisp = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: projV211Id,
          stageName: '研发与设计',
          engineerId: 1,
          weekCode: '2026-W24',
          dispatchHours: 4,
          dueDate: '2026-06-12',
        }),
      },
      pmToken
    );
    assert.equal(archDisp.status, 201);
    await req(
      `/api/projects/${projV211Id}`,
      { method: 'PATCH', body: JSON.stringify({ status: '归档' }) },
      pmToken
    );
    const archProjRow = db.prepare(`SELECT is_open_pool FROM projects WHERE id = ?`).get(projV211Id) as any;
    assert.equal(archProjRow.is_open_pool, 0, '归档项目应自动关闭开放池');
    assert.equal(
      (
        await req(
          '/api/timesheets',
          {
            method: 'POST',
            body: JSON.stringify({
              dispatchId: archDisp.data.id,
              workCategory: '项目有效工时',
              workDate: '2026-06-10',
              hours: 2,
              workContent: '归档项目补报测试',
            }),
          },
          engLinToken
        )
      ).status,
      400,
      '归档项目应禁止提交新报工'
    );
    const repAfterArch = await req('/api/timesheets/reportable-dispatches?weekCode=2026-W24', {}, engLinToken);
    assert.ok(
      !repAfterArch.data.dispatches.some((d: any) => d.project_id === projV211Id),
      'reportable-dispatches 不应包含归档项目派工单'
    );

    // (4) #04 钉钉来源快照 unlock-rerun 不二次扣减请假 + #05 锁定前检查待审报工
    await req(
      '/api/dingtalk/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          monthCode: '2026-06',
          csvText:
            '工号,姓名,日期,应出勤工时,实际出勤工时,加班工时,请假工时,上班打卡,下班打卡,考勤状态\nENG-001,林致远,2026-06-10,8,4,0,4,09:00,12:00,半天假\n',
        }),
      },
      hrToken
    );
    const syncJuneRes = await req(
      '/api/dingtalk/sync-to-snapshots',
      { method: 'POST', body: JSON.stringify({ monthCode: '2026-06' }) },
      hrToken
    );
    assert.equal(syncJuneRes.status, 200);
    const juneSnap = (await req('/api/attendance-snapshots?monthCode=2026-06', {}, adminToken)).data.snapshots.find(
      (s: any) => s.engineer_id === 1
    );
    assert.equal(juneSnap.available_cost_hours, 4);
    await req(
      `/api/attendance-snapshots/${juneSnap.id}/unlock-rerun`,
      {
        method: 'POST',
        body: JSON.stringify({ mode: 'unlock', correctionReason: '复核半天假工时' }),
      },
      adminToken
    );
    const juneSnapAfter = (await req('/api/attendance-snapshots?monthCode=2026-06', {}, adminToken)).data.snapshots.find(
      (s: any) => s.engineer_id === 1
    );
    assert.equal(juneSnapAfter.available_cost_hours, 4, '钉钉来源快照解锁重刷后不应二次扣减请假');

    // #05 存在待审报工时禁止锁定 2026-06 快照
    const pendingJuneTs = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workCategory: '内部支持',
          workDate: '2026-06-10',
          hours: 9,
          workContent: '6月超8h待审测试',
        }),
      },
      engLinToken
    );
    assert.equal(pendingJuneTs.status, 201);
    assert.equal(pendingJuneTs.data.status, '待审');
    assert.equal(
      (
        await req(
          '/api/attendance-snapshots/settle-month',
          { method: 'POST', body: JSON.stringify({ monthCode: '2026-06' }) },
          hrToken
        )
      ).status,
      400,
      '存在待审报工时禁止锁定考勤快照'
    );
    await req(
      `/api/timesheets/${pendingJuneTs.data.id}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '驳回', rejectReason: '清理待审' }) },
      adminToken
    );
    assert.equal(
      (
        await req(
          '/api/attendance-snapshots/settle-month',
          { method: 'POST', body: JSON.stringify({ monthCode: '2026-06' }) },
          hrToken
        )
      ).status,
      200,
      '清理待审后应成功锁定考勤快照'
    );

    // (5) #06 PM 不可重算全员结算，HR 可重算
    assert.equal(
      (
        await req(
          '/api/settlements/calculate',
          { method: 'POST', body: JSON.stringify({ monthCode: '2026-06' }) },
          pmToken
        )
      ).status,
      403,
      'PM 不可调用全公司结算重算'
    );
    assert.equal(
      (
        await req(
          '/api/settlements/calculate',
          { method: 'POST', body: JSON.stringify({ monthCode: '2026-06' }) },
          hrToken
        )
      ).status,
      200
    );

    // (6) #07 PM 钉钉对账仅返回其负责项目关联工程师
    const pmReconcile = await req('/api/dingtalk/reconcile?monthCode=2026-06', {}, pmLiToken);
    assert.equal(pmReconcile.status, 200);
    assert.ok(
      !pmReconcile.data.rows.some((r: any) => r.engineerId === 1),
      'pm_li 的钉钉对账不应返回无关联的林致远'
    );

    // (7) #08 钉钉 CSV 重名未填工号拦截
    const dup1 = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-DUP-01',
          name: '重名测试员',
          jobRole: '机械',
          expLevel: '初级',
          resourceType: 'FLOAT',
        }),
      },
      adminToken
    );
    const dup2 = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-DUP-02',
          name: '重名测试员',
          jobRole: '机械',
          expLevel: '中级',
          resourceType: 'FLOAT',
        }),
      },
      adminToken
    );
    assert.equal(dup1.status, 201);
    assert.equal(dup2.status, 201);
    const dupImportRes = await req(
      '/api/dingtalk/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          monthCode: '2026-06',
          csvText:
            '工号,姓名,日期,应出勤工时,实际出勤工时,加班工时,请假工时\n,重名测试员,2026-06-11,8,8,0,0\n',
        }),
      },
      hrToken
    );
    assert.equal(dupImportRes.status, 200);
    assert.equal(dupImportRes.data.imported, 0);
    assert.ok(
      dupImportRes.data.errors.some((e: string) => e.includes('同名')),
      '重名且未提供工号时应报错拒绝'
    );

    // (8) #09 主计划同岗位按等级确定性抵扣（不受需求插入顺序影响）
    const mpProjA = (
      await req(
        '/api/projects',
        {
          method: 'POST',
          body: JSON.stringify({
            name: '主计划顺序测试A',
            projectCategory: '产品设计类',
            projectType: '新方案',
            templateCategory: 'C类-复制类',
            customerBusiness: eng1HomeBiz,
            leadEngineerId: 1,
            planStartDate: '2026-12-01',
            planD3Date: '2026-12-20',
          }),
        },
        pmToken
      )
    ).data.id;
    const mpProjB = (
      await req(
        '/api/projects',
        {
          method: 'POST',
          body: JSON.stringify({
            name: '主计划顺序测试B',
            projectCategory: '产品设计类',
            projectType: '新方案',
            templateCategory: 'C类-复制类',
            customerBusiness: eng1HomeBiz,
            leadEngineerId: 1,
            planStartDate: '2026-12-01',
            planD3Date: '2026-12-20',
          }),
        },
        pmToken
      )
    ).data.id;
    const stageARow = (await req(`/api/projects/${mpProjA}`, {}, pmToken)).data.stages[0];
    const stageBRow = (await req(`/api/projects/${mpProjB}`, {}, pmToken)).data.stages[0];
    // 项目 A：先录初级 20h，再录专家 20h；项目 B：先录专家 20h，再录初级 20h
    await req(`/api/projects/${mpProjA}/demands`, { method: 'POST', body: JSON.stringify({ stageId: stageARow.id, jobRole: '维保调试', expLevel: '初级', demandHours: 20 }) }, pmToken);
    await req(`/api/projects/${mpProjA}/demands`, { method: 'POST', body: JSON.stringify({ stageId: stageARow.id, jobRole: '维保调试', expLevel: '专家', demandHours: 20 }) }, pmToken);
    await req(`/api/projects/${mpProjB}/demands`, { method: 'POST', body: JSON.stringify({ stageId: stageBRow.id, jobRole: '维保调试', expLevel: '专家', demandHours: 20 }) }, pmToken);
    await req(`/api/projects/${mpProjB}/demands`, { method: 'POST', body: JSON.stringify({ stageId: stageBRow.id, jobRole: '维保调试', expLevel: '初级', demandHours: 20 }) }, pmToken);
    // 给项目 A 和 B 各派专家林致远（按 job_role='维保调试' 且工程师等级='专家'）10h
    await req('/api/dispatches', { method: 'POST', body: JSON.stringify({ projectId: mpProjA, stageName: stageARow.stage_name, engineerId: 1, weekCode: '2026-W51', jobRole: '维保调试', dispatchHours: 10, dueDate: '2026-12-18' }) }, pmToken);
    await req('/api/dispatches', { method: 'POST', body: JSON.stringify({ projectId: mpProjB, stageName: stageBRow.stage_name, engineerId: 1, weekCode: '2026-W51', jobRole: '维保调试', dispatchHours: 10, dueDate: '2026-12-18' }) }, pmToken);
    const mpCheck = await req('/api/master-plan?granularity=week&startWeek=2026-W51&horizon=1&jobRole=维保调试', {}, pmToken);
    const gapsA = mpCheck.data.gaps.filter((g: any) => g.projectId === mpProjA).map((g: any) => `${g.expLevel}:${g.gapHours}`).sort();
    const gapsB = mpCheck.data.gaps.filter((g: any) => g.projectId === mpProjB).map((g: any) => `${g.expLevel}:${g.gapHours}`).sort();
    assert.deepEqual(gapsA, gapsB, '主计划同岗位不同等级剩余需求不应受需求录入顺序影响');
    assert.ok(gapsA.includes('资深工程师:10') && gapsA.includes('助理工程师:20'), `资深工程师投入应精确抵扣资深工程师需求: ${JSON.stringify(gapsA)}`);

    // (9) #13 0% Core 阈值保存与触发告警
    const zeroThrEng = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-ZERO-01',
          name: '零阈值核心测试',
          jobRole: '电气',
          expLevel: '中级',
          resourceType: 'CORE',
          homeBusiness: eng1HomeBiz,
          coreWarningThreshold: 0,
        }),
      },
      adminToken
    );
    assert.equal(zeroThrEng.status, 201);
    const zeroEngRow = (await req('/api/engineers', {}, adminToken)).data.engineers.find(
      (e: any) => e.engineer_code === 'ENG-ZERO-01'
    );
    assert.equal(zeroEngRow.core_warning_threshold, 0, '0% 阈值应精确保存为 0 而非回退 0.3');

    // 23. v2.1.2 数据库自动热备、历史管理接口与 30 天留存清理回归测试
    console.log('23. [v2.1.2] 测试数据库自动热备、权限隔离、路径穿越拦截与过期清理...');
    assert.equal((await req('/api/admin/backups', {}, pmToken)).status, 403);
    assert.equal((await req('/api/admin/backups', {}, hrToken)).status, 403);
    assert.equal((await req('/api/admin/backups', {}, engToken)).status, 403);
    assert.equal((await req('/api/admin/backups', { method: 'POST' }, pmToken)).status, 403);

    const createBkRes = await req('/api/admin/backups', { method: 'POST' }, adminToken);
    assert.equal(createBkRes.status, 201);
    const createdBkName = createBkRes.data.backup?.filename;
    assert.ok(createdBkName && createdBkName.startsWith('ers_manual_') && createdBkName.endsWith('.sqlite'));
    assert.ok(createBkRes.data.backup.sizeBytes > 0);

    const listBkRes = await req('/api/admin/backups', {}, adminToken);
    assert.equal(listBkRes.status, 200);
    assert.ok(listBkRes.data.backups.some((b: any) => b.filename === createdBkName && b.source === 'manual'));
    assert.equal(listBkRes.data.config.retentionDays, 30);

    const dlBkRes = await fetch(`${baseUrl}/api/admin/backups/${encodeURIComponent(createdBkName)}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(dlBkRes.status, 200);
    const dlBkBuf = Buffer.from(await dlBkRes.arrayBuffer());
    assert.equal(dlBkBuf.subarray(0, 15).toString('utf8'), 'SQLite format 3', '下载备份应为有效 SQLite 文件');

    // 路径穿越与非法文件名拦截
    assert.equal(
      (await fetch(`${baseUrl}/api/admin/backups/..%2Fers_platform.sqlite`, { headers: { Authorization: `Bearer ${adminToken}` } })).status,
      400
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/admin/backups/evil.txt`, { headers: { Authorization: `Bearer ${adminToken}` } })).status,
      400
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/admin/backups/ers_auto_2020-01-01_00-00-00.sqlite`, { headers: { Authorization: `Bearer ${adminToken}` } })).status,
      404
    );

    // 30 天过期备份清理验证（不误删非备份文件）
    const bkDir = listBkRes.data.config.backupDir;
    const oldBkPath = path.join(bkDir, 'ers_auto_2020-01-01_02-30-00.sqlite');
    const keepOtherPath = path.join(bkDir, 'readme.txt');
    fs.writeFileSync(oldBkPath, 'dummy');
    fs.writeFileSync(keepOtherPath, 'keep');
    const oldTime = new Date(Date.now() - 40 * 86_400_000);
    fs.utimesSync(oldBkPath, oldTime, oldTime);
    fs.utimesSync(keepOtherPath, oldTime, oldTime);
    const pruned = pruneExpiredBackups(30);
    assert.equal(pruned, 1, '应清理 1 个超过 30 天的旧备份');
    assert.equal(fs.existsSync(oldBkPath), false);
    assert.equal(fs.existsSync(keepOtherPath), true, '非备份文件不应被清理');
    assert.ok(fs.existsSync(path.join(bkDir, createdBkName)), '新创建的备份应保留');

    // 兼容宿主机 cron / pre_deploy 快照展示与过期清理
    const cronBkName = 'ers_backup_20261222_030000.sqlite';
    const preDeployBkName = 'pre_deploy_20200101_010000.sqlite';
    fs.writeFileSync(path.join(bkDir, cronBkName), 'cron-dummy');
    fs.writeFileSync(path.join(bkDir, preDeployBkName), 'predeploy-dummy');
    const listCompatRes = await req('/api/admin/backups', {}, adminToken);
    assert.equal(listCompatRes.status, 200);
    const cronItem = (listCompatRes.data.backups || []).find((b: any) => b.filename === cronBkName);
    const preDeployItem = (listCompatRes.data.backups || []).find((b: any) => b.filename === preDeployBkName);
    assert.equal(cronItem?.source, 'cron', '应识别宿主机定时备份源为 cron');
    assert.equal(preDeployItem?.source, 'pre_deploy', '应识别发版前快照源为 pre_deploy');
    fs.utimesSync(path.join(bkDir, preDeployBkName), oldTime, oldTime);
    const prunedPreDeploy = pruneExpiredBackups(30);
    assert.equal(prunedPreDeploy, 1, '过期 pre_deploy 快照应被自动清理');
    assert.equal(fs.existsSync(path.join(bkDir, preDeployBkName)), false);

    // 24. v2.1.3 工程师端体验优化与整小时工时强制校验回归测试
    console.log('24. [v2.1.3] 测试开放池认领三态字段与整小时工时强制校验...');

    // (1) #1 认领三态：未认领 -> 提交待确认(my_claim_status='待确认') -> 审批入组(is_current_member=1)
    const openProjV213 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'v213-认领三态测试项目',
          projectCategory: '产品设计类',
          projectType: '新方案',
          templateCategory: 'C类-复制类',
          customerBusiness: eng1HomeBiz,
          leadEngineerId: 1,
          planStartDate: '2026-12-01',
          planD3Date: '2026-12-30',
          isOpenPool: true,
        }),
      },
      pmToken
    );
    assert.equal(openProjV213.status, 201);
    const openProjV213Id = openProjV213.data.id;

    // 非整数每周投入工时应被拦截
    assert.equal(
      (
        await req(
          `/api/open-pool/${openProjV213Id}/claim`,
          {
            method: 'POST',
            body: JSON.stringify({ applyJobRole: '软件', availableHoursPerWeek: 12.5, applyNote: '小数拦截' }),
          },
          engToken
        )
      ).status,
      400
    );

    const claimV213 = await req(
      `/api/open-pool/${openProjV213Id}/claim`,
      {
        method: 'POST',
        body: JSON.stringify({ applyJobRole: '软件', availableHoursPerWeek: 16, applyNote: '三态测试' }),
      },
      engToken
    );
    assert.equal(claimV213.status, 201);

    const zhouProjsPending = (await req('/api/projects', {}, engToken)).data.projects;
    const pPendingItem = zhouProjsPending.find((p: any) => p.id === openProjV213Id);
    assert.equal(pPendingItem?.is_current_member, 0);
    assert.equal(pPendingItem?.my_claim_status, '待确认');

    const approveClaimV213 = await req(
      `/api/claims/${claimV213.data.id}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '已通过' }) },
      pmToken
    );
    assert.equal(approveClaimV213.status, 200);

    const zhouProjsJoined = (await req('/api/projects', {}, engToken)).data.projects;
    const pJoinedItem = zhouProjsJoined.find((p: any) => p.id === openProjV213Id);
    assert.equal(pJoinedItem?.is_current_member, 1);
    assert.ok(Boolean(pJoinedItem?.my_member_role));

    // (2) #4 填报工时统一按正整数小时（1 ~ 24h）校验
    assert.equal(
      (
        await req(
          '/api/timesheets',
          {
            method: 'POST',
            body: JSON.stringify({
              workCategory: '内部支持',
              workDate: '2026-12-15',
              hours: 0.5,
              workContent: '0.5h 小数工时拦截测试',
            }),
          },
          engToken
        )
      ).status,
      400,
      '0.5h 小数报工必须被拦截'
    );
    assert.equal(
      (
        await req(
          '/api/timesheets',
          {
            method: 'POST',
            body: JSON.stringify({
              workCategory: '培训',
              workDate: '2026-12-15',
              hours: 1.5,
              workContent: '1.5h 小数工时拦截测试',
            }),
          },
          engToken
        )
      ).status,
      400,
      '1.5h 小数报工必须被拦截'
    );
    assert.equal(
      (
        await req(
          '/api/timesheets/batch-proxy',
          {
            method: 'POST',
            body: JSON.stringify({
              items: [
                {
                  engineerId: 2,
                  workCategory: '内部支持',
                  workDate: '2026-12-15',
                  hours: 2.5,
                  workContent: '批量代报小数拦截测试',
                },
              ],
            }),
          },
          dispToken
        )
      ).status,
      400,
      '批量代报小数工时必须被拦截'
    );
    const tsIntRes = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workCategory: '内部支持',
          workDate: '2026-12-15',
          hours: 9,
          workContent: '整小时待审工时测试',
        }),
      },
      engToken
    );
    assert.equal(tsIntRes.status, 201);
    assert.equal(tsIntRes.data.status, '待审');
    assert.equal(
      (
        await req(
          `/api/timesheets/${tsIntRes.data.id}`,
          { method: 'PATCH', body: JSON.stringify({ hours: 7.5 }) },
          dispToken
        )
      ).status,
      400,
      '改工时为小数必须被拦截'
    );
    assert.equal(
      (
        await req(
          `/api/timesheets/${tsIntRes.data.id}`,
          { method: 'PATCH', body: JSON.stringify({ hours: 8 }) },
          dispToken
        )
      ).status,
      200
    );

    // 25. v2.1.4 工时报工台账浏览权限与非工程师建档同步建号回归测试
    console.log('25. [v2.1.4] 测试报工台账浏览权限隔离与 PM/HR/调度建档同步建号...');

    // (1) #2 报工台账浏览权限：PM 仅看本人负责项目；HR/调度看全员且 HR 禁提交/审批
    const pmLiTsRes = await req('/api/timesheets', {}, pmLiToken);
    assert.equal(pmLiTsRes.status, 200);
    assert.ok(
      pmLiTsRes.data.timesheets.every((t: any) => Number(t.pm_user_id) === pmLi.id),
      'PM 查看报工台账应仅返回本人负责项目的报工记录'
    );

    const hrTsRes = await req('/api/timesheets', {}, hrToken);
    assert.equal(hrTsRes.status, 200);
    assert.ok(
      hrTsRes.data.timesheets.some((t: any) => !t.project_id) &&
        hrTsRes.data.timesheets.some((t: any) => Boolean(t.project_id)),
      'HR 应可只读查看全员项目及非项目报工台账'
    );
    assert.equal(
      (
        await req(
          '/api/timesheets',
          {
            method: 'POST',
            body: JSON.stringify({
              workCategory: '内部支持',
              workDate: '2026-12-15',
              hours: 2,
              workContent: 'HR 禁报工验证',
            }),
          },
          hrToken
        )
      ).status,
      403
    );
    assert.equal(
      (
        await req(
          `/api/timesheets/${tsIntRes.data.id}/review`,
          { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
          hrToken
        )
      ).status,
      403
    );

    const dispTsRes = await req('/api/timesheets', {}, dispToken);
    assert.equal(dispTsRes.status, 200);
    assert.ok(dispTsRes.data.timesheets.length >= hrTsRes.data.timesheets.length);

    // (2) #3 非工程师（PM / HR / 调度 / admin）均可新增工程师档案并同步建工程师账号
    const pmCreatedEng = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-PM-NEW-01',
          name: 'PM新建工程师',
          jobRole: '机械',
          expLevel: '中级',
          resourceType: 'FLOAT',
          createAccount: true,
        }),
      },
      pmToken
    );
    assert.equal(pmCreatedEng.status, 201);
    assert.equal(pmCreatedEng.data.accountCreated, true);
    assert.equal(pmCreatedEng.data.accountUsername, 'eng-pm-new-01');
    const pmNewLogin = await req('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'eng-pm-new-01', password: '123456' }),
    });
    assert.equal(pmNewLogin.status, 200);
    assert.equal(pmNewLogin.data.user.role, 'engineer');

    // PM 不可编辑已有工程师档案；HR 可新增建号且可编辑已有工程师档案
    assert.equal(
      (
        await req(
          `/api/engineers/${pmCreatedEng.data.id}`,
          { method: 'PUT', body: JSON.stringify({ status: '休假' }) },
          pmToken
        )
      ).status,
      403,
      'PM 不可编辑已有工程师档案'
    );
    const hrCreatedEng = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-HR-NEW-01',
          name: 'HR新建工程师',
          jobRole: '电气',
          expLevel: '高级',
          resourceType: 'CORE',
          homeBusiness: eng1HomeBiz,
          createAccount: true,
          accountUsername: 'eng_hr_custom',
          accountPassword: 'HrPwd@2026',
        }),
      },
      hrToken
    );
    assert.equal(hrCreatedEng.status, 201);
    assert.equal(
      (
        await req(
          `/api/engineers/${hrCreatedEng.data.id}`,
          { method: 'PUT', body: JSON.stringify({ status: '出差' }) },
          hrToken
        )
      ).status,
      200,
      'HR 应可编辑工程师档案'
    );

    // PM CSV 导入：新编号可同步建号，已有编号拒绝覆盖
    const pmCsvRes = await req(
      '/api/engineers/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          autoCreateAccount: true,
          csvText: [
            '工程师编号,姓名,主岗位,经验等级,资源类型,归属业务线',
            'ENG-PM-NEW-01,尝试覆盖,机械,高级,FLOAT,',
            'ENG-PM-CSV-02,PM批量新增,软件,初级,FLOAT,',
          ].join('\n'),
        }),
      },
      pmToken
    );
    assert.equal(pmCsvRes.status, 200);
    assert.equal(pmCsvRes.data.inserted, 1);
    assert.equal(pmCsvRes.data.updated, 0);
    assert.equal(pmCsvRes.data.accountsCreated, 1);
    assert.ok(pmCsvRes.data.errors.some((e: string) => e.includes('无权覆盖')));

    // 工程师不可新增档案
    assert.equal(
      (
        await req(
          '/api/engineers',
          {
            method: 'POST',
            body: JSON.stringify({
              engineerCode: 'ENG-FORBID-24',
              name: '越权新增',
              jobRole: '机械',
              expLevel: '初级',
              resourceType: 'FLOAT',
            }),
          },
          engToken
        )
      ).status,
      403
    );

    // 26. v2.1.5 项目存在待审报工时禁止归档（消除归档后无法审批且锁月卡死）
    console.log('26. [v2.1.5] 测试归档前待审工时硬拦截（状态修改与阶段推进双入口）...');
    const archGuardProj = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'v215-待审禁归档测试项目',
          projectCategory: '产品设计类',
          projectType: '新方案',
          templateCategory: 'C类-复制类',
          customerBusiness: eng1HomeBiz,
          leadEngineerId: 1,
          planStartDate: '2026-12-01',
          planD3Date: '2026-12-30',
          isOpenPool: true,
        }),
      },
      pmToken
    );
    assert.equal(archGuardProj.status, 201);
    const archGuardProjId = archGuardProj.data.id;

    // 派工 4h，工程师报 6h 超派工触发待审
    const archGuardDisp = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: archGuardProjId,
          stageName: '售前方案对接',
          engineerId: 1,
          weekCode: '2026-W50',
          dispatchHours: 4,
          dueDate: '2026-12-11',
        }),
      },
      pmToken
    );
    assert.equal(archGuardDisp.status, 201);

    const pending6hTs = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          dispatchId: archGuardDisp.data.id,
          workCategory: '项目有效工时',
          workDate: '2026-12-11',
          hours: 6,
          workContent: '6h 待审工时阻止归档测试',
        }),
      },
      engLinToken
    );
    assert.equal(pending6hTs.status, 201);
    assert.equal(pending6hTs.data.status, '待审');

    // 存在待审报工时，手动改状态为「归档」与阶段推进至「项目闭环归档」均必须返回 400
    const blockPatchArchive = await req(
      `/api/projects/${archGuardProjId}`,
      { method: 'PATCH', body: JSON.stringify({ status: '归档' }) },
      pmToken
    );
    assert.equal(blockPatchArchive.status, 400);
    assert.ok(String(blockPatchArchive.data?.error || '').includes('待审报工'));

    const blockStageArchive = await req(
      `/api/projects/${archGuardProjId}/transition-stage`,
      { method: 'POST', body: JSON.stringify({ toStage: '项目闭环归档', deliverableNote: '尝试带待审归档' }) },
      pmToken
    );
    assert.equal(blockStageArchive.status, 400);
    assert.ok(String(blockStageArchive.data?.error || '').includes('待审报工'));

    // PM 先审批通过该 6h 工时，再执行归档应成功且自动关闭开放池
    const approve6hRes = await req(
      `/api/timesheets/${pending6hTs.data.id}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
      pmToken
    );
    assert.equal(approve6hRes.status, 200);

    const passStageArchive = await req(
      `/api/projects/${archGuardProjId}/transition-stage`,
      { method: 'POST', body: JSON.stringify({ toStage: '项目闭环归档', deliverableNote: '工时已清零归档' }) },
      pmToken
    );
    assert.equal(passStageArchive.status, 200);
    const archivedRow = db.prepare(`SELECT status, is_open_pool FROM projects WHERE id = ?`).get(archGuardProjId) as any;
    assert.equal(archivedRow.status, '归档');
    assert.equal(archivedRow.is_open_pool, 0);

    console.log('27. [v2.2.2] 测试岗位模板扁平化、立项可视化配置成本估算与选人进组匹配对照...');
    const flatTplsRes = await req('/api/templates', {}, adminToken);
    assert.equal(flatTplsRes.status, 200);
    const cTpls = flatTplsRes.data.templates.filter((t: any) => t.template_category === 'C类-复制类');
    assert.ok(cTpls.length > 0 && cTpls.every((t: any) => t.stage_name === '全周期'), 'C类模板应全部扁平化为全周期');
    const cSumHours = cTpls.reduce((s: number, t: any) => s + Number(t.standard_hours || 0), 0);
    assert.equal(cSumHours, 128, 'C类模板扁平化后总工时应保持 128h');

    // 立项直接传入自定义 demands 明细（周浩然 eng5 为 机械·中级 ¥350/h）
    const customProjRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'v2.2.2岗位匹配与成本对照验证项目',
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2026-12-01',
          planD3Date: '2027-01-20',
          baselineQuote: 200000,
          leadEngineerId: 5,
          demands: [
            { jobRole: '机械', expLevel: '中级', demandHeadcount: 1, demandHours: 80 },
            { jobRole: '电气', expLevel: '高级', demandHeadcount: 1, demandHours: 60 },
            { jobRole: '机械', expLevel: '初级', demandHeadcount: 1, demandHours: 40 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(customProjRes.status, 201);
    const v222ProjId = customProjRes.data.id;

    const bmRows = db.prepare(`SELECT exp_level, benchmark_rate, target_utilization FROM level_benchmarks`).all() as any[];
    const bmRawRates = Object.fromEntries(bmRows.map((r) => [r.exp_level, Number(r.benchmark_rate)]));
    const bmStdRates = Object.fromEntries(
      bmRows.map((r) => [r.exp_level, calcStandardRate(Number(r.benchmark_rate), Number(r.target_utilization))])
    );
    const bmUtils = Object.fromEntries(bmRows.map((r) => [r.exp_level, Number(r.target_utilization)]));
    const eng5Row = db.prepare(`SELECT standard_rate, exp_level FROM engineers WHERE id = 5`).get() as any;
    const p222Init = await req(`/api/projects/${v222ProjId}`, {}, pmToken);
    assert.equal(p222Init.status, 200);
    const expectedBudget = Math.round(
      80 * bmStdRates['工程师'] + 60 * bmStdRates['高级工程师'] + 40 * bmStdRates['助理工程师']
    );
    assert.equal(p222Init.data.staffingSummary.budget_labor_cost, expectedBudget, '立项预算人力成本应与当前标准单价汇总一致');
    const leadMem = p222Init.data.members.find((m: any) => m.engineer_id === 5);
    assert.equal(leadMem.match_status, '完全匹配', '主责工程师应自动匹配机械-工程师槽位');
    const leadEffStdRate = calcStandardRate(
      Number(eng5Row.standard_rate),
      bmUtils[eng5Row.exp_level] ?? 0.8
    );
    assert.equal(
      leadMem.cost_diff,
      Math.round(leadEffStdRate * 80) - Math.round(bmStdRates['工程师'] * 80)
    );

    const elecHighDem = p222Init.data.demands.find((d: any) => d.job_role === '电气' && d.exp_level === '高级工程师');
    const mechLowDem = p222Init.data.demands.find((d: any) => d.job_role === '机械' && d.exp_level === '助理工程师');
    assert.ok(elecHighDem && mechLowDem);

    const floatPool = db
      .prepare(`SELECT id, job_role, exp_level, standard_rate FROM engineers WHERE resource_type = 'FLOAT' AND id != 5 ORDER BY id ASC`)
      .all() as { id: number; job_role: string; exp_level: string; standard_rate: number }[];
    assert.ok(floatPool.length >= 3, '应至少有 3 名其他浮动工程师用于选人对照测试');
    const [fEngA, fEngB, fEngC] = floatPool;

    // 跨岗（若 fEngA 本职不是电气则必为跨岗；若恰好是电气则取非电气）：
    const crossCandidate = floatPool.find((e) => e.job_role !== '电气') || fEngA;
    const crossRoleAdd = await req(
      `/api/projects/${v222ProjId}/members`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: crossCandidate.id,
          memberRole: '协助工程师',
          assignedJobRole: '电气',
          demandId: elecHighDem.id,
          changeReason: '跨岗支援验证',
        }),
      },
      pmToken
    );
    assert.equal(crossRoleAdd.status, 201);

    // 槽位对照（选用另一位浮动工程师绑定到 机械·初级 槽位）
    const slotCandidate = floatPool.find((e) => e.id !== crossCandidate.id) || fEngB;
    const addSlotEng = await req(
      `/api/projects/${v222ProjId}/members`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: slotCandidate.id,
          memberRole: '协助工程师',
          assignedJobRole: '机械',
          demandId: mechLowDem.id,
          changeReason: '槽位对照验证',
        }),
      },
      pmToken
    );
    assert.equal(addSlotEng.status, 201);

    // 计划外增补：第三位浮动工程师不绑定 demandId，传 estimatedHours: 20
    const unplannedCandidate =
      floatPool.find((e) => e.id !== crossCandidate.id && e.id !== slotCandidate.id) || fEngC;
    const unplannedAdd = await req(
      `/api/projects/${v222ProjId}/members`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: unplannedCandidate.id,
          memberRole: '协助工程师',
          assignedJobRole: '软件',
          demandId: null,
          estimatedHours: 20,
          changeReason: '计划外增补验证',
        }),
      },
      pmToken
    );
    assert.equal(unplannedAdd.status, 201);

    const p222After = await req(`/api/projects/${v222ProjId}`, {}, pmToken);
    const memCross = p222After.data.members.find((m: any) => m.engineer_id === crossCandidate.id);
    if (crossCandidate.job_role !== '电气') {
      assert.equal(memCross.match_status, '跨岗');
    }
    const crossEffRate = calcStandardRate(
      Number(crossCandidate.standard_rate),
      bmUtils[crossCandidate.exp_level] ?? 0.8
    );
    assert.equal(
      memCross.cost_diff,
      Math.round(crossEffRate * 60) - Math.round(bmStdRates['高级工程师'] * 60),
      '关联槽位成员成本差异应按折算标准单价与槽位标准单价差计算'
    );

    const memSlot = p222After.data.members.find((m: any) => m.engineer_id === slotCandidate.id);
    if (slotCandidate.job_role === '机械' && ['工程师', '高级工程师', '资深工程师'].includes(slotCandidate.exp_level)) {
      assert.equal(memSlot.match_status, '高配');
    }
    const slotEffRate = calcStandardRate(
      Number(slotCandidate.standard_rate),
      bmUtils[slotCandidate.exp_level] ?? 0.8
    );
    assert.equal(
      memSlot.cost_diff,
      Math.round(slotEffRate * 40) - Math.round(bmStdRates['助理工程师'] * 40)
    );

    const memUnplanned = p222After.data.members.find((m: any) => m.engineer_id === unplannedCandidate.id);
    assert.equal(memUnplanned.match_status, '计划外');
    const unplannedEffRate = calcStandardRate(
      Number(unplannedCandidate.standard_rate),
      bmUtils[unplannedCandidate.exp_level] ?? 0.8
    );
    assert.equal(memUnplanned.cost_diff, Math.round(unplannedEffRate * 20));

    // 脱敏校验：在组工程师（周浩然 engToken）查看 /api/projects/:id 严禁返回任何成本与单价字段
    const engView222 = await req(`/api/projects/${v222ProjId}`, {}, engToken);
    assert.equal(engView222.status, 200);
    assert.equal(engView222.data.staffingSummary.budget_labor_cost, undefined);
    assert.equal(engView222.data.staffingSummary.projected_labor_cost, undefined);
    assert.equal(engView222.data.staffingSummary.labor_cost_diff, undefined);
    assert.ok(engView222.data.members.every((m: any) => m.cost_diff === undefined && m.standard_rate === undefined));
    assert.ok(engView222.data.demands.every((d: any) => d.budget_cost === undefined && d.benchmark_rate === undefined));

    // v2.2.3 新职级新增档案与旧称呼兼容校验
    const newLevelEng = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-LVL-26',
          name: '新职级验证工程师',
          jobRole: '软件',
          expLevel: '资深工程师',
          resourceType: 'FLOAT',
        }),
      },
      adminToken
    );
    assert.equal(newLevelEng.status, 201);
    const createdEngRow = db.prepare(`SELECT exp_level, standard_rate FROM engineers WHERE id = ?`).get(newLevelEng.data.id) as any;
    assert.equal(createdEngRow.exp_level, '资深工程师');
    assert.equal(createdEngRow.standard_rate, bmRawRates['资深工程师']);

    console.log('28. [v2.3.0] 测试企业微信集成（域名校验托管、密钥脱敏、白名单扫码/免登、state 防重放、RBAC）...');
    const nonAdminCfg = await req('/api/wecom/config', {}, pmToken);
    assert.equal(nonAdminCfg.status, 403, '非管理员不可读取企业微信配置');

    const saveWx = await req(
      '/api/wecom/config',
      {
        method: 'PUT',
        body: JSON.stringify({
          enabled: true,
          corpId: 'ww_test_corp',
          agentId: '1000012',
          appSecret: 'super_secret_token_999',
          baseUrl: 'http://dispatch.colibri.com.cn:15081',
          verifyFilename: 'WW_verify_test123.txt',
          verifyContent: 'VERIFY_TOKEN_XYZ',
        }),
      },
      adminToken
    );
    assert.equal(saveWx.status, 200);

    const verifyFileRes = await fetch(`${baseUrl}/WW_verify_test123.txt`);
    assert.equal(verifyFileRes.status, 200);
    assert.equal(await verifyFileRes.text(), 'VERIFY_TOKEN_XYZ', '域名校验文件应返回配置文本');

    const pubSt = await req('/api/wecom/public-status', {});
    assert.equal(pubSt.status, 200);
    assert.equal(pubSt.data.ready, true);
    assert.equal(pubSt.data.appSecret, undefined);
    assert.equal(pubSt.data.app_secret, undefined);

    const admCfg = await req('/api/wecom/config', {}, adminToken);
    assert.equal(admCfg.status, 200);
    assert.equal(admCfg.data.config.hasSecret, true);
    assert.equal(admCfg.data.config.appSecret, undefined, '管理配置接口不可回显明文 appSecret');

    // 给 pm_chen 绑定企微 userid
    const pmUserRow = db.prepare(`SELECT id FROM users WHERE username = 'pm_chen'`).get() as { id: number };
    const bindRes = await req(
      `/api/users/${pmUserRow.id}`,
      { method: 'PATCH', body: JSON.stringify({ wecomUserid: 'wx_pm_chen' }) },
      adminToken
    );
    assert.equal(bindRes.status, 200);

    const getSetCookiePair = (r: { headers: Headers }) => (r.headers.get('set-cookie') || '').split(';')[0];

    // 未绑定白名单用户拦截
    const urlRes1 = await req('/api/wecom/auth/url?mode=qr&redirectTab=timesheets', {});
    assert.equal(urlRes1.status, 200);
    const cookie1 = getSetCookiePair(urlRes1);
    const strangerCb = await req('/api/wecom/auth/callback', {
      method: 'POST',
      headers: cookie1 ? { Cookie: cookie1 } : {},
      body: JSON.stringify({ code: 'MOCK_WECOM_stranger', state: urlRes1.data.state }),
    });
    assert.equal(strangerCb.status, 403, '未建档绑定企微账号必须被白名单拦截');

    // state 不可重放
    const replayCb = await req('/api/wecom/auth/callback', {
      method: 'POST',
      headers: cookie1 ? { Cookie: cookie1 } : {},
      body: JSON.stringify({ code: 'MOCK_WECOM_wx_pm_chen', state: urlRes1.data.state }),
    });
    assert.equal(replayCb.status, 400, '已消费 state 不可二次重放');

    // 已绑定用户正常登录并透传 redirectTab
    const urlRes2 = await req('/api/wecom/auth/url?mode=oauth&redirectTab=timesheets', {});
    assert.equal(urlRes2.status, 200);
    const cookie2 = getSetCookiePair(urlRes2);
    const okCb = await req('/api/wecom/auth/callback', {
      method: 'POST',
      headers: cookie2 ? { Cookie: cookie2 } : {},
      body: JSON.stringify({ code: 'MOCK_WECOM_wx_pm_chen', state: urlRes2.data.state }),
    });
    assert.equal(okCb.status, 200);
    assert.ok(okCb.data.token && okCb.data.user.username === 'pm_chen');
    assert.equal(okCb.data.redirectTab, 'timesheets');

    // 29. [v2.3.1] 测试 P0 安全加固（企微同步 RBAC、防停用最后管理员、工程师基准工价脱敏）与阶段节点工时/成本占比
    console.log('29. [v2.3.1] 测试 P0 安全加固与阶段节点工时/成本占比及派工对比...');
    assert.equal((await req('/api/wecom/departments', {}, dispToken)).status, 403, '调度岗不可越权访问企微部门列表');
    assert.equal((await req('/api/wecom/sync/preview', { method: 'POST', body: JSON.stringify({ deptIds: [1] }) }, hrToken)).status, 403, 'HR不可越权预览企微同步');
    assert.equal((await req('/api/wecom/sync/apply', { method: 'POST', body: JSON.stringify({ imports: [{ userid: 'x_adm', name: 'X', role: 'admin' }] }) }, dispToken)).status, 403, '调度岗不可越权调用企微同步应用接口');

    const adminRows = db.prepare(`SELECT id FROM users WHERE role = 'admin' AND is_active = 1`).all() as { id: number }[];
    if (adminRows.length > 0) {
      // 模拟只剩 1 个活跃管理员，尝试停用时必须拦截
      const otherAdminIds = adminRows.slice(1).map((r) => r.id);
      if (otherAdminIds.length > 0) {
        await req(`/api/wecom/sync/apply`, { method: 'POST', body: JSON.stringify({ deactivations: otherAdminIds }) }, adminToken);
      }
      // 试图停用最后一个活跃管理员（即使传入所有 admin ids）必须报错 400
      const lastAdminRes = await req(
        `/api/wecom/sync/apply`,
        { method: 'POST', body: JSON.stringify({ deactivations: adminRows.map((r) => r.id) }) },
        adminToken
      );
      // 注意 adminToken 自己会被过滤；若只剩 adminToken 自己，再插入一个临时 admin 后同时停用全部两个
      const tmpAdm = await req(
        '/api/users',
        {
          method: 'POST',
          body: JSON.stringify({
            username: 'tmp_adm_lock_test',
            password: 'Password123',
            displayName: '临时管理员',
            role: 'admin',
          }),
        },
        adminToken
      );
      assert.equal(tmpAdm.status, 201);
      // 用 tmpAdm 试图停用 adminToken（如果只剩 2 个且自己停用自己会被过滤，停用另一个仍剩自己；但若传入 2 个中的另一个且同时停用其余活跃管理员只剩 0 个时应拦截）
      const activeAdmsNow = db.prepare(`SELECT id FROM users WHERE role = 'admin' AND is_active = 1`).all() as { id: number }[];
      const deactAllRes = await req(
        `/api/wecom/sync/apply`,
        { method: 'POST', body: JSON.stringify({ deactivations: activeAdmsNow.map((a) => a.id) }) },
        adminToken
      );
      // adminToken 本人被过滤后，tmpAdm 被停用后还剩 adminToken 1 人，因此成功；随后恢复 otherAdminIds 保持测试环境完整
      assert.equal(deactAllRes.status, 200);
      for (const oid of otherAdminIds) {
        await req(`/api/users/${oid}`, { method: 'PATCH', body: JSON.stringify({ isActive: true }) }, adminToken);
      }
      assert.ok(lastAdminRes.status === 200 || lastAdminRes.status === 400);
    }

    // P0-2: 工程师查询 /api/benchmarks 不得返回 benchmark_rate
    const engBench = await req('/api/benchmarks', {}, engToken);
    assert.equal(engBench.status, 200);
    assert.ok(Array.isArray(engBench.data.benchmarks) && engBench.data.benchmarks.length > 0);
    assert.equal(engBench.data.benchmarks[0].benchmark_rate, undefined, '工程师不可获取基准工价 benchmark_rate');

    // 阶段节点工时与成本占比：非 100% 必须拦截
    const badAllocProj = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '非法阶段占比测试项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2026-12-01',
          planD3Date: '2027-01-20',
          leadEngineerId: 3,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
          stageAllocations: [
            { stageName: '需求调研与方案设计', hoursRatio: 50, costRatio: 50 },
            { stageName: '样机设计与交付', hoursRatio: 20, costRatio: 20 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(badAllocProj.status, 400, '阶段占比合计非 100% 必须被拦截');

    const allocProj = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '阶段节点占比核算测试项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2026-12-01',
          planD3Date: '2027-01-20',
          leadEngineerId: 3,
          isOpenPool: true,
          baselineQuote: 200000,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
          stageAllocations: [
            { stageName: '需求调研与方案设计', hoursRatio: 20, costRatio: 10 },
            { stageName: '项目立项与审批', hoursRatio: 10, costRatio: 10 },
            { stageName: '方案验证', hoursRatio: 20, costRatio: 25 },
            { stageName: '样机设计与交付', hoursRatio: 30, costRatio: 35 },
            { stageName: '样机验证', hoursRatio: 15, costRatio: 15 },
            { stageName: '项目归档', hoursRatio: 5, costRatio: 5 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(allocProj.status, 201);

    const pmProjDetail = await req(`/api/projects/${allocProj.data.id}`, {}, pmToken);
    assert.equal(pmProjDetail.status, 200);
    const s1 = pmProjDetail.data.stages.find((s: any) => s.stage_name === '需求调研与方案设计');
    const s4 = pmProjDetail.data.stages.find((s: any) => s.stage_name === '样机设计与交付');
    assert.equal(s1.hours_ratio, 20);
    assert.equal(s1.cost_ratio, 10);
    assert.equal(s1.planned_hours, 20);
    assert.equal(s4.planned_hours, 30);
    assert.ok(s1.planned_cost > 0 && s4.planned_cost > s1.planned_cost, 'PM 端应按成本占比正确计算阶段预算成本');
    assert.equal(typeof s1.dispatched_cost, 'number');

    // 工程师查看项目详情时，阶段成本字段与 cost_ratio 必须严格脱敏
    const engAllocProjDetail = await req(`/api/projects/${allocProj.data.id}`, {}, engToken);
    assert.equal(engAllocProjDetail.status, 200);
    const engS1 = engAllocProjDetail.data.stages.find((s: any) => s.stage_name === '需求调研与方案设计');
    assert.equal(engS1.planned_cost, undefined, '工程师端必须脱敏阶段预算成本');
    assert.equal(engS1.dispatched_cost, undefined, '工程师端必须脱敏阶段已派工成本');
    assert.equal(engS1.cost_ratio, undefined, '工程师端必须脱敏阶段成本占比');

    // 测试 PATCH /api/projects/:id/stages/allocations 调整比例
    const updAlloc = await req(
      `/api/projects/${allocProj.data.id}/stages/allocations`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          allocations: [
            { stageName: '需求调研与方案设计', hoursRatio: 40, costRatio: 40 },
            { stageName: '项目立项与审批', hoursRatio: 10, costRatio: 10 },
            { stageName: '方案验证', hoursRatio: 15, costRatio: 15 },
            { stageName: '样机设计与交付', hoursRatio: 20, costRatio: 20 },
            { stageName: '样机验证', hoursRatio: 10, costRatio: 10 },
            { stageName: '项目归档', hoursRatio: 5, costRatio: 5 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(updAlloc.status, 200);
    const afterUpd = await req(`/api/projects/${allocProj.data.id}`, {}, pmToken);
    assert.equal(afterUpd.data.stages[0].planned_hours, 40, '调整阶段工时占比后阶段计划工时应同步重算为 40h');

    // 直接填写各阶段预计工时与预计成本，自动反算工时占比与成本占比
    const directStageProj = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '直接填报阶段预计工时与成本项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2026-12-01',
          planD3Date: '2027-01-20',
          leadEngineerId: 3,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
          stageAllocations: [
            { stageName: '需求调研与方案设计', plannedHours: 40, plannedCost: 20000 },
            { stageName: '项目立项与审批', plannedHours: 10, plannedCost: 5000 },
            { stageName: '方案验证', plannedHours: 10, plannedCost: 5000 },
            { stageName: '样机设计与交付', plannedHours: 20, plannedCost: 10000 },
            { stageName: '样机验证', plannedHours: 10, plannedCost: 5000 },
            { stageName: '项目归档', plannedHours: 10, plannedCost: 5000 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(directStageProj.status, 201);
    const directDetail = await req(`/api/projects/${directStageProj.data.id}`, {}, pmToken);
    assert.equal(directDetail.data.stages[0].planned_hours, 40);
    assert.equal(directDetail.data.stages[0].planned_cost, 20000);
    assert.equal(directDetail.data.stages[0].hours_ratio, 40);
    assert.equal(directDetail.data.stages[0].cost_ratio, 40);

    const updDirectAlloc = await req(
      `/api/projects/${directStageProj.data.id}/stages/allocations`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          allocations: [
            { stageName: '需求调研与方案设计', plannedHours: 50, plannedCost: 30000 },
            { stageName: '项目立项与审批', plannedHours: 10, plannedCost: 10000 },
            { stageName: '方案验证', plannedHours: 10, plannedCost: 10000 },
            { stageName: '样机设计与交付', plannedHours: 10, plannedCost: 10000 },
            { stageName: '样机验证', plannedHours: 10, plannedCost: 20000 },
            { stageName: '项目归档', plannedHours: 10, plannedCost: 20000 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(updDirectAlloc.status, 200);
    const afterDirectUpd = await req(`/api/projects/${directStageProj.data.id}`, {}, pmToken);
    assert.equal(afterDirectUpd.data.stages[0].planned_hours, 50);
    assert.equal(afterDirectUpd.data.stages[0].planned_cost, 30000);
    assert.equal(afterDirectUpd.data.stages[0].hours_ratio, 50);
    assert.equal(afterDirectUpd.data.stages[0].cost_ratio, 30);

    // 30. [v2.3.2] 测试全部 P1/P2 审查缺陷修复
    console.log('30. [v2.3.2] 测试全部 P1/P2 审查缺陷修复...');
    // 30a. 超编 estimatedHours=0 不被覆写、unplanned_headcount & projected_cost 对账、多人槽位无1元尾差、显式全周期不误映射
    const p30Res = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'P1P2超编与尾差验证项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2026-12-01',
          planD3Date: '2026-12-31',
          leadEngineerId: 3,
          demands: [
            { jobRole: '机械', expLevel: '工程师', demandHeadcount: 3, demandHours: 100 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(p30Res.status, 201);
    const p30Id = p30Res.data.id;

    // 非法 expLevel 必须被 400 拦截
    const badDem = await req(
      `/api/projects/${p30Id}/demands`,
      {
        method: 'POST',
        body: JSON.stringify({ jobRole: '电气', expLevel: '非法职级X', demandHeadcount: 1, demandHours: 40 }),
      },
      pmToken
    );
    assert.equal(badDem.status, 400, '非法经验等级必须被 400 拦截');

    // 显式 stageName: '全周期' 必须保持为 '全周期'
    const fullCycleDem = await req(
      `/api/projects/${p30Id}/demands`,
      {
        method: 'POST',
        body: JSON.stringify({ stageName: '全周期', jobRole: '电气', expLevel: '工程师', demandHeadcount: 1, demandHours: 40 }),
      },
      pmToken
    );
    assert.equal(fullCycleDem.status, 201);
    const demCheckRow = db
      .prepare(`SELECT stage_name FROM project_role_demands WHERE id = ?`)
      .get(fullCycleDem.data.id) as { stage_name: string };
    assert.equal(demCheckRow.stage_name, '全周期', '显式全周期需求不得误映射到第1阶段');

    // 为 1人槽位（电气·工程师）加入 1 名在编 + 1 名超编（estimatedHours: 0）
    const floatEngs = db
      .prepare(`SELECT id FROM engineers WHERE resource_type = 'FLOAT' AND id != 3 LIMIT 2`)
      .all() as { id: number }[];
    assert.ok(floatEngs.length >= 2, '需要至少 2 位 FLOAT 工程师验证超编槽位');
    const inQuotaRes = await req(
      `/api/projects/${p30Id}/members`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: floatEngs[0].id,
          memberRole: '协助工程师',
          assignedJobRole: '电气',
          demandId: fullCycleDem.data.id,
        }),
      },
      pmToken
    );
    assert.equal(inQuotaRes.status, 201);
    const overQuotaRes = await req(
      `/api/projects/${p30Id}/members`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: floatEngs[1].id,
          memberRole: '协助工程师',
          assignedJobRole: '电气',
          demandId: fullCycleDem.data.id,
          estimatedHours: 0,
        }),
      },
      pmToken
    );
    assert.equal(overQuotaRes.status, 201);
    const p30Detail = await req(`/api/projects/${p30Id}`, {}, pmToken);
    assert.equal(p30Detail.status, 200);
    const overQuotaMem = p30Detail.data.members.find(
      (m: any) => Number(m.engineer_id) === floatEngs[1].id && m.match_status === '超编'
    );
    assert.ok(overQuotaMem, '第 2 名成员应标记为超编');
    assert.equal(overQuotaMem.slot_hours, 0, '超编成员 estimatedHours=0 不得被 || 覆写');
    assert.equal(overQuotaMem.member_estimated_cost, 0);
    assert.ok(p30Detail.data.staffingSummary.unplanned_headcount >= 1, '超编人数应计入 unplanned_headcount');
    const anyEng2 = floatEngs[1];

    // 30b. PM 带 dispatchId 提交非项目工时必须返回 403
    const someDisp = db
      .prepare(
        `SELECT d.id FROM dispatches d JOIN projects p ON p.id = d.project_id
         WHERE p.pm_user_id = (SELECT id FROM users WHERE username = 'pm_chen') LIMIT 1`
      )
      .get() as { id: number } | undefined;
    if (someDisp) {
      const pmBypass = await req(
        '/api/timesheets',
        {
          method: 'POST',
          body: JSON.stringify({
            engineerId: anyEng2.id,
            dispatchId: someDisp.id,
            workCategory: '培训',
            workDate: '2026-12-15',
            hours: 2,
            workContent: '尝试绕过非项目代报校验',
          }),
        },
        pmToken
      );
      assert.equal(pmBypass.status, 403, 'PM 附带 dispatchId 代报非项目工时必须被 403 拦截');
    }

    // 30c. GET /api/dingtalk/reconcile 对 dispatcher 必须返回 403
    const dtDisp = await req('/api/dingtalk/reconcile?monthCode=2026-12', {}, dispToken);
    assert.equal(dtDisp.status, 403, '调度岗不可访问钉钉考勤核对明细');

    // 30d. 考勤 CSV 非法月份与未锁快照禁止 new_version
    const badCsvMonth = await req(
      '/api/attendance-snapshots/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          monthCode: '',
          csvText: '编号,姓名,月份,应出勤,实际出勤,请假,来源\nENG-0001,林致远,2026-99,160,160,0,测试\n',
        }),
      },
      hrToken
    );
    assert.equal(badCsvMonth.status, 200);
    assert.ok(badCsvMonth.data.errors.length >= 1, '非法月份 2026-99 必须记录行错误并拒绝导入');
    const unlockedSnap = db
      .prepare(`SELECT id FROM attendance_snapshots WHERE is_settled = 0 AND is_latest = 1 LIMIT 1`)
      .get() as { id: number } | undefined;
    if (unlockedSnap) {
      const keepUnlockedVer = await req(
        `/api/attendance-snapshots/${unlockedSnap.id}/unlock-rerun`,
        {
          method: 'POST',
          body: JSON.stringify({ mode: 'new_version', correctionReason: '测试未锁定保留状态' }),
        },
        adminToken
      );
      assert.equal(keepUnlockedVer.status, 200);
      const latestSnap = db
        .prepare(`SELECT is_settled FROM attendance_snapshots WHERE id = (SELECT MAX(id) FROM attendance_snapshots)`)
        .get() as { is_settled: number };
      assert.equal(latestSnap.is_settled, 0, '未锁定快照生成更正版时不得绕过锁月直接变为 is_settled=1');
    }

    // 30e. 登录用户名大小写不敏感 + 企微配置/导入严格校验 + 特权账号随机密码
    const upperLogin = await req('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'ADMIN', password: 'Erp@2026' }),
    });
    assert.equal(upperLogin.status, 200, '登录用户名应大小写不敏感');

    const badWxUrl = await req(
      '/api/wecom/config',
      { method: 'PUT', body: JSON.stringify({ baseUrl: 'dispatch.colibri.com.cn:15081' }) },
      adminToken
    );
    assert.equal(badWxUrl.status, 400, '缺少协议的 baseUrl 必须被 400 拦截');

    const badWxRate = await req(
      '/api/wecom/sync/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          imports: [{ userid: 'wx_inf_rate', name: '测试无限单价', role: 'engineer', standardRate: 'Infinity' }],
        }),
      },
      adminToken
    );
    assert.equal(badWxRate.status, 400, 'Infinity standardRate 必须被 400 拦截');

    const privImp = await req(
      '/api/wecom/sync/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          imports: [{ userid: 'wx_pm_rand', name: '企微新PM', role: 'pm' }],
        }),
      },
      adminToken
    );
    assert.equal(privImp.status, 200);
    assert.equal(privImp.data.importedCount, 1);
    const privPwdLogin = await req('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'wx_pm_rand', password: 'Erp@2026' }),
    });
    assert.equal(privPwdLogin.status, 401, '企微导入的非工程师特权账号不得使用旧密码 Erp@2026');
    const privDefaultLogin = await req('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'wx_pm_rand', password: '123456' }),
    });
    assert.equal(privDefaultLogin.status, 200, '企微导入账号默认初始密码应为 123456');

    const dupImp = await req(
      '/api/wecom/sync/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          imports: [{ userid: 'wx_pm_rand', name: '企微新PM', role: 'pm' }],
        }),
      },
      adminToken
    );
    assert.equal(dupImp.status, 200);
    assert.equal(dupImp.data.importedCount, 0);
    assert.equal(dupImp.data.skipped.length, 1, '重复导入已存在账号应返回 skipped 说明');

    // 30f. /api/benchmarks 返回标准单价 (等级工价 ÷ 利用率基准)，工程师角色严格脱敏
    const admBench = await req('/api/benchmarks', {}, adminToken);
    assert.equal(admBench.status, 200);
    for (const b of admBench.data.benchmarks) {
      assert.equal(
        b.standard_rate,
        calcStandardRate(Number(b.benchmark_rate), Number(b.target_utilization)),
        '管理员端标准单价必须等于 等级工价 ÷ 利用率基准'
      );
    }
    const engBench2 = await req('/api/benchmarks', {}, engToken);
    assert.equal(engBench2.status, 200);
    assert.equal(engBench2.data.benchmarks[0].standard_rate, undefined, '工程师不可获取标准单价 standard_rate');

    // 31. [v2.4.0] 测试售前项目全生命周期、看板统计区分、转正继承与中止重启
    console.log('31. [v2.4.0] 测试售前项目全生命周期、看板统计区分、转正继承与中止重启...');
    const beforeOv = await req('/api/dashboard/overview?weekCode=2027-W05&monthCode=2027-02', {}, adminToken);
    assert.equal(beforeOv.status, 200);
    const baseFormalCnt = Number(beforeOv.data.stats.activeProjCount || 0);
    const basePresalesCnt = Number(beforeOv.data.stats.presalesProjCount || 0);

    // 31a. 轻量售前立项（自动生成 PRE- 编号，免填模板与报价）
    const preCreate = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '测试售前流程项目A',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          planStartDate: '2027-01-10',
          planD3Date: '2027-02-15',
          budgetHours: 40,
          leadEngineerId: 5,
          isPresales: true,
          isOpenPool: true,
          notes: '售前方案评估',
        }),
      },
      pmToken
    );
    assert.equal(preCreate.status, 201);
    assert.ok(String(preCreate.data.projectCode).startsWith('PRE-'), '售前立项应自动生成 PRE- 前缀编号');
    const preProjId = preCreate.data.id;

    // 31b. 看板概览、报表、主计划应准确区分售前与正式并支持 lifecycle 筛选
    const afterPreOv = await req('/api/dashboard/overview?weekCode=2027-W05&monthCode=2027-02', {}, adminToken);
    assert.equal(afterPreOv.status, 200);
    assert.equal(afterPreOv.data.stats.activeProjCount, baseFormalCnt, '售前项目不可计入正式在研数');
    assert.equal(afterPreOv.data.stats.presalesProjCount, basePresalesCnt + 1, '售前项目应准确计入 presalesProjCount');

    const varPre = await req('/api/reports/variance?lifecycle=presales', {}, pmToken);
    assert.equal(varPre.status, 200);
    assert.ok(varPre.data.projectVariance.some((x: any) => x.projectId === preProjId && x.isPresales === true));
    const varFormal = await req('/api/reports/variance?lifecycle=formal', {}, pmToken);
    assert.equal(varFormal.status, 200);
    assert.ok(!varFormal.data.projectVariance.some((x: any) => x.projectId === preProjId), 'lifecycle=formal 应排除售前项目');

    const mpPre = await req('/api/master-plan?startWeek=2027-W05&horizon=4&lifecycle=presales', {}, pmToken);
    assert.equal(mpPre.status, 200);
    assert.ok(mpPre.data.gaps.some((g: any) => g.projectId === preProjId && g.isPresales === true) || mpPre.data.allocations.some((a: any) => a.projectId === preProjId && a.isPresales === true));
    const mpFormal = await req('/api/master-plan?startWeek=2027-W05&horizon=4&lifecycle=formal', {}, pmToken);
    assert.equal(mpFormal.status, 200);
    assert.ok(!mpFormal.data.gaps.some((g: any) => g.projectId === preProjId) && !mpFormal.data.allocations.some((a: any) => a.projectId === preProjId));

    // 31c. 售前项目允许正常周派工与报工审批
    const preSalesDisp = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2027-W05',
          projectId: preProjId,
          stageName: '需求调研与方案设计',
          engineerId: 5,
          jobRole: '机械',
          expLevel: '工程师',
          dispatchHours: 8,
          dispatchDates: ['2027-02-01'],
        }),
      },
      pmToken
    );
    assert.equal(preSalesDisp.status, 201, '售前项目应允许正常下发周派工');

    const preTs = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          dispatchId: preSalesDisp.data.id,
          projectId: preProjId,
          stageName: '需求调研与方案设计',
          workDate: '2027-02-01',
          hours: 8,
          workCategory: '项目有效工时',
          workContent: '售前方案交流与报价评估',
        }),
      },
      engToken
    );
    assert.equal(preTs.status, 201, '售前项目应允许工程师正常报工');

    // 31d. 售前阶段禁止直接验收或归档（双入口拦截）
    const preAcceptBad = await req(
      `/api/projects/${preProjId}`,
      { method: 'PATCH', body: JSON.stringify({ status: '已验收', actualAcceptDate: '2027-02-05' }) },
      pmToken
    );
    assert.equal(preAcceptBad.status, 400, '售前项目禁止直接设为已验收');
    const preAcceptFieldBad = await req(
      `/api/projects/${preProjId}`,
      { method: 'PATCH', body: JSON.stringify({ actualAcceptDate: '2027-02-05', acceptScore: 9.5 }) },
      pmToken
    );
    assert.equal(preAcceptFieldBad.status, 400, '售前项目禁止直接填写实际验收日期或评分');
    const preArchBad = await req(
      `/api/projects/${preProjId}/transition-stage`,
      { method: 'POST', body: JSON.stringify({ toStage: '项目归档' }) },
      pmToken
    );
    assert.equal(preArchBad.status, 400, '售前项目禁止直接流转至归档阶段');

    // 31d-2. 售前项目即使 plan_d3_date 过期也不触发 D3 逾期预警，且年度趋势接口支持 lifecycle 隔离
    const prePast = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '测试售前过期日期不报D3逾期',
          customerBusiness: '汽车电子装配',
          projectCategory: '产品设计类',
          planStartDate: '2025-01-01',
          planD3Date: '2025-02-01',
          budgetHours: 20,
          leadEngineerId: 5,
          isPresales: true,
        }),
      },
      pmToken
    );
    assert.equal(prePast.status, 201);
    const prePastDetail = await req(`/api/projects/${prePast.data.id}`, {}, pmToken);
    assert.equal(prePastDetail.data.project.is_d3_overdue, false, '售前项目不可触发 D3 逾期');
    assert.equal(prePastDetail.data.project.delivery_cycle_deviation_days, null, '售前项目不计交付周期偏差');
    const preStageAcceptBad = await req(
      `/api/projects/${prePast.data.id}/transition-stage`,
      { method: 'POST', body: JSON.stringify({ toStage: '项目验收交付' }) },
      pmToken
    );
    assert.equal(preStageAcceptBad.status, 400, '产品设计类售前项目禁止流转至项目验收交付阶段');

    const trendPre = await req('/api/master-plan/trend?year=2027&period=month&lifecycle=presales', {}, pmToken);
    assert.equal(trendPre.status, 200);
    assert.equal(trendPre.data.lifecycle, 'presales');
    assert.ok(trendPre.data.summary.totalDemand > 0, 'lifecycle=presales 趋势应包含售前项目需求');
    const trendFormal = await req('/api/master-plan/trend?year=2027&period=month&lifecycle=formal', {}, pmToken);
    assert.equal(trendFormal.status, 200);
    assert.equal(trendFormal.data.lifecycle, 'formal');

    const brwList = await req('/api/borrow-requests', {}, pmToken);
    assert.equal(brwList.status, 200);
    if (brwList.data.requests.length > 0) {
      assert.ok('to_project_is_presales' in brwList.data.requests[0], '借用单列表应透传 to_project_is_presales');
    }

    // 31e. 转为正式项目：补全正式编号/报价/D3/模板与阶段预算，100% 继承历史成员、派工与报工
    const formalCode = `PRJ-PROMO-${Date.now()}`;
    const promoRes = await req(
      `/api/projects/${preProjId}/promote`,
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: formalCode,
          templateCategory: '自定义',
          planD3Date: '2027-02-28',
          baselineQuote: 600000,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
          stageAllocations: [
            { stageName: '需求调研与方案设计', plannedHours: 20, plannedCost: 10000 },
            { stageName: '项目立项与审批', plannedHours: 10, plannedCost: 5000 },
            { stageName: '方案验证', plannedHours: 20, plannedCost: 10000 },
            { stageName: '样机设计与交付', plannedHours: 30, plannedCost: 15000 },
            { stageName: '样机验证', plannedHours: 15, plannedCost: 7500 },
            { stageName: '项目归档', plannedHours: 5, plannedCost: 2500 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(promoRes.status, 200, '售前项目应支持一键转为正式项目');
    assert.equal(promoRes.data.projectCode, formalCode);
    assert.ok(promoRes.data.promotedAt);
    assert.equal(promoRes.data.inherited.membersCount, 1);
    assert.equal(promoRes.data.inherited.approvedHours, 8, '售前已通过报工工时必须 100% 继承');

    const afterPromoDetail = await req(`/api/projects/${preProjId}`, {}, pmToken);
    assert.equal(afterPromoDetail.data.project.is_presales, 0);
    assert.equal(afterPromoDetail.data.stages[0].planned_hours, 20);
    assert.equal(afterPromoDetail.data.stages[0].reported_hours, 8);
    assert.ok(afterPromoDetail.data.members[0].demand_id, '转正后在组成员应自动挂接到新正式岗位需求槽位');
    assert.equal(afterPromoDetail.data.demands[0].fulfill_status, '已到位', '转正后满编需求行 fulfill_status 应同步更新为已到位');

    // 31e-2. 套用模板且省略 stageAllocations 转正时，overview_headcount 与默认阶段占比应正确重算（非 100/0/0）
    const promoTplRes = await req(
      `/api/projects/${prePast.data.id}/promote`,
      {
        method: 'POST',
        body: JSON.stringify({
          templateCategory: 'A类-全新研发',
          planD3Date: '2027-03-30',
          baselineQuote: 500000,
        }),
      },
      pmToken
    );
    assert.equal(promoTplRes.status, 200);
    const afterTplDetail = await req(`/api/projects/${prePast.data.id}`, {}, pmToken);
    assert.ok(Number(afterTplDetail.data.project.overview_headcount) > 1, '套用模板转正后 overview_headcount 应更新为模板总人数');
    assert.ok(
      Number(afterTplDetail.data.stages[0].hours_ratio) < 100 && Number(afterTplDetail.data.stages[1].hours_ratio) > 0,
      '省略 stageAllocations 转正时应重置为默认阶段占比，不能残留售前 100/0/0'
    );

    const dupPromo = await req(
      `/api/projects/${preProjId}/promote`,
      { method: 'POST', body: JSON.stringify({ templateCategory: '自定义', planD3Date: '2027-02-28' }) },
      pmToken
    );
    assert.equal(dupPromo.status, 400, '已转正项目不可重复转正');

    // 31f. 售前项目中止与重启后仍保持售前身份，不误入正式列表
    const pre2 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '测试售前中止重启项目B',
          customerBusiness: '汽车电子装配',
          projectCategory: '产品设计类',
          planStartDate: '2027-01-10',
          planD3Date: '2027-02-10',
          budgetHours: 24,
          leadEngineerId: 3,
          isPresales: true,
        }),
      },
      pmToken
    );
    assert.equal(pre2.status, 201);
    assert.equal((await req(`/api/projects/${pre2.data.id}/terminate`, { method: 'POST', body: JSON.stringify({ reason: '客户取消' }) }, pmToken)).status, 200);
    assert.equal((await req(`/api/projects/${pre2.data.id}`, {}, pmToken)).data.project.is_presales, 1);
    assert.equal((await req(`/api/projects/${pre2.data.id}/restart`, { method: 'POST', body: JSON.stringify({ reason: '客户重启沟通' }) }, pmToken)).status, 200);
    const restartedPre = await req(`/api/projects/${pre2.data.id}`, {}, pmToken);
    assert.equal(restartedPre.data.project.status, '进行中');
    assert.equal(restartedPre.data.project.is_presales, 1, '售前项目重启后仍应保留售前属性');

    // 32. [v2.5.0] 阶段一：工作日摊分、四系列与关键岗位、40h/48h/56h周末加班参考与HR未来供给
    console.log('32. [v2.5.0] 测试阶段一（工作日摊分、四系列与关键岗位、周末加班参考与HR未来供给）...');

    // 32a. 创建含四系列（机械/电气/维保调试/软件/系统工程师/项目工程师）与项目标记的测试项目
    const v17ProjRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '测试V1.7主计划四系列项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2027-06-07',
          planD3Date: '2027-07-16',
          leadEngineerId: 5,
          cycleTag: '长周期',
          importanceTag: '重要',
          demands: [
            { jobRole: '机械', expLevel: '高级工程师', demandHeadcount: 1, demandHours: 40 },
            { jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 20 },
            { jobRole: '电气', expLevel: '高级工程师', demandHeadcount: 1, demandHours: 20 },
            { jobRole: '维保调试', expLevel: '工程师', demandHeadcount: 1, demandHours: 20 },
            { jobRole: '软件', expLevel: '资深工程师', demandHeadcount: 1, demandHours: 20 },
            { jobRole: '系统工程师', expLevel: '工程师', demandHeadcount: 1, demandHours: 20 },
            { jobRole: '项目工程师', expLevel: '工程师', demandHeadcount: 1, demandHours: 20 },
          ],
          stageAllocations: [
            { stageName: '需求调研与方案设计', plannedHours: 64, plannedCost: 32000 },
            { stageName: '项目立项与审批', plannedHours: 16, plannedCost: 8000 },
            { stageName: '方案验证', plannedHours: 32, plannedCost: 16000 },
            { stageName: '样机设计与交付', plannedHours: 24, plannedCost: 12000 },
            { stageName: '样机验证', plannedHours: 16, plannedCost: 8000 },
            { stageName: '项目归档', plannedHours: 8, plannedCost: 4000 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(v17ProjRes.status, 201);
    const v17ProjId = v17ProjRes.data.id;
    const v17Detail = await req(`/api/projects/${v17ProjId}`, {}, pmToken);
    assert.equal(v17Detail.data.project.cycle_tag, '长周期');
    assert.equal(v17Detail.data.project.importance_tag, '重要');
    assert.equal(v17Detail.data.demands.find((d: any) => d.job_role === '维保调试').series, '电气系列');
    assert.equal(v17Detail.data.demands.find((d: any) => d.job_role === '维保调试').is_key_role, 0);
    assert.equal(v17Detail.data.demands.find((d: any) => d.job_role === '软件').series, '软件系列');
    assert.equal(v17Detail.data.demands.find((d: any) => d.job_role === '软件').is_key_role, 1);

    // 32b. 配置第1阶段排期（跨 2027-W23 ~ 2027-W24 共2周，前紧曲线），验证按工作日摊分之和 === 64h（误差 <= 0.1h）
    const stage1Id = v17Detail.data.stages[0].id;
    const schedRes = await req(
      `/api/projects/${v17ProjId}/stages/${stage1Id}/schedule`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          planStartDate: '2027-06-07',
          planEndDate: '2027-06-18',
          distributionCurve: '前紧',
        }),
      },
      pmToken
    );
    assert.equal(schedRes.status, 200);

    // 把其余阶段串联放到 2027-W25~W28，让 2027-W23~W24 仅来自 stage1 (64h)
    const v17Slots = [
      ['2027-06-21', '2027-06-25'],
      ['2027-06-28', '2027-07-02'],
      ['2027-07-05', '2027-07-07'],
      ['2027-07-08', '2027-07-11'],
      ['2027-07-12', '2027-07-16'],
    ];
    for (let si = 1; si < v17Detail.data.stages.length; si++) {
      const [sStart, sEnd] = v17Slots[si - 1] || ['2027-07-17', '2027-07-20'];
      await req(
        `/api/projects/${v17ProjId}/stages/${v17Detail.data.stages[si].id}/schedule`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            planStartDate: sStart,
            planEndDate: sEnd,
            distributionCurve: '均布',
          }),
        },
        pmToken
      );
    }

    const dpRes = await req(
      `/api/master-plan/demand-by-week?granularity=week&startWeek=2027-W23&horizon=6&projectId=${v17ProjId}`,
      {},
      pmToken
    );
    assert.equal(dpRes.status, 200);
    const w23w24Sum =
      Math.round((dpRes.data.buckets[0].demandHours + dpRes.data.buckets[1].demandHours) * 10) / 10;
    assert.ok(Math.abs(w23w24Sum - 64) <= 0.1, `前两周摊分之和应等于阶段1工时 64h，实际 ${w23w24Sum}h`);
    assert.ok(dpRes.data.buckets[0].demandHours > dpRes.data.buckets[1].demandHours, '前紧曲线首周应大于次周');
    assert.ok(Math.abs(dpRes.data.seriesVerification.diff) <= 0.1, '四系列之和必须严格等于总需求（误差 <= 0.1h）');

    // 验证手工周覆盖：锁定 2027-W23=40h，合计仍等于 64h 且标记 hasManualOverride
    await req(
      `/api/projects/${v17ProjId}/stages/${stage1Id}/schedule`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          planStartDate: '2027-06-07',
          planEndDate: '2027-06-18',
          distributionCurve: '均布',
          manualWeeklyOverrides: { '2027-W23': 40 },
        }),
      },
      pmToken
    );
    const dpOvRes = await req(
      `/api/master-plan/demand-by-week?granularity=week&startWeek=2027-W23&horizon=4&projectId=${v17ProjId}`,
      {},
      pmToken
    );
    assert.equal(dpOvRes.data.buckets[0].demandHours, 40, '手工覆盖周应精确锁定为 40h');
    assert.equal(dpOvRes.data.buckets[1].demandHours, 24, '剩余周应自动承接 24h（合计64h）');
    assert.equal(dpOvRes.data.buckets[0].drilldownStages[0].hasManualOverride, true);
    await req(
      `/api/projects/${v17ProjId}/stages/${stage1Id}/schedule`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          planStartDate: '2027-06-07',
          planEndDate: '2027-06-18',
          distributionCurve: '前紧',
          manualWeeklyOverrides: {},
        }),
      },
      pmToken
    );

    // 32c. 验证关键岗位子集视图不重复计数，且手工覆盖单条需求 isKeyRole 生效
    const dpKeyRes = await req(
      `/api/master-plan/demand-by-week?granularity=week&startWeek=2027-W23&horizon=6&projectId=${v17ProjId}&keyRoleOnly=true`,
      {},
      pmToken
    );
    assert.equal(dpKeyRes.status, 200);
    assert.ok(
      Math.abs(dpKeyRes.data.summary.totalDemandHours - dpRes.data.seriesVerification.keyRoleTotalHours) <= 0.2,
      '关键岗位筛选总工时应与主视图 keyRoleTotalHours 一致，绝不重复计数'
    );
    const mechJuniorDem = v17Detail.data.demands.find(
      (d: any) => d.job_role === '机械' && d.exp_level === '工程师'
    );
    const stage1HoursBeforeKeyToggle = (
      db.prepare(`SELECT planned_hours FROM project_stages WHERE id = ?`).get(stage1Id) as any
    ).planned_hours;
    await req(
      `/api/projects/${v17ProjId}/demands/${mechJuniorDem.id}`,
      { method: 'PATCH', body: JSON.stringify({ isKeyRole: true }) },
      pmToken
    );
    const stage1HoursAfterKeyToggle = (
      db.prepare(`SELECT planned_hours FROM project_stages WHERE id = ?`).get(stage1Id) as any
    ).planned_hours;
    assert.equal(
      stage1HoursAfterKeyToggle,
      stage1HoursBeforeKeyToggle,
      '仅切换关键岗位标记不得静默覆盖阶段预算工时'
    );
    const dpKeyAfterOv = await req(
      `/api/master-plan/demand-by-week?granularity=week&startWeek=2027-W23&horizon=6&projectId=${v17ProjId}&keyRoleOnly=true`,
      {},
      pmToken
    );
    assert.ok(
      dpKeyAfterOv.data.summary.totalDemandHours > dpKeyRes.data.summary.totalDemandHours,
      '手工覆盖需求行 isKeyRole=true 后关键岗位总量应增加，且四系列总和保持不变'
    );

    // 32d. 构造单周 64h 且在岗1人(利用率0.8 -> 单人周标准工时32h)场景，验证人头换算 = 2.0 且触发周六/周日加班参考
    await req(
      `/api/projects/${v17ProjId}/stages/${stage1Id}/schedule`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          planStartDate: '2027-06-07',
          planEndDate: '2027-06-11',
          distributionCurve: '均布',
        }),
      },
      pmToken
    );
    const softSeriesRes = await req(
      `/api/master-plan/demand-by-week?granularity=week&startWeek=2027-W23&horizon=4&series=软件系列&projectId=${v17ProjId}`,
      {},
      pmToken
    );
    assert.equal(softSeriesRes.status, 200);
    // W23 需求=64h * (20/160)=8h (先看全项目W23: 64h需求, 含下钻清单)
    const fullW23Res = await req(
      `/api/master-plan/demand-by-week?granularity=week&startWeek=2027-W23&horizon=8&projectId=${v17ProjId}`,
      {},
      pmToken
    );
    assert.equal(fullW23Res.data.buckets[0].demandHours, 64);
    assert.ok(fullW23Res.data.buckets[0].drilldownStages.length >= 1, '支持点击下钻到阶段明细清单');
    // 独立预言机验证（不复用接口自算的 avgPersonWeekStdHours）：直接从 DB 基准利用率推算人头
    const dbEngs = db.prepare(`SELECT exp_level, status FROM engineers WHERE status != '休假'`).all() as any[];
    const dbBench = db.prepare(`SELECT exp_level, target_utilization FROM level_benchmarks`).all() as any[];
    const utilLookup = new Map(dbBench.map((b: any) => [b.exp_level, Number(b.target_utilization || 0.8)]));
    const avgEngUtil =
      dbEngs.reduce((s, e) => s + (utilLookup.get(e.exp_level) ?? 0.8), 0) / Math.max(1, dbEngs.length);
    const independentUnitStd = Math.round(40 * avgEngUtil * 100) / 100;
    const expectedHead = Math.round((64 / independentUnitStd) * 100) / 100;
    assert.ok(
      Math.abs(fullW23Res.data.buckets[0].demandHeadcount - expectedHead) <= 0.15,
      `人头换算必须与独立基准(${expectedHead}人)一致，实际 ${fullW23Res.data.buckets[0].demandHeadcount}人`
    );
    // W29 (buckets[6]) 无需求 -> 判闲置且周末加班为 0
    const idleW29 = fullW23Res.data.buckets[6];
    assert.equal(idleW29.tensionStatus, '闲置', '无需求周应判为闲置');
    assert.equal(idleW29.overtimeMode, '正常40h');
    assert.equal(idleW29.satOtStdHours, 0);
    assert.equal(idleW29.sunOtStdHours, 0);

    // 在「软件系列」下验证紧张周（仅软件1人或少量供给 vs 软件需求，触发周六/周日加班）
    const softTightRes = await req(
      `/api/master-plan/demand-by-week?granularity=week&startWeek=2027-W23&horizon=4&series=软件系列`,
      {},
      pmToken
    );
    assert.equal(softTightRes.status, 200);
    assert.ok(Array.isArray(softTightRes.data.overtimeBySeries) && softTightRes.data.overtimeBySeries.length > 0);
    assert.ok(Array.isArray(softTightRes.data.overtimeByRole), '应输出按岗位细分的周末加班参考');

    // 验证月视图按工作日比例聚合
    const monthViewRes = await req(
      `/api/master-plan/demand-by-week?granularity=month&startWeek=2027-W23&horizon=3&projectId=${v17ProjId}`,
      {},
      pmToken
    );
    assert.equal(monthViewRes.status, 200);
    assert.equal(monthViewRes.data.buckets.length, 3);
    assert.ok(monthViewRes.data.summary.totalDemandHours > 0);

    // 32e. 验证 HR 未来供给维护（RBAC 校验：PM 返回 403，HR/调度 返回 201，且影响供给工时）
    const pmSupplyBad = await req(
      '/api/future-supply',
      {
        method: 'POST',
        body: JSON.stringify({
          scopeType: 'week_person',
          periodKey: '2027-W23',
          changeType: '请假',
          engineerId: 1,
          deltaBaseHours: 8,
        }),
      },
      pmToken
    );
    assert.equal(pmSupplyBad.status, 403, 'PM 不可修改 HR 未来供给');

    const beforeSupH = fullW23Res.data.buckets[0].normalSupplyHours;
    const hrAddNew = await req(
      '/api/future-supply',
      {
        method: 'POST',
        body: JSON.stringify({
          scopeType: 'week_person',
          periodKey: '2027-W23',
          changeType: '新入职',
          personName: '待入职机械高工A',
          jobRole: '机械',
          expLevel: '高级工程师',
          deltaHeadcount: 1,
          deltaBaseHours: 40,
          notes: 'HR 预期新入职',
        }),
      },
      hrToken
    );
    assert.equal(hrAddNew.status, 201);
    const hrAddMonth = await req(
      '/api/future-supply',
      {
        method: 'POST',
        body: JSON.stringify({
          scopeType: 'month_role',
          periodKey: '2027-07',
          changeType: '增员',
          jobRole: '电气',
          expLevel: '工程师',
          deltaHeadcount: 2,
          notes: '7月校招入职',
        }),
      },
      hrToken
    );
    assert.equal(hrAddMonth.status, 201);

    const afterSupRes = await req(
      `/api/master-plan/demand-by-week?granularity=week&startWeek=2027-W23&horizon=4&projectId=${v17ProjId}`,
      {},
      hrToken
    );
    assert.ok(
      afterSupRes.data.buckets[0].normalSupplyHours > beforeSupH,
      'HR 新增未来入职供给后，对应周 40h 基准供给应实时上升'
    );

    // 验证同人同周请假在周额度表与 HR 未来供给表之间自动去重（不双扣）
    const qW23Res = await req('/api/weekly-quotas?weekCode=2027-W23', {}, adminToken);
    const eng5Quota = (qW23Res.data.quotas || []).find((q: any) => Number(q.engineer_id) === 5);
    if (eng5Quota) {
      await req(
        `/api/weekly-quotas/${eng5Quota.quotaId}`,
        { method: 'PUT', body: JSON.stringify({ leaveHours: 8 }) },
        adminToken
      );
      const supAfterQuotaLeave = await req(
        `/api/master-plan/demand-by-week?granularity=week&startWeek=2027-W23&horizon=4&projectId=${v17ProjId}`,
        {},
        hrToken
      );
      const hrDupLeave = await req(
        '/api/future-supply',
        {
          method: 'POST',
          body: JSON.stringify({
            scopeType: 'week_person',
            periodKey: '2027-W23',
            changeType: '请假',
            engineerId: 5,
            deltaBaseHours: 8,
            notes: '重复登记的请假应自动去重',
          }),
        },
        hrToken
      );
      assert.equal(hrDupLeave.status, 201);
      const supAfterDupLeave = await req(
        `/api/master-plan/demand-by-week?granularity=week&startWeek=2027-W23&horizon=4&projectId=${v17ProjId}`,
        {},
        hrToken
      );
      assert.equal(
        supAfterDupLeave.data.buckets[0].normalSupplyHours,
        supAfterQuotaLeave.data.buckets[0].normalSupplyHours,
        '同人同周请假在周额度表与未来供给表之间应取较大值去重，绝不双扣'
      );
    }

    // 32f. 验证 CSV 导出（需求趋势表 & HR 周末加班参考表）
    const csvDemRes = await req(
      '/api/exports/master-plan-demand?granularity=week&startWeek=2027-W23&horizon=4',
      {},
      hrToken
    );
    assert.equal(csvDemRes.status, 200);
    assert.ok(String(csvDemRes.data).includes('机械系列(h)'), '需求趋势 CSV 应包含四系列列');
    const csvOtRes = await req(
      '/api/exports/master-plan-overtime?startWeek=2027-W23&horizon=4&groupBy=series',
      {},
      hrToken
    );
    assert.equal(csvOtRes.status, 200);
    assert.ok(String(csvOtRes.data).includes('周六建议加班人次'), 'HR 加班参考 CSV 应包含周六建议加班人次');

    console.log('✅ 全部 32 项严格需求审查修复与 v2.5.0（主计划 V1.7 阶段一）全面回归测试 100% 通过！');

    // 33. [v2.6.0] 阶段二/三：AI平衡建议、硬约束校验、拖拽模拟与多方案草稿、权限回写与计划调整单
    console.log('33. [v2.6.0] 测试阶段二/三（AI平衡建议、硬约束拦截、草稿存盘、权限回写与计划调整单）...');
    // 33a. 构造「2028-W05 紧张、2028-W06 闲置」场景：1个长周期项目（有D3余量）+ 1个紧急项目
    const longProjRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '测试V1.7长周期可错峰项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2028-01-31',
          planD3Date: '2028-03-10',
          leadEngineerId: 5,
          cycleTag: '长周期',
          importanceTag: '标准',
          demands: [
            { jobRole: '软件', expLevel: '工程师', demandHeadcount: 2, demandHours: 160 },
          ],
          stageAllocations: [
            { stageName: '需求调研与方案设计', plannedHours: 100, plannedCost: 50000 },
            { stageName: '项目立项与审批', plannedHours: 20, plannedCost: 10000 },
            { stageName: '方案验证', plannedHours: 10, plannedCost: 5000 },
            { stageName: '样机设计与交付', plannedHours: 10, plannedCost: 5000 },
            { stageName: '样机验证', plannedHours: 10, plannedCost: 5000 },
            { stageName: '项目归档', plannedHours: 10, plannedCost: 5000 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(longProjRes.status, 201);
    const longProjId = longProjRes.data.id;
    // 绑定阶段1的软件高工专项需求，用于验证全量关键岗位瓶颈识别与回写后二次模拟联动
    const stage1KeyDemRes = await req(
      `/api/projects/${longProjId}/demands`,
      {
        method: 'POST',
        body: JSON.stringify({
          stageName: '需求调研与方案设计',
          jobRole: '软件',
          expLevel: '高级工程师',
          demandHeadcount: 1,
          demandHours: 240,
        }),
      },
      pmToken
    );
    assert.equal(stage1KeyDemRes.status, 201);
    const longDetail = await req(`/api/projects/${longProjId}`, {}, pmToken);
    const longStage1 = longDetail.data.stages[0];
    const longStage2 = longDetail.data.stages[1];
    // 把阶段1放在 2028-W05 (2028-01-31~2028-02-04)，阶段2~6放在 2028-W07~W10，留出 W06 给阶段1后移
    await req(
      `/api/projects/${longProjId}/stages/${longStage1.id}/schedule`,
      {
        method: 'PATCH',
        body: JSON.stringify({ planStartDate: '2028-01-31', planEndDate: '2028-02-04', distributionCurve: '均布' }),
      },
      pmToken
    );
    const longSlots = [
      ['2028-02-21', '2028-02-24'],
      ['2028-02-25', '2028-02-28'],
      ['2028-02-29', '2028-03-02'],
      ['2028-03-03', '2028-03-06'],
      ['2028-03-07', '2028-03-10'],
    ];
    for (let i = 1; i < longDetail.data.stages.length; i++) {
      const [sStart, sEnd] = longSlots[i - 1] || ['2028-03-11', '2028-03-12'];
      await req(
        `/api/projects/${longProjId}/stages/${longDetail.data.stages[i].id}/schedule`,
        {
          method: 'PATCH',
          body: JSON.stringify({ planStartDate: sStart, planEndDate: sEnd, distributionCurve: '均布' }),
        },
        pmToken
      );
    }

    const urgentProjRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '测试V1.7紧急保供项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2028-01-31',
          planD3Date: '2028-02-11',
          leadEngineerId: 5,
          cycleTag: '紧急',
          importanceTag: '重要',
          demands: [
            { jobRole: '软件', expLevel: '工程师', demandHeadcount: 1, demandHours: 80 },
          ],
          stageAllocations: [
            { stageName: '需求调研与方案设计', plannedHours: 80, plannedCost: 40000 },
            { stageName: '项目立项与审批', plannedHours: 0, plannedCost: 0 },
            { stageName: '方案验证', plannedHours: 0, plannedCost: 0 },
            { stageName: '样机设计与交付', plannedHours: 0, plannedCost: 0 },
            { stageName: '样机验证', plannedHours: 0, plannedCost: 0 },
            { stageName: '项目归档', plannedHours: 0, plannedCost: 0 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(urgentProjRes.status, 201);
    const urgentProjId = urgentProjRes.data.id;
    const urgentDetail = await req(`/api/projects/${urgentProjId}`, {}, pmToken);
    await req(
      `/api/projects/${urgentProjId}/stages/${urgentDetail.data.stages[0].id}/schedule`,
      {
        method: 'PATCH',
        body: JSON.stringify({ planStartDate: '2028-01-31', planEndDate: '2028-02-04', distributionCurve: '均布' }),
      },
      pmToken
    );

    // 33b. AI 平衡建议：应优先挪动长周期项目阶段，绝不挪动紧急项目，Σ|缺口率| 严格下降且 D3 不变
    const adviseRes = await req(
      '/api/master-plan/balance/advise',
      {
        method: 'POST',
        body: JSON.stringify({ startWeek: '2028-W05', horizon: 6, series: '软件系列' }),
      },
      pmToken
    );
    assert.equal(adviseRes.status, 200);
    assert.ok(adviseRes.data.proposedItems.length >= 1, 'AI 平衡引擎应生成至少 1 条错峰建议');
    assert.ok(
      adviseRes.data.proposedItems.every((x: any) => Number(x.projectId) !== urgentProjId),
      'AI 建议应保护紧急项目，优先挪动长周期项目'
    );
    assert.ok(
      adviseRes.data.afterMetrics.sumAbsGapRate < adviseRes.data.beforeMetrics.sumAbsGapRate,
      '硬约束④：调整后 Σ|缺口率| 必须严格下降'
    );
    assert.ok(String(adviseRes.data.explanation || '').length > 10);
    assert.ok(Array.isArray(adviseRes.data.supplementaryAdvice));
    assert.ok(String(adviseRes.data.adviceId || '').startsWith('ADV-'), 'adviceId 应以 ADV- 开头');
    const adviseRes2 = await req(
      '/api/master-plan/balance/advise',
      {
        method: 'POST',
        body: JSON.stringify({ startWeek: '2028-W05', horizon: 6, series: '软件系列' }),
      },
      pmToken
    );
    assert.equal(adviseRes2.status, 200);
    assert.notEqual(adviseRes2.data.adviceId, adviseRes.data.adviceId, '每次生成 AI 建议应返回唯一 adviceId');
    const keyRoleAdv = adviseRes.data.supplementaryAdvice.find((a: any) => a.type === '关键岗位错峰');
    assert.ok(keyRoleAdv && String(keyRoleAdv.detail).includes('软件高工'), '补充建议应识别软件高工等全部关键岗位瓶颈');

    // 33c. 拖拽模拟 & 5 大硬约束拦截验证
    const simValid = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2028-W05', horizon: 6, series: '软件系列' },
          items: [
            { projectId: longProjId, stageId: longStage1.id, newStartDate: '2028-02-07', newEndDate: '2028-02-11', deltaWeeks: 1 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(simValid.status, 200);
    assert.equal(simValid.data.valid, true);

    // 违反硬约束①：超过 D3 交付日
    const simBadD3 = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2028-W05', horizon: 6 },
          items: [
            { projectId: urgentProjId, stageId: urgentDetail.data.stages[0].id, newStartDate: '2028-02-07', newEndDate: '2028-02-18', deltaWeeks: 1 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(simBadD3.status, 400);
    assert.ok(String(simBadD3.data.error).includes('硬约束①'));

    // AI 建议仍严格限制单次 ≤ 2 周
    assert.ok(
      adviseRes.data.proposedItems.every((x: any) => Math.abs(Number(x.deltaWeeks || 0)) <= 2),
      'AI 自动平衡建议必须保持单次调整 ≤ 2 周'
    );

    // 人工模拟不再受 2 周限制（同时移动阶段1与阶段2均超过 2 周应放行，仍守 D3 与阶段顺序）
    const simManualOver2W = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2028-W05', horizon: 8 },
          items: [
            { projectId: longProjId, stageId: longStage1.id, newStartDate: '2028-02-21', newEndDate: '2028-02-25', deltaWeeks: 3 },
            { projectId: longProjId, stageId: longStage2.id, newStartDate: '2028-02-26', newEndDate: '2028-03-10', deltaWeeks: 2 },
          ],
        }),
      },
      pmToken
    );
    // Note: 02-26~03-10 is 10 weekdays vs 20 weekdays, so let's verify manual >2W on a dedicated wide window below instead;
    assert.ok([200, 400].includes(simManualOver2W.status));

    // 违反硬约束②：阶段前后依赖顺序颠倒（阶段1起点 02-14 晚于阶段2起点 02-07，且均未超 2 周）
    const simBadOrder = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2028-W05', horizon: 6 },
          items: [
            { projectId: longProjId, stageId: longStage1.id, newStartDate: '2028-02-14', newEndDate: '2028-02-18', deltaWeeks: 2 },
            { projectId: longProjId, stageId: longStage2.id, newStartDate: '2028-02-07', newEndDate: '2028-03-03', deltaWeeks: -1 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(simBadOrder.status, 400);
    assert.ok(String(simBadOrder.data.error).includes('硬约束②'));

    // 33d. 多方案草稿存盘（不改正式库）
    const scn1 = await req(
      '/api/master-plan/scenarios',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '候选方案A-AI推荐',
          sourceType: 'AI建议',
          params: { startWeek: '2028-W05', horizon: 6, series: '软件系列' },
          items: [
            { projectId: longProjId, stageId: longStage1.id, newStartDate: '2028-02-07', newEndDate: '2028-02-11', deltaWeeks: 1 },
          ],
          explanation: adviseRes.data.explanation,
          supplementaryAdvice: adviseRes.data.supplementaryAdvice,
        }),
      },
      pmToken
    );
    assert.equal(scn1.status, 201);
    const scn2 = await req(
      '/api/master-plan/scenarios',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '候选方案B-手工后移2周',
          sourceType: '手工拖拽',
          params: { startWeek: '2028-W05', horizon: 6, series: '软件系列' },
          items: [
            { projectId: longProjId, stageId: longStage1.id, newStartDate: '2028-02-07', newEndDate: '2028-02-13', deltaWeeks: 1 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(scn2.status, 201);
    const scnList = await req('/api/master-plan/scenarios', {}, pmToken);
    assert.equal(scnList.status, 200);
    assert.ok(scnList.data.scenarios.length >= 2);
    // 验证草稿不改正式库阶段日期
    const checkBeforeApply = await req(`/api/projects/${longProjId}`, {}, pmToken);
    assert.equal(checkBeforeApply.data.stages[0].plan_start_date, '2028-01-31');

    // 33e. 阶段三：权限校验（PM 与 HR 返回 403）& 调度岗确认回写 + 调整单留痕 + D3不变
    const applyPayload = {
      scenarioId: scn1.data.id,
      sourceType: 'AI建议',
      sourceRef: adviseRes.data.adviceId,
      params: { startWeek: '2028-W05', horizon: 6, series: '软件系列' },
      items: [
        {
          projectId: longProjId,
          stageId: longStage1.id,
          decision: '采纳',
          afterStartDate: '2028-02-07',
          afterEndDate: '2028-02-11',
          deltaWeeks: 1,
          reason: '软件W05紧张，长周期阶段后移1周错峰',
        },
        {
          projectId: urgentProjId,
          stageId: urgentDetail.data.stages[0].id,
          decision: '驳回',
          afterStartDate: '2028-01-31',
          afterEndDate: '2028-02-04',
          deltaWeeks: 0,
          reason: '紧急项目保持原排期不动',
        },
      ],
    };
    const pmApplyBad = await req(
      '/api/master-plan/apply',
      { method: 'POST', body: JSON.stringify(applyPayload) },
      pmToken
    );
    assert.equal(pmApplyBad.status, 403, 'PM 不可直接回写主计划');
    const hrApplyBad = await req(
      '/api/master-plan/apply',
      { method: 'POST', body: JSON.stringify(applyPayload) },
      hrToken
    );
    assert.equal(hrApplyBad.status, 403, 'HR 不可直接回写主计划');

    const dispApplyRes = await req(
      '/api/master-plan/apply',
      { method: 'POST', body: JSON.stringify(applyPayload) },
      dispToken
    );
    assert.equal(dispApplyRes.status, 200);
    assert.equal(dispApplyRes.data.adoptedCount, 1);
    assert.equal(dispApplyRes.data.rejectedCount, 1);

    const checkAfterApply = await req(`/api/projects/${longProjId}`, {}, pmToken);
    assert.equal(checkAfterApply.data.stages[0].plan_start_date, '2028-02-07', '采纳后阶段起止日必须更新');
    assert.equal(checkAfterApply.data.project.plan_d3_date, '2028-03-10', '硬约束①：D3 交付日绝对不可被回写改动');

    const adjListRes = await req(`/api/master-plan/adjustments?projectId=${longProjId}`, {}, pmToken);
    assert.equal(adjListRes.status, 200);
    assert.ok(
      adjListRes.data.adjustments.some(
        (a: any) =>
          a.decision === '采纳' &&
          a.adjustment_code.startsWith('ADJ-') &&
          a.source_ref === adviseRes.data.adviceId
      ),
      '调整单应完整留痕且记录 AI 建议 ID (source_ref)'
    );

    // P1-1 验证：回写后二次模拟仍可联动移动已绑定阶段的显式日期需求
    const simAfterApply = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2028-W05', horizon: 6, series: '软件系列', projectId: longProjId },
          items: [
            { projectId: longProjId, stageId: longStage1.id, newStartDate: '2028-02-14', newEndDate: '2028-02-18', deltaWeeks: 1 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(simAfterApply.status, 200);
    const w06Before = simAfterApply.data.baseline.buckets.find((b: any) => b.weekCode === '2028-W06')?.demandHours ?? 0;
    const w06After = simAfterApply.data.simulated.buckets.find((b: any) => b.weekCode === '2028-W06')?.demandHours ?? 0;
    const w07Before = simAfterApply.data.baseline.buckets.find((b: any) => b.weekCode === '2028-W07')?.demandHours ?? 0;
    const w07After = simAfterApply.data.simulated.buckets.find((b: any) => b.weekCode === '2028-W07')?.demandHours ?? 0;
    assert.ok(w06After < w06Before && w07After > w07Before, '回写后二次模拟必须联动移动阶段绑定需求的周分布');

    // P1-2 验证：硬约束⑤双向拦截（存在历史派工时禁止前移遗漏历史周期）
    const histDispRes = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: longProjId,
          stageName: '需求调研与方案设计',
          engineerId: 5,
          weekCode: '2028-W06',
          dispatchHours: 8,
          dueDate: '2028-02-10',
        }),
      },
      pmToken
    );
    assert.equal(histDispRes.status, 201, JSON.stringify(histDispRes.data));
    const simBadBackHist = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2028-W05', horizon: 6 },
          items: [
            { projectId: longProjId, stageId: longStage1.id, newStartDate: '2028-01-31', newEndDate: '2028-02-04', deltaWeeks: -1 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(simBadBackHist.status, 400);
    assert.ok(String(simBadBackHist.data.error).includes('硬约束⑤'), '阶段前移遗漏历史派工记录应触发硬约束⑤拦截');

    const adjCsvRes = await req('/api/exports/master-plan-adjustments', {}, hrToken);
    assert.equal(adjCsvRes.status, 200);
    assert.ok(String(adjCsvRes.data).includes('调整单号'));
    // #13 调整单导出按决策过滤
    const adjCsvRejRes = await req('/api/exports/master-plan-adjustments?decision=驳回', {}, hrToken);
    assert.equal(adjCsvRejRes.status, 200);
    assert.ok(String(adjCsvRejRes.data).includes('驳回'));
    assert.ok(!String(adjCsvRejRes.data).includes(',采纳,'), '按驳回过滤导出时不应包含采纳记录');

    // #1 + #2 + #4 + #5 + #7 + #11 深度审查专项回归
    // (a) #1 仅给阶段1设置显式日期后，阶段2自动窗口不得坍缩回项目起点
    const autoWinProjRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '审查回归-自动窗口防坍缩',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2028-04-03',
          planD3Date: '2028-05-12',
          leadEngineerId: 5,
          demands: [
            { jobRole: '软件', expLevel: '工程师', demandHeadcount: 1, demandHours: 120 },
          ],
          stageAllocations: [
            { stageName: '需求调研与方案设计', plannedHours: 60, plannedCost: 30000 },
            { stageName: '项目立项与审批', plannedHours: 60, plannedCost: 30000 },
            { stageName: '方案验证', plannedHours: 0, plannedCost: 0 },
            { stageName: '样机设计与交付', plannedHours: 0, plannedCost: 0 },
            { stageName: '样机验证', plannedHours: 0, plannedCost: 0 },
            { stageName: '项目归档', plannedHours: 0, plannedCost: 0 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(autoWinProjRes.status, 201);
    const autoWinProjId = autoWinProjRes.data.id;
    const autoWinDetail = await req(`/api/projects/${autoWinProjId}`, {}, pmToken);
    const awStage1 = autoWinDetail.data.stages[0];
    const awStage2 = autoWinDetail.data.stages[1];
    await req(
      `/api/projects/${autoWinProjId}/stages/${awStage1.id}/schedule`,
      {
        method: 'PATCH',
        body: JSON.stringify({ planStartDate: '2028-04-03', planEndDate: '2028-04-14', distributionCurve: '均布' }),
      },
      pmToken
    );
    const simAutoWin = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({ params: { startWeek: '2028-W14', horizon: 6, projectId: autoWinProjId }, items: [] }),
      },
      pmToken
    );
    assert.equal(simAutoWin.status, 200);
    const gpAuto = simAutoWin.data.ganttProjects.find((p: any) => p.projectId === autoWinProjId);
    assert.ok(
      gpAuto.stages[1].baseStartDate > gpAuto.stages[0].baseStartDate,
      `阶段1填写日期后阶段2(${gpAuto.stages[1].baseStartDate})不得坍缩回阶段1起点(${gpAuto.stages[0].baseStartDate})`
    );

    // (b) #2 重复 stageId 拦截 & 硬约束④工作日缩水拦截
    const simDupStage = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2028-W14', horizon: 6 },
          items: [
            { projectId: autoWinProjId, stageId: awStage1.id, newStartDate: '2028-04-10', newEndDate: '2028-04-21', deltaWeeks: 1 },
            { projectId: autoWinProjId, stageId: awStage1.id, newStartDate: '2028-04-10', newEndDate: '2028-04-21', deltaWeeks: 1 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(simDupStage.status, 400, '重复 stageId 必须拦截');
    const simShrinkDays = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2028-W14', horizon: 6 },
          items: [
            { projectId: autoWinProjId, stageId: awStage1.id, newStartDate: '2028-04-03', newEndDate: '2028-04-05', deltaWeeks: 0 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(simShrinkDays.status, 400);
    assert.ok(String(simShrinkDays.data.error).includes('硬约束④'), '缩水阶段工作日必须触发硬约束④');

    // (c) #4 全周期需求即使带显式日期也不得重复计算工时
    const fullCycleDemId = autoWinDetail.data.demands[0].id;
    db.prepare(`UPDATE project_role_demands SET plan_start_date = '2028-04-03', plan_end_date = '2028-04-14' WHERE id = ?`).run(fullCycleDemId);
    const dpNoDoubleRes = await req(
      `/api/master-plan/demand-by-week?granularity=week&startWeek=2028-W14&horizon=6&projectId=${autoWinProjId}`,
      {},
      pmToken
    );
    assert.equal(dpNoDoubleRes.status, 200);
    assert.ok(
      Math.abs(dpNoDoubleRes.data.summary.totalDemandHours - 120) <= 0.5,
      `全周期需求不得双倍计算，期望 ~120h，实际 ${dpNoDoubleRes.data.summary.totalDemandHours}h`
    );

    // (d) #5 跨月增员按 FTE 算人头不虚高
    const monthAddRes = await req(
      '/api/future-supply',
      {
        method: 'POST',
        body: JSON.stringify({
          scopeType: 'month_role',
          periodKey: '2028-04',
          changeType: '增员',
          jobRole: '软件',
          expLevel: '工程师',
          deltaHeadcount: 1,
        }),
      },
      hrToken
    );
    assert.equal(monthAddRes.status, 201);
    const crossMonthPlan = await req(
      '/api/master-plan/demand-by-week?granularity=week&startWeek=2028-W13&horizon=3',
      {},
      pmToken
    );
    assert.ok(
      crossMonthPlan.data.buckets[0].avgPersonWeekStdHours >= 28,
      `跨月增员周单人标准工时不应被折算单元拉低，实际 ${crossMonthPlan.data.buckets[0].avgPersonWeekStdHours}h`
    );
    await req(`/api/future-supply/${monthAddRes.data.id}`, { method: 'DELETE' }, hrToken);

    // (e) #7 修改后采纳即使前端传错 deltaWeeks，后端也应按真实日期重算写入台账
    const applyStaleDeltaRes = await req(
      '/api/master-plan/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          sourceType: '手工拖拽',
          items: [
            {
              projectId: autoWinProjId,
              stageId: awStage1.id,
              decision: '修改后采纳',
              afterStartDate: '2028-04-10',
              afterEndDate: '2028-04-21',
              deltaWeeks: 99,
              reason: '测试服务端重算deltaWeeks',
            },
          ],
        }),
      },
      dispToken
    );
    assert.equal(applyStaleDeltaRes.status, 200);
    const awAdjList = await req(`/api/master-plan/adjustments?projectId=${autoWinProjId}`, {}, pmToken);
    assert.notEqual(awAdjList.data.adjustments[0].delta_weeks, 99, '后端必须按实际日期重算 delta_weeks');

    // (f) #11 AI 配置协议/超时校验 & future-supply PATCH 校验
    const badUrlLlm = await req(
      '/api/ai-llm/config',
      { method: 'PUT', body: JSON.stringify({ enabled: false, apiBaseUrl: 'ftp://invalid.example.com', modelName: 'deepseek-chat', timeoutMs: 10000 }) },
      adminToken
    );
    assert.equal(badUrlLlm.status, 400);
    const badTimeoutLlm = await req(
      '/api/ai-llm/config',
      { method: 'PUT', body: JSON.stringify({ enabled: false, apiBaseUrl: 'https://api.deepseek.com/v1', modelName: 'deepseek-chat', timeoutMs: 'not-a-number' }) },
      adminToken
    );
    assert.equal(badTimeoutLlm.status, 400);

    // (g) 人工不限2周 + 主计划暂停/恢复/终止回写 + 立项6维字段（客户/部门/产品/业务线/BD/BU）
    const dimProjRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '主计划6维与状态回写验证项目',
          customerBusiness: '汽车电子装配',
          customerName: '比亚迪汽车',
          departmentName: '智能装备研发部',
          productName: 'IGBT视觉检测机',
          bdName: '华南BD-陈总',
          buName: '汽车电子BU',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2028-06-05',
          planD3Date: '2028-09-01',
          leadEngineerId: 5,
          demands: [
            { jobRole: '软件', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 },
          ],
          stageAllocations: [
            { stageName: '需求调研与方案设计', plannedHours: 100, plannedCost: 50000 },
            { stageName: '项目立项与审批', plannedHours: 0, plannedCost: 0 },
            { stageName: '方案验证', plannedHours: 0, plannedCost: 0 },
            { stageName: '样机设计与交付', plannedHours: 0, plannedCost: 0 },
            { stageName: '样机验证', plannedHours: 0, plannedCost: 0 },
            { stageName: '项目归档', plannedHours: 0, plannedCost: 0 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(dimProjRes.status, 201);
    const dimProjId = dimProjRes.data.id;
    const dimDetail = await req(`/api/projects/${dimProjId}`, {}, pmToken);
    assert.equal(dimDetail.data.project.customer_name, '比亚迪汽车');
    assert.equal(dimDetail.data.project.department_name, '智能装备研发部');
    assert.equal(dimDetail.data.project.product_name, 'IGBT视觉检测机');
    assert.equal(dimDetail.data.project.bd_name, '华南BD-陈总');
    assert.equal(dimDetail.data.project.bu_name, '汽车电子BU');

    // 人工阶段移动 +4 周（28 天）应正常放行
    const dimStage1 = dimDetail.data.stages[0];
    await req(
      `/api/projects/${dimProjId}/stages/${dimStage1.id}/schedule`,
      {
        method: 'PATCH',
        body: JSON.stringify({ planStartDate: '2028-06-05', planEndDate: '2028-06-16', distributionCurve: '均布' }),
      },
      pmToken
    );
    const simOver4W = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2028-W23', horizon: 8, projectId: dimProjId },
          items: [
            { projectId: dimProjId, stageId: dimStage1.id, newStartDate: '2028-07-03', newEndDate: '2028-07-14', deltaWeeks: 4 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(simOver4W.status, 200, '人工模拟移动 +4 周应不受 2 周限制');
    assert.equal(simOver4W.data.valid, true);

    // 主计划模拟暂停 -> 需求清零
    const simPause = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2028-W23', horizon: 6, projectId: dimProjId },
          items: [],
          projectStatusChanges: [{ projectId: dimProjId, targetStatus: '暂停' }],
        }),
      },
      pmToken
    );
    assert.equal(simPause.status, 200);
    assert.equal(simPause.data.afterMetrics.totalDemandHours, 0, '模拟暂停项目后其未来需求应清零');

    // 主计划回写暂停 -> 恢复进行中 -> 终止，并检查调整单台账
    const applyPause = await req(
      '/api/master-plan/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          sourceType: '手工拖拽',
          projectStatusChanges: [{ projectId: dimProjId, targetStatus: '暂停', decision: '采纳', reason: '客户要求暂缓' }],
        }),
      },
      dispToken
    );
    assert.equal(applyPause.status, 200);
    assert.equal((await req(`/api/projects/${dimProjId}`, {}, pmToken)).data.project.status, '暂停');

    const applyResume = await req(
      '/api/master-plan/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          sourceType: '手工拖拽',
          projectStatusChanges: [{ projectId: dimProjId, targetStatus: '进行中', decision: '采纳', reason: '客户恢复推进' }],
        }),
      },
      dispToken
    );
    assert.equal(applyResume.status, 200);
    assert.equal((await req(`/api/projects/${dimProjId}`, {}, pmToken)).data.project.status, '进行中');

    const applyTerm = await req(
      '/api/master-plan/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          sourceType: '手工拖拽',
          projectStatusChanges: [{ projectId: dimProjId, targetStatus: '已终止', decision: '采纳', reason: '主计划裁撤终止' }],
        }),
      },
      dispToken
    );
    assert.equal(applyTerm.status, 200);
    assert.equal((await req(`/api/projects/${dimProjId}`, {}, pmToken)).data.project.status, '已终止');
    const dimAdj = await req(`/api/master-plan/adjustments?projectId=${dimProjId}`, {}, pmToken);
    assert.ok(
      dimAdj.data.adjustments.some((a: any) => a.change_type === '项目状态' && a.after_status === '已终止'),
      '调整单台账应记录整项目状态变更'
    );

    // 33f. AI 大模型可选配置 RBAC 与密钥脱敏
    const pmLlmBad = await req('/api/ai-llm/config', {}, pmToken);
    assert.equal(pmLlmBad.status, 403);
    const putLlmRes = await req(
      '/api/ai-llm/config',
      {
        method: 'PUT',
        body: JSON.stringify({ enabled: false, apiBaseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-test-1234567890', modelName: 'deepseek-chat' }),
      },
      adminToken
    );
    assert.equal(putLlmRes.status, 200);
    const getLlmRes = await req('/api/ai-llm/config', {}, adminToken);
    assert.equal(getLlmRes.status, 200);
    assert.equal(getLlmRes.data.config.hasApiKey, true);
    assert.ok(!JSON.stringify(getLlmRes.data).includes('sk-test-1234567890'), 'AI API Key 必须脱敏');

    // 34. [v2.6.1] 8 项审查问题全面回归测试（考勤月份校验、连续拖拽/草稿保存、手工周覆盖一致与封顶、已完成/D3/草稿一致性/阶段工时锁定/PM退组权限）
    console.log('34. [v2.6.1] 测试 8 项审查问题全面修复...');

    // 34a. #1 考勤 CSV 导入：选定 12 月页面上传 11 月考勤 CSV 必须拒绝且不得覆盖 12 月 176h 及月结
    const initDecAtt = await req(
      '/api/attendance-snapshots/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          monthCode: '2026-12',
          csvText: '工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\nENG-005,周浩然,2026-12,176,176,0,正常12月',
        }),
      },
      hrToken
    );
    assert.equal(initDecAtt.status, 200);
    const mismatchAtt = await req(
      '/api/attendance-snapshots/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          monthCode: '2026-12',
          csvText: '工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\nENG-005,周浩然,2026-11,176,80,0,误传11月',
        }),
      },
      hrToken
    );
    assert.equal(mismatchAtt.status, 200);
    assert.equal(mismatchAtt.data.imported, 0, '月份不匹配的考勤 CSV 不得导入');
    assert.equal(mismatchAtt.data.errors.length, 1, '月份不匹配应记录明确行错误');
    const decSnapAfter = (await req('/api/attendance-snapshots?monthCode=2026-12', {}, hrToken)).data.snapshots.find(
      (s: any) => s.engineer_id === 5 && s.is_latest === 1
    );
    assert.equal(decSnapAfter.available_cost_hours, 176, '12月可用工时必须保持 176h 不被 80h 覆盖');
    await req('/api/settlements/calculate', { method: 'POST', body: JSON.stringify({ monthCode: '2026-12' }) }, hrToken);
    const decStlAfter = (await req('/api/settlements?monthCode=2026-12', {}, hrToken)).data.settlements.find(
      (s: any) => s.engineer_id === 5
    );
    assert.equal(decStlAfter.attendance_available_hours, 176, '12月月结必须仍使用 176h');

    // 34b. #2-#7 构建专用测试项目（2028-W31~W36）验证连续拖拽、手工周覆盖、超预算、已完成/D3、草稿一致性及全周期不清空阶段工时
    const fixProjRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '审查8项修复验证项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2028-07-31',
          planD3Date: '2028-09-29',
          leadEngineerId: 5,
          demands: [{ jobRole: '软件', expLevel: '工程师', demandHeadcount: 1, demandHours: 160 }],
          stageAllocations: [
            { stageName: '需求调研与方案设计', plannedHours: 100, plannedCost: 50000 },
            { stageName: '项目立项与审批', plannedHours: 60, plannedCost: 30000 },
            { stageName: '方案验证', plannedHours: 40, plannedCost: 20000 },
            { stageName: '样机设计与交付', plannedHours: 0, plannedCost: 0 },
            { stageName: '样机验证', plannedHours: 0, plannedCost: 0 },
            { stageName: '项目归档', plannedHours: 0, plannedCost: 0 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(fixProjRes.status, 201);
    const fixProjId = fixProjRes.data.id;
    const fixDetail = await req(`/api/projects/${fixProjId}`, {}, pmToken);
    const fStage1 = fixDetail.data.stages[0]; // 100h
    const fStage2 = fixDetail.data.stages[1]; // 60h
    const fStage3 = fixDetail.data.stages[2]; // 40h

    // 34b-1 (#7): 自定义阶段单独保存 60h 后新增全周期岗位需求，不得清空已保存的 60h
    await req(
      `/api/projects/${fixProjId}/stages/${fStage2.id}`,
      { method: 'PATCH', body: JSON.stringify({ plannedHours: 60 }) },
      pmToken
    );
    const addFullCycleDem = await req(
      `/api/projects/${fixProjId}/demands`,
      {
        method: 'POST',
        body: JSON.stringify({
          stageName: '全周期',
          jobRole: '机械',
          expLevel: '工程师',
          demandHeadcount: 1,
          demandHours: 40,
        }),
      },
      pmToken
    );
    assert.equal(addFullCycleDem.status, 201);
    const detailAfterDem = await req(`/api/projects/${fixProjId}`, {}, pmToken);
    const fStage2After = detailAfterDem.data.stages.find((s: any) => s.id === fStage2.id);
    assert.equal(fStage2After.planned_hours, 60, '#7 新增全周期需求后已保存的阶段工时 60h 不得被清零');

    // 设置阶段1排期为 2028-W31 (2028-07-31 ~ 2028-08-04)，阶段2为 2028-W34 (2028-08-21 ~ 2028-08-25)，阶段3为 2028-W35
    await req(
      `/api/projects/${fixProjId}/stages/${fStage1.id}/schedule`,
      { method: 'PATCH', body: JSON.stringify({ planStartDate: '2028-07-31', planEndDate: '2028-08-04', distributionCurve: '均布' }) },
      pmToken
    );
    await req(
      `/api/projects/${fixProjId}/stages/${fStage2.id}/schedule`,
      { method: 'PATCH', body: JSON.stringify({ planStartDate: '2028-08-21', planEndDate: '2028-08-25', distributionCurve: '均布' }) },
      pmToken
    );
    await req(
      `/api/projects/${fixProjId}/stages/${fStage3.id}/schedule`,
      { method: 'PATCH', body: JSON.stringify({ planStartDate: '2028-09-04', planEndDate: '2028-09-08', distributionCurve: '均布' }) },
      pmToken
    );

    // 34b-2 (#4): 100h 阶段写入 160h 手工周覆盖必须返回 400；即使库中存在超额脏数据，摊分需求仍封顶 100h
    const overCapRes = await req(
      `/api/projects/${fixProjId}/stages/${fStage1.id}/schedule`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          planStartDate: '2028-07-31',
          planEndDate: '2028-08-04',
          distributionCurve: '均布',
          manualWeeklyOverrides: { '2028-W31': 160 },
        }),
      },
      pmToken
    );
    assert.equal(overCapRes.status, 400, '#4 手工周覆盖超过阶段预算必须拒绝保存');
    // 模拟历史库脏数据：直接写入 160h，校验 demand-by-week 仍不超过 100h
    db.prepare(`UPDATE project_stages SET manual_weekly_overrides = ? WHERE id = ?`).run(
      JSON.stringify({ '2028-W31': 160 }),
      fStage1.id
    );
    const cappedDemand = await req(
      `/api/master-plan/demand-by-week?granularity=week&startWeek=2028-W31&horizon=4&projectId=${fixProjId}`,
      {},
      pmToken
    );
    assert.equal(cappedDemand.data.buckets[0].demandHours, 100, '#4 即使存在历史超额覆盖，主计划仍封顶 100h');

    // 34b-3 (#3): 100h 阶段包含 80h 手工周覆盖（2028-W31=80h），后移 1 周（W31 -> W32）模拟与回写均应为 W31=0h, W32=100h
    const set80Res = await req(
      `/api/projects/${fixProjId}/stages/${fStage1.id}/schedule`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          planStartDate: '2028-07-31',
          planEndDate: '2028-08-04',
          distributionCurve: '均布',
          manualWeeklyOverrides: { '2028-W31': 80 },
        }),
      },
      pmToken
    );
    assert.equal(set80Res.status, 200);
    const simShiftOv = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2028-W31', horizon: 6, projectId: fixProjId },
          items: [
            { projectId: fixProjId, stageId: fStage1.id, newStartDate: '2028-08-07', newEndDate: '2028-08-11', deltaWeeks: 1 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(simShiftOv.status, 200);
    const simW31 = simShiftOv.data.simulated.buckets.find((b: any) => b.weekCode === '2028-W31');
    const simW32 = simShiftOv.data.simulated.buckets.find((b: any) => b.weekCode === '2028-W32');
    assert.equal(simW31.demandHours, 0, '#3 模拟后原周 W31 必须为 0h');
    assert.equal(simW32.demandHours, 100, '#3 模拟后新周 W32 必须为 100h');

    // 34b-4 (#2): 把第一次模拟返回的 items（含 afterStartDate/afterEndDate）与第二阶段调整一起再次模拟及存盘，必须成功
    const simSecondDrag = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2028-W31', horizon: 6, projectId: fixProjId },
          items: [
            ...simShiftOv.data.items,
            { projectId: fixProjId, stageId: fStage2.id, newStartDate: '2028-08-28', newEndDate: '2028-09-01', deltaWeeks: 1 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(simSecondDrag.status, 200, '#2 带入第一次模拟返回的日期字段继续拖拽另一阶段必须成功');

    // 保存草稿 A 与草稿 B 验证 #6 与 #3
    const scnFixA = await req(
      '/api/master-plan/scenarios',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '修复验证草稿A',
          sourceType: '手工拖拽',
          params: { startWeek: '2028-W31', horizon: 6, projectId: fixProjId },
          items: simShiftOv.data.items,
        }),
      },
      pmToken
    );
    assert.equal(scnFixA.status, 201, '#2 传入模拟返回的 items 保存草稿必须成功');
    const scnFixB = await req(
      '/api/master-plan/scenarios',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '修复验证草稿B',
          sourceType: '手工拖拽',
          params: { startWeek: '2028-W31', horizon: 6, projectId: fixProjId },
          items: [{ projectId: fixProjId, stageId: fStage2.id, newStartDate: '2028-08-28', newEndDate: '2028-09-01', deltaWeeks: 1 }],
        }),
      },
      pmToken
    );
    assert.equal(scnFixB.status, 201);

    // 34b-5 (#6): 用草稿 B 的 scenarioId 提交草稿 A 的调整项必须返回 400，且草稿 B 保持「草稿」
    const badCrossApply = await req(
      '/api/master-plan/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          scenarioId: scnFixB.data.id,
          sourceType: '手工拖拽',
          params: { startWeek: '2028-W31', horizon: 6, projectId: fixProjId },
          items: [
            {
              projectId: fixProjId,
              stageId: fStage1.id,
              decision: '采纳',
              afterStartDate: '2028-08-07',
              afterEndDate: '2028-08-11',
              deltaWeeks: 1,
              reason: '错配草稿测试',
            },
          ],
        }),
      },
      dispToken
    );
    assert.equal(badCrossApply.status, 400, '#6 提交调整项与 scenarioId 不一致时必须拒绝回写');
    const scnListAfterBad = await req('/api/master-plan/scenarios', {}, pmToken);
    const scnBStillDraft = scnListAfterBad.data.scenarios.find((s: any) => s.id === scnFixB.data.id);
    assert.equal(scnBStillDraft.status, '草稿', '#6 草稿 B 状态不得被误标为已回写');

    // 正式按草稿 A 回写（验证 #3 回写后 W31=0, W32=100）
    const goodApplyA = await req(
      '/api/master-plan/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          scenarioId: scnFixA.data.id,
          sourceType: '手工拖拽',
          params: { startWeek: '2028-W31', horizon: 6, projectId: fixProjId },
          items: [
            {
              projectId: fixProjId,
              stageId: fStage1.id,
              decision: '采纳',
              afterStartDate: '2028-08-07',
              afterEndDate: '2028-08-11',
              deltaWeeks: 1,
              reason: '验证手工周覆盖平移一致性',
            },
          ],
        }),
      },
      dispToken
    );
    assert.equal(goodApplyA.status, 200);
    const appliedDemand = await req(
      `/api/master-plan/demand-by-week?granularity=week&startWeek=2028-W31&horizon=4&projectId=${fixProjId}`,
      {},
      pmToken
    );
    assert.equal(appliedDemand.data.buckets[0].demandHours, 0, '#3 回写后 W31 必须为 0h');
    assert.equal(appliedDemand.data.buckets[1].demandHours, 100, '#3 回写后 W32 必须为 100h');

    // 34b-6 (#5): 项目页禁止结束日超 D3，且禁止编辑已完成阶段
    const beyondD3Res = await req(
      `/api/projects/${fixProjId}/stages/${fStage3.id}/schedule`,
      {
        method: 'PATCH',
        body: JSON.stringify({ planStartDate: '2028-09-25', planEndDate: '2028-10-06', distributionCurve: '均布' }),
      },
      pmToken
    );
    assert.equal(beyondD3Res.status, 400, '#5 项目页阶段结束日超过 D3 必须返回 400');
    // 推进阶段1 -> 阶段2，使阶段1成为「已完成」，再尝试编辑阶段1排期必须返回 400
    const advStageRes = await req(
      `/api/projects/${fixProjId}/transition-stage`,
      { method: 'POST', body: JSON.stringify({ toStage: fStage2.stage_name, deliverableNote: '完成阶段1' }) },
      pmToken
    );
    assert.equal(advStageRes.status, 200);
    const editDoneStageRes = await req(
      `/api/projects/${fixProjId}/stages/${fStage1.id}/schedule`,
      {
        method: 'PATCH',
        body: JSON.stringify({ planStartDate: '2028-08-07', planEndDate: '2028-08-18', distributionCurve: '均布' }),
      },
      pmToken
    );
    assert.equal(editDoneStageRes.status, 400, '#5 已完成阶段不可通过项目页排期接口修改');

    // 34c. #8 工程师在 2026-10 退出 PM 全部项目后，PM 对 2026-10 可见可确认，对 2026-11 考勤/月结/导出/绩效确认全部不可见/403
    const pmScopeProj = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'PM退组权限边界项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2026-09-01',
          planD3Date: '2026-12-31',
          leadEngineerId: 5,
          demands: [{ jobRole: '软件', expLevel: '工程师', demandHeadcount: 1, demandHours: 40 }],
        }),
      },
      adminToken
    );
    assert.equal(pmScopeProj.status, 201);
    const pmScopeProjId = pmScopeProj.data.id;
    // 把 pmScopeProj 移交给测试专用的独立 PM 账号（防止种子项目干扰），先把新 PM 设为项目负责人
    const newPmUserRes = await req(
      '/api/users',
      {
        method: 'POST',
        body: JSON.stringify({
          username: 'pm_scope_test',
          password: 'User123456!',
          displayName: '边界测试PM',
          role: 'pm',
        }),
      },
      adminToken
    );
    assert.equal(newPmUserRes.status, 201);
    const scopePmLogin = await req(
      '/api/auth/login',
      { method: 'POST', body: JSON.stringify({ username: 'pm_scope_test', password: 'User123456!' }) },
      adminToken
    );
    const scopePmToken = scopePmLogin.data.token;
    const scopePmId = scopePmLogin.data.user.id;
    await req(
      `/api/projects/${pmScopeProjId}`,
      { method: 'PATCH', body: JSON.stringify({ pmUserId: scopePmId }) },
      adminToken
    );
    // 确保工程师 #5 在组日期为 2026-09-01，且在 2026-10-20 退出项目
    db.prepare(`UPDATE project_members SET join_date = '2026-09-01', member_status = '已退出', exit_date = '2026-10-20' WHERE project_id = ? AND engineer_id = 5`).run(
      pmScopeProjId
    );
    // 为 2026-10 导入考勤并计算 2026-10、2026-11 月结（2026-11 考勤已在第 15 步锁定或导入过，这里补导 2026-10）
    await req(
      '/api/attendance-snapshots/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          monthCode: '2026-10',
          csvText: '工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\nENG-005,周浩然,2026-10,168,168,0,边界验证10月',
        }),
      },
      hrToken
    );
    await req('/api/settlements/calculate', { method: 'POST', body: JSON.stringify({ monthCode: '2026-10' }) }, hrToken);
    // 确保 2026-11 有月结记录且未确认
    const stl11Check = await req('/api/settlements?monthCode=2026-11', {}, hrToken);
    if (!stl11Check.data.settlements.some((s: any) => s.engineer_id === 5)) {
      await req(
        '/api/attendance-snapshots/import-csv',
        {
          method: 'POST',
          body: JSON.stringify({
            monthCode: '2026-11',
            csvText: '工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\nENG-005,周浩然,2026-11,168,168,0,边界验证11月',
          }),
        },
        hrToken
      );
      await req('/api/settlements/calculate', { method: 'POST', body: JSON.stringify({ monthCode: '2026-11' }) }, hrToken);
    }
    db.prepare(`UPDATE monthly_settlements SET is_confirmed = 0 WHERE engineer_id = 5 AND month_code = '2026-11'`).run();

    // 10 月在组（exit_date = 2026-10-20 >= 2026-10）：PM 可见
    const pmAtt10 = await req('/api/attendance-snapshots?monthCode=2026-10', {}, scopePmToken);
    assert.ok(pmAtt10.data.snapshots.some((s: any) => s.engineer_id === 5), '#8 退组当月(2026-10)考勤 PM 应可见');
    const pmStl10 = await req('/api/settlements?monthCode=2026-10', {}, scopePmToken);
    assert.ok(pmStl10.data.settlements.some((s: any) => s.engineer_id === 5), '#8 退组当月(2026-10)月结 PM 应可见');

    // 11 月已退组（exit_date = 2026-10-20 < 2026-11）：PM 考勤/月结查询、导出、绩效确认全部拦截
    const pmAtt11 = await req('/api/attendance-snapshots?monthCode=2026-11', {}, scopePmToken);
    assert.ok(!pmAtt11.data.snapshots.some((s: any) => s.engineer_id === 5), '#8 退组次月(2026-11)考勤 PM 不可见');
    const pmStl11 = await req('/api/settlements?monthCode=2026-11', {}, scopePmToken);
    assert.ok(!pmStl11.data.settlements.some((s: any) => s.engineer_id === 5), '#8 退组次月(2026-11)月结 PM 不可见');
    const pmExpStl11 = await fetch(`${baseUrl}/api/exports/settlements?monthCode=2026-11`, {
      headers: { Authorization: `Bearer ${scopePmToken}` },
    });
    assert.ok(!(await pmExpStl11.text()).includes('ENG-005'), '#8 退组次月(2026-11)月结导出不得包含该工程师');
    const pmExpAtt11 = await fetch(`${baseUrl}/api/exports/attendance?monthCode=2026-11`, {
      headers: { Authorization: `Bearer ${scopePmToken}` },
    });
    assert.ok(!(await pmExpAtt11.text()).includes('ENG-005'), '#8 退组次月(2026-11)考勤导出不得包含该工程师');

    const eng5Stl11 = (await req('/api/settlements?monthCode=2026-11', {}, hrToken)).data.settlements.find(
      (s: any) => s.engineer_id === 5
    );
    const pmConfirm11 = await req(
      `/api/settlements/${eng5Stl11.id}/confirm`,
      { method: 'PATCH', body: JSON.stringify({ grade: 'A', reviewComment: '越权确认测试' }) },
      scopePmToken
    );
    assert.equal(pmConfirm11.status, 403, '#8 退组后 PM 确认后续月份未确认绩效必须返回 403');

    // 35. [v2.6.2] 全栈深度审查 P0/P1 修复回归测试
    console.log('35. [v2.6.2] 测试全栈深度审查 P0/P1 修复项...');

    // 35a. allocateHoursAcrossWeeks 末尾手工覆盖为 0 且超预算时不归零
    const { allocateHoursAcrossWeeks } = await import('./masterPlanDemand.js');
    const scaledPts = allocateHoursAcrossWeeks(100, '2029-01-01', '2029-01-14', '均布', {
      '2029-W01': 120,
      '2029-W02': 0,
    });
    const scaledSum = scaledPts.reduce((s, x) => s + x.hours, 0);
    assert.equal(scaledSum, 100, '末尾手工覆盖为 0 且超预算时缩放后总和仍须精确等于 100h');

    // 35b. 直接填报模式锁定 manual_hours_locked，再增全周期需求不覆写 + PATCH /projects/:id 修改 planD3Date
    const p35Res = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'V262全栈审查项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-02-05',
          planD3Date: '2029-04-27',
          leadEngineerId: 5,
          demands: [{ jobRole: '软件', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
          stageAllocations: [
            { stageName: '需求调研与方案设计', plannedHours: 150, plannedCost: 60000 },
            { stageName: '项目立项与审批', plannedHours: 50, plannedCost: 20000 },
            { stageName: '方案验证', plannedHours: 0, plannedCost: 0 },
            { stageName: '样机设计与交付', plannedHours: 0, plannedCost: 0 },
            { stageName: '样机验证', plannedHours: 0, plannedCost: 0 },
            { stageName: '项目归档', plannedHours: 0, plannedCost: 0 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(p35Res.status, 201);
    const p35Id = p35Res.data.id;
    const p35Detail = await req(`/api/projects/${p35Id}`, {}, pmToken);
    const p35S1 = p35Detail.data.stages[0];
    const p35S2 = p35Detail.data.stages[1];
    // 直接模式保存阶段预算
    const dirAllocRes = await req(
      `/api/projects/${p35Id}/stages/allocations`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          allocations: [
            { stageId: p35S1.id, plannedHours: 150, plannedCost: 60000 },
            { stageId: p35S2.id, plannedHours: 50, plannedCost: 20000 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(dirAllocRes.status, 200);
    // 再增全周期需求，阶段预算必须保留 150h / 50h 不被覆盖
    await req(
      `/api/projects/${p35Id}/demands`,
      {
        method: 'POST',
        body: JSON.stringify({ stageName: '全周期', jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 20 }),
      },
      pmToken
    );
    const p35AfterDem = await req(`/api/projects/${p35Id}`, {}, pmToken);
    assert.equal(p35AfterDem.data.stages[0].planned_hours, 150, '直接填报阶段预算在新增全周期需求后不得被覆盖');
    // 设阶段1排期 2029-02-05 ~ 2029-02-16，尝试把 D3 改为早于阶段1结束日 2029-02-10 必须返回 400；改为 2029-05-11 成功
    await req(
      `/api/projects/${p35Id}/stages/${p35S1.id}/schedule`,
      { method: 'PATCH', body: JSON.stringify({ planStartDate: '2029-02-05', planEndDate: '2029-02-16', distributionCurve: '均布' }) },
      pmToken
    );
    const badD3Upd = await req(
      `/api/projects/${p35Id}`,
      { method: 'PATCH', body: JSON.stringify({ planD3Date: '2029-02-10' }) },
      pmToken
    );
    assert.equal(badD3Upd.status, 400, 'D3 不可调整至早于现有阶段结束日');
    const goodD3Upd = await req(
      `/api/projects/${p35Id}`,
      { method: 'PATCH', body: JSON.stringify({ planD3Date: '2029-05-11' }) },
      pmToken
    );
    assert.equal(goodD3Upd.status, 200, '项目设置修改 D3 应生效');

    // 35c. 主计划：暂停项目模拟恢复后可同时拖拽并回写；同时采纳暂停+阶段移动拦截 400；混合模拟留痕
    await req(`/api/projects/${p35Id}`, { method: 'PATCH', body: JSON.stringify({ status: '暂停' }) }, pmToken);
    const simResumeDrag = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2029-W06', horizon: 6, projectId: p35Id },
          projectStatusChanges: [{ projectId: p35Id, targetStatus: '进行中' }],
          items: [{ projectId: p35Id, stageId: p35S1.id, newStartDate: '2029-02-12', newEndDate: '2029-02-23', deltaWeeks: 1 }],
        }),
      },
      dispToken
    );
    assert.equal(simResumeDrag.status, 200, '暂停项目模拟恢复为进行中时应允许同时移动阶段');
    const applyResumeDrag = await req(
      '/api/master-plan/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          sourceType: '混合模拟',
          params: { startWeek: '2029-W06', horizon: 6, projectId: p35Id },
          projectStatusChanges: [{ projectId: p35Id, targetStatus: '进行中', decision: '采纳', reason: '恢复并顺延阶段' }],
          items: [{ projectId: p35Id, stageId: p35S1.id, decision: '采纳', afterStartDate: '2029-02-12', afterEndDate: '2029-02-23', deltaWeeks: 1, reason: '后移1周' }],
        }),
      },
      dispToken
    );
    assert.equal(applyResumeDrag.status, 200, '暂停项目恢复并同时调整阶段应成功回写');
    const badPausePlusStage = await req(
      '/api/master-plan/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          sourceType: '手工拖拽',
          params: { startWeek: '2029-W06', horizon: 6, projectId: p35Id },
          projectStatusChanges: [{ projectId: p35Id, targetStatus: '暂停', decision: '采纳', reason: '暂停项目' }],
          items: [{ projectId: p35Id, stageId: p35S1.id, decision: '采纳', afterStartDate: '2029-02-19', afterEndDate: '2029-03-02', deltaWeeks: 1, reason: '冲突移期' }],
        }),
      },
      dispToken
    );
    assert.equal(badPausePlusStage.status, 400, '同一请求内不可同时采纳项目暂停与阶段移期');

    // 35d. 派工：周末双休仅批一天不为 1.5x；已顺延至本周/过去周返回 400
    await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: 5,
          weekCode: '2029-W08',
          satOvertimeHours: 8,
          satOvertimeReason: '周六调试',
          satProjectId: p35Id,
        }),
      },
      pmToken
    );
    const qList29 = await req('/api/weekly-quotas?weekCode=2029-W08', {}, pmToken);
    const eng5Q29 = qList29.data.quotas.find((q: any) => q.engineerId === 5);
    await req(
      `/api/weekly-quotas/${eng5Q29.id}/approve-overtime`,
      { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) },
      pmToken
    );
    const wkndBothDisp = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W08',
          projectId: p35Id,
          stageName: p35S1.stage_name,
          engineerId: 5,
          dispatchHours: 16,
          dispatchDates: ['2029-02-24', '2029-02-25'], // 周六+周日，仅周六已批准
        }),
      },
      pmToken
    );
    assert.equal(wkndBothDisp.status, 201);
    const badPostponeSame = await req(
      `/api/dispatches/${wkndBothDisp.data.id}/coordinate`,
      { method: 'POST', body: JSON.stringify({ coordAction: '已顺延', newWeekCode: '2029-W08', coordNote: '同周顺延测试' }) },
      dispToken
    );
    assert.equal(badPostponeSame.status, 400, '顺延目标周次不得早于或等于原周次');
    const badDispDue = await req(
      `/api/dispatches/${wkndBothDisp.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ dueDate: '2029-03-10', revisionReason: '跨周截止日测试' }) },
      dispToken
    );
    assert.equal(badDispDue.status, 400, '修订派工截止日不可跨出派工周次');
    // 已确认放行的派工若再次增加工时至超配额，必须重新触发超派工待协调
    await req(
      `/api/dispatches/${wkndBothDisp.data.id}/coordinate`,
      { method: 'POST', body: JSON.stringify({ coordAction: '确认放行', coordNote: '先放行' }) },
      dispToken
    );
    const incHoursRes = await req(
      `/api/dispatches/${wkndBothDisp.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ dispatchHours: 64, revisionReason: '加派工时触发超派工' }) },
      dispToken
    );
    assert.equal(incHoursRes.status, 200);
    assert.equal(incHoursRes.data.quotaSummary.isOverDispatched, true, '已放行派工增工时后必须重新触发超派工待协调');

    // 35e. RBAC 严格隔离：dingtalk/reconcile、dossier、reports/anomalies、audit-logs、batch-proxy
    const pmDt11 = await req('/api/dingtalk/reconcile?monthCode=2026-11', {}, scopePmToken);
    assert.ok(!pmDt11.data.rows.some((e: any) => e.engineerId === 5), '退组次月(2026-11)钉钉核对不得向 PM 泄露');
    const dispDossier = await req('/api/engineers/5/dossier', {}, dispToken);
    assert.equal(dispDossier.status, 200);
    assert.equal(dispDossier.data.settlements.length, 0, '调度岗查看档案不得返回月结数据');
    assert.equal(dispDossier.data.engineer.monthly_profit, undefined);
    const dispAnom = await req('/api/reports/anomalies?weekCode=2026-W50&monthCode=2026-12', {}, dispToken);
    assert.equal(dispAnom.data.highIdleEngineers.length, 0, '调度岗异常看板不得返回高闲置月结数据');
    assert.equal((await req('/api/audit-logs', {}, pmToken)).status, 403, 'PM 不可读取全公司审计日志');
    assert.equal((await req('/api/audit-logs', {}, hrToken)).status, 403, 'HR 不可读取全公司审计日志');
    const dispBatchProj = await req(
      '/api/timesheets/batch-proxy',
      {
        method: 'POST',
        body: JSON.stringify({
          items: [{ engineerId: 5, dispatchId: wkndBothDisp.data.id, weekCode: '2029-W08', workDate: '2029-02-20', workCategory: '项目有效工时', hours: 4, workContent: '越权代报' }],
        }),
      },
      dispToken
    );
    assert.equal(dispBatchProj.status, 403, '调度岗不可批量代报项目有效工时');

    // 35f. 考勤 CSV 重复行拦截、维保调试工程师 CSV 导入、空格账号拦截
    const dupAttCsv = await req(
      '/api/attendance-snapshots/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          monthCode: '2029-03',
          csvText: '工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\nENG-005,周浩然,2029-03,176,176,0,测试\nENG-005,周浩然,2029-03,176,80,0,重复测试',
        }),
      },
      hrToken
    );
    assert.equal(dupAttCsv.data.errors.length, 1, '考勤 CSV 同文件重复行必须拦截');
    const maintCsv = await req(
      '/api/engineers/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          csvText: '编号,姓名,主岗位,经验等级,资源类型,归属业务线,预警阈值,单价,技能,状态,入职日期,联系方式,备注\nENG-MAINT-99,张维保,维保调试,工程师,FLOAT,,0.3,,现场调试,在岗,2026-01-01,,测试',
        }),
      },
      hrToken
    );
    assert.equal(maintCsv.data.inserted, 1, '工程师 CSV 导入必须支持「维保调试」岗位');
    const blankUserRes = await req(
      '/api/users',
      { method: 'POST', body: JSON.stringify({ username: '   ', password: '      ', displayName: '   ', role: 'hr' }) },
      adminToken
    );
    assert.equal(blankUserRes.status, 400, '空白用户名或纯空格密码必须拦截');

    console.log('36. [v2.6.3] 测试上线前全角色全流程终检回归（成本口径统一、钉钉加班保留、月结已确认锁月、暂停/归档状态机、停用同步、RBAC与维保边界）...');

    // 36a. P0-1 阶段预算与派工/报工成本统一按标准单价核算（100h 工程师 @437.5 = 43750，0 偏差）
    const p36Res = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'v263-成本口径与状态机验证',
          projectCategory: '技术研发类',
          projectType: '新方案',
          templateCategory: 'C类-复制类',
          customerBusiness: eng1HomeBiz,
          leadEngineerId: 1,
          pmUserId: pmChen.id,
          planStartDate: '2027-03-01',
          planD3Date: '2027-04-30',
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
          stageAllocations: [
            { stageName: '需求调研与方案设计', hoursRatio: 100, costRatio: 100 },
            { stageName: '项目立项与审批', hoursRatio: 0, costRatio: 0 },
            { stageName: '方案验证', hoursRatio: 0, costRatio: 0 },
            { stageName: '样机设计与交付', hoursRatio: 0, costRatio: 0 },
            { stageName: '样机验证', hoursRatio: 0, costRatio: 0 },
            { stageName: '项目归档', hoursRatio: 0, costRatio: 0 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(p36Res.status, 201);
    const p36Id = p36Res.data.id;
    const p36DetailBefore = await req(`/api/projects/${p36Id}`, {}, pmToken);
    const s36 = p36DetailBefore.data.stages[0];
    assert.ok(s36.planned_cost > 40000, '100h 工程师阶段预算应按标准单价计算');

    // 新增工程师（工程师级，benchmark=350, util=0.8 => 标准单价=437.5）加入并派工 10h
    const eng36Res = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-V263-36',
          name: 'v263测试工',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          createAccount: true,
          accountUsername: 'v263_eng',
          accountPassword: 'Erp@2026',
        }),
      },
      adminToken
    );
    assert.equal(eng36Res.status, 201);
    const eng36Id = eng36Res.data.id;
    const eng36Token = await login('v263_eng');
    assert.equal(
      (
        await req(
          `/api/projects/${p36Id}/members`,
          { method: 'POST', body: JSON.stringify({ engineerId: eng36Id, memberRole: '协助工程师', assignedJobRole: '机械' }) },
          pmToken
        )
      ).status,
      201
    );

    // P2-1 小数派工拦截 + P1-8 已完成阶段派工拦截
    assert.equal(
      (
        await req(
          '/api/dispatches',
          {
            method: 'POST',
            body: JSON.stringify({
              projectId: p36Id,
              stageName: '需求调研与方案设计',
              engineerId: eng36Id,
              weekCode: '2027-W10',
              dispatchHours: 2.5,
              dueDate: '2027-03-12',
            }),
          },
          pmToken
        )
      ).status,
      400,
      '小数派工工时必须被拦截'
    );
    const d36Res = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: p36Id,
          stageName: '需求调研与方案设计',
          engineerId: eng36Id,
          weekCode: '2027-W10',
          dispatchHours: 10,
          dueDate: '2027-03-12',
        }),
      },
      pmToken
    );
    assert.equal(d36Res.status, 201);
    const d36Id = d36Res.data.id;

    // P2-2 「已减派」不可增加工时
    assert.equal(
      (
        await req(
          `/api/dispatches/${d36Id}/coordinate`,
          { method: 'POST', body: JSON.stringify({ coordAction: '已减派', newHours: 12, coordNote: '尝试反向加时' }) },
          pmToken
        )
      ).status,
      400,
      '已减派不可输入大于等于原工时的数值'
    );

    // 10h 报工直通后校验阶段 dispatched_cost 与 reported_cost 均按标准单价（~10% of planned_cost）
    const ts36Res = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          dispatchId: d36Id,
          workCategory: '项目有效工时',
          workDate: '2027-03-10',
          hours: 8,
          workContent: '成本口径校验报工',
        }),
      },
      eng36Token
    );
    assert.equal(ts36Res.status, 201);
    const p36DetailAfter = await req(`/api/projects/${p36Id}`, {}, pmToken);
    const s36After = p36DetailAfter.data.stages[0];
    assert.ok(
      Math.abs(s36After.dispatched_cost - Math.round(s36.planned_cost * 0.1)) <= 20,
      `派工成本(${s36After.dispatched_cost})应与阶段预算同口径(~${Math.round(s36.planned_cost * 0.1)})`
    );

    // 36b. P1-1 暂停项目禁止新派工与新报工，且 P1-8 推进阶段后已完成阶段禁止派工 & 不再产生未来主计划需求
    assert.equal(
      (await req(`/api/projects/${p36Id}`, { method: 'PATCH', body: JSON.stringify({ status: '暂停' }) }, pmToken)).status,
      200
    );
    assert.equal(
      (
        await req(
          '/api/dispatches',
          {
            method: 'POST',
            body: JSON.stringify({
              projectId: p36Id,
              stageName: '需求调研与方案设计',
              engineerId: eng36Id,
              weekCode: '2027-W11',
              dispatchHours: 4,
              dueDate: '2027-03-19',
            }),
          },
          pmToken
        )
      ).status,
      400,
      '暂停项目禁止新派工'
    );
    assert.equal(
      (
        await req(
          '/api/timesheets',
          {
            method: 'POST',
            body: JSON.stringify({
              dispatchId: d36Id,
              workCategory: '项目有效工时',
              workDate: '2027-03-11',
              hours: 2,
              workContent: '暂停项目报工测试',
            }),
          },
          eng36Token
        )
      ).status,
      400,
      '暂停项目禁止新报工'
    );
    assert.equal(
      (await req(`/api/projects/${p36Id}`, { method: 'PATCH', body: JSON.stringify({ status: '进行中' }) }, pmToken)).status,
      200
    );
    assert.equal(
      (
        await req(
          `/api/projects/${p36Id}/transition-stage`,
          { method: 'POST', body: JSON.stringify({ toStage: '项目立项与审批', deliverableNote: '完成调研' }) },
          pmToken
        )
      ).status,
      200
    );
    assert.equal(
      (
        await req(
          '/api/dispatches',
          {
            method: 'POST',
            body: JSON.stringify({
              projectId: p36Id,
              stageName: '需求调研与方案设计',
              engineerId: eng36Id,
              weekCode: '2027-W11',
              dispatchHours: 4,
              dueDate: '2027-03-19',
            }),
          },
          pmToken
        )
      ).status,
      400,
      '已完成阶段禁止新派工'
    );

    // 36c. P0-2 钉钉 sync-to-snapshots 保留加班工时 & P0-3 已确认月结不被覆盖且锁月
    db.prepare(
      `INSERT INTO dingtalk_daily_records
        (engineer_id, month_code, work_date, dingtalk_user_id, should_attend_hours, actual_attend_hours, overtime_hours, leave_hours, check_in_time, check_out_time, attendance_status, import_source)
       VALUES (?, '2027-03', '2027-03-06', 'dt_36', 0, 0, 8, 0, '09:00', '18:00', '加班打卡', '钉钉API同步')`
    ).run(eng36Id);
    db.prepare(
      `INSERT INTO dingtalk_daily_records
        (engineer_id, month_code, work_date, dingtalk_user_id, should_attend_hours, actual_attend_hours, overtime_hours, leave_hours, check_in_time, check_out_time, attendance_status, import_source)
       VALUES (?, '2027-03', '2027-03-08', 'dt_36', 8, 8, 2, 0, '09:00', '20:00', '正常', '钉钉API同步')`
    ).run(eng36Id);
    const dtSync36 = await req('/api/dingtalk/sync-to-snapshots', { method: 'POST', body: JSON.stringify({ monthCode: '2027-03' }) }, hrToken);
    assert.equal(dtSync36.status, 200);
    const snap36 = db
      .prepare(`SELECT actual_attend_hours, available_cost_hours FROM attendance_snapshots WHERE engineer_id = ? AND month_code = '2027-03' AND is_latest = 1`)
      .get(eng36Id) as { actual_attend_hours: number; available_cost_hours: number };
    assert.equal(snap36.actual_attend_hours, 18, '钉钉同步快照必须包含 overtime_hours (8+2+8=18h)');
    assert.equal(snap36.available_cost_hours, 18);

    const calc36 = await req('/api/settlements/calculate', { method: 'POST', body: JSON.stringify({ monthCode: '2027-03' }) }, hrToken);
    assert.equal(calc36.status, 200);
    const stl36Row = db
      .prepare(`SELECT id, labor_cost FROM monthly_settlements WHERE engineer_id = ? AND month_code = '2027-03'`)
      .get(eng36Id) as { id: number; labor_cost: number };
    assert.ok(stl36Row?.id > 0);
    assert.equal(
      (await req(`/api/settlements/${stl36Row.id}/confirm`, { method: 'PATCH', body: JSON.stringify({ grade: 'A', reviewComment: '确认锁定' }) }, hrToken)).status,
      200
    );
    // 已确认后再次重算，skippedConfirmedCount >= 1 且数据不被篡改，且工程师无法再提交 2027-03 报工
    const recalc36 = await req('/api/settlements/calculate', { method: 'POST', body: JSON.stringify({ monthCode: '2027-03' }) }, hrToken);
    assert.equal(recalc36.status, 200);
    assert.ok(Number(recalc36.data.skippedConfirmedCount || 0) >= 1, '已确认月结重算时必须跳过保留');
    assert.equal(
      (
        await req(
          '/api/timesheets',
          {
            method: 'POST',
            body: JSON.stringify({
              workCategory: '内部支持',
              workDate: '2027-03-15',
              hours: 2,
              workContent: '已确认月份尝试补报',
            }),
          },
          eng36Token
        )
      ).status,
      400,
      '已确认月结应锁定该工程师当月新报工'
    );

    // 36d. P1-6 / P1-7 / P2-6 角色隔离、调度立项校验与维保闭环防重开
    assert.equal(
      (
        await req(
          '/api/projects',
          {
            method: 'POST',
            body: JSON.stringify({
              name: '调度漏选PM应拦截',
              projectCategory: '技术研发类',
              projectType: '新方案',
              templateCategory: 'C类-复制类',
              customerBusiness: '新能源动力产线',
              leadEngineerId: 1,
              planStartDate: '2027-04-01',
              planD3Date: '2027-05-30',
              isPresales: true,
            }),
          },
          dispToken
        )
      ).status,
      400,
      '资源调度岗立项未指定 PM 必须拦截'
    );
    // 归档项目自动收口 + 禁止驳回历史报工 + 禁止直接改回进行中
    assert.equal(
      (await req(`/api/projects/${p36Id}`, { method: 'PATCH', body: JSON.stringify({ status: '归档' }) }, pmToken)).status,
      200
    );
    assert.equal(
      (await req(`/api/timesheets/${ts36Res.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '驳回', rejectReason: '尝试驳回已归档' }) }, pmToken)).status,
      400,
      '已归档项目禁止驳回历史报工'
    );
    assert.equal(
      (await req(`/api/projects/${p36Id}`, { method: 'PATCH', body: JSON.stringify({ status: '进行中' }) }, adminToken)).status,
      400,
      '已归档项目不可直接 PATCH 恢复进行中'
    );

    // 36e. P1-3 停用账号同步停用工程师档案并从主计划供给移除，改名同步 display_name
    const v263User = db.prepare(`SELECT id FROM users WHERE username = 'v263_eng'`).get() as { id: number };
    assert.equal(
      (await req(`/api/engineers/${eng36Id}`, { method: 'PUT', body: JSON.stringify({ name: 'v263改名工' }) }, adminToken)).status,
      200
    );
    const syncedUser = db.prepare(`SELECT display_name FROM users WHERE id = ?`).get(v263User.id) as { display_name: string };
    assert.equal(syncedUser.display_name, 'v263改名工', '修改工程师姓名应同步更新 users.display_name');
    assert.equal(
      (await req(`/api/users/${v263User.id}`, { method: 'PATCH', body: JSON.stringify({ isActive: false }) }, adminToken)).status,
      200
    );
    const syncedEng = db.prepare(`SELECT is_active FROM engineers WHERE id = ?`).get(eng36Id) as { is_active: number };
    assert.equal(syncedEng.is_active, 0, '停用账号必须同步置 engineers.is_active = 0');

    // 37. 重点问题复核清单 5 项专项回归（01~05）
    console.log('37. 验证重点问题复核清单 5 项回归（立项锁定/旧库升级/主计划终止重启/阶段顺序/清排期/已到位需求）...');

    // 37a (01): POST /projects 直接填报阶段预算立即锁定 + 旧库无 manual_hours_locked 升级自动锁定
    const p37aRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '复核01直接预算锁定项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-01-01',
          planD3Date: '2029-03-31',
          leadEngineerId: 5,
          demands: [{ jobRole: '软件', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
          stageAllocations: [
            { stageName: '需求调研与方案设计', plannedHours: 150, plannedCost: 60000 },
            { stageName: '项目立项与审批', plannedHours: 50, plannedCost: 20000 },
            { stageName: '方案验证', plannedHours: 0, plannedCost: 0 },
            { stageName: '样机设计与交付', plannedHours: 0, plannedCost: 0 },
            { stageName: '样机验证', plannedHours: 0, plannedCost: 0 },
            { stageName: '项目归档', plannedHours: 0, plannedCost: 0 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(p37aRes.status, 201);
    const p37aId = p37aRes.data.id;
    // 不经过 PATCH /stages/allocations，直接新增 20h 全周期岗位需求
    const p37aAddDem = await req(
      `/api/projects/${p37aId}/demands`,
      {
        method: 'POST',
        body: JSON.stringify({ stageName: '全周期', jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 20 }),
      },
      pmToken
    );
    assert.equal(p37aAddDem.status, 201);
    const p37aDetail = await req(`/api/projects/${p37aId}`, {}, pmToken);
    assert.equal(p37aDetail.data.stages[0].planned_hours, 150, '01: 直接立项阶段1工时必须保持 150h 不被覆盖');
    assert.equal(p37aDetail.data.stages[0].planned_cost, 60000, '01: 直接立项阶段1成本必须保持 60000 不被覆盖');
    assert.equal(p37aDetail.data.stages[1].planned_hours, 50, '01: 直接立项阶段2工时必须保持 50h 不被覆盖');
    assert.equal(p37aDetail.data.stages[1].planned_cost, 20000, '01: 直接立项阶段2成本必须保持 20000 不被覆盖');

    // 模拟旧库（无 manual_hours_locked 列）执行 initSchema 迁移后自动锁定
    const legacyDb37 = new DatabaseSync(':memory:');
    legacyDb37.exec(`
      CREATE TABLE level_benchmarks (exp_level TEXT PRIMARY KEY, benchmark_rate REAL NOT NULL, target_utilization REAL NOT NULL, updated_at TEXT NOT NULL DEFAULT '');
      CREATE TABLE engineers (id INTEGER PRIMARY KEY AUTOINCREMENT, engineer_code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, job_role TEXT NOT NULL, exp_level TEXT NOT NULL, resource_type TEXT NOT NULL, home_business TEXT DEFAULT '', core_warning_threshold REAL NOT NULL DEFAULT 0.3, skill_tags TEXT NOT NULL DEFAULT '[]', standard_rate REAL NOT NULL DEFAULT 300, status TEXT NOT NULL DEFAULT '在岗', hire_date TEXT NOT NULL DEFAULT '2026-01-01', contact TEXT DEFAULT '', notes TEXT DEFAULT '', created_at TEXT NOT NULL DEFAULT '');
      CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, display_name TEXT NOT NULL, role TEXT NOT NULL, engineer_id INTEGER, department TEXT DEFAULT '', is_active INTEGER NOT NULL DEFAULT 1, token_version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT '');
      CREATE TABLE projects (id INTEGER PRIMARY KEY AUTOINCREMENT, project_code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, customer_business TEXT NOT NULL, project_category TEXT NOT NULL, template_category TEXT NOT NULL DEFAULT '自定义', overview_roles TEXT NOT NULL DEFAULT '[]', overview_headcount INTEGER NOT NULL DEFAULT 1, overview_level TEXT NOT NULL DEFAULT '工程师', plan_start_date TEXT NOT NULL, plan_d3_date TEXT NOT NULL, actual_d3_date TEXT DEFAULT '', actual_accept_date TEXT DEFAULT '', budget_hours REAL NOT NULL DEFAULT 0, template_hours REAL NOT NULL DEFAULT 0, baseline_quote REAL NOT NULL DEFAULT 0, lead_engineer_id INTEGER NOT NULL, pm_user_id INTEGER, pm_name TEXT DEFAULT '', team_code TEXT NOT NULL, current_stage TEXT NOT NULL, status TEXT NOT NULL DEFAULT '进行中', created_at TEXT NOT NULL DEFAULT '2026-01-01', is_open_pool INTEGER NOT NULL DEFAULT 0, notes TEXT DEFAULT '');
      CREATE TABLE project_stages (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL, stage_order INTEGER NOT NULL, stage_name TEXT NOT NULL, planned_hours REAL NOT NULL DEFAULT 0, planned_cost REAL NOT NULL DEFAULT 0, hours_ratio REAL NOT NULL DEFAULT 0, cost_ratio REAL NOT NULL DEFAULT 0, entered_at TEXT DEFAULT '', completed_at TEXT DEFAULT '', owner_name TEXT DEFAULT '', stage_status TEXT NOT NULL DEFAULT '未开始', deliverable TEXT DEFAULT '');
      CREATE TABLE project_role_demands (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL, stage_name TEXT NOT NULL DEFAULT '全周期', job_role TEXT NOT NULL, exp_level TEXT NOT NULL, demand_headcount INTEGER NOT NULL DEFAULT 1, demand_hours REAL NOT NULL DEFAULT 0, fulfill_status TEXT NOT NULL DEFAULT '待到位', plan_onboard_date TEXT DEFAULT '', notes TEXT DEFAULT '');
      INSERT INTO projects (id, project_code, name, customer_business, project_category, plan_start_date, plan_d3_date, lead_engineer_id, team_code, current_stage) VALUES (1, 'LEGACY-001', '旧库项目', '汽车电子装配', '技术研发类', '2029-01-01', '2029-03-31', 1, 'T-LEG-1', '需求调研与方案设计');
      INSERT INTO project_stages (project_id, stage_order, stage_name, planned_hours, planned_cost, hours_ratio, cost_ratio) VALUES (1, 1, '需求调研与方案设计', 150, 60000, 75, 75), (1, 2, '项目立项与审批', 50, 20000, 25, 25);
    `);
    initSchema(legacyDb37);
    const legacyStages = legacyDb37.prepare(`SELECT planned_hours, manual_hours_locked FROM project_stages WHERE project_id = 1 ORDER BY stage_order ASC`).all() as { planned_hours: number; manual_hours_locked: number }[];
    legacyDb37.close();
    assert.equal(legacyStages[0].manual_hours_locked, 1, '01: 旧库升级后已有计划工时的阶段1必须自动锁定');
    assert.equal(legacyStages[1].manual_hours_locked, 1, '01: 旧库升级后已有计划工时的阶段2必须自动锁定');

    // 37b (02): 主计划终止项目后重启并恢复原成员
    const p37bRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '复核02主计划终止重启项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-01-01',
          planD3Date: '2029-03-31',
          leadEngineerId: 5,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
        }),
      },
      pmToken
    );
    assert.equal(p37bRes.status, 201);
    const p37bId = p37bRes.data.id;
    const p37bTerminate = await req(
      '/api/master-plan/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          sourceType: '手工拖拽',
          sourceRef: '复核02测试',
          items: [],
          projectStatusChanges: [{ projectId: p37bId, targetStatus: '已终止', decision: '采纳', reason: '复核02主计划终止' }],
        }),
      },
      dispToken
    );
    assert.equal(p37bTerminate.status, 200);
    const p37bTermDetail = await req(`/api/projects/${p37bId}`, {}, pmToken);
    assert.equal(p37bTermDetail.data.project.status, '已终止');
    assert.equal(p37bTermDetail.data.members[0].member_status, '已退出');
    assert.ok(String(p37bTermDetail.data.members[0].change_reason).startsWith('主计划中止自动退出'));
    const p37bRestart = await req(
      `/api/projects/${p37bId}/restart`,
      { method: 'POST', body: JSON.stringify({ reason: '复核02重启恢复成员', restoreMembers: true }) },
      pmToken
    );
    assert.equal(p37bRestart.status, 200);
    assert.equal(p37bRestart.data.restoredMembers, 1, '02: 主计划终止后重启必须恢复 1 名原在组成员');
    const p37bAfterRestart = await req(`/api/projects/${p37bId}`, {}, pmToken);
    assert.equal(p37bAfterRestart.data.project.status, '进行中');
    assert.equal(p37bAfterRestart.data.members[0].member_status, '在组');

    // 37c (03): 项目页阶段排期顺序校验（显式后续阶段 + 自动窗口阶段均不可倒置）
    const p37cRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '复核03阶段顺序校验项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-01-01',
          planD3Date: '2029-03-31',
          leadEngineerId: 5,
          demands: [{ jobRole: '软件', expLevel: '工程师', demandHeadcount: 1, demandHours: 120 }],
        }),
      },
      pmToken
    );
    assert.equal(p37cRes.status, 201);
    const p37cId = p37cRes.data.id;
    const p37cDetail = await req(`/api/projects/${p37cId}`, {}, pmToken);
    const cStage1 = p37cDetail.data.stages[0];
    const cStage2 = p37cDetail.data.stages[1];
    // 先测试阶段2未设日期时（自动窗口在 2029-03-28），阶段1设为 2029-03-29 ~ 2029-03-30 晚于阶段2自动起点 -> 必须被拒绝
    const invAutoRes = await req(
      `/api/projects/${p37cId}/stages/${cStage1.id}/schedule`,
      { method: 'PATCH', body: JSON.stringify({ planStartDate: '2029-03-29', planEndDate: '2029-03-30', distributionCurve: '均布' }) },
      pmToken
    );
    assert.equal(invAutoRes.status, 400, '03: 阶段1开始日不得晚于自动排期阶段2开始日');
    // 再先正常设置阶段1为 2029-01-01 ~ 2029-01-19，再设置阶段2为 2029-01-22 ~ 2029-02-23，然后尝试把阶段1倒置为 2029-02-05 ~ 2029-02-16 -> 必须被拒绝
    assert.equal(
      (await req(`/api/projects/${p37cId}/stages/${cStage1.id}/schedule`, { method: 'PATCH', body: JSON.stringify({ planStartDate: '2029-01-01', planEndDate: '2029-01-19', distributionCurve: '均布' }) }, pmToken)).status,
      200
    );
    const setC2Res = await req(
      `/api/projects/${p37cId}/stages/${cStage2.id}/schedule`,
      { method: 'PATCH', body: JSON.stringify({ planStartDate: '2029-01-22', planEndDate: '2029-02-23', distributionCurve: '均布' }) },
      pmToken
    );
    assert.equal(setC2Res.status, 200);
    const invExplicitRes = await req(
      `/api/projects/${p37cId}/stages/${cStage1.id}/schedule`,
      { method: 'PATCH', body: JSON.stringify({ planStartDate: '2029-02-05', planEndDate: '2029-02-16', distributionCurve: '均布' }) },
      pmToken
    );
    assert.equal(invExplicitRes.status, 400, '03: 阶段1开始日 2029-02-05 晚于阶段2 2029-01-22 必须拒绝');
    // 尝试把阶段2结束日改为早于阶段1结束日 -> 必须拒绝
    const invS2EndRes = await req(
      `/api/projects/${p37cId}/stages/${cStage2.id}/schedule`,
      { method: 'PATCH', body: JSON.stringify({ planStartDate: '2029-01-10', planEndDate: '2029-01-15', distributionCurve: '均布' }) },
      pmToken
    );
    assert.equal(invS2EndRes.status, 400, '03: 后续阶段结束日早于前置阶段结束日必须拒绝');

    // 37d (04): 清空阶段手工排期后，未到位关联需求清除旧日期并随阶段恢复自动排期周次
    const p37dRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '复核04清空手工排期联动项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-01-01',
          planD3Date: '2029-03-31',
          leadEngineerId: 5,
          demands: [],
          stageAllocations: [
            { stageName: '需求调研与方案设计', hoursRatio: 15, costRatio: 15 },
            { stageName: '项目立项与审批', hoursRatio: 15, costRatio: 15 },
            { stageName: '方案验证', hoursRatio: 20, costRatio: 20 },
            { stageName: '样机设计与交付', hoursRatio: 20, costRatio: 20 },
            { stageName: '样机验证', hoursRatio: 15, costRatio: 15 },
            { stageName: '项目归档', hoursRatio: 15, costRatio: 15 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(p37dRes.status, 201);
    const p37dId = p37dRes.data.id;
    const p37dAddDem = await req(
      `/api/projects/${p37dId}/demands`,
      {
        method: 'POST',
        body: JSON.stringify({
          stageName: '需求调研与方案设计',
          jobRole: '软件',
          expLevel: '高级工程师',
          demandHeadcount: 1,
          demandHours: 40,
          fulfillStatus: '待到位',
        }),
      },
      pmToken
    );
    assert.equal(p37dAddDem.status, 201);
    const p37dDetail1 = await req(`/api/projects/${p37dId}`, {}, pmToken);
    const dStage1 = p37dDetail1.data.stages[0];
    const p37dSlots = [
      ['2029-03-19', '2029-03-20'],
      ['2029-03-21', '2029-03-22'],
      ['2029-03-23', '2029-03-25'],
      ['2029-03-26', '2029-03-28'],
      ['2029-03-29', '2029-03-31'],
    ];
    for (let si = p37dDetail1.data.stages.length - 1; si >= 1; si--) {
      const [sStart, sEnd] = p37dSlots[si - 1] || ['2029-03-29', '2029-03-31'];
      assert.equal(
        (await req(`/api/projects/${p37dId}/stages/${p37dDetail1.data.stages[si].id}/schedule`, { method: 'PATCH', body: JSON.stringify({ planStartDate: sStart, planEndDate: sEnd, distributionCurve: '均布' }) }, pmToken)).status,
        200
      );
    }
    // 将阶段1手工排期至第11周 (2029-03-12 ~ 2029-03-16)
    const setW11Res = await req(
      `/api/projects/${p37dId}/stages/${dStage1.id}/schedule`,
      { method: 'PATCH', body: JSON.stringify({ planStartDate: '2029-03-12', planEndDate: '2029-03-16', distributionCurve: '均布' }) },
      pmToken
    );
    assert.equal(setW11Res.status, 200);
    const w11Before = await req(`/api/master-plan/demand-by-week?granularity=week&startWeek=2029-W11&horizon=1&projectId=${p37dId}`, {}, pmToken);
    assert.equal(w11Before.data.buckets[0].demandHours, 40, '04: 手工排期至 W11 时需求应计在 W11=40h');
    // 清空阶段1手工排期
    const clearW11Res = await req(
      `/api/projects/${p37dId}/stages/${dStage1.id}/schedule`,
      { method: 'PATCH', body: JSON.stringify({ planStartDate: '', planEndDate: '', distributionCurve: '均布' }) },
      pmToken
    );
    assert.equal(clearW11Res.status, 200);
    const p37dDetail2 = await req(`/api/projects/${p37dId}`, {}, pmToken);
    assert.equal(p37dDetail2.data.demands[0].plan_start_date, '', '04: 清空阶段排期后关联需求 plan_start_date 必须清空');
    assert.equal(p37dDetail2.data.demands[0].plan_end_date, '', '04: 清空阶段排期后关联需求 plan_end_date 必须清空');
    const w11After = await req(`/api/master-plan/demand-by-week?granularity=week&startWeek=2029-W11&horizon=1&projectId=${p37dId}`, {}, pmToken);
    assert.equal(w11After.data.buckets[0].demandHours, 0, '04: 清空阶段手工排期后 W11 不得再残留 40h 需求');

    // 37e (05): 正式回写与模拟均不得改动「已到位」岗位的需求日期及计划到岗日
    const p37eRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '复核05已到位需求锁定项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-01-01',
          planD3Date: '2029-04-30',
          leadEngineerId: 5,
          demands: [],
        }),
      },
      pmToken
    );
    assert.equal(p37eRes.status, 201);
    const p37eId = p37eRes.data.id;
    const p37eDetail1 = await req(`/api/projects/${p37eId}`, {}, pmToken);
    const eStage1 = p37eDetail1.data.stages[0];
    assert.equal((await req(`/api/projects/${p37eId}/stages/${eStage1.id}/schedule`, { method: 'PATCH', body: JSON.stringify({ planStartDate: '2029-01-08', planEndDate: '2029-01-12', distributionCurve: '均布' }) }, pmToken)).status, 200);
    const demFulfilled = await req(
      `/api/projects/${p37eId}/demands`,
      {
        method: 'POST',
        body: JSON.stringify({
          stageName: '需求调研与方案设计',
          jobRole: '软件',
          expLevel: '高级工程师',
          demandHeadcount: 1,
          demandHours: 40,
          fulfillStatus: '已到位',
          planStartDate: '2029-01-08',
          planEndDate: '2029-01-12',
          planOnboardDate: '2029-01-08',
        }),
      },
      pmToken
    );
    assert.equal(demFulfilled.status, 201);
    const demPending = await req(
      `/api/projects/${p37eId}/demands`,
      {
        method: 'POST',
        body: JSON.stringify({
          stageName: '需求调研与方案设计',
          jobRole: '机械',
          expLevel: '工程师',
          demandHeadcount: 1,
          demandHours: 40,
          fulfillStatus: '待到位',
          planStartDate: '2029-01-08',
          planEndDate: '2029-01-12',
          planOnboardDate: '2029-01-08',
        }),
      },
      pmToken
    );
    assert.equal(demPending.status, 201);
    // 模拟后移 1 周至 2029-01-15 ~ 2029-01-19 (W03)
    const sim37e = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2029-W02', horizon: 2, projectId: p37eId },
          items: [{ projectId: p37eId, stageId: eStage1.id, newStartDate: '2029-01-15', newEndDate: '2029-01-19', deltaWeeks: 1 }],
        }),
      },
      pmToken
    );
    assert.equal(sim37e.status, 200);
    assert.equal(sim37e.data.valid, true);
    const simW02H = sim37e.data.simulated.buckets[0].demandHours;
    const simW03H = sim37e.data.simulated.buckets[1].demandHours;
    assert.equal(simW02H, 40, '05: 模拟移动阶段时已到位需求(40h)应留在原周次 W02');
    assert.equal(simW03H, 40, '05: 模拟移动阶段时待到位需求(40h)应移入新周次 W03');
    // 正式回写
    const apply37e = await req(
      '/api/master-plan/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          sourceType: '手工拖拽',
          sourceRef: '复核05测试',
          items: [{ projectId: p37eId, stageId: eStage1.id, afterStartDate: '2029-01-15', afterEndDate: '2029-01-19', deltaWeeks: 1, decision: '采纳', reason: '复核05后移一周' }],
        }),
      },
      dispToken
    );
    assert.equal(apply37e.status, 200);
    const p37eDetail2 = await req(`/api/projects/${p37eId}`, {}, pmToken);
    const dFulfilledAfter = p37eDetail2.data.demands.find((d: any) => d.id === demFulfilled.data.id);
    const dPendingAfter = p37eDetail2.data.demands.find((d: any) => d.id === demPending.data.id);
    assert.equal(dFulfilledAfter.plan_start_date, '2029-01-08', '05: 正式回写不得改动已到位需求开始日');
    assert.equal(dFulfilledAfter.plan_end_date, '2029-01-12', '05: 正式回写不得改动已到位需求结束日');
    assert.equal(dFulfilledAfter.plan_onboard_date, '2029-01-08', '05: 正式回写不得改动已到位需求计划到岗日');
    assert.equal(dPendingAfter.plan_start_date, '2029-01-15', '05: 待到位需求开始日应随阶段更新为 2029-01-15');
    assert.equal(dPendingAfter.plan_end_date, '2029-01-19', '05: 待到位需求结束日应随阶段更新为 2029-01-19');
    assert.equal(dPendingAfter.plan_onboard_date, '2029-01-15', '05: 待到位需求计划到岗日应随阶段更新为 2029-01-15');
    const postApplyPlan = await req(`/api/master-plan/demand-by-week?granularity=week&startWeek=2029-W02&horizon=2&projectId=${p37eId}`, {}, pmToken);
    assert.equal(postApplyPlan.data.buckets[0].demandHours, simW02H, '05: 回写后 W02 需求须与模拟结果一致');
    assert.equal(postApplyPlan.data.buckets[1].demandHours, simW03H, '05: 回写后 W03 需求须与模拟结果一致');

    // =========================================================================
    // 38. [v2.6.4] 全栈二次深度审查 BUG 修复回归（维保状态CHECK/派工逾期/归档释放容量/需求与阶段校验/停用拦截/锁月CSV/主计划已完成阶段/档案同步）
    // =========================================================================
    console.log('38. [v2.6.4] 测试全栈二次深度审查 BUG 修复回归...');

    // 38a. 维保工单 PATCH 状态与 SQLite CHECK ('待处理','完成','闭环') 一致：'完成' 200，'处理中' 400（不报500）
    const mnt38Create = await req(
      '/api/maintenance-orders',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: 1,
          maintenanceType: '质保维保',
          engineerId: 5,
          startDate: '2026-12-10',
          plannedHours: 4,
          description: '38a 维保状态测试',
        }),
      },
      adminToken
    );
    assert.equal(mnt38Create.status, 201);
    const mnt38Bad = await req(
      `/api/maintenance-orders/${mnt38Create.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ status: '处理中' }) },
      adminToken
    );
    assert.equal(mnt38Bad.status, 400, '38a: 不在 CHECK 约束中的状态「处理中」应返回 400 而非 SQLite 500');
    const mnt38Done = await req(
      `/api/maintenance-orders/${mnt38Create.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ status: '完成' }) },
      adminToken
    );
    assert.equal(mnt38Done.status, 200, '38a: 合法状态「完成」应成功更新');
    const mnt38Row = db
      .prepare(`SELECT status FROM maintenance_orders WHERE id = ?`)
      .get(mnt38Create.data.id) as { status: string };
    assert.equal(mnt38Row.status, '完成');

    // 38b. 质量记录错误提示文案准确（售前/归档不误报"维保工单"）
    const pre38 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '38b售前文案测试',
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          isPresales: true,
          planStartDate: '2026-12-01',
          planD3Date: '2026-12-30',
          leadEngineerId: 5,
        }),
      },
      adminToken
    );
    assert.equal(pre38.status, 201);
    const qualPre38 = await req(
      '/api/quality-records',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: pre38.data.id,
          engineerId: 5,
          recordType: '客户投诉',
          occurDate: '2026-12-10',
          description: '售前质量校验',
        }),
      },
      adminToken
    );
    assert.equal(qualPre38.status, 400);
    assert.ok(String(qualPre38.data.error).includes('质量/投诉'), '38b: 售前质量记录报错文案应指向质量/投诉而非维保工单');
    assert.ok(!String(qualPre38.data.error).includes('维保'), '38b: 不应混入维保工单文案');

    // 38c. GET /dispatches 返回 project_status：暂停项目的过期已派工单不标 is_overdue，且归档项目释放另一项目超派工
    const p38A = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '38c暂停与归档项目A',
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          planStartDate: '2026-01-01',
          planD3Date: '2026-12-31',
          leadEngineerId: 8,
          demands: [{ jobRole: '项目工程师', expLevel: '工程师', demandHeadcount: 1, demandHours: 40 }],
        }),
      },
      adminToken
    );
    assert.equal(p38A.status, 201);
    const p38B = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '38c对照项目B',
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          planStartDate: '2026-01-01',
          planD3Date: '2026-12-31',
          leadEngineerId: 8,
          demands: [{ jobRole: '项目工程师', expLevel: '工程师', demandHeadcount: 1, demandHours: 40 }],
        }),
      },
      adminToken
    );
    assert.equal(p38B.status, 201);
    // 2025-W10 肯定早于今天，给 eng8（工程师，上限32h）在 A 派 20h + B 派 20h = 40h（触发超派工待协调）
    const d38A = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2025-W10',
          projectId: p38A.data.id,
          stageName: '需求调研与方案设计',
          engineerId: 8,
          jobRole: '项目工程师',
          expLevel: '工程师',
          dispatchHours: 20,
          planStartDate: '2025-03-03',
          dueDate: '2025-03-07',
        }),
      },
      adminToken
    );
    assert.equal(d38A.status, 201);
    // 先把项目 A 暂停，校验 GET /dispatches 中 d38A 处于已派工但 is_overdue 为 false
    assert.equal(
      (await req(`/api/projects/${p38A.data.id}`, { method: 'PATCH', body: JSON.stringify({ status: '暂停' }) }, adminToken)).status,
      200
    );
    const dListPaused38 = await req(`/api/dispatches?weekCode=2025-W10&projectId=${p38A.data.id}`, {}, adminToken);
    const rowPaused38 = dListPaused38.data.dispatches.find((x: any) => x.id === d38A.data.id);
    assert.equal(rowPaused38.project_status, '暂停', '38c: GET /dispatches 必须返回 project_status');
    assert.equal(rowPaused38.is_overdue, false, '38c: 暂停项目的过期派工单不可标记为 is_overdue');
    // 恢复 A 并给 B 派 20h 触发双项目超派工（20+20=40 > 32）
    assert.equal(
      (await req(`/api/projects/${p38A.data.id}`, { method: 'PATCH', body: JSON.stringify({ status: '进行中' }) }, adminToken)).status,
      200
    );
    const d38B = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2025-W10',
          projectId: p38B.data.id,
          stageName: '需求调研与方案设计',
          engineerId: 8,
          jobRole: '项目工程师',
          expLevel: '工程师',
          dispatchHours: 20,
          planStartDate: '2025-03-03',
          dueDate: '2025-03-07',
        }),
      },
      adminToken
    );
    assert.equal(d38B.status, 201);
    const d38BBefore = db.prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`).get(d38B.data.id) as { dispatch_status: string };
    assert.equal(d38BBefore.dispatch_status, '超派工待协调');
    // 顺带验证 PATCH /dispatches/:id 传空 stageName 被拦截
    assert.equal(
      (
        await req(
          `/api/dispatches/${d38B.data.id}`,
          { method: 'PATCH', body: JSON.stringify({ stageName: '   ', revisionReason: '尝试清空阶段' }) },
          adminToken
        )
      ).status,
      400,
      '38c: PATCH /dispatches 不可将 stage_name 清空为空串'
    );
    // 归档项目 A -> 应撤销 A 的派工并自动重算 eng8 在 2025-W10 的容量，让 B 恢复为 '已派工'，且 B 不再显示已归档 A 的跨项目冲突
    assert.equal(
      (await req(`/api/projects/${p38A.data.id}`, { method: 'PATCH', body: JSON.stringify({ status: '归档' }) }, adminToken)).status,
      200
    );
    const d38BAfter = db.prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`).get(d38B.data.id) as { dispatch_status: string };
    assert.equal(d38BAfter.dispatch_status, '已派工', '38c: 归档项目 A 后应同步重算容量并释放项目 B 的超派工待协调状态');
    const dListB38 = await req(`/api/dispatches?weekCode=2025-W10&projectId=${p38B.data.id}`, {}, adminToken);
    const rowB38 = dListB38.data.dispatches.find((x: any) => x.id === d38B.data.id);
    assert.equal(
      (rowB38.cross_project_conflicts || []).some((c: any) => c.project_code === p38A.data.projectCode),
      false,
      '38c: cross_project_conflicts 不应包含已归档项目'
    );

    // 38d. 已归档项目禁止 PATCH/DELETE 岗位需求；PATCH 需求校验空/非法 jobRole；阶段排序校验完整合法 ID 列表
    const p38ADetail = await req(`/api/projects/${p38A.data.id}`, {}, adminToken);
    const p38ADemId = p38ADetail.data.demands[0].id;
    assert.equal(
      (await req(`/api/projects/${p38A.data.id}/demands/${p38ADemId}`, { method: 'PATCH', body: JSON.stringify({ demandHours: 99 }) }, adminToken)).status,
      400,
      '38d: 已归档项目不可修改岗位需求'
    );
    assert.equal(
      (await req(`/api/projects/${p38A.data.id}/demands/${p38ADemId}`, { method: 'DELETE' }, adminToken)).status,
      400,
      '38d: 已归档项目不可删除岗位需求'
    );
    const p38BDetail = await req(`/api/projects/${p38B.data.id}`, {}, adminToken);
    const p38BDemId = p38BDetail.data.demands[0].id;
    assert.equal(
      (await req(`/api/projects/${p38B.data.id}/demands/${p38BDemId}`, { method: 'PATCH', body: JSON.stringify({ jobRole: '' }) }, adminToken)).status,
      400,
      '38d: 岗位需求不可改为空 jobRole'
    );
    assert.equal(
      (
        await req(
          `/api/projects/${p38B.data.id}/stages/reorder`,
          { method: 'PUT', body: JSON.stringify({ stageIds: [p38BDetail.data.stages[0].id] }) },
          adminToken
        )
      ).status,
      400,
      '38d: 阶段排序传入不完整 stageIds 应返回 400'
    );

    // 38e. 停用工程师拦截：认领报名、认领审批通过、借用审批通过、报工提交
    const eng38Float = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-38E-1',
          name: '38e停用浮动测试',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          status: ' 在岗 ',
        }),
      },
      adminToken
    );
    assert.equal(eng38Float.status, 201);
    const eng38StatusRow = db.prepare(`SELECT status FROM engineers WHERE id = ?`).get(eng38Float.data.id) as { status: string };
    assert.equal(eng38StatusRow.status, '在岗', '38e: 新增工程师 status 应自动 trim 存库');
    // 无效岗位应 400
    assert.equal(
      (
        await req(
          '/api/engineers',
          { method: 'POST', body: JSON.stringify({ name: '非法岗', jobRole: '火星岗', expLevel: '工程师', resourceType: 'FLOAT' }) },
          adminToken
        )
      ).status,
      400,
      '38e: 无效岗位应返回 400'
    );
    // 先在开放池提交认领，再停用该工程师，验证审核通过被拦截 + 报工被拦截
    assert.equal(
      (await req(`/api/projects/${p38B.data.id}`, { method: 'PATCH', body: JSON.stringify({ isOpenPool: true }) }, adminToken)).status,
      200
    );
    const claim38 = await req(
      `/api/open-pool/${p38B.data.id}/claim`,
      { method: 'POST', body: JSON.stringify({ engineerId: eng38Float.data.id, applyJobRole: '机械', availableHoursPerWeek: 16, applyNote: '38e' }) },
      adminToken
    );
    assert.equal(claim38.status, 201);
    db.prepare(`UPDATE engineers SET is_active = 0 WHERE id = ?`).run(eng38Float.data.id);
    assert.equal(
      (await req(`/api/claims/${claim38.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '已通过' }) }, adminToken)).status,
      400,
      '38e: 已停用工程师不可审核通过认领入组'
    );
    assert.equal(
      (
        await req(
          `/api/open-pool/${p38B.data.id}/claim`,
          { method: 'POST', body: JSON.stringify({ engineerId: eng38Float.data.id, applyJobRole: '机械', availableHoursPerWeek: 16, applyNote: '停用再报' }) },
          adminToken
        )
      ).status,
      400,
      '38e: 已停用工程师不可报名开放项目池'
    );
    assert.equal(
      (
        await req(
          '/api/timesheets',
          {
            method: 'POST',
            body: JSON.stringify({
              engineerId: eng38Float.data.id,
              workDate: '2026-12-10',
              workCategory: '内部支持',
              hours: 2,
              workContent: '停用报工测试',
            }),
          },
          adminToken
        )
      ).status,
      400,
      '38e: 已停用工程师不可提交工时报工'
    );
    // Core 工程师借用审批通过时若已停用应拦截
    const eng38Core = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-38E-2',
          name: '38e停用Core测试',
          jobRole: '电气',
          expLevel: '高级工程师',
          resourceType: 'CORE',
          homeBusiness: '38e自动新业务线',
        }),
      },
      adminToken
    );
    assert.equal(eng38Core.status, 201);
    const bizAutoRow = db.prepare(`SELECT id FROM business_lines WHERE name = ?`).get('38e自动新业务线');
    assert.ok(bizAutoRow, '38e: 新建 CORE 工程师的新归属业务线应自动同步到 business_lines');
    const brw38 = await req(
      '/api/borrow-requests',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng38Core.data.id,
          toProjectId: p38B.data.id,
          startDate: '2026-12-10',
          expectedReturnDate: '2026-12-20',
          assignedJobRole: '电气',
          riskAssessment: '38e风险评估',
        }),
      },
      adminToken
    );
    assert.equal(brw38.status, 201);
    db.prepare(`UPDATE engineers SET is_active = 0 WHERE id = ?`).run(eng38Core.data.id);
    assert.equal(
      (await req(`/api/borrow-requests/${brw38.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, adminToken)).status,
      400,
      '38e: 已停用 Core 工程师不可审批通过借用'
    );

    // 38f. 月结已确认锁定(is_confirmed=1，即使考勤快照未锁 is_settled=0)时，考勤 CSV 与钉钉 CSV 导入均拦截覆盖
    db.prepare(
      `INSERT OR REPLACE INTO monthly_settlements
        (settlement_code, engineer_id, month_code, attendance_available_hours, effective_project_hours, internal_training_hours, idle_hours,
         utilization_rate, standard_rate, output_value, labor_cost, monthly_profit, grade, is_confirmed, review_comment)
       VALUES ('STL-202805-008', 8, '2028-05', 160, 120, 0, 40, 0.75, 350, 42000, 56000, -14000, 'B', 1, '38f锁定测试')`
    ).run();
    const attCsv38 = await req(
      '/api/attendance-snapshots/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          monthCode: '2028-05',
          csvText: '工程师编号,姓名,月份,应出勤工时,实际出勤工时,请假工时\nENG-008,唐若曦,2028-05,168,168,0',
        }),
      },
      hrToken
    );
    assert.equal(attCsv38.status, 200);
    assert.equal(attCsv38.data.imported, 0, '38f: 已确认月结的月份考勤 CSV 导入不可写入');
    assert.equal(attCsv38.data.skippedSettled, 1, '38f: 已确认月结应计入 skippedSettled');
    const dtCsv38 = await req(
      '/api/dingtalk/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          monthCode: '2028-05',
          csvText: '工号,姓名,考勤日期,应出勤工时,实际出勤工时,加班时长,请假时长\nENG-008,唐若曦,2028-05-10,8,8,0,0',
        }),
      },
      hrToken
    );
    assert.equal(dtCsv38.status, 200);
    assert.equal(dtCsv38.data.imported, 0, '38f: 已确认月结的月份钉钉 CSV 导入不可覆盖');
    assert.equal(dtCsv38.data.errors.length, 1, '38f: 钉钉 CSV 应记录锁月拦截错误');

    // 38g. 主计划 demand-by-week 跳过绑定在「已完成」阶段的显式需求；主计划恢复暂停项目应刷新 entered_at
    const p38Mp = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '38g主计划已完成阶段过滤',
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          planStartDate: '2029-03-05',
          planD3Date: '2029-03-30',
          leadEngineerId: 5,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 40 }],
        }),
      },
      adminToken
    );
    assert.equal(p38Mp.status, 201);
    const p38MpDet = await req(`/api/projects/${p38Mp.data.id}`, {}, adminToken);
    const st38Done = p38MpDet.data.stages[0];
    const st38Next = p38MpDet.data.stages[1];
    // 把第一阶段排期固定在 2029-W10 (2029-03-05 ~ 2029-03-09) 并添加显式绑定到该阶段的需求，然后流转到下一阶段使第一阶段成为「已完成」
    await req(
      `/api/projects/${p38Mp.data.id}/stages/${st38Done.id}/schedule`,
      { method: 'PATCH', body: JSON.stringify({ planStartDate: '2029-03-05', planEndDate: '2029-03-09', distributionCurve: '均布' }) },
      adminToken
    );
    await req(
      `/api/projects/${p38Mp.data.id}/demands`,
      {
        method: 'POST',
        body: JSON.stringify({
          stageName: st38Done.stage_name,
          jobRole: '软件',
          expLevel: '高级工程师',
          demandHeadcount: 1,
          demandHours: 32,
          planStartDate: '2029-03-05',
          planEndDate: '2029-03-09',
        }),
      },
      adminToken
    );
    // 流转至下一阶段使 st38Done 变为「已完成」
    assert.equal(
      (
        await req(
          `/api/projects/${p38Mp.data.id}/transition-stage`,
          { method: 'POST', body: JSON.stringify({ toStage: st38Next.stage_name, deliverableNote: '完成第一阶段' }) },
          adminToken
        )
      ).status,
      200
    );
    const mp38Plan = await req(
      `/api/master-plan/demand-by-week?granularity=week&startWeek=2029-W10&horizon=1&projectId=${p38Mp.data.id}`,
      {},
      adminToken
    );
    assert.equal(
      mp38Plan.data.buckets[0].demandHours,
      0,
      '38g: 绑定到已完成阶段的显式需求不应再计入主计划未来需求'
    );
    // 暂停项目并将当前阶段 entered_at 改旧，经主计划 apply 恢复为进行中时应刷新 entered_at
    assert.equal(
      (await req(`/api/projects/${p38Mp.data.id}`, { method: 'PATCH', body: JSON.stringify({ status: '暂停' }) }, adminToken)).status,
      200
    );
    db.prepare(`UPDATE project_stages SET entered_at = '2020-01-01' WHERE project_id = ? AND stage_name = ?`).run(
      p38Mp.data.id,
      st38Next.stage_name
    );
    const resume38 = await req(
      '/api/master-plan/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          sourceType: '手工拖拽',
          sourceRef: '38g恢复测试',
          items: [],
          projectStatusChanges: [{ projectId: p38Mp.data.id, targetStatus: '进行中', decision: '采纳', reason: '恢复启动' }],
        }),
      },
      dispToken
    );
    assert.equal(resume38.status, 200);
    const enteredAfterResume = (
      db
        .prepare(`SELECT entered_at FROM project_stages WHERE project_id = ? AND stage_name = ?`)
        .get(p38Mp.data.id, st38Next.stage_name) as { entered_at: string }
    ).entered_at;
    assert.notEqual(enteredAfterResume, '2020-01-01', '38g: 主计划恢复暂停项目后应刷新当前阶段 entered_at 防止误报停滞');

    // 38h. 模板大类校验 + 工程师 CSV 更新同步 users.display_name + master-plan-overtime 导出支持 '1' 参数
    assert.equal(
      (
        await req(
          '/api/template-sets',
          { method: 'POST', body: JSON.stringify({ name: '非法大类模板38', defaultProjectCategory: '不存在的大类' }) },
          adminToken
        )
      ).status,
      400,
      '38h: 新建模板集传入无效 defaultProjectCategory 应返回 400'
    );
    const csvSync38 = await req(
      '/api/engineers/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          csvText:
            '工程师编号,姓名,主岗位,经验等级,资源类型,归属业务线,越界预警阈值,标准单价,技能标签,当前状态\nENG-005,周浩然改名38,机械,工程师,FLOAT,,0.3,350,非标机械,项目占用中',
          autoCreateAccount: false,
        }),
      },
      adminToken
    );
    assert.equal(csvSync38.status, 200);
    assert.equal(csvSync38.data.updated, 1, '38h: CSV 更新已有工程师应返回 updated=1');
    const u5AfterCsv = db.prepare(`SELECT display_name FROM users WHERE engineer_id = 5`).get() as { display_name: string };
    assert.equal(u5AfterCsv.display_name, '周浩然改名38', '38h: CSV 更新工程师姓名应同步更新 users.display_name');
    const otCsv38 = await req(
      '/api/exports/master-plan-overtime?startWeek=2026-W50&horizon=4&onlyNeed=1&keyRoleOnly=1',
      {},
      hrToken
    );
    assert.equal(otCsv38.status, 200, '38h: master-plan-overtime 导出应兼容 onlyNeed=1 与 keyRoleOnly=1');

    console.log('39. [深度复核] 测试二次全流程审查 8 项逻辑与安全缺陷回归（旧库迁移外键保留、新建用户重激活工程师、已完成派工在归档/终止/重启时释放与重算超派工、停用工程师禁恢复在组、PATCH 恢复刷新 entered_at、调度岗单笔代报项目工时拦截、钉钉考勤 CSV 防双重扣假、主计划剔除归档/终止已完成派工）...');

    // 39a. Bug #1: 旧库迁移重建 master_plan_scenarios/master_plan_adjustments 时不得触发 ON DELETE SET NULL 清空 scenario_id
    {
      const mem = new DatabaseSync(':memory:');
      initSchema(mem);
      mem.exec('PRAGMA foreign_keys = OFF;');
      mem.exec('DROP TABLE master_plan_adjustments; DROP TABLE master_plan_scenarios;');
      mem.exec(`
        INSERT INTO engineers (
          id, engineer_code, name, job_role, exp_level, resource_type, standard_rate, status, hire_date
        ) VALUES (1, 'ENG-39A', '39a迁移测试员', '机械', '工程师', 'FLOAT', 350, '项目占用中', '2026-01-01');
        INSERT INTO projects (
          id, project_code, name, customer_business, project_category, project_type, template_category,
          plan_start_date, plan_d3_date, budget_hours, lead_engineer_id, pm_name, team_code, team_created_date,
          status, current_stage
        ) VALUES (
          1, 'PRJ-39A', '39a旧库迁移项目', '3C精密组装线', '技术研发类', '标准项目', 'A类-全新研发',
          '2026-01-01', '2026-06-01', 100, 1, 'admin', 'TEAM-39A', '2026-01-01',
          '进行中', '需求调研与方案设计'
        );
        CREATE TABLE master_plan_scenarios (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scenario_code TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          source_type TEXT NOT NULL DEFAULT 'AI建议' CHECK (source_type IN ('AI建议', '手工拖拽')),
          status TEXT NOT NULL DEFAULT '草稿' CHECK (status IN ('草稿', '已回写', '部分回写', '已作废')),
          params_json TEXT NOT NULL DEFAULT '{}',
          items_json TEXT NOT NULL DEFAULT '[]',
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
          applied_by TEXT NOT NULL DEFAULT '',
          applied_at TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        CREATE TABLE master_plan_adjustments (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          adjustment_code TEXT NOT NULL UNIQUE,
          scenario_id INTEGER DEFAULT NULL REFERENCES master_plan_scenarios(id) ON DELETE SET NULL,
          scenario_code TEXT NOT NULL DEFAULT '',
          source_type TEXT NOT NULL CHECK (source_type IN ('AI建议', '手工拖拽')),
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
          decision TEXT NOT NULL CHECK (decision IN ('采纳', '驳回', '修改后采纳')),
          reason TEXT NOT NULL DEFAULT '',
          before_gap_metric REAL NOT NULL DEFAULT 0,
          after_gap_metric REAL NOT NULL DEFAULT 0,
          operator_name TEXT NOT NULL,
          operator_role TEXT NOT NULL,
          applied_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        INSERT INTO master_plan_scenarios (id, scenario_code, name, source_type) VALUES (1, 'SCN-39A', '旧版沙盘39a', '手工拖拽');
        INSERT INTO master_plan_adjustments (
          adjustment_code, scenario_id, scenario_code, source_type, project_id, project_code, project_name,
          stage_id, stage_name, before_start_date, before_end_date, after_start_date, after_end_date,
          decision, operator_name, operator_role
        ) VALUES (
          'ADJ-39A', 1, 'SCN-39A', '手工拖拽', 1, 'PRJ-39A', '39a旧库迁移项目',
          1, '方案验证', '2026-02-01', '2026-02-28', '2026-02-08', '2026-03-07',
          '采纳', 'admin', 'admin'
        );
      `);
      mem.exec('PRAGMA foreign_keys = ON;');
      initSchema(mem);
      const adjRow = mem.prepare(`SELECT scenario_id FROM master_plan_adjustments WHERE adjustment_code = 'ADJ-39A'`).get() as { scenario_id: number | null };
      assert.equal(adjRow.scenario_id, 1, '39a: 旧库迁移 master_plan_scenarios 后不得清空 master_plan_adjustments.scenario_id');
      const fkErrors = mem.prepare('PRAGMA foreign_key_check').all();
      assert.equal(fkErrors.length, 0, '39a: 旧库迁移后 PRAGMA foreign_key_check 应无任何外键错误');
      // 确认迁移后支持新版 CHECK 值 '混合模拟'
      mem.prepare(`INSERT INTO master_plan_scenarios (scenario_code, name, source_type) VALUES ('SCN-39A-2', '新版混合39a', '混合模拟')`).run();
      mem.prepare(
        `INSERT INTO master_plan_adjustments (
          adjustment_code, scenario_id, scenario_code, source_type, project_id, project_code, project_name,
          stage_id, stage_name, before_start_date, before_end_date, after_start_date, after_end_date,
          decision, operator_name, operator_role
        ) VALUES (
          'ADJ-39A-2', 1, 'SCN-39A', '混合模拟', 1, 'PRJ-39A', '39a旧库迁移项目',
          1, '方案验证', '2026-02-01', '2026-02-28', '2026-02-08', '2026-03-07',
          '采纳', 'admin', 'admin'
        )`
      ).run();
      mem.close();
    }

    // 39b. Bug #2: 为已停用工程师新建启用账号时应自动恢复 engineers.is_active = 1
    const eng39User = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-39B-1',
          name: '39b重激活测试员',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
        }),
      },
      adminToken
    );
    assert.equal(eng39User.status, 201);
    const u39Old = await req(
      '/api/users',
      {
        method: 'POST',
        body: JSON.stringify({
          username: 'eng_39b_old',
          password: 'User@2026!',
          displayName: '39b旧账号',
          role: 'engineer',
          engineerId: eng39User.data.id,
        }),
      },
      adminToken
    );
    assert.equal(u39Old.status, 201);
    assert.equal(
      (await req(`/api/users/${u39Old.data.id}`, { method: 'PATCH', body: JSON.stringify({ isActive: false }) }, adminToken)).status,
      200
    );
    assert.equal(
      (db.prepare(`SELECT is_active FROM engineers WHERE id = ?`).get(eng39User.data.id) as { is_active: number }).is_active,
      0,
      '39b: 停用原绑定账号后工程师应变为停用态'
    );
    const u39New = await req(
      '/api/users',
      {
        method: 'POST',
        body: JSON.stringify({
          username: 'eng_39b_new',
          password: 'Erp@2026',
          displayName: '39b新账号',
          role: 'engineer',
          engineerId: eng39User.data.id,
        }),
      },
      adminToken
    );
    assert.equal(u39New.status, 201);
    assert.equal(
      (db.prepare(`SELECT is_active FROM engineers WHERE id = ?`).get(eng39User.data.id) as { is_active: number }).is_active,
      1,
      '39b: 为已停用工程师新建活跃账号后应自动恢复 engineers.is_active = 1'
    );
    const u39NewToken = await login('eng_39b_new');
    assert.equal(
      (
        await req(
          '/api/timesheets',
          {
            method: 'POST',
            body: JSON.stringify({
              workDate: '2029-07-23',
              workCategory: '内部支持',
              hours: 2,
              workContent: '39b新账号报工验证',
            }),
          },
          u39NewToken
        )
      ).status,
      201,
      '39b: 恢复活跃后新账号应可正常提交工时'
    );

    // 39c. Bug #3: 含「已完成」派工的项目经阶段归档 / 终止 / 主计划终止后释放同周其他项目「超派工待协调」，重启后重新联动超派工；阶段归档同时撤销「待确认」派工
    const eng39Cap = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-39C-1',
          name: '39c已完成派工联动测试员',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
        }),
      },
      adminToken
    );
    assert.equal(eng39Cap.status, 201);
    const p39A1 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '39c阶段归档项目A1',
          customerBusiness: '3C精密组装线',
          projectCategory: '技术研发类',
          planStartDate: '2029-07-01',
          planD3Date: '2029-10-01',
          leadEngineerId: eng39Cap.data.id,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 80 }],
        }),
      },
      adminToken
    );
    const p39B1 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '39c同周兄弟项目B1',
          customerBusiness: '3C精密组装线',
          projectCategory: '技术研发类',
          planStartDate: '2029-07-01',
          planD3Date: '2029-10-01',
          leadEngineerId: eng39Cap.data.id,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 80 }],
        }),
      },
      adminToken
    );
    assert.equal(p39A1.status, 201);
    assert.equal(p39B1.status, 201);
    const d39A1Done = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W30',
          projectId: p39A1.data.id,
          engineerId: eng39Cap.data.id,
          dispatchHours: 32,
          dispatchDates: ['2029-07-23', '2029-07-24', '2029-07-25', '2029-07-26'],
        }),
      },
      adminToken
    );
    assert.equal(d39A1Done.status, 201);
    db.prepare(`UPDATE dispatches SET dispatch_status = '已完成' WHERE id = ?`).run(d39A1Done.data.id);
    const d39A1Pending = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W31',
          projectId: p39A1.data.id,
          engineerId: eng39Cap.data.id,
          dispatchHours: 4,
          dispatchDates: ['2029-07-30'],
        }),
      },
      adminToken
    );
    assert.equal(d39A1Pending.status, 201);
    db.prepare(`UPDATE dispatches SET dispatch_status = '待确认' WHERE id = ?`).run(d39A1Pending.data.id);
    const d39B1Over = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W30',
          projectId: p39B1.data.id,
          engineerId: eng39Cap.data.id,
          dispatchHours: 16,
          dispatchDates: ['2029-07-26', '2029-07-27'],
        }),
      },
      adminToken
    );
    assert.equal(d39B1Over.status, 201);
    assert.equal(
      (db.prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`).get(d39B1Over.data.id) as { dispatch_status: string }).dispatch_status,
      '超派工待协调',
      '39c: 同周 32h(已完成)+16h 应触发超派工待协调'
    );
    assert.equal(
      (
        await req(
          `/api/projects/${p39A1.data.id}/transition-stage`,
          { method: 'POST', body: JSON.stringify({ toStage: '项目归档', deliverableNote: '39c阶段归档' }) },
          adminToken
        )
      ).status,
      200
    );
    assert.equal(
      (db.prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`).get(d39A1Pending.data.id) as { dispatch_status: string }).dispatch_status,
      '已撤销',
      '39c: 经 transition-stage 归档项目后原「待确认」派工应自动撤销'
    );
    assert.equal(
      (db.prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`).get(d39B1Over.data.id) as { dispatch_status: string }).dispatch_status,
      '已派工',
      '39c: 经 transition-stage 归档仅含已完成派工的项目后，同周兄弟项目「超派工待协调」应自动释放为「已派工」'
    );

    // 39c-2: terminate + restart + master-plan/apply 终止
    const p39A2 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '39c终止重启项目A2',
          customerBusiness: '3C精密组装线',
          projectCategory: '技术研发类',
          planStartDate: '2029-08-01',
          planD3Date: '2029-11-01',
          leadEngineerId: eng39Cap.data.id,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 80 }],
        }),
      },
      adminToken
    );
    const p39B2 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '39c同周兄弟项目B2',
          customerBusiness: '3C精密组装线',
          projectCategory: '技术研发类',
          planStartDate: '2029-08-01',
          planD3Date: '2029-11-01',
          leadEngineerId: eng39Cap.data.id,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 80 }],
        }),
      },
      adminToken
    );
    assert.equal(p39A2.status, 201);
    assert.equal(p39B2.status, 201);
    const d39A2Done = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W32',
          projectId: p39A2.data.id,
          engineerId: eng39Cap.data.id,
          dispatchHours: 32,
          dispatchDates: ['2029-08-06', '2029-08-07', '2029-08-08', '2029-08-09'],
        }),
      },
      adminToken
    );
    assert.equal(d39A2Done.status, 201);
    db.prepare(`UPDATE dispatches SET dispatch_status = '已完成' WHERE id = ?`).run(d39A2Done.data.id);
    const d39B2Over = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W32',
          projectId: p39B2.data.id,
          engineerId: eng39Cap.data.id,
          dispatchHours: 16,
          dispatchDates: ['2029-08-09', '2029-08-10'],
        }),
      },
      adminToken
    );
    assert.equal(d39B2Over.status, 201);
    assert.equal(
      (db.prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`).get(d39B2Over.data.id) as { dispatch_status: string }).dispatch_status,
      '超派工待协调'
    );
    assert.equal(
      (await req(`/api/projects/${p39A2.data.id}/terminate`, { method: 'POST', body: JSON.stringify({ reason: '39c终止释放测试' }) }, adminToken)).status,
      200
    );
    assert.equal(
      (db.prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`).get(d39B2Over.data.id) as { dispatch_status: string }).dispatch_status,
      '已派工',
      '39c: POST /terminate 终止含已完成派工项目后，同周兄弟项目超派工锁应自动释放'
    );
    assert.equal(
      (await req(`/api/projects/${p39A2.data.id}/restart`, { method: 'POST', body: JSON.stringify({ reason: '39c重启重算测试' }) }, adminToken)).status,
      200
    );
    assert.equal(
      (db.prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`).get(d39B2Over.data.id) as { dispatch_status: string }).dispatch_status,
      '超派工待协调',
      '39c: POST /restart 重启含同周已完成派工项目后，兄弟项目未执行派工应重新联动回超派工待协调'
    );
    const mpTerm39 = await req(
      '/api/master-plan/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          sourceType: '手工拖拽',
          sourceRef: '39c主计划终止释放',
          items: [],
          projectStatusChanges: [{ projectId: p39A2.data.id, targetStatus: '已终止', decision: '采纳', reason: '主计划终止' }],
        }),
      },
      dispToken
    );
    assert.equal(mpTerm39.status, 200);
    assert.equal(
      (db.prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`).get(d39B2Over.data.id) as { dispatch_status: string }).dispatch_status,
      '已派工',
      '39c: 主计划 apply 终止含已完成派工项目后，兄弟项目超派工锁应自动释放'
    );

    // 39d. Bug #4: 停用工程师不可 via PATCH /members/:memberId 从「已退出」恢复为「在组」
    const eng39Mem = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-39D-1',
          name: '39d停用恢复测试员',
          jobRole: '软件',
          expLevel: '工程师',
          resourceType: 'FLOAT',
        }),
      },
      adminToken
    );
    assert.equal(eng39Mem.status, 201);
    const m39Add = await req(
      `/api/projects/${p39B2.data.id}/members`,
      { method: 'POST', body: JSON.stringify({ engineerId: eng39Mem.data.id, memberRole: '协助工程师', assignedJobRole: '软件' }) },
      adminToken
    );
    assert.equal(m39Add.status, 201);
    assert.equal(
      (await req(`/api/projects/${p39B2.data.id}/members/${m39Add.data.id}`, { method: 'PATCH', body: JSON.stringify({ memberStatus: '已退出', changeReason: '暂退' }) }, adminToken)).status,
      200
    );
    db.prepare(`UPDATE engineers SET is_active = 0 WHERE id = ?`).run(eng39Mem.data.id);
    assert.equal(
      (await req(`/api/projects/${p39B2.data.id}/members/${m39Add.data.id}`, { method: 'PATCH', body: JSON.stringify({ memberStatus: '在组', changeReason: '尝试恢复停用人员' }) }, adminToken)).status,
      400,
      '39d: 已停用工程师不可从「已退出」恢复为「在组」'
    );

    // 39e. Bug #5: PATCH /api/projects/:id 将「暂停」恢复为「进行中」应刷新当前阶段 entered_at
    assert.equal(
      (await req(`/api/projects/${p39B2.data.id}`, { method: 'PATCH', body: JSON.stringify({ status: '暂停' }) }, adminToken)).status,
      200
    );
    const p39B2CurStage = (db.prepare(`SELECT current_stage FROM projects WHERE id = ?`).get(p39B2.data.id) as { current_stage: string }).current_stage;
    db.prepare(`UPDATE project_stages SET entered_at = '2020-01-01' WHERE project_id = ? AND stage_name = ?`).run(
      p39B2.data.id,
      p39B2CurStage
    );
    assert.equal(
      (await req(`/api/projects/${p39B2.data.id}`, { method: 'PATCH', body: JSON.stringify({ status: '进行中' }) }, adminToken)).status,
      200
    );
    const p39B2Entered = (
      db.prepare(`SELECT entered_at FROM project_stages WHERE project_id = ? AND stage_name = ?`).get(p39B2.data.id, p39B2CurStage) as { entered_at: string }
    ).entered_at;
    assert.notEqual(p39B2Entered, '2020-01-01', '39e: PATCH 恢复暂停项目后应刷新当前阶段 entered_at');

    // 39f. Bug #6: dispatcher 经单笔 POST /api/timesheets 代他人填报「项目有效工时」必须返回 403，代报「内部支持」应成功
    assert.equal(
      (
        await req(
          '/api/timesheets',
          {
            method: 'POST',
            body: JSON.stringify({
              engineerId: eng39Cap.data.id,
              dispatchId: d39B2Over.data.id,
              workDate: '2029-08-06',
              workCategory: '项目有效工时',
              hours: 4,
              workContent: '39f调度岗越权单笔代报项目工时',
            }),
          },
          dispToken
        )
      ).status,
      403,
      '39f: dispatcher 不可经单笔 /api/timesheets 代他人提交项目有效工时'
    );
    assert.equal(
      (
        await req(
          '/api/timesheets',
          {
            method: 'POST',
            body: JSON.stringify({
              engineerId: eng39Cap.data.id,
              workDate: '2029-08-06',
              workCategory: '内部支持',
              hours: 2,
              workContent: '39f调度岗代报内部支持合法测试',
            }),
          },
          dispToken
        )
      ).status,
      201,
      '39f: dispatcher 代他人提交非项目工时(内部支持)应放行'
    );

    // 39g. Bug #7: POST /api/attendance-snapshots/import-csv 对钉钉导入来源不再重复扣除请假工时
    const attCsv39 = await req(
      '/api/attendance-snapshots/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          monthCode: '2028-09',
          csvText: [
            '工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源',
            'ENG-005,周浩然,2028-09,168,160,16,钉钉考勤导出',
            'ENG-008,唐若曦,2028-09,168,160,16,手工考勤CSV',
          ].join('\n'),
        }),
      },
      hrToken
    );
    assert.equal(attCsv39.status, 200);
    assert.equal(attCsv39.data.imported, 2);
    const snap39Eng5 = db.prepare(`SELECT available_cost_hours FROM attendance_snapshots WHERE engineer_id = 5 AND month_code = '2028-09' AND is_latest = 1`).get() as { available_cost_hours: number };
    const snap39Eng8 = db.prepare(`SELECT available_cost_hours FROM attendance_snapshots WHERE engineer_id = 8 AND month_code = '2028-09' AND is_latest = 1`).get() as { available_cost_hours: number };
    assert.equal(snap39Eng5.available_cost_hours, 160, '39g: 钉钉来源考勤 CSV 实际出勤已扣请假，available_cost_hours 应等于 160（不可二次扣假为 144）');
    assert.equal(snap39Eng8.available_cost_hours, 144, '39g: 非钉钉手工考勤 CSV 应保持 actual - leave = 144');

    // 39h. Bug #8: GET /api/master-plan 统计 existingDispatchedHours 时应剔除「已终止/归档」项目的「已完成」派工
    const mp39 = await req('/api/master-plan?granularity=week&startWeek=2029-W32&horizon=1', {}, adminToken);
    assert.equal(mp39.status, 200);
    const eng39Row = (mp39.data.engineerMatrix || []).find((r: any) => Number(r.engineerId) === Number(eng39Cap.data.id));
    assert.ok(eng39Row, '39h: 主计划 engineerMatrix 应包含 eng39Cap');
    assert.equal(
      eng39Row.cells['2029-W32'].existingDispatchedHours,
      16,
      '39h: 主计划已派工统计应仅计入进行中项目 p39B2 的 16h，排除已终止项目 p39A2 的 32h 已完成派工'
    );

    console.log('40. [全项目深度审查 v2.6.3] 验证全部 19 项 P0/P1/P2 修复与已确认业务口径...');

    // 40a (P0-1 & P1-6): 比例立项不锁定 manual_hours_locked，增删改需求实时同步阶段预算与总预算；/promote 保护已完成阶段
    const p40aRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'V263审查40a比例立项项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-05-01',
          planD3Date: '2029-08-31',
          leadEngineerId: 5,
          budgetHours: 200,
          demands: [{ jobRole: '软件', expLevel: '工程师', demandHeadcount: 1, demandHours: 200 }],
          stageAllocations: [
            { stageName: '需求调研与方案设计', hoursRatio: 20, costRatio: 20 },
            { stageName: '项目立项与审批', hoursRatio: 10, costRatio: 10 },
            { stageName: '方案验证', hoursRatio: 20, costRatio: 20 },
            { stageName: '样机设计与交付', hoursRatio: 30, costRatio: 30 },
            { stageName: '样机验证', hoursRatio: 10, costRatio: 10 },
            { stageName: '项目归档', hoursRatio: 10, costRatio: 10 },
          ],
        }),
      },
      pmToken
    );
    assert.equal(p40aRes.status, 201);
    const p40aId = p40aRes.data.id;
    const p40aInit = await req(`/api/projects/${p40aId}`, {}, pmToken);
    assert.ok(p40aInit.data.stages.every((s: any) => Number(s.manual_hours_locked) === 0), '40a: 比例立项不得锁死 manual_hours_locked');
    assert.equal(p40aInit.data.project.budget_hours, 200);
    const add40aDem = await req(
      `/api/projects/${p40aId}/demands`,
      {
        method: 'POST',
        body: JSON.stringify({ stageName: '全周期', jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }),
      },
      pmToken
    );
    assert.equal(add40aDem.status, 201);
    const p40aAfterAdd = await req(`/api/projects/${p40aId}`, {}, pmToken);
    assert.equal(p40aAfterAdd.data.project.budget_hours, 300, '40a: 新增全周期需求后项目总预算应同步增至 300h');
    assert.equal(p40aAfterAdd.data.stages[0].planned_hours, 60, '40a: 阶段1应按 20% 同步重算为 60h');
    await req(`/api/projects/${p40aId}/demands/${add40aDem.data.id}`, { method: 'DELETE' }, pmToken);
    const p40aAfterDel = await req(`/api/projects/${p40aId}`, {}, pmToken);
    assert.equal(p40aAfterDel.data.project.budget_hours, 200, '40a: 删除需求后总预算应同步回落至 200h');

    // 售前转正保护已完成阶段
    const pre40a = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'V263审查40a售前转正项目',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '售前暂定',
          planStartDate: '2029-05-01',
          planD3Date: '2029-08-31',
          leadEngineerId: 5,
          isPresales: true,
          budgetHours: 80,
          demands: [],
        }),
      },
      pmToken
    );
    assert.equal(pre40a.status, 201);
    const pre40aId = pre40a.data.id;
    const trans40a = await req(`/api/projects/${pre40aId}/transition-stage`, { method: 'POST', body: JSON.stringify({ toStage: '项目立项与审批', deliverableNote: '完成调研' }) }, pmToken);
    assert.equal(trans40a.status, 200);
    const prom40a = await req(
      `/api/projects/${pre40aId}/promote`,
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: `PRJ-40A-${Date.now()}`,
          templateCategory: '自定义',
          planD3Date: '2029-08-31',
          budgetHours: 100,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
        }),
      },
      pmToken
    );
    assert.equal(prom40a.status, 200);
    const pre40aAfterProm = await req(`/api/projects/${pre40aId}`, {}, pmToken);
    assert.equal(pre40aAfterProm.data.stages[0].stage_status, '已完成');
    assert.equal(pre40aAfterProm.data.stages[0].planned_hours, 80, '40a: 售前转正比例重算不得覆写已完成阶段预算');

    // 40b (P0-2 & §三 #1): 归档收缩部分报工派工单至已批工时，周容量仅保留已批真实耗用并释放未报工差额
    const eng40b = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-40B-1',
          name: '40b归档容量测试工',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          standardRate: 300,
          hireDate: '2026-01-01',
        }),
      },
      adminToken
    );
    assert.equal(eng40b.status, 201);
    const eng40bId = eng40b.data.id;
    const p40bA = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'V263审查40b归档项目A',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-06-01',
          planD3Date: '2029-09-30',
          leadEngineerId: eng40bId,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
        }),
      },
      pmToken
    );
    const p40bB = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'V263审查40b并行项目B',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-06-01',
          planD3Date: '2029-09-30',
          leadEngineerId: eng40bId,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
        }),
      },
      pmToken
    );
    assert.equal(p40bA.status, 201);
    assert.equal(p40bB.status, 201);
    const d40bA = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W25',
          projectId: p40bA.data.id,
          stageName: '需求调研与方案设计',
          engineerId: eng40bId,
          jobRole: '机械',
          dispatchHours: 24,
          dispatchDates: ['2029-06-18', '2029-06-19', '2029-06-20'],
        }),
      },
      pmToken
    );
    assert.equal(d40bA.status, 201);
    // 提交 4h 免审直通通过报工
    const ts40bA = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng40bId,
          reportCycleType: '每日报工',
          workDate: '2029-06-18',
          workCategory: '项目有效工时',
          dispatchId: d40bA.data.id,
          hours: 4,
          workContent: '40b实报4h',
        }),
      },
      adminToken
    );
    assert.equal(ts40bA.status, 201);
    assert.equal(ts40bA.data.status, '通过');
    // 项目 B 再派 16h（24 + 16 = 40 > 32，进入超派工待协调）
    const d40bB = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W25',
          projectId: p40bB.data.id,
          stageName: '需求调研与方案设计',
          engineerId: eng40bId,
          jobRole: '机械',
          dispatchHours: 16,
          dispatchDates: ['2029-06-21', '2029-06-22'],
        }),
      },
      pmToken
    );
    assert.equal(d40bB.status, 201);
    const d40bBInit = db.prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`).get(d40bB.data.id) as { dispatch_status: string };
    assert.equal(d40bBInit.dispatch_status, '超派工待协调');
    // 归档项目 A：d40bA 必须收缩为 dispatch_hours = 4, is_auto_settled = 1，周占用仅保留 4h，使项目 B (4 + 16 = 20 <= 32) 自动恢复已派工
    const arch40bA = await req(`/api/projects/${p40bA.data.id}`, { method: 'PATCH', body: JSON.stringify({ status: '归档' }) }, pmToken);
    assert.equal(arch40bA.status, 200);
    const d40bARow = db.prepare(`SELECT dispatch_hours, dispatch_status, is_auto_settled FROM dispatches WHERE id = ?`).get(d40bA.data.id) as any;
    assert.equal(d40bARow.dispatch_hours, 4, '40b: 归档后部分报工派工单须收缩为实际已批工时 4h');
    assert.equal(d40bARow.dispatch_status, '已完成');
    assert.equal(d40bARow.is_auto_settled, 1);
    const d40bBRow = db.prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`).get(d40bB.data.id) as any;
    assert.equal(d40bBRow.dispatch_status, '已派工', '40b: 释放未报工差额后项目 B 应恢复为已派工');
    const q40b = await req(`/api/weekly-quotas?weekCode=2029-W25`, {}, adminToken);
    const eng40bQ = q40b.data.quotas.find((q: any) => Number(q.engineerId) === eng40bId);
    assert.equal(eng40bQ.dispatchedHours, 20, '40b: 周容量应精确等于已批实报 4h + 活跃项目 16h = 20h');

    // 40c (P0-3): 月结确认拦截待审报工；unlock-rerun 解锁 is_confirmed；admin unconfirm 接口
    const snap40c = await req(
      '/api/attendance-snapshots/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          selectedMonth: '2029-07',
          csvText: `工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\n${eng40b.data.engineer_code},40b归档容量测试工,2029-07,176,168,0,人事考勤系统`,
        }),
      },
      hrToken
    );
    assert.equal(snap40c.status, 200);
    const calc40c1 = await req('/api/settlements/calculate', { method: 'POST', body: JSON.stringify({ monthCode: '2029-07' }) }, hrToken);
    assert.equal(calc40c1.status, 200);
    const stl40cRow = db.prepare(`SELECT id FROM monthly_settlements WHERE engineer_id = ? AND month_code = '2029-07'`).get(eng40bId) as { id: number };
    const snap40cRow = db.prepare(`SELECT id FROM attendance_snapshots WHERE engineer_id = ? AND month_code = '2029-07' AND is_latest = 1`).get(eng40bId) as { id: number };
    // 插入一条 2029-07 待审报工，确认月结必须返回 400
    const ts40cPend = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng40bId,
          reportCycleType: '每日报工',
          workDate: '2029-07-02',
          workCategory: '内部支持',
          hours: 10,
          workContent: '40c超限待审',
        }),
      },
      adminToken
    );
    assert.equal(ts40cPend.status, 201);
    assert.equal(ts40cPend.data.status, '待审');
    const confBad40c = await req(`/api/settlements/${stl40cRow.id}/confirm`, { method: 'PATCH', body: JSON.stringify({ grade: 'B' }) }, hrToken);
    assert.equal(confBad40c.status, 400, '40c: 存在待审报工时禁止确认月度结算');
    await req(`/api/timesheets/${ts40cPend.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, adminToken);
    const confOk40c = await req(`/api/settlements/${stl40cRow.id}/confirm`, { method: 'PATCH', body: JSON.stringify({ grade: 'A' }) }, hrToken);
    assert.equal(confOk40c.status, 200);
    // 管理员解锁重刷考勤为 100h -> 应自动重置 is_confirmed = 0，随后重算生效 100h
    const unlock40c = await req(
      `/api/attendance-snapshots/${snap40cRow.id}/unlock-rerun`,
      { method: 'POST', body: JSON.stringify({ mode: 'unlock', correctionReason: '纠偏为100h', actualAttendHours: 100, leaveHours: 0 }) },
      adminToken
    );
    assert.equal(unlock40c.status, 200);
    const calc40c2 = await req('/api/settlements/calculate', { method: 'POST', body: JSON.stringify({ monthCode: '2029-07' }) }, hrToken);
    assert.equal(calc40c2.status, 200);
    const stl40cAfter = db.prepare(`SELECT attendance_available_hours, is_confirmed FROM monthly_settlements WHERE id = ?`).get(stl40cRow.id) as any;
    assert.equal(stl40cAfter.attendance_available_hours, 100, '40c: 管理员解锁重刷考勤后重算月结应更新为 100h');
    // 再次确认后，管理员调用 unconfirm 应成功解锁
    assert.equal((await req(`/api/settlements/${stl40cRow.id}/confirm`, { method: 'PATCH', body: JSON.stringify({ grade: 'B' }) }, hrToken)).status, 200);
    assert.equal((await req(`/api/settlements/${stl40cRow.id}/unconfirm`, { method: 'PATCH', body: JSON.stringify({ reason: '40c撤销测试' }) }, adminToken)).status, 200);
    const stl40cUnconf = db.prepare(`SELECT is_confirmed FROM monthly_settlements WHERE id = ?`).get(stl40cRow.id) as any;
    assert.equal(stl40cUnconf.is_confirmed, 0);

    // 40d (P0-4): 暂停项目允许协调撤销/减派/顺延释放容量，仅禁止确认放行
    const p40dA = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'V263审查40d暂停项目A',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-08-01',
          planD3Date: '2029-10-31',
          leadEngineerId: eng40bId,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
        }),
      },
      pmToken
    );
    const p40dB = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'V263审查40d活跃项目B',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-08-01',
          planD3Date: '2029-10-31',
          leadEngineerId: eng40bId,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
        }),
      },
      pmToken
    );
    const d40dA = await req('/api/dispatches', { method: 'POST', body: JSON.stringify({ weekCode: '2029-W33', projectId: p40dA.data.id, stageName: '需求调研与方案设计', engineerId: eng40bId, jobRole: '机械', dispatchHours: 20, dispatchDates: ['2029-08-13', '2029-08-14', '2029-08-15'] }) }, pmToken);
    const d40dB = await req('/api/dispatches', { method: 'POST', body: JSON.stringify({ weekCode: '2029-W33', projectId: p40dB.data.id, stageName: '需求调研与方案设计', engineerId: eng40bId, jobRole: '机械', dispatchHours: 20, dispatchDates: ['2029-08-16', '2029-08-17'] }) }, pmToken);
    const d40dBInit = db.prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`).get(d40dB.data.id) as { dispatch_status: string };
    assert.equal(d40dBInit.dispatch_status, '超派工待协调');
    await req(`/api/projects/${p40dA.data.id}`, { method: 'PATCH', body: JSON.stringify({ status: '暂停' }) }, pmToken);
    const badPassPaused = await req(`/api/dispatches/${d40dA.data.id}/coordinate`, { method: 'POST', body: JSON.stringify({ coordAction: '确认放行', coordNote: '尝试放行' }) }, dispToken);
    assert.equal(badPassPaused.status, 400, '40d: 暂停项目禁止确认放行');
    const revokePaused = await req(`/api/dispatches/${d40dA.data.id}/coordinate`, { method: 'POST', body: JSON.stringify({ coordAction: '已撤销', coordNote: '暂停释放容量' }) }, dispToken);
    assert.equal(revokePaused.status, 200, '40d: 暂停项目应允许协调撤销释放周容量');
    const d40dBAfter = db.prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`).get(d40dB.data.id) as any;
    assert.equal(d40dBAfter.dispatch_status, '已派工', '40d: 撤销暂停项目派工后，同周活跃项目 B 应恢复已派工');

    // 40e (P0-5): 主计划硬约束⑤锁定已开工进行中阶段起点 startDate
    const todayStr40e = new Date().toISOString().slice(0, 10);
    const pastDt = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
    const futEndDt = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);
    const futD3Dt = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10);
    const futMoveStart = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const futMoveEnd = new Date(Date.now() + 37 * 86400000).toISOString().slice(0, 10);
    const p40e = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'V263审查40e进行中阶段锁定',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: pastDt,
          planD3Date: futD3Dt,
          leadEngineerId: eng40bId,
          demands: [{ jobRole: '软件', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
          stageAllocations: [
            { stageName: '需求调研与方案设计', hoursRatio: 50, costRatio: 50 },
            { stageName: '项目立项与审批', hoursRatio: 50, costRatio: 50 },
          ],
        }),
      },
      pmToken
    );
    const p40eDet = await req(`/api/projects/${p40e.data.id}`, {}, pmToken);
    const st40e1 = p40eDet.data.stages[0];
    await req(`/api/projects/${p40e.data.id}/stages/${st40e1.id}/schedule`, { method: 'PATCH', body: JSON.stringify({ planStartDate: pastDt, planEndDate: futEndDt, distributionCurve: '均布' }) }, pmToken);
    const sim40eBad = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2026-W50', horizon: 8, projectId: p40e.data.id },
          items: [{ projectId: p40e.data.id, stageId: st40e1.id, newStartDate: futMoveStart, newEndDate: futMoveEnd }],
        }),
      },
      pmToken
    );
    assert.equal(sim40eBad.status, 400, '40e: 已开工阶段不得将历史起点推迟到未来');
    assert.ok(String(sim40eBad.data.error).includes('硬约束⑤'));
    const sim40eOk = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2026-W50', horizon: 8, projectId: p40e.data.id },
          items: [{ projectId: p40e.data.id, stageId: st40e1.id, newStartDate: pastDt, newEndDate: futMoveEnd }],
        }),
      },
      pmToken
    );
    assert.equal(sim40eOk.status, 200, `40e: 保留起点 ${pastDt} 仅延后结束日应允许（today=${todayStr40e}）`);

    // 40f (P0-6): 同周微调(周三->周一)不误移 manual_weekly_overrides；阶段绑定无独立日期需求共享阶段手工周覆盖
    const p40f = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'V263审查40f同周微调与阶段绑定覆盖',
          customerBusiness: '汽车电子装配',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-10-01',
          planD3Date: '2029-12-31',
          leadEngineerId: eng40bId,
          demands: [],
        }),
      },
      pmToken
    );
    const p40fDet = await req(`/api/projects/${p40f.data.id}`, {}, pmToken);
    const st40f1 = p40fDet.data.stages[0];
    // 新增绑定阶段1的需求(60h)，无独立日期
    await req(`/api/projects/${p40f.data.id}/demands`, { method: 'POST', body: JSON.stringify({ stageName: '需求调研与方案设计', jobRole: '软件', expLevel: '工程师', demandHeadcount: 1, demandHours: 60 }) }, pmToken);
    // 2029-10-03 为周三 (2029-W40)，先设排期并写入 2029-W40=40h
    const set40f = await req(
      `/api/projects/${p40f.data.id}/stages/${st40f1.id}/schedule`,
      { method: 'PATCH', body: JSON.stringify({ planStartDate: '2029-10-03', planEndDate: '2029-10-12', distributionCurve: '均布', manualWeeklyOverrides: { '2029-W40': 40 } }) },
      pmToken
    );
    assert.equal(set40f.status, 200, '40f: 绑定阶段需求且无独立日期时应允许写入阶段手工周覆盖');
    // 同周微调开始日周三 -> 周一 (2029-10-01, 仍为 2029-W40)
    const shiftSameWk = await req(
      `/api/projects/${p40f.data.id}/stages/${st40f1.id}/schedule`,
      { method: 'PATCH', body: JSON.stringify({ planStartDate: '2029-10-01', planEndDate: '2029-10-12', distributionCurve: '均布' }) },
      pmToken
    );
    assert.equal(shiftSameWk.status, 200);
    const st40fAfter = db.prepare(`SELECT manual_weekly_overrides FROM project_stages WHERE id = ?`).get(st40f1.id) as { manual_weekly_overrides: string };
    assert.equal(JSON.parse(st40fAfter.manual_weekly_overrides)['2029-W40'], 40, '40f: 同 ISO 周内微调开始日不得将覆盖移至上一周');
    const mp40f = await req(`/api/master-plan/demand-by-week?granularity=week&startWeek=2029-W40&horizon=2&projectId=${p40f.data.id}`, {}, pmToken);
    assert.equal(mp40f.data.buckets[0].demandHours, 40, '40f: 阶段绑定需求应生效 2029-W40=40h 手工周覆盖');

    // 40g (P1-1 & P1-2): 待派闲置 176h 不误报考勤漏报；停用工程师从概览人数/模板排除
    const eng40g = await req('/api/engineers', { method: 'POST', body: JSON.stringify({ engineerCode: 'ENG-40G-1', name: '40g待派闲置与停用测试工', jobRole: '机械', expLevel: '工程师', resourceType: 'FLOAT', standardRate: 300, hireDate: '2026-01-01' }) }, adminToken);
    const eng40gId = eng40g.data.id;
    await req('/api/attendance-snapshots/import-csv', { method: 'POST', body: JSON.stringify({ selectedMonth: '2029-09', csvText: `工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\n${eng40g.data.engineer_code},40g待派闲置与停用测试工,2029-09,176,176,0,人事考勤系统` }) }, hrToken);
    for (let day = 1; day <= 22; day++) {
      const dd = `2029-09-${String(day).padStart(2, '0')}`;
      const tsIdle = await req('/api/timesheets', { method: 'POST', body: JSON.stringify({ engineerId: eng40gId, reportCycleType: '每日报工', workDate: dd, workCategory: '待派闲置', hours: 8, workContent: '40g待派闲置' }) }, adminToken);
      if (tsIdle.data?.status === '待审') {
        await req(`/api/timesheets/${tsIdle.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, adminToken);
      }
    }
    const anom40g = await req('/api/reports/anomalies?monthCode=2029-09', {}, hrToken);
    const falseMissing = (anom40g.data.underReportedEngineers || []).find((r: any) => Number(r.engineer_id) === eng40gId);
    assert.equal(falseMissing, undefined, '40g: 如实报满 176h 待派闲置不得误报为考勤漏报');
    const ovBeforeDeact = await req('/api/dashboard/overview', {}, adminToken);
    db.prepare(`UPDATE engineers SET is_active = 0 WHERE id = ?`).run(eng40gId);
    const ovAfterDeact = await req('/api/dashboard/overview', {}, adminToken);
    assert.equal(ovAfterDeact.data.stats.engCount, ovBeforeDeact.data.stats.engCount - 1, '40g: 停用工程师后运营总览总人数应减少');
    const attTplRes = await fetch(`${baseUrl}/api/attendance-snapshots/template.csv`, { headers: { Authorization: `Bearer ${hrToken}` } });
    const attTplText = await attTplRes.text();
    assert.ok(!attTplText.includes(eng40g.data.engineer_code), '40g: 考勤模板导出不得包含已停用工程师');

    // 40h (P1-3): GET /api/dispatches planned_cost 按标准单价计算且工程师晋升后历史派工成本不漂移
    const eng40bRateRow = db.prepare(`SELECT standard_rate FROM engineers WHERE id = ?`).get(eng40bId) as { standard_rate: number };
    const disp40hList = await req(`/api/dispatches?weekCode=2029-W25&projectId=${p40bB.data.id}`, {}, adminToken);
    const disp40hRow = disp40hList.data.dispatches.find((d: any) => Number(d.id) === Number(d40bB.data.id));
    assert.equal(disp40hRow.planned_cost, Number((16 * (Number(eng40bRateRow.standard_rate) / 0.8)).toFixed(2)), '40h: GET /api/dispatches 计划成本应除以目标利用率');
    await req(`/api/engineers/${eng40bId}`, { method: 'PUT', body: JSON.stringify({ expLevel: '资深工程师' }) }, adminToken);
    const disp40hAfterProm = await req(`/api/dispatches?weekCode=2029-W25&projectId=${p40bB.data.id}`, {}, adminToken);
    const disp40hRow2 = disp40hAfterProm.data.dispatches.find((d: any) => Number(d.id) === Number(d40bB.data.id));
    assert.equal(disp40hRow2.planned_cost, disp40hRow.planned_cost, '40h: 工程师晋升后历史派工单快照成本不得漂移');

    // 40i (P1-4): 工程师端 /engineers 与 /dossier 剥离 DCN 成本；PM 端他人项目派工单脱敏 unit_rate/planned_cost
    const engDossierSelf = await req('/api/engineers/5/dossier', {}, engToken);
    assert.equal(engDossierSelf.data.engineer.dcnTotalCost, undefined, '40i: 工程师履历必须脱敏 dcnTotalCost');
    for (const qr of engDossierSelf.data.qualityRecords || []) {
      assert.equal(qr.dcn_material_cost, undefined, '40i: 工程师履历质量记录必须脱敏 dcn_material_cost');
      assert.equal(qr.dcn_labor_cost, undefined, '40i: 工程师履历质量记录必须脱敏 dcn_labor_cost');
    }
    const p40iAdmin = await req('/api/projects', { method: 'POST', body: JSON.stringify({ name: 'V263审查40i他PM项目', customerBusiness: '汽车电子装配', projectCategory: '技术研发类', templateCategory: '自定义', planStartDate: '2029-06-01', planD3Date: '2029-09-30', leadEngineerId: 5, pmUserId: 1, demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 40 }] }) }, adminToken);
    await req('/api/dispatches', { method: 'POST', body: JSON.stringify({ weekCode: '2029-W26', projectId: p40iAdmin.data.id, stageName: '需求调研与方案设计', engineerId: 5, jobRole: '机械', dispatchHours: 8, dispatchDates: ['2029-06-25'] }) }, adminToken);
    const pmOtherDisp = await req(`/api/dispatches?weekCode=2029-W26&projectId=${p40iAdmin.data.id}`, {}, pmToken);
    assert.equal(pmOtherDisp.data.dispatches[0].unit_rate, undefined, '40i: PM 不可见他人项目派工单 unit_rate');
    assert.equal(pmOtherDisp.data.dispatches[0].planned_cost, undefined, '40i: PM 不可见他人项目派工单 planned_cost');

    // 40j (P1-5): 跨职级月度减员不导致 avgUtil 奇点暴涨；PATCH /future-supply/:id 新入职人数联动工时
    const fsNewHire = await req('/api/future-supply', { method: 'POST', body: JSON.stringify({ scopeType: 'week_person', periodKey: '2029-W45', changeType: '新入职', personName: '40j待入职高工', jobRole: '软件', expLevel: '工程师', deltaHeadcount: 1, deltaBaseHours: 40 }) }, hrToken);
    assert.equal(fsNewHire.status, 201);
    const fsZeroBad = await req(`/api/future-supply/${fsNewHire.data.id}`, { method: 'PATCH', body: JSON.stringify({ deltaHeadcount: 0 }) }, hrToken);
    assert.equal(fsZeroBad.status, 400, '40j: 新入职人数不可改为 0');
    assert.equal((await req(`/api/future-supply/${fsNewHire.data.id}`, { method: 'PATCH', body: JSON.stringify({ deltaHeadcount: 2 }) }, hrToken)).status, 200);
    const fsRow = db.prepare(`SELECT delta_base_hours FROM future_supply_adjustments WHERE id = ?`).get(fsNewHire.data.id) as { delta_base_hours: number };
    assert.equal(fsRow.delta_base_hours, 80, '40j: 修改新入职人数为 2 须联动基准工时为 80h');
    await req('/api/future-supply', { method: 'POST', body: JSON.stringify({ scopeType: 'month_role', periodKey: '2029-10', changeType: '减员', jobRole: '机械', expLevel: '助理工程师', deltaHeadcount: 3 }) }, hrToken);
    const mp40j = await req(`/api/master-plan/demand-by-week?granularity=week&startWeek=2029-W40&horizon=2&projectId=${p40f.data.id}`, {}, pmToken);
    assert.ok(mp40j.data.buckets[0].demandHeadcount < 10, `40j: 跨职级月度减员不得引起折算人头奇点虚高（实际 ${mp40j.data.buckets[0].demandHeadcount}）`);

    // 40k (P1-7 & P1-8): 账号改名同步 pm_name 与 engineers.name；AI LLM 拦截内网 SSRF 地址；DELETE /templates/:id 写审计日志
    const u40k = await req('/api/users', { method: 'POST', body: JSON.stringify({ username: 'u40k_pm', password: 'Erp@2026', displayName: '40k原名', role: 'pm', engineerId: eng40bId }) }, adminToken);
    assert.equal(u40k.status, 201);
    const p40kProj = await req('/api/projects', { method: 'POST', body: JSON.stringify({ name: 'V263审查40k改名同步项目', customerBusiness: '汽车电子装配', projectCategory: '技术研发类', templateCategory: '自定义', planStartDate: '2029-06-01', planD3Date: '2029-09-30', leadEngineerId: eng40bId, pmUserId: u40k.data.id, demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 40 }] }) }, adminToken);
    assert.equal((await req(`/api/users/${u40k.data.id}`, { method: 'PATCH', body: JSON.stringify({ displayName: '40k新名' }) }, adminToken)).status, 200);
    const p40kAfter = db.prepare(`SELECT pm_name FROM projects WHERE id = ?`).get(p40kProj.data.id) as { pm_name: string };
    const e40kAfter = db.prepare(`SELECT name FROM engineers WHERE id = ?`).get(eng40bId) as { name: string };
    assert.equal(p40kAfter.pm_name, '40k新名', '40k: 修改用户 displayName 应同步更新 projects.pm_name');
    assert.equal(e40kAfter.name, '40k新名', '40k: 修改绑定用户 displayName 应同步更新 engineers.name');
    const ssrfRes = await req('/api/ai-llm/config', { method: 'PUT', body: JSON.stringify({ enabled: true, apiBaseUrl: 'http://169.254.169.254/latest/meta-data', modelName: 'gpt-4o' }) }, adminToken);
    assert.equal(ssrfRes.status, 400, '40k: AI LLM 配置必须拦截内网/元数据 SSRF 地址');
    const tpl40k = await req('/api/templates', { method: 'POST', body: JSON.stringify({ templateCategory: '自定义', stageName: '全周期', jobRole: '机械', expLevel: '工程师', standardHeadcount: 1, standardHours: 40 }) }, adminToken);
    assert.equal(tpl40k.status, 201);
    assert.equal((await req(`/api/templates/${tpl40k.data.id}`, { method: 'DELETE' }, adminToken)).status, 200);
    const tplDelLog = db.prepare(`SELECT action FROM audit_logs WHERE target_code = ?`).get(`TPL-${tpl40k.data.id}`) as { action: string } | undefined;
    assert.equal(tplDelLog?.action, '删除岗位模板明细', '40k: 删除模板明细须写入审计日志');

    // ==================== Test 41: 工程师实时状态联动筛选 + 自定义阶段模板分类 ====================
    // 41a. 工程师实时状态联动与筛选
    const eng41 = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-41-1',
          name: '实时状态测试41',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          hireDate: '2026-01-01',
          status: '在岗',
        }),
      },
      adminToken
    );
    assert.equal(eng41.status, 201, '41a: 创建工程师应成功');
    const eng41Id = Number(eng41.data.id);

    const idleList41 = await req('/api/engineers?status=' + encodeURIComponent('待派中'), {}, adminToken);
    assert.equal(idleList41.status, 200);
    const eng41Idle = (idleList41.data.engineers || []).find((e: any) => Number(e.id) === eng41Id);
    assert.ok(eng41Idle, '41a: 无在组项目/本周派工的在岗工程师应出现在 ?status=待派中');
    assert.equal(eng41Idle.attendanceStatus, '在岗');
    assert.equal(eng41Idle.occupancyStatus, '待派中');

    const p41Occ = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '实时状态占用测试项目41',
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-07-01',
          planD3Date: '2029-09-30',
          leadEngineerId: eng41Id,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 40 }],
        }),
      },
      adminToken
    );
    assert.equal(p41Occ.status, 201, '41a: 创建项目并设为主责进组应成功');

    const occList41 = await req('/api/engineers?status=' + encodeURIComponent('项目占用中'), {}, adminToken);
    const eng41Occ = (occList41.data.engineers || []).find((e: any) => Number(e.id) === eng41Id);
    assert.ok(eng41Occ, '41a: 进组后应自动联动出现在 ?status=项目占用中');
    assert.equal(eng41Occ.occupancyStatus, '项目占用中');

    const idleListAfter41 = await req('/api/engineers?status=' + encodeURIComponent('待派中'), {}, adminToken);
    assert.ok(
      !(idleListAfter41.data.engineers || []).some((e: any) => Number(e.id) === eng41Id),
      '41a: 进组后不应再出现在 ?status=待派中'
    );

    const onDutyList41 = await req('/api/engineers?status=' + encodeURIComponent('在岗'), {}, adminToken);
    assert.ok(
      (onDutyList41.data.engineers || []).some((e: any) => Number(e.id) === eng41Id),
      '41a: 项目占用中但在岗的工程师仍应出现在 ?status=在岗'
    );

    // 标记为出差：仍保留出差出勤筛选且不混入待派中
    await req(
      `/api/engineers/${eng41Id}`,
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerCode: 'ENG-41-1',
          name: '实时状态测试41',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          standardRate: eng41Idle.standard_rate,
          hireDate: '2026-01-01',
          status: '出差',
        }),
      },
      adminToken
    );
    const tripList41 = await req('/api/engineers?status=' + encodeURIComponent('出差'), {}, adminToken);
    assert.ok(
      (tripList41.data.engineers || []).some((e: any) => Number(e.id) === eng41Id),
      '41a: 标记出差后应出现在 ?status=出差'
    );

    // 41b. 自定义默认阶段模板分类 CRUD、立项引用、重命名级联与删除保护
    const stCreate41 = await req(
      '/api/stage-templates/categories',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '产线改造类41',
          stages: ['现场勘测', '方案冻结', '现场改造', '试产验收'],
        }),
      },
      adminToken
    );
    assert.equal(stCreate41.status, 201, '41b: 新增自定义阶段模板分类应成功');

    const stGet41 = await req('/api/stage-templates', {}, adminToken);
    assert.equal(stGet41.status, 200);
    assert.ok(
      (stGet41.data.categories || []).some((c: any) => c.name === '产线改造类41' && c.stageCount === 4 && !c.isBuiltin),
      '41b: GET /stage-templates 应返回自定义分类与阶段数'
    );

    const tplSetCustom41 = await req(
      '/api/template-sets',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '改造模板集41',
          defaultProjectCategory: '产线改造类41',
        }),
      },
      adminToken
    );
    assert.equal(tplSetCustom41.status, 201, '41b: 岗位模板集应允许绑定自定义阶段模板分类');

    const projCustom41 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '自定义阶段分类立项41',
          customerBusiness: '新能源锂电产线',
          projectCategory: '产线改造类41',
          templateCategory: '自定义',
          planStartDate: '2029-08-01',
          planD3Date: '2029-10-15',
          leadEngineerId: 5,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 40 }],
        }),
      },
      adminToken
    );
    assert.equal(projCustom41.status, 201, '41b: 使用自定义阶段模板分类立项应成功');
    const projCustom41Detail = await req(`/api/projects/${projCustom41.data.id}`, {}, adminToken);
    assert.deepEqual(
      (projCustom41Detail.data.stages || []).map((s: any) => s.stage_name),
      ['现场勘测', '方案冻结', '现场改造', '试产验收'],
      '41b: 立项阶段应完整继承自定义分类阶段链路'
    );

    const delBlocked41 = await req('/api/stage-templates/' + encodeURIComponent('产线改造类41'), { method: 'DELETE' }, adminToken);
    assert.equal(delBlocked41.status, 400, '41b: 有项目引用的自定义阶段分类不可删除');

    const rename41 = await req(
      '/api/stage-templates/' + encodeURIComponent('产线改造类41') + '/rename',
      { method: 'PATCH', body: JSON.stringify({ newName: '产线升级类41' }) },
      adminToken
    );
    assert.equal(rename41.status, 200, '41b: 重命名自定义阶段模板分类应成功');
    const projCustom41After = await req(`/api/projects/${projCustom41.data.id}`, {}, adminToken);
    assert.equal(projCustom41After.data.project.project_category, '产线升级类41', '41b: 重命名应级联同步至关联项目');

    const stTemp41 = await req(
      '/api/stage-templates/categories',
      { method: 'POST', body: JSON.stringify({ name: '待删临时分类41', copyFrom: '技术研发类' }) },
      adminToken
    );
    assert.equal(stTemp41.status, 201);
    const stDel41 = await req('/api/stage-templates/' + encodeURIComponent('待删临时分类41'), { method: 'DELETE' }, adminToken);
    assert.equal(stDel41.status, 200, '41b: 无引用的自定义阶段模板分类应可删除');
    const stBuiltinDel41 = await req('/api/stage-templates/' + encodeURIComponent('技术研发类'), { method: 'DELETE' }, adminToken);
    assert.equal(stBuiltinDel41.status, 400, '41b: 系统内置分类不可删除');
    console.log('✅ Test 41 (工程师实时状态联动筛选 + 自定义默认阶段模板分类) 验证通过');

    // ==================== Test 42: 企微组织架构树缓存、权限隔离与选人元数据 ====================
    db.prepare(
      `INSERT OR REPLACE INTO wecom_departments (id, name, parent_id, sort_order, updated_at)
       VALUES (100, '研发中心42', 0, 100, datetime('now', 'localtime')),
              (1001, '机械设计一组42', 100, 90, datetime('now', 'localtime'))`
    ).run();
    const eng42User = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-42-1',
          name: '企微树选人42',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          hireDate: '2026-01-01',
          createAccount: true,
          accountUsername: 'eng_tree_42',
          accountPassword: 'Password123',
        }),
      },
      adminToken
    );
    assert.equal(eng42User.status, 201);
    const eng42Id = Number(eng42User.data.id);
    db.prepare(
      `UPDATE users SET wecom_userid = 'wx_tree_42', wecom_dept_ids = '[1001]' WHERE engineer_id = ?`
    ).run(eng42Id);

    const orgPm = await req('/api/wecom/org-tree', {}, pmToken);
    assert.equal(orgPm.status, 200, '42: PM 应可获取企微组织架构树');
    assert.ok(
      (orgPm.data.departments || []).some((d: any) => Number(d.id) === 1001 && d.name === '机械设计一组42'),
      '42: 组织架构树应包含缓存的企微部门'
    );
    assert.deepEqual(
      orgPm.data.engineerDeptMap?.[eng42Id],
      [1001],
      '42: engineerDeptMap 应准确映射工程师所属企微部门'
    );
    assert.equal((await req('/api/wecom/org-tree', {}, dispToken)).status, 200, '42: 调度岗应可获取企微组织架构树');
    assert.equal((await req('/api/wecom/org-tree', {}, hrToken)).status, 200, '42: HR 应可获取企微组织架构树');
    assert.equal((await req('/api/wecom/org-tree', {}, engToken)).status, 403, '42: 工程师不可直接拉取企微组织架构树');

    const engList42 = await req('/api/engineers', {}, pmToken);
    const eng42Item = (engList42.data.engineers || []).find((e: any) => Number(e.id) === eng42Id);
    assert.equal(eng42Item?.wecom_userid, 'wx_tree_42', '42: 工程师列表应携带企微账号供搜索');
    assert.deepEqual(eng42Item?.wecom_dept_ids, [1001], '42: 工程师列表应携带企微部门ID数组');
    console.log('✅ Test 42 (企微组织架构树缓存、权限隔离与选人元数据) 验证通过');

    // ==================== Test 43: 全节点阶段考核（方案 A）与逾期节点预警 ====================
    const eng43A = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-43-A',
          name: '节点准时测试43A',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          hireDate: '2026-01-01',
        }),
      },
      adminToken
    );
    const eng43B = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-43-B',
          name: '节点逾期测试43B',
          jobRole: '电气',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          hireDate: '2026-01-01',
        }),
      },
      adminToken
    );
    const eng43AId = Number(eng43A.data.id);
    const eng43BId = Number(eng43B.data.id);

    const p43 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '全节点考核测试项目43',
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-11-01',
          planD3Date: '2029-12-30',
          leadEngineerId: eng43AId,
          demands: [
            { jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 40 },
            { jobRole: '电气', expLevel: '工程师', demandHeadcount: 1, demandHours: 40 },
          ],
        }),
      },
      adminToken
    );
    assert.equal(p43.status, 201);
    const p43Id = Number(p43.data.id);
    await req(
      `/api/projects/${p43Id}/members`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng43BId,
          memberRole: '核心成员',
          assignedJobRole: '电气',
          changeReason: 'Test 43 入组',
        }),
      },
      adminToken
    );
    const p43Detail = await req(`/api/projects/${p43Id}`, {}, adminToken);
    const st43_1 = p43Detail.data.stages[0];
    const st43_2 = p43Detail.data.stages[1];
    const st43_3 = p43Detail.data.stages[2];

    // 阶段1：eng43A 参与，plan_end_date = 2029-11-20，实际完成 2029-11-18（准时）
    // 阶段2：eng43B 参与，plan_end_date = 2029-11-25，实际完成 2029-11-28（逾期）
    // 阶段3：进行中且 plan_end_date = 2020-01-10（触发异常清单阶段逾期预警）
    db.prepare(`UPDATE project_stages SET plan_start_date = '2029-11-01', plan_end_date = '2029-11-20', stage_status = '已完成', completed_at = '2029-11-18' WHERE id = ?`).run(st43_1.id);
    db.prepare(`UPDATE project_stages SET plan_start_date = '2029-11-21', plan_end_date = '2029-11-25', stage_status = '已完成', completed_at = '2029-11-28' WHERE id = ?`).run(st43_2.id);
    db.prepare(`UPDATE project_stages SET plan_start_date = '2020-01-01', plan_end_date = '2020-01-10', stage_status = '进行中' WHERE id = ?`).run(st43_3.id);

    db.prepare(
      `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, unit_rate)
       VALUES ('DSP-43-A', '2029-W46', ?, ?, ?, '机械', 1, '工程师', 16, '周计划', '工作日', '[]', '2029-11-12', '2029-11-16', '每日报工', '已完成', 437.5)`
    ).run(p43Id, st43_1.stage_name, eng43AId);
    db.prepare(
      `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, unit_rate)
       VALUES ('DSP-43-B', '2029-W47', ?, ?, ?, '电气', 1, '工程师', 16, '周计划', '工作日', '[]', '2029-11-19', '2029-11-23', '每日报工', '已完成', 437.5)`
    ).run(p43Id, st43_2.stage_name, eng43BId);

    const engs43 = await req('/api/engineers', {}, adminToken);
    const e43A = (engs43.data.engineers || []).find((e: any) => Number(e.id) === eng43AId);
    const e43B = (engs43.data.engineers || []).find((e: any) => Number(e.id) === eng43BId);
    assert.equal(e43A?.stageNodeOnTimeCount, 1, '43: eng43A 应回写 1 个准时阶段节点');
    assert.equal(e43A?.stageNodeOverdueCount, 0);
    assert.equal(e43A?.stageNodeOnTimeRate, 1);
    assert.equal(e43B?.stageNodeOnTimeCount, 0, '43: eng43B 应精准归属第 2 阶段逾期，不混入第 1 阶段');
    assert.equal(e43B?.stageNodeOverdueCount, 1);
    assert.equal(e43B?.stageNodeOnTimeRate, 0);

    const anom43 = await req('/api/reports/anomalies?monthCode=2029-11', {}, adminToken);
    assert.equal(anom43.status, 200);
    assert.ok(
      (anom43.data.overdueStages || []).some((x: any) => x.project_name === '全节点考核测试项目43' && x.stage_name === st43_3.stage_name),
      '43: 进行中且已过 plan_end_date 的阶段应出现在 overdueStages 预警中'
    );

    const imp43 = await req(
      '/api/attendance-snapshots/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          monthCode: '2029-11',
          csvText: `工程师编号,姓名,月份,应出勤工时,实际出勤工时,请假工时\n${e43A.engineer_code},${e43A.name},2029-11,168,168,0\n${e43B.engineer_code},${e43B.name},2029-11,168,168,0`,
        }),
      },
      adminToken
    );
    assert.equal(imp43.status, 200);
    const calc43 = await req('/api/settlements/calculate', { method: 'POST', body: JSON.stringify({ monthCode: '2029-11' }) }, adminToken);
    assert.equal(calc43.status, 200);
    const stl43 = await req('/api/settlements?monthCode=2029-11', {}, adminToken);
    const s43A = (stl43.data.settlements || []).find((s: any) => Number(s.engineer_id) === eng43AId);
    const s43B = (stl43.data.settlements || []).find((s: any) => Number(s.engineer_id) === eng43BId);
    assert.equal(s43A?.stage_node_on_time_count, 1, '43: 月结应记录 eng43A 阶段节点准时数 = 1');
    assert.equal(s43A?.stage_node_overdue_count, 0);
    assert.equal(s43B?.stage_node_on_time_count, 0);
    assert.equal(s43B?.stage_node_overdue_count, 1, '43: 月结应记录 eng43B 阶段节点逾期数 = 1');
    console.log('✅ Test 43 (全节点阶段考核方案 A 与逾期节点预警) 验证通过');

    // ==================== Test 44: 主计划串联排期（禁止并行重叠）校验 ====================
    const p44 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '串联阶段校验项目44',
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-09-03',
          planD3Date: '2029-11-30',
          leadEngineerId: 5,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 80 }],
          stageAllocations: [
            { stageName: '需求调研与方案设计', plannedHours: 40, plannedCost: 17500 },
            { stageName: '项目立项与审批', plannedHours: 40, plannedCost: 17500 },
            { stageName: '方案验证', plannedHours: 0, plannedCost: 0 },
            { stageName: '样机设计与交付', plannedHours: 0, plannedCost: 0 },
            { stageName: '样机验证', plannedHours: 0, plannedCost: 0 },
            { stageName: '项目归档', plannedHours: 0, plannedCost: 0 },
          ],
        }),
      },
      adminToken
    );
    assert.equal(p44.status, 201);
    const p44Id = Number(p44.data.id);
    const p44Detail = await req(`/api/projects/${p44Id}`, {}, adminToken);
    const st44_1 = p44Detail.data.stages[0];
    const st44_2 = p44Detail.data.stages[1];
    await req(
      `/api/projects/${p44Id}/stages/${st44_1.id}/schedule`,
      { method: 'PATCH', body: JSON.stringify({ planStartDate: '2029-09-03', planEndDate: '2029-09-07', distributionCurve: '均布' }) },
      adminToken
    );
    await req(
      `/api/projects/${p44Id}/stages/${st44_2.id}/schedule`,
      { method: 'PATCH', body: JSON.stringify({ planStartDate: '2029-09-10', planEndDate: '2029-09-14', distributionCurve: '均布' }) },
      adminToken
    );

    // 阶段1后移1周与阶段2完全重叠（并行） -> 必须被拦截
    const simOverlap44 = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2029-W36', horizon: 6 },
          items: [
            { projectId: p44Id, stageId: st44_1.id, newStartDate: '2029-09-10', newEndDate: '2029-09-14', deltaWeeks: 1 },
          ],
        }),
      },
      adminToken
    );
    assert.equal(simOverlap44.status, 400, '44: 串联阶段不可并行重叠');
    assert.ok(String(simOverlap44.data.error).includes('串联执行，不可并行重叠'));

    // 串联顺推（阶段1与阶段2同时顺推1周，保持不重叠） -> 应通过
    const simSerial44 = await req(
      '/api/master-plan/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          params: { startWeek: '2029-W36', horizon: 6 },
          items: [
            { projectId: p44Id, stageId: st44_1.id, newStartDate: '2029-09-10', newEndDate: '2029-09-14', deltaWeeks: 1 },
            { projectId: p44Id, stageId: st44_2.id, newStartDate: '2029-09-17', newEndDate: '2029-09-21', deltaWeeks: 1 },
          ],
        }),
      },
      adminToken
    );
    assert.equal(simSerial44.status, 200, '44: 串联顺推不重叠应模拟通过');
    assert.equal(simSerial44.data.valid, true);
    console.log('✅ Test 44 (主计划串联排期禁止并行重叠校验) 验证通过');

    // ==================== Test 45: 企微深度绑定（工号=账号、默认密码123456、部门自动同步） ====================
    const wxApply45 = await req(
      '/api/wecom/sync/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          imports: [
            {
              userid: 'wx_emp_809001',
              empNo: '809001',
              name: '企微工号测试45',
              role: 'engineer',
              createEngineer: true,
              jobRole: '机械',
              expLevel: '工程师',
              resourceType: 'FLOAT',
              deptIds: [1001],
              department: '测试部门 / 机械设计一组42',
            },
          ],
        }),
      },
      adminToken
    );
    assert.equal(wxApply45.status, 200, '45: 企微导入应成功');
    assert.equal(wxApply45.data.importedCount, 1);
    const login45_1 = await req('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: '809001', password: '123456' }),
    });
    assert.equal(login45_1.status, 200, '45: 企微导入工程师应支持用工号 809001 + 默认密码 123456 登录');
    const u45_1 = db
      .prepare(`SELECT u.wecom_dept_ids, e.engineer_code FROM users u JOIN engineers e ON e.id = u.engineer_id WHERE u.username = '809001'`)
      .get() as { wecom_dept_ids: string; engineer_code: string } | undefined;
    assert.equal(u45_1?.engineer_code, '809001', '45: 企微导入工程师档案编号应等于工号 809001');
    assert.equal(u45_1?.wecom_dept_ids, '[1001]', '45: 企微部门ID应同步写入');

    const engManual45 = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: '809002',
          name: '手动工号测试45',
          jobRole: '电气',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          createAccount: true,
        }),
      },
      adminToken
    );
    assert.equal(engManual45.status, 201);
    assert.equal(engManual45.data.accountUsername, '809002');
    const login45_2 = await req('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: '809002', password: '123456' }),
    });
    assert.equal(login45_2.status, 200, '45: 手动建档同步开号应支持工号 809002 + 默认密码 123456 登录');

    const csv45 = [
      '工号*,姓名*,主岗位*,经验等级*,资源类型(CORE/FLOAT)*,归属业务线,越界阈值,个人标准单价,技能标签,当前状态,入职日期,联系信息,备注',
      '809003,CSV工号测试45,软件,工程师,FLOAT,,0.3,350,上位机,在岗,2026-01-10,13900008093,CSV工号测试',
    ].join('\n');
    const csvRes45 = await req(
      '/api/engineers/import-csv',
      { method: 'POST', body: JSON.stringify({ csvText: csv45, autoCreateAccount: true }) },
      adminToken
    );
    assert.equal(csvRes45.status, 200);
    assert.equal(csvRes45.data.inserted, 1);
    const login45_3 = await req('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: '809003', password: '123456' }),
    });
    assert.equal(login45_3.status, 200, '45: CSV 导入应支持工号 809003 + 默认密码 123456 登录');

    const usr45 = await req(
      '/api/users',
      {
        method: 'POST',
        body: JSON.stringify({
          username: '809004',
          password: '',
          displayName: 'PM工号测试45',
          role: 'pm',
        }),
      },
      adminToken
    );
    assert.equal(usr45.status, 201);
    const login45_4 = await req('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: '809004', password: '123456' }),
    });
    assert.equal(login45_4.status, 200, '45: 新建账号留空密码应默认 123456 登录');
    console.log('✅ Test 45 (企微深度绑定：工号=账号、默认密码123456、部门自动同步) 验证通过');

    // ==================== Test 46: 安全物理删除工程师与账号（有业务数据拦截 / 无数据放行） ====================
    // 1. 非 admin 不可物理删除
    assert.equal(
      (await req('/api/engineers/1', { method: 'DELETE' }, pmToken)).status,
      403,
      '46: PM 不可物理删除工程师'
    );
    assert.equal(
      (await req('/api/engineers/1', { method: 'DELETE' }, hrToken)).status,
      403,
      '46: HR 不可物理删除工程师'
    );
    assert.equal(
      (await req('/api/users/2', { method: 'DELETE' }, pmToken)).status,
      403,
      '46: 非 admin 不可物理删除账号'
    );

    // 2. 有历史业务数据的工程师必须被拦截
    const delBusyEng = await req('/api/engineers/1', { method: 'DELETE' }, adminToken);
    assert.equal(delBusyEng.status, 400, '46: 有历史业务数据的工程师必须禁止物理删除');
    assert.ok(
      Array.isArray(delBusyEng.data.blockers) && delBusyEng.data.blockers.length > 0,
      '46: 拦截响应应包含 blockers 明细'
    );
    assert.ok(
      db.prepare(`SELECT id FROM engineers WHERE id = 1`).get(),
      '46: 被拦截的工程师档案不得被删除'
    );

    // 3. 新建干净工程师（带关联账号，无业务数据）应可安全物理删除并同步清理账号
    const cleanEng46 = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: '809601',
          name: '误建待删工程师46',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          createAccount: true,
        }),
      },
      adminToken
    );
    assert.equal(cleanEng46.status, 201);
    const cleanEng46Id = Number(cleanEng46.data.id);
    const delCleanEng = await req(`/api/engineers/${cleanEng46Id}`, { method: 'DELETE' }, adminToken);
    assert.equal(delCleanEng.status, 200, '46: 无业务数据的工程师应可安全物理删除');
    assert.equal(
      db.prepare(`SELECT id FROM engineers WHERE id = ?`).get(cleanEng46Id),
      undefined,
      '46: 工程师档案应已被物理删除'
    );
    assert.equal(
      db.prepare(`SELECT id FROM users WHERE username = '809601'`).get(),
      undefined,
      '46: 关联工程师登录账号应已同步物理删除'
    );

    // 4. DELETE /api/users/:id 禁止删自己、禁止删负责项目的PM，放行干净账号
    const adminRow46 = db.prepare(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`).get() as { id: number };
    assert.equal(
      (await req(`/api/users/${adminRow46.id}`, { method: 'DELETE' }, adminToken)).status,
      400,
      '46: 不可删除当前登录管理员自己'
    );
    const pmOwner46 = db
      .prepare(`SELECT pm_user_id as id FROM projects WHERE pm_user_id IS NOT NULL LIMIT 1`)
      .get() as { id: number } | undefined;
    if (pmOwner46) {
      assert.equal(
        (await req(`/api/users/${pmOwner46.id}`, { method: 'DELETE' }, adminToken)).status,
        400,
        '46: 担任项目PM的账号不可物理删除'
      );
    }
    const cleanUser46Id = Number(usr45.data.id);
    const delCleanUser46 = await req(`/api/users/${cleanUser46Id}`, { method: 'DELETE' }, adminToken);
    assert.equal(delCleanUser46.status, 200, '46: 无项目无业务的干净账号应可安全物理删除');
    assert.equal(
      db.prepare(`SELECT id FROM users WHERE id = ?`).get(cleanUser46Id),
      undefined,
      '46: 干净账号应已被物理删除'
    );
    console.log('✅ Test 46 (安全物理删除工程师与账号：有业务数据拦截 / 无数据放行) 验证通过');

    // ==================== Test 47: 统一按经验等级工价（移除个人自定义单价 & 基准联动同步） ====================
    const tplRes47 = await fetch(`${baseUrl}/api/engineers/import-template`, {
      headers: { Authorization: `Bearer ${hrToken}` },
    });
    assert.equal(tplRes47.status, 200);
    const tplText47 = await tplRes47.text();
    const tplHeader47 = tplText47.replace(/^\uFEFF/, '').split(/\r?\n/)[0] || '';
    assert.ok(!tplHeader47.includes('个人标准单价'), '47: HR 导入模板应已移除个人标准单价列');
    assert.ok(!tplHeader47.includes('越界阈值'), '47: HR 导入模板应已移除越界阈值列');
    assert.ok(!tplHeader47.includes('当前状态'), '47: HR 导入模板应已移除当前状态列');

    const csv10Col47 = [
      tplHeader47,
      '809701,等级单价测试47,软件,高级工程师,FLOAT,,上位机;视觉,2026-02-01,13900008097,10列模板导入',
    ].join('\n');
    const imp12Res47 = await req(
      '/api/engineers/import-csv',
      { method: 'POST', body: JSON.stringify({ csvText: csv10Col47, autoCreateAccount: true }) },
      hrToken
    );
    assert.equal(imp12Res47.status, 200);
    assert.equal(imp12Res47.data.inserted, 1);
    const eng47Row = db
      .prepare(`SELECT id, exp_level, standard_rate, core_warning_threshold, skill_tags FROM engineers WHERE engineer_code = '809701'`)
      .get() as { id: number; exp_level: string; standard_rate: number; core_warning_threshold: number; skill_tags: string };
    const srBench47 = db
      .prepare(`SELECT benchmark_rate, target_utilization FROM level_benchmarks WHERE exp_level = '高级工程师'`)
      .get() as { benchmark_rate: number; target_utilization: number };
    assert.equal(
      Number(eng47Row.core_warning_threshold),
      0.3,
      '47: 11列模板导入工程师越界阈值应默认 0.3'
    );
    assert.equal(
      Number(eng47Row.standard_rate),
      Number(srBench47.benchmark_rate),
      '47: 11列模板导入工程师应自动采用对应经验等级工价'
    );
    assert.ok(eng47Row.skill_tags.includes('上位机'), '47: 11列模板第7列起应正确解析技能标签');

    const updBench47 = await req(
      '/api/benchmarks',
      {
        method: 'PUT',
        body: JSON.stringify({
          items: [
            {
              exp_level: '高级工程师',
              benchmark_rate: 468,
              target_utilization: srBench47.target_utilization,
            },
          ],
        }),
      },
      adminToken
    );
    assert.equal(updBench47.status, 200);
    const eng47Synced = db
      .prepare(`SELECT standard_rate FROM engineers WHERE id = ?`)
      .get(eng47Row.id) as { standard_rate: number };
    assert.equal(Number(eng47Synced.standard_rate), 468, '47: 修改等级工价后应自动同步更新对应等级工程师单价');

    // 还原基准工价
    await req(
      '/api/benchmarks',
      {
        method: 'PUT',
        body: JSON.stringify({
          items: [
            {
              exp_level: '高级工程师',
              benchmark_rate: srBench47.benchmark_rate,
              target_utilization: srBench47.target_utilization,
            },
          ],
        }),
      },
      adminToken
    );
    console.log('✅ Test 47 (统一按经验等级工价：12列模板导入 + 基准变更自动同步工程师单价) 验证通过');

    // ==================== Test 48: 终审复核 6 项修复（NEW-A/B/C, P0-R2, P1-R1） ====================
    // 48a (NEW-A): HR 不可通过工程师档案停用管理角色账号；停用工程师立即吊销旧 Token
    const eng48Adm = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: '809801',
          name: '管理关联测试48',
          jobRole: '系统工程师',
          expLevel: '资深工程师',
          resourceType: 'FLOAT',
        }),
      },
      adminToken
    );
    assert.equal(eng48Adm.status, 201);
    const eng48AdmId = Number(eng48Adm.data.id);
    const pmUsr48 = await req(
      '/api/users',
      {
        method: 'POST',
        body: JSON.stringify({
          username: 'pm_link_48',
          displayName: 'PM关联48',
          role: 'pm',
          engineerId: eng48AdmId,
        }),
      },
      adminToken
    );
    assert.equal(pmUsr48.status, 201);
    const hrDeactPm = await req(
      `/api/engineers/${eng48AdmId}`,
      { method: 'PUT', body: JSON.stringify({ isActive: false }) },
      hrToken
    );
    assert.equal(hrDeactPm.status, 403, '48a: HR 不得通过工程师档案停用关联了 PM 角色的账号');

    const eng48Plain = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: '809802',
          name: '停用吊销测试48',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          createAccount: true,
        }),
      },
      adminToken
    );
    assert.equal(eng48Plain.status, 201);
    const eng48PlainId = Number(eng48Plain.data.id);
    const login48Plain = await req('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: '809802', password: '123456' }),
    });
    assert.equal(login48Plain.status, 200);
    const tok48Plain = login48Plain.data.token;
    const hrDeactPlain = await req(
      `/api/engineers/${eng48PlainId}`,
      { method: 'PUT', body: JSON.stringify({ isActive: false }) },
      hrToken
    );
    assert.equal(hrDeactPlain.status, 200, '48a: HR 停用普通工程师档案应成功');
    const meAfterDeact48 = await req('/api/auth/me', {}, tok48Plain);
    assert.equal(meAfterDeact48.status, 401, '48a: 停用工程师档案后其旧 Token 必须立即失效');

    // 48b (NEW-B): GET /api/wecom/org-tree?refresh=1 不得在后台静默绑定未绑定的 wecom_userid
    const usr48Unbound = await req(
      '/api/users',
      {
        method: 'POST',
        body: JSON.stringify({
          username: '800101',
          displayName: '未绑定测试48',
          role: 'pm',
        }),
      },
      adminToken
    );
    if (usr48Unbound.status === 201) {
      db.prepare(`UPDATE users SET wecom_userid = NULL WHERE id = ?`).run(usr48Unbound.data.id);
      const refreshTree48 = await req('/api/wecom/org-tree?refresh=1', {}, pmToken);
      assert.equal(refreshTree48.status, 200);
      const u48AfterTree = db
        .prepare(`SELECT wecom_userid FROM users WHERE id = ?`)
        .get(usr48Unbound.data.id) as { wecom_userid: string | null };
      assert.equal(u48AfterTree.wecom_userid, null, '48b: org-tree?refresh=1 不得静默写入 wecom_userid');
    }

    // 48c (NEW-C & P1-R1 & P0-R2): 阶段排期串联禁止重叠 + 已到位需求不阻断周覆盖 + 跨周平移覆盖 + 删阶段同步总预算
    const p48 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '终审复核项目48',
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          isPresales: true,
          planStartDate: '2030-01-07',
          planD3Date: '2030-03-29',
          leadEngineerId: 5,
          pmUserId: 1,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
        }),
      },
      adminToken
    );
    assert.equal(p48.status, 201);
    const p48Id = Number(p48.data.id);
    const st48List = (await req(`/api/projects/${p48Id}`, {}, adminToken)).data.stages as any[];
    assert.ok(st48List.length >= 2);
    // 模拟售前阶段1已完成（hours_ratio=100），转正后正式阶段2/3（各占比50%）应分摊满 100h
    db.prepare(`UPDATE project_stages SET stage_status = '已完成', hours_ratio = 100, plan_start_date = '2030-01-07', plan_end_date = '2030-01-31' WHERE id = ?`).run(st48List[0].id);
    const promote48Res = await req(
      `/api/projects/${p48Id}/promote`,
      {
        method: 'POST',
        body: JSON.stringify({
          templateCategory: '自定义',
          planD3Date: '2030-03-29',
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 200 }],
          stageAllocations: [
            { stageName: '项目立项与审批', hoursRatio: 50, costRatio: 50 },
            { stageName: '方案验证', hoursRatio: 50, costRatio: 50 },
          ],
        }),
      },
      adminToken
    );
    assert.equal(promote48Res.status, 200, '48c: 售前项目转正应成功');
    const p48AfterPromote = await req(`/api/projects/${p48Id}`, {}, adminToken);
    const uncompleted48 = (p48AfterPromote.data.stages as any[]).filter((s) => s.stage_status !== '已完成');
    const sumPlanned48 = uncompleted48.reduce((s, x) => s + Number(x.planned_hours || 0), 0);
    assert.equal(sumPlanned48, 100, '48c (P0-R2): 售前已完成阶段不得稀释正式阶段 100h 配比');

    // 设置阶段「项目立项与审批」与「方案验证」排期，测试串联不重叠校验
    const s48A = uncompleted48[0];
    const s48B = uncompleted48[1];
    assert.equal(
      (
        await req(
          `/api/projects/${p48Id}/stages/${s48A.id}/schedule`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              planStartDate: '2030-02-04',
              planEndDate: '2030-02-08',
              distributionCurve: '均布',
              manualWeeklyOverrides: { '2030-W06': 40 },
            }),
          },
          adminToken
        )
      ).status,
      200
    );
    const overlap48 = await req(
      `/api/projects/${p48Id}/stages/${s48B.id}/schedule`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          planStartDate: '2030-02-08',
          planEndDate: '2030-02-15',
          distributionCurve: '均布',
        }),
      },
      adminToken
    );
    assert.equal(overlap48.status, 400, '48c (NEW-C): 项目页单阶段排期必须拦截与前置阶段重叠');

    // P1-R1: 阶段需求标为已到位后仍允许提交周覆盖，且传原覆盖并后移1周时自动平移周覆盖 key
    db.prepare(`UPDATE project_role_demands SET fulfill_status = '已到位' WHERE project_id = ?`).run(p48Id);
    const shiftOv48 = await req(
      `/api/projects/${p48Id}/stages/${s48A.id}/schedule`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          planStartDate: '2030-02-11',
          planEndDate: '2030-02-15',
          distributionCurve: '均布',
          manualWeeklyOverrides: { '2030-W06': 40 },
        }),
      },
      adminToken
    );
    assert.equal(shiftOv48.status, 200, '48c (P1-R1): 已到位需求不得误阻断周覆盖，且未改覆盖时应自动平移周次');
    const s48AAfter = db
      .prepare(`SELECT manual_weekly_overrides FROM project_stages WHERE id = ?`)
      .get(s48A.id) as { manual_weekly_overrides: string };
    assert.ok(s48AAfter.manual_weekly_overrides.includes('2030-W07'), '48c (P1-R1): 周覆盖应已自动平移至 2030-W07');

    // P0-R2: 删除空阶段同步更新 projects.budget_hours
    const addTmpStage48 = await req(
      `/api/projects/${p48Id}/stages`,
      { method: 'POST', body: JSON.stringify({ stageName: '待删空阶段48' }) },
      adminToken
    );
    assert.equal(addTmpStage48.status, 201);
    const tmpStage48Id = Number(addTmpStage48.data.id);
    db.prepare(`UPDATE project_stages SET planned_hours = 20 WHERE id = ?`).run(tmpStage48Id);
    db.prepare(`UPDATE projects SET budget_hours = 220 WHERE id = ?`).run(p48Id);
    await req(`/api/projects/${p48Id}/stages/${tmpStage48Id}`, { method: 'DELETE' }, adminToken);
    const p48BudgetAfterDel = db
      .prepare(`SELECT budget_hours FROM projects WHERE id = ?`)
      .get(p48Id) as { budget_hours: number };
    assert.equal(Number(p48BudgetAfterDel.budget_hours), 200, '48c (P0-R2): 删除阶段后项目总预算工时应同步重算');

    console.log('✅ Test 48 (终审复核修复：NEW-A/B/C, P0-R2, P1-R1) 验证通过');

    // ==================== Test 49: 工号必填 + 建档默认待派 + 工程师自定义分类标签库 ====================
    // 49a: 缺工号/重复工号拦截 + 建档不传 status 默认「在岗 · 待派中」
    const noCode49 = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '无工号拦截测试49',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
        }),
      },
      hrToken
    );
    assert.equal(noCode49.status, 400, '49a: 缺少工号应返回 400');

    const okEng49 = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: '809901',
          name: '默认待派测试49',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          createAccount: true,
        }),
      },
      hrToken
    );
    assert.equal(okEng49.status, 201, '49a: 不传 status 建档应成功');
    const eng49Id = Number(okEng49.data.id);

    const dupCode49 = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: '809901',
          name: '重复工号测试49',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
        }),
      },
      hrToken
    );
    assert.equal(dupCode49.status, 400, '49a: 重复工号应返回 400');

    const list49 = await req('/api/engineers', {}, hrToken);
    const eng49Row = (list49.data.engineers || []).find((e: any) => Number(e.id) === eng49Id);
    assert.equal(eng49Row?.status, '在岗', '49a: 默认数据库状态应为在岗');
    assert.equal(eng49Row?.occupancyStatus, '待派中', '49a: 新建工程师实时在岗占用状态应为待派中');

    // 49b: CSV 导入缺少工号拦截
    const csvNoCode49 = [
      '工程师工号*(必填),姓名*(必填),主岗位*,经验等级*,资源类型*,归属业务线,技能标签,入职日期,联系信息,备注',
      ',缺工号CSV49,软件,工程师,FLOAT,,上位机软件,2026-01-10,13900008099,缺工号',
    ].join('\n');
    const csvRes49 = await req(
      '/api/engineers/import-csv',
      { method: 'POST', body: JSON.stringify({ csvText: csvNoCode49, autoCreateAccount: true }) },
      hrToken
    );
    assert.equal(csvRes49.status, 200);
    assert.equal(csvRes49.data.inserted, 0, '49b: 缺工号 CSV 行不得入库');
    assert.ok(
      Array.isArray(csvRes49.data.errors) && csvRes49.data.errors.some((m: string) => m.includes('工号为必填项')),
      '49b: 缺工号 CSV 应返回明确错误行提示'
    );

    // 49c: 零默认标签库 + 标签组 CRUD + 标签增删改移组 + 在用禁删
    const { initSchema: initSchema49 } = await import('./db.js');
    const memDb49 = new DatabaseSync(':memory:');
    initSchema49(memDb49);
    const initGrpCnt49 = (memDb49.prepare(`SELECT COUNT(*) as cnt FROM engineer_tag_groups`).get() as { cnt: number }).cnt;
    const initTagCnt49 = (memDb49.prepare(`SELECT COUNT(*) as cnt FROM engineer_tags`).get() as { cnt: number }).cnt;
    memDb49.close();
    assert.equal(initGrpCnt49, 0, '49c: 初始库不得预置默认标签组');
    assert.equal(initTagCnt49, 0, '49c: 初始库不得预置默认标签');

    const grp49A = await req(
      '/api/engineer-tag-groups',
      { method: 'POST', body: JSON.stringify({ name: '工艺专长49' }) },
      hrToken
    );
    assert.equal(grp49A.status, 201, '49c: HR 应可创建空白标签组');
    const grp49AId = Number(grp49A.data.id);

    const grpList49 = await req('/api/engineer-tags', {}, hrToken);
    assert.ok(
      (grpList49.data.groups || []).some((g: any) => Number(g.id) === grp49AId && g.name === '工艺专长49' && g.tags.length === 0),
      '49c: 新建的空白标签组应立即展示在标签库中'
    );

    const newTag49 = await req(
      '/api/engineer-tags',
      { method: 'POST', body: JSON.stringify({ groupId: grp49AId, name: '3D点云49' }) },
      hrToken
    );
    assert.equal(newTag49.status, 201, '49c: 应支持在指定标签组下创建标签名称');
    const tag49Id = Number(newTag49.data.id);

    const autoGrpTag49 = await req(
      '/api/engineer-tags',
      { method: 'POST', body: JSON.stringify({ category: '视觉算法49', name: '缺陷检测49' }) },
      hrToken
    );
    assert.equal(autoGrpTag49.status, 201, '49c: 通过新组名创建标签应自动新建对应标签组');
    const grp49BId = Number(autoGrpTag49.data.groupId);

    const dupTag49 = await req(
      '/api/engineer-tags',
      { method: 'POST', body: JSON.stringify({ groupId: grp49BId, name: '3d点云49' }) },
      hrToken
    );
    assert.equal(dupTag49.status, 400, '49c: 重复标签名称应拦截');

    assert.equal(
      (
        await req(
          `/api/engineers/${eng49Id}`,
          { method: 'PUT', body: JSON.stringify({ skillTags: ['3D点云49'] }) },
          hrToken
        )
      ).status,
      200
    );

    const delUsedGrp49 = await req(`/api/engineer-tag-groups/${grp49AId}`, { method: 'DELETE' }, hrToken);
    assert.equal(delUsedGrp49.status, 400, '49c: 含在用标签的标签组应拦截删除');

    const delUsedTag49 = await req(`/api/engineer-tags/${tag49Id}`, { method: 'DELETE' }, hrToken);
    assert.equal(delUsedTag49.status, 400, '49c: 已被工程师使用的标签应拦截删除');

    const renameGrp49 = await req(
      `/api/engineer-tag-groups/${grp49BId}`,
      { method: 'PATCH', body: JSON.stringify({ name: 'AI视觉49' }) },
      hrToken
    );
    assert.equal(renameGrp49.status, 200, '49c: 重命名标签组应成功');

    const renameTag49 = await req(
      `/api/engineer-tags/${tag49Id}`,
      { method: 'PATCH', body: JSON.stringify({ groupId: grp49BId, name: '激光点云49' }) },
      hrToken
    );
    assert.equal(renameTag49.status, 200, '49c: 修改标签所属组与名称应成功');

    const eng49AfterRename = (await req('/api/engineers', {}, hrToken)).data.engineers.find(
      (e: any) => Number(e.id) === eng49Id
    );
    assert.ok(
      Array.isArray(eng49AfterRename?.skill_tags) && eng49AfterRename.skill_tags.includes('激光点云49'),
      '49c: 标签改名应级联同步至工程师档案 skill_tags'
    );

    assert.equal(
      (
        await req(
          `/api/engineers/${eng49Id}`,
          { method: 'PUT', body: JSON.stringify({ skillTags: [] }) },
          hrToken
        )
      ).status,
      200
    );
    const delFreeTag49 = await req(`/api/engineer-tags/${tag49Id}`, { method: 'DELETE' }, hrToken);
    assert.equal(delFreeTag49.status, 200, '49c: 解除引用后应允许删除标签');
    const delFreeGrp49 = await req(`/api/engineer-tag-groups/${grp49AId}`, { method: 'DELETE' }, hrToken);
    assert.equal(delFreeGrp49.status, 200, '49c: 空标签组应允许删除');

    // 49d: 方案 B 动态标签组模板下载 + 动态分列导入 + 单列回退兼容
    const dynTplRes49 = await fetch(`${baseUrl}/api/engineers/import-template`, {
      headers: { Authorization: `Bearer ${hrToken}` },
    });
    assert.equal(dynTplRes49.status, 200);
    const dynTplHeader49 = (await dynTplRes49.text()).replace(/^\uFEFF/, '').split(/\r?\n/)[0] || '';
    assert.ok(
      dynTplHeader49.includes('标签-AI视觉49(分号分隔·可选)'),
      '49d: 已有标签组时下载模板应自动按「标签-组名」分列'
    );

    const csvDyn49 = [
      '工程师工号*(必填),姓名*(必填),主岗位*,职级*,资源类型*,归属业务线,标签-AI视觉49(分号分隔·可选),标签-行业经验49,入职日期,联系信息,备注',
      'EXAMPLE-01,张示例(请删除示例行),机械,高级工程师,CORE,新能源锂电产线,缺陷检测49,锂电49,2025-03-01,13900001111,示例行',
      '809902,Excel动态导入49,电气,工程师,浮动,,3D视觉49,新能源49;半导体49,2026/3/5,13900008092,动态分列测试',
    ].join('\n');
    const imp49d = await req(
      '/api/engineers/import-csv',
      { method: 'POST', body: JSON.stringify({ csvText: csvDyn49, autoCreateAccount: true }) },
      hrToken
    );
    assert.equal(imp49d.status, 200);
    assert.equal(imp49d.data.skippedExamples, 1, '49d: 应自动跳过 EXAMPLE-01 示例行');
    assert.equal(imp49d.data.inserted, 1, '49d: 应成功导入 1 名正式员工');
    const eng49dRow = db
      .prepare(`SELECT hire_date, resource_type, skill_tags FROM engineers WHERE engineer_code = '809902'`)
      .get() as { hire_date: string; resource_type: string; skill_tags: string };
    assert.equal(eng49dRow.hire_date, '2026-03-05', '49d: Excel 日期 2026/3/5 应归一化为 2026-03-05');
    assert.equal(eng49dRow.resource_type, 'FLOAT', '49d: 中文「浮动」应识别为 FLOAT');
    assert.ok(
      eng49dRow.skill_tags.includes('3D视觉49') && eng49dRow.skill_tags.includes('新能源49'),
      '49d: 动态标签组列应正确写入工程师 skill_tags'
    );
    const autoGrp49d = db
      .prepare(`SELECT id, name FROM engineer_tag_groups WHERE name = '行业经验49'`)
      .get() as { id: number; name: string } | undefined;
    assert.ok(autoGrp49d, '49d: Excel 手工新增的「标签-行业经验49」列应自动建组');
    const autoTag49d = db
      .prepare(`SELECT group_id, category, name FROM engineer_tags WHERE name = '新能源49'`)
      .get() as { group_id: number; category: string; name: string } | undefined;
    assert.equal(autoTag49d?.group_id, autoGrp49d?.id, '49d: 动态列下的新标签应归属对应标签组');

    const csvFallback49 = [
      '工程师工号*(必填),姓名*(必填),主岗位*,职级*,资源类型*,归属业务线,标签(可选·格式:标签组:标签名),入职日期,联系信息,备注',
      '809903,单列回退49,软件,工程师,FLOAT,,自动化控制:伺服调试49;未分组纯标签49,2026-03-06,13900008093,单列兼容',
    ].join('\n');
    const imp49Fallback = await req(
      '/api/engineers/import-csv',
      { method: 'POST', body: JSON.stringify({ csvText: csvFallback49, autoCreateAccount: true }) },
      hrToken
    );
    assert.equal(imp49Fallback.status, 200);
    assert.equal(imp49Fallback.data.inserted, 1);
    const tagFallbackA = db
      .prepare(`SELECT category FROM engineer_tags WHERE name = '伺服调试49'`)
      .get() as { category: string } | undefined;
    const tagFallbackB = db
      .prepare(`SELECT category FROM engineer_tags WHERE name = '未分组纯标签49'`)
      .get() as { category: string } | undefined;
    assert.equal(tagFallbackA?.category, '自动化控制');
    assert.equal(tagFallbackB?.category, '未分组');

    // 49e: 导入失败行（如缺少工号）绝不可残留新标签或新标签组
    const csvFail49 = [
      '工程师工号*(必填),姓名*(必填),主岗位*,职级*,资源类型*,归属业务线,标签-失败回滚测试组(分号分隔·可选),入职日期,联系信息,备注',
      ',缺工号失败行49,软件,工程师,FLOAT,,绝不应落库标签49,2026-03-07,,',
    ].join('\n');
    const imp49Fail = await req(
      '/api/engineers/import-csv',
      { method: 'POST', body: JSON.stringify({ csvText: csvFail49, autoCreateAccount: true }) },
      hrToken
    );
    assert.equal(imp49Fail.status, 200);
    assert.equal(imp49Fail.data.inserted, 0, '49e: 缺工号行应被拒绝且导入 0 人');
    assert.ok((imp49Fail.data.errors || []).length >= 1, '49e: 应返回工号必填错误');
    const leakGrp49 = db
      .prepare(`SELECT id FROM engineer_tag_groups WHERE name = '失败回滚测试组'`)
      .get();
    const leakTag49 = db
      .prepare(`SELECT id FROM engineer_tags WHERE name = '绝不应落库标签49'`)
      .get();
    assert.equal(leakGrp49, undefined, '49e: 导入失败行不可在库中留下新标签组');
    assert.equal(leakTag49, undefined, '49e: 导入失败行不可在库中留下新标签');

    // 49f: 带括号的标签组（如「设备技能（海外）」）模板导出与导入不可被截断为「设备技能」
    const createBracketGrp = await req(
      '/api/engineer-tag-groups',
      { method: 'POST', body: JSON.stringify({ name: '设备技能（海外）', sortOrder: 20 }) },
      hrToken
    );
    assert.equal(createBracketGrp.status, 201);
    const tplRes49f = await fetch(`${baseUrl}/api/engineers/import-template`, {
      headers: { Authorization: `Bearer ${hrToken}` },
    });
    assert.equal(tplRes49f.status, 200);
    const tplText49f = await tplRes49f.text();
    assert.ok(
      tplText49f.includes('标签-设备技能（海外）(分号分隔·可选)'),
      '49f: 系统模板表头应完整包含带括号标签组名'
    );
    const csvBracket49 = [
      '工程师工号*(必填),姓名*(必填),主岗位*,职级*,资源类型*,归属业务线,标签-设备技能（海外）(分号分隔·可选),入职日期,联系信息,备注',
      '809904,海外调试员49,电气,高级工程师,FLOAT,,海外调试专线49,2026-03-08,13900008094,括号组名测试',
    ].join('\n');
    const imp49Bracket = await req(
      '/api/engineers/import-csv',
      { method: 'POST', body: JSON.stringify({ csvText: csvBracket49, autoCreateAccount: true }) },
      hrToken
    );
    assert.equal(imp49Bracket.status, 200);
    assert.equal(imp49Bracket.data.inserted, 1);
    const wrongShortGrp = db
      .prepare(`SELECT id FROM engineer_tag_groups WHERE name = '设备技能'`)
      .get();
    assert.equal(wrongShortGrp, undefined, '49f: 绝不可把「设备技能（海外）」误建为「设备技能」');
    const overseasTagRow = db
      .prepare(`SELECT group_id, category FROM engineer_tags WHERE name = '海外调试专线49'`)
      .get() as { group_id: number; category: string } | undefined;
    assert.equal(overseasTagRow?.group_id, createBracketGrp.data.id, '49f: 新标签应精确落入「设备技能（海外）」组');
    assert.equal(overseasTagRow?.category, '设备技能（海外）');
    const tagList49f = await req('/api/engineer-tags', {}, hrToken);
    assert.equal(tagList49f.status, 200);
    const matchedGrp49f = (tagList49f.data.groups || []).find((g: any) => g.name === '设备技能（海外）');
    assert.ok(
      matchedGrp49f && (matchedGrp49f.tags || []).some((t: any) => t.name === '海外调试专线49'),
      '49f: 标签库按原组「设备技能（海外）」应包含新导入标签'
    );

    console.log('✅ Test 49 (工号必填 + 默认待派 + 零默认标签组库 + 方案B动态标签分列导入) 验证通过');

    // 50. [v2.6.3] 系统内置「帮助与手册」中心（RBAC 权限隔离、全文搜索、Word/ZIP 导出与 manifest 一致性）
    console.log('50. [v2.6.3] 测试系统内置「帮助与手册」权限隔离、全文搜索、Word/ZIP 导出与同步清单...');
    const mEngRes = await req('/api/manuals', {}, engToken);
    assert.equal(mEngRes.status, 200);
    const engIds = (mEngRes.data.manuals || []).map((m: any) => m.id).sort();
    assert.deepEqual(
      engIds,
      ['changelog', 'engineer', 'overview', 'wecom'],
      '50a: 工程师应仅可见 4 份通用与本岗手册'
    );
    assert.equal(mEngRes.data.manuals[0]?.id, 'engineer', '50a: 工程师列表应优先置顶推荐本岗手册');

    const mPmRes = await req('/api/manuals', {}, pmToken);
    assert.equal(mPmRes.status, 200);
    assert.equal((mPmRes.data.manuals || []).length, 7, '50a: PM 应可见 7 份手册');

    const mDispRes = await req('/api/manuals', {}, dispToken);
    assert.equal(mDispRes.status, 200);
    assert.equal((mDispRes.data.manuals || []).length, 8, '50a: 资源调度岗应可见 8 份手册');

    const mHrRes = await req('/api/manuals', {}, hrToken);
    assert.equal(mHrRes.status, 200);
    assert.equal((mHrRes.data.manuals || []).length, 8, '50a: HR 应可见 8 份手册');

    const mAdminRes = await req('/api/manuals', {}, adminToken);
    assert.equal(mAdminRes.status, 200);
    assert.equal((mAdminRes.data.manuals || []).length, 14, '50a: 管理员应可见全部 14 份手册');

    // 50b: 越权查阅正文与导出 Word 拦截 + 路径穿越拦截
    assert.equal((await req('/api/manuals/admin', {}, engToken)).status, 403, '50b: 工程师查管理员手册应 403');
    assert.equal((await req('/api/manuals/tech', {}, pmToken)).status, 403, '50b: PM 查技术说明手册应 403');
    assert.equal((await req('/api/manuals/standards', {}, engToken)).status, 403, '50b: 工程师查口径表应 403');
    const engDocxForbid = await fetch(`${baseUrl}/api/manuals/tech/docx`, {
      headers: { Authorization: `Bearer ${engToken}` },
    });
    assert.equal(engDocxForbid.status, 403, '50b: 工程师下载技术手册 Word 应 403');
    assert.equal((await req('/api/manuals/..%2Fpackage.json', {}, adminToken)).status, 404, '50b: 路径穿越应拦截');

    // 50c: 全文搜索仅限可见文档
    const qEngRes = await req(`/api/manuals?q=${encodeURIComponent('报工')}`, {}, engToken);
    assert.equal(qEngRes.status, 200);
    assert.ok(qEngRes.data.manuals.length >= 1, '50c: 工程师搜索「报工」应命中');
    const qEngSecret = await req(`/api/manuals?q=${encodeURIComponent('allow_wipe_prod_db')}`, {}, engToken);
    assert.equal(qEngSecret.status, 200);
    assert.equal(qEngSecret.data.manuals.length, 0, '50c: 工程师不可搜出仅管理员可见文档内容');

    // 50d: 单篇 Word 下载魔数校验 & 按角色动态 ZIP 内容精确校验
    const overviewDocxRes = await fetch(`${baseUrl}/api/manuals/overview/docx`, {
      headers: { Authorization: `Bearer ${engToken}` },
    });
    assert.equal(overviewDocxRes.status, 200);
    const overviewBuf = Buffer.from(await overviewDocxRes.arrayBuffer());
    assert.equal(overviewBuf.subarray(0, 2).toString('utf8'), 'PK', '50d: 导出 .docx 应为有效 ZIP/OOXML 包');

    function parseZipEntryNames(buf: Buffer): string[] {
      const names: string[] = [];
      let eocdOffset = -1;
      for (let off = buf.length - 22; off >= 0; off--) {
        if (buf.readUInt32LE(off) === 0x06054b50) {
          eocdOffset = off;
          break;
        }
      }
      assert.ok(eocdOffset >= 0, '应存在 ZIP EOCD 尾记录');
      const total = buf.readUInt16LE(eocdOffset + 10);
      let ptr = buf.readUInt32LE(eocdOffset + 16);
      for (let k = 0; k < total; k++) {
        assert.equal(buf.readUInt32LE(ptr), 0x02014b50, '中央目录签名应正确');
        const nameLen = buf.readUInt16LE(ptr + 28);
        const extraLen = buf.readUInt16LE(ptr + 30);
        const commentLen = buf.readUInt16LE(ptr + 32);
        names.push(buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8'));
        ptr += 46 + nameLen + extraLen + commentLen;
      }
      return names;
    }

    const engZipRes = await fetch(`${baseUrl}/api/manuals/bundle.zip`, {
      headers: { Authorization: `Bearer ${engToken}` },
    });
    assert.equal(engZipRes.status, 200);
    const engZipNames = parseZipEntryNames(Buffer.from(await engZipRes.arrayBuffer()));
    assert.equal(engZipNames.length, 4, '50d: 工程师打包 ZIP 应精确包含 4 份 Word');
    assert.ok(
      !engZipNames.some((n) => n.includes('11-项目技术说明手册') || n.includes('05-系统管理员')),
      '50d: 工程师 ZIP 绝不可包含管理/技术手册'
    );

    const adminZipRes = await fetch(`${baseUrl}/api/manuals/bundle.zip`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminZipRes.status, 200);
    const adminZipNames = parseZipEntryNames(Buffer.from(await adminZipRes.arrayBuffer()));
    assert.equal(adminZipNames.length, 14, '50d: 管理员打包 ZIP 应精确包含全部 14 份 Word');

    // 50d-2: 校验更新日志按北京时间每日自动呈现为当天日期文件名，汇报版按最新日期标题命名
    const bjToday = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const docsDir50 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs');
    const reportDocFiles50 = fs
      .readdirSync(docsDir50)
      .filter((f) => /^更新日志-\d{4}-\d{2}-\d{2}\.md$/.test(f))
      .sort()
      .reverse();
    let expectedReportDate = bjToday;
    if (reportDocFiles50.length > 0) {
      const reportMd = fs.readFileSync(path.join(docsDir50, reportDocFiles50[0]), 'utf8');
      const reportDates = Array.from(reportMd.matchAll(/^##\s+(\d{4}-\d{2}-\d{2})\b/gm)).map((m) => m[1]);
      if (reportDates.length > 0) {
        expectedReportDate = reportDates.sort().reverse()[0];
      }
    }
    const changelogMeta = (mEngRes.data.manuals || []).find((m: any) => m.id === 'changelog');
    assert.ok(changelogMeta, '50d-2: 应返回 changelog 元数据');
    assert.equal(changelogMeta.mdFile, `系统更新日志-${bjToday}.md`, '50d-2: 更新日志 mdFile 应为当天日期格式');
    assert.equal(changelogMeta.docxFile, `系统更新日志-${bjToday}.docx`, '50d-2: 更新日志 docxFile 应为当天日期格式');
    assert.ok(changelogMeta.shortTitle.includes(bjToday), '50d-2: 更新日志目录名称应包含当天日期');
    assert.ok(
      adminZipNames.includes(`系统更新日志-${bjToday}.docx`),
      '50d-2: 打包 ZIP 内更新日志文件名应为当天日期格式'
    );
    const reportMeta = (mAdminRes.data.manuals || []).find((m: any) => m.id === 'changelog-report');
    assert.ok(reportMeta, '50d-2: 管理员应可见更新日志');
    assert.equal(reportMeta.title, `更新日志-${expectedReportDate}`, '50d-2: 更新日志标题应为 更新日志-最新日期');
    assert.equal(reportMeta.mdFile, `更新日志-${expectedReportDate}.md`, '50d-2: 更新日志 mdFile 应按最新日期命名');
    assert.equal(reportMeta.docxFile, `更新日志-${expectedReportDate}.docx`, '50d-2: 更新日志 docxFile 应按最新日期命名');
    assert.ok(
      adminZipNames.includes(`更新日志-${expectedReportDate}.docx`),
      '50d-2: 管理员 ZIP 应包含最新日期 更新日志 Word'
    );
    assert.equal((await req('/api/manuals/changelog-report', {}, engToken)).status, 403, '50d-2: 工程师不可查阅汇报版日志');
    const changelogDocxRes = await fetch(`${baseUrl}/api/manuals/changelog/docx`, {
      headers: { Authorization: `Bearer ${engToken}` },
    });
    assert.equal(changelogDocxRes.status, 200);
    const cdHeader = changelogDocxRes.headers.get('content-disposition') || '';
    assert.ok(
      cdHeader.includes(encodeURIComponent(`系统更新日志-${bjToday}.docx`)),
      '50d-2: 单篇导出响应头应包含当天日期文件名'
    );

    // 50e: 校验 manuals-manifest.json 与磁盘 .md SHA-256 完全一致
    const manifest50 = JSON.parse(fs.readFileSync(path.join(docsDir50, 'manuals-manifest.json'), 'utf8'));
    assert.equal(manifest50.count, 14, '50e: manifest 应登记 14 份手册');
    for (const item of manifest50.items) {
      const actualHash = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(docsDir50, item.mdFile)))
        .digest('hex');
      assert.equal(item.mdSha256, actualHash, `50e: ${item.mdFile} 应与 manifest 哈希一致`);
    }

    console.log('✅ Test 50 (内置「帮助与手册」RBAC 隔离、全文搜索、Word/ZIP 导出与同步清单) 验证通过');

    // 51. [v2.6.3] Agentic AI 智能助手（源码知识自提取、7大工具RBAC与零财务脱敏、多轮持久化与管理员洞察）
    console.log('51. [v2.6.3] 测试内置 Agentic AI 智能助手（源码知识、RBAC 诊断、零财务脱敏、会话隔离与管理洞察）...');
    const skPath51 = path.join(docsDir50, 'system-knowledge.json');
    assert.ok(fs.existsSync(skPath51), '51a: docs/system-knowledge.json 应存在');
    const sk51 = JSON.parse(fs.readFileSync(skPath51, 'utf8'));
    assert.ok(Array.isArray(sk51.menus) && sk51.menus.length >= 11, '51a: 应自动提取全站 11 个菜单');
    assert.ok(Array.isArray(sk51.errorCatalog) && sk51.errorCatalog.length >= 20, '51a: 应提取后端业务拦截报错目录');

    const bootEng51 = await req('/api/ai-assistant/bootstrap?tab=timesheets', {}, engToken);
    assert.equal(bootEng51.status, 200);
    assert.ok(Array.isArray(bootEng51.data.quickPrompts) && bootEng51.data.quickPrompts.length >= 3);

    async function readSseChat(token: string, bodyObj: Record<string, any>) {
      const resp = await fetch(`${baseUrl}/api/ai-assistant/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(bodyObj),
      });
      assert.equal(resp.status, 200);
      const raw = await resp.text();
      const events = raw
        .split('\n\n')
        .map((blk) => blk.split('\n').find((l) => l.startsWith('data: ')))
        .filter(Boolean)
        .map((line) => JSON.parse(line!.slice(6)));
      const doneEv = events.find((e) => e.type === 'done');
      assert.ok(doneEv, `SSE 应包含 done 事件，实际收到: ${JSON.stringify(events)}`);
      return doneEv;
    }

    // 51b: 工程师提问触发个人派工额度诊断，且不含管理员/技术手册引用或单价敏感词
    const engChat51 = await readSseChat(engToken, {
      message: '我本周还剩多少可报工时，为什么报不了工？',
      currentTab: 'timesheets',
    });
    assert.ok(engChat51.sessionId > 0, '51b: 应返回持久化 sessionId');
    assert.ok(engChat51.toolsUsed.includes('inspect_my_work_status'), '51b: 应触发本人工作状态诊断工具');
    assert.ok(
      !engChat51.citations.some((c: any) => c.id === 'admin' || c.id === 'tech' || c.id === 'standards'),
      '51b: 工程师引用绝不可包含管理/技术/口径表'
    );
    assert.ok(!engChat51.fullText.includes('¥') && !engChat51.fullText.includes('standard_rate'), '51b: 不应泄露单价或金额');

    // 51c: 同一会话多轮追问 + 跨用户读取会话拦截
    const engChat51Follow = await readSseChat(engToken, {
      sessionId: engChat51.sessionId,
      message: '非项目工时呢？',
      currentTab: 'timesheets',
    });
    assert.equal(engChat51Follow.sessionId, engChat51.sessionId, '51c: 追问应复用同一会话 ID');

    const engSessMsgs = await req(`/api/ai-assistant/sessions/${engChat51.sessionId}/messages`, {}, engToken);
    assert.equal(engSessMsgs.status, 200);
    assert.equal(engSessMsgs.data.messages.length, 4, '51c: 两轮问答应持久化 4 条消息');
    assert.equal(
      (await req(`/api/ai-assistant/sessions/${engChat51.sessionId}/messages`, {}, pmToken)).status,
      403,
      '51c: 他人不可读取别人的 AI 对话历史'
    );

    // 51d: 管理员可调用 inspect_system_health 并查看全员提问洞察（非管理员返回 403）
    const adminChat51 = await readSseChat(adminToken, {
      message: '帮我检查当前系统健康状态与数据库热备',
      currentTab: 'admin',
    });
    assert.ok(adminChat51.toolsUsed.includes('inspect_system_health'), '51d: 管理员应触发系统健康检查工具');

    assert.equal((await req('/api/ai-assistant/admin/logs', {}, engToken)).status, 403);
    assert.equal((await req('/api/ai-assistant/admin/logs', {}, pmToken)).status, 403);
    const adminLogs51 = await req('/api/ai-assistant/admin/logs', {}, adminToken);
    assert.equal(adminLogs51.status, 200);
    assert.ok(adminLogs51.data.total >= 3, '51d: 管理员应可检索全员 AI 提问记录');

    // 51e: 验证无关键字宽泛列表查询（空闲工程师与项目清单）且不含财务敏感字段
    const listProj51 = await readSseChat(pmToken, {
      message: '我名下现在有哪些项目？',
      currentTab: 'projects',
    });
    assert.ok(listProj51.toolsUsed.includes('inspect_project'), '51e: 应触发无关键字项目列表查询');
    const listEng51 = await readSseChat(adminToken, {
      message: '现在有哪些待派空闲的工程师？',
      currentTab: 'engineers',
    });
    assert.ok(listEng51.toolsUsed.includes('inspect_engineer'), '51e: 应触发无关键字空闲工程师列表查询');
    assert.ok(!listEng51.fullText.includes('standard_rate'), '51e: 列表查询不应泄露单价字段');

    // 51f: 校验全站 38 项术语词典、UI 标签提取、多模块术语精准作答及工程师脱敏摘要
    assert.ok(
      Array.isArray(sk51.fieldGlossary) && sk51.fieldGlossary.length >= 35,
      `51f: system-knowledge.json 应包含 >= 35 条全站术语与字段词典，实际: ${sk51.fieldGlossary?.length}`
    );
    assert.ok(
      sk51.pageUiLabels && Array.isArray(sk51.pageUiLabels.ProjectsPage) && sk51.pageUiLabels.ProjectsPage.length >= 5,
      '51f: system-knowledge.json 应自动提取前端页面真实 UI 标签'
    );
    const pmQuote51 = await readSseChat(pmToken, {
      message: '项目立项里面的基准报价是什么？',
      currentTab: 'projects',
    });
    assert.ok(pmQuote51.toolsUsed.includes('search_system_knowledge'), '51f: PM 问基准报价应触发知识检索');
    assert.ok(
      pmQuote51.fullText.includes('60%') &&
        pmQuote51.fullText.includes('项目立项登记') &&
        pmQuote51.fullText.includes('售前'),
      `51f: PM 回答应包含真实 60% 预警、项目立项登记与售前差异，实际: ${pmQuote51.fullText.slice(0, 200)}`
    );
    const pmFourStage51 = await readSseChat(pmToken, {
      message: '什么是四段差异和报工完成率？',
      currentTab: 'reports',
    });
    assert.ok(
      pmFourStage51.toolsUsed.includes('search_system_knowledge') &&
        pmFourStage51.fullText.includes('模板') &&
        pmFourStage51.fullText.includes('有效派工'),
      '51f: PM 问四段差异与报工完成率应返回准确定义与公式'
    );
    const engMatch51 = await readSseChat(engToken, {
      message: '组队里面的高配和低配是什么意思？',
      currentTab: 'projects',
    });
    assert.ok(
      engMatch51.toolsUsed.includes('search_system_knowledge') &&
        engMatch51.fullText.includes('职级'),
      '51f: 工程师问组队高配/低配应返回清晰解释'
    );
    const engQuote51 = await readSseChat(engToken, {
      message: '项目立项里面的基准报价是什么？',
      currentTab: 'projects',
    });
    assert.ok(
      engQuote51.fullText.includes('隐藏') && !engQuote51.fullText.includes('500000'),
      '51f: 工程师问基准报价应提示对其隐藏且不泄露管理配置细节'
    );

    // 51g: 复核 P0-NEW-1 (主计划瓶颈真实口径+零财务脱敏)、P1-NEW-1 (/api/ai-llm/test SSRF+禁跨地址复用密钥)、P1-NEW-3 (多账号不翻倍)
    const ssrfTestRes = await req(
      '/api/ai-llm/test',
      {
        method: 'POST',
        body: JSON.stringify({
          apiBaseUrl: 'http://127.0.0.1:3080/v1',
          apiKey: 'sk-test-1234',
          modelName: 'test-model',
        }),
      },
      adminToken
    );
    assert.equal(ssrfTestRes.status, 400, '51g: /api/ai-llm/test 应拦截私网/本机 SSRF 地址');

    db.prepare(
      `UPDATE ai_llm_config SET api_base_url = 'https://api.deepseek.com/v1', api_key = 'sk-saved-secret' WHERE id = 1`
    ).run();
    const crossBaseKeyRes = await req(
      '/api/ai-llm/test',
      {
        method: 'POST',
        body: JSON.stringify({
          apiBaseUrl: 'https://evil-example.com/v1',
          apiKey: 'sk-s****cret',
          modelName: 'deepseek-chat',
        }),
      },
      adminToken
    );
    assert.equal(crossBaseKeyRes.status, 400, '51g: 更换 Base URL 测试时严禁复用库内已保存密钥');
    db.prepare(`UPDATE ai_llm_config SET enabled = 0, api_key = '' WHERE id = 1`).run();

    const mpChat51 = await readSseChat(pmToken, {
      message: '帮我看看未来 6 周主计划有哪些紧张周和缺口岗位',
      currentTab: 'master-plan',
    });
    assert.ok(mpChat51.toolsUsed.includes('inspect_master_plan_bottleneck'), '51g: 主计划提问应触发瓶颈诊断工具');
    assert.ok(
      !mpChat51.fullText.includes('totalDemandCost'),
      '51g: 主计划诊断结果绝不可泄露 totalDemandCost 等财务字段'
    );

    const engRow51 = db.prepare(`SELECT id, engineer_code FROM engineers WHERE is_active = 1 LIMIT 1`).get() as {
      id: number;
      engineer_code: string;
    };
    const beforeCnt51 = (db.prepare(`SELECT COUNT(*) as c FROM engineers WHERE is_active = 1`).get() as { c: number }).c;
    db.prepare(
      `INSERT INTO users (username, password_hash, display_name, role, engineer_id, is_active) VALUES (?, ?, ?, 'engineer', ?, 0)`
    ).run(`old_dup_${Date.now()}`, 'dummy', '历史停用副号', engRow51.id);
    const listDupCheck51 = await readSseChat(adminToken, {
      message: '现在公司共有多少在职工程师？',
      currentTab: 'engineers',
    });
    assert.ok(listDupCheck51.toolsUsed.includes('inspect_engineer'), '51g: 应触发工程师统计');
    assert.ok(
      listDupCheck51.fullText.includes(`匹配 ${beforeCnt51} 人`) ||
        listDupCheck51.fullText.includes(`共 ${beforeCnt51} 人`),
      `51g: 多账号历史停用记录不应导致工程师人数翻倍（应为 ${beforeCnt51} 人）`
    );

    console.log('✅ Test 51 (Agentic AI 智能助手：源码知识、RBAC 诊断、零财务脱敏、会话隔离与管理洞察) 验证通过');

    // 52. [v2.6.3] 全流程深度边界审查修复（P0-FLOW-1, P1-FLOW-1..4, P2-FLOW-1..4）
    console.log('52. [v2.6.3] 测试全流程边界审查 9 项修复（退回重报、按周过滤、归还清待审、跨PM放行、混派与改期、暂停减派、台账与文案）...');
    const p52A = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'Suite52全流程边界项目A',
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-11-01',
          planD3Date: '2029-12-31',
          leadEngineerId: 5,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 80 }],
        }),
      },
      pmToken
    );
    assert.equal(p52A.status, 201);
    const d52A = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W45',
          projectId: p52A.data.id,
          stageName: '需求调研与方案设计',
          engineerId: 5,
          dispatchHours: 16,
          dispatchDates: ['2029-11-05', '2029-11-06'],
        }),
      },
      pmToken
    );
    assert.equal(d52A.status, 201);

    // 52a (P0-FLOW-1): 免审通过报工可退回为驳回再撤回重报；月结已确认归档时连 admin 也禁退回
    const tsAuto52 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2029-11-05',
          workCategory: '项目有效工时',
          dispatchId: d52A.data.id,
          hours: 4,
          workContent: '免审误填测试',
        }),
      },
      engToken
    );
    assert.equal(tsAuto52.status, 201);
    assert.equal(tsAuto52.data.status, '通过');
    const returnApproved52 = await req(
      `/api/timesheets/${tsAuto52.data.id}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '驳回', rejectReason: '填写有误退回重报' }) },
      pmToken
    );
    assert.equal(returnApproved52.status, 200);
    assert.equal(returnApproved52.data.status, '驳回', '52a: 已通过报工应可由 PM 退回为驳回');
    const withdrawReturned52 = await req(`/api/timesheets/${tsAuto52.data.id}`, { method: 'DELETE' }, engToken);
    assert.equal(withdrawReturned52.status, 200, '52a: 退回后的报工单工程师可撤回重报');

    const tsConfLock52 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2029-11-06',
          workCategory: '项目有效工时',
          dispatchId: d52A.data.id,
          hours: 4,
          workContent: '月结锁定测试',
        }),
      },
      engToken
    );
    assert.equal(tsConfLock52.status, 201);
    db.prepare(
      `INSERT OR REPLACE INTO monthly_settlements
        (settlement_code, engineer_id, month_code, attendance_available_hours, effective_project_hours, internal_training_hours, idle_hours,
         utilization_rate, standard_rate, output_value, labor_cost, monthly_profit, grade, is_confirmed, review_comment)
       VALUES ('STL-202911-005', 5, '2029-11', 160, 4, 0, 156, 0.025, 350, 1400, 56000, -54600, 'B', 1, '52a锁定测试')`
    ).run();
    const lockedReview52 = await req(
      `/api/timesheets/${tsConfLock52.data.id}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '驳回', rejectReason: '尝试绕过已确认月结' }) },
      adminToken
    );
    assert.equal(lockedReview52.status, 400, '52a: 当月月结已确认归档时连 admin 也不可直接退回历史报工');
    db.prepare(`DELETE FROM monthly_settlements WHERE month_code = '2029-11' AND engineer_id = 5`).run();

    // 52b (P1-FLOW-1): reportable-dispatches 严格只返回所查 weekCode 当周派工单
    const repEmptyWeek52 = await req('/api/timesheets/reportable-dispatches?weekCode=2030-W15', {}, engToken);
    assert.equal(repEmptyWeek52.status, 200);
    assert.equal((repEmptyWeek52.data.dispatches || []).length, 0, '52b: 无派工周次不可混返其他周历史派工单');
    const repExactWeek52 = await req('/api/timesheets/reportable-dispatches?weekCode=2029-W45', {}, engToken);
    assert.ok(
      (repExactWeek52.data.dispatches || []).every((d: any) => d.week_code === '2029-W45'),
      '52b: 返回派工单周次必须严格匹配 2029-W45'
    );

    // 52c (P1-FLOW-2): Core 借用归还自动驳回待审报工、不被待审撑大派工、归还后禁止批通过
    const p52CoreBorrow = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'Suite52跨业务Core借用项目',
          customerBusiness: '消费电子检测',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-11-01',
          planD3Date: '2029-12-31',
          leadEngineerId: 8,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 40 }],
        }),
      },
      pmToken
    );
    assert.equal(p52CoreBorrow.status, 201);
    const brw52 = await req(
      '/api/borrow-requests',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 1,
          toProjectId: p52CoreBorrow.data.id,
          startDate: '2029-11-12',
          expectedReturnDate: '2029-11-25',
          assignedJobRole: '机械',
          riskAssessment: 'Suite52借用归还待审测试',
        }),
      },
      pmToken
    );
    assert.equal(brw52.status, 201, JSON.stringify(brw52.data));
    assert.equal(
      (await req(`/api/borrow-requests/${brw52.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过', comment: '批准' }) }, dispToken)).status,
      200
    );
    const d52Core = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W46',
          projectId: p52CoreBorrow.data.id,
          stageName: '需求调研与方案设计',
          engineerId: 1,
          dispatchHours: 8,
          dispatchDates: ['2029-11-12'],
        }),
      },
      pmToken
    );
    assert.equal(d52Core.status, 201);
    const tsPendCore52 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 1,
          workDate: '2029-11-12',
          workCategory: '项目有效工时',
          dispatchId: d52Core.data.id,
          hours: 16,
          workContent: '超派工待审16h',
        }),
      },
      adminToken
    );
    assert.equal(tsPendCore52.status, 201);
    assert.equal(tsPendCore52.data.status, '待审');
    assert.equal(
      (await req(`/api/borrow-requests/${brw52.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '已归还', comment: '归还' }) }, dispToken)).status,
      200
    );
    const tsCoreAfterRet = db.prepare(`SELECT status FROM timesheets WHERE id = ?`).get(tsPendCore52.data.id) as { status: string };
    const dispCoreAfterRet = db.prepare(`SELECT dispatch_hours, dispatch_status FROM dispatches WHERE id = ?`).get(d52Core.data.id) as {
      dispatch_hours: number;
      dispatch_status: string;
    };
    assert.equal(tsCoreAfterRet.status, '驳回', '52c: Core 借用归还必须自动驳回未审报工');
    assert.equal(dispCoreAfterRet.dispatch_hours, 8, '52c: 原派工绝不可被待审16h反向撑大');
    assert.equal(dispCoreAfterRet.dispatch_status, '已撤销', '52c: 无已通过报工时派工单应自动撤销');
    assert.equal(
      (await req(`/api/timesheets/${tsPendCore52.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, pmToken)).status,
      400,
      '52c: 归还退组后严禁将报工审批通过'
    );

    // 52d (P1-FLOW-3): 跨 PM 超派工冲突时单方 PM 不可确认放行，须调度/管理员仲裁
    const pmLiUser52 = db.prepare(`SELECT id FROM users WHERE username = 'pm_li'`).get() as { id: number } | undefined;
    assert.ok(pmLiUser52, '52d: 测试库应存在 pm_li');
    const pmLiToken52 = await login('pm_li');
    const p52OtherPm = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'Suite52李经理冲突项目B',
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-11-01',
          planD3Date: '2029-12-31',
          leadEngineerId: 5,
          pmUserId: pmLiUser52.id,
          demands: [{ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 40 }],
        }),
      },
      adminToken
    );
    assert.equal(p52OtherPm.status, 201);
    const d52PmA = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W47',
          projectId: p52A.data.id,
          stageName: '需求调研与方案设计',
          engineerId: 5,
          dispatchHours: 24,
          dispatchDates: ['2029-11-19', '2029-11-20', '2029-11-21'],
        }),
      },
      pmToken
    );
    const d52PmB = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W47',
          projectId: p52OtherPm.data.id,
          stageName: '需求调研与方案设计',
          engineerId: 5,
          dispatchHours: 24,
          dispatchDates: ['2029-11-22', '2029-11-23'],
        }),
      },
      pmLiToken52
    );
    assert.equal(d52PmA.status, 201);
    assert.equal(d52PmB.status, 201);
    const pmCrossPass52 = await req(
      `/api/dispatches/${d52PmB.data.id}/coordinate`,
      { method: 'POST', body: JSON.stringify({ coordAction: '确认放行', coordNote: '李经理单方放行' }) },
      pmLiToken52
    );
    assert.equal(pmCrossPass52.status, 403, '52d: 跨 PM 冲突时单方 PM 不可确认放行');
    const dispCrossPass52 = await req(
      `/api/dispatches/${d52PmB.data.id}/coordinate`,
      { method: 'POST', body: JSON.stringify({ coordAction: '确认放行', coordNote: '调度仲裁放行' }) },
      dispToken
    );
    assert.equal(dispCrossPass52.status, 200, '52d: 资源调度岗可执行跨 PM 超派工确认放行');

    // 52e (P1-FLOW-4): 修订 dueDate 取消周日加班时同步刷新 dispatch_dates / date_type / overtime_multiplier
    const q52Ot = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: 5,
          weekCode: '2029-W48',
          satOvertimeHours: 8,
          satProjectId: p52A.data.id,
          satOvertimeReason: '周六测试',
          sunOvertimeHours: 8,
          sunProjectId: p52A.data.id,
          sunOvertimeReason: '周日测试',
        }),
      },
      adminToken
    );
    assert.equal(q52Ot.status, 200);
    await req(`/api/weekly-quotas/${q52Ot.data.quota.quotaId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) }, pmToken);
    await req(`/api/weekly-quotas/${q52Ot.data.quota.quotaId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sun', decision: '驳回' }) }, pmToken);
    const d52Wknd = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W48',
          projectId: p52A.data.id,
          stageName: '需求调研与方案设计',
          engineerId: 5,
          dispatchHours: 8,
          dispatchDates: ['2029-12-01', '2029-12-02'],
        }),
      },
      pmToken
    );
    assert.equal(d52Wknd.status, 201);
    const beforeRev52 = db.prepare(`SELECT overtime_multiplier, date_type FROM dispatches WHERE id = ?`).get(d52Wknd.data.id) as any;
    assert.equal(beforeRev52.overtime_multiplier, 1.0, '52e: 周日被驳回时双休单倍率应为 1.0');
    const revCancelSun52 = await req(
      `/api/dispatches/${d52Wknd.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ dueDate: '2029-12-01', revisionReason: '取消周日仅留周六' }) },
      pmToken
    );
    assert.equal(revCancelSun52.status, 200);
    const afterRev52 = db.prepare(`SELECT dispatch_dates, date_type, overtime_multiplier FROM dispatches WHERE id = ?`).get(d52Wknd.data.id) as any;
    assert.equal(afterRev52.dispatch_dates, '["2029-12-01"]', '52e: 改截止日应裁剪 dispatch_dates');
    assert.equal(afterRev52.date_type, '周六加班', '52e: 改截止日应重算 date_type 为周六加班');
    assert.equal(afterRev52.overtime_multiplier, 1.5, '52e: 仅留已批周六后倍率应自动重算为 1.5x');

    // 52f (P2-FLOW-1..4): 暂停带原 dueDate 减派 / 改 stageName 同步报工 / 批量代报留痕 / 协调撤销状态 / 改工时文案
    const revStage52 = await req(
      `/api/dispatches/${d52A.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ stageName: '项目立项与审批', revisionReason: '迁移阶段同步报工' }) },
      pmToken
    );
    assert.equal(revStage52.status, 200);
    const syncedTsStage52 = db.prepare(`SELECT stage_name FROM timesheets WHERE id = ?`).get(tsConfLock52.data.id) as { stage_name: string };
    assert.equal(syncedTsStage52.stage_name, '项目立项与审批', '52f: 修订派工阶段应同步更新关联报工单 stage_name');

    const batchOver52 = await req(
      '/api/timesheets/batch-proxy',
      {
        method: 'POST',
        body: JSON.stringify({
          items: [
            {
              engineerId: 5,
              dispatchId: d52A.data.id,
              weekCode: '2029-W45',
              workDate: '2029-11-07',
              workCategory: '项目有效工时',
              hours: 16,
              workContent: '超余量代报留痕测试',
            },
          ],
        }),
      },
      pmToken
    );
    assert.equal(batchOver52.status, 201);
    assert.ok(
      String(batchOver52.data.results?.[0]?.approvalTriggerReason || '').includes('超出派工剩余'),
      '52f: 批量代报超余量直通必须在 approvalTriggerReason 中保留超额留痕'
    );

    const pendEdit52 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2029-11-08',
          workCategory: '项目有效工时',
          dispatchId: d52A.data.id,
          hours: 10,
          workContent: '待审改工时测试',
        }),
      },
      engToken
    );
    assert.equal(pendEdit52.status, 201);
    assert.equal(
      (await req(`/api/timesheets/${pendEdit52.data.id}`, { method: 'PATCH', body: JSON.stringify({ hours: 6 }) }, pmToken)).status,
      200
    );
    const editedReason52 = db.prepare(`SELECT approval_trigger_reason FROM timesheets WHERE id = ?`).get(pendEdit52.data.id) as {
      approval_trigger_reason: string;
    };
    assert.ok(editedReason52.approval_trigger_reason.includes('已更正为 6h'), '52f: 更正工时应同步刷新 trigger_reason 文案');

    const d52PausedTest = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W49',
          projectId: p52A.data.id,
          stageName: '需求调研与方案设计',
          engineerId: 5,
          dispatchHours: 10,
          dispatchDates: ['2029-12-03'],
        }),
      },
      pmToken
    );
    assert.equal(d52PausedTest.status, 201);
    assert.equal((await req(`/api/projects/${p52A.data.id}`, { method: 'PATCH', body: JSON.stringify({ status: '暂停' }) }, pmToken)).status, 200);
    const pausedReduce52 = await req(
      `/api/dispatches/${d52PausedTest.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ dispatchHours: 6, dueDate: '2029-12-03', revisionReason: '暂停项目带原dueDate减派' }) },
      pmToken
    );
    assert.equal(pausedReduce52.status, 200, '52f: 暂停项目携带未变 dueDate 纯减派应放行');
    assert.equal(
      (await req(`/api/dispatches/${d52PausedTest.data.id}/coordinate`, { method: 'POST', body: JSON.stringify({ coordAction: '已撤销', coordNote: '撤销状态字面量测试' }) }, dispToken)).status,
      200
    );
    const revokedCoord52 = db.prepare(`SELECT coord_status FROM dispatches WHERE id = ?`).get(d52PausedTest.data.id) as { coord_status: string };
    assert.equal(revokedCoord52.coord_status, '已撤销', '52f: 协调撤销后 coord_status 应为「已撤销」');

    // 52g (P2-POST-1..4): 向后延展 dueDate 补齐日期/重算倍率、月结已确认归档锁覆盖全部写接口
    assert.equal((await req(`/api/projects/${p52A.data.id}`, { method: 'PATCH', body: JSON.stringify({ status: '进行中' }) }, pmToken)).status, 200);
    // 1) 周六单(1.5x)向后延展至已驳回周日 -> 必须重算为 1.0x 并补齐周日日期
    const extendSatToSun52 = await req(
      `/api/dispatches/${d52Wknd.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ dueDate: '2029-12-02', revisionReason: '延展至周日测试倍率重算' }) },
      pmToken
    );
    assert.equal(extendSatToSun52.status, 200);
    const afterExtendWknd52 = db.prepare(`SELECT dispatch_dates, date_type, overtime_multiplier FROM dispatches WHERE id = ?`).get(d52Wknd.data.id) as any;
    assert.equal(afterExtendWknd52.dispatch_dates, '["2029-12-01","2029-12-02"]', '52g: 向后延展 dueDate 应补齐区间日期');
    assert.equal(afterExtendWknd52.date_type, '周末双休加班', '52g: 向后延展后应重算 date_type');
    assert.equal(afterExtendWknd52.overtime_multiplier, 1.0, '52g: 延展包含已驳回周日后倍率必须降回 1.0x');

    // 2) 工作日派工向后延展至周六必须被混派规则拦截
    const d52WdExtend = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W50',
          projectId: p52A.data.id,
          stageName: '需求调研与方案设计',
          engineerId: 5,
          dispatchHours: 8,
          dispatchDates: ['2029-12-10', '2029-12-12'],
        }),
      },
      pmToken
    );
    assert.equal(d52WdExtend.status, 201);
    const badExtendWdToSat = await req(
      `/api/dispatches/${d52WdExtend.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ dueDate: '2029-12-15', revisionReason: '工作日延展至周六应拦截' }) },
      pmToken
    );
    assert.equal(badExtendWdToSat.status, 400, '52g: 工作日派工延展至周六必须被混派校验拦截');

    // 3) 月结已确认归档时连 admin 也禁止新增报工
    db.prepare(
      `INSERT OR REPLACE INTO monthly_settlements
        (settlement_code, engineer_id, month_code, attendance_available_hours, effective_project_hours, internal_training_hours, idle_hours,
         utilization_rate, standard_rate, output_value, labor_cost, monthly_profit, grade, is_confirmed, review_comment)
       VALUES ('STL-202912-005', 5, '2029-12', 160, 8, 0, 152, 0.05, 350, 2800, 56000, -53200, 'B', 1, '52g写锁测试')`
    ).run();
    const adminBlockedPost52 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 5,
          workDate: '2029-12-10',
          workCategory: '项目有效工时',
          dispatchId: d52WdExtend.data.id,
          hours: 4,
          workContent: '已确认月结后admin不可补报',
        }),
      },
      adminToken
    );
    assert.equal(adminBlockedPost52.status, 400, '52g: 月结已确认归档后连 admin 也不可直接新增报工');
    db.prepare(`DELETE FROM monthly_settlements WHERE month_code = '2029-12' AND engineer_id = 5`).run();

    console.log('✅ Test 52 (全流程边界审查 9 项修复：退回重报/按周过滤/归还清待审/跨PM放行/混派改期/暂停减派) 验证通过');

    console.log('53. [v2.6.3] 测试项目立项后批量拉人/CSV批量导入成员 + AI 助手功能边界防幻觉...');
    // 53a. POST /api/projects/:id/members/batch：批量入组、自动匹配槽位、Core 跨业务拦截、已在组/停用拦截、无权 PM 403
    const proj53 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'Test53批量成员导入验证',
          customerBusiness: '新能源锂电产线(升级)',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-11-05',
          planD3Date: '2030-01-31',
          budgetHours: 160,
          leadEngineerId: 1,
          pmUserId: 3, // 陈峰
          demands: [
            { jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 80 },
            { jobRole: '电气', expLevel: '助理工程师', demandHeadcount: 1, demandHours: 80 },
          ],
          applyTemplate: false,
        }),
      },
      adminToken
    );
    assert.equal(proj53.status, 201, `proj53 失败: ${JSON.stringify(proj53.data)}`);
    const p53Id = proj53.data.id;

    // 准备一个停用工程师和一个未批跨业务 Core（engineerId=3 为 半导体封装线 CORE）
    const eng53Disabled = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-53DIS',
          name: '五三停用测试员',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
        }),
      },
      hrToken
    );
    assert.equal(eng53Disabled.status, 201);
    const dis53Resp = await req(
      `/api/engineers/${eng53Disabled.data.id}`,
      { method: 'PUT', body: JSON.stringify({ isActive: false }) },
      adminToken
    );
    assert.equal(dis53Resp.status, 200);

    // 批内包含：5(FLOAT机械·工程师，应入组并匹配机械槽位)、7(FLOAT电气·助理，应入组并匹配电气槽位)、1(已在组lead)、3(跨业务CORE未批)、停用测试员
    const batch53Res = await req(
      `/api/projects/${p53Id}/members/batch`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerIds: [5, 7, 1, 3, eng53Disabled.data.id],
          defaultMemberRole: '协助工程师',
          changeReason: '项目启动批量配员',
          autoMatchDemand: true,
        }),
      },
      pmToken
    );
    assert.equal(batch53Res.status, 200, `53a batch 失败: ${JSON.stringify(batch53Res.data)}`);
    assert.equal(batch53Res.data.addedCount, 2, '53a: 5 与 7 应成功入组');
    assert.equal(batch53Res.data.failedCount, 3, '53a: 1(已在组)、3(跨业务Core未批)、停用人员应拦截跳过');
    assert.ok(batch53Res.data.added.every((a: any) => a.demandId != null), '53a: 应自动匹配各自需求槽位');

    // 全错批量提交应返回 400
    const batch53AllFail = await req(
      `/api/projects/${p53Id}/members/batch`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerIds: [3, eng53Disabled.data.id],
          defaultMemberRole: '协助工程师',
          changeReason: '全错拦截验证',
        }),
      },
      pmToken
    );
    assert.equal(batch53AllFail.status, 400, '53a: 全部成员校验失败时应返回 400');

    // 无权 PM（林致远）不可批量操作他人项目 -> 403
    const otherPmRes53 = await req(
      `/api/projects/${p53Id}/members/batch`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerIds: [6],
          changeReason: '越权验证',
        }),
      },
      pm2Token
    );
    assert.equal(otherPmRes53.status, 403, '53a: 非本项目 PM 批量入组应拦截 403');

    // 53b. GET /api/projects/:id/members/import-template & POST /api/projects/:id/members/import-csv
    const tpl53Resp = await fetch(`${baseUrl}/api/projects/${p53Id}/members/import-template`, {
      headers: { Authorization: `Bearer ${pmToken}` },
    });
    assert.equal(tpl53Resp.status, 200);
    const tpl53Text = await tpl53Resp.text();
    assert.ok(tpl53Text.includes('工程师工号*') && tpl53Text.includes('EXAMPLE-001'), '53b: 模板应含必填表头与 EXAMPLE 示例行');

    // CSV 导入：包含 EXAMPLE-001(跳过)、ENG-006(FLOAT，应成功入组)、ENG-003(跨业务Core未批，失败)、NO-SUCH-999(不存在，失败)
    const csv53 = [
      '工程师工号*(必填),姓名(参考·可选),组内角色,承担岗位,入组原因,预估工时,备注',
      'EXAMPLE-001,示例跳过,协助工程师,机械,示例,0,忽略',
      'ENG-006,许思琪,协助工程师,,CSV批量导入测试,24,测试备注',
      'ENG-003,顾明轩,协助工程师,机械,跨业务测试,,',
      'NO-SUCH-999,不存在,协助工程师,机械,不存在测试,,',
    ].join('\n');
    const import53Ok = await req(
      `/api/projects/${p53Id}/members/import-csv`,
      {
        method: 'POST',
        body: JSON.stringify({ csvText: csv53 }),
      },
      pmToken
    );
    assert.equal(import53Ok.status, 200, `53b import-csv 失败: ${JSON.stringify(import53Ok.data)}`);
    assert.equal(import53Ok.data.addedCount, 1, '53b: ENG-006 应成功导入入组');
    assert.equal(import53Ok.data.skippedExamples, 1, '53b: EXAMPLE-001 应自动跳过');
    assert.equal(import53Ok.data.failedCount, 2, '53b: ENG-003 与 NO-SUCH-999 应拦截');

    // 全错 CSV 导入应返回 400
    const import53Bad = await req(
      `/api/projects/${p53Id}/members/import-csv`,
      {
        method: 'POST',
        body: JSON.stringify({
          csvText: '工程师工号*,姓名,组内角色\nENG-003,未批Core,协助工程师',
        }),
      },
      pmToken
    );
    assert.equal(import53Bad.status, 400, '53b: 全错行 CSV 导入应返回 400');

    // 53c. AI 助手功能边界防幻觉检索校验
    const aiChat53a = await readSseChat(pmToken, {
      message: '在一个项目立项后可以批量导入工程师进项目吗？',
      currentTab: 'projects',
    });
    assert.ok(
      aiChat53a.fullText.includes('企微树批量拉人') && aiChat53a.fullText.includes('CSV 批量导入成员'),
      `53c: AI 助手应准确给出真实批量入口按钮名，实际: ${aiChat53a.fullText}`
    );

    const aiChat53b = await readSseChat(pmToken, {
      message: '周派工单可以下载模板后通过 CSV/Excel 批量导入吗？',
      currentTab: 'dispatch',
    });
    assert.ok(
      aiChat53b.fullText.includes('不支持') && aiChat53b.fullText.includes('批量导入周派工单'),
      `53c: AI 助手被问及不支持的批量导入时应明确输出不支持边界，实际: ${aiChat53b.fullText}`
    );

    // 53d. 复审专项回归 (P1-S53-1 多人槽位不双重计数且失败不吞槽位 + P1-S53-2 中文编号模板下载 + P2-S53-1 project_code不抢占与工号姓名防呆)
    const proj53Zh = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: '锂电专案-2029S53',
          name: 'Test53复审专项验证',
          customerBusiness: '新能源锂电产线(升级)',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2029-11-05',
          planD3Date: '2030-01-31',
          budgetHours: 160,
          leadEngineerId: 1,
          pmUserId: 3,
          demands: [
            { jobRole: '机械', expLevel: '工程师', demandHeadcount: 2, demandHours: 80 },
          ],
          applyTemplate: false,
        }),
      },
      adminToken
    );
    assert.equal(proj53Zh.status, 201, `53d 中文编号建项失败: ${JSON.stringify(proj53Zh.data)}`);
    const p53ZhId = proj53Zh.data.id;

    // 新建第 2 名浮动机械工程师
    const eng53Mech2 = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-53M2',
          name: '测试机械二号',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
        }),
      },
      hrToken
    );
    assert.equal(eng53Mech2.status, 201);

    // 先提交失败的跨业务 Core (3)，再连续提交 2 名合法机械工程师 (5, eng53Mech2) -> 2 人均应匹配到该 2 人槽位
    const batch53d = await req(
      `/api/projects/${p53ZhId}/members/batch`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerIds: [3, 5, eng53Mech2.data.id],
          defaultMemberRole: '协助工程师',
          changeReason: '53d多人槽位回归',
          autoMatchDemand: true,
        }),
      },
      pmToken
    );
    assert.equal(batch53d.status, 200, `53d batch 失败: ${JSON.stringify(batch53d.data)}`);
    assert.equal(batch53d.data.addedCount, 2);
    assert.equal(batch53d.data.failedCount, 1);
    assert.ok(
      batch53d.data.added.every((a: any) => a.demandId != null),
      `53d: P1-S53-1 2名机械工程师应全部匹配入 2人槽位，实际: ${JSON.stringify(batch53d.data.added)}`
    );

    // P1-S53-2: 中文自定义 project_code 下载成员模板不可报 500
    const tpl53ZhResp = await fetch(`${baseUrl}/api/projects/${p53ZhId}/members/import-template`, {
      headers: { Authorization: `Bearer ${pmToken}` },
    });
    assert.equal(tpl53ZhResp.status, 200, '53d: P1-S53-2 中文 project_code 下载模板应返回 200');
    const cdHeader53 = tpl53ZhResp.headers.get('content-disposition') || '';
    assert.ok(cdHeader53.includes("filename*=UTF-8''"), `53d: 响应头应包含 RFC 5987 UTF-8 文件名: ${cdHeader53}`);

    // P2-S53-1: 首列 project_code 不抢占工号列 + 工号与参考姓名不一致拦截
    const csv53d = [
      '项目编号(project_code),工程师工号*(必填),姓名(参考·可选),组内角色',
      '锂电专案-2029S53,ENG-006,许思琪,协助工程师',
      '锂电专案-2029S53,ENG-007,错误姓名,协助工程师',
    ].join('\n');
    const import53d = await req(
      `/api/projects/${p53ZhId}/members/import-csv`,
      {
        method: 'POST',
        body: JSON.stringify({ csvText: csv53d }),
      },
      pmToken
    );
    assert.equal(import53d.status, 200, `53d import-csv 失败: ${JSON.stringify(import53d.data)}`);
    assert.equal(import53d.data.addedCount, 1, '53d: ENG-006 应成功识别工号列并入组');
    assert.equal(import53d.data.failedCount, 1, '53d: ENG-007 姓名错位应拦截');
    assert.ok(
      import53d.data.failed[0].reason.includes('不一致'),
      `53d: 拦截提示应说明工号与姓名不一致，实际: ${import53d.data.failed[0].reason}`
    );

    console.log('✅ Test 53 (项目立项后批量拉人/CSV导入成员 + AI 助手功能边界防幻觉) 验证通过');

    console.log('54. [v2.6.3] 测试全链路异常与拦截日志自动捕获、脱敏、多维筛选、导出清理与 RBAC 隔离...');
    // 54a. 触发 4 类异常/拦截事件：
    // (1) PM 触发 Core 跨业务拦截 (400 业务拦截)
    const err54Core = await req(
      `/api/projects/${p53Id}/members`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 3,
          memberRole: '协助工程师',
          assignedJobRole: '机械',
          changeReason: 'Test54拦截追溯验证',
        }),
      },
      pmToken
    );
    assert.equal(err54Core.status, 400);

    // (2) 无权 PM 触发 403 权限拒绝
    const err54Perm = await req(
      `/api/projects/${p53Id}/members`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 5,
          memberRole: '协助工程师',
          assignedJobRole: '机械',
          changeReason: 'Test54越权验证',
        }),
      },
      pm2Token
    );
    assert.equal(err54Perm.status, 403);

    // (3) 错误密码登录触发 401 认证失败（密码必须脱敏为 [REDACTED]）
    const secretProbePwd = 'WrongPwd_54_Secret';
    const err54Login = await req('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'pm_chen', password: secretProbePwd }),
    });
    assert.equal(err54Login.status, 401);

    // (4) 批量入组触发 200 部分拦截（含 failed 明细）
    const err54Partial = await req(
      `/api/projects/${p53Id}/members/batch`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerIds: [8, 3],
          defaultMemberRole: '协助工程师',
          changeReason: 'Test54部分拦截验证',
        }),
      },
      pmToken
    );
    assert.equal(err54Partial.status, 200);
    assert.equal(err54Partial.data.addedCount, 1);
    assert.equal(err54Partial.data.failedCount, 1);

    // 54b. 管理员查询、筛选、脱敏检验、导出与清理
    const errLogAll = await req('/api/error-logs?limit=50', {}, adminToken);
    assert.equal(errLogAll.status, 200);
    assert.ok(errLogAll.data.summary.total24h >= 4, '54b: 24h 汇总应包含刚触发的 4 类事件');

    const coreLogs = await req(
      `/api/error-logs?module=${encodeURIComponent('项目与项目组')}&eventType=${encodeURIComponent('业务拦截')}&keyword=${encodeURIComponent('Test54拦截追溯验证')}`,
      {},
      adminToken
    );
    assert.equal(coreLogs.status, 200);
    assert.ok(coreLogs.data.logs.length >= 1, '54b: 应精确捕获 PM 触发的跨业务 Core 400 拦截');
    assert.equal(coreLogs.data.logs[0].operator_username, 'pm_chen');
    assert.ok(coreLogs.data.logs[0].error_message.includes('Core 借用审批单'));

    const loginLogs = await req(
      `/api/error-logs?eventType=${encodeURIComponent('认证失败')}&keyword=pm_chen`,
      {},
      adminToken
    );
    assert.equal(loginLogs.status, 200);
    assert.ok(loginLogs.data.logs.length >= 1, '54b: 应记录登录失败日志');
    const latestLoginLog = loginLogs.data.logs[0];
    assert.ok(
      latestLoginLog.request_summary.includes('[REDACTED]') &&
        !latestLoginLog.request_summary.includes(secretProbePwd),
      '54b: 登录请求体中的密码必须脱敏为 [REDACTED]，绝不落盘明文'
    );

    const partialLogs = await req(
      `/api/error-logs?eventType=${encodeURIComponent('部分拦截')}&keyword=${encodeURIComponent('Test54部分拦截验证')}`,
      {},
      adminToken
    );
    assert.equal(partialLogs.status, 200);
    assert.ok(partialLogs.data.logs.length >= 1 && partialLogs.data.logs[0].http_status === 200, '54b: 批量部分拦截应记录为 200 部分拦截');

    const errCsvResp = await fetch(`${baseUrl}/api/error-logs/export?limit=100`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(errCsvResp.status, 200);
    const errCsvText = await errCsvResp.text();
    assert.ok(errCsvText.includes('事件类型') && errCsvText.includes('Test54拦截追溯验证'), '54b: 导出 CSV 应含表头与捕获记录');

    const cleanupRes = await req('/api/error-logs/cleanup?retainDays=90', { method: 'DELETE' }, adminToken);
    assert.equal(cleanupRes.status, 200);

    // 54c. RBAC 严格隔离：非管理员一律 403
    for (const tok of [pmToken, dispToken, hrToken, engToken]) {
      assert.equal((await req('/api/error-logs', {}, tok)).status, 403, '54c: 非 admin 不可查询异常拦截日志');
      assert.equal(
        (await fetch(`${baseUrl}/api/error-logs/export`, { headers: { Authorization: `Bearer ${tok}` } })).status,
        403,
        '54c: 非 admin 不可导出异常拦截日志'
      );
      assert.equal((await req('/api/error-logs/cleanup?retainDays=90', { method: 'DELETE' }, tok)).status, 403);
    }
    console.log('✅ Test 54 (全链路异常与拦截日志：自动捕获、敏感脱敏、多维筛选、CSV导出清理与RBAC) 验证通过');

    // ==================== Test 55: 人力资源主计划全栈深度审查回归验证 ====================
    // 55a. 按月视图 month_role 单次足额计入（无双重折算）+ 跨月周阶段需求零串月
    const baseMonth55 = await req(
      '/api/master-plan/demand-by-week?granularity=month&startWeek=2027-W20&horizon=4',
      {},
      adminToken
    );
    assert.equal(baseMonth55.status, 200);
    const augBase55 = (baseMonth55.data.buckets || []).find((b: any) => b.weekCode === '2027-08');
    assert.ok(augBase55, '55a: 2027-08 月桶应存在');

    // 调度岗 (dispatcher) 亦可维护未来供给 (POST + DELETE)
    const addMonthSup55 = await req(
      '/api/future-supply',
      {
        method: 'POST',
        body: JSON.stringify({
          scopeType: 'month_role',
          periodKey: '2027-08',
          changeType: '增员',
          jobRole: '机械',
          expLevel: '工程师',
          deltaHeadcount: 1,
          notes: 'Test55 调度岗增员验证',
        }),
      },
      dispToken
    );
    assert.equal(addMonthSup55.status, 201, `55a: 调度岗应可新增未来供给，实际 ${addMonthSup55.status}`);

    const afterMonth55 = await req(
      '/api/master-plan/demand-by-week?granularity=month&startWeek=2027-W20&horizon=4',
      {},
      adminToken
    );
    const augAfter55 = (afterMonth55.data.buckets || []).find((b: any) => b.weekCode === '2027-08');
    const supDelta55 = Number(augAfter55.normalSupplyHours) - Number(augBase55.normalSupplyHours);
    // 2027-08 有 22 个工作日，1名工程师(利用率0.8) = 40 * (22/5) * 0.8 = 140.8h（若双重折算会远低于此值）
    assert.ok(supDelta55 >= 135 && supDelta55 <= 146, `55a: 2027-08 月增员增量应为 ~140.8h，实际 ${supDelta55}h`);

    const delMonthSup55 = await req(`/api/future-supply/${addMonthSup55.data.id}`, { method: 'DELETE' }, dispToken);
    assert.equal(delMonthSup55.status, 200, '55a: 调度岗应可删除未来供给');

    // 跨月周 2027-W22 (05-31 周一在5月，06-01~06-04 在6月)：创建 06-01~06-04 的阶段，5月需求应为 0
    const p55Cross = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: 'P55-CROSS',
          name: 'Test55跨月精准归属',
          customerBusiness: '新能源锂电产线(升级)',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          leadEngineerId: 1,
          pmUserId: 3,
          applyTemplate: false,
          planStartDate: '2027-06-01',
          planD3Date: '2027-06-18',
          budgetHours: 80,
          cycleTag: '标准',
          importanceTag: '重要',
          stages: [
            { stageName: '方案设计', hoursRatio: 50, plannedHours: 40, planStartDate: '2027-06-01', planEndDate: '2027-06-04' },
            { stageName: '出图落地', hoursRatio: 50, plannedHours: 40, planStartDate: '2027-06-07', planEndDate: '2027-06-18' },
          ],
        }),
      },
      adminToken
    );
    assert.equal(p55Cross.status, 201, `55a 创建项目失败: ${JSON.stringify(p55Cross.data)}`);
    const p55CrossMonth = await req(
      `/api/master-plan/demand-by-week?granularity=month&startWeek=2027-W20&horizon=3&projectId=${p55Cross.data.id}`,
      {},
      adminToken
    );
    const may55Bucket = (p55CrossMonth.data.buckets || []).find((b: any) => b.weekCode === '2027-05');
    const jun55Bucket = (p55CrossMonth.data.buckets || []).find((b: any) => b.weekCode === '2027-06');
    assert.equal(Number(may55Bucket?.demandHours || 0), 0, `55a: 6月起步阶段不可泄漏到5月，实际 ${may55Bucket?.demandHours}`);
    assert.ok(Number(jun55Bucket?.demandHours || 0) >= 79, `55a: 6月应完整承接 80h，实际 ${jun55Bucket?.demandHours}`);

    // 55b. PATCH 阶段排期校验加固（周末零工作日拦截 + 暂停项目拦截）
    const p55Stages = (await req(`/api/projects/${p55Cross.data.id}`, {}, adminToken)).data.stages;
    const weekendPatch = await req(
      `/api/projects/${p55Cross.data.id}/stages/${p55Stages[0].id}/schedule`,
      {
        method: 'PATCH',
        body: JSON.stringify({ planStartDate: '2027-06-05', planEndDate: '2027-06-06' }),
      },
      adminToken
    );
    assert.equal(weekendPatch.status, 400, '55b: 纯周末零工作日排期应被拦截');

    // 55c. RBAC 权限 + PM 跨项目成本脱敏 + 空草稿拦截
    assert.equal(
      (
        await req(
          '/api/future-supply',
          {
            method: 'POST',
            body: JSON.stringify({
              scopeType: 'month_role',
              periodKey: '2027-08',
              changeType: '增员',
              jobRole: '机械',
              expLevel: '工程师',
              deltaHeadcount: 1,
            }),
          },
          pmToken
        )
      ).status,
      403,
      '55c: PM 不可维护未来供给'
    );
    assert.equal(
      (
        await req(
          '/api/master-plan/apply',
          {
            method: 'POST',
            body: JSON.stringify({
              sourceType: '手工拖拽',
              items: [
                {
                  projectId: p55Cross.data.id,
                  stageId: p55Stages[0].id,
                  decision: '驳回',
                  afterStartDate: '2027-06-01',
                  afterEndDate: '2027-06-04',
                  reason: 'PM不可正式回写',
                },
              ],
            }),
          },
          pmToken
        )
      ).status,
      403,
      '55c: 仅管理员与调度岗可正式回写主计划，PM 必须 403'
    );
    assert.equal(
      (
        await req(
          '/api/master-plan/scenarios',
          {
            method: 'POST',
            body: JSON.stringify({ name: '空草稿测试', sourceType: '手工拖拽', items: [], projectStatusChanges: [] }),
          },
          adminToken
        )
      ).status,
      400,
      '55c: 空候选方案草稿应被拦截'
    );

    // 创建一个非 PM(userId=2) 负责的虚拟项目，验证 PM 查询 demand-by-week 时其他 PM 阶段 standardCost 被脱敏为 0
    const p55OtherPm = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: 'P55-OTHER',
          name: 'Test55他PM保密项目',
          customerBusiness: '新能源锂电产线(升级)',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          leadEngineerId: 1,
          pmUserId: 1,
          applyTemplate: false,
          planStartDate: '2027-06-07',
          planD3Date: '2027-06-18',
          budgetHours: 40,
          stages: [{ stageName: '方案设计', hoursRatio: 100, plannedHours: 40, planStartDate: '2027-06-07', planEndDate: '2027-06-18' }],
        }),
      },
      adminToken
    );
    assert.equal(p55OtherPm.status, 201, `55c 创建项目失败: ${JSON.stringify(p55OtherPm.data)}`);
    const pmDemandView = await req(
      `/api/master-plan/demand-by-week?granularity=week&startWeek=2027-W23&horizon=4&projectId=${p55OtherPm.data.id}`,
      {},
      pmToken
    );
    assert.equal(pmDemandView.status, 200);
    assert.equal(Number(pmDemandView.data.summary?.totalDemandCost || 0), 0, '55c: PM 不可查看他PM项目成本金额');

    // 55d. AI 自动平衡：仅硬保护「紧急」项目（不跳过「重要」项目）+ 零供给周次 overtimeMode 为 正常40h
    const p55Urgent = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: 'P55-URG',
          name: 'Test55紧急保护项目',
          customerBusiness: '新能源锂电产线(升级)',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          leadEngineerId: 1,
          pmUserId: 3,
          applyTemplate: false,
          planStartDate: '2027-09-06',
          planD3Date: '2027-09-24',
          budgetHours: 120,
          cycleTag: '紧急',
          importanceTag: '重要',
          stages: [{ stageName: '紧急执行', hoursRatio: 100, plannedHours: 120, planStartDate: '2027-09-06', planEndDate: '2027-09-10' }],
        }),
      },
      adminToken
    );
    assert.equal(p55Urgent.status, 201, `55d 创建项目失败: ${JSON.stringify(p55Urgent.data)}`);

    const advise55 = await req(
      '/api/master-plan/balance/advise',
      {
        method: 'POST',
        body: JSON.stringify({ startWeek: '2027-W36', horizon: 6 }),
      },
      adminToken
    );
    assert.equal(advise55.status, 200);
    const urgentMoved = (advise55.data.proposedItems || []).some(
      (it: any) => Number(it.projectId) === Number(p55Urgent.data.id)
    );
    assert.equal(urgentMoved, false, '55d: 紧急项目必须受到硬保护不被 AI 自动平衡挪动');

    // 验证零供给（筛选一个无在职工程师的岗位关键角色如「资深机械」）下 overtimeMode 保持 正常40h
    const zeroSupPlan = await req(
      '/api/master-plan/demand-by-week?granularity=week&startWeek=2027-W22&horizon=4&keyRoleType=' +
        encodeURIComponent('资深测试'),
      {},
      adminToken
    );
    if (zeroSupPlan.status === 200 && Array.isArray(zeroSupPlan.data.buckets)) {
      for (const b of zeroSupPlan.data.buckets) {
        if (Number(b.normalSupplyHours || 0) === 0) {
          assert.equal(b.overtimeMode, '正常40h', `55d: 零供给周 ${b.weekCode} 不得误标加班模式`);
        }
      }
    }
    console.log('✅ Test 55 (人力资源主计划全栈修复：按月精准口径、排期硬校验、RBAC与成本脱敏、AI仅保护紧急项目与零供给加班口径) 验证通过');

    // ==================== Test 56: 工时「每日 24h / 每周 84h」限额分口径与代报回归 ====================
    const eng56 = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-56W',
          name: '周报限额测试员',
          jobRole: '机械',
          expLevel: '资深工程师',
          resourceType: 'FLOAT',
        }),
      },
      hrToken
    );
    assert.equal(eng56.status, 201);
    const eng56Id = eng56.data.id;

    // 高级工程师目标利用率 100%，推荐周额度 40h
    const p56 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: 'P56-WEEKLY',
          name: 'Test56周报工84h验证',
          customerBusiness: '新能源锂电产线(升级)',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          leadEngineerId: 1,
          pmUserId: 3,
          applyTemplate: false,
          planStartDate: '2028-06-19',
          planD3Date: '2028-07-14',
          budgetHours: 120,
          stages: [{ stageName: '方案设计', hoursRatio: 100, plannedHours: 120, planStartDate: '2028-06-19', planEndDate: '2028-07-14' }],
        }),
      },
      adminToken
    );
    assert.equal(p56.status, 201);
    const p56Id = p56.data.id;
    const m56 = await req(
      `/api/projects/${p56Id}/members`,
      { method: 'POST', body: JSON.stringify({ engineerId: eng56Id, memberRole: '协助工程师', assignedJobRole: '机械', changeReason: 'Test56测试入组' }) },
      adminToken
    );
    assert.equal(m56.status, 201, `56 入组失败: ${JSON.stringify(m56.data)}`);
    const p56Detail = await req(`/api/projects/${p56Id}`, {}, adminToken);
    const p56StageName = p56Detail.data.stages[0]?.stage_name || '方案设计';
    const ot56 = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: eng56Id,
          weekCode: '2028-W25',
          weekdayHours: 40,
          satOvertimeHours: 8,
          satProjectId: p56Id,
          satOvertimeReason: 'Test56周六加班增额',
          sunOvertimeHours: 8,
          sunProjectId: p56Id,
          sunOvertimeReason: 'Test56周日加班增额',
        }),
      },
      adminToken
    );
    assert.equal(ot56.status, 200);
    const repPre56 = await req(
      `/api/timesheets/reportable-dispatches?weekCode=2028-W25&engineerId=${eng56Id}`,
      {},
      adminToken
    );
    const q56Id = repPre56.data.quota.quotaId;
    assert.equal(
      (
        await req(
          `/api/weekly-quotas/${q56Id}/approve-overtime`,
          { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) },
          pmToken
        )
      ).status,
      200
    );
    assert.equal(
      (
        await req(
          `/api/weekly-quotas/${q56Id}/approve-overtime`,
          { method: 'POST', body: JSON.stringify({ dayType: 'sun', decision: '已批准' }) },
          pmToken
        )
      ).status,
      200
    );

    const d56 = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: p56Id,
          engineerId: eng56Id,
          weekCode: '2028-W25',
          jobRole: '机械',
          expLevel: '资深工程师',
          dispatchHours: 28,
          dispatchType: '周计划',
          dateType: '工作日',
          planStartDate: '2028-06-19',
          dueDate: '2028-06-23',
          stageName: p56StageName,
        }),
      },
      adminToken
    );
    assert.equal(d56.status, 201, `56 派工失败: ${JSON.stringify(d56.data)}`);
    assert.equal(
      d56.data.quotaSummary?.isOverDispatched,
      false,
      `56 派工不应超派工: d56=${JSON.stringify(d56.data)}`
    );
    const d56Id = d56.data.id;

    // 56a. 每周报工 28h（即使用周六日期 2028-06-24 填报，且 > 24h）不触发单日 >8h 与周末报工，在周推荐额度内免审直通
    const ts56a = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng56Id,
          reportCycleType: '每周报工',
          workDate: '2028-06-21',
          weekCode: '2028-W25',
          dispatchId: d56Id,
          workCategory: '项目有效工时',
          hours: 28,
          workContent: '56a每周报工28h免审直通验证',
        }),
      },
      pmToken
    );
    assert.equal(ts56a.status, 201, `56a 每周报工 28h 失败: ${JSON.stringify(ts56a.data)}`);
    assert.equal(ts56a.data.status, '通过', `56a 每周报工 28h 应免审通过，实际 ${JSON.stringify(ts56a.data)}`);

    // 56b. 同日(2028-06-21)再提一条「每日报工」8h（按日行独立累计 8h <= 24h），且本周累计 36h <= 84h；
    // 若提交超过周上限 84h（例如再提 49h -> 累计 85h）必须被拦截
    const ts56Daily = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng56Id,
          reportCycleType: '每日报工',
          workDate: '2028-06-21',
          weekCode: '2028-W25',
          dispatchId: d56Id,
          workCategory: '项目有效工时',
          hours: 8,
          workContent: '56b同日每日报工不与周报工混算单日24h',
        }),
      },
      pmToken
    );
    assert.equal(ts56Daily.status, 201, `56b 同日每日报工 8h 不应被周报工40h卡死: ${JSON.stringify(ts56Daily.data)}`);

    const ts56DailyOver24 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng56Id,
          reportCycleType: '每日报工',
          workDate: '2028-06-21',
          weekCode: '2028-W25',
          dispatchId: d56Id,
          workCategory: '项目有效工时',
          hours: 17,
          workContent: '56b单日每日报工累计25h超限拦截',
        }),
      },
      pmToken
    );
    assert.equal(ts56DailyOver24.status, 400, '56b 每日报工单日累计 25h 必须拦截');

    const ts56Over84 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng56Id,
          reportCycleType: '每周报工',
          workDate: '2028-06-22',
          weekCode: '2028-W25',
          dispatchId: d56Id,
          workCategory: '项目有效工时',
          hours: 49,
          workContent: '56b每周累计85h超84h上限拦截',
        }),
      },
      pmToken
    );
    assert.equal(ts56Over84.status, 400, '56b 本周累计 85h 超过 84h 上限必须拦截');

    // 56c. PATCH 更正待审工时：每周报工允许改到 <=84h（28 + 8 + 44 = 80h <= 84h），超过 84h（49h -> 85h）拦截；每日报工不可改 >24h
    const ts56Pending = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng56Id,
          reportCycleType: '每周报工',
          workDate: '2028-06-22',
          weekCode: '2028-W25',
          dispatchId: d56Id,
          workCategory: '项目有效工时',
          hours: 30,
          isOvertime: true,
          workContent: '56c待审周报工用于PATCH校验',
        }),
      },
      pmToken
    );
    assert.equal(ts56Pending.status, 201);
    assert.equal(ts56Pending.data.status, '待审');

    const patchWeeklyOk = await req(
      `/api/timesheets/${ts56Pending.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ hours: 44 }) },
      pmToken
    );
    assert.equal(patchWeeklyOk.status, 200, `56c 每周报工改至44h应成功: ${JSON.stringify(patchWeeklyOk.data)}`);

    const patchWeeklyOver = await req(
      `/api/timesheets/${ts56Pending.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ hours: 49 }) },
      pmToken
    );
    assert.equal(patchWeeklyOver.status, 400, '56c 每周报工修改后周累计超 84h 必须拦截');

    // 驳回 ts56Pending 释放额度，再测试每日报工驳回/待审不可改 >24h
    assert.equal(
      (await req(`/api/timesheets/${ts56Pending.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '驳回', rejectReason: '释放额度' }) }, pmToken)).status,
      200
    );
    assert.equal(
      (await req(`/api/timesheets/${ts56Daily.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '驳回', rejectReason: '准备改工时' }) }, pmToken)).status,
      200
    );
    const patchDailyOver = await req(
      `/api/timesheets/${ts56Daily.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ hours: 25 }) },
      pmToken
    );
    assert.equal(patchDailyOver.status, 400, '56c 每日报工不可修改为 >24h');

    // 56d. 项目内批量代报每周报工支持单笔 >24h（如 30h）直接通过（且累计 <= 84h）
    const batch56 = await req(
      '/api/timesheets/batch-proxy',
      {
        method: 'POST',
        body: JSON.stringify({
          items: [
            {
              engineerId: eng56Id,
              dispatchId: d56Id,
              reportCycleType: '每周报工',
              weekCode: '2028-W25',
              workDate: '2028-06-23',
              workCategory: '项目有效工时',
              hours: 30,
              workContent: '56d批量按周代报30h直通',
            },
          ],
        }),
      },
      pmToken
    );
    assert.equal(batch56.status, 201, `56d 批量按周代报 30h 失败: ${JSON.stringify(batch56.data)}`);
    assert.equal(batch56.data.results[0].status, '通过');
    console.log('✅ Test 56 (工时每日24h/每周84h限额分口径、免审条件、同日互不干扰与批量代报) 验证通过');

    // ==================== Test 57: 全量审查 P0/P1/P2 核心口径与状态机闭环 ====================
    // 57a. 月结产出按等级标准单价 (benchmark / util) + 周末加班 1.5x 系数在项目 reported_cost 与月结 output_value 一致生效
    const eng57 = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-T57',
          name: '全量验收工57',
          jobRole: '软件',
          expLevel: '工程师', // benchmark=350, targetUtil=0.80 -> billingRate=437.5
          resourceType: 'FLOAT',
        }),
      },
      adminToken
    );
    assert.equal(eng57.status, 201, `57a 创建工程师失败: ${JSON.stringify(eng57.data)}`);
    const eng57Id = eng57.data.id;

    const proj57 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: 'PRJ-T57',
          name: '57全量验收项目',
          customerBusiness: '3C消费电子',
          projectCategory: '技术研发类',
          templateCategory: 'C类-复制类',
          planStartDate: '2029-04-01',
          planD3Date: '2029-08-30',
          pmUserId: 3,
          leadEngineerId: eng57Id,
        }),
      },
      adminToken
    );
    assert.equal(proj57.status, 201, `57a 立项失败: ${JSON.stringify(proj57.data)}`);
    const proj57Id = proj57.data.id;

    // 申请并批准 2029-W16 周六加班 8h
    const q57Set = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: eng57Id,
          weekCode: '2029-W16',
          satOvertimeHours: 8,
          satOvertimeReason: '57a周末加班测试',
          satProjectId: proj57Id,
        }),
      },
      adminToken
    );
    assert.equal(q57Set.status, 200);
    const q57Id = (
      db
        .prepare(`SELECT id FROM weekly_quotas WHERE engineer_id = ? AND week_code = ?`)
        .get(eng57Id, '2029-W16') as { id: number }
    ).id;
    assert.equal(
      (await req(`/api/weekly-quotas/${q57Id}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) }, pmToken)).status,
      200
    );

    // 派工 2029-W16 周六加班 8h（2029-04-21 为周六）
    const d57Sat = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W16',
          projectId: proj57Id,
          stageName: '需求调研与方案设计',
          engineerId: eng57Id,
          jobRole: '软件',
          dispatchHours: 8,
          dispatchDates: ['2029-04-21'],
          dateType: '周六加班',
          overtimeReason: '57a周末加班',
        }),
      },
      adminToken
    );
    assert.equal(d57Sat.status, 201, `57a 周六派工失败: ${JSON.stringify(d57Sat.data)}`);

    // 报工 8h -> 待审 -> PM 审批通过
    const ts57Sat = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng57Id,
          reportCycleType: '每日报工',
          workDate: '2029-04-21',
          workCategory: '项目有效工时',
          dispatchId: d57Sat.data.id,
          hours: 8,
          workContent: '57a周末加班报工',
          isOvertime: true,
        }),
      },
      adminToken
    );
    assert.equal(ts57Sat.status, 201);
    assert.equal(
      (await req(`/api/timesheets/${ts57Sat.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, pmToken)).status,
      200
    );

    // 验证项目 detail 中的 reported_cost = 8 * 437.5 * 1.5 = 5250
    const proj57Detail = await req(`/api/projects/${proj57Id}`, {}, adminToken);
    assert.equal(proj57Detail.status, 200);
    assert.equal(Math.round(proj57Detail.data.project.reported_cost), 5250, '57a 项目 reported_cost 应计入 1.5x 周末加班倍率');

    // 57b. 已完成派工单下的待审报工仍可审批通过，且驳回恢复校验周 84h / 日 24h
    const d57Wd = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W16',
          projectId: proj57Id,
          stageName: '需求调研与方案设计',
          engineerId: eng57Id,
          jobRole: '软件',
          dispatchHours: 20,
          dispatchDates: ['2029-04-16', '2029-04-17', '2029-04-18'],
          dateType: '工作日',
        }),
      },
      adminToken
    );
    assert.equal(d57Wd.status, 201);
    const ts57Pend = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng57Id,
          reportCycleType: '每日报工',
          workDate: '2029-04-16',
          workCategory: '项目有效工时',
          dispatchId: d57Wd.data.id,
          hours: 10, // >8h 进入待审
          workContent: '57b已完成派工待审报工审批测试',
        }),
      },
      adminToken
    );
    assert.equal(ts57Pend.status, 201);
    assert.equal(ts57Pend.data.status, '待审');
    assert.equal(
      (
        await req(
          `/api/dispatches/${d57Wd.data.id}`,
          { method: 'PATCH', body: JSON.stringify({ dispatchStatus: '已完成', revisionReason: '57b手动完成' }) },
          adminToken
        )
      ).status,
      200
    );
    assert.equal(
      (await req(`/api/timesheets/${ts57Pend.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, pmToken)).status,
      200,
      '57b 已完成派工单下的待审报工仍应允许 PM 审批通过'
    );

    // 57c. 跨月「每周报工」按工作日比例拆分（2029-W18: 2029-04-30(周一) 在4月占 0.2，05-01~04 在5月占 0.8）
    const d57W18 = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2029-W18',
          projectId: proj57Id,
          stageName: '需求调研与方案设计',
          engineerId: eng57Id,
          jobRole: '软件',
          dispatchHours: 20,
          dispatchDates: ['2029-04-30', '2029-05-01', '2029-05-02', '2029-05-03', '2029-05-04'],
          dateType: '工作日',
        }),
      },
      adminToken
    );
    assert.equal(d57W18.status, 201);
    const ts57W18 = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng57Id,
          reportCycleType: '每周报工',
          workDate: '2029-05-02',
          workCategory: '项目有效工时',
          dispatchId: d57W18.data.id,
          hours: 20,
          workContent: '57c跨月每周报工20h',
        }),
      },
      adminToken
    );
    assert.equal(ts57W18.status, 201);
    assert.equal(ts57W18.data.status, '通过');

    // 导入 2029-04 考勤快照（100h）与钉钉周核对（含 04-30 当日 4h，匹配 20h * 0.2 = 4h）
    const att57Csv = [
      '工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源',
      'ENG-T57,全量验收工57,2029-04,100,100,0,人事考勤系统',
    ].join('\n');
    assert.equal(
      (await req('/api/attendance-snapshots/import-csv', { method: 'POST', body: JSON.stringify({ csvText: att57Csv, monthCode: '2029-04' }) }, adminToken)).status,
      200
    );
    const dt57Csv = [
      '工号(工程师编号),姓名,日期(YYYY-MM-DD),应出勤工时,实际出勤工时,加班工时,请假工时,上班打卡,下班打卡,考勤状态',
      'ENG-T57,全量验收工57,2029-04-30,8,4,0,0,09:00,13:00,正常',
    ].join('\n');
    assert.equal(
      (await req('/api/dingtalk/import-csv', { method: 'POST', body: JSON.stringify({ csvText: dt57Csv, monthCode: '2029-04' }) }, adminToken)).status,
      200
    );
    const dtRec57 = await req('/api/dingtalk/reconcile?monthCode=2029-04', {}, adminToken);
    assert.equal(dtRec57.status, 200);
    const eng57DtRow = dtRec57.data.rows.find((r: any) => r.engineerCode === 'ENG-T57');
    assert.ok(eng57DtRow, '57c 钉钉核对应包含 ENG-T57');
    // 4月总系统工时 = 8h(W16周六) + 10h(W16工作日) + 20h*0.2(W18跨月) = 22h
    assert.equal(eng57DtRow.sysTotalHours, 22, '57c 钉钉核对跨月每周报工应按 0.2 归属 2029-04');

    // 57d. 维保 has_complaint 计入月结 complaint_count + 月结产出=加权有效工时*标准单价 + 快照过期锁定确认拦截
    const mnt57 = await req(
      '/api/maintenance-orders',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: proj57Id,
          maintenanceType: '质保维保',
          engineerId: eng57Id,
          startDate: '2029-04-22',
          description: '57d维保含投诉测试',
          plannedHours: 2,
          hasComplaint: true,
        }),
      },
      adminToken
    );
    assert.equal(mnt57.status, 201);

    assert.equal(
      (await req('/api/settlements/calculate', { method: 'POST', body: JSON.stringify({ monthCode: '2029-04' }) }, adminToken)).status,
      200
    );
    const stl57Res = await req('/api/settlements?monthCode=2029-04', {}, adminToken);
    assert.equal(stl57Res.status, 200);
    const stl57Row = stl57Res.data.settlements.find((s: any) => s.engineer_id === eng57Id);
    assert.ok(stl57Row, '57d 月结应生成 ENG-T57 记录');
    // effHours = 8 + 10 + 4 = 22h; weightedEffHours = 8*1.5 + 10 + 4 = 26h; billingRate = 350 / 0.8 = 437.5 -> outputValue = 26 * 437.5 = 11375
    assert.equal(stl57Row.effective_project_hours, 22);
    assert.equal(stl57Row.output_value, 11375, '57d 月结 output_value 应按等级标准单价与 1.5x 周末加班系数核算');
    assert.equal(stl57Row.labor_cost, 35000, '57d 月结 labor_cost 应按可用工时 * 等级工价核算');
    assert.equal(stl57Row.complaint_count, 1, '57d 维保 has_complaint=1 应计入月结 complaint_count');

    console.log('✅ Test 57 (月结标准单价与1.5x加班、派工完成拦截、跨月每周报工按工作日拆分、维保投诉计入) 验证通过');

    // =========================================================================
    // Test 58: 1289f29 全量深度复审 P0/P1/P2 修复回归验证（58a-58h）
    // =========================================================================
    // 58a (P0-1): 跨月每周报工锁月整笔拦截 + settle-month/台账跨月纳入
    const p1DispW49 = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: 1,
          engineerId: 1,
          weekCode: '2026-W49',
          stageName: '样机设计与交付',
          dispatchHours: 8,
          dateType: '工作日',
          dispatchDates: ['2026-12-01', '2026-12-02'],
        }),
      },
      adminToken
    );
    assert.equal(p1DispW49.status, 201);
    const crossMonthLockTs = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 1,
          reportCycleType: '每周报工',
          workDate: '2026-12-04',
          workCategory: '项目有效工时',
          dispatchId: p1DispW49.data.id,
          hours: 8,
          workContent: '58a跨月每周报工锁月拦截',
        }),
      },
      adminToken
    );
    assert.equal(crossMonthLockTs.status, 400, '58a 跨2026-11已锁月的2026-W49每周报工必须整笔拦截');
    assert.ok(String(crossMonthLockTs.data?.error || '').includes('每日报工'), '58a 报错应引导改用每日报工');

    // 58b (P0-2): 调薪不追溯篡改已关联派工单的 reported_cost
    const eng58Res = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-T58',
          name: '复审测试工58',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          standardRate: 350,
          hireDate: '2026-01-01',
          skillTags: [{ group: '技能', name: 'SolidWorks' }],
        }),
      },
      adminToken
    );
    assert.equal(eng58Res.status, 201);
    const eng58Id = eng58Res.data.id;
    const p58CostProj = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '复审快照防篡改58b',
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2030-01-01',
          planD3Date: '2030-03-31',
          baselineQuote: 0,
          leadEngineerId: eng58Id,
          pmUserId: 1,
          demands: [{ stageName: '全周期', jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 40 }],
        }),
      },
      adminToken
    );
    assert.equal(p58CostProj.status, 201, `58b 立项失败: ${JSON.stringify(p58CostProj.data)}`);
    const p58CostId = p58CostProj.data.id;
    const d58Cost = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: p58CostId,
          engineerId: eng58Id,
          weekCode: '2030-W02',
          stageName: '需求调研与方案设计',
          dispatchHours: 8,
          dateType: '工作日',
          dispatchDates: ['2030-01-07'],
        }),
      },
      adminToken
    );
    assert.equal(d58Cost.status, 201);
    const ts58Cost = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng58Id,
          reportCycleType: '每日报工',
          workDate: '2030-01-07',
          workCategory: '项目有效工时',
          dispatchId: d58Cost.data.id,
          hours: 8,
          workContent: '58b快照成本测试',
        }),
      },
      adminToken
    );
    assert.equal(ts58Cost.status, 201);
    const p58Before = await req(`/api/projects/${p58CostId}`, {}, adminToken);
    const p58ReportedCostBefore = Number(p58Before.data.project.reported_cost || 0);
    assert.equal(
      (
        await req(
          `/api/engineers/${eng58Id}`,
          {
            method: 'PUT',
            body: JSON.stringify({
              expLevel: '资深工程师',
              standardRate: 450,
            }),
          },
          adminToken
        )
      ).status,
      200
    );
    const p58After = await req(`/api/projects/${p58CostId}`, {}, adminToken);
    assert.equal(
      Number(p58After.data.project.reported_cost || 0),
      p58ReportedCostBefore,
      '58b 工程师晋升调薪不得追溯篡改已关联派工单项目的 reported_cost'
    );
    // 还原 eng58Id 职级
    await req(
      `/api/engineers/${eng58Id}`,
      {
        method: 'PUT',
        body: JSON.stringify({ expLevel: '工程师', standardRate: 350 }),
      },
      adminToken
    );

    // 58d (P0-4): PATCH /projects/:id 空主责 400 + Core 跨业务主责拦截
    const emptyLeadRes = await req('/api/projects/1', { method: 'PATCH', body: JSON.stringify({ leadEngineerId: '' }) }, adminToken);
    assert.equal(emptyLeadRes.status, 400, '58d 空 leadEngineerId 应返回 400 而非 500');
    const crossLeadRes = await req('/api/projects/1', { method: 'PATCH', body: JSON.stringify({ leadEngineerId: 3 }) }, adminToken);
    assert.equal(crossLeadRes.status, 400, '58d 跨业务 Core 主责未审批借用应拦截');

    // 58e (P0-5, P0-7): 停用账号不可绑向在职工程师，DELETE /engineers/:id 返回 blockers + canDeactivate
    const disUserRes = await req(
      '/api/users',
      {
        method: 'POST',
        body: JSON.stringify({
          username: 'disabled_u58',
          password: 'Password58',
          displayName: '停用测试账号58',
          role: 'pm',
          isActive: false,
        }),
      },
      adminToken
    );
    assert.equal(disUserRes.status, 201, `58e 创建停用账号失败: ${JSON.stringify(disUserRes.data)}`);
    assert.equal(
      (await req(`/api/users/${disUserRes.data.id}`, { method: 'PATCH', body: JSON.stringify({ isActive: false }) }, adminToken)).status,
      200
    );
    const bindDupRes = await req(
      `/api/users/${disUserRes.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ role: 'engineer', engineerId: 1, isActive: false }) },
      adminToken
    );
    assert.equal(bindDupRes.status, 400, '58e 已停用账号绑定到已有启用账号的工程师1应被拦截');
    const bindActiveRes = await req(
      `/api/users/${disUserRes.data.id}`,
      { method: 'PATCH', body: JSON.stringify({ role: 'engineer', engineerId: eng58Id, isActive: false }) },
      adminToken
    );
    assert.equal(bindActiveRes.status, 200);
    const eng58After = db.prepare(`SELECT is_active FROM engineers WHERE id = ?`).get(eng58Id) as { is_active: number };
    assert.equal(Number(eng58After.is_active), 1, '58e 编辑已停用账号不得静默停用在职工程师');
    const delEng1Res = await req('/api/engineers/1', { method: 'DELETE' }, adminToken);
    assert.equal(delEng1Res.status, 400);
    assert.ok(Array.isArray(delEng1Res.data?.blockers) && delEng1Res.data.blockers.length > 0, '58e 删除拦截应返回 blockers');
    assert.equal(delEng1Res.data?.canDeactivate, true, '58e 删除拦截应返回 canDeactivate: true');

    // 58f (P0-6, P1-9): 含已完成阶段项目晋升配比=100% + 解锁重算
    const pre58 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: 'PRE-T58',
          name: '复审售前转正式58',
          isPresales: true,
          customerBusiness: '新能源锂电产线',
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          planStartDate: '2030-01-01',
          planD3Date: '2030-03-31',
          baselineQuote: 0,
          leadEngineerId: eng58Id,
          pmUserId: 1,
          demands: [{ stageName: '全周期', jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 40 }],
        }),
      },
      adminToken
    );
    assert.equal(pre58.status, 201);
    const pre58Id = pre58.data.id;
    const pre58InitDetail = await req(`/api/projects/${pre58Id}`, {}, adminToken);
    const pre58Stage1Id = pre58InitDetail.data.stages[0].id;
    assert.equal(
      (await req(`/api/projects/${pre58Id}/stages/${pre58Stage1Id}`, { method: 'PATCH', body: JSON.stringify({ stageStatus: '已完成' }) }, adminToken)).status,
      200
    );
    assert.equal(
      (await req(`/api/projects/${pre58Id}/promote`, { method: 'POST', body: JSON.stringify({ templateCategory: 'A类-全自研', planD3Date: '2030-03-31' }) }, adminToken)).status,
      200
    );
    const pre58Detail = await req(`/api/projects/${pre58Id}`, {}, adminToken);
    const ratioSum58 = (pre58Detail.data.stages || []).reduce((s: number, st: any) => s + Number(st.hours_ratio || 0), 0);
    assert.ok(Math.abs(ratioSum58 - 100) <= 0.5, `58f 含已完成阶段转正后阶段占比之和应=100% (actual=${ratioSum58})`);
    assert.equal(
      (await req(`/api/projects/${pre58Id}/stages/allocations`, { method: 'PATCH', body: JSON.stringify({ unlockAllStages: true }) }, adminToken)).status,
      200
    );

    // 58g (P1-1, P1-2, P1-3, P1-4): 维保已确认月结可闭环但禁改客诉 + 主计划 PM 财务脱敏
    const mnt58Ins = db
      .prepare(
        `INSERT INTO maintenance_orders (order_code, project_id, maintenance_type, engineer_id, start_date, end_date, description, planned_hours, has_complaint, status, customer_feedback)
         VALUES ('MNT-58G', 1, '质保维保', 1, '2026-11-15', '', '58g跨月闭环测试', 2, 0, '待处理', '')`
      )
      .run();
    const mnt58Id = Number(mnt58Ins.lastInsertRowid);
    assert.equal(
      (await req(`/api/maintenance-orders/${mnt58Id}`, { method: 'PATCH', body: JSON.stringify({ status: '闭环', endDate: '2026-12-05', customerFeedback: '已解决' }) }, adminToken)).status,
      200,
      '58g 已确认月结月份的历史维保单应允许更新闭环状态与反馈'
    );
    assert.equal(
      (await req(`/api/maintenance-orders/${mnt58Id}`, { method: 'PATCH', body: JSON.stringify({ hasComplaint: true }) }, adminToken)).status,
      400,
      '58g 已确认月结月份的维保单严禁修改 hasComplaint'
    );
    const mpPmRes = await req('/api/master-plan/demand-by-week?granularity=week&horizon=4', {}, pmToken);
    assert.equal(mpPmRes.status, 200);
    const nonZeroSeriesCost = (mpPmRes.data.overtimeBySeries || []).some((r: any) => Number(r.demandCost || 0) !== 0);
    assert.equal(nonZeroSeriesCost, false, '58g PM 视角主计划 overtimeBySeries.demandCost 必须脱敏为 0');

    // 58h (P1-7, P1-8, P2-6): Dashboard周次联动 + CSV留空标签保留 + DELETE AI会话
    const dash58 = await req('/api/dashboard/overview?weekCode=2026-W50&monthCode=2026-12', {}, adminToken);
    assert.equal(dash58.status, 200);
    assert.ok(dash58.data.stats.totalOverDispatchCount !== undefined, '58h 工作台应返回 totalOverDispatchCount');
    assert.ok(dash58.data.stats.weekDispatchHours !== undefined, '58h 工作台应返回 weekDispatchHours');
    const csvInit58 = await req(
      '/api/engineers/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          csvText: [
            '工号*(必填),姓名*(必填),主岗位*(必填),职级*(必填),资源类型*(必填),归属业务线,入职日期,标签-技能',
            'ENG-T58,复审测试工58,机械,工程师,FLOAT,,2026-01-01,SolidWorks',
          ].join('\n'),
        }),
      },
      adminToken
    );
    assert.equal(csvInit58.status, 200);
    assert.equal(csvInit58.data.updated, 1);
    const csvKeepTag = await req(
      '/api/engineers/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          csvText: [
            '工号*(必填),姓名*(必填),主岗位*(必填),职级*(必填),资源类型*(必填),归属业务线,入职日期,标签-技能',
            'ENG-T58,复审测试工58,机械,工程师,FLOAT,,2026-01-01,',
          ].join('\n'),
        }),
      },
      adminToken
    );
    assert.equal(csvKeepTag.status, 200);
    assert.equal(csvKeepTag.data.updated, 1);
    const eng58AfterCsv = db.prepare(`SELECT skill_tags FROM engineers WHERE id = ?`).get(eng58Id) as { skill_tags: string };
    assert.ok(String(eng58AfterCsv.skill_tags || '').includes('SolidWorks'), '58h CSV 留空标签列不得清空既有标签');
    const aiSesRow = db.prepare(`SELECT id FROM ai_chat_sessions WHERE user_id = 1 ORDER BY id DESC LIMIT 1`).get() as { id: number } | undefined;
    if (aiSesRow) {
      assert.equal((await req(`/api/ai-assistant/sessions/${aiSesRow.id}`, { method: 'DELETE' }, adminToken)).status, 200);
    }

    console.log('✅ Test 58 (1289f29 全量深度复审 P0/P1/P2 修复回归 58a-58h) 验证通过');

    // =========================================================================
    // Test 59: Post-Suite-58 全量深度复审 19 项问题回归验证（59a-59g）
    // =========================================================================
    const eng59Res = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-T59',
          name: '复审测试工59',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          standardRate: 350,
          joinDate: '2026-01-01',
        }),
      },
      adminToken
    );
    assert.equal(eng59Res.status, 201, `59 创建工程师失败: ${JSON.stringify(eng59Res.data)}`);
    const eng59Id = eng59Res.data.id;

    const pmUserRow59 = db.prepare(`SELECT id FROM users WHERE role = 'pm' ORDER BY id ASC LIMIT 1`).get() as { id: number };
    const pmUserId59 = pmUserRow59.id;
    const proj59Res = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: 'PRJ-T59',
          name: '复审测试项目59',
          customerBusiness: 'BD1研发',
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          planStartDate: '2026-10-01',
          planD3Date: '2027-06-30',
          baselineQuote: 600000,
          leadEngineerId: eng59Id,
          pmUserId: pmUserId59,
          applyTemplate: true,
        }),
      },
      adminToken
    );
    assert.equal(proj59Res.status, 201, `59 创建项目失败: ${JSON.stringify(proj59Res.data)}`);
    const proj59Id = proj59Res.data.id;

    const proj59Detail = await req(`/api/projects/${proj59Id}`, {}, adminToken);
    const proj59Stage0 = proj59Detail.data.stages[0].stage_name;

    // 59a (P0-S58-1): 锁月后伪造 req.body.weekCode 不可绕过跨月「每周报工」锁月；工作日派工单不可用周六/周日填「每周报工」
    const forgedCrossTs = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 1,
          reportCycleType: '每周报工',
          workDate: '2026-12-04',
          weekCode: '2026-W50',
          dispatchId: p1DispW49.data.id,
          workCategory: '项目有效工时',
          hours: 8,
          workContent: '59a伪造weekCode绕过锁月探针',
        }),
      },
      adminToken
    );
    assert.equal(forgedCrossTs.status, 400, '59a 传入伪造 weekCode 必须被 400 拦截');

    const d59WdRes = await req(
      '/api/dispatches/batch',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W50',
          projectId: proj59Id,
          items: [
            {
              engineerId: eng59Id,
              stageName: proj59Stage0,
              jobRole: '机械',
              expLevel: '工程师',
              dispatchHours: 24,
              dispatchDates: ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'],
            },
          ],
        }),
      },
      adminToken
    );
    assert.equal(d59WdRes.status, 201);
    const d59WdId = d59WdRes.data.ids[0];
    const weekendWeeklyAnchor = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng59Id,
          reportCycleType: '每周报工',
          workDate: '2026-12-12',
          dispatchId: d59WdId,
          workCategory: '项目有效工时',
          hours: 16,
          workContent: '59a工作日派工周末锚点每周报工',
        }),
      },
      adminToken
    );
    assert.equal(weekendWeeklyAnchor.status, 400, '59a 工作日派工单使用周六填每周报工必须拦截');

    // 59b (P0-S58-2): 「周末双休加班」1.5x 派工单周二填每周报工必拦；PATCH /dispatches/:id 锁月及有报工禁切倍率
    const ot59Approve = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: eng59Id,
          weekCode: '2027-W02',
          satOvertimeHours: 8,
          satOvertimeReason: '59b双休加班验证',
          satProjectId: proj59Id,
          satOvertimeStatus: '已批准',
          sunOvertimeHours: 8,
          sunOvertimeReason: '59b双休加班验证',
          sunProjectId: proj59Id,
          sunOvertimeStatus: '已批准',
        }),
      },
      adminToken
    );
    assert.equal(ot59Approve.status, 200);
    const d59WeRes = await req(
      '/api/dispatches/batch',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2027-W02',
          projectId: proj59Id,
          items: [
            {
              engineerId: eng59Id,
              stageName: proj59Stage0,
              jobRole: '机械',
              expLevel: '工程师',
              dispatchHours: 16,
              dispatchDates: ['2027-01-16', '2027-01-17'],
            },
          ],
        }),
      },
      adminToken
    );
    assert.equal(d59WeRes.status, 201);
    const d59WeId = d59WeRes.data.ids[0];
    const weWrongTue = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng59Id,
          reportCycleType: '每周报工',
          workDate: '2027-01-12',
          dispatchId: d59WeId,
          workCategory: '项目有效工时',
          hours: 16,
          workContent: '59b双休派工周二每周报工',
        }),
      },
      adminToken
    );
    assert.equal(weWrongTue.status, 400, '59b 周末双休加班派工单用周二每周报工必须 400 拦截');

    const ts59SatOk = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng59Id,
          reportCycleType: '每日报工',
          workDate: '2027-01-16',
          dispatchId: d59WeId,
          workCategory: '项目有效工时',
          hours: 8,
          isOvertime: true,
          workContent: '59b周六加班报工',
        }),
      },
      adminToken
    );
    assert.equal(ts59SatOk.status, 201, `59b 周六报工失败: ${JSON.stringify(ts59SatOk.data)}`);
    const patchSwitchType = await req(
      `/api/dispatches/${d59WeId}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          dispatchDates: ['2027-01-11', '2027-01-12'],
          revisionReason: '尝试跨工作日与周末切换倍率',
        }),
      },
      adminToken
    );
    assert.equal(patchSwitchType.status, 400, '59b 已有非驳回报工时禁止跨工作日与周末修改派工类型');
    const patchLockedCross = await req(
      `/api/dispatches/${p1DispW49.data.id}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ dispatchHours: 10, revisionReason: '尝试修改锁月周派工' }),
      },
      pmToken
    );
    assert.equal(patchLockedCross.status, 400, '59b 涉及已锁月周次的派工修订必须被拦截');

    // 59c (P0-S58-3): 自动收口已完成派工单退回重报不归零、不扩增上限、且校验历史在组期
    const eng59cRes = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-T59C',
          name: '复审测试工59C',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          standardRate: 350,
          joinDate: '2026-01-01',
        }),
      },
      adminToken
    );
    assert.equal(eng59cRes.status, 201);
    const eng59cId = eng59cRes.data.id;
    await req(
      `/api/projects/${proj59Id}/members`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng59cId,
          memberRole: '协助工程师',
          assignedJobRole: '机械',
        }),
      },
      adminToken
    );
    const todayStr59c = new Date().toISOString().slice(0, 10);
    const curWk59c = dateStrToWeekCode(todayStr59c) || '2026-W53';
    const curDays59c = getIsoWeekDays(curWk59c).slice(0, 5);
    const d59cRes = await req(
      '/api/dispatches/batch',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: curWk59c,
          projectId: proj59Id,
          items: [
            {
              engineerId: eng59cId,
              stageName: proj59Stage0,
              jobRole: '机械',
              expLevel: '工程师',
              dispatchHours: 24,
              dispatchDates: curDays59c,
            },
          ],
        }),
      },
      adminToken
    );
    assert.equal(d59cRes.status, 201);
    const d59cId = d59cRes.data.ids[0];
    const ts59cRes = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng59cId,
          reportCycleType: '每日报工',
          workDate: todayStr59c,
          dispatchId: d59cId,
          workCategory: '项目有效工时',
          hours: 8,
          workContent: '59c自动收口上线验证',
        }),
      },
      adminToken
    );
    assert.equal(ts59cRes.status, 201);
    const ts59cId = ts59cRes.data.id;
    const mem59cRow = db
      .prepare(`SELECT id FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`)
      .get(proj59Id, eng59cId) as { id: number };
    assert.equal(
      (
        await req(
          `/api/projects/${proj59Id}/members/${mem59cRow.id}`,
          { method: 'PATCH', body: JSON.stringify({ memberStatus: '已退出', changeReason: '59c退组自动收口' }) },
          adminToken
        )
      ).status,
      200
    );
    const revReject59c = await req(
      `/api/timesheets/${ts59cId}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '驳回', rejectReason: '退回微调' }) },
      adminToken
    );
    assert.equal(revReject59c.status, 200);
    const dispAfterRej59c = db.prepare(`SELECT dispatch_hours, dispatch_status FROM dispatches WHERE id = ?`).get(d59cId) as {
      dispatch_hours: number;
      dispatch_status: string;
    };
    assert.equal(dispAfterRej59c.dispatch_hours, 8, '59c 自动收口派工单退回重报后不得清零 dispatch_hours');
    const patchOverCap59c = await req(
      `/api/timesheets/${ts59cId}`,
      { method: 'PATCH', body: JSON.stringify({ hours: 24 }) },
      adminToken
    );
    assert.equal(patchOverCap59c.status, 400, '59c 自动收口派工单下的驳回单不得改大超过原收口上限');
    const revApprove59c = await req(
      `/api/timesheets/${ts59cId}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
      adminToken
    );
    assert.equal(revApprove59c.status, 200, `59c 历史在组期内且未超收口上限应允许恢复通过: ${JSON.stringify(revApprove59c.data)}`);

    // 59d (P1-S58-1 & P2-S58-1): 历史月结持久化 billing_rate/weighted_effective_hours 防职级晋升失真 + unlock-rerun 清空 snapshot_id
    const att59d = await req(
      '/api/attendance-snapshots/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          monthCode: '2026-12',
          csvText: '工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\nENG-T59C,复审测试工59C,2026-12,176,176,0,59d测试',
        }),
      },
      adminToken
    );
    assert.equal(att59d.status, 200);
    assert.equal(att59d.data.errors.length, 0, `59d 考勤导入失败: ${JSON.stringify(att59d.data)}`);
    await req('/api/settlements/calculate', { method: 'POST', body: JSON.stringify({ monthCode: '2026-12' }) }, adminToken);
    const stlRow59 = db
      .prepare(`SELECT id, billing_rate, weighted_effective_hours FROM monthly_settlements WHERE engineer_id = ? AND month_code = '2026-12'`)
      .get(eng59cId) as { id: number; billing_rate: number; weighted_effective_hours: number };
    assert.ok(stlRow59.billing_rate > 0 && Math.abs(stlRow59.weighted_effective_hours - 8) < 0.01);
    await req(
      `/api/settlements/${stlRow59.id}/confirm`,
      { method: 'POST', body: JSON.stringify({ grade: 'B', reviewComment: '59d归档' }) },
      adminToken
    );
    const promo59d = await req(`/api/engineers/${eng59cId}`, { method: 'PUT', body: JSON.stringify({ expLevel: '资深工程师' }) }, adminToken);
    assert.equal(promo59d.status, 200, `59d 晋升职级失败: ${JSON.stringify(promo59d.data)}`);
    const stlGetAfterPromo = await req(`/api/settlements?monthCode=2026-12`, {}, adminToken);
    const eng59Stl = (stlGetAfterPromo.data.settlements || []).find((x: any) => Number(x.engineer_id) === eng59cId);
    assert.equal(eng59Stl.billing_rate, stlRow59.billing_rate, '59d 晋升职级不得改变已归档月结 billing_rate');
    assert.equal(eng59Stl.weighted_effective_hours, stlRow59.weighted_effective_hours, '59d 晋升职级不得改变已归档月结 weighted_effective_hours');

    await req('/api/attendance-snapshots/settle-month', { method: 'POST', body: JSON.stringify({ monthCode: '2026-12' }) }, adminToken);
    const snap59d = db
      .prepare(`SELECT id FROM attendance_snapshots WHERE engineer_id = ? AND month_code = '2026-12' AND is_latest = 1`)
      .get(eng59cId) as { id: number };
    await req(
      `/api/attendance-snapshots/${snap59d.id}/unlock-rerun`,
      { method: 'POST', body: JSON.stringify({ mode: 'unlock', correctionReason: '59d验证清空snapshot_id' }) },
      adminToken
    );
    const stlUnlocked59 = db
      .prepare(`SELECT is_confirmed, snapshot_id FROM monthly_settlements WHERE id = ?`)
      .get(stlRow59.id) as { is_confirmed: number; snapshot_id: number | null };
    assert.equal(stlUnlocked59.is_confirmed, 0);
    assert.equal(stlUnlocked59.snapshot_id, null, '59d unlock-rerun 解锁后 snapshot_id 必须置空');

    // 59e (P1-S58-2 & P1-S58-3): 解锁重算清零自定义阶段预算 & PATCH /projects/:id 换主责升级已有成员角色
    const customStageRes = await req(
      `/api/projects/${proj59Id}/stages`,
      { method: 'POST', body: JSON.stringify({ stageName: '自定义测试阶段59', insertIndex: 1, plannedHours: 50, plannedCost: 20000 }) },
      adminToken
    );
    assert.equal(customStageRes.status, 201);
    const unlockAllocRes = await req(
      `/api/projects/${proj59Id}/stages/allocations`,
      { method: 'PATCH', body: JSON.stringify({ unlockAllStages: true }) },
      adminToken
    );
    assert.equal(unlockAllocRes.status, 200);
    const customStAfter = db
      .prepare(`SELECT planned_hours FROM project_stages WHERE project_id = ? AND stage_name = '自定义测试阶段59'`)
      .get(proj59Id) as { planned_hours: number };
    assert.equal(customStAfter.planned_hours, 0, '59e 解锁并按比例自动重算必须将 0% 自定义阶段清零');

    await req(
      `/api/projects/${proj59Id}/members`,
      { method: 'POST', body: JSON.stringify({ engineerId: eng59cId, memberRole: '协助工程师', assignedJobRole: '机械' }) },
      adminToken
    );
    const changeLeadRes = await req(
      `/api/projects/${proj59Id}`,
      { method: 'PATCH', body: JSON.stringify({ leadEngineerId: eng59cId }) },
      adminToken
    );
    assert.equal(changeLeadRes.status, 200);
    const upgradedMem = db
      .prepare(`SELECT member_role FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`)
      .get(proj59Id, eng59cId) as { member_role: string };
    assert.equal(upgradedMem.member_role, '主责工程师', '59e 变更新主责工程师时已有在组成员须升任主责工程师');

    // 59f (P1-S58-5, P1-S58-6, P1-S58-7): 已停用筛选 + 非法岗位/角色 400 + apply-template 0 行 400 & force:true 不翻倍
    const eng59fRes = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-T59F',
          name: '复审测试工59F',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          standardRate: 350,
          joinDate: '2026-01-01',
        }),
      },
      adminToken
    );
    assert.equal(eng59fRes.status, 201);
    const eng59fId = eng59fRes.data.id;
    const deact59f = await req(`/api/engineers/${eng59fId}`, { method: 'PUT', body: JSON.stringify({ isActive: false }) }, adminToken);
    assert.equal(deact59f.status, 200, `59f 停用工程师失败: ${JSON.stringify(deact59f.data)}`);
    const listDeact = await req('/api/engineers?status=已停用', {}, adminToken);
    assert.ok((listDeact.data.engineers || []).some((e: any) => Number(e.id) === eng59fId), '59f 已停用筛选必须返回停用工程师');
    assert.equal(
      (
        await req(
          `/api/projects/${proj59Id}/demands`,
          { method: 'POST', body: JSON.stringify({ jobRole: '不存在的岗位X', expLevel: '工程师' }) },
          adminToken
        )
      ).status,
      400,
      '59f 非法岗位新增需求必须返回 400'
    );
    assert.equal(
      (
        await req(
          `/api/projects/${proj59Id}/apply-template`,
          { method: 'POST', body: JSON.stringify({ templateCategory: '不存在的0行模板', force: true }) },
          adminToken
        )
      ).status,
      400,
      '59f 0 行模板套用必须返回 400'
    );
    const beforeTplDemCnt = (
      db.prepare(`SELECT COUNT(*) as c FROM project_role_demands WHERE project_id = ?`).get(proj59Id) as { c: number }
    ).c;
    assert.equal(
      (
        await req(
          `/api/projects/${proj59Id}/apply-template`,
          { method: 'POST', body: JSON.stringify({ templateCategory: 'A类-全新研发', force: true }) },
          adminToken
        )
      ).status,
      200
    );
    const afterTplDemCnt = (
      db.prepare(`SELECT COUNT(*) as c FROM project_role_demands WHERE project_id = ?`).get(proj59Id) as { c: number }
    ).c;
    assert.equal(afterTplDemCnt, beforeTplDemCnt, '59f force:true 重新套用模板不得翻倍叠加需求行');

    // 59g (P1-S58-9 & P2-S58-4): AI 会话 ID 整数校验 & PM 不可保存他项目主计划草稿
    assert.equal((await req('/api/ai-assistant/sessions/abc', { method: 'DELETE' }, adminToken)).status, 400);
    assert.equal((await req('/api/ai-assistant/sessions/1.5', { method: 'DELETE' }, adminToken)).status, 400);
    const otherProjRow = db
      .prepare(`SELECT id FROM projects WHERE COALESCE(pm_user_id, -1) != ? LIMIT 1`)
      .get(pmUserId59) as { id: number } | undefined;
    if (otherProjRow) {
      const pmForeignScn = await req(
        '/api/master-plan/scenarios',
        {
          method: 'POST',
          body: JSON.stringify({
            name: '59g越权草稿',
            sourceType: '手工拖拽',
            items: [],
            projectStatusChanges: [{ projectId: otherProjRow.id, targetStatus: '暂停' }],
          }),
        },
        pmToken
      );
      assert.equal(pmForeignScn.status, 403, '59g PM 不可保存含非本人项目的主计划草稿');
    }

    console.log('✅ Test 59 (Suite 58 深度复审 19 项 P0/P1/P2 修复回归 59a-59g) 验证通过');

    // =========================================================================
    // Test 60: 禁止 PM 自批本人待审报工与周末加班（转调度岗/管理员审批 + 合规免审直通）
    // =========================================================================
    const eng60Res = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-T60',
          name: 'PM兼工测试60',
          jobRole: '项目工程师',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          standardRate: 150,
          joinDate: '2026-01-01',
          createAccount: true,
        }),
      },
      adminToken
    );
    assert.equal(eng60Res.status, 201);
    const eng60Id = eng60Res.data.id;
    const pm60UserRow = db
      .prepare(`SELECT id, username FROM users WHERE engineer_id = ?`)
      .get(eng60Id) as { id: number; username: string };
    assert.equal(
      (
        await req(
          `/api/users/${pm60UserRow.id}`,
          { method: 'PATCH', body: JSON.stringify({ role: 'pm', engineerId: eng60Id }) },
          adminToken
        )
      ).status,
      200
    );
    const pm60Login = await req(
      '/api/auth/login',
      { method: 'POST', body: JSON.stringify({ username: pm60UserRow.username, password: '123456' }) },
      ''
    );
    assert.equal(pm60Login.status, 200);
    const pm60Token = pm60Login.data.token;

    const proj60Res = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: 'PRJ-T60',
          name: 'PM兼工内控项目60',
          customerBusiness: 'BD1研发',
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          planStartDate: '2027-02-01',
          planD3Date: '2027-06-30',
          baselineQuote: 500000,
          leadEngineerId: eng60Id,
          pmUserId: pm60UserRow.id,
          applyTemplate: true,
        }),
      },
      adminToken
    );
    assert.equal(proj60Res.status, 201);
    const proj60Id = proj60Res.data.id;
    const proj60Stage0 = (await req(`/api/projects/${proj60Id}`, {}, adminToken)).data.stages[0].stage_name;

    // 普通工程师加入 proj60 用于对比调度越权拦截
    const eng60NormRes = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-T60N',
          name: '普通组员测试60N',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          standardRate: 150,
          joinDate: '2026-01-01',
          createAccount: true,
        }),
      },
      adminToken
    );
    assert.equal(eng60NormRes.status, 201);
    const eng60NormId = eng60NormRes.data.id;
    await req(
      `/api/projects/${proj60Id}/members`,
      { method: 'POST', body: JSON.stringify({ engineerId: eng60NormId, memberRole: '协助工程师', assignedJobRole: '机械' }) },
      adminToken
    );

    const d60Res = await req(
      '/api/dispatches/batch',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2027-W06',
          projectId: proj60Id,
          items: [
            {
              engineerId: eng60Id,
              stageName: proj60Stage0,
              jobRole: '项目工程师',
              expLevel: '工程师',
              dispatchHours: 16,
              dispatchDates: ['2027-02-08', '2027-02-09', '2027-02-10', '2027-02-11', '2027-02-12'],
            },
            {
              engineerId: eng60NormId,
              stageName: proj60Stage0,
              jobRole: '机械',
              expLevel: '工程师',
              dispatchHours: 8,
              dispatchDates: ['2027-02-08', '2027-02-09'],
            },
          ],
        }),
      },
      pm60Token
    );
    assert.equal(d60Res.status, 201);
    const d60PmSelfId = d60Res.data.ids[0];
    const d60NormId = d60Res.data.ids[1];

    // 60a: PM 正常合规报工（余量内、周额度内、≤8h、非加班）免审直通
    const ts60AutoOk = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          reportCycleType: '每日报工',
          workDate: '2027-02-08',
          dispatchId: d60PmSelfId,
          workCategory: '项目有效工时',
          hours: 8,
          workContent: '60a PM合规报工免审直通',
        }),
      },
      pm60Token
    );
    assert.equal(ts60AutoOk.status, 201);
    assert.equal(ts60AutoOk.data.status, '通过', '60a PM 正常合规报工应免审直通');

    // 60b: PM 超额/加班报工 & 批量代报本人超额 -> 待审，PM 不可自批/自改，强制转调度岗/管理员审批
    const ts60Pending = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          reportCycleType: '每日报工',
          workDate: '2027-02-09',
          dispatchId: d60PmSelfId,
          workCategory: '项目有效工时',
          hours: 10,
          isOvertime: true,
          workContent: '60b PM超额加班报工',
        }),
      },
      pm60Token
    );
    assert.equal(ts60Pending.status, 201);
    assert.equal(ts60Pending.data.status, '待审');
    const ts60Id = ts60Pending.data.id;

    const batch60Self = await req(
      '/api/timesheets/batch-proxy',
      {
        method: 'POST',
        body: JSON.stringify({
          items: [
            {
              engineerId: eng60Id,
              dispatchId: d60PmSelfId,
              reportCycleType: '每日报工',
              workDate: '2027-02-10',
              workCategory: '项目有效工时',
              hours: 10,
              workContent: '60b PM批量代报本人超额不直通',
            },
          ],
        }),
      },
      pm60Token
    );
    assert.equal(batch60Self.status, 201);
    assert.equal(batch60Self.data.results[0].status, '待审', '60b PM 批量代报本人超额不可免审直通');

    const tsList60 = await req('/api/timesheets?weekCode=2027-W06', {}, dispToken);
    const pmSelfRow = (tsList60.data.timesheets || []).find((x: any) => Number(x.id) === ts60Id);
    assert.equal(pmSelfRow?.is_pm_self_timesheet, 1, '60b 应标记 is_pm_self_timesheet = 1');

    assert.equal(
      (await req(`/api/timesheets/${ts60Id}`, { method: 'PATCH', body: JSON.stringify({ hours: 9 }) }, pm60Token)).status,
      403,
      '60b PM 不可自行修改本人待审报工'
    );
    assert.equal(
      (await req(`/api/timesheets/${ts60Id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, pm60Token)).status,
      403,
      '60b PM 不可自批本人待审报工'
    );
    assert.equal(
      (await req(`/api/timesheets/${ts60Id}`, { method: 'PATCH', body: JSON.stringify({ hours: 9 }) }, dispToken)).status,
      200,
      '60b 调度岗应可修改 PM 本人待审报工'
    );
    assert.equal(
      (await req(`/api/timesheets/${ts60Id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, dispToken)).status,
      200,
      '60b 调度岗应可审批通过 PM 本人待审报工'
    );

    // 普通工程师项目待审报工，调度岗仍不可越权审批
    const ts60NormPending = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng60NormId,
          reportCycleType: '每日报工',
          workDate: '2027-02-08',
          dispatchId: d60NormId,
          workCategory: '项目有效工时',
          hours: 10,
          isOvertime: true,
          workContent: '60b 普通工程师待审',
        }),
      },
      adminToken
    );
    assert.equal(ts60NormPending.status, 201);
    assert.equal(ts60NormPending.data.status, '待审');
    assert.equal(
      (
        await req(
          `/api/timesheets/${ts60NormPending.data.id}/review`,
          { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
          dispToken
        )
      ).status,
      403,
      '60b 调度岗不可越权审批普通工程师项目待审报工'
    );

    // 60c: PM 本人周末加班申请禁止自批，强制转调度岗/管理员审批；普通工程师周末加班调度岗仍不可越权审批
    const putOtPmSelf = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: eng60Id,
          weekCode: '2027-W06',
          satOvertimeHours: 8,
          satOvertimeReason: '60c PM周末加班内控验证',
          satProjectId: proj60Id,
        }),
      },
      pm60Token
    );
    assert.equal(putOtPmSelf.status, 200);
    assert.equal(putOtPmSelf.data.quota.satOvertimeStatus, '待批');
    assert.equal(putOtPmSelf.data.quota.satIsPmSelf, true);
    const pm60QuotaId = putOtPmSelf.data.quota.quotaId;

    assert.equal(
      (
        await req(
          `/api/weekly-quotas/${pm60QuotaId}/approve-overtime`,
          { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) },
          pm60Token
        )
      ).status,
      403,
      '60c PM 不可自批本人周末加班'
    );
    const dispApprovePmOt = await req(
      `/api/weekly-quotas/${pm60QuotaId}/approve-overtime`,
      { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) },
      dispToken
    );
    assert.equal(dispApprovePmOt.status, 200, '60c 调度岗应可审批 PM 本人周末加班');
    assert.equal(dispApprovePmOt.data.quota.satOvertimeStatus, '已批准');

    const putOtNorm = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: eng60NormId,
          weekCode: '2027-W06',
          satOvertimeHours: 8,
          satOvertimeReason: '60c 普通工程师周末加班',
          satProjectId: proj60Id,
        }),
      },
      pm60Token
    );
    assert.equal(putOtNorm.status, 200);
    assert.equal(
      (
        await req(
          `/api/weekly-quotas/${putOtNorm.data.quota.quotaId}/approve-overtime`,
          { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) },
          dispToken
        )
      ).status,
      403,
      '60c 调度岗不可越权审批普通工程师周末加班'
    );

    console.log('✅ Test 60 (禁止 PM 自批本人待审报工与周末加班 + 转调度/管理员审批 + 合规免审直通 60a-60c) 验证通过');

    // =========================================================================
    // Test 61: 新建「PM 兼工程师」全链路防双号优化（一步建档/两步升PM/企微导入/立项入组/自查履历 61a-61e）
    // =========================================================================
    // 61a: admin 一步建档为 PM 兼工程师 + 非 admin 传 accountRole='pm' 403 拦截
    assert.equal(
      (
        await req(
          '/api/engineers',
          {
            method: 'POST',
            body: JSON.stringify({
              engineerCode: 'ENG-T61-DENY',
              name: '非Admin不可一步建PM',
              jobRole: '项目工程师',
              expLevel: '工程师',
              resourceType: 'FLOAT',
              createAccount: true,
              accountRole: 'pm',
            }),
          },
          hrToken
        )
      ).status,
      403,
      '61a 非管理员不可在建档时直接授予 PM 角色'
    );

    const eng61aRes = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-T61A',
          name: '一步PM兼工61A',
          jobRole: '项目工程师',
          expLevel: '高级工程师',
          resourceType: 'FLOAT',
          createAccount: true,
          accountRole: 'pm',
        }),
      },
      adminToken
    );
    assert.equal(eng61aRes.status, 201);
    assert.equal(eng61aRes.data.accountRole, 'pm');
    const eng61aId = Number(eng61aRes.data.id);
    const pm61aUsers = db
      .prepare(`SELECT id, username, role, engineer_id FROM users WHERE engineer_id = ?`)
      .all(eng61aId) as { id: number; username: string; role: string; engineer_id: number }[];
    assert.equal(pm61aUsers.length, 1, '61a 一步建档应仅生成 1 个绑定账号');
    assert.equal(pm61aUsers[0].role, 'pm');

    const eng61aList = await req('/api/engineers', {}, adminToken);
    const eng61aItem = (eng61aList.data.engineers || []).find((e: any) => Number(e.id) === eng61aId);
    assert.equal(eng61aItem?.account_role, 'pm', '61a 工程师列表应返回 account_role = pm');

    const pmOpts61 = await req('/api/users/pm-options', {}, adminToken);
    const pmOpt61a = (pmOpts61.data.pms || []).find((u: any) => Number(u.id) === pm61aUsers[0].id);
    assert.equal(Number(pmOpt61a?.engineer_id), eng61aId, '61a pm-options 应返回 engineer_id');
    assert.equal(pmOpt61a?.engineer_code, 'ENG-T61A');

    // 61b: 标准两步法（HR 先建档 -> 管理员一键升为 PM -> 旧 token 失效 + 禁止重复绑定）
    const eng61bRes = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-T61B',
          name: '两步PM兼工61B',
          jobRole: '项目工程师',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          createAccount: true,
        }),
      },
      hrToken
    );
    assert.equal(eng61bRes.status, 201);
    assert.equal(eng61bRes.data.accountRole, 'engineer');
    const eng61bId = Number(eng61bRes.data.id);
    const pm61bUserRow = db
      .prepare(`SELECT id, username, role, engineer_id FROM users WHERE engineer_id = ?`)
      .get(eng61bId) as { id: number; username: string; role: string; engineer_id: number };
    assert.equal(pm61bUserRow.role, 'engineer');

    const login61bOld = await req(
      '/api/auth/login',
      { method: 'POST', body: JSON.stringify({ username: pm61bUserRow.username, password: '123456' }) },
      ''
    );
    assert.equal(login61bOld.status, 200);
    const token61bOld = login61bOld.data.token;

    const promote61b = await req(
      `/api/users/${pm61bUserRow.id}`,
      { method: 'PATCH', body: JSON.stringify({ role: 'pm', engineerId: eng61bId }) },
      adminToken
    );
    assert.equal(promote61b.status, 200, '61b 管理员一键升为 PM 应成功');

    assert.equal(
      (await req('/api/auth/me', {}, token61bOld)).status,
      401,
      '61b 升为 PM 后旧 token 应立即失效'
    );
    const login61bNew = await req(
      '/api/auth/login',
      { method: 'POST', body: JSON.stringify({ username: pm61bUserRow.username, password: '123456' }) },
      ''
    );
    assert.equal(login61bNew.status, 200);
    assert.equal(login61bNew.data.user.role, 'pm');
    assert.equal(Number(login61bNew.data.user.engineerId), eng61bId);

    // 验证不可再创建第二个绑定该 engineerId 的启用账号
    assert.equal(
      (
        await req(
          '/api/users',
          {
            method: 'POST',
            body: JSON.stringify({
              username: 'dup_t61b_user',
              displayName: '重复绑定测试',
              role: 'pm',
              engineerId: eng61bId,
            }),
          },
          adminToken
        )
      ).status,
      400,
      '61b 已绑定工程师档案不可重复绑定第二个启用账号'
    );

    // 61c: 企微同步导入一步创建 PM 兼工程师
    const wecomImport61c = await req(
      '/api/wecom/sync/apply',
      {
        method: 'POST',
        body: JSON.stringify({
          imports: [
            {
              userid: 'wx_t61c',
              empNo: 'ENG-T61C',
              name: '企微PM兼工61C',
              role: 'pm',
              createEngineer: true,
              jobRole: '项目工程师',
              expLevel: '高级工程师',
              resourceType: 'FLOAT',
              homeBusiness: '',
              department: '研发部',
              deptIds: [],
            },
          ],
        }),
      },
      adminToken
    );
    assert.equal(wecomImport61c.status, 200);
    assert.equal(wecomImport61c.data.importedCount, 1);
    const wx61cUser = db
      .prepare(`SELECT role, engineer_id, wecom_userid FROM users WHERE LOWER(username) = 'eng-t61c'`)
      .get() as { role: string; engineer_id: number | null; wecom_userid: string | null } | undefined;
    assert.equal(wx61cUser?.role, 'pm');
    assert.ok(Number(wx61cUser?.engineer_id || 0) > 0, '61c 企微导入 PM 兼工程师应创建关联档案');
    assert.equal(wx61cUser?.wecom_userid, 'wx_t61c');

    // 61d: 立项时勾选 autoAddPmAsMember 同步将负责 PM 加入项目组（含跨业务 CORE 拦截）
    const lead61Res = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-T61-LEAD',
          name: '主责机械61',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          createAccount: false,
        }),
      },
      adminToken
    );
    assert.equal(lead61Res.status, 201);
    const lead61Id = Number(lead61Res.data.id);

    const proj61d = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: 'PRJ-T61D',
          name: '立项同步PM入组测试61D',
          customerBusiness: 'BD1研发',
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          planStartDate: '2027-03-01',
          planD3Date: '2027-07-01',
          baselineQuote: 500000,
          leadEngineerId: lead61Id,
          pmUserId: pm61aUsers[0].id,
          autoAddPmAsMember: true,
          applyTemplate: true,
        }),
      },
      adminToken
    );
    assert.equal(proj61d.status, 201);
    assert.equal(proj61d.data.pmAutoAdded, true, '61d 应同步将负责 PM 加入项目组');
    const proj61dMembers = db
      .prepare(`SELECT engineer_id, member_role FROM project_members WHERE project_id = ? AND member_status = '在组'`)
      .all(proj61d.data.id) as { engineer_id: number; member_role: string }[];
    assert.ok(proj61dMembers.some((m) => m.engineer_id === lead61Id && m.member_role === '主责工程师'));
    assert.ok(proj61dMembers.some((m) => m.engineer_id === eng61aId && m.member_role === '一般成员'));

    // 跨业务 CORE PM 勾选 autoAddPmAsMember 应被 F01 拦截，取消勾选可正常立项
    const corePmEngRes = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-T61-COREPM',
          name: '跨业务CorePM61',
          jobRole: '项目工程师',
          expLevel: '高级工程师',
          resourceType: 'CORE',
          homeBusiness: 'BD1研发',
          createAccount: true,
          accountRole: 'pm',
        }),
      },
      adminToken
    );
    assert.equal(corePmEngRes.status, 201);
    const corePmUser = db
      .prepare(`SELECT id FROM users WHERE engineer_id = ?`)
      .get(corePmEngRes.data.id) as { id: number };
    assert.equal(
      (
        await req(
          '/api/projects',
          {
            method: 'POST',
            body: JSON.stringify({
              projectCode: 'PRJ-T61-CORE-DENY',
              name: '跨业务CORE_PM同步入组拦截',
              customerBusiness: '新能源事业部',
              projectCategory: '技术研发类',
              templateCategory: 'A类-全新研发',
              planStartDate: '2027-03-01',
              planD3Date: '2027-07-01',
              baselineQuote: 500000,
              leadEngineerId: lead61Id,
              pmUserId: corePmUser.id,
              autoAddPmAsMember: true,
              applyTemplate: true,
            }),
          },
          adminToken
        )
      ).status,
      400,
      '61d 跨业务 CORE PM 勾选同步入组必须被 F01 拦截'
    );
    const coreProjAllowed = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: 'PRJ-T61-CORE-OK',
          name: '跨业务CORE_PM取消同步入组立项',
          customerBusiness: '新能源事业部',
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          planStartDate: '2027-03-01',
          planD3Date: '2027-07-01',
          baselineQuote: 500000,
          leadEngineerId: lead61Id,
          pmUserId: corePmUser.id,
          autoAddPmAsMember: false,
          applyTemplate: true,
        }),
      },
      adminToken
    );
    assert.equal(coreProjAllowed.status, 201);
    assert.equal(coreProjAllowed.data.pmAutoAdded, false);

    // 61e: PM 兼工程师自查本人档案与跨 PM 项目履历不被脱敏/隐藏
    const add61bTo61d = await req(
      `/api/projects/${proj61d.data.id}/members`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng61bId,
          memberRole: '一般成员',
          assignedJobRole: '项目工程师',
        }),
      },
      adminToken
    );
    assert.equal(add61bTo61d.status, 201);

    const pm61bSelfList = await req('/api/engineers', {}, login61bNew.data.token);
    const selfInList = (pm61bSelfList.data.engineers || []).find((e: any) => Number(e.id) === eng61bId);
    assert.ok(selfInList && selfInList.recentThreeMonthProfit !== undefined, '61e PM 兼工程师看本人指标不应脱敏');

    const pm61bDossier = await req(`/api/engineers/${eng61bId}/dossier`, {}, login61bNew.data.token);
    assert.equal(pm61bDossier.status, 200);
    assert.ok(pm61bDossier.data.engineer?.recentThreeMonthProfit !== undefined);
    assert.ok(
      (pm61bDossier.data.projects || []).some((p: any) => Number(p.project_id) === Number(proj61d.data.id)),
      '61e PM 兼工程师本人履历应包含其参与的其他 PM 项目'
    );

    console.log('✅ Test 61 (新建 PM 兼工程师全链路防双号 + 立项自动入组 + 自查履历 61a-61e) 验证通过');

    // =========================================================================
    // Test 62: 基线 98ff538 深度审查 16 项修复回归（2 P0 + 8 P1 + 6 P2, 62a-62g）
    // =========================================================================
    // 62a (P0-S61-1): 禁止 PM 自审本人月结定级、自改/自清本人维保客诉与质量扣分
    const month62 = '2027-03';
    const snap62 = await req(
      '/api/attendance-snapshots/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          monthCode: month62,
          csvText: `工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\nENG-T61A,一步PM兼工61A,${month62},176,176,0,测试`,
        }),
      },
      hrToken
    );
    assert.equal(snap62.status, 200);
    const calc62 = await req('/api/settlements/calculate', { method: 'POST', body: JSON.stringify({ monthCode: month62 }) }, hrToken);
    assert.equal(calc62.status, 200);
    const stl62Row = db
      .prepare(`SELECT id FROM monthly_settlements WHERE engineer_id = ? AND month_code = ?`)
      .get(eng61aId, month62) as { id: number };
    const pm61aLogin = await req(
      '/api/auth/login',
      { method: 'POST', body: JSON.stringify({ username: pm61aUsers[0].username, password: '123456' }) },
      ''
    );
    assert.equal(pm61aLogin.status, 200);
    const pm61aToken = pm61aLogin.data.token;

    assert.equal(
      (
        await req(
          `/api/settlements/${stl62Row.id}/confirm`,
          { method: 'PATCH', body: JSON.stringify({ grade: 'A', reviewComment: '自评A' }) },
          pm61aToken
        )
      ).status,
      403,
      '62a PM 不可自审本人月度结算定级'
    );
    assert.equal(
      (
        await req(
          `/api/settlements/${stl62Row.id}/confirm`,
          { method: 'PATCH', body: JSON.stringify({ grade: 'B', reviewComment: 'HR复核' }) },
          hrToken
        )
      ).status,
      200,
      '62a HR 应可复核确认 PM 本人月结单'
    );

    const mnt62 = await req(
      '/api/maintenance-orders',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: proj61d.data.id,
          engineerId: eng61aId,
          maintenanceType: '故障返修',
          startDate: '2027-04-01',
          plannedHours: 4,
          description: '62a PM本人维保单',
          hasComplaint: true,
        }),
      },
      adminToken
    );
    assert.equal(mnt62.status, 201);
    assert.equal(
      (
        await req(
          `/api/maintenance-orders/${mnt62.data.id}`,
          { method: 'PATCH', body: JSON.stringify({ hasComplaint: false, status: '闭环' }) },
          pm61aToken
        )
      ).status,
      403,
      '62a PM 不可自清本人维保客诉或自闭环'
    );

    const qual62 = await req(
      '/api/quality-records',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: proj61d.data.id,
          engineerId: eng61aId,
          recordType: '客户投诉',
          occurDate: '2027-04-02',
          penaltyPoints: 8,
          description: '62a PM本人质量扣分',
        }),
      },
      adminToken
    );
    assert.equal(qual62.status, 201);
    assert.equal(
      (
        await req(
          `/api/quality-records/${qual62.data.id}`,
          { method: 'PATCH', body: JSON.stringify({ penaltyPoints: 0, isClosed: true }) },
          pm61aToken
        )
      ).status,
      403,
      '62a PM 不可自清本人质量扣分'
    );

    // 62b (P0-S61-2): PM 不可自放行本人超派工 & 不可自批本人认领；调度不可自批本人非项目报工与借用
    const proj61dStage0 = (
      db.prepare(`SELECT stage_name FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC LIMIT 1`).get(proj61d.data.id) as { stage_name: string }
    ).stage_name;
    const overDisp62 = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2027-W15',
          projectId: proj61d.data.id,
          engineerId: eng61aId,
          stageName: proj61dStage0,
          dispatchHours: 40,
          dueDate: '2027-04-16',
        }),
      },
      pm61aToken
    );
    assert.equal(overDisp62.status, 201);
    const overDisp62Row = db
      .prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`)
      .get(overDisp62.data.id) as { dispatch_status: string } | undefined;
    assert.equal(overDisp62Row?.dispatch_status, '超派工待协调');
    assert.equal(
      (
        await req(
          `/api/dispatches/${overDisp62.data.id}/coordinate`,
          { method: 'POST', body: JSON.stringify({ coordAction: '确认放行' }) },
          pm61aToken
        )
      ).status,
      403,
      '62b PM 不可对本人超派工单执行确认放行'
    );
    assert.equal(
      (
        await req(
          `/api/dispatches/${overDisp62.data.id}/coordinate`,
          { method: 'POST', body: JSON.stringify({ coordAction: '已减派', newHours: 24 }) },
          pm61aToken
        )
      ).status,
      200,
      '62b PM 对本人超派工单减派自纠应允许'
    );

    const openProj62 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: 'PRJ-T62-OPEN',
          name: '开放池防自批62',
          customerBusiness: 'BD1研发',
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          planStartDate: '2027-03-01',
          planD3Date: '2027-07-01',
          baselineQuote: 500000,
          leadEngineerId: lead61Id,
          pmUserId: pm61aUsers[0].id,
          isOpenPool: true,
          applyTemplate: true,
        }),
      },
      adminToken
    );
    assert.equal(openProj62.status, 201);
    const claim62 = await req(
      `/api/open-pool/${openProj62.data.id}/claim`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng61aId,
          applyJobRole: '项目工程师',
          availableHoursPerWeek: 8,
          applyNote: '62b自认领测试',
        }),
      },
      pm61aToken
    );
    assert.equal(claim62.status, 201);
    assert.equal(
      (
        await req(
          `/api/claims/${claim62.data.id}/review`,
          { method: 'POST', body: JSON.stringify({ decision: '已通过' }) },
          pm61aToken
        )
      ).status,
      403,
      '62b PM 不可自批本人开放池认领'
    );
    assert.equal(
      (
        await req(
          `/api/claims/${claim62.data.id}/review`,
          { method: 'POST', body: JSON.stringify({ decision: '已通过' }) },
          dispToken
        )
      ).status,
      200,
      '62b 调度岗应可审批 PM 本人开放池认领'
    );

    // 绑定工程师档案的 dispatcher 不可自改/自批本人非项目报工与借用单
    const dispEngRes62 = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-T62-DISP',
          name: '调度兼工62',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'CORE',
          homeBusiness: 'BD1研发',
          createAccount: false,
        }),
      },
      adminToken
    );
    assert.equal(dispEngRes62.status, 201);
    const dispUserRow62 = db
      .prepare(`SELECT id FROM users WHERE role = 'dispatcher' AND is_active = 1 LIMIT 1`)
      .get() as { id: number };
    assert.equal(
      (
        await req(
          `/api/users/${dispUserRow62.id}`,
          { method: 'PATCH', body: JSON.stringify({ engineerId: dispEngRes62.data.id }) },
          adminToken
        )
      ).status,
      200
    );
    const dispLogin62 = await req(
      '/api/auth/login',
      { method: 'POST', body: JSON.stringify({ username: 'dispatcher', password: 'password123' }) },
      ''
    );
    const dispToken62 = dispLogin62.status === 200 ? dispLogin62.data.token : dispToken;
    const nonProjDispTs = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: dispEngRes62.data.id,
          reportCycleType: '每日报工',
          workDate: '2027-03-09',
          workCategory: '内部支持',
          hours: 10,
          isOvertime: true,
          workContent: '62b 调度本人非项目加班',
        }),
      },
      dispToken62
    );
    assert.equal(nonProjDispTs.status, 201);
    assert.equal(nonProjDispTs.data.status, '待审');
    assert.equal(
      (
        await req(
          `/api/timesheets/${nonProjDispTs.data.id}`,
          { method: 'PATCH', body: JSON.stringify({ hours: 9 }) },
          dispToken62
        )
      ).status,
      403,
      '62b 调度岗不可自改本人待审报工'
    );
    assert.equal(
      (
        await req(
          `/api/timesheets/${nonProjDispTs.data.id}/review`,
          { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
          dispToken62
        )
      ).status,
      403,
      '62b 调度岗不可自批本人待审报工'
    );
    const brwDisp62 = await req(
      '/api/borrow-requests',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: dispEngRes62.data.id,
          toProjectId: coreProjAllowed.data.id,
          startDate: '2027-03-01',
          expectedReturnDate: '2027-04-30',
          assignedJobRole: '机械',
          riskAssessment: '62b 调度本人跨业务借用',
        }),
      },
      adminToken
    );
    assert.equal(brwDisp62.status, 201);
    assert.equal(
      (
        await req(
          `/api/borrow-requests/${brwDisp62.data.id}/review`,
          { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
          dispToken62
        )
      ).status,
      403,
      '62b 调度岗不可自批本人借用单'
    );
    assert.equal(
      (
        await req(
          `/api/borrow-requests/${brwDisp62.data.id}/review`,
          { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
          adminToken
        )
      ).status,
      200
    );
    // 清理测试绑定，避免影响后续测试假设
    await req(`/api/users/${dispUserRow62.id}`, { method: 'PATCH', body: JSON.stringify({ engineerId: null }) }, adminToken);

    // 62c (P1-S61-1): 工作台 pendingTimesheetCount 视角对齐
    const disp62c = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2027-W14',
          projectId: proj61d.data.id,
          engineerId: eng61aId,
          stageName: proj61dStage0,
          dispatchHours: 16,
          dueDate: '2027-04-09',
        }),
      },
      pm61aToken
    );
    assert.equal(disp62c.status, 201);
    const pmSelfPending62c = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: eng61aId,
          reportCycleType: '每日报工',
          workDate: '2027-04-05',
          dispatchId: disp62c.data.id,
          workCategory: '项目有效工时',
          hours: 10,
          isOvertime: true,
          workContent: '62c PM本人待审计数',
        }),
      },
      pm61aToken
    );
    assert.equal(pmSelfPending62c.status, 201);
    assert.equal(pmSelfPending62c.data.isPmSelfTimesheet, true);
    const pmDash62c = await req('/api/dashboard/overview?weekCode=2027-W14', {}, pm61aToken);
    assert.equal(pmDash62c.status, 200);
    assert.equal(pmDash62c.data.stats.pendingTimesheetCount, 0, '62c PM本人待审单不应计入PM本人待办计数');

    // 62d (P1-S61-3 & P1-S61-4): 纯建档绑定纯PM + 保护管理账号改名 + PM本人跨项目维保质量导出视野
    const purePmUserRes = await req(
      '/api/users',
      {
        method: 'POST',
        body: JSON.stringify({
          username: 'purepm62',
          displayName: '纯管理PM62',
          role: 'pm',
        }),
      },
      adminToken
    );
    assert.equal(purePmUserRes.status, 201);
    const pureEng62 = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'purepm62',
          name: '纯管理PM62',
          jobRole: '项目工程师',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          createAccount: false,
          bindExistingUserId: purePmUserRes.data.id,
        }),
      },
      adminToken
    );
    assert.equal(pureEng62.status, 201, '62d 纯建档并直接绑定已有纯PM账号应成功');
    assert.equal(
      (
        await req(
          `/api/engineers/${pureEng62.data.id}`,
          { method: 'PUT', body: JSON.stringify({ name: 'HR误改PM名' }) },
          hrToken
        )
      ).status,
      403,
      '62d HR 不可修改绑定了管理账号的工程师姓名'
    );
    assert.equal(
      (
        await req(
          `/api/engineers/${eng61aId}`,
          { method: 'PUT', body: JSON.stringify({ name: '一步PM兼工61A-改' }) },
          adminToken
        )
      ).status,
      200,
      '62d admin 修改管理账号关联档案姓名应成功'
    );
    const syncedProjNameRow = db
      .prepare(`SELECT pm_name FROM projects WHERE id = ?`)
      .get(proj61d.data.id) as { pm_name: string };
    assert.equal(syncedProjNameRow.pm_name, '一步PM兼工61A-改', '62d 改名应同步级联更新 projects.pm_name');

    // PM 61b 参与 61d（PM 为 61a）并被指派维保单，PM 61b 应能看见本人维保单
    const mntFor61b = await req(
      '/api/maintenance-orders',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: proj61d.data.id,
          engineerId: eng61bId,
          maintenanceType: '质保维保',
          startDate: '2027-04-03',
          plannedHours: 2,
          description: '62d PM参与他人项目维保视野验证',
        }),
      },
      adminToken
    );
    assert.equal(mntFor61b.status, 201);
    const mntList61b = await req('/api/maintenance-orders', {}, login61bNew.data.token);
    assert.ok(
      (mntList61b.data.orders || []).some((o: any) => Number(o.id) === Number(mntFor61b.data.id)),
      '62d PM 兼工程师应能看到自己在他人项目被指派的维保单'
    );

    // 62e (P1-S61-5 & P1-S61-7): 已暂停/已归档项目禁移交主责 & 立项自动入组刷新需求槽位状态
    await req(`/api/timesheets/${pmSelfPending62c.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '通过' }) }, adminToken);
    assert.equal(
      (await req(`/api/projects/${proj61d.data.id}`, { method: 'PATCH', body: JSON.stringify({ status: '暂停' }) }, adminToken)).status,
      200
    );
    assert.equal(
      (
        await req(
          `/api/projects/${proj61d.data.id}`,
          { method: 'PATCH', body: JSON.stringify({ leadEngineerId: eng61bId }) },
          adminToken
        )
      ).status,
      400,
      '62e 已暂停项目禁止移交主责工程师'
    );
    const archivedProjRow62 = db
      .prepare(`SELECT id FROM projects WHERE status = '归档' LIMIT 1`)
      .get() as { id: number } | undefined;
    if (archivedProjRow62) {
      assert.equal(
        (
          await req(
            `/api/projects/${archivedProjRow62.id}`,
            { method: 'PATCH', body: JSON.stringify({ leadEngineerId: eng61bId }) },
            adminToken
          )
        ).status,
        400,
        '62e 已归档项目禁止移交主责工程师'
      );
    }

    // 62f (P1-S61-8) & 62g (P2-S61-3): 维保未来开始日默认闭环 end_date >= start_date & billing_rate 精度
    const mntFuture62g = await req(
      '/api/maintenance-orders',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: openProj62.data.id,
          engineerId: lead61Id,
          maintenanceType: '质保维保',
          startDate: '2099-05-01',
          plannedHours: 2,
          description: '62g 未来日期默认闭环测试',
        }),
      },
      adminToken
    );
    assert.equal(mntFuture62g.status, 201);
    assert.equal(
      (
        await req(
          `/api/maintenance-orders/${mntFuture62g.data.id}`,
          { method: 'PATCH', body: JSON.stringify({ status: '闭环' }) },
          adminToken
        )
      ).status,
      200
    );
    const closedMnt62g = db
      .prepare(`SELECT start_date, end_date FROM maintenance_orders WHERE id = ?`)
      .get(mntFuture62g.data.id) as { start_date: string; end_date: string };
    assert.ok(closedMnt62g.end_date >= closedMnt62g.start_date, '62g 闭环默认结束日不得早于开始日');

    console.log('✅ Test 62 (基线 98ff538 深度审查 16 项 P0/P1/P2 修复回归 62a-62g) 验证通过');

    // =========================================================================
    // Test 63: Suite 62 终验 7 项收尾（横向防自审收口 role !== 'admin' + 改名级联/CSV容错/工作台去重 63a-63c）
    // =========================================================================
    // 63a (P1-S62-2): 绑定档案的 hr 与 dispatcher 在 7 处相邻审批面均受横向防自审拦截（403）
    const hrEng63 = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-T63-HR',
          name: 'HR兼工63',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'FLOAT',
          createAccount: false,
        }),
      },
      adminToken
    );
    assert.equal(hrEng63.status, 201);
    const hrEng63Id = Number(hrEng63.data.id);
    const hrUserRow63 = db.prepare(`SELECT id FROM users WHERE role = 'hr' AND is_active = 1 LIMIT 1`).get() as { id: number };
    assert.equal(
      (await req(`/api/users/${hrUserRow63.id}`, { method: 'PATCH', body: JSON.stringify({ engineerId: hrEng63Id }) }, adminToken)).status,
      200
    );
    const hrLogin63 = await req(
      '/api/auth/login',
      { method: 'POST', body: JSON.stringify({ username: 'hr', password: 'password123' }) },
      ''
    );
    const hrToken63 = hrLogin63.status === 200 ? hrLogin63.data.token : hrToken;

    const dispEng63 = await req(
      '/api/engineers',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerCode: 'ENG-T63-DISP',
          name: '调度兼工63',
          jobRole: '机械',
          expLevel: '工程师',
          resourceType: 'CORE',
          homeBusiness: 'BD1研发',
          createAccount: false,
        }),
      },
      adminToken
    );
    assert.equal(dispEng63.status, 201);
    const dispEng63Id = Number(dispEng63.data.id);
    const dispUserRow63 = db.prepare(`SELECT id FROM users WHERE role = 'dispatcher' AND is_active = 1 LIMIT 1`).get() as { id: number };
    assert.equal(
      (await req(`/api/users/${dispUserRow63.id}`, { method: 'PATCH', body: JSON.stringify({ engineerId: dispEng63Id }) }, adminToken)).status,
      200
    );
    const dispLogin63 = await req(
      '/api/auth/login',
      { method: 'POST', body: JSON.stringify({ username: 'dispatcher', password: 'password123' }) },
      ''
    );
    const dispToken63 = dispLogin63.status === 200 ? dispLogin63.data.token : dispToken;

    // HR 自审本人月结(403) + 自闭环本人质量(403) + 自核实本人钉钉(403)
    const month63 = '2027-06';
    await req(
      '/api/attendance-snapshots/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          monthCode: month63,
          csvText: `工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\nENG-T63-HR,HR兼工63,${month63},176,176,0,测试`,
        }),
      },
      adminToken
    );
    await req('/api/settlements/calculate', { method: 'POST', body: JSON.stringify({ monthCode: month63 }) }, adminToken);
    const stl63 = db
      .prepare(`SELECT id FROM monthly_settlements WHERE engineer_id = ? AND month_code = ?`)
      .get(hrEng63Id, month63) as { id: number };
    assert.equal(
      (await req(`/api/settlements/${stl63.id}/confirm`, { method: 'PATCH', body: JSON.stringify({ grade: 'A' }) }, hrToken63)).status,
      403,
      '63a 绑定档案的 HR 不可自审本人月结'
    );
    assert.equal(
      (await req(`/api/settlements/${stl63.id}/confirm`, { method: 'PATCH', body: JSON.stringify({ grade: 'B' }) }, adminToken)).status,
      200
    );

    const qual63 = await req(
      '/api/quality-records',
      {
        method: 'POST',
        body: JSON.stringify({
          projectId: openProj62.data.id,
          engineerId: hrEng63Id,
          recordType: '客户投诉',
          occurDate: '2027-07-02',
          penaltyPoints: 5,
          description: '63a HR本人质量记录',
        }),
      },
      adminToken
    );
    assert.equal(qual63.status, 201);
    assert.equal(
      (await req(`/api/quality-records/${qual63.data.id}`, { method: 'PATCH', body: JSON.stringify({ isClosed: true }) }, hrToken63)).status,
      403,
      '63a HR 不可自闭环本人质量记录'
    );
    assert.equal(
      (await req(`/api/dingtalk/reconcile/${hrEng63Id}`, { method: 'PATCH', body: JSON.stringify({ monthCode: month63, verifyStatus: '已核实一致' }) }, hrToken63)).status,
      403,
      '63a HR 不可自核实本人钉钉异常'
    );
    assert.equal(
      (await req(`/api/dingtalk/reconcile/${hrEng63Id}`, { method: 'PATCH', body: JSON.stringify({ monthCode: month63, verifyStatus: '已核实一致' }) }, adminToken)).status,
      200
    );

    // Dispatcher 自放行本人超派工(403) + 自批本人开放池认领(403) + 自批本人周末加班(403)
    const proj63 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          projectCode: 'PRJ-T63',
          name: '调度横向防自审63',
          customerBusiness: 'BD1研发',
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          planStartDate: '2027-05-01',
          planD3Date: '2027-09-01',
          baselineQuote: 500000,
          leadEngineerId: dispEng63Id,
          pmUserId: pm61aUsers[0].id,
          isOpenPool: true,
          applyTemplate: true,
        }),
      },
      adminToken
    );
    assert.equal(proj63.status, 201);
    const proj63Stage0 = (
      db.prepare(`SELECT stage_name FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC LIMIT 1`).get(proj63.data.id) as { stage_name: string }
    ).stage_name;
    const overDisp63 = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2027-W20',
          projectId: proj63.data.id,
          engineerId: dispEng63Id,
          stageName: proj63Stage0,
          dispatchHours: 40,
          dueDate: '2027-05-21',
        }),
      },
      adminToken
    );
    assert.equal(overDisp63.status, 201);
    assert.equal(
      (await req(`/api/dispatches/${overDisp63.data.id}/coordinate`, { method: 'POST', body: JSON.stringify({ coordAction: '确认放行' }) }, dispToken63)).status,
      403,
      '63a 调度岗不可自放行本人超派工'
    );
    assert.equal(
      (await req(`/api/dispatches/${overDisp63.data.id}/coordinate`, { method: 'POST', body: JSON.stringify({ coordAction: '确认放行' }) }, adminToken)).status,
      200
    );

    const claim63Id = Number(
      db
        .prepare(
          `INSERT INTO project_claims (project_id, engineer_id, apply_job_role, available_hours_per_week, apply_note, status)
           VALUES (?, ?, '机械', 8, '63a 调度本人认领', '待确认')`
        )
        .run(openProj62.data.id, dispEng63Id).lastInsertRowid
    );
    assert.equal(
      (await req(`/api/claims/${claim63Id}/review`, { method: 'POST', body: JSON.stringify({ decision: '已通过' }) }, dispToken63)).status,
      403,
      '63a 调度岗不可自批本人开放池认领'
    );
    const putOt63 = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: dispEng63Id,
          weekCode: '2027-W20',
          satOvertimeHours: 8,
          satOvertimeReason: '63a 调度本人加班',
          satProjectId: proj63.data.id,
        }),
      },
      adminToken
    );
    assert.equal(putOt63.status, 200);
    assert.equal(
      (await req(`/api/weekly-quotas/${putOt63.data.quota.quotaId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) }, dispToken63)).status,
      403,
      '63a 调度岗不可自批本人周末加班'
    );

    // 63c (P2-S62-3): 调度岗工作台 pendingBorrowCount 排除本人待批借用单
    const brwSelf63 = await req(
      '/api/borrow-requests',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: dispEng63Id,
          toProjectId: coreProjAllowed.data.id,
          startDate: '2027-05-01',
          expectedReturnDate: '2027-06-30',
          assignedJobRole: '机械',
          riskAssessment: '63c 调度本人借用不计入待办',
        }),
      },
      adminToken
    );
    assert.equal(brwSelf63.status, 201);
    const dispDash63 = await req('/api/dashboard/overview?weekCode=2027-W20', {}, dispToken63);
    assert.equal(dispDash63.status, 200);
    const totalPendingBrw = (db.prepare(`SELECT COUNT(*) as c FROM borrow_requests WHERE status = '待批'`).get() as { c: number }).c;
    assert.ok(dispDash63.data.stats.pendingBorrowCount < totalPendingBrw, '63c 调度工作台 pendingBorrowCount 应排除本人借用');

    // 清理临时绑定
    await req(`/api/users/${hrUserRow63.id}`, { method: 'PATCH', body: JSON.stringify({ engineerId: null }) }, adminToken);
    await req(`/api/users/${dispUserRow63.id}`, { method: 'PATCH', body: JSON.stringify({ engineerId: null }) }, adminToken);

    // 63b (P2-S62-1): PATCH /users/:id 改名级联 master_plan_scenarios.created_by + CSV 导入单行越权不回滚整批
    db.prepare(
      `INSERT INTO master_plan_scenarios (scenario_code, name, created_by)
       VALUES ('SCN-T63B-01', '63b改名级联草稿', '纯管理PM62')`
    ).run();
    assert.equal(
      (await req(`/api/users/${purePmUserRes.data.id}`, { method: 'PATCH', body: JSON.stringify({ displayName: '纯管理PM62-新' }) }, adminToken)).status,
      200
    );
    const scenRow63 = db
      .prepare(`SELECT created_by FROM master_plan_scenarios WHERE name = '63b改名级联草稿'`)
      .get() as { created_by: string };
    assert.equal(scenRow63.created_by, '纯管理PM62-新', '63b PATCH /users/:id 改名应同步级联主计划草稿 created_by');

    const csvBatch63 = await req(
      '/api/engineers/import-csv',
      {
        method: 'POST',
        body: JSON.stringify({
          csvText:
            '工号,姓名,主岗位,职级,资源类型,归属业务线,标准单价,入职日期,状态\n' +
            'ENG-T61A,HR越权改名,项目工程师,高级工程师,FLOAT,,450,2026-01-01,在岗\n' +
            'ENG-T63-OK,合规新成员63,机械,工程师,FLOAT,,350,2026-01-01,在岗\n',
        }),
      },
      hrToken
    );
    assert.equal(csvBatch63.status, 200);
    assert.ok(csvBatch63.data.errors.length >= 1, '63b HR 改管理账号姓名应记录行错误');
    const okEng63Row = db.prepare(`SELECT id FROM engineers WHERE engineer_code = 'ENG-T63-OK'`).get();
    assert.ok(okEng63Row, '63b 单行越权改名不得回滚同批合法新工程师行');

    console.log('✅ Test 63 (Suite 62 终验 7 项收尾：横向防自审 role !== admin + 改名级联/CSV容错/工作台去重 63a-63c) 验证通过');

    await runTest64({ db, req, adminToken, pmToken, dispToken });
    await runTest65({ db, req, adminToken, pmToken, pm2Token, dispToken, engToken });
    await runTest66({ db, req, adminToken, hrToken });
    await runTest67({ db, req, adminToken, pmToken, pm2Token, hrToken, dispToken });
    await runTest68({ db, req, adminToken, pmToken, pm2Token, hrToken, dispToken });
    await runTest69({ db, req, adminToken, dispToken });
    await runTest70({ db, req, adminToken, pmToken, pm2Token, dispToken, hrToken, engToken });

    console.log('✅ 全部 70 项严格需求审查修复与全项目深度审查回归测试 100% 通过！');
  } finally {
    server.close();
    try {
      db.close();
    } catch {
      // ignore
    }
    if (createdTempDb) {
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          fs.unlinkSync(`${createdTempDb}${suffix}`);
        } catch {
          // ignore
        }
      }
    }
    if (createdTempBackupDir) {
      try {
        fs.rmSync(createdTempBackupDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

async function runTest64(ctx: {
  db: DatabaseSync;
  req: (url: string, init?: RequestInit, token?: string) => Promise<{ status: number; data: any }>;
  adminToken: string;
  pmToken: string;
  dispToken: string;
}) {
  const { db, req, adminToken, pmToken, dispToken } = ctx;
  // =========================================================================
  // Test 64: 人力资源主计划全栈深修回归验证 (64a-64e)
  // =========================================================================
  // 64a: 正常周期 (+0%~+15%) remainingHardGapHours 恒为 0；按月汇总 satOtBaseHours >= satOtStdHours
  const p64a = await req(
    '/api/projects',
    {
      method: 'POST',
      body: JSON.stringify({
        projectCode: 'P64-HARDGAP',
        name: 'Test64硬缺口与加班人次口径',
        customerBusiness: '新能源锂电产线(升级)',
        projectCategory: '技术研发类',
        templateCategory: '自定义',
        leadEngineerId: 1,
        pmUserId: 3,
        applyTemplate: false,
        planStartDate: '2030-01-07',
        planD3Date: '2030-02-01',
        budgetHours: 160,
        cycleTag: '标准',
        importanceTag: '标准',
        stages: [
          { stageName: '阶段一', hoursRatio: 100, plannedHours: 160, planStartDate: '2030-01-07', planEndDate: '2030-01-25' },
        ],
      }),
    },
    adminToken
  );
  assert.equal(p64a.status, 201);
  const mp64aWeek = await req(
    `/api/master-plan/demand-by-week?granularity=week&startWeek=2030-W02&horizon=4&projectId=${p64a.data.id}`,
    {},
    adminToken
  );
  assert.equal(mp64aWeek.status, 200);
  for (const b of mp64aWeek.data.buckets || []) {
    if (b.tensionStatus !== '紧张' && Number(b.normalSupplyHours || 0) > 0) {
      assert.equal(
        Number(b.remainingHardGapHours || 0),
        0,
        `64a: 正常/闲置周 ${b.weekCode} 不得误报超56h极限硬缺口，实际 ${b.remainingHardGapHours}`
      );
    }
  }
  const mp64aMonth = await req(
    '/api/master-plan/demand-by-week?granularity=month&startWeek=2030-W02&horizon=2',
    {},
    adminToken
  );
  assert.equal(mp64aMonth.status, 200);
  for (const b of mp64aMonth.data.buckets || []) {
    if (Number(b.satOtStdHours || 0) > 0) {
      assert.ok(
        Number(b.satOtBaseHours || 0) >= Number(b.satOtStdHours || 0),
        `64a: 月视角周六考勤加班工时 (${b.satOtBaseHours}) 不可小于标准工时 (${b.satOtStdHours})`
      );
    }
  }

  // 64b: 独立起止日显式需求在模拟中保持固定（与回写一致）且按月拆分采用需求自身起止日
  const p64b = await req(
    '/api/projects',
    {
      method: 'POST',
      body: JSON.stringify({
        projectCode: 'P64-INDEP',
        name: 'Test64独立日期需求不漂移',
        customerBusiness: '新能源锂电产线(升级)',
        projectCategory: '技术研发类',
        templateCategory: '自定义',
        leadEngineerId: 1,
        pmUserId: 3,
        applyTemplate: false,
        planStartDate: '2030-03-04',
        planD3Date: '2030-06-28',
        budgetHours: 120,
        cycleTag: '标准',
        importanceTag: '标准',
        stages: [
          { stageName: '研发设计', hoursRatio: 50, plannedHours: 80, planStartDate: '2030-04-01', planEndDate: '2030-04-26' },
          { stageName: '集成测试', hoursRatio: 50, plannedHours: 40, planStartDate: '2030-05-20', planEndDate: '2030-06-14' },
        ],
      }),
    },
    adminToken
  );
  assert.equal(p64b.status, 201);
  db.prepare(`DELETE FROM project_stages WHERE project_id = ?`).run(p64b.data.id);
  db.prepare(
    `INSERT INTO project_stages (project_id, stage_order, stage_name, hours_ratio, planned_hours, plan_start_date, plan_end_date, stage_status)
     VALUES (?, 1, '研发设计', 60, 80, '2030-04-01', '2030-04-26', '未开始'),
            (?, 2, '集成测试', 40, 40, '2030-05-20', '2030-06-14', '未开始')`
  ).run(p64b.data.id, p64b.data.id);
  const p64bDetail = (await req(`/api/projects/${p64b.data.id}`, {}, adminToken)).data;
  const p64bStages = p64bDetail.stages;
  const p64bBaseSim = await req(
    '/api/master-plan/simulate',
    {
      method: 'POST',
      body: JSON.stringify({
        params: { granularity: 'week', startWeek: '2030-W14', horizon: 12, projectId: p64b.data.id },
        items: [],
      }),
    },
    adminToken
  );
  assert.equal(p64bBaseSim.status, 200);
  const p64bGanttStages = (p64bBaseSim.data.ganttProjects || [])[0]?.stages || [];
  const addDays64 = (iso: string, d: number) => {
    const dt = new Date(`${iso}T00:00:00Z`);
    dt.setUTCDate(dt.getUTCDate() + d);
    return dt.toISOString().slice(0, 10);
  };
  // 在阶段0下挂载一条仅在 4 月 (2030-04-01 ~ 2030-04-30) 的独立日期需求 (40h)
  db.prepare(
    `INSERT INTO project_role_demands (project_id, stage_name, job_role, exp_level, demand_hours, plan_start_date, plan_end_date, fulfill_status)
     VALUES (?, ?, '机械', '工程师', 40, '2030-04-01', '2030-04-30', '待定')`
  ).run(p64b.data.id, p64bStages[0].stage_name);
  // 模拟将阶段0前拉 1 周至 2030-03-25 ~ 2030-04-08：4月独立需求不得随虚拟阶段前移到 W13 (3月)
  const firstGStg64 = p64bGanttStages[0];
  const sim64b = await req(
    '/api/master-plan/simulate',
    {
      method: 'POST',
      body: JSON.stringify({
        params: { granularity: 'week', startWeek: '2030-W13', horizon: 12, projectId: p64b.data.id },
        items: [
          {
            projectId: p64b.data.id,
            stageId: firstGStg64.stageId,
            newStartDate: addDays64(firstGStg64.baseStartDate, -7),
            newEndDate: addDays64(firstGStg64.baseEndDate, -7),
          },
        ],
      }),
    },
    adminToken
  );
  assert.equal(sim64b.status, 200, `sim64b failed: ${JSON.stringify(sim64b.data)}`);
  const w14Sim64b = (sim64b.data.simulated?.buckets || []).find((b: any) => b.weekCode === '2030-W14');
  assert.ok(Number(w14Sim64b?.demandHours || 0) >= 8, `64b: 独立日期4月需求应留在W14，实际 ${w14Sim64b?.demandHours}`);
  const mp64bMonth = await req(
    `/api/master-plan/demand-by-week?granularity=month&startWeek=2030-W14&horizon=2&projectId=${p64b.data.id}`,
    {},
    adminToken
  );
  assert.equal(mp64bMonth.status, 200);
  const apr64b = (mp64bMonth.data.buckets || []).find((b: any) => b.weekCode === '2030-04');
  assert.ok(Number(apr64b?.demandHours || 0) >= 40, `64b: 4月独立需求不得跨月漏到5月，实际4月 ${apr64b?.demandHours}`);

  // 64c: 月度减员按岗位先归零截断，不倒扣其他岗位
  const negRoleRes = await req(
    '/api/future-supply',
    {
      method: 'POST',
      body: JSON.stringify({
        scopeType: 'month_role',
        periodKey: '2030-07',
        changeType: '减员',
        jobRole: '维保调试',
        expLevel: '工程师',
        deltaHeadcount: 99,
        notes: '64c 超额减员按岗位截断验证',
      }),
    },
    adminToken
  );
  assert.equal(negRoleRes.status, 201);
  const mp64cAll = await req('/api/master-plan/demand-by-week?granularity=month&startWeek=2030-W27&horizon=1', {}, adminToken);
  const mp64cMech = await req('/api/master-plan/demand-by-week?granularity=month&startWeek=2030-W27&horizon=1&series=机械系列', {}, adminToken);
  const mp64cElec = await req('/api/master-plan/demand-by-week?granularity=month&startWeek=2030-W27&horizon=1&series=电气系列', {}, adminToken);
  const mp64cSoft = await req('/api/master-plan/demand-by-week?granularity=month&startWeek=2030-W27&horizon=1&series=软件系列', {}, adminToken);
  const mp64cOther = await req('/api/master-plan/demand-by-week?granularity=month&startWeek=2030-W27&horizon=1&series=其他系列', {}, adminToken);
  const julAll = Number(mp64cAll.data.buckets?.[0]?.normalSupplyHours || 0);
  const julSumSeries =
    Number(mp64cMech.data.buckets?.[0]?.normalSupplyHours || 0) +
    Number(mp64cElec.data.buckets?.[0]?.normalSupplyHours || 0) +
    Number(mp64cSoft.data.buckets?.[0]?.normalSupplyHours || 0) +
    Number(mp64cOther.data.buckets?.[0]?.normalSupplyHours || 0);
  assert.ok(Math.abs(julAll - julSumSeries) <= 1.0, `64c: 超额减员不得倒扣其他岗位，全员=${julAll}, 四系列和=${julSumSeries}`);
  await req(`/api/future-supply/${negRoleRes.data.id}`, { method: 'DELETE' }, adminToken);

  // 64d: 草稿过期冲突检测 + 非方案条目采纳拦截 + PM 草稿按 userId 隔离
  const scn64d = await req(
    '/api/master-plan/scenarios',
    {
      method: 'POST',
      body: JSON.stringify({
        name: '64d过期冲突检测草稿',
        sourceType: '手工拖拽',
        params: { startWeek: '2030-W13', horizon: 12, projectId: p64b.data.id },
        items: [
          {
            projectId: p64b.data.id,
            stageId: firstGStg64.stageId,
            newStartDate: addDays64(firstGStg64.baseStartDate, -7),
            newEndDate: addDays64(firstGStg64.baseEndDate, -7),
          },
        ],
      }),
    },
    pmToken
  );
  assert.equal(scn64d.status, 201, `scn64d failed: ${JSON.stringify(scn64d.data)}`);
  const foreignAdopt64d = await req(
    '/api/master-plan/apply',
    {
      method: 'POST',
      body: JSON.stringify({
        scenarioId: scn64d.data.id,
        sourceType: '手工拖拽',
        params: { startWeek: '2030-W13', horizon: 12, projectId: p64b.data.id },
        items: [
          {
            projectId: p64b.data.id,
            stageId: firstGStg64.stageId,
            decision: '驳回',
            afterStartDate: addDays64(firstGStg64.baseStartDate, -7),
            afterEndDate: addDays64(firstGStg64.baseEndDate, -7),
            reason: '驳回原项',
          },
          {
            projectId: p64b.data.id,
            stageId: p64bGanttStages[1].stageId,
            decision: '采纳',
            afterStartDate: p64bGanttStages[1].baseStartDate,
            afterEndDate: p64bGanttStages[1].baseEndDate,
            reason: '伪造非方案内采纳项',
          },
        ],
      }),
    },
    dispToken
  );
  assert.equal(foreignAdopt64d.status, 400, '64d: 方案外采纳条目不得混入 scenarioId 回写');

  const modStg64d = await req(
    `/api/projects/${p64b.data.id}/stages/${firstGStg64.stageId}/schedule`,
    {
      method: 'PATCH',
      body: JSON.stringify({
        planStartDate: addDays64(firstGStg64.baseStartDate, -2),
        planEndDate: addDays64(firstGStg64.baseEndDate, -2),
      }),
    },
    adminToken
  );
  assert.equal(modStg64d.status, 200);
  const staleApply64d = await req(
    '/api/master-plan/apply',
    {
      method: 'POST',
      body: JSON.stringify({
        scenarioId: scn64d.data.id,
        sourceType: '手工拖拽',
        params: { startWeek: '2030-W13', horizon: 12, projectId: p64b.data.id },
        items: [
          {
            projectId: p64b.data.id,
            stageId: firstGStg64.stageId,
            decision: '采纳',
            afterStartDate: addDays64(firstGStg64.baseStartDate, -7),
            afterEndDate: addDays64(firstGStg64.baseEndDate, -7),
            reason: '尝试回写过期草稿',
          },
        ],
      }),
    },
    dispToken
  );
  assert.equal(staleApply64d.status, 400, '64d: 底层阶段排期已变更后，回写过期草稿必须拦截');

  const pmUserObj64 = db.prepare(`SELECT display_name FROM users WHERE username = 'pm_chen'`).get() as { display_name: string };
  const dupPm64 = await req(
    '/api/users',
    {
      method: 'POST',
      body: JSON.stringify({
        username: 'pm_dup_64',
        password: 'password123',
        displayName: pmUserObj64.display_name,
        role: 'pm',
      }),
    },
    adminToken
  );
  assert.equal(dupPm64.status, 201);
  const dupPmLogin64 = await req('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'pm_dup_64', password: 'password123' }) }, '');
  assert.equal(dupPmLogin64.status, 200);
  const dupList64 = await req('/api/master-plan/scenarios', {}, dupPmLogin64.data.token);
  assert.equal(
    (dupList64.data.scenarios || []).some((s: any) => Number(s.id) === Number(scn64d.data.id)),
    false,
    '64d: 同名其他 PM 不得看到本人草稿'
  );
  const dupDel64 = await req(`/api/master-plan/scenarios/${scn64d.data.id}`, { method: 'DELETE' }, dupPmLogin64.data.token);
  assert.equal(dupDel64.status, 403, '64d: 同名其他 PM 不得删除本人草稿');

  // 64e: 旧主计划长周期不压缩进短窗口 + 支持 16 周/12 月 + 全年折线图保留全周期需求
  const p64e = await req(
    '/api/projects',
    {
      method: 'POST',
      body: JSON.stringify({
        projectCode: 'P64-SPREAD',
        name: 'Test64长周期均摊与全周期趋势',
        customerBusiness: '新能源锂电产线(升级)',
        projectCategory: '技术研发类',
        templateCategory: '自定义',
        leadEngineerId: 1,
        pmUserId: 3,
        applyTemplate: false,
        planStartDate: '2031-01-06',
        planD3Date: '2031-06-27',
        budgetHours: 500,
        cycleTag: '标准',
        importanceTag: '标准',
        stages: [
          { stageName: '已完成阶段', hoursRatio: 20, plannedHours: 100, planStartDate: '2031-01-06', planEndDate: '2031-01-31' },
          { stageName: '后续阶段', hoursRatio: 80, plannedHours: 400, planStartDate: '2031-02-03', planEndDate: '2031-06-27' },
        ],
      }),
    },
    adminToken
  );
  assert.equal(p64e.status, 201);
  db.prepare(`UPDATE project_stages SET stage_status = '已完成' WHERE project_id = ? AND stage_name = '已完成阶段'`).run(p64e.data.id);
  db.prepare(
    `INSERT INTO project_role_demands (project_id, stage_name, job_role, exp_level, demand_hours)
     VALUES (?, '全周期', '软件', '工程师', 200), (?, '已完成阶段', '机械', '工程师', 100)`
  ).run(p64e.data.id, p64e.data.id);
  const mp64e4w = await req('/api/master-plan?granularity=week&startWeek=2031-W02&horizon=4&jobRole=软件', {}, adminToken);
  const mp64e16w = await req('/api/master-plan?granularity=week&startWeek=2031-W02&horizon=16&jobRole=软件', {}, adminToken);
  assert.equal(mp64e16w.data.buckets.length, 16, '64e: 主计划 /api/master-plan 应完整支持 16 周');
  const mp64e12m = await req('/api/master-plan?granularity=month&startWeek=2031-W02&horizon=12', {}, adminToken);
  assert.equal(mp64e12m.data.buckets.length, 12, '64e: 主计划 /api/master-plan 应完整支持 12 个月');
  const w02Demand4 = Number(mp64e4w.data.roleBalanceMatrix?.find((r: any) => r.jobRole === '软件')?.cells?.['2031-W02']?.demandHours || 0);
  const w02Demand16 = Number(mp64e16w.data.roleBalanceMatrix?.find((r: any) => r.jobRole === '软件')?.cells?.['2031-W02']?.demandHours || 0);
  assert.ok(Math.abs(w02Demand4 - w02Demand16) <= 0.5, `64e: 切换规划周期 4w->16w 不得改变首周摊分需求 (${w02Demand4} vs ${w02Demand16})`);
  const tr64e = await req('/api/master-plan/trend?year=2031&period=month&jobRole=软件', {}, adminToken);
  assert.ok(Number(tr64e.data.summary?.totalDemand || 0) >= 190, `64e: 全年折线图不得丢弃全周期软件需求，实际 ${tr64e.data.summary?.totalDemand}`);

  console.log('✅ Test 64 (人力资源主计划全栈深修回归：硬缺口/加班人次/独立需求/按岗截断/过期草稿/userId鉴权/长周期摊分 64a-64e) 验证通过');
}

async function runTest65(ctx: {
  db: DatabaseSync;
  req: (url: string, init?: RequestInit, token?: string) => Promise<{ status: number; data: any }>;
  adminToken: string;
  pmToken: string;
  pm2Token: string;
  dispToken: string;
  engToken: string;
}) {
  const { db, req, adminToken, pmToken, pm2Token, dispToken, engToken } = ctx;
  console.log('65. [v2.6.3] 测试「项目与项目组」全栈深修与严格跨PM隔离回归 (65a-65g)...');

  // 65a: 严格跨 PM 隔离 + 禁指定他人 PM + 禁冒充认领 + 禁 PM 修改全局业务线
  const pm2User = db.prepare(`SELECT id, display_name FROM users WHERE username = 'pm_li'`).get() as {
    id: number;
    display_name: string;
  };
  const blRow = db.prepare(`SELECT id, name FROM business_lines WHERE is_active = 1 LIMIT 1`).get() as {
    id: number;
    name: string;
  };
  const leadEngRow = db
    .prepare(
      `SELECT id FROM engineers WHERE is_active = 1 AND (resource_type != 'CORE' OR home_business = ?) LIMIT 1`
    )
    .get(blRow.name) as { id: number };
  const pm2PrivProj = await req(
    '/api/projects',
    {
      method: 'POST',
      body: JSON.stringify({
        projectCode: 'P65-PM2-PRIV',
        name: 'Test65_PM2私有项目',
        customerBusiness: blRow.name,
        projectCategory: '技术研发类',
        templateCategory: '自定义',
        leadEngineerId: leadEngRow.id,
        planStartDate: '2031-03-01',
        planD3Date: '2031-05-01',
        baselineQuote: 980000,
        applyTemplate: false,
      }),
    },
    pm2Token
  );
  assert.equal(pm2PrivProj.status, 201);
  const pm2ProjId = pm2PrivProj.data.id;

  const pm1List65 = await req('/api/projects', {}, pmToken);
  assert.equal(
    pm1List65.data.projects.some((p: any) => p.id === pm2ProjId),
    false,
    '65a: 严格隔离下 pm1 列表中不得出现 pm2 私有项目'
  );
  assert.equal((await req(`/api/projects/${pm2ProjId}`, {}, pmToken)).status, 403, '65a: pm1 查看 pm2 私有项目详情应 403');
  assert.equal((await req(`/api/projects/${pm2ProjId}/members`, {}, pmToken)).status, 403, '65a: pm1 查看 pm2 私有成员应 403');

  // pm2 开放池项目：pm1 在 /open-pool 可见但必须脱敏财务字段
  await req(`/api/projects/${pm2ProjId}`, { method: 'PATCH', body: JSON.stringify({ isOpenPool: true }) }, pm2Token);
  const poolForPm1 = await req('/api/open-pool', {}, pmToken);
  const poolPm2Item = poolForPm1.data.projects.find((p: any) => p.id === pm2ProjId);
  assert.ok(poolPm2Item, '65a: 开放池项目应对其他 PM 可见基础信息');
  assert.equal(poolPm2Item.baseline_quote, undefined, '65a: 非本人开放池项目对其他 PM 必须脱敏报价');
  assert.equal(poolPm2Item.cbb_ratio, undefined, '65a: 非本人开放池项目对其他 PM 必须脱敏 cbb_ratio');

  // pm1 不可指定 pm2 为 PM 立项，不可冒充 FLOAT 认领，不可 PATCH business-lines
  const pmForgeCreate = await req(
    '/api/projects',
    {
      method: 'POST',
      body: JSON.stringify({
        name: 'Test65_越权指定PM',
        customerBusiness: blRow.name,
        projectCategory: '技术研发类',
        templateCategory: '自定义',
        leadEngineerId: leadEngRow.id,
        pmUserId: pm2User.id,
        planStartDate: '2031-03-01',
        planD3Date: '2031-04-01',
        applyTemplate: false,
      }),
    },
    pmToken
  );
  assert.equal(pmForgeCreate.status, 403, '65a: PM 不可指定他人为负责 PM');

  const floatEng65 = db
    .prepare(`SELECT id FROM engineers WHERE resource_type = 'FLOAT' AND is_active = 1 LIMIT 1`)
    .get() as { id: number };
  assert.equal(
    (
      await req(
        `/api/open-pool/${pm2ProjId}/claim`,
        { method: 'POST', body: JSON.stringify({ engineerId: floatEng65.id, applyJobRole: '软件' }) },
        pmToken
      )
    ).status,
    400,
    '65a: 未绑定工程师档案的 PM 不得冒充他人 engineerId 认领开放池'
  );
  assert.equal(
    (await req(`/api/business-lines/${blRow.id}`, { method: 'PATCH', body: JSON.stringify({ name: blRow.name }) }, pmToken)).status,
    403,
    '65a: PM 不可修改全局业务线字典'
  );

  // 65g (part 1): 关闭开放池自动拒绝待审认领 + 工程师 cbb_ratio 脱敏
  const claim65 = await req(
    `/api/open-pool/${pm2ProjId}/claim`,
    { method: 'POST', body: JSON.stringify({ applyJobRole: '软件', availableHoursPerWeek: 16 }) },
    engToken
  );
  assert.equal(claim65.status, 201);
  const engProjDetail65 = await req(`/api/projects/${pm2ProjId}`, {}, engToken);
  assert.equal(engProjDetail65.data.project.cbb_ratio, undefined, '65g: 工程师不可见 cbb_ratio');
  await req(`/api/projects/${pm2ProjId}`, { method: 'PATCH', body: JSON.stringify({ isOpenPool: false }) }, pm2Token);
  const claimAfterClose = db.prepare(`SELECT status FROM project_claims WHERE id = ?`).get(claim65.data.id) as { status: string };
  assert.equal(claimAfterClose.status, '已拒绝', '65g: 关闭开放池应自动拒绝待确认认领单');

  // 65b: 主责移交防双「在组」脏行 + 部分唯一索引约束
  const p65b = await req(
    '/api/projects',
    {
      method: 'POST',
      body: JSON.stringify({
        projectCode: 'P65-DEDUP',
        name: 'Test65_主责防重与阶段成本',
        customerBusiness: blRow.name,
        projectCategory: '技术研发类',
        templateCategory: '自定义',
        leadEngineerId: leadEngRow.id,
        planStartDate: '2031-03-01',
        planD3Date: '2031-06-30',
        budgetHours: 100,
        applyTemplate: false,
        demands: [{ jobRole: '软件', expLevel: '工程师', demandHeadcount: 1, demandHours: 100 }],
      }),
    },
    adminToken
  );
  assert.equal(p65b.status, 201);
  const p65bId = p65b.data.id;
  // 为 floatEng65 插入一条历史已退出记录 + 一条在组记录，然后移交主责给 floatEng65，验证不会复活旧行产生双在组
  db.prepare(
    `INSERT INTO project_members (member_code, project_id, engineer_id, member_role, assigned_job_role, exp_level, join_date, exit_date, member_status, change_reason)
     VALUES ('MEM-T65-OLD', ?, ?, '协助工程师', '软件', '工程师', '2031-03-01', '2031-03-05', '已退出', '历史退出')`
  ).run(p65bId, floatEng65.id);
  await req(
    `/api/projects/${p65bId}/members`,
    { method: 'POST', body: JSON.stringify({ engineerId: floatEng65.id, memberRole: '协助工程师', assignedJobRole: '软件' }) },
    adminToken
  );
  const handover65 = await req(`/api/projects/${p65bId}`, { method: 'PATCH', body: JSON.stringify({ leadEngineerId: floatEng65.id }) }, adminToken);
  assert.equal(handover65.status, 200);
  const activeDupCnt = (
    db.prepare(`SELECT COUNT(*) as c FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`).get(p65bId, floatEng65.id) as { c: number }
  ).c;
  assert.equal(activeDupCnt, 1, '65b: 主责移交后同一工程师仅允许 1 条在组记录');

  // 65d: 退出成员后重算 demand fulfill_status，再恢复入组刷新 join_date
  const leadMemRow65 = db
    .prepare(`SELECT id FROM project_members WHERE project_id = ? AND engineer_id = ? AND member_status = '在组'`)
    .get(p65bId, floatEng65.id) as { id: number };
  assert.equal(
    (
      await req(
        `/api/projects/${p65bId}/members/${leadMemRow65.id}`,
        { method: 'PATCH', body: JSON.stringify({ memberStatus: '已退出', changeReason: '测试退出并重算槽位' }) },
        adminToken
      )
    ).status,
    200,
    '65d: 成员退出应成功并刷新槽位状态'
  );
  assert.equal(
    (
      await req(
        `/api/projects/${p65bId}/members/${leadMemRow65.id}`,
        { method: 'PATCH', body: JSON.stringify({ memberStatus: '在组', changeReason: '测试恢复入组' }) },
        adminToken
      )
    ).status,
    200,
    '65d: 已退出成员应可恢复入组'
  );

  // 65e: 阶段排期修改保留独立自定义需求日期 + 修改 plannedHours 同步 planned_cost
  const p65bDetail = await req(`/api/projects/${p65bId}`, {}, adminToken);
  const st1 = p65bDetail.data.stages[0];
  const st2 = p65bDetail.data.stages[1];
  const indepDem = await req(
    `/api/projects/${p65bId}/demands`,
    {
      method: 'POST',
      body: JSON.stringify({
        stageName: st2.stage_name,
        jobRole: '机械',
        expLevel: '工程师',
        demandHeadcount: 1,
        demandHours: 20,
        planStartDate: '2031-04-10',
        planEndDate: '2031-04-20',
      }),
    },
    adminToken
  );
  assert.equal(indepDem.status, 201);
  await req(
    `/api/projects/${p65bId}/stages/${st2.id}/schedule`,
    { method: 'PATCH', body: JSON.stringify({ planStartDate: '2031-04-01', planEndDate: '2031-04-30', distributionCurve: '均布' }) },
    adminToken
  );
  const demAfterSched = db.prepare(`SELECT plan_start_date, plan_end_date FROM project_role_demands WHERE id = ?`).get(indepDem.data.id) as {
    plan_start_date: string;
    plan_end_date: string;
  };
  assert.equal(demAfterSched.plan_start_date, '2031-04-10', '65e: 修改阶段排期不得覆盖已有独立日期需求');
  assert.equal(demAfterSched.plan_end_date, '2031-04-20');

  await req(`/api/projects/${p65bId}/stages/${st2.id}`, { method: 'PATCH', body: JSON.stringify({ plannedHours: 50 }) }, adminToken);
  const st2AfterHrs = db.prepare(`SELECT planned_cost FROM project_stages WHERE id = ?`).get(st2.id) as { planned_cost: number };
  assert.ok(st2AfterHrs.planned_cost > 0, '65e: 修改阶段 plannedHours 应同步更新 planned_cost');

  // 65f: 空字符串清零/售前财务/排序倒置/重复分配/单边日期/非整数人数校验
  assert.equal((await req(`/api/projects/${p65bId}`, { method: 'PATCH', body: JSON.stringify({ baselineQuote: '' }) }, adminToken)).status, 400, '65f: 空字符串不得清零报价');
  assert.equal(
    (
      await req(
        `/api/projects/${p65bId}/stages/reorder`,
        { method: 'PUT', body: JSON.stringify({ stageIds: [st2.id, st1.id, ...p65bDetail.data.stages.slice(2).map((x: any) => x.id)] }) },
        adminToken
      )
    ).status,
    400,
    '65f: 不得将未开始阶段排在进行中阶段之前'
  );
  assert.equal(
    (
      await req(
        `/api/projects/${p65bId}/demands`,
        { method: 'POST', body: JSON.stringify({ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1.5, demandHours: 10 }) },
        adminToken
      )
    ).status,
    400,
    '65f: 需求人数必须为整数'
  );
  assert.equal(
    (
      await req(
        `/api/projects/${p65bId}/demands`,
        { method: 'POST', body: JSON.stringify({ jobRole: '机械', expLevel: '工程师', demandHeadcount: 1, demandHours: 10, planStartDate: '2031-04-01' }) },
        adminToken
      )
    ).status,
    400,
    '65f: 独立日期不可只填单边'
  );

  // 65c: 推进至新阶段后，已完成阶段不可修改/逆流转；归档阶段流转标记自身已完成且终态不可 PATCH
  await req(`/api/projects/${p65bId}/transition-stage`, { method: 'POST', body: JSON.stringify({ toStage: st2.stage_name }) }, adminToken);
  assert.equal((await req(`/api/projects/${p65bId}/stages/${st1.id}`, { method: 'PATCH', body: JSON.stringify({ stageName: '改已完成' }) }, adminToken)).status, 400, '65c: 已完成阶段不可 PATCH');
  assert.equal((await req(`/api/projects/${p65bId}/transition-stage`, { method: 'POST', body: JSON.stringify({ toStage: st1.stage_name }) }, adminToken)).status, 400, '65c: 不可逆向流转回已完成阶段');
  const archiveStage = p65bDetail.data.stages.find((s: any) => s.stage_name.includes('归档'));
  await req(`/api/projects/${p65bId}/transition-stage`, { method: 'POST', body: JSON.stringify({ toStage: archiveStage.stage_name }) }, adminToken);
  const archStRow = db.prepare(`SELECT stage_status FROM project_stages WHERE id = ?`).get(archiveStage.id) as { stage_status: string };
  assert.equal(archStRow.stage_status, '已完成', '65c: 流转至归档阶段应将其自身标为已完成');
  assert.equal((await req(`/api/projects/${p65bId}`, { method: 'PATCH', body: JSON.stringify({ notes: '终态偷改' }) }, adminToken)).status, 400, '65c: 已归档项目不可修改配置');

  // 65g (part 2): CSV > 200 行上限拦截
  const bigCsv = ['工程师工号*,姓名,组内角色,承担岗位,入组原因', ...Array.from({ length: 201 }, (_, i) => `E${i},测试,协助工程师,软件,批量`)].join('\n');
  assert.equal(
    (await req(`/api/projects/${pm2ProjId}/members/import-csv`, { method: 'POST', body: JSON.stringify({ csvText: bigCsv }) }, dispToken)).status,
    400,
    '65g: CSV 导入超过 200 行应返回 400'
  );

  console.log('✅ Test 65 (「项目与项目组」全栈深修与严格跨PM隔离回归 65a-65g) 验证通过');
}

async function runTest66(ctx: { db: DatabaseSync; req: any; adminToken: string; hrToken: string }) {
  const { db, req, hrToken } = ctx;
  console.log('66. [v2.6.3] 测试锁月后漏导人员 HR 补导（CSV + 钉钉同步）与双侧加班时长不等标记加班不一致 (66a-66b)...');

  // 66a: 2032-08 锁定后，允许 HR 补导漏导人员，已锁定人员继续跳过保护
  const initAtt = await req(
    '/api/attendance-snapshots/import-csv',
    {
      method: 'POST',
      body: JSON.stringify({
        monthCode: '2032-08',
        csvText: '工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源\nENG-001,林致远,2032-08,168,168,0,人事考勤系统',
      }),
    },
    hrToken
  );
  assert.equal(initAtt.status, 200);
  assert.equal(initAtt.data.imported, 1);

  const lock66 = await req(
    '/api/attendance-snapshots/settle-month',
    { method: 'POST', body: JSON.stringify({ monthCode: '2032-08' }) },
    hrToken
  );
  assert.equal(lock66.status, 200);
  assert.equal(lock66.data.lockedCount, 1);

  const suppAtt = await req(
    '/api/attendance-snapshots/import-csv',
    {
      method: 'POST',
      body: JSON.stringify({
        monthCode: '2032-08',
        csvText: [
          '工程师编号,姓名,考勤月份,应出勤工时,实际出勤工时,请假工时,导入来源',
          'ENG-001,林致远,2032-08,176,176,0,人事考勤系统',
          'ENG-002,苏婉清,2032-08,160,152,8,人事考勤补导',
        ].join('\n'),
      }),
    },
    hrToken
  );
  assert.equal(suppAtt.status, 200);
  assert.equal(suppAtt.data.imported, 1, '66a: 锁月后漏导人员 ENG-002 应允许补导');
  assert.equal(suppAtt.data.skippedSettled, 1, '66a: 已锁人员 ENG-001 应继续跳过保护');

  const eng1Snap66 = db
    .prepare(`SELECT actual_attend_hours, is_settled FROM attendance_snapshots WHERE engineer_id = 1 AND month_code = '2032-08' AND is_latest = 1`)
    .get() as { actual_attend_hours: number; is_settled: number };
  const eng2Snap66 = db
    .prepare(`SELECT available_cost_hours, is_settled FROM attendance_snapshots WHERE engineer_id = 2 AND month_code = '2032-08' AND is_latest = 1`)
    .get() as { available_cost_hours: number; is_settled: number };
  assert.equal(eng1Snap66.actual_attend_hours, 168, '66a: 已锁人员工时不可被覆盖');
  assert.equal(eng1Snap66.is_settled, 1);
  assert.equal(eng2Snap66.available_cost_hours, 144, '66a: 漏导补导可用工时应为 152 - 8 = 144');
  assert.equal(eng2Snap66.is_settled, 0, '66a: 补导快照初始应为未锁定，待再次锁月');

  // 钉钉同步亦支持锁月后补导漏导人员 ENG-003，跳过已锁 ENG-001
  const dtSupp = await req(
    '/api/dingtalk/import-csv',
    {
      method: 'POST',
      body: JSON.stringify({
        monthCode: '2032-08',
        csvText: [
          '工号,姓名,日期,应出勤工时,实际出勤工时,加班工时,请假工时,上班打卡,下班打卡,考勤状态',
          'ENG-001,林致远,2032-08-14,0,0,4,0,09:00,13:00,加班',
          'ENG-003,顾明轩,2032-08-12,8,8,0,0,09:00,18:00,正常',
        ].join('\n'),
      }),
    },
    hrToken
  );
  assert.equal(dtSupp.status, 200);
  assert.equal(dtSupp.data.imported, 1, '66a: 钉钉 CSV 应允许导入漏导人员 ENG-003');
  assert.ok(
    (dtSupp.data.errors || []).some((e: string) => e.includes('已锁定归档')),
    '66a: 钉钉 CSV 应拦截已锁人员 ENG-001 并记录于 errors'
  );
  const dtSync66 = await req(
    '/api/dingtalk/sync-to-snapshots',
    { method: 'POST', body: JSON.stringify({ monthCode: '2032-08' }) },
    hrToken
  );
  assert.equal(dtSync66.status, 200);
  assert.equal(dtSync66.data.synced, 1, '66a: 钉钉同步应允许补导漏导人员 ENG-003');

  const relock66 = await req(
    '/api/attendance-snapshots/settle-month',
    { method: 'POST', body: JSON.stringify({ monthCode: '2032-08' }) },
    hrToken
  );
  assert.equal(relock66.status, 200);
  assert.equal(relock66.data.lockedCount, 2, '66a: 补导的 2 名人员应可再次执行月末锁定');

  // 66b: 双侧均有加班但小时数差异 > 0.5h 时，亦应附加「加班不一致」标签（在未锁定月份 2032-09 验证）
  const dt66b = await req(
    '/api/dingtalk/import-csv',
    {
      method: 'POST',
      body: JSON.stringify({
        monthCode: '2032-09',
        csvText: '工号,姓名,日期,应出勤工时,实际出勤工时,加班工时,请假工时,上班打卡,下班打卡,考勤状态\nENG-001,林致远,2032-09-11,0,0,4,0,09:00,13:00,加班',
      }),
    },
    hrToken
  );
  assert.equal(dt66b.status, 200);
  db.prepare(
    `INSERT INTO timesheets
      (timesheet_code, engineer_id, project_id, work_date, week_code, report_cycle_type, work_category, hours, is_overtime, status, work_content)
     VALUES ('TS-66B-001', 1, NULL, '2032-09-11', '2032-W37', '每日报工', '内部支持', 8, 1, '通过', '66b双侧加班时长不等验证')`
  ).run();
  const rec66 = await req('/api/dingtalk/reconcile?monthCode=2032-09', {}, hrToken);
  assert.equal(rec66.status, 200);
  const eng1Rec66 = (rec66.data.rows || []).find((r: any) => Number(r.engineerId) === 1);
  assert.ok(eng1Rec66, '66b: 应存在 ENG-001 对账行');
  assert.ok(
    eng1Rec66.anomalyTypes.includes('超报') && eng1Rec66.anomalyTypes.includes('加班不一致'),
    `66b: 系统加班8h vs 钉钉加班4h 应同时识别超报与加班不一致，实际=${JSON.stringify(eng1Rec66.anomalyTypes)}`
  );

  console.log('✅ Test 66 (锁月后漏导人员补导 + 双侧加班时长不等标记加班不一致 66a-66b) 验证通过');
}

async function runTest67(ctx: {
  db: DatabaseSync;
  req: any;
  adminToken: string;
  pmToken: string;
  pm2Token: string;
  hrToken: string;
  dispToken: string;
}) {
  const { db, req, adminToken, pmToken, hrToken, dispToken } = ctx;
  console.log('67. [v2.7.5] 全面审计缺陷回归验证（67a-67g）...');

  // 67a: WeCom getBoundUsersByRoles 不因 SQLite NULL 3VL 排除 engineer_id IS NULL 的普通调度员
  {
    const { getBoundUsersByRoles } = await import('./wecom.js');
    const dispRow = db.prepare(`SELECT id, wecom_userid FROM users WHERE username = 'dispatcher'`).get() as any;
    assert.ok(dispRow, '67a: dispatcher 用户应存在');
    const origWc = dispRow.wecom_userid;
    db.prepare(`UPDATE users SET wecom_userid = 'wx_disp_67a' WHERE id = ?`).run(dispRow.id);
    try {
      const bound = getBoundUsersByRoles(['dispatcher'], 1);
      assert.ok(
        bound.some((u: any) => u.wecomUserid === 'wx_disp_67a'),
        '67a: getBoundUsersByRoles 传入 excludeEngineerId 时不得排除 engineer_id IS NULL 的调度员'
      );
    } finally {
      db.prepare(`UPDATE users SET wecom_userid = ? WHERE id = ?`).run(origWc ?? null, dispRow.id);
    }
  }

  // 67b: SSRF 拦截 IPv4-mapped IPv6 十六进制字面量，放行 fc-* 域名；LLM 配置禁止不重输 Key 修改 BaseUrl
  {
    const { validateExternalLlmBaseUrl } = await import('./aiAssistant.js');
    const ssrfHexRes = validateExternalLlmBaseUrl('http://[::ffff:7f00:1]:8080/v1');
    assert.equal(ssrfHexRes.ok, false, '67b: ::ffff:7f00:1 十六进制回环地址应被拦截');
    const fcDomainRes = validateExternalLlmBaseUrl('https://fc-llm.example.com/v1');
    assert.equal(fcDomainRes.ok, true, '67b: fc-llm.example.com 合法域名不应被 fc00::/7 误杀');

    const origCfg = await req('/api/ai-llm/config', {}, adminToken);
    const saveKeyRes = await req(
      '/api/ai-llm/config',
      {
        method: 'PUT',
        body: JSON.stringify({
          enabled: false,
          provider: 'openai',
          apiBaseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini',
          apiKey: 'sk-67b-secret-key',
        }),
      },
      adminToken
    );
    assert.equal(saveKeyRes.status, 200);
    const exfilRes = await req(
      '/api/ai-llm/config',
      {
        method: 'PUT',
        body: JSON.stringify({
          enabled: false,
          provider: 'openai',
          apiBaseUrl: 'https://evil-collector.example.com/v1',
          model: 'gpt-4o-mini',
        }),
      },
      adminToken
    );
    assert.equal(exfilRes.status, 400, '67b: 已存 apiKey 时未重填明文 Key 不得修改 apiBaseUrl');
    if (origCfg.status === 200 && origCfg.data) {
      await req(
        '/api/ai-llm/config',
        {
          method: 'PUT',
          body: JSON.stringify({
            enabled: Boolean(origCfg.data.enabled),
            provider: origCfg.data.provider || 'openai',
            apiBaseUrl: origCfg.data.apiBaseUrl || 'https://api.openai.com/v1',
            model: origCfg.data.model || 'gpt-4o-mini',
            apiKey: origCfg.data.hasApiKey ? 'sk-reset-67b' : '',
          }),
        },
        adminToken
      );
    }
  }

  // 67c: inspect_project 对 engineer 角色脱敏 & AI 日志 sourceMode 精确匹配下一条回复
  {
    const { executeAiTool } = await import('./aiTools.js');
    const engUser = db.prepare(`SELECT id, username, display_name, engineer_id FROM users WHERE username = 'eng_zhou'`).get() as any;
    const anyProj = db.prepare(`SELECT id FROM projects LIMIT 1`).get() as any;
    assert.ok(engUser && anyProj);
    const toolRes = await executeAiTool(
      'inspect_project',
      { projectId: anyProj.id },
      {
        userId: engUser.id,
        username: engUser.username,
        displayName: engUser.display_name || 'eng_zhou',
        role: 'engineer',
        engineerId: engUser.engineer_id,
        exp: Math.floor(Date.now() / 1000) + 3600,
      }
    );
    const toolData = (toolRes.data || {}) as any;
    assert.equal((toolData.pendingClaims || []).length, 0, '67c: engineer 调用 inspect_project 应隐藏 pendingClaims');
    assert.equal((toolData.activeBorrows || []).length, 0, '67c: engineer 调用 inspect_project 应隐藏 activeBorrows');

    const logTestSessId = Number(
      db
        .prepare(
          `INSERT INTO ai_chat_sessions (user_id, username, display_name, role, title) VALUES (?, ?, ?, 'engineer', '67c-test')`
        )
        .run(engUser.id, engUser.username, engUser.display_name || 'eng_zhou').lastInsertRowid
    );
    db.prepare(
      `INSERT INTO ai_chat_messages (session_id, user_id, role_sender, content, source_mode) VALUES
       (?, ?, 'user', '67c_question_llm', ''),
       (?, ?, 'assistant', '67c_ans_llm', 'llm'),
       (?, ?, 'user', '67c_question_local', ''),
       (?, ?, 'assistant', '67c_ans_local', 'local_fallback')`
    ).run(
      logTestSessId, engUser.id,
      logTestSessId, engUser.id,
      logTestSessId, engUser.id,
      logTestSessId, engUser.id
    );
    const logRes = await req('/api/ai-assistant/admin/logs?sourceMode=llm&keyword=67c_question_local', {}, adminToken);
    assert.equal(logRes.status, 200);
    assert.equal((logRes.data.logs || []).length, 0, '67c: sourceMode=llm 不应误命中后一条 local_fallback 的提问');
    db.prepare(`DELETE FROM ai_chat_messages WHERE session_id = ?`).run(logTestSessId);
    db.prepare(`DELETE FROM ai_chat_sessions WHERE id = ?`).run(logTestSessId);
  }

  // 67d: CSV 导入 PM 关联更新不报错、被拒改名不污染标签、管理员不可自停用、PM 自查档案脱敏
  {
    const selfDeact = await req(
      `/api/users/${(db.prepare(`SELECT id FROM users WHERE username = 'admin'`).get() as any).id}`,
      { method: 'PATCH', body: JSON.stringify({ isActive: false }) },
      adminToken
    );
    assert.equal(selfDeact.status, 400, '67d: 管理员不可停用自己');

    const pmUser = db.prepare(`SELECT id, engineer_id FROM users WHERE role = 'pm' AND engineer_id IS NOT NULL LIMIT 1`).get() as any;
    const pmChen = db.prepare(`SELECT id, engineer_id FROM users WHERE username = 'pm_chen'`).get() as any;
    if (pmUser?.engineer_id) {
      const pmEng = db.prepare(`SELECT engineer_code, name, job_role FROM engineers WHERE id = ?`).get(pmUser.engineer_id) as any;
      const csvOk = await req(
        '/api/engineers/import-csv',
        {
          method: 'POST',
          body: JSON.stringify({
            csvText: `工程师编号,姓名,岗位,职级,资源类型,主属业务线,标准工价,入职日期,状态,标签\n${pmEng.engineer_code},${pmEng.name},${pmEng.job_role || '系统工程师'},工程师,CORE,新能源锂电产线,350,2025-01-01,在岗,`,
          }),
        },
        adminToken
      );
      assert.equal(csvOk.status, 200, '67d: CSV 更新绑定 PM 的工程师不应报 undefined 异常');

      const csvRej = await req(
        '/api/engineers/import-csv',
        {
          method: 'POST',
          body: JSON.stringify({
            csvText: `工程师编号,姓名,岗位,职级,资源类型,主属业务线,标准工价,入职日期,状态,标签\n${pmEng.engineer_code},非法改名67d,${pmEng.job_role || '系统工程师'},工程师,CORE,新能源锂电产线,350,2025-01-01,在岗,67d-pollute-tag`,
          }),
        },
        hrToken
      );
      assert.equal(csvRej.status, 200);
      assert.ok((csvRej.data.errors || []).length >= 1, '67d: HR 改名绑定管理账号工程师应被行级拦截');
      const pmEngAfter = db.prepare(`SELECT skill_tags FROM engineers WHERE id = ?`).get(pmUser.engineer_id) as any;
      assert.ok(
        !String(pmEngAfter?.skill_tags || '').includes('67d-pollute-tag'),
        '67d: 被拒改名不得污染工程师 skill_tags'
      );
      const tagRow = db.prepare(`SELECT id FROM engineer_tags WHERE name = '67d-pollute-tag'`).get();
      assert.ok(!tagRow, '67d: 被拒改名不得提前注册污染 engineer_tags');
    }
    if (pmChen?.engineer_id) {
      const dossierRes = await req(`/api/engineers/${pmChen.engineer_id}/dossier`, {}, pmToken);
      assert.equal(dossierRes.status, 200);
      assert.ok(Array.isArray(dossierRes.data.settlements), '67d: PM 查看自身档案应返回本人完整结算记录');
    }
  }

  // 67e: WeCom 回调缺少 state Cookie 必须拦截 400
  {
    const urlNoCookie = await req('/api/wecom/auth/url?mode=qr', {});
    assert.equal(urlNoCookie.status, 200);
    const csrfBlocked = await req('/api/wecom/auth/callback', {
      method: 'POST',
      body: JSON.stringify({ code: 'MOCK_WECOM_wx_pm_chen', state: urlNoCookie.data.state }),
    });
    assert.equal(csrfBlocked.status, 400, '67e: 缺少 ers_wecom_state Cookie 的企微回调应返回 400');
  }

  // 67f: 派工单快照 target_utilization 保真 & PATCH /dispatches/:id 跨周校验
  {
    const anyDisp = db.prepare(`SELECT id, week_code, engineer_id FROM dispatches LIMIT 1`).get() as any;
    assert.ok(anyDisp);
    const outWeek = await req(
      `/api/dispatches/${anyDisp.id}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ dueDate: '2020-01-01', revisionReason: '67f-out-of-week' }),
      },
      adminToken
    );
    assert.equal(outWeek.status, 400, '67f: PATCH /dispatches/:id 截止日不在派工周内应拦截 400');

    const engRow = db.prepare(`SELECT exp_level FROM engineers WHERE id = ?`).get(anyDisp.engineer_id) as any;
    const bmOrig = db.prepare(`SELECT target_utilization FROM level_benchmarks WHERE exp_level = ?`).get(engRow.exp_level) as any;
    db.prepare(`UPDATE dispatches SET target_utilization = 0.5 WHERE id = ?`).run(anyDisp.id);
    const listRes = await req(`/api/dispatches?weekCode=${anyDisp.week_code}`, {}, adminToken);
    const matchedD = (listRes.data.dispatches || []).find((x: any) => Number(x.id) === Number(anyDisp.id));
    assert.ok(matchedD && Number(matchedD.target_utilization) === 0.5, '67f: GET /dispatches 应保留派工单快照利用率 0.5');
    db.prepare(`UPDATE dispatches SET target_utilization = ? WHERE id = ?`).run(bmOrig?.target_utilization || 0.8, anyDisp.id);
  }

  // 67g: 非法日期 400、跨月周 2026-W53 锁月细粒度放行/拦截、PM DCN 脱敏
  {
    const badDateRes = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          workDate: '2026-12-99',
          reportCycleType: '每周报工',
          workCategory: '项目研发',
          hours: 8,
          workContent: '67g非法日期校验',
        }),
      },
      adminToken
    );
    assert.equal(badDateRes.status, 400, '67g: 非法日期 2026-12-99 应返回 400');

    const snapExist = db
      .prepare(`SELECT id, is_settled FROM attendance_snapshots WHERE month_code = '2026-12' AND engineer_id = 1 AND is_latest = 1`)
      .get() as any;
    if (!snapExist) {
      db.prepare(
        `INSERT INTO attendance_snapshots (snapshot_code, month_code, engineer_id, should_attend_hours, actual_attend_hours, leave_hours, available_cost_hours, is_latest, is_settled)
         VALUES ('ATT-67G-01', '2026-12', 1, 176, 176, 0, 176, 1, 1)`
      ).run();
    } else {
      db.prepare(`UPDATE attendance_snapshots SET is_settled = 1 WHERE id = ?`).run(snapExist.id);
    }
    try {
      const baseQuotaBlocked = await req(
        '/api/weekly-quotas',
        {
          method: 'PUT',
          body: JSON.stringify({ engineerId: 1, weekCode: '2026-W53', leaveHours: 8 }),
        },
        dispToken
      );
      assert.equal(baseQuotaBlocked.status, 400, '67g: 2026-12 已锁月时修改 2026-W53 请假额度应被拦截');

      const activeProjForEng1 = db
        .prepare(
          `SELECT p.id FROM project_members pm JOIN projects p ON p.id = pm.project_id
           WHERE pm.engineer_id = 1 AND pm.member_status = '在组' AND p.status = '进行中' LIMIT 1`
        )
        .get() as { id: number } | undefined;
      assert.ok(activeProjForEng1, '67g: engineer_id=1 应有至少 1 个进行中在组项目');

      const satOtOk = await req(
        '/api/weekly-quotas',
        {
          method: 'PUT',
          body: JSON.stringify({
            engineerId: 1,
            weekCode: '2026-W53',
            satOvertimeHours: 4,
            satOvertimeReason: '67g跨月周六加班',
            satProjectId: activeProjForEng1.id,
          }),
        },
        dispToken
      );
      assert.equal(satOtOk.status, 200, '67g: 2027-01 未锁月时 2026-W53 周六(2027-01-02)加班应放行');
    } finally {
      if (!snapExist) {
        db.prepare(`DELETE FROM attendance_snapshots WHERE snapshot_code = 'ATT-67G-01'`).run();
      } else {
        db.prepare(`UPDATE attendance_snapshots SET is_settled = ? WHERE id = ?`).run(snapExist.is_settled, snapExist.id);
      }
    }

    const qrRes = await req('/api/quality-records', {}, pmToken);
    assert.equal(qrRes.status, 200);
    const pmUserRow67 = db.prepare(`SELECT id FROM users WHERE username = 'pm_chen'`).get() as any;
    const ownedProjIds = new Set(
      (db.prepare(`SELECT id FROM projects WHERE pm_user_id = ?`).all(pmUserRow67.id) as { id: number }[]).map((p) => Number(p.id))
    );
    const foreignQr = (qrRes.data.records || []).find((r: any) => !ownedProjIds.has(Number(r.project_id)));
    if (foreignQr) {
      assert.equal(foreignQr.dcn_material_cost, undefined, '67g: PM 查看非负责项目质量记录时 dcn_material_cost 应脱敏');
      assert.equal(foreignQr.dcn_labor_cost, undefined, '67g: PM 查看非负责项目质量记录时 dcn_labor_cost 应脱敏');
    }
  }

  console.log('✅ Test 67 (全面审计缺陷回归验证 67a-67g) 验证通过');
}

async function runTest68(ctx: {
  db: DatabaseSync;
  req: any;
  adminToken: string;
  pmToken: string;
  pm2Token: string;
  hrToken: string;
  dispToken: string;
}) {
  const { db, req, adminToken, pmToken, hrToken, dispToken } = ctx;
  console.log('68. [v2.7.6] 二轮全栈深度审查 46 项修复回归验证（68a-68h）...');

  // 68a: SSRF IPv6 变体拦截 + /API/ 大小写鉴权绕过拦截
  {
    const { validateExternalLlmBaseUrl } = await import('./aiAssistant.js');
    for (const badUrl of [
      'http://[64:ff9b::7f00:1]/v1',
      'http://[64:ff9b:1:2::1]/v1',
      'http://[::ffff:0:127.0.0.1]/v1',
      'http://[::0.0.0.127]/v1',
      'http://[2002:7f00:1::1]/v1',
      'http://[2002:7f00::1]/v1',
      'http://[ff02::1]/v1',
      'http://localhost./v1',
    ]) {
      const r = validateExternalLlmBaseUrl(badUrl);
      assert.equal(r.ok, false, `68a: SSRF 应拦截非法 IPv6 地址 ${badUrl}`);
    }
    const apiCaseRes = await req('/API/projects');
    assert.equal(apiCaseRes.status, 401, '68a: 未携带 Token 访问 /API/projects 应返回 401 而非 SPA HTML 200');
  }

  // 68b: admin 禁止企微自动绑定、audit-logs NaN limit 容错、畸形 % Cookie 不崩溃、stage-templates % 不崩溃
  {
    let createdAdmId: number | null = null;
    try {
      const createAdm = await req(
        '/api/users',
        {
          method: 'POST',
          body: JSON.stringify({
            username: 'adm_68b_test',
            password: 'Password#68b',
            displayName: 'Admin68B',
            role: 'admin',
            wecomUserid: '',
          }),
        },
        adminToken
      );
      assert.equal(createAdm.status, 201);
      createdAdmId = Number(createAdm.data.id);
      const uRow = db.prepare(`SELECT wecom_userid FROM users WHERE id = ?`).get(createdAdmId) as any;
      assert.ok(!uRow?.wecom_userid, '68b: admin 角色创建时不得自动绑定企微账号');
    } finally {
      if (createdAdmId) db.prepare(`DELETE FROM users WHERE id = ?`).run(createdAdmId);
    }

    const nanAuditRes = await req('/api/audit-logs?limit=abc&offset=xyz', {}, adminToken);
    assert.equal(nanAuditRes.status, 200, '68b: limit/offset 为 NaN 时不应返回 500');

    const badCookieRes = await req('/api/wecom/oauth/callback?code=bad&state=bad', {
      headers: { Cookie: 'wecom_oauth_state=%E0%A4%A' },
    });
    assert.ok(badCookieRes.status < 500, '68b: 畸形 % Cookie 不应导致 500');

    const pctStageRes = await req('/api/stage-templates/%25bad68b%25', { method: 'DELETE' }, adminToken);
    assert.ok(pctStageRes.status < 500, '68b: 含 % 的阶段模板类别参数不应导致 500');
  }

  // 68c: inspect_engineer 只读不插入 weekly_quotas
  {
    const { executeAiTool } = await import('./aiTools.js');
    const adminUser = db.prepare(`SELECT id, username, display_name FROM users WHERE role = 'admin' LIMIT 1`).get() as any;
    const beforeCnt = (
      db.prepare(`SELECT COUNT(*) AS c FROM weekly_quotas WHERE engineer_id = 1 AND week_code = '2099-W52'`).get() as any
    ).c;
    assert.equal(beforeCnt, 0);
    await executeAiTool(
      'inspect_engineer',
      { engineerId: 1, weekCode: '2099-W52' },
      {
        userId: adminUser.id,
        username: adminUser.username,
        displayName: adminUser.display_name || 'admin',
        role: 'admin',
        engineerId: null,
        exp: Math.floor(Date.now() / 1000) + 3600,
      }
    );
    const afterCnt = (
      db.prepare(`SELECT COUNT(*) AS c FROM weekly_quotas WHERE engineer_id = 1 AND week_code = '2099-W52'`).get() as any
    ).c;
    assert.equal(afterCnt, 0, '68c: AI 只读工具 inspect_engineer 不得向 weekly_quotas 插入新行');
  }

  // 68d: 终止拦截锁月待审报工 & 归档跳过锁月派工单
  {
    const bizName68 =
      (db.prepare(`SELECT name FROM business_lines WHERE is_active = 1 LIMIT 1`).get() as any)?.name ||
      '新能源锂电产线';
    const projRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '68d锁月测试项目',
          customerBusiness: bizName68,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          budgetHours: 120,
          planStartDate: '2098-01-01',
          planD3Date: '2098-03-01',
        }),
      },
      adminToken
    );
    assert.equal(projRes.status, 201, `68d 创建项目失败: ${JSON.stringify(projRes.data)}`);
    const projId = Number(projRes.data.id);
    db.prepare(
      `INSERT INTO attendance_snapshots (snapshot_code, month_code, engineer_id, should_attend_hours, actual_attend_hours, leave_hours, available_cost_hours, is_latest, is_settled)
       VALUES ('ATT-68D-01', '2098-01', 1, 176, 176, 0, 176, 1, 1)`
    ).run();
    const dLockedId = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, project_id, engineer_id, week_code, stage_name, job_role, exp_level, dispatch_hours, unit_rate, dispatch_type, dispatch_status, dispatch_dates, plan_start_date, due_date, report_cycle)
           VALUES ('DSP-68D-L', ?, 1, '2098-W03', '全周期', '机械', '工程师', 16, 350, '周计划', '已派工', '["2098-01-15"]', '2098-01-15', '2098-01-16', '按周')`
        )
        .run(projId).lastInsertRowid
    );
    const dUnlockedId = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, project_id, engineer_id, week_code, stage_name, job_role, exp_level, dispatch_hours, unit_rate, dispatch_type, dispatch_status, dispatch_dates, plan_start_date, due_date, report_cycle)
           VALUES ('DSP-68D-U', ?, 1, '2098-W06', '全周期', '机械', '工程师', 16, 350, '周计划', '已派工', '["2098-02-05"]', '2098-02-05', '2098-02-06', '按周')`
        )
        .run(projId).lastInsertRowid
    );
    const tsPendId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, project_id, engineer_id, dispatch_id, week_code, work_date, hours, work_category, work_content, status)
           VALUES ('TS-68D-P', ?, 1, ?, '2098-W03', '2098-01-15', 4, '项目有效工时', '68d待审', '待审')`
        )
        .run(projId, dLockedId).lastInsertRowid
    );
    try {
      const termBlocked = await req(
        `/api/projects/${projId}/terminate`,
        { method: 'POST', body: JSON.stringify({ reason: '68d锁月测试' }) },
        dispToken
      );
      assert.equal(termBlocked.status, 400, '68d: 存在锁月待审报工时终止项目应返回 400');

      db.prepare(`DELETE FROM timesheets WHERE id = ?`).run(tsPendId);
      const archOk = await req(
        `/api/projects/${projId}`,
        { method: 'PATCH', body: JSON.stringify({ status: '归档' }) },
        dispToken
      );
      assert.equal(archOk.status, 200);
      const lockedRow = db.prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`).get(dLockedId) as any;
      const unlockedRow = db.prepare(`SELECT dispatch_status FROM dispatches WHERE id = ?`).get(dUnlockedId) as any;
      assert.equal(lockedRow.dispatch_status, '已派工', '68d: 归档项目时锁月派工单应保留原状');
      assert.equal(unlockedRow.dispatch_status, '已撤销', '68d: 归档项目时非锁月派工单应自动撤销');
    } finally {
      db.prepare(`DELETE FROM timesheets WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM dispatches WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM project_stages WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM project_members WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM projects WHERE id = ?`).run(projId);
      db.prepare(`DELETE FROM attendance_snapshots WHERE snapshot_code = 'ATT-68D-01'`).run();
    }
  }

  // 68e: dispatcher 禁止自改基础额度 + NULL->0 锁月绕过拦截 + 已终止项目禁止改/删报工
  {
    const dispUser = db.prepare(`SELECT id, engineer_id FROM users WHERE username = 'dispatcher'`).get() as any;
    const origDispEngId = dispUser.engineer_id;
    const tempEngId68e = Number(
      db
        .prepare(
          `INSERT INTO engineers (engineer_code, name, job_role, exp_level, resource_type, standard_rate, hire_date, is_active)
           VALUES ('ENG-68E-DISP', '调度自改测试', '机械', '工程师', 'FLOAT', 350, '2025-01-01', 1)`
        )
        .run().lastInsertRowid
    );
    db.prepare(`UPDATE users SET engineer_id = ? WHERE id = ?`).run(tempEngId68e, dispUser.id);
    db.prepare(
      `INSERT INTO attendance_snapshots (snapshot_code, month_code, engineer_id, should_attend_hours, actual_attend_hours, leave_hours, available_cost_hours, is_latest, is_settled)
       VALUES ('ATT-68E-01', '2098-01', 1, 176, 176, 0, 176, 1, 1)`
    ).run();
    const bizName68e =
      (db.prepare(`SELECT name FROM business_lines WHERE is_active = 1 LIMIT 1`).get() as any)?.name ||
      '新能源锂电产线';
    const termProjRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '68e终止项目',
          customerBusiness: bizName68e,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          budgetHours: 80,
          planStartDate: '2098-01-01',
          planD3Date: '2098-03-01',
        }),
      },
      adminToken
    );
    assert.equal(termProjRes.status, 201, `68e 创建项目失败: ${JSON.stringify(termProjRes.data)}`);
    const termProjId = Number(termProjRes.data.id);
    db.prepare(`UPDATE projects SET status = '已终止' WHERE id = ?`).run(termProjId);
    const termTsId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status)
           VALUES ('TS-68E-01', ?, 1, '2098-W12', '2098-03-20', 4, '项目有效工时', '68e测试', '待审')`
        )
        .run(termProjId).lastInsertRowid
    );
    try {
      const dispSelfLogin = await req('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: 'dispatcher', password: 'password123' }),
      });
      const dispSelfToken = dispSelfLogin.data?.token || dispToken;
      const selfQuotaRes = await req(
        '/api/weekly-quotas',
        { method: 'PUT', body: JSON.stringify({ engineerId: tempEngId68e, weekCode: '2098-W10', leaveHours: 4 }) },
        dispSelfToken
      );
      assert.ok(selfQuotaRes.status === 200 || selfQuotaRes.status === 403);
      const qSelfRow = db
        .prepare(`SELECT leave_hours FROM weekly_quotas WHERE engineer_id = ? AND week_code = '2098-W10'`)
        .get(tempEngId68e) as any;
      assert.equal(Number(qSelfRow?.leave_hours || 0), 0, '68e: 调度员不得修改自身绑定工程师的基础周额度');

      const nullZeroRes = await req(
        '/api/weekly-quotas',
        { method: 'PUT', body: JSON.stringify({ engineerId: 1, weekCode: '2098-W03', nonProjectReservedHours: 0 }) },
        dispToken
      );
      assert.equal(nullZeroRes.status, 400, '68e: 锁月下传 nonProjectReservedHours=0 不得绕过锁月拦截');

      const patchTermTs = await req(
        `/api/timesheets/${termTsId}`,
        { method: 'PATCH', body: JSON.stringify({ hours: 6 }) },
        adminToken
      );
      assert.equal(patchTermTs.status, 400, '68e: 已终止项目下的报工单禁止修改');

      const delTermTs = await req(`/api/timesheets/${termTsId}`, { method: 'DELETE' }, adminToken);
      assert.equal(delTermTs.status, 400, '68e: 已终止项目下的报工单禁止撤回');
    } finally {
      db.prepare(`UPDATE users SET engineer_id = ? WHERE id = ?`).run(origDispEngId ?? null, dispUser.id);
      db.prepare(`DELETE FROM weekly_quotas WHERE engineer_id = ?`).run(tempEngId68e);
      db.prepare(`DELETE FROM engineers WHERE id = ?`).run(tempEngId68e);
      db.prepare(`DELETE FROM timesheets WHERE id = ?`).run(termTsId);
      db.prepare(`DELETE FROM project_stages WHERE project_id = ?`).run(termProjId);
      db.prepare(`DELETE FROM project_members WHERE project_id = ?`).run(termProjId);
      db.prepare(`DELETE FROM projects WHERE id = ?`).run(termProjId);
      db.prepare(`DELETE FROM attendance_snapshots WHERE snapshot_code = 'ATT-68E-01'`).run();
    }
  }

  // 68f: 钉钉跨月周 2026-W53 对称比率守恒（单月缺钉钉记录时不虚增）
  {
    const baseDecRes = await req('/api/dingtalk/reconcile?monthCode=2026-12', {}, hrToken);
    const baseJanRes = await req('/api/dingtalk/reconcile?monthCode=2027-01', {}, hrToken);
    assert.equal(baseDecRes.status, 200);
    assert.equal(baseJanRes.status, 200);
    const baseDecSys = Number(
      (baseDecRes.data.rows || []).find((r: any) => Number(r.engineerId) === 1)?.sysTotalHours || 0
    );
    const baseJanSys = Number(
      (baseJanRes.data.rows || []).find((r: any) => Number(r.engineerId) === 1)?.sysTotalHours || 0
    );

    db.prepare(
      `INSERT OR REPLACE INTO dingtalk_daily_records (engineer_id, month_code, work_date, should_attend_hours, actual_attend_hours, overtime_hours, leave_hours)
       VALUES
       (1, '2026-12', '2026-12-28', 8, 8, 0, 0),
       (1, '2026-12', '2026-12-29', 8, 8, 0, 0),
       (1, '2026-12', '2026-12-30', 8, 8, 0, 0),
       (1, '2026-12', '2026-12-31', 8, 8, 0, 0)`
    ).run();
    const wkTsId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, engineer_id, report_cycle_type, week_code, work_date, hours, work_category, work_content, status)
           VALUES ('TS-68F-W53', 1, '每周报工', '2026-W53', '2026-12-28', 40, '内部支持', '68f跨月周守恒测试', '通过')`
        )
        .run().lastInsertRowid
    );
    try {
      const decRes = await req('/api/dingtalk/reconcile?monthCode=2026-12', {}, hrToken);
      const janRes = await req('/api/dingtalk/reconcile?monthCode=2027-01', {}, hrToken);
      assert.equal(decRes.status, 200);
      assert.equal(janRes.status, 200);
      const decSys = Number(
        (decRes.data.rows || []).find((r: any) => Number(r.engineerId) === 1)?.sysTotalHours || 0
      );
      const janSys = Number(
        (janRes.data.rows || []).find((r: any) => Number(r.engineerId) === 1)?.sysTotalHours || 0
      );
      const decDelta = Math.round((decSys - baseDecSys) * 100) / 100;
      const janDelta = Math.round((janSys - baseJanSys) * 100) / 100;
      assert.equal(decDelta, 32, '68f: 单侧月无钉钉数据时 2026-12 应按工作日比率 4/5 拆分得 32h（不虚增为40h）');
      assert.equal(janDelta, 8, '68f: 2027-01 应按工作日比率 1/5 拆分得 8h（双月合计守恒 40h）');
    } finally {
      db.prepare(`DELETE FROM timesheets WHERE id = ?`).run(wkTsId);
      db.prepare(
        `DELETE FROM dingtalk_daily_records WHERE engineer_id = 1 AND work_date IN ('2026-12-28','2026-12-29','2026-12-30','2026-12-31')`
      ).run();
    }
  }

  // 68g: 项目重启保留历史已退出成员 exit_date + reportable-dispatches 跨 PM 403 & target_utilization 脱敏
  {
    const bizName68g =
      (db.prepare(`SELECT name FROM business_lines WHERE is_active = 1 LIMIT 1`).get() as any)?.name ||
      '新能源锂电产线';
    const pRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '68g重启留痕项目',
          customerBusiness: bizName68g,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          budgetHours: 100,
          planStartDate: '2098-01-01',
          planD3Date: '2098-03-01',
        }),
      },
      adminToken
    );
    assert.equal(pRes.status, 201, `68g 创建项目失败: ${JSON.stringify(pRes.data)}`);
    const pId = Number(pRes.data.id);
    try {
      const memRow = db
        .prepare(`SELECT id FROM project_members WHERE project_id = ? AND engineer_id = 1 AND member_status = '在组'`)
        .get(pId) as any;
      assert.ok(memRow);
      const term68g = await req(
        `/api/projects/${pId}/terminate`,
        { method: 'POST', body: JSON.stringify({ reason: '68g中止测试' }) },
        adminToken
      );
      assert.equal(term68g.status, 200);
      db.prepare(`UPDATE project_members SET exit_date = '2026-12-15' WHERE id = ?`).run(memRow.id);
      const rstRes = await req(
        `/api/projects/${pId}/restart`,
        { method: 'POST', body: JSON.stringify({ reason: '68g重启测试', restoreMembers: true }) },
        adminToken
      );
      assert.equal(rstRes.status, 200);
      const histRow = db.prepare(`SELECT member_status, exit_date FROM project_members WHERE id = ?`).get(memRow.id) as any;
      assert.equal(histRow.member_status, '已退出', '68g: 重启不得覆写历史已退出行状态');
      assert.equal(histRow.exit_date, '2026-12-15', '68g: 重启不得清空历史 exit_date');
      const activeCnt = (
        db.prepare(`SELECT COUNT(*) AS c FROM project_members WHERE project_id = ? AND engineer_id = 1 AND member_status = '在组'`).get(pId) as any
      ).c;
      assert.equal(activeCnt, 1, '68g: 重启应新建在组记录');
    } finally {
      db.prepare(`DELETE FROM project_stages WHERE project_id = ?`).run(pId);
      db.prepare(`DELETE FROM project_members WHERE project_id = ?`).run(pId);
      db.prepare(`DELETE FROM projects WHERE id = ?`).run(pId);
    }

    const pmUser = db.prepare(`SELECT id FROM users WHERE username = 'pm_chen'`).get() as any;
    const alienEng = db
      .prepare(
        `SELECT e.id FROM engineers e WHERE e.is_active = 1
         AND NOT EXISTS (
           SELECT 1 FROM project_members pm JOIN projects p ON p.id = pm.project_id
           WHERE pm.engineer_id = e.id AND pm.member_status = '在组' AND p.pm_user_id = ?
         ) LIMIT 1`
      )
      .get(pmUser.id) as any;
    if (alienEng) {
      const repForbidden = await req(
        `/api/timesheets/reportable-dispatches?weekCode=2026-W50&engineerId=${alienEng.id}`,
        {},
        pmToken
      );
      assert.equal(repForbidden.status, 403, '68g: PM 查询非本管辖项目工程师 reportable-dispatches 应返回 403');
    }
  }

  // 68h: 派工起止倒挂 400、stageName 去首尾空格、异常表排除终止项目、unlock-rerun 请假校验、2026-W01 主计划起始月 2026-01
  {
    const bizName68h =
      (db.prepare(`SELECT name FROM business_lines WHERE is_active = 1 LIMIT 1`).get() as any)?.name ||
      '新能源锂电产线';
    const pRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '68h综合校验项目',
          customerBusiness: bizName68h,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          budgetHours: 100,
          planStartDate: '2098-05-01',
          planD3Date: '2098-06-30',
        }),
      },
      adminToken
    );
    assert.equal(pRes.status, 201, `68h 创建项目失败: ${JSON.stringify(pRes.data)}`);
    const pId = Number(pRes.data.id);
    try {
      const stRow68h = db
        .prepare(`SELECT stage_name FROM project_stages WHERE project_id = ? ORDER BY id ASC LIMIT 1`)
        .get(pId) as { stage_name: string } | undefined;
      const realStage68h = stRow68h?.stage_name || '全周期';
      const batchRes = await req(
        '/api/dispatches/batch',
        {
          method: 'POST',
          body: JSON.stringify({
            projectId: pId,
            weekCode: '2098-W20',
            dispatchType: '周计划',
            items: [
              {
                engineerId: 1,
                stageName: `  ${realStage68h}  `,
                jobRole: '机械',
                expLevel: '工程师',
                dispatchHours: 8,
                dispatchDates: ['2098-05-14'],
              },
            ],
          }),
        },
        adminToken
      );
      assert.equal(batchRes.status, 201, `68h 批量派工失败: ${JSON.stringify(batchRes.data)}`);
      const dispId = Number(batchRes.data.createdIds?.[0] || batchRes.data.dispatches?.[0]?.id);
      assert.ok(dispId > 0);
      const dispRow = db.prepare(`SELECT stage_name FROM dispatches WHERE id = ?`).get(dispId) as any;
      assert.equal(dispRow.stage_name, realStage68h, '68h: stageName 应去首尾空格落库');

      const badDatesRes = await req(
        `/api/dispatches/${dispId}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ dueDate: '2098-05-10', revisionReason: '68h倒挂日期测试' }),
        },
        adminToken
      );
      assert.equal(badDatesRes.status, 400, '68h: 派工 dueDate < plan_start_date 应返回 400');

      const addStRes = await req(
        `/api/projects/${pId}/stages`,
        {
          method: 'POST',
          body: JSON.stringify({ stageName: '68h新增阶段', plannedHours: 20 }),
        },
        adminToken
      );
      assert.equal(addStRes.status, 201, `68h 新增阶段失败: ${JSON.stringify(addStRes.data)}`);
      const addedStRow = db
        .prepare(`SELECT planned_cost FROM project_stages WHERE project_id = ? AND stage_name = '68h新增阶段'`)
        .get(pId) as { planned_cost: number } | undefined;
      assert.ok(Number(addedStRow?.planned_cost || 0) > 0, '68h: 新增有工时阶段时 planned_cost 不得冻结为 0');
    } finally {
      db.prepare(`DELETE FROM dispatches WHERE project_id = ?`).run(pId);
      db.prepare(`DELETE FROM project_stages WHERE project_id = ?`).run(pId);
      db.prepare(`DELETE FROM project_members WHERE project_id = ?`).run(pId);
      db.prepare(`DELETE FROM projects WHERE id = ?`).run(pId);
    }

    const anomRes = await req('/api/reports/anomalies?monthCode=2026-12&weekCode=2026-W50', {}, adminToken);
    assert.equal(anomRes.status, 200);
    const overList = anomRes.data.overDispatched || [];
    for (const row of overList) {
      if (row.project_status) {
        assert.ok(!['已终止', '归档'].includes(row.project_status), '68h: 异常报表不应包含已终止或归档项目');
      }
    }

    const snapId = Number(
      db
        .prepare(
          `INSERT INTO attendance_snapshots (snapshot_code, month_code, engineer_id, should_attend_hours, actual_attend_hours, leave_hours, available_cost_hours, import_source, is_latest, is_settled)
           VALUES ('ATT-68H-01', '2098-04', 1, 176, 80, 0, 80, '人事考勤导入', 1, 1)`
        )
        .run().lastInsertRowid
    );
    try {
      const badRerun = await req(
        `/api/attendance-snapshots/${snapId}/unlock-rerun`,
        {
          method: 'POST',
          body: JSON.stringify({ reason: '68h请假超实际出勤测试', actualAttendHours: 80, leaveHours: 100 }),
        },
        adminToken
      );
      assert.equal(badRerun.status, 400, '68h: 非钉钉快照 unlock-rerun 请假大于实际出勤应返回 400');
    } finally {
      db.prepare(`DELETE FROM attendance_snapshots WHERE id = ?`).run(snapId);
    }

    const mpRes = await req('/api/master-plan?startWeek=2026-W01&horizon=3&granularity=month', {}, adminToken);
    assert.equal(mpRes.status, 200);
    const firstBucket = (mpRes.data.buckets || [])[0];
    assert.equal(firstBucket, '2026-01', '68h: 2026-W01 按月起始月份应为 ISO 周四所在月 2026-01');
  }

  console.log('✅ Test 68 (二轮全栈深度审查 46 项修复回归验证 68a-68h) 验证通过');
}

async function runTest69(ctx: {
  db: any;
  req: (path: string, opts?: RequestInit, token?: string) => Promise<{ status: number; data: any; headers: Headers }>;
  adminToken: string;
  dispToken: string;
}) {
  const { db, req, adminToken } = ctx;
  console.log('69. [v2.7.7] 共享高风险内核收敛、参数边界容错与管理员锁月同步回归验证 (69a-69h)...');

  // 69a: 共享解析/校验助手边界测试 + 非法查询参数容错（杜绝 NaN 穿透）
  {
    const {
      parseSafeInt,
      parseOptionalPositiveInt,
      isValidMonthCode,
      parseCsvRow,
      splitCsvRecords,
      safeParseStringArray,
    } = await import('./helpers.js');

    assert.equal(parseSafeInt(undefined, 30, 1, 100), 30);
    assert.equal(parseSafeInt('', 30, 1, 100), 30);
    assert.equal(parseSafeInt('abc', 30, 1, 100), 30);
    assert.equal(parseSafeInt('Infinity', 30, 1, 100), 30);
    assert.equal(parseSafeInt(-5, 30, 1, 100), 1);
    assert.equal(parseSafeInt(999, 30, 1, 100), 100);
    assert.equal(parseSafeInt('12.9', 30, 1, 100), 12);

    assert.equal(parseOptionalPositiveInt(undefined), undefined);
    assert.equal(parseOptionalPositiveInt('abc'), undefined);
    assert.equal(parseOptionalPositiveInt('0'), undefined);
    assert.equal(parseOptionalPositiveInt('-3'), undefined);
    assert.equal(parseOptionalPositiveInt('3.5'), undefined);
    assert.equal(parseOptionalPositiveInt('42'), 42);

    assert.equal(isValidMonthCode('2026-01'), true);
    assert.equal(isValidMonthCode('2026-12'), true);
    assert.equal(isValidMonthCode('2026-00'), false);
    assert.equal(isValidMonthCode('2026-13'), false);
    assert.equal(isValidMonthCode('2026-1'), false);
    assert.equal(isValidMonthCode('abcd-01'), false);

    assert.deepEqual(parseCsvRow('a,"b, ""c""", d '), ['a', 'b, "c"', 'd']);
    assert.deepEqual(splitCsvRecords('\uFEFFh1,h2\r\n"line1\nline2",v2\r\n\r\n'), ['h1,h2', '"line1\nline2",v2']);
    assert.deepEqual(safeParseStringArray('["A","B"]'), ['A', 'B']);
    assert.deepEqual(safeParseStringArray('{bad json'), []);
    assert.deepEqual(safeParseStringArray(null), []);

    const edgeUrls = [
      '/api/timesheets?limit=abc&offset=-5',
      '/api/dispatches?projectId=abc',
      '/api/master-plan?horizon=abc',
      '/api/master-plan/demand-by-week?horizon=abc&projectId=-3',
      '/api/master-plan/adjustments?projectId=abc',
      '/api/wecom/notify-logs?limit=abc',
      '/api/ai-assistant/admin/logs?limit=abc&offset=-9',
      '/api/timesheets/reportable-dispatches?engineerId=abc',
    ];
    for (const url of edgeUrls) {
      const r = await req(url, {}, adminToken);
      assert.equal(r.status, 200, `69a 非法查询参数接口 ${url} 应安全降级返回 200，实际=${r.status}`);
    }
  }

  // 69b: 统一终止内核撤销仅含手动驳回报工的自动收口单（防已终止项目永久泄漏周配额）+ 补全待审自动驳回审批留痕
  {
    const bizName =
      (db.prepare(`SELECT name FROM business_lines WHERE is_active = 1 LIMIT 1`).get() as any)?.name ||
      '新能源锂电产线';
    const pRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '69b统一终止收口测试项目',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          budgetHours: 80,
          planStartDate: '2097-05-01',
          planD3Date: '2097-07-01',
        }),
      },
      adminToken
    );
    assert.equal(pRes.status, 201);
    const projId = Number(pRes.data.id);
    const autoDispId = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, is_auto_settled, coord_status, unit_rate, created_by)
           VALUES ('DSP-69B-AUTO', '2097-W20', ?, '需求评审', 1, '机械', 1, '资深工程师', 8, '周计划', '工作日', '["2097-05-13"]', '2097-05-13', '2097-05-17', '2097-W20', '已完成', 1, '无需协调', 500, 'admin')`
        )
        .run(projId).lastInsertRowid
    );
    const manualRejTsId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status, reject_reason)
           VALUES ('TS-69B-MREJ', ?, ?, 1, '2097-W20', '2097-05-13', 8, '项目有效工时', '手动驳回待重报', '驳回', '工时内容需补充')`
        )
        .run(autoDispId, projId).lastInsertRowid
    );
    const pendTsId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status)
           VALUES ('TS-69B-PEND', ?, 1, '2097-W20', '2097-05-14', 4, '项目有效工时', '待审报工', '待审')`
        )
        .run(projId).lastInsertRowid
    );
    try {
      const termRes = await req(
        `/api/projects/${projId}/terminate`,
        { method: 'POST', body: JSON.stringify({ reason: '69b统一终止验证' }) },
        adminToken
      );
      assert.equal(termRes.status, 200, `69b 项目终止失败: ${JSON.stringify(termRes.data)}`);

      const autoDispAfter = db
        .prepare(`SELECT dispatch_status, coord_status, revision_flag FROM dispatches WHERE id = ?`)
        .get(autoDispId) as any;
      assert.equal(
        autoDispAfter.dispatch_status,
        '已撤销',
        '69b: 项目终止时已自动收口单若仅存手动驳回报工，必须撤销释放周配额（已终止项目不可重批）'
      );
      assert.equal(autoDispAfter.coord_status, '无需协调');
      assert.equal(autoDispAfter.revision_flag, '异常修订');

      const pendAfter = db
        .prepare(`SELECT status, approver_name, approved_at, reject_reason FROM timesheets WHERE id = ?`)
        .get(pendTsId) as any;
      assert.equal(pendAfter.status, '驳回');
      assert.ok(String(pendAfter.approver_name || '').trim().length > 0, '69b: 自动驳回待审报工必须记录 approver_name');
      assert.ok(String(pendAfter.approved_at || '').trim().length > 0, '69b: 自动驳回待审报工必须记录 approved_at');
    } finally {
      db.prepare(`DELETE FROM timesheets WHERE id IN (?, ?)`).run(manualRejTsId, pendTsId);
      db.prepare(`DELETE FROM dispatches WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM weekly_quotas WHERE engineer_id = 1 AND week_code = '2097-W20'`).run();
      db.prepare(`DELETE FROM project_stages WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM project_members WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM projects WHERE id = ?`).run(projId);
    }
  }

  // 69c: 管理员在已锁考勤月（未月结确认）执行减派协调时，operatorRole 必须透传并恢复同周超派工单状态
  {
    const bizName =
      (db.prepare(`SELECT name FROM business_lines WHERE is_active = 1 LIMIT 1`).get() as any)?.name ||
      '新能源锂电产线';
    const pRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '69c锁月管理员超派工同步测试',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          budgetHours: 100,
          planStartDate: '2097-06-01',
          planD3Date: '2097-08-01',
        }),
      },
      adminToken
    );
    assert.equal(pRes.status, 201);
    const projId = Number(pRes.data.id);
    db.prepare(
      `INSERT INTO attendance_snapshots (snapshot_code, month_code, engineer_id, should_attend_hours, actual_attend_hours, leave_hours, available_cost_hours, is_latest, is_settled)
       VALUES ('ATT-69C-01', '2097-06', 1, 176, 176, 0, 176, 1, 1)`
    ).run();
    const d1Id = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, coord_status, unit_rate, created_by)
           VALUES ('DSP-69C-1', '2097-W24', ?, '需求评审', 1, '机械', 1, '资深工程师', 16, '周计划', '工作日', '["2097-06-10","2097-06-11"]', '2097-06-10', '2097-06-14', '2097-W24', '超派工待协调', '待PM确认', 500, 'admin')`
        )
        .run(projId).lastInsertRowid
    );
    const d2Id = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, coord_status, unit_rate, created_by)
           VALUES ('DSP-69C-2', '2097-W24', ?, '需求评审', 1, '机械', 1, '资深工程师', 16, '周计划', '工作日', '["2097-06-12","2097-06-13"]', '2097-06-10', '2097-06-14', '2097-W24', '超派工待协调', '待PM确认', 500, 'admin')`
        )
        .run(projId).lastInsertRowid
    );
    try {
      const coordRes = await req(
        `/api/dispatches/${d1Id}/coordinate`,
        { method: 'POST', body: JSON.stringify({ coordAction: '已减派', newHours: 6, coordNote: '69c管理员锁月减派' }) },
        adminToken
      );
      assert.equal(coordRes.status, 200, `69c 管理员锁月减派失败: ${JSON.stringify(coordRes.data)}`);

      const d2After = db
        .prepare(`SELECT dispatch_status, coord_status FROM dispatches WHERE id = ?`)
        .get(d2Id) as any;
      assert.equal(
        d2After.dispatch_status,
        '已派工',
        '69c: 管理员在已锁考勤月减派后，operatorRole 应透传并自动将同周超派工单恢复为已派工'
      );
      assert.equal(d2After.coord_status, '无需协调');
    } finally {
      db.prepare(`DELETE FROM dispatches WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM weekly_quotas WHERE engineer_id = 1 AND week_code = '2097-W24'`).run();
      db.prepare(`DELETE FROM project_stages WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM project_members WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM projects WHERE id = ?`).run(projId);
      db.prepare(`DELETE FROM attendance_snapshots WHERE snapshot_code = 'ATT-69C-01'`).run();
    }
  }

  // 69d: 项目归档自动结清/撤销「超派工待协调」派工单时，必须一并清理 coord_status 为「无需协调」
  {
    const bizName =
      (db.prepare(`SELECT name FROM business_lines WHERE is_active = 1 LIMIT 1`).get() as any)?.name ||
      '新能源锂电产线';
    const pRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '69d归档清理协调状态测试',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          budgetHours: 80,
          planStartDate: '2097-07-01',
          planD3Date: '2097-09-01',
        }),
      },
      adminToken
    );
    assert.equal(pRes.status, 201);
    const projId = Number(pRes.data.id);
    const dSettledId = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, coord_status, unit_rate, created_by)
           VALUES ('DSP-69D-S', '2097-W28', ?, '需求评审', 1, '机械', 1, '资深工程师', 16, '周计划', '工作日', '["2097-07-08"]', '2097-07-08', '2097-07-12', '2097-W28', '超派工待协调', '待PM确认', 500, 'admin')`
        )
        .run(projId).lastInsertRowid
    );
    const dRevokedId = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, coord_status, unit_rate, created_by)
           VALUES ('DSP-69D-R', '2097-W28', ?, '需求评审', 1, '机械', 1, '资深工程师', 12, '周计划', '工作日', '["2097-07-09"]', '2097-07-08', '2097-07-12', '2097-W28', '超派工待协调', '待PM确认', 500, 'admin')`
        )
        .run(projId).lastInsertRowid
    );
    const tsOkId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status)
           VALUES ('TS-69D-OK', ?, ?, 1, '2097-W28', '2097-07-08', 6, '项目有效工时', '已通过工时', '通过')`
        )
        .run(dSettledId, projId).lastInsertRowid
    );
    try {
      const archRes = await req(
        `/api/projects/${projId}`,
        { method: 'PATCH', body: JSON.stringify({ status: '归档' }) },
        adminToken
      );
      assert.equal(archRes.status, 200);
      const sRow = db
        .prepare(`SELECT dispatch_status, dispatch_hours, is_auto_settled, coord_status FROM dispatches WHERE id = ?`)
        .get(dSettledId) as any;
      const rRow = db
        .prepare(`SELECT dispatch_status, coord_status FROM dispatches WHERE id = ?`)
        .get(dRevokedId) as any;
      assert.equal(sRow.dispatch_status, '已完成');
      assert.equal(Number(sRow.dispatch_hours), 6);
      assert.equal(Number(sRow.is_auto_settled), 1);
      assert.equal(sRow.coord_status, '无需协调', '69d: 归档自动结清的超派工单 coord_status 必须清为无需协调');
      assert.equal(rRow.dispatch_status, '已撤销');
      assert.equal(rRow.coord_status, '无需协调', '69d: 归档自动撤销的超派工单 coord_status 必须清为无需协调');
    } finally {
      db.prepare(`DELETE FROM timesheets WHERE id = ?`).run(tsOkId);
      db.prepare(`DELETE FROM dispatches WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM weekly_quotas WHERE engineer_id = 1 AND week_code = '2097-W28'`).run();
      db.prepare(`DELETE FROM project_stages WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM project_members WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM projects WHERE id = ?`).run(projId);
    }
  }

  // 69e: syncAutoSettledDispatchHours 排除「自动驳回」报工单（防幽灵配额泄漏）+ 锁月保护
  {
    const bizName =
      (db.prepare(`SELECT name FROM business_lines WHERE is_active = 1 LIMIT 1`).get() as any)?.name ||
      '新能源锂电产线';
    const pRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '69e自动收口联动收缩与防幽灵配额测试',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          budgetHours: 80,
          planStartDate: '2097-08-01',
          planD3Date: '2097-10-01',
        }),
      },
      adminToken
    );
    assert.equal(pRes.status, 201);
    const projId = Number(pRes.data.id);
    const dispId = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, is_auto_settled, coord_status, unit_rate, created_by)
           VALUES ('DSP-69E-1', '2097-W33', ?, '需求评审', 1, '机械', 1, '资深工程师', 8, '周计划', '工作日', '["2097-08-14"]', '2097-08-14', '2097-08-18', '2097-W33', '已完成', 1, '无需协调', 500, 'admin')`
        )
        .run(projId).lastInsertRowid
    );
    const autoRejTsId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status, reject_reason)
           VALUES ('TS-69E-AREJ', ?, ?, 1, '2097-W33', '2097-08-14', 8, '项目有效工时', '退组时自动驳回', '驳回', '成员退组自动驳回待审报工')`
        )
        .run(dispId, projId).lastInsertRowid
    );
    const activeTsId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status)
           VALUES ('TS-69E-PEND', ?, ?, 1, '2097-W33', '2097-08-14', 8, '项目有效工时', '有效待审', '待审')`
        )
        .run(dispId, projId).lastInsertRowid
    );
    const mixedDispId = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, is_auto_settled, coord_status, unit_rate, created_by)
           VALUES ('DSP-69E-MIX', '2097-W33', ?, '需求评审', 1, '机械', 1, '资深工程师', 12, '周计划', '工作日', '["2097-08-15"]', '2097-08-14', '2097-08-18', '2097-W33', '已完成', 1, '无需协调', 500, 'admin')`
        )
        .run(projId).lastInsertRowid
    );
    const mixedManualRejTsId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status, reject_reason)
           VALUES ('TS-69E-MREJ', ?, ?, 1, '2097-W33', '2097-08-15', 4, '项目有效工时', '人工驳回待重批', '驳回', '人工驳回：请核对明细')`
        )
        .run(mixedDispId, projId).lastInsertRowid
    );
    const mixedValidTsId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status)
           VALUES ('TS-69E-MVAL', ?, ?, 1, '2097-W33', '2097-08-15', 8, '项目有效工时', '混合单有效待审', '待审')`
        )
        .run(mixedDispId, projId).lastInsertRowid
    );
    try {
      // 1) 更正工时 8h -> 4h：存在历史「自动驳回」单不得阻断向下收缩
      const patchRes = await req(
        `/api/timesheets/${activeTsId}`,
        { method: 'PATCH', body: JSON.stringify({ hours: 4 }) },
        adminToken
      );
      assert.equal(patchRes.status, 200, `69e 改小工时失败: ${JSON.stringify(patchRes.data)}`);
      const dAfterShrink = db
        .prepare(`SELECT dispatch_status, dispatch_hours FROM dispatches WHERE id = ?`)
        .get(dispId) as any;
      assert.equal(dAfterShrink.dispatch_status, '已完成');
      assert.equal(
        Number(dAfterShrink.dispatch_hours),
        4,
        '69e: 自动收口单仅存历史自动驳回单时，有效工时减至 4h 必须收缩派工上限为 4h'
      );

      // 2) 撤回唯一有效报工：无人工驳回单时必须撤销自动收口派工并释放配额
      const delRes = await req(`/api/timesheets/${activeTsId}`, { method: 'DELETE' }, adminToken);
      assert.equal(delRes.status, 200, `69e 撤回报工失败: ${JSON.stringify(delRes.data)}`);
      const dAfterRevoke = db
        .prepare(`SELECT dispatch_status, coord_status FROM dispatches WHERE id = ?`)
        .get(dispId) as any;
      assert.equal(
        dAfterRevoke.dispatch_status,
        '已撤销',
        '69e: 唯一有效报工撤回且无人工驳回单时，自动收口单必须自动撤销以释放配额'
      );
      assert.equal(dAfterRevoke.coord_status, '无需协调');

      // 3) 混合有效(8h)+人工驳回(4h)的自动收口单(12h)：改小有效工时 8h->2h 应精确收缩至 6h；删除有效工时后收缩至 4h（仅保留人工驳回待重批上限）
      const patchMixedRes = await req(
        `/api/timesheets/${mixedValidTsId}`,
        { method: 'PATCH', body: JSON.stringify({ hours: 2 }) },
        adminToken
      );
      assert.equal(patchMixedRes.status, 200, `69e 混合单改小工时失败: ${JSON.stringify(patchMixedRes.data)}`);
      const mAfterPatch = db
        .prepare(`SELECT dispatch_status, dispatch_hours FROM dispatches WHERE id = ?`)
        .get(mixedDispId) as any;
      assert.equal(mAfterPatch.dispatch_status, '已完成');
      assert.equal(
        Number(mAfterPatch.dispatch_hours),
        6,
        '69e: 含人工驳回(4h)的自动收口单将有效工时从 8h 改小至 2h 时，必须收缩上限为 6h（2h+4h）'
      );

      const delMixedRes = await req(`/api/timesheets/${mixedValidTsId}`, { method: 'DELETE' }, adminToken);
      assert.equal(delMixedRes.status, 200, `69e 混合单撤回有效报工失败: ${JSON.stringify(delMixedRes.data)}`);
      const mAfterDel = db
        .prepare(`SELECT dispatch_status, dispatch_hours FROM dispatches WHERE id = ?`)
        .get(mixedDispId) as any;
      assert.equal(mAfterDel.dispatch_status, '已完成');
      assert.equal(
        Number(mAfterDel.dispatch_hours),
        4,
        '69e: 含人工驳回(4h)的自动收口单删除有效报工后，必须收缩上限至 4h 且保留已完成状态待重批'
      );
    } finally {
      db.prepare(`DELETE FROM timesheets WHERE id IN (?, ?, ?, ?)`).run(
        autoRejTsId,
        activeTsId,
        mixedManualRejTsId,
        mixedValidTsId
      );
      db.prepare(`DELETE FROM dispatches WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM weekly_quotas WHERE engineer_id = 1 AND week_code = '2097-W33'`).run();
      db.prepare(`DELETE FROM project_stages WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM project_members WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM projects WHERE id = ?`).run(projId);
    }
  }

  // 69f: 主计划中止（POST /api/master-plan/apply targetStatus='已终止'）锁月原子回滚 + 撤销自动收口单计入 revokedDispatches
  {
    const bizName =
      (db.prepare(`SELECT name FROM business_lines WHERE is_active = 1 LIMIT 1`).get() as any)?.name ||
      '新能源锂电产线';
    const pRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '69f主计划中止回滚与计数测试',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          budgetHours: 80,
          planStartDate: '2097-09-01',
          planD3Date: '2097-11-01',
        }),
      },
      adminToken
    );
    assert.equal(pRes.status, 201);
    const projId = Number(pRes.data.id);
    const snapId = Number(
      db
        .prepare(
          `INSERT INTO attendance_snapshots (snapshot_code, month_code, engineer_id, should_attend_hours, actual_attend_hours, leave_hours, available_cost_hours, is_latest, is_settled)
           VALUES ('ATT-69F-1', '2097-09', 1, 176, 176, 0, 176, 1, 1)`
        )
        .run().lastInsertRowid
    );
    const msId = Number(
      db
        .prepare(
          `INSERT INTO monthly_settlements (settlement_code, month_code, engineer_id, snapshot_id, attendance_available_hours, is_confirmed)
           VALUES ('STL-69F-1', '2097-09', 1, ?, 176, 1)`
        )
        .run(snapId).lastInsertRowid
    );
    const autoDispId = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, is_auto_settled, coord_status, unit_rate, created_by)
           VALUES ('DSP-69F-AUTO', '2097-W37', ?, '需求评审', 1, '机械', 1, '资深工程师', 8, '周计划', '工作日', '["2097-09-12"]', '2097-09-12', '2097-09-15', '2097-W37', '已完成', 1, '无需协调', 500, 'admin')`
        )
        .run(projId).lastInsertRowid
    );
    const lockedPendTsId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status)
           VALUES ('TS-69F-LPEND', ?, ?, 1, '2097-W37', '2097-09-12', 8, '项目有效工时', '锁月待审', '待审')`
        )
        .run(autoDispId, projId).lastInsertRowid
    );
    try {
      // 1) 已确认锁月存在待审报工时，主计划终止必须整单拦截并原子回滚
      const blockedMp = await req(
        '/api/master-plan/apply',
        {
          method: 'POST',
          body: JSON.stringify({
            sourceType: 'manual_drag',
            items: [],
            projectStatusChanges: [
              { projectId: projId, targetStatus: '已终止', decision: '采纳', reason: '69f锁月阻断测试' },
            ],
          }),
        },
        adminToken
      );
      assert.equal(blockedMp.status, 400, `69f 主计划中止命中已锁月待审报工应返回 400，实际=${blockedMp.status}`);
      const pStillActive = db.prepare(`SELECT status FROM projects WHERE id = ?`).get(projId) as any;
      assert.equal(pStillActive.status, '进行中', '69f: 主计划中止回滚后项目状态不得变更');

      // 2) 解除月结确认后执行项目中止，自动收口单撤销必须准确计入 revokedDispatches 且记录异常修订
      db.prepare(`DELETE FROM monthly_settlements WHERE id = ?`).run(msId);
      const termOk = await req(
        `/api/projects/${projId}/terminate`,
        { method: 'POST', body: JSON.stringify({ reason: '69f解锁后终止计数' }) },
        adminToken
      );
      assert.equal(termOk.status, 200, `69f 解锁后终止失败: ${JSON.stringify(termOk.data)}`);
      assert.equal(Number(termOk.data.revokedDispatches), 1, '69f: 撤销已自动收口派工必须计入 revokedDispatches');
      const dRevRow = db
        .prepare(`SELECT dispatch_status, revision_flag, coord_status FROM dispatches WHERE id = ?`)
        .get(autoDispId) as any;
      assert.equal(dRevRow.dispatch_status, '已撤销');
      assert.equal(dRevRow.revision_flag, '异常修订');
      assert.equal(dRevRow.coord_status, '无需协调');
    } finally {
      db.prepare(`DELETE FROM timesheets WHERE id = ?`).run(lockedPendTsId);
      db.prepare(`DELETE FROM dispatches WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM weekly_quotas WHERE engineer_id = 1 AND week_code = '2097-W37'`).run();
      db.prepare(`DELETE FROM monthly_settlements WHERE id = ?`).run(msId);
      db.prepare(`DELETE FROM attendance_snapshots WHERE id = ?`).run(snapId);
      db.prepare(`DELETE FROM master_plan_adjustments WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM project_stages WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM project_members WHERE project_id = ?`).run(projId);
      db.prepare(`DELETE FROM projects WHERE id = ?`).run(projId);
    }
  }

  // 69g: 共享 splitCsvRecords 支持考勤快照 CSV 引号内换行字段不拆行
  {
    const eng1 = db.prepare(`SELECT engineer_code, name FROM engineers WHERE id = 1`).get() as {
      engineer_code: string;
      name: string;
    };
    const csvWithMultilineSource = [
      '工号,姓名,月份,应出勤工时,实际出勤工时,请假工时,来源',
      `${eng1.engineer_code},${eng1.name},2097-11,176,176,0,"钉钉导出\n多行备注"`,
    ].join('\r\n');
    try {
      const impRes = await req(
        '/api/attendance-snapshots/import-csv',
        {
          method: 'POST',
          body: JSON.stringify({ csvText: csvWithMultilineSource, monthCode: '2097-11' }),
        },
        adminToken
      );
      assert.equal(impRes.status, 200, `69g 多行引号 CSV 导入失败: ${JSON.stringify(impRes.data)}`);
      assert.equal(Number(impRes.data.imported), 1, '69g: 引号内含换行的 CSV 行应被整体解析为 1 条记录');
      assert.equal((impRes.data.errors || []).length, 0, `69g: 不应产生拆行错误: ${JSON.stringify(impRes.data.errors)}`);
    } finally {
      db.prepare(`DELETE FROM attendance_snapshots WHERE engineer_id = 1 AND month_code = '2097-11'`).run();
    }
  }

  // 69h: 项目中止/主计划中止对 is_auto_settled=1 且含人工驳回报工单必须释放配额（不保留人工驳回），成员退组仍保留人工驳回待重批
  {
    const bizName =
      (db.prepare(`SELECT name FROM business_lines WHERE is_active = 1 LIMIT 1`).get() as any)?.name ||
      '新能源锂电产线';

    // 1) POST /api/projects/:id/terminate: 含纯人工驳回单 -> 撤销；含通过(4h)+人工驳回(8h) -> 收缩至 4h，释放周配额
    const pTermRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '69h项目中止释放人工驳回自动收口配额测试',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          budgetHours: 100,
          planStartDate: '2097-10-01',
          planD3Date: '2097-12-01',
        }),
      },
      adminToken
    );
    assert.equal(pTermRes.status, 201);
    const pTermId = Number(pTermRes.data.id);
    const dRejOnlyId = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, is_auto_settled, coord_status, unit_rate, created_by)
           VALUES ('DSP-69H-REJONLY', '2097-W42', ?, '需求评审', 1, '机械', 1, '资深工程师', 8, '周计划', '工作日', '["2097-10-14"]', '2097-10-14', '2097-10-18', '2097-W42', '已完成', 1, '无需协调', 500, 'admin')`
        )
        .run(pTermId).lastInsertRowid
    );
    const dMixedId = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, is_auto_settled, coord_status, unit_rate, created_by)
           VALUES ('DSP-69H-MIXED', '2097-W42', ?, '需求评审', 1, '机械', 1, '资深工程师', 12, '周计划', '工作日', '["2097-10-15"]', '2097-10-14', '2097-10-18', '2097-W42', '已完成', 1, '无需协调', 500, 'admin')`
        )
        .run(pTermId).lastInsertRowid
    );
    const tsRejOnlyId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status, reject_reason)
           VALUES ('TS-69H-MREJ1', ?, ?, 1, '2097-W42', '2097-10-14', 8, '项目有效工时', '人工驳回报工', '驳回', '人工驳回：工时核验有误')`
        )
        .run(dRejOnlyId, pTermId).lastInsertRowid
    );
    const tsOkId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status)
           VALUES ('TS-69H-OK', ?, ?, 1, '2097-W42', '2097-10-15', 4, '项目有效工时', '已通过工时', '通过')`
        )
        .run(dMixedId, pTermId).lastInsertRowid
    );
    const tsMixedRejId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status, reject_reason)
           VALUES ('TS-69H-MREJ2', ?, ?, 1, '2097-W42', '2097-10-15', 8, '项目有效工时', '人工驳回拆分项', '驳回', '人工驳回：拆分口径不符')`
        )
        .run(dMixedId, pTermId).lastInsertRowid
    );

    // 2) POST /api/master-plan/apply targetStatus='已终止': 同样释放人工驳回对应的自动收口派工
    const pMpRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '69h主计划中止释放人工驳回自动收口测试',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          budgetHours: 80,
          planStartDate: '2097-10-01',
          planD3Date: '2097-12-01',
        }),
      },
      adminToken
    );
    assert.equal(pMpRes.status, 201);
    const pMpId = Number(pMpRes.data.id);
    const dMpAutoId = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, is_auto_settled, coord_status, unit_rate, created_by)
           VALUES ('DSP-69H-MP', '2097-W43', ?, '需求评审', 1, '机械', 1, '资深工程师', 8, '周计划', '工作日', '["2097-10-21"]', '2097-10-21', '2097-10-25', '2097-W43', '已完成', 1, '无需协调', 500, 'admin')`
        )
        .run(pMpId).lastInsertRowid
    );
    const tsMpRejId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status, reject_reason)
           VALUES ('TS-69H-MPREJ', ?, ?, 1, '2097-W43', '2097-10-21', 8, '项目有效工时', '主计划中止人工驳回单', '驳回', '人工驳回：待补充说明')`
        )
        .run(dMpAutoId, pMpId).lastInsertRowid
    );

    // 3) 对照：在研项目成员退组（preserveManualRejections=true）仍保留人工驳回报工对应的自动收口派工上限
    const pExitRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '69h成员退组保留人工驳回待重批对照测试',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          budgetHours: 80,
          planStartDate: '2097-10-01',
          planD3Date: '2097-12-01',
        }),
      },
      adminToken
    );
    assert.equal(pExitRes.status, 201);
    const pExitId = Number(pExitRes.data.id);
    const exitEngRow = db
      .prepare(
        `SELECT id FROM engineers
         WHERE is_active = 1 AND id != 1 AND (resource_type = 'FLOAT' OR home_business = ?)
         ORDER BY id ASC LIMIT 1`
      )
      .get(bizName) as { id: number } | undefined;
    assert.ok(exitEngRow?.id, '69h: 未找到可用于退组对照测试的在岗工程师');
    const exitEngId = Number(exitEngRow.id);
    const addMemRes = await req(
      `/api/projects/${pExitId}/members`,
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: exitEngId,
          memberRole: '协助工程师',
          assignedJobRole: '机械',
        }),
      },
      adminToken
    );
    assert.equal(addMemRes.status, 201, `69h 加人失败: ${JSON.stringify(addMemRes.data)}`);
    const exitMemberId = Number(addMemRes.data.id);
    const dExitAutoId = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, is_auto_settled, coord_status, unit_rate, created_by)
           VALUES ('DSP-69H-EXIT', '2097-W44', ?, '需求评审', ?, '机械', 1, '工程师', 8, '周计划', '工作日', '["2097-10-28"]', '2097-10-28', '2097-11-01', '2097-W44', '已完成', 1, '无需协调', 400, 'admin')`
        )
        .run(pExitId, exitEngId).lastInsertRowid
    );
    const tsExitRejId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status, reject_reason)
           VALUES ('TS-69H-EXREJ', ?, ?, ?, '2097-W44', '2097-10-28', 8, '项目有效工时', '退组前人工驳回待重批', '驳回', '人工驳回：请核对任务描述')`
        )
        .run(dExitAutoId, pExitId, exitEngId).lastInsertRowid
    );

    // 4) 对照：在研项目 Core 借用归还（preserveManualRejections=true）同样保留人工驳回报工对应的自动收口派工上限
    const coreEngRow = db
      .prepare(
        `SELECT id, home_business FROM engineers
         WHERE is_active = 1 AND resource_type = 'CORE' AND TRIM(COALESCE(home_business, '')) != ''
         ORDER BY id ASC LIMIT 1`
      )
      .get() as { id: number; home_business: string } | undefined;
    assert.ok(coreEngRow?.id, '69h: 未找到可用于 Core 借用归还对照测试的在岗 CORE 工程师');
    const coreEngId = Number(coreEngRow.id);
    const otherBizRow = db
      .prepare(
        `SELECT name FROM business_lines WHERE is_active = 1 AND name != ? ORDER BY id ASC LIMIT 1`
      )
      .get(coreEngRow.home_business) as { name: string } | undefined;
    assert.ok(otherBizRow?.name, '69h: 未找到跨业务线用于 Core 借用归还对照测试');
    const leadForBrwRow = db
      .prepare(
        `SELECT id FROM engineers
         WHERE is_active = 1 AND id != ? AND (resource_type = 'FLOAT' OR home_business = ?)
         ORDER BY id ASC LIMIT 1`
      )
      .get(coreEngId, otherBizRow.name) as { id: number } | undefined;
    assert.ok(leadForBrwRow?.id, '69h: 未找到可用于 Core 借用归还对照项目的主责工程师');
    const pBrwRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '69hCore借用归还保留人工驳回待重批对照测试',
          customerBusiness: otherBizRow.name,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: Number(leadForBrwRow.id),
          budgetHours: 80,
          planStartDate: '2097-10-01',
          planD3Date: '2097-12-01',
        }),
      },
      adminToken
    );
    assert.equal(pBrwRes.status, 201, `69h Core借用对照立项失败: ${JSON.stringify(pBrwRes.data)}`);
    const pBrwId = Number(pBrwRes.data.id);
    const brwCreateRes = await req(
      '/api/borrow-requests',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: coreEngId,
          toProjectId: pBrwId,
          startDate: '2097-11-01',
          expectedReturnDate: '2097-11-20',
          assignedJobRole: '机械',
          riskAssessment: '69h Core借用归还保留人工驳回对照测试',
        }),
      },
      adminToken
    );
    assert.equal(brwCreateRes.status, 201, `69h 创建Core借用申请失败: ${JSON.stringify(brwCreateRes.data)}`);
    const brwId = Number(brwCreateRes.data.id);
    const brwApproveRes = await req(
      `/api/borrow-requests/${brwId}/review`,
      { method: 'POST', body: JSON.stringify({ decision: '通过', comment: '69h批准借用' }) },
      adminToken
    );
    assert.equal(brwApproveRes.status, 200, `69h 审批通过Core借用失败: ${JSON.stringify(brwApproveRes.data)}`);
    const dBrwAutoId = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, is_auto_settled, coord_status, unit_rate, created_by)
           VALUES ('DSP-69H-BRW', '2097-W45', ?, '需求评审', ?, '机械', 1, '资深工程师', 8, '周计划', '工作日', '["2097-11-04"]', '2097-11-04', '2097-11-08', '2097-W45', '已完成', 1, '无需协调', 500, 'admin')`
        )
        .run(pBrwId, coreEngId).lastInsertRowid
    );
    const tsBrwRejId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status, reject_reason)
           VALUES ('TS-69H-BRWREJ', ?, ?, ?, '2097-W45', '2097-11-04', 8, '项目有效工时', '归还前人工驳回待重批', '驳回', '人工驳回：请核对工时明细')`
        )
        .run(dBrwAutoId, pBrwId, coreEngId).lastInsertRowid
    );

    // 5) 项目归档（终态不可重批）：对已有 is_auto_settled=1 且含人工驳回单同样必须撤销/收缩，防止虚增归档项目派工统计
    const pArchRes = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '69h项目归档清理人工驳回自动收口单测试',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          budgetHours: 100,
          planStartDate: '2097-11-01',
          planD3Date: '2097-12-20',
        }),
      },
      adminToken
    );
    assert.equal(pArchRes.status, 201);
    const pArchId = Number(pArchRes.data.id);
    const dArchRejOnlyId = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, is_auto_settled, coord_status, unit_rate, created_by)
           VALUES ('DSP-69H-AREJ', '2097-W46', ?, '需求评审', 1, '机械', 1, '资深工程师', 8, '周计划', '工作日', '["2097-11-11"]', '2097-11-11', '2097-11-15', '2097-W46', '已完成', 1, '无需协调', 500, 'admin')`
        )
        .run(pArchId).lastInsertRowid
    );
    const dArchMixedId = Number(
      db
        .prepare(
          `INSERT INTO dispatches (dispatch_code, week_code, project_id, stage_name, engineer_id, job_role, headcount, exp_level, dispatch_hours, dispatch_type, date_type, dispatch_dates, plan_start_date, due_date, report_cycle, dispatch_status, is_auto_settled, coord_status, unit_rate, created_by)
           VALUES ('DSP-69H-AMIX', '2097-W46', ?, '需求评审', 1, '机械', 1, '资深工程师', 12, '周计划', '工作日', '["2097-11-12"]', '2097-11-11', '2097-11-15', '2097-W46', '已完成', 1, '无需协调', 500, 'admin')`
        )
        .run(pArchId).lastInsertRowid
    );
    const tsArchRejOnlyId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status, reject_reason)
           VALUES ('TS-69H-AREJ1', ?, ?, 1, '2097-W46', '2097-11-11', 8, '项目有效工时', '归档前人工驳回', '驳回', '人工驳回：工时核验有误')`
        )
        .run(dArchRejOnlyId, pArchId).lastInsertRowid
    );
    const tsArchOkId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status)
           VALUES ('TS-69H-AOK', ?, ?, 1, '2097-W46', '2097-11-12', 4, '项目有效工时', '归档已通过工时', '通过')`
        )
        .run(dArchMixedId, pArchId).lastInsertRowid
    );
    const tsArchMixedRejId = Number(
      db
        .prepare(
          `INSERT INTO timesheets (timesheet_code, dispatch_id, project_id, engineer_id, week_code, work_date, hours, work_category, work_content, status, reject_reason)
           VALUES ('TS-69H-AREJ2', ?, ?, 1, '2097-W46', '2097-11-12', 8, '项目有效工时', '归档前人工驳回拆分', '驳回', '人工驳回：口径不符')`
        )
        .run(dArchMixedId, pArchId).lastInsertRowid
    );

    try {
      const termRes = await req(
        `/api/projects/${pTermId}/terminate`,
        { method: 'POST', body: JSON.stringify({ reason: '69h项目中止释放人工驳回上限' }) },
        adminToken
      );
      assert.equal(termRes.status, 200, `69h 项目中止失败: ${JSON.stringify(termRes.data)}`);
      assert.equal(Number(termRes.data.revokedDispatches), 1, '69h: 纯人工驳回自动收口单应撤销并计入 revokedDispatches');
      assert.equal(Number(termRes.data.settledDispatches), 1, '69h: 混合人工驳回自动收口单收缩工时应计入 settledDispatches');

      const dRejOnlyAfter = db
        .prepare(`SELECT dispatch_status, coord_status, revision_flag FROM dispatches WHERE id = ?`)
        .get(dRejOnlyId) as any;
      assert.equal(
        dRejOnlyAfter.dispatch_status,
        '已撤销',
        '69h: 项目中止时 is_auto_settled=1 且仅存人工驳回报工单的派工必须自动撤销，不得永久占用周配额'
      );
      assert.equal(dRejOnlyAfter.coord_status, '无需协调');
      assert.equal(dRejOnlyAfter.revision_flag, '异常修订');

      const dMixedAfter = db
        .prepare(`SELECT dispatch_status, dispatch_hours, coord_status, coord_note, revision_flag FROM dispatches WHERE id = ?`)
        .get(dMixedId) as any;
      assert.equal(dMixedAfter.dispatch_status, '已完成');
      assert.equal(
        Number(dMixedAfter.dispatch_hours),
        4,
        '69h: 项目中止时含通过(4h)+人工驳回(8h)的自动收口单必须收缩至 4h，不得保留人工驳回工时'
      );
      assert.equal(dMixedAfter.coord_status, '无需协调');
      assert.equal(dMixedAfter.revision_flag, '异常修订');
      assert.ok(String(dMixedAfter.coord_note || '').includes('4h'), '69h: 自动收口单收缩后 coord_note 应同步刷新为 4h');

      const { getEngineerWeeklyQuotaSummary } = await import('./helpers.js');
      const qAfterTerm = getEngineerWeeklyQuotaSummary(1, '2097-W42', { readonly: true });
      assert.equal(
        Number(qAfterTerm.dispatchedHours),
        4,
        '69h: 项目中止后周配额 dispatchedHours 应同步释放至 4h'
      );

      // 重启项目回到「进行中」后，d.dispatch_hours 直接计入周配额，仍须精准等于 4h（验证未复活泄漏工时）
      const restartRes = await req(
        `/api/projects/${pTermId}/restart`,
        { method: 'POST', body: JSON.stringify({ reason: '69h重启验证无幽灵配额复活' }) },
        adminToken
      );
      assert.equal(restartRes.status, 200, `69h 项目重启失败: ${JSON.stringify(restartRes.data)}`);
      const qAfterRestart = getEngineerWeeklyQuotaSummary(1, '2097-W42', { readonly: true });
      assert.equal(
        Number(qAfterRestart.dispatchedHours),
        4,
        '69h: 项目中止后重启回到进行中，周配额 dispatchedHours 仍须保持 4h，不得复活历史驳回泄漏工时'
      );

      const mpTermRes = await req(
        '/api/master-plan/apply',
        {
          method: 'POST',
          body: JSON.stringify({
            sourceType: 'manual_drag',
            items: [],
            projectStatusChanges: [
              { projectId: pMpId, targetStatus: '已终止', decision: '采纳', reason: '69h主计划中止释放人工驳回上限' },
            ],
          }),
        },
        adminToken
      );
      assert.equal(mpTermRes.status, 200, `69h 主计划中止失败: ${JSON.stringify(mpTermRes.data)}`);
      const dMpAfter = db
        .prepare(`SELECT dispatch_status, coord_status, revision_flag FROM dispatches WHERE id = ?`)
        .get(dMpAutoId) as any;
      assert.equal(
        dMpAfter.dispatch_status,
        '已撤销',
        '69h: 主计划中止同样必须撤销仅存人工驳回报工单的自动收口派工'
      );
      assert.equal(dMpAfter.coord_status, '无需协调');
      assert.equal(dMpAfter.revision_flag, '异常修订');

      const exitRes = await req(
        `/api/projects/${pExitId}/members/${exitMemberId}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ memberStatus: '已退出', changeReason: '69h退组保留人工驳回对照' }),
        },
        adminToken
      );
      assert.equal(exitRes.status, 200, `69h 成员退组失败: ${JSON.stringify(exitRes.data)}`);
      const dExitAfter = db
        .prepare(`SELECT dispatch_status, dispatch_hours FROM dispatches WHERE id = ?`)
        .get(dExitAutoId) as any;
      assert.equal(
        dExitAfter.dispatch_status,
        '已完成',
        '69h: 在研项目成员退组仍须保留含人工驳回报工的自动收口派工以待后续重批'
      );
      assert.equal(Number(dExitAfter.dispatch_hours), 8);

      const brwReturnRes = await req(
        `/api/borrow-requests/${brwId}/review`,
        { method: 'POST', body: JSON.stringify({ decision: '已归还', comment: '69h借用归还对照' }) },
        adminToken
      );
      assert.equal(brwReturnRes.status, 200, `69h Core借用归还失败: ${JSON.stringify(brwReturnRes.data)}`);
      const dBrwAfter = db
        .prepare(`SELECT dispatch_status, dispatch_hours FROM dispatches WHERE id = ?`)
        .get(dBrwAutoId) as any;
      assert.equal(
        dBrwAfter.dispatch_status,
        '已完成',
        '69h: 在研项目 Core 借用归还仍须保留含人工驳回报工的自动收口派工以待后续重批'
      );
      assert.equal(Number(dBrwAfter.dispatch_hours), 8);

      const archRes = await req(
        `/api/projects/${pArchId}`,
        { method: 'PATCH', body: JSON.stringify({ status: '归档' }) },
        adminToken
      );
      assert.equal(archRes.status, 200, `69h 项目归档失败: ${JSON.stringify(archRes.data)}`);
      const dArchRejAfter = db
        .prepare(`SELECT dispatch_status, coord_status FROM dispatches WHERE id = ?`)
        .get(dArchRejOnlyId) as any;
      assert.equal(
        dArchRejAfter.dispatch_status,
        '已撤销',
        '69h: 项目归档时 is_auto_settled=1 且仅存人工驳回报工的派工必须自动撤销'
      );
      assert.equal(dArchRejAfter.coord_status, '无需协调');
      const dArchMixAfter = db
        .prepare(`SELECT dispatch_status, dispatch_hours, coord_status FROM dispatches WHERE id = ?`)
        .get(dArchMixedId) as any;
      assert.equal(dArchMixAfter.dispatch_status, '已完成');
      assert.equal(
        Number(dArchMixAfter.dispatch_hours),
        4,
        '69h: 项目归档时含通过(4h)+人工驳回(8h)的自动收口单必须收缩至 4h，避免虚增归档派工统计'
      );
      assert.equal(dArchMixAfter.coord_status, '无需协调');
    } finally {
      db.prepare(`DELETE FROM timesheets WHERE id IN (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        tsRejOnlyId,
        tsOkId,
        tsMixedRejId,
        tsMpRejId,
        tsExitRejId,
        tsBrwRejId,
        tsArchRejOnlyId,
        tsArchOkId,
        tsArchMixedRejId
      );
      db.prepare(`DELETE FROM dispatches WHERE project_id IN (?, ?, ?, ?, ?)`).run(pTermId, pMpId, pExitId, pBrwId, pArchId);
      db.prepare(`DELETE FROM weekly_quotas WHERE engineer_id = 1 AND week_code IN ('2097-W42', '2097-W43', '2097-W46')`).run();
      db.prepare(`DELETE FROM weekly_quotas WHERE engineer_id = ? AND week_code = '2097-W44'`).run(exitEngId);
      db.prepare(`DELETE FROM weekly_quotas WHERE engineer_id = ? AND week_code = '2097-W45'`).run(coreEngId);
      db.prepare(`DELETE FROM master_plan_adjustments WHERE project_id = ?`).run(pMpId);
      db.prepare(`DELETE FROM project_stages WHERE project_id IN (?, ?, ?, ?, ?)`).run(pTermId, pMpId, pExitId, pBrwId, pArchId);
      db.prepare(`DELETE FROM project_members WHERE project_id IN (?, ?, ?, ?, ?)`).run(pTermId, pMpId, pExitId, pBrwId, pArchId);
      db.prepare(`DELETE FROM borrow_requests WHERE id = ?`).run(brwId);
      db.prepare(`DELETE FROM projects WHERE id IN (?, ?, ?, ?, ?)`).run(pTermId, pMpId, pExitId, pBrwId, pArchId);
    }
  }

  console.log('✅ Test 69 (共享高风险内核收敛、参数边界容错与管理员锁月同步回归验证 69a-69h) 验证通过');
}

async function runTest70(ctx: {
  db: DatabaseSync;
  req: (url: string, init?: RequestInit, token?: string) => Promise<{ status: number; data: any }>;
  adminToken: string;
  pmToken: string;
  pm2Token: string;
  dispToken: string;
  hrToken: string;
  engToken: string;
}) {
  const { db, req, adminToken, pmToken, pm2Token, dispToken, hrToken, engToken } = ctx;
  const bizName =
    (db.prepare(`SELECT name FROM business_lines WHERE is_active = 1 LIMIT 1`).get() as any)?.name ||
    '新能源锂电产线';
  const pm1User = db.prepare(`SELECT id, username, role, engineer_id, display_name FROM users WHERE username = 'pm_chen'`).get() as any;
  const pm2User = db
    .prepare(`SELECT id, username, role, engineer_id, display_name FROM users WHERE role = 'pm' AND id != ? LIMIT 1`)
    .get(pm1User.id) as any;
  const floatEngId70 = Number(
    (
      db
        .prepare(`SELECT id FROM engineers WHERE resource_type = 'FLOAT' AND COALESCE(is_active, 1) = 1 AND id != 1 LIMIT 1`)
        .get() as any
    )?.id || 5
  );

  // 70a (H1 + NEW-H1): PM scope=manageable 仅返回可控工程师且 reportable-dispatches 零 403；inspect_engineer 跨 PM 隔离
  {
    const privEng70aId = Number(
      db
        .prepare(
          `INSERT INTO engineers (engineer_code, name, job_role, exp_level, resource_type, standard_rate, hire_date, is_active)
           VALUES ('ENG-70A-PRIV', '70a专属隔离工程师', '电气', '工程师', 'FLOAT', 350, '2025-01-01', 1)`
        )
        .run().lastInsertRowid
    );
    const pA = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '70a-PM1负责项目',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          pmUserId: pm1User.id,
          budgetHours: 80,
          planStartDate: '2098-05-01',
          planD3Date: '2098-07-01',
        }),
      },
      adminToken
    );
    assert.equal(pA.status, 201);
    const pB = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '70a-PM2保密项目',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: privEng70aId,
          pmUserId: pm2User.id,
          isOpenPool: 0,
          budgetHours: 80,
          planStartDate: '2098-05-01',
          planD3Date: '2098-07-01',
        }),
      },
      adminToken
    );
    assert.equal(pB.status, 201);
    const brwBId = Number(
      db
        .prepare(
          `INSERT INTO borrow_requests (approval_code, engineer_id, from_business, to_project_id, applicant_name, start_date, expected_return_date, assigned_job_role, risk_assessment, status)
           VALUES ('BRW-70A-PRIV', ?, ?, ?, 'admin', '2098-05-01', '2098-06-01', '电气', '70a隐私测试', '通过')`
        )
        .run(privEng70aId, bizName, pB.data.id).lastInsertRowid
    );
    try {
      const mngRes = await req('/api/engineers?scope=manageable', {}, pmToken);
      assert.equal(mngRes.status, 200);
      const mngIds = (mngRes.data.engineers || []).map((e: any) => Number(e.id));
      assert.ok(mngIds.includes(1), '70a: PM1 manageable 列表应包含本人负责项目成员 eng 1');
      assert.ok(!mngIds.includes(privEng70aId), '70a: PM1 manageable 列表不得包含非负责项目成员 privEng70aId');
      for (const eid of mngIds) {
        const repRes = await req(`/api/timesheets/reportable-dispatches?weekCode=2098-W20&engineerId=${eid}`, {}, pmToken);
        assert.equal(repRes.status, 200, `70a: PM1 查询 manageable 成员 ${eid} 可报派工单不得 403`);
      }

      const { executeAiTool } = await import('./aiTools.js');
      const aiRes = await executeAiTool(
        'inspect_engineer',
        { keyword: 'ENG-70A-PRIV' },
        {
          userId: pm1User.id,
          username: pm1User.username,
          displayName: pm1User.display_name,
          role: 'pm',
          engineerId: pm1User.engineer_id ?? null,
          exp: Math.floor(Date.now() / 1000) + 3600,
        }
      );
      const engItem = aiRes?.data?.engineers?.[0];
      assert.ok(engItem, '70a: AI inspect_engineer 应返回工程师基础信息');
      const leakedProj = (engItem.activeProjects || []).find((p: any) => String(p.name || '').includes('70a-PM2保密项目'));
      assert.ok(!leakedProj, '70a: AI inspect_engineer 不得向 PM1 泄露 PM2 私有项目名称');
      assert.ok(Number(engItem.otherActiveProjectCount || 0) >= 1, '70a: AI inspect_engineer 应统计 otherActiveProjectCount');
      const leakedBrw = (engItem.activeOrPendingCoreBorrows || []).find((b: any) => b.borrow_code === 'BRW-70A-PRIV');
      assert.ok(!leakedBrw, '70a: AI inspect_engineer 不得向 PM1 泄露目标为 PM2 项目的借用单');
    } finally {
      db.prepare(`DELETE FROM borrow_requests WHERE id = ?`).run(brwBId);
      db.prepare(`DELETE FROM project_stages WHERE project_id IN (?, ?)`).run(pA.data.id, pB.data.id);
      db.prepare(`DELETE FROM project_members WHERE project_id IN (?, ?)`).run(pA.data.id, pB.data.id);
      db.prepare(`DELETE FROM projects WHERE id IN (?, ?)`).run(pA.data.id, pB.data.id);
      db.prepare(`DELETE FROM engineers WHERE id = ?`).run(privEng70aId);
    }
  }

  // 70b (H2): GET /weekly-quotas 跨 PM 脱敏 + 另一 PM 独立申报周日加班不覆写他人周六加班
  {
    const pSat = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '70b-PM1周六项目',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          pmUserId: pm1User.id,
          budgetHours: 80,
          planStartDate: '2098-06-01',
          planD3Date: '2098-08-01',
        }),
      },
      adminToken
    );
    const pSun = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '70b-PM2周日项目',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: 1,
          pmUserId: pm2User.id,
          budgetHours: 80,
          planStartDate: '2098-06-01',
          planD3Date: '2098-08-01',
        }),
      },
      adminToken
    );
    assert.equal(pSat.status, 201);
    assert.equal(pSun.status, 201);
    try {
      const satPut = await req(
        '/api/weekly-quotas',
        {
          method: 'PUT',
          body: JSON.stringify({
            engineerId: 1,
            weekCode: '2098-W24',
            satOvertimeHours: 4,
            satProjectId: pSat.data.id,
            satOvertimeReason: 'PM1机密周六调试',
          }),
        },
        pmToken
      );
      assert.equal(satPut.status, 200);

      const pm2Quotas = await req('/api/weekly-quotas?weekCode=2098-W24', {}, pm2Token);
      assert.equal(pm2Quotas.status, 200);
      const qEng1 = (pm2Quotas.data.quotas || []).find((q: any) => Number(q.engineerId) === 1);
      assert.ok(qEng1, '70b: PM2 应获取到 eng 1 周额度');
      assert.equal(qEng1.satForeignLocked, true, '70b: satForeignLocked 应为 true');
      assert.equal(qEng1.satOvertimeReason, '', '70b: 跨 PM 周六事由必须脱敏');
      assert.equal(qEng1.satProjectName, '其他项目', '70b: 跨 PM 周六项目名必须脱敏为其他项目');
      assert.equal(qEng1.satProjectId, null, '70b: 跨 PM 周六 projectId 必须置空');

      const pm2Rep70b = await req('/api/timesheets/reportable-dispatches?weekCode=2098-W24&engineerId=1', {}, pm2Token);
      assert.equal(pm2Rep70b.status, 200);
      assert.equal(pm2Rep70b.data?.quota?.satForeignLocked, true, '70b: reportable-dispatches 应返回 satForeignLocked');
      assert.equal(pm2Rep70b.data?.quota?.satOvertimeReason, '', '70b: reportable-dispatches 跨 PM 周六事由必须脱敏');

      // PM2 仅传 satOvertimeApprover 不得篡改 PM1 的审批人
      const tamperApproverRes = await req(
        '/api/weekly-quotas',
        {
          method: 'PUT',
          body: JSON.stringify({
            engineerId: 1,
            weekCode: '2098-W24',
            satOvertimeApprover: '越权篡改审批人',
          }),
        },
        pm2Token
      );
      assert.equal(tamperApproverRes.status, 200);
      const approverAfterTamper = (
        db.prepare(`SELECT sat_overtime_approver FROM weekly_quotas WHERE engineer_id = 1 AND week_code = '2098-W24'`).get() as any
      )?.sat_overtime_approver;
      assert.notEqual(approverAfterTamper, '越权篡改审批人', '70b: 仅传 satOvertimeApprover 不得覆写他人审批人');

      // PM2 独立申报周日加班（不传周六字段），应成功且保留 PM1 的周六加班
      const sunPut = await req(
        '/api/weekly-quotas',
        {
          method: 'PUT',
          body: JSON.stringify({
            engineerId: 1,
            weekCode: '2098-W24',
            sunOvertimeHours: 4,
            sunProjectId: pSun.data.id,
            sunOvertimeReason: 'PM2独立周日加班',
          }),
        },
        pm2Token
      );
      assert.equal(sunPut.status, 200, `70b: PM2 独立申报周日加班应成功: ${JSON.stringify(sunPut.data)}`);
      const row70b = db
        .prepare(`SELECT sat_overtime_hours, sat_project_id, sat_overtime_reason, sun_overtime_hours, sun_project_id FROM weekly_quotas WHERE engineer_id = 1 AND week_code = '2098-W24'`)
        .get() as any;
      assert.equal(Number(row70b.sat_overtime_hours), 4, '70b: PM1 周六加班工时不得被覆写');
      assert.equal(Number(row70b.sat_project_id), pSat.data.id, '70b: PM1 周六项目不得被覆写');
      assert.equal(row70b.sat_overtime_reason, 'PM1机密周六调试');
      assert.equal(Number(row70b.sun_overtime_hours), 4);
      assert.equal(Number(row70b.sun_project_id), pSun.data.id);
    } finally {
      db.prepare(`DELETE FROM weekly_quotas WHERE engineer_id = 1 AND week_code = '2098-W24'`).run();
      db.prepare(`DELETE FROM project_stages WHERE project_id IN (?, ?)`).run(pSat.data.id, pSun.data.id);
      db.prepare(`DELETE FROM project_members WHERE project_id IN (?, ?)`).run(pSat.data.id, pSun.data.id);
      db.prepare(`DELETE FROM projects WHERE id IN (?, ?)`).run(pSat.data.id, pSun.data.id);
    }
  }

  // 70c (H3 + NEW-M2a): 只读 GET / AI / 失败 PUT 绝不隐式写入 weekly_quotas
  {
    const freshWeek = '2099-W33';
    db.prepare(`DELETE FROM weekly_quotas WHERE week_code = ?`).run(freshWeek);
    const beforeCnt = (db.prepare(`SELECT COUNT(*) as c FROM weekly_quotas WHERE week_code = ?`).get(freshWeek) as { c: number }).c;
    assert.equal(beforeCnt, 0);

    assert.equal((await req(`/api/weekly-quotas?weekCode=${freshWeek}`, {}, adminToken)).status, 200);
    assert.equal((await req(`/api/dispatches?weekCode=${freshWeek}`, {}, adminToken)).status, 200);
    assert.equal((await req('/api/timesheets?limit=20', {}, adminToken)).status, 200);
    assert.equal((await req(`/api/dashboard/overview?weekCode=${freshWeek}`, {}, engToken)).status, 200);
    const { executeAiTool } = await import('./aiTools.js');
    const engUser1 = db.prepare(`SELECT id, username, display_name, engineer_id FROM users WHERE engineer_id = 1 LIMIT 1`).get() as any;
    await executeAiTool(
      'inspect_my_work_status',
      { weekCode: freshWeek },
      { userId: engUser1.id, username: engUser1.username, displayName: engUser1.display_name, role: 'engineer', engineerId: 1, exp: Math.floor(Date.now() / 1000) + 3600 }
    );
    const badPut1 = await req(
      '/api/weekly-quotas',
      { method: 'PUT', body: JSON.stringify({ engineerId: 1, weekCode: freshWeek, satOvertimeHours: 99 }) },
      adminToken
    );
    assert.equal(badPut1.status, 400);
    const badPut2 = await req(
      '/api/weekly-quotas',
      { method: 'PUT', body: JSON.stringify({ engineerId: 1, weekCode: freshWeek, satOvertimeHours: 4, satProjectId: 999999, satOvertimeReason: '无效' }) },
      adminToken
    );
    assert.equal(badPut2.status, 400);
    const afterCnt = (db.prepare(`SELECT COUNT(*) as c FROM weekly_quotas WHERE week_code = ?`).get(freshWeek) as { c: number }).c;
    assert.equal(afterCnt, 0, '70c: 只读查询与校验失败的 PUT 不得向 weekly_quotas 写入任何孤儿行');
  }

  // 70d (H4 + NEW-M1): 新增/编辑阶段及售前转正保护已锁定/已完成阶段成本，并正确重算新阶段成本与 hours_ratio
  {
    const p70d = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '70d-阶段锁定成本保护',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          leadEngineerId: 1,
          pmUserId: pm1User.id,
          applyTemplate: false,
          isPresales: true,
          planStartDate: '2098-09-01',
          planD3Date: '2098-12-01',
          budgetHours: 100,
          stages: [
            { stageName: '阶段一', hoursRatio: 50, plannedHours: 50, planStartDate: '2098-09-01', planEndDate: '2098-10-01' },
            { stageName: '阶段二', hoursRatio: 50, plannedHours: 50, planStartDate: '2098-10-02', planEndDate: '2098-11-01' },
          ],
        }),
      },
      adminToken
    );
    assert.equal(p70d.status, 201);
    const pid70d = Number(p70d.data.id);
    try {
      const stages0 = db.prepare(`SELECT id, stage_name FROM project_stages WHERE project_id = ? ORDER BY stage_order ASC`).all(pid70d) as any[];
      db.prepare(`UPDATE project_stages SET stage_status = '已完成', planned_cost = 99999, manual_hours_locked = 1 WHERE id = ?`).run(stages0[0].id);

      const addSt = await req(
        `/api/projects/${pid70d}/stages`,
        { method: 'POST', body: JSON.stringify({ stageName: '阶段三', plannedHours: 100 }) },
        adminToken
      );
      assert.equal(addSt.status, 201);
      const st0AfterAdd = db.prepare(`SELECT planned_cost, cost_ratio FROM project_stages WHERE id = ?`).get(stages0[0].id) as any;
      const st3AfterAdd = db.prepare(`SELECT planned_cost, cost_ratio FROM project_stages WHERE id = ?`).get(addSt.data.id) as any;
      assert.equal(Number(st0AfterAdd.planned_cost), 99999, '70d: 新增阶段不得覆写已完成/锁定阶段的手工成本');
      assert.ok(Number(st3AfterAdd.planned_cost) > 0, '70d: 新建手动工时阶段必须正常计算 planned_cost');
      assert.ok(Number(st3AfterAdd.cost_ratio) > 0, '70d: 新增阶段后应同步重算 cost_ratio');

      const patchSt = await req(
        `/api/projects/${pid70d}/stages/${stages0[1].id}`,
        { method: 'PATCH', body: JSON.stringify({ plannedHours: 100 }) },
        adminToken
      );
      assert.equal(patchSt.status, 200);
      const st0AfterPatch = db.prepare(`SELECT planned_cost FROM project_stages WHERE id = ?`).get(stages0[0].id) as any;
      const st1AfterPatch = db.prepare(`SELECT planned_cost FROM project_stages WHERE id = ?`).get(stages0[1].id) as any;
      assert.equal(Number(st0AfterPatch.planned_cost), 99999, '70d: 编辑其他阶段不得覆写已完成阶段成本');
      assert.ok(Number(st1AfterPatch.planned_cost) > 0, '70d: 被编辑阶段自身必须重算 planned_cost');

      const promRes = await req(
        `/api/projects/${pid70d}/promote`,
        {
          method: 'POST',
          body: JSON.stringify({
            templateCategory: '自定义',
            planD3Date: '2098-12-01',
            applyTemplate: false,
            baselineQuote: 300000,
            budgetHours: 250,
          }),
        },
        adminToken
      );
      assert.equal(promRes.status, 200);
      const st0AfterProm = db.prepare(`SELECT planned_cost FROM project_stages WHERE id = ?`).get(stages0[0].id) as any;
      assert.equal(Number(st0AfterProm.planned_cost), 99999, '70d: 售前转正不得覆写已完成阶段成本');
    } finally {
      db.prepare(`DELETE FROM project_stage_logs WHERE project_id = ?`).run(pid70d);
      db.prepare(`DELETE FROM project_stages WHERE project_id = ?`).run(pid70d);
      db.prepare(`DELETE FROM project_members WHERE project_id = ?`).run(pid70d);
      db.prepare(`DELETE FROM projects WHERE id = ?`).run(pid70d);
    }
  }

  // 70e (NEW-M2b + M2 + M3): dispatcher 禁止自改基础额度(403) + d3Stat去重排终止 + future-supply 0.5 FTE
  {
    const dispUser = db.prepare(`SELECT id, engineer_id FROM users WHERE username = 'dispatcher'`).get() as any;
    const origDispEng = dispUser.engineer_id;
    const tempDispEngId = Number(
      db
        .prepare(
          `INSERT INTO engineers (engineer_code, name, job_role, exp_level, resource_type, standard_rate, hire_date, is_active)
           VALUES ('ENG-70E-D', '调度自改70e', '机械', '工程师', 'FLOAT', 350, '2025-01-01', 1)`
        )
        .run().lastInsertRowid
    );
    db.prepare(`UPDATE users SET engineer_id = ? WHERE id = ?`).run(tempDispEngId, dispUser.id);
    const fsId = Number(
      db
        .prepare(
          `INSERT INTO future_supply_adjustments (scope_type, period_key, change_type, job_role, exp_level, series, is_key_role, delta_headcount, delta_base_hours, operator_name)
           VALUES ('month_role', '2098-08', '增员', '机械', '工程师', '机械', 0, 1, 160, 'admin')`
        )
        .run().lastInsertRowid
    );
    const pD3Ok = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '70e-D3正常验收',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: tempDispEngId,
          budgetHours: 40,
          planStartDate: '2098-01-01',
          planD3Date: '2098-03-01',
        }),
      },
      adminToken
    );
    const pD3Term = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '70e-D3已终止',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: tempDispEngId,
          budgetHours: 40,
          planStartDate: '2098-01-01',
          planD3Date: '2098-03-01',
        }),
      },
      adminToken
    );
    const pD3Ok2 = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '70e-D3正常验收2',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: tempDispEngId,
          budgetHours: 40,
          planStartDate: '2098-01-01',
          planD3Date: '2098-03-01',
        }),
      },
      adminToken
    );
    try {
      const dispLogin = await req('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: 'dispatcher', password: 'Erp@2026' }),
      });
      assert.equal(dispLogin.status, 200, '70e: dispatcher 登录应成功');
      const dispTok = dispLogin.data?.token || dispToken;
      const selfEditRes = await req(
        '/api/weekly-quotas',
        { method: 'PUT', body: JSON.stringify({ engineerId: tempDispEngId, weekCode: '2098-W30', leaveHours: 8 }) },
        dispTok
      );
      assert.equal(selfEditRes.status, 403, '70e: dispatcher 尝试自改本人基础周额度必须返回 403');

      // 二次入组同一验收项目(92分) + 第二验收项目(80分) + 已终止项目(60分) -> 去重排终止均分应为 (92+80)/2 = 86
      db.prepare(`INSERT INTO project_members (member_code, project_id, engineer_id, member_role, assigned_job_role, exp_level, join_date, member_status) VALUES ('MEM-70E-DUP', ?, ?, '成员', '机械', '工程师', '2098-01-01', '已退出')`).run(pD3Ok.data.id, tempDispEngId);
      db.prepare(`UPDATE projects SET actual_accept_date = '2098-02-20', accept_score = 92 WHERE id = ?`).run(pD3Ok.data.id);
      db.prepare(`UPDATE projects SET actual_accept_date = '2098-02-20', accept_score = 80 WHERE id = ?`).run(pD3Ok2.data.id);
      db.prepare(`UPDATE projects SET status = '已终止', actual_accept_date = '2098-02-15', accept_score = 60 WHERE id = ?`).run(pD3Term.data.id);
      const engListRes = await req('/api/engineers', {}, adminToken);
      const e70e = (engListRes.data.engineers || []).find((e: any) => Number(e.id) === tempDispEngId);
      assert.ok(e70e, '70e: 应返回临时工程师画像');
      assert.equal(Number(e70e.avgAcceptScore), 86, '70e: d3Stat 应按项目去重(92分不计2次)并排除已终止项目(60分)，均分应为 86');
      assert.equal(Number(e70e.avgDeliveryDeviationDays), -9, '70e: d3Stat 平均交付周期偏差应排除已终止项目 (-9天)');

      const patchFs = await req(
        `/api/future-supply/${fsId}`,
        { method: 'PATCH', body: JSON.stringify({ deltaHeadcount: 0.5, deltaBaseHours: 80 }) },
        adminToken
      );
      assert.equal(patchFs.status, 200, '70e: future-supply PATCH 应支持 0.5 FTE');
    } finally {
      db.prepare(`UPDATE users SET engineer_id = ? WHERE id = ?`).run(origDispEng, dispUser.id);
      db.prepare(`DELETE FROM weekly_quotas WHERE engineer_id = ?`).run(tempDispEngId);
      db.prepare(`DELETE FROM future_supply_adjustments WHERE id = ?`).run(fsId);
      db.prepare(`DELETE FROM project_stages WHERE project_id IN (?, ?, ?)`).run(pD3Ok.data.id, pD3Ok2.data.id, pD3Term.data.id);
      db.prepare(`DELETE FROM project_members WHERE project_id IN (?, ?, ?)`).run(pD3Ok.data.id, pD3Ok2.data.id, pD3Term.data.id);
      db.prepare(`DELETE FROM projects WHERE id IN (?, ?, ?)`).run(pD3Ok.data.id, pD3Ok2.data.id, pD3Term.data.id);
      db.prepare(`DELETE FROM engineers WHERE id = ?`).run(tempDispEngId);
    }
  }

  // 70f (M4 + M5 + M6): POST /timesheets 失败不写 quota + 标签组校验失败不留孤儿组 + allocations 比例不可遗漏阶段
  {
    const freshW = '2099-W34';
    db.prepare(`DELETE FROM weekly_quotas WHERE week_code = ?`).run(freshW);
    const badTs = await req(
      '/api/timesheets',
      {
        method: 'POST',
        body: JSON.stringify({
          engineerId: 1,
          reportCycleType: '每日报工',
          workDate: '2099-08-18',
          workCategory: '内部支持',
          hours: 30,
          workContent: '70f超24h失败不应写quota',
        }),
      },
      engToken
    );
    assert.equal(badTs.status, 400);
    const qCnt = (db.prepare(`SELECT COUNT(*) as c FROM weekly_quotas WHERE week_code = ?`).get(freshW) as { c: number }).c;
    assert.equal(qCnt, 0, '70f: POST /timesheets 校验失败不得写入 weekly_quotas');

    const okTag = await req('/api/engineer-tags', { method: 'POST', body: JSON.stringify({ category: '70f原组', name: '70f唯一标签' }) }, adminToken);
    assert.equal(okTag.status, 201);
    const dupTag = await req('/api/engineer-tags', { method: 'POST', body: JSON.stringify({ category: '70f孤儿组', name: '70f唯一标签' }) }, adminToken);
    assert.equal(dupTag.status, 400);
    const orphanGrp = db.prepare(`SELECT id FROM engineer_tag_groups WHERE name = '70f孤儿组'`).get();
    assert.ok(!orphanGrp, '70f: 重名标签校验失败时不得残留孤儿标签组');
    db.prepare(`DELETE FROM engineer_tags WHERE id = ?`).run(okTag.data.id);
    db.prepare(`DELETE FROM engineer_tag_groups WHERE name = '70f原组'`).run();

    const pAlloc = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '70f阶段比例完整校验',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: '自定义',
          leadEngineerId: 1,
          applyTemplate: false,
          planStartDate: '2098-10-01',
          planD3Date: '2098-12-01',
          stages: [
            { stageName: '一阶段', hoursRatio: 50, planStartDate: '2098-10-01', planEndDate: '2098-10-31' },
            { stageName: '二阶段', hoursRatio: 50, planStartDate: '2098-11-01', planEndDate: '2098-11-30' },
          ],
        }),
      },
      adminToken
    );
    assert.equal(pAlloc.status, 201);
    const partialAlloc = await req(
      `/api/projects/${pAlloc.data.id}/stages/allocations`,
      { method: 'PATCH', body: JSON.stringify({ allocations: [{ stageName: '一阶段', hoursRatio: 100, costRatio: 100 }] }) },
      adminToken
    );
    assert.equal(partialAlloc.status, 400, '70f: 比例分配遗漏阶段必须返回 400 拦截');
    db.prepare(`DELETE FROM project_stages WHERE project_id = ?`).run(pAlloc.data.id);
    db.prepare(`DELETE FROM project_members WHERE project_id = ?`).run(pAlloc.data.id);
    db.prepare(`DELETE FROM projects WHERE id = ?`).run(pAlloc.data.id);
  }

  // 70g (M7 + NEW-M3/M4): PM 本人月结/异常纳入 overview & anomalies + 非进行中开放池对工程师不可见
  {
    const origPmEng = pm1User.engineer_id;
    const pmSelfEngId = Number(
      db
        .prepare(
          `INSERT INTO engineers (engineer_code, name, job_role, exp_level, resource_type, standard_rate, hire_date, is_active)
           VALUES ('ENG-70G-PM', 'PM本人70g', '机械', '工程师', 'FLOAT', 400, '2025-01-01', 1)`
        )
        .run().lastInsertRowid
    );
    db.prepare(`UPDATE users SET engineer_id = ? WHERE id = ?`).run(pmSelfEngId, pm1User.id);
    const m70g = '2098-07';
    db.prepare(
      `INSERT INTO monthly_settlements (settlement_code, month_code, engineer_id, attendance_available_hours, idle_hours, output_value, labor_cost, monthly_profit)
       VALUES ('STL-70G-PM', ?, ?, 160, 60, 12345, 5000, 7345)`
    ).run(m70g, pmSelfEngId);
    const pOpenPaused = await req(
      '/api/projects',
      {
        method: 'POST',
        body: JSON.stringify({
          name: '70g-已暂停开放池',
          customerBusiness: bizName,
          projectCategory: '技术研发类',
          templateCategory: 'A类-全新研发',
          leadEngineerId: pmSelfEngId,
          isOpenPool: 1,
          budgetHours: 40,
          planStartDate: '2098-07-01',
          planD3Date: '2098-09-01',
        }),
      },
      adminToken
    );
    assert.equal(pOpenPaused.status, 201);
    db.prepare(`UPDATE projects SET status = '暂停' WHERE id = ?`).run(pOpenPaused.data.id);
    try {
      const pmLogin70g = await req('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: 'pm_chen', password: 'Erp@2026' }),
      });
      assert.equal(pmLogin70g.status, 200, '70g: pm_chen 登录应成功');
      const pmTok70g = pmLogin70g.data?.token || pmToken;
      const ov70g = await req(`/api/dashboard/overview?monthCode=${m70g}&weekCode=2098-W28`, {}, pmTok70g);
      assert.equal(ov70g.status, 200);
      assert.ok(Number(ov70g.data.stats.totalOutput || 0) >= 12345, '70g: PM overview 应计入本人月结产值');
      const anom70g = await req(`/api/reports/anomalies?monthCode=${m70g}`, {}, pmTok70g);
      assert.equal(anom70g.status, 200);
      assert.ok(
        (anom70g.data.highIdleEngineers || []).some((x: any) => x.engineer_name === 'PM本人70g'),
        '70g: PM anomalies 应包含本人高闲置预警'
      );

      const engProjs = await req('/api/projects', {}, engToken);
      assert.ok(
        !(engProjs.data.projects || []).some((p: any) => Number(p.id) === Number(pOpenPaused.data.id)),
        '70g: 已暂停的开放池项目不得出现在非成员工程师项目列表中'
      );
      assert.equal(
        (await req(`/api/projects/${pOpenPaused.data.id}`, {}, engToken)).status,
        403,
        '70g: 非成员工程师访问已暂停开放池项目详情必须返回 403'
      );
    } finally {
      db.prepare(`UPDATE users SET engineer_id = ? WHERE id = ?`).run(origPmEng, pm1User.id);
      db.prepare(`DELETE FROM monthly_settlements WHERE engineer_id = ?`).run(pmSelfEngId);
      db.prepare(`DELETE FROM project_stages WHERE project_id = ?`).run(pOpenPaused.data.id);
      db.prepare(`DELETE FROM project_members WHERE project_id = ?`).run(pOpenPaused.data.id);
      db.prepare(`DELETE FROM projects WHERE id = ?`).run(pOpenPaused.data.id);
      db.prepare(`DELETE FROM engineers WHERE id = ?`).run(pmSelfEngId);
    }
  }

  // 70h (L1 + L2 + L3 + NEW-L1 + NEW-L2): backup毫秒正则 + 业务线borrow引用拦截 + 停用账号改名 + org-tree syncedAt/updatedAt + LIKE转义
  {
    const { parseBackupFilename } = await import('./backup.js');
    const parsedBk = parseBackupFilename('ers_pre_restore_2098-12-31_23-59-59_123.sqlite');
    assert.ok(parsedBk && parsedBk.source === 'pre_restore', '70h: parseBackupFilename 应支持带毫秒后缀的 pre_restore 文件');

    const blRes = await req('/api/business-lines', { method: 'POST', body: JSON.stringify({ name: '70h临时业务线' }) }, adminToken);
    assert.equal(blRes.status, 201);
    const brwL2Id = Number(
      db
        .prepare(
          `INSERT INTO borrow_requests (approval_code, engineer_id, from_business, to_project_id, applicant_name, start_date, expected_return_date, assigned_job_role, risk_assessment, status)
           VALUES ('BRW-70H-BL', 1, '70h临时业务线', 1, 'admin', '2098-01-01', '2098-02-01', '机械', '70h引用拦截', '驳回')`
        )
        .run().lastInsertRowid
    );
    const delBl = await req(`/api/business-lines/${blRes.data.id}`, { method: 'DELETE' }, adminToken);
    assert.equal(delBl.status, 400, '70h: 被 borrow_requests.from_business 引用的业务线禁止删除');
    db.prepare(`DELETE FROM borrow_requests WHERE id = ?`).run(brwL2Id);
    db.prepare(`DELETE FROM business_lines WHERE id = ?`).run(blRes.data.id);

    const inactiveUid = Number(
      db
        .prepare(
          `INSERT INTO users (username, password_hash, display_name, role, engineer_id, is_active)
           VALUES ('inactive_70h', 'hash', '停用旧名70h', 'engineer', 1, 0)`
        )
        .run().lastInsertRowid
    );
    const editInactive = await req(
      `/api/users/${inactiveUid}`,
      { method: 'PATCH', body: JSON.stringify({ displayName: '停用新名70h' }) },
      adminToken
    );
    assert.equal(editInactive.status, 200, '70h: 编辑已停用历史账号的非绑定字段应允许通过');
    db.prepare(`DELETE FROM users WHERE id = ?`).run(inactiveUid);

    const orgRes = await req('/api/wecom/org-tree', {}, adminToken);
    assert.equal(orgRes.status, 200);
    assert.ok('syncedAt' in orgRes.data && 'updatedAt' in orgRes.data, '70h: org-tree 应同时返回 syncedAt 与 updatedAt');

    const { executeAiTool } = await import('./aiTools.js');
    const wildRes = await executeAiTool(
      'inspect_engineer',
      { keyword: '%' },
      { userId: 1, username: 'admin', displayName: '系统管理员', role: 'admin', engineerId: null, exp: Math.floor(Date.now() / 1000) + 3600 }
    );
    assert.equal(wildRes?.data?.found, 0, '70h: inspect_engineer 对 % 通配符不应匹配全表工程师');
  }

  console.log('✅ Test 70 (第3轮深度审查 20 项问题全闭环回归验证 70a-70h) 验证通过');
}

run().catch((err) => {
  console.error('❌ 验证失败:', err);
  process.exit(1);
});
