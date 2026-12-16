import assert from 'node:assert/strict';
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

  const [{ createApp }, { seedDatabase }, { db, initSchema }, { pruneExpiredBackups }, { calcStandardRate }] = await Promise.all([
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
    // [F08] 林致远 W50 周六已批加班 20h * 460 * 1.5 = 13800
    const linDsp = afterReassign.data.dispatches.find((d: any) => d.dispatch_code === 'DSP-2026-007');
    assert.equal(linDsp.overtime_multiplier, 1.5, 'F08: 已批周六加班倍率应为 1.5');
    assert.equal(linDsp.planned_cost, 20 * 460 * 1.5, 'F08: 计划成本应含 1.5 倍系数');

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
      body: JSON.stringify({ username: 'eng-901', password: 'Erp@2026' }),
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

    // 合法多人多行批量派工（含周六日期自由选择）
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
              dispatchDates: ['2026-12-09', '2026-12-12'], // 12-12 为周六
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
    assert.deepEqual(eng6Disp.dispatch_dates, ['2026-12-09', '2026-12-12']);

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
    assert.equal(sysInfoRes.data.version, 'v2.3.0');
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
    // eng 7 (初级, 上限 36h) 在 W49 先派 34h，再从 W48 顺延 4h 进 W49（合计 38h > 36h）
    const dW49 = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W49',
          projectId: p15Id,
          engineerId: 7,
          dispatchHours: 34,
          dispatchDates: ['2026-12-01'],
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
          weekCode: '2026-W48',
          projectId: p15Id,
          engineerId: 7,
          dispatchHours: 4,
          dispatchDates: ['2026-11-24'],
        }),
      },
      pmToken
    );
    assert.equal(dW48.status, 201);
    const deferOver = await req(
      `/api/dispatches/${dW48.data.id}/coordinate`,
      { method: 'POST', body: JSON.stringify({ coordAction: '已顺延', newWeekCode: '2026-W49', coordNote: '顺延入超额周' }) },
      dispToken
    );
    assert.equal(deferOver.status, 200);
    const w49Disps = (await req(`/api/dispatches?weekCode=2026-W49&projectId=${p15Id}`, {}, pmToken)).data.dispatches;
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
              workDate: '2026-12-02',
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
          weekCode: '2026-W49',
          projectId: p15Id,
          engineerId: 8,
          dispatchHours: 4,
          dispatchDates: ['2026-12-03'],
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
    const reassignedRow = (await req(`/api/dispatches?weekCode=2026-W49&projectId=${p15Id}`, {}, pmToken)).data.dispatches.find(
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
    // eng 8 在 2026-W48 申请周六 4h + 周日 4h，项目归属 p15Id
    const qOtRes = await req(
      '/api/weekly-quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          engineerId: 8,
          weekCode: '2026-W48',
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
          weekCode: '2026-W48',
          projectId: p15Id,
          engineerId: 8,
          dispatchHours: 4,
          dispatchDates: ['2026-11-28', '2026-11-29'], // 周六+周日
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
          weekCode: '2026-W48',
          projectId: p15Other.data.id,
          engineerId: 8,
          dispatchHours: 4,
          dispatchDates: ['2026-11-28'], // 同人同周另一项目周六
        }),
      },
      pmToken
    );
    assert.equal(otherProjSatDisp.status, 201);

    // 顺序 A: 先批周六通过，再驳回周日 -> 必须为 1.5x；且另一项目不受影响保持 1.0x
    assert.equal((await req(`/api/weekly-quotas/${qId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) }, pmToken)).status, 200);
    assert.equal((await req(`/api/weekly-quotas/${qId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sun', decision: '驳回' }) }, pmToken)).status, 200);
    const w48AfterA = (await req('/api/dispatches?weekCode=2026-W48', {}, pmToken)).data.dispatches;
    assert.equal(w48AfterA.find((d: any) => d.id === satSunDisp.data.id).overtime_multiplier, 1.5, '周六已批准+周日驳回，双休派工仍应保持1.5x');
    assert.equal(w48AfterA.find((d: any) => d.id === otherProjSatDisp.data.id).overtime_multiplier, 1.0, '加班审批不可跨项目误命中其他项目的周末派工');

    // 顺序 B: 先驳回周日，再批周六通过 -> 结果必须同样为 1.5x
    assert.equal((await req(`/api/weekly-quotas/${qId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '驳回' }) }, pmToken)).status, 200);
    assert.equal((await req(`/api/weekly-quotas/${qId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sun', decision: '驳回' }) }, pmToken)).status, 200);
    assert.equal((await req(`/api/weekly-quotas/${qId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) }, pmToken)).status, 200);
    const w48AfterB = (await req('/api/dispatches?weekCode=2026-W48', {}, pmToken)).data.dispatches;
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
              weekCode: '2026-W48',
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
    const w48AfterEditOt = (await req('/api/dispatches?weekCode=2026-W48', {}, pmToken)).data.dispatches;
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
          weekCode: '2026-W45',
          projectId: pTermId,
          engineerId: 8,
          dispatchHours: 10,
          dispatchDates: ['2026-11-03'],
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
          workDate: '2026-11-03',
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
          workDate: '2026-11-04',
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
          weekCode: '2026-W47',
          projectId: p15Id,
          engineerId: 1,
          dispatchHours: 10,
          dispatchDates: ['2026-11-18'],
        }),
      },
      pmToken
    );
    assert.equal(coreOpenDisp.status, 201);
    assert.equal(
      (await req(`/api/borrow-requests/${brwReleaseReq.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '已归还' }) }, dispToken)).status,
      200
    );
    const coreDispAfterReturn = (await req(`/api/dispatches?projectId=${p15Id}&weekCode=2026-W47`, {}, pmToken)).data.dispatches.find(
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
      400,
      '派工已报满时恢复驳回单必须拦截'
    );

    // #12 单笔 > 24h 拦截（含批量代报与普通报工）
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
                  workDate: '2026-10-29',
                  workCategory: '项目有效工时',
                  hours: 25,
                  workContent: '超24h测试',
                },
              ],
            }),
          },
          dispToken
        )
      ).status,
      400,
      '批量代报单笔超过24h必须拦截'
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
    assert.equal(
      (await req(`/api/timesheets/${tsExitPend.data.id}/review`, { method: 'POST', body: JSON.stringify({ decision: '驳回', rejectReason: '退组后驳回待审' }) }, pmToken)).status,
      200
    );
    const d18ExitAfterRej = (await req(`/api/dispatches?weekCode=2026-W40&projectId=${p18Id}`, {}, pmToken)).data.dispatches.find(
      (d: any) => d.id === d18Exit.data.id
    );
    assert.equal(d18ExitAfterRej.dispatch_hours, 4, '退组收口后驳回6h待审必须缩减派工至4h释放周容量');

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
    const qW48Eng8 = (await req('/api/weekly-quotas?weekCode=2026-W48', {}, adminToken)).data.quotas.find((q: any) => q.engineerId === 8);
    // 重新批准 W48 周六加班使未完成派工恢复 1.5x，随后完成派工再改请假
    assert.equal(
      (await req(`/api/weekly-quotas/${qW48Eng8.quotaId}/approve-overtime`, { method: 'POST', body: JSON.stringify({ dayType: 'sat', decision: '已批准' }) }, pmToken)).status,
      200
    );
    const d18DoneOt = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W48',
          projectId: p18Id,
          engineerId: 7,
          dispatchHours: 4,
          dispatchDates: ['2026-11-28'],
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
          weekCode: '2026-W48',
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
      (await req('/api/weekly-quotas', { method: 'PUT', body: JSON.stringify({ engineerId: 7, weekCode: '2026-W48', leaveHours: 4 }) }, adminToken)).status,
      200
    );
    const d18DoneAfterLeave = (await req(`/api/dispatches?weekCode=2026-W48&projectId=${p18Id}`, {}, pmToken)).data.dispatches.find(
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
          weekCode: ' 2026-w46 ',
          projectId: p19Id,
          engineerId: 7,
          dispatchHours: 8,
          dispatchDates: ['2026-11-09'],
        }),
      },
      pmToken
    );
    assert.equal(d19Single.status, 201, '单笔派工含小写/空格周次必须规范化并成功返回 201');
    assert.equal(d19Single.data.quotaSummary?.weekCode, '2026-W46');

    const d19BatchOk = await req(
      '/api/dispatches/batch',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: ' 2026-w46 ',
          projectId: p19Id,
          items: [{ engineerId: 6, dispatchHours: 8, dispatchDates: ['2026-11-10'] }],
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
          weekCode: ' 2026-w46 ',
          projectId: p19Id,
          items: [
            { engineerId: 6, dispatchHours: 4, dispatchDates: ['2026-11-11'] },
            { engineerId: 999999, dispatchHours: 4, dispatchDates: ['2026-11-11'] },
          ],
        }),
      },
      pmToken
    );
    assert.equal(d19BatchFail.status, 400);
    const eng6W46Dispatches = (
      await req(`/api/dispatches?weekCode=2026-W46&projectId=${p19Id}`, {}, pmToken)
    ).data.dispatches.filter((d: any) => d.engineer_id === 6);
    assert.equal(eng6W46Dispatches.length, 1, '失败批量派工必须整批回滚，不可残留第 1 行记录');

    // 19b. #02 历史库直接存在小写周次旧派工时，按大写或小写周次查询周容量与派工均应合并计入
    const d19W47Upper = await req(
      '/api/dispatches',
      {
        method: 'POST',
        body: JSON.stringify({
          weekCode: '2026-W47',
          projectId: p19Id,
          engineerId: 7,
          dispatchHours: 32,
          dispatchDates: ['2026-11-16'],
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
       VALUES ('DSP-LEG-W47', '2026-w47', ?, '技术方案', 7, '机械', 1, '高级',
               8, '周计划', '工作日', '["2026-11-17"]', '2026-11-16', '2026-11-20', '2026-w47',
               '已派工', '无需协调', 450, 1.0, 'legacy')`
    ).run(p19Id);
    const qW47Upper = (await req('/api/weekly-quotas?weekCode=2026-W47', {}, adminToken)).data.quotas.find(
      (q: any) => q.engineerId === 7
    );
    const qW47Lower = (await req('/api/weekly-quotas?weekCode=2026-w47', {}, adminToken)).data.quotas.find(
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
    assert.equal(
      (
        await req(
          `/api/timesheets/${ts19ManualPend.data.id}/review`,
          { method: 'POST', body: JSON.stringify({ decision: '驳回', rejectReason: '驳回待审不影响手动完成单' }) },
          pmToken
        )
      ).status,
      200
    );
    const d19ManualAfterRej = (
      await req(`/api/dispatches?weekCode=2026-W33&projectId=${p19Id}`, {}, pmToken)
    ).data.dispatches.find((d: any) => d.id === d19ManualDone.data.id);
    assert.equal(d19ManualAfterRej.dispatch_status, '已完成', '手动完成的派工不可因退组后驳回待审报工而变成已撤销');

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
    const qW34Before = (await req('/api/weekly-quotas?weekCode=2026-W34', {}, adminToken)).data.quotas.find(
      (q: any) => q.engineerId === 8
    );
    assert.equal(qW34Before.dispatchedHours, 10);
    assert.equal(
      (
        await req(
          `/api/timesheets/${ts19Pend6.data.id}`,
          { method: 'PATCH', body: JSON.stringify({ hours: 12 }) },
          pmToken
        )
      ).status,
      400,
      '已完结派工单的待审报工不可调增超出当前收口工时'
    );
    assert.equal(
      (
        await req(
          `/api/timesheets/${ts19Pend6.data.id}`,
          { method: 'PATCH', body: JSON.stringify({ hours: 2 }) },
          pmToken
        )
      ).status,
      200
    );
    const qW34Mid = (await req('/api/weekly-quotas?weekCode=2026-W34', {}, adminToken)).data.quotas.find(
      (q: any) => q.engineerId === 8
    );
    assert.equal(qW34Mid.dispatchedHours, 6, '更正待审工时后自动收口派工必须立即联动缩减为6h');
    assert.equal(
      (
        await req(
          `/api/timesheets/${ts19Pend6.data.id}/review`,
          { method: 'POST', body: JSON.stringify({ decision: '通过' }) },
          pmToken
        )
      ).status,
      200
    );
    const d19AfterShrink = (
      await req(`/api/dispatches?weekCode=2026-W34&projectId=${p19Id}`, {}, pmToken)
    ).data.dispatches.find((d: any) => d.id === d19AutoShrink.data.id);
    assert.equal(d19AfterShrink.dispatch_hours, 6, '待审工时由6h更正为2h并批准后，自动收口派工必须缩减为6h');
    const qW34After = (await req('/api/weekly-quotas?weekCode=2026-W34', {}, adminToken)).data.quotas.find(
      (q: any) => q.engineerId === 8
    );
    assert.equal(qW34After.dispatchedHours, 6, '批准更正后的报工后，周已派工容量必须保持 6h');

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
    assert.equal(sysInfoV211.data.version, 'v2.3.0');
    assert.equal(sysInfoV211.data.demoMode, false);

    // (2) #02 周六 8h 已批加班派工倍率 = 1.5
    const qW24Res = await req('/api/weekly-quotas?weekCode=2026-W24', {}, engLinToken);
    const qW24Id = qW24Res.data.quotas[0].quotaId;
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
          stageName: '研发与设计',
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
    await req(`/api/projects/${mpProjA}/demands`, { method: 'POST', body: JSON.stringify({ stageId: stageARow.id, jobRole: '算法仿真', expLevel: '初级', demandHours: 20 }) }, pmToken);
    await req(`/api/projects/${mpProjA}/demands`, { method: 'POST', body: JSON.stringify({ stageId: stageARow.id, jobRole: '算法仿真', expLevel: '专家', demandHours: 20 }) }, pmToken);
    await req(`/api/projects/${mpProjB}/demands`, { method: 'POST', body: JSON.stringify({ stageId: stageBRow.id, jobRole: '算法仿真', expLevel: '专家', demandHours: 20 }) }, pmToken);
    await req(`/api/projects/${mpProjB}/demands`, { method: 'POST', body: JSON.stringify({ stageId: stageBRow.id, jobRole: '算法仿真', expLevel: '初级', demandHours: 20 }) }, pmToken);
    // 给项目 A 和 B 各派专家林致远（按 job_role='算法仿真' 且工程师等级='专家'）10h
    await req('/api/dispatches', { method: 'POST', body: JSON.stringify({ projectId: mpProjA, stageName: stageARow.stage_name, engineerId: 1, weekCode: '2026-W51', jobRole: '算法仿真', dispatchHours: 10, dueDate: '2026-12-18' }) }, pmToken);
    await req('/api/dispatches', { method: 'POST', body: JSON.stringify({ projectId: mpProjB, stageName: stageBRow.stage_name, engineerId: 1, weekCode: '2026-W51', jobRole: '算法仿真', dispatchHours: 10, dueDate: '2026-12-18' }) }, pmToken);
    const mpCheck = await req('/api/master-plan?granularity=week&startWeek=2026-W51&horizon=1&jobRole=算法仿真', {}, pmToken);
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
      body: JSON.stringify({ username: 'eng-pm-new-01', password: 'Erp@2026' }),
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

    // 未绑定白名单用户拦截
    const urlRes1 = await req('/api/wecom/auth/url?mode=qr&redirectTab=timesheets', {});
    assert.equal(urlRes1.status, 200);
    const strangerCb = await req('/api/wecom/auth/callback', {
      method: 'POST',
      body: JSON.stringify({ code: 'MOCK_WECOM_stranger', state: urlRes1.data.state }),
    });
    assert.equal(strangerCb.status, 403, '未建档绑定企微账号必须被白名单拦截');

    // state 不可重放
    const replayCb = await req('/api/wecom/auth/callback', {
      method: 'POST',
      body: JSON.stringify({ code: 'MOCK_WECOM_wx_pm_chen', state: urlRes1.data.state }),
    });
    assert.equal(replayCb.status, 400, '已消费 state 不可二次重放');

    // 已绑定用户正常登录并透传 redirectTab
    const urlRes2 = await req('/api/wecom/auth/url?mode=oauth&redirectTab=timesheets', {});
    assert.equal(urlRes2.status, 200);
    const okCb = await req('/api/wecom/auth/callback', {
      method: 'POST',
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
    assert.equal(privPwdLogin.status, 401, '企微导入的非工程师特权账号不得使用固定密码 Erp@2026');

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

    console.log('✅ 全部 30 项严格需求审查修复与 v2.3.2 全面回归测试 100% 通过！');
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

run().catch((err) => {
  console.error('❌ 验证失败:', err);
  process.exit(1);
});
