# 工程师资源调度与工时绩效结算系统 — 系统更新日志

> **维护约定**：按日期（`YYYY-MM-DD`）**每天汇总更新**；当日有功能新增、业务规则调整、缺陷修复或运维变更时，统一追加并归并到当日日期标题（`## YYYY-MM-DD`）下，突出核心变更点，不再按版本号拆段。面向管理层每日汇报的精炼版见 [更新日志-2026-12-31](./更新日志-2026-12-31.md)。

---

## 2026-12-31

- **第 3 轮全仓深度审查 20 项问题（5 High + 8 Medium + 7 Low）系统性闭环修复（Suite 70）与全 5 角色无头浏览器冒烟升级**：
  - **PM 视角隔离、工时报工容错与只读链路零写库（`server/routes/authAndMaster.ts` / `server/routes/projectsAndDispatch.ts` / `server/routes/timesheetsAndSettlement.ts` / `server/aiTools.ts` / `src/pages/TimesheetsPage.tsx` / `src/pages/DispatchPage.tsx`）**：新增 `GET /api/engineers?scope=manageable` 为 PM 精准过滤本人负责项目在组成员及本人，`TimesheetsPage` 切换至 `manageable` 并对 `reportable-dispatches` 增设容错兜底，彻底消除 PM 打开工时页触发 403；AI `inspect_engineer` 对 PM 隐藏非负责/非开放池私有项目名与外项目借用单（以 `otherActiveProjectCount` 汇总）；`GET /api/weekly-quotas` 对跨 PM 周末加班事由/审批人/项目名脱敏并附带 `satForeignLocked`/`sunForeignLocked` 标记，`DispatchPage` 联动锁定他人已申报日并支持 PM 独立申报另一天加班不覆写；全仓 5 处只读额度查询传入 `{ readonly: true }`，`PUT /weekly-quotas` 与 `resolveDispatchDatesAndOvertime` 延后 `ensureWeeklyQuotaRow` 至校验通过后事务内写入；`PUT /weekly-quotas` 显式拦截 `dispatcher` 自改基础周额度返回 403 并同步禁用前端本人基础额度输入。
  - **阶段成本锁定、事务原子化与口径一致性（`server/routes/projectsAndDispatch.ts` / `server/routes/timesheetsAndSettlement.ts` / `server/routes/authAndMaster.ts` / `server/aiTools.ts` / `server/wecom.ts` / `server/backup.ts` / `server/routes/wecom.ts` / `src/api.ts` / `src/pages/EngineersPage.tsx` / `src/components/EngineerDeptTreeSidebar.tsx` / `src/pages/DispatchPage.tsx`）**：`syncStagePlannedCostsFromHours` 新增 `excludeStageIds` 参数，在新增阶段（保留自定义阶段默认 0% 工时占比以兼容解锁清零，同步重算成本占比）、编辑阶段及售前转正时既重算目标阶段成本又严格保护其余已完成/手工锁定阶段；`d3Stat` 按 `project_id` 去重并排除已终止项目；`PATCH /future-supply/:id` 支持 `0.5` FTE；`POST /timesheets` 纳入 `runInTx` 原子事务且校验前置只读；`POST/PATCH /engineer-tags` 校验全部通过后事务内创建标签组防孤儿组；`PATCH /projects/:id/stages/allocations` 比例模式禁止遗漏阶段；PM `dashboard/overview` 与 `reports/anomalies` 纳入绑定本人月结/异常；开放池对工程师严格限 `status = '进行中'`；同步对齐企微 `org-tree` 字段（`syncedAt`/`updatedAt`）与来源枚举、SQL `LIKE` 转义与 `UPPER(TRIM(week_code))`、零报工改派加班字段同步、`backup.ts` 毫秒后缀正则、`DELETE /business-lines/:id` 校验 `borrow_requests`、停用历史账号非绑定编辑、`src/api.ts` 区分外部 `AbortSignal` 与超时 408 及 `coordHours` 默认减派值。
  - **全 5 角色无头浏览器冒烟与 E2E 回归（`server/verify.ts` / `server/smokeBrowser.ts`）**：修复 `Test 50d-2` 汇报版更新日志跨天日期断言；新增 `Suite 70`（`70a`–`70h`）覆盖全部 20 项修复；将 `npm run test:smoke` 升级覆盖 `admin` / `pm_chen` / `dispatcher` / `hr` / `eng_lin` 全 5 个 RBAC 角色核心页面实机校验（0 JS 异常 / 0 `console.error` / 0 API 错误）。

---

## 2026-12-30

- **高风险后端内核单一真源收敛、发布前 Diff 对抗性审查门禁与前端无头浏览器冒烟测试（Suite 69）**：
  - **高风险共享内核收敛与审查缺陷修复（`server/dispatchLifecycle.ts` / `server/helpers.ts` / `server/routes/projectsAndDispatch.ts` / `server/routes/timesheetsAndSettlement.ts` / `server/routes/authAndMaster.ts` / `server/routes/dingtalk.ts` / `server/routes/wecom.ts` / `server/routes/aiAssistant.ts` / `server/routes/manuals.ts` / `server/masterPlanBalance.ts` / `server/backup.ts` / `server/aiTools.ts` / `src/pages/EngineersPage.tsx`）**：新增 `server/dispatchLifecycle.ts` 统一收敛「项目中止」「主计划中止」「成员退组」「Core 借用归还」「项目归档」5 处派工自动收口/撤销与待审报工自动驳回内核，修复此前两处中止路径漏记 `approver_name`/`approved_at`、撤销/收缩已自动收口单漏计 `revokedDispatches`/`settledDispatches` 及遗漏修订留痕、退组/归还 `week_code` 未规范化以及归档结清/撤销超派工单未清理 `coord_status` 等隐患，并通过 `preserveManualRejections` 显式区分在研退组/归还（保留人工驳回待重批上限）与项目/主计划终止及项目归档（不保留人工驳回，彻底释放周配额并消除归档派工统计虚增）；修复 `syncAutoSettledDispatchHours` 未排除历史「自动驳回」报工单及混合有效+人工驳回场景未按 `newCum + manualRejH` 收缩导致的配额泄漏缺陷并补齐锁月保护；全链路透传 `operatorRole` 至所有 `syncEngineerWeekOverDispatchStatus` 与 `syncAutoSettledDispatchHours` 调用，修复管理员在已锁考勤月（未月结确认）减派/改派/审单后同周超派工状态未同步恢复的问题；在 `server/helpers.ts` 统一收敛 `parseSafeInt` / `parseOptionalPositiveInt` / `isValidMonthCode` / `parseCsvRow` / `splitCsvRecords` / `safeParseStringArray` / `getTimesheetAffectedMonths` 并消除全仓多处重复实现（含 `splitCsvRecords` 与 3 处 CSV 导入引号多行拆行修复）及 `req.query` 裸 `Number()` `NaN` 风险；收敛 `recalcDemandFulfillStatus` 与 `rebindActiveMembersToDemandsInTx`，加固手册清单 `JSON.parse` 与企微停用 `COALESCE(token_version, 1) + 1` 容错，并将 `EngineersPage.tsx` 剩余 3 处浏览器原生 `window.confirm` 统一迁移为 `ActionDialog`。
  - **发布前 Diff 对抗性审查门禁（`scripts/predeploy_audit.ts` / `.agents/rules/predeploy-adversarial-review.md` / `scripts/deploy_prod.ps1`）**：新增 `npm run audit:diff` 自动化检查正式库保护、高风险内核单一真源（含 `splitCsvRecords`）、跨行字符串感知 `operatorRole` 透传校验、安全参数解析、前端 XSS/eval 与禁止原生阻塞弹窗防护及更新日志同步，并集成至一键部署脚本 `scripts/deploy_prod.ps1`。
  - **自动化前端无头浏览器冒烟测试套件（`server/smokeBrowser.ts`）**：新增零额外 npm 依赖的 `npm run test:smoke`（基于 Node 24 原生 WebSocket CDP + 隔离临时 SQLite 库，绝不触碰 `data/ers_platform.sqlite`），基于 `<main>` 真实内容断言端到端实测登录、工作台、项目列表/UI立项/详情抽屉、主计划、周派工真实表单新建落表、工时报工（工程师角色真实表单提交并校验台账回显）、考勤月结（含钉钉核对与真实重算 Toast 反馈）、资源档案、维保质量、四段差异、系统配置全部核心标签、帮助手册及工程师角色前端 RBAC 菜单隔离，严格校验零 JS 未捕获异常、零 `console.error` 与零 API 4xx/5xx 失败。
- **二轮全栈深度审查 46 项问题（5 P0 + 24 P1 + 17 P2）系统性闭环修复（Suite 68）**：
  - **SSRF、认证安全、企微与运维脚本加固（`aiAssistant.ts` / `routes/aiAssistant.ts` / `index.ts` / `errorLogger.ts` / `db.ts` / `wecom.ts` / `routes/wecom.ts` / `backup.ts` / `scripts/*`）**：封堵 `64:ff9b::/96` NAT64、`::ffff:0:*`、`2002::/16` 6to4、`fec0::/10`、`ff00::/8` 等 IPv6 SSRF 变体并导出 `safeExternalJsonPost` 执行 DNS IP 固定（Pinning）与禁用 `3xx` 重定向；流式对话支持客户端断连 `AbortController` 及时取消；全链路 `/api` 前缀校验改为大小写不敏感拦截 `/API/` 绕过，补充 CORS `credentials: true`；`users` 新增活跃 `engineer_id` 部分唯一索引防双绑定；`POST /api/users` 禁止 `admin` 角色自动绑定企微；修复 `parseCookies` 畸形 `%` 与 `NaN` 分页参数引发 `ERR_SQLITE_ERROR` 500 异常；`POST /wecom/sync/preview` 剥离数据库写副作用；加固备份清理（`-wal`/`-shm` 与失败残留）、`busy_timeout=10000`、`restore_backup.sh` 容器快照与 `health_monitor.sh` / `deploy_prod.ps1` 真实状态校验。
  - **核心业务状态机、锁月与算法精度修复（`helpers.ts` / `aiTools.ts` / `masterPlan.ts` / `masterPlanDemand.ts` / `masterPlanBalance.ts` / `projectsAndDispatch.ts` / `timesheetsAndSettlement.ts` / `dingtalk.ts`）**：`getEngineerWeeklyQuotaSummary` 支持只读模式（`inspect_engineer` 等只读路径不再自动写库）；项目归档/终止/退出/借用归还全链路统一锁月保护（存在锁月 `'待审'` 报工拒绝终止、归档跳过锁月派工、保留 `rejCnt > 0` 派工、成员退出/归还汇总对齐）；项目重启保留历史退出行 `exit_date` 并新建 `'在组'` 行；禁止非管理员 `dispatcher` 自改基础周额度及 `NULL -> 0` 绕过锁月；禁止修改/撤回已终止/归档项目下报工；`reportable-dispatches` 与 `dashboard/overview` 严格跨 PM 隔离并脱敏 `target_utilization`；钉钉跨月周 `2026-W53` 比率计算采用双月对称守恒；主计划 `2026-W01` 按 ISO 周四正确归属 `2026-01`；补充派工 `dueDate >= startDate`、`stageName` 去空白、非钉钉考勤 `leaveHours <= actualAttendHours` 与异常表排除终止/归档项目。
  - **全量前端页面竞态、防呆与体验闭环（`ActionDialog` / `MarkdownViewer` / `AiAssistantWidget` / `EngineerTreePicker` / `EngineerDeptTreeSidebar` / `WecomPendingImportTable` / `DingtalkReconcilePanel` / `LoginPage` / `App` / 全量 10 个核心业务页面）**：统一补齐异步加载序列号防竞态与提交防重锁（`AdminSettingsPage`、`EngineersPage`、`DispatchPage`、`TimesheetsPage`、`SettlementPage`、`MaintenanceQualityPage`、`ReportsPage`、`ManualsPage`、`AiAssistantWidget`）；修复 `ReportsPage` 异常周次输入阻塞差异看板、`ManualsPage` 搜索状态下引用跳转失效与日志匹配、`ProjectsPage` 详情刷新异常吞没及 PM 自锁、`MasterPlanPage` 部分勾选草稿误全量保存、`DispatchPage` 1h 派工减派边界与已完成阶段跳过、`TimesheetsPage` 批报勾选校验与 HR 周次解耦、`EngineerDeptTreeSidebar` 搜索下手动折叠状态与 `EngineerTreePicker` 级联 `Escape`/组内搜索。

---

## 2026-12-28

- **全栈深度审查 38 项问题（22 P1 + 16 P2）系统性闭环修复（Suite 67）**：
  - **安全认证、企微与 AI 助手加固（`wecom.ts` / `routes/wecom.ts` / `aiAssistant.ts` / `routes/aiAssistant.ts` / `aiTools.ts` / `masterPlanBalance.ts` / `nginx-dispatch-prod.conf.template`）**：修复 SQLite 3VL `NULL` 导致 `getBoundUsersByRoles` 排除未绑定工程师档案调度员的问题；加固 `validateExternalLlmBaseUrl` 与 `assertExternalLlmDnsSafe` 拦截 IPv4-mapped IPv6 十六进制字面量、`0.0.0.0/8`、`100.64.0.0/10` 及 DNS 私网解析同时放行 `fc-*` 合法域名，并禁止已存 `apiKey` 时不重输明文 Key 修改 `apiBaseUrl`；企微 OAuth 回调新增 `HttpOnly; SameSite=Lax` Cookie 绑定防 CSRF；修复 AI `inspect_project` 对工程师角色暴露 `pendingClaims`/`activeBorrows` 与他人报工、`inspect_my_work_status` 过滤非进行中项目派工及管理日志 `sourceMode` 错配；修正 Nginx `497` 跳转端口为 `15081` 并去重安全头。
  - **核心业务逻辑、锁月与事务边界修复（`db.ts` / `helpers.ts` / `backup.ts` / `routes/authAndMaster.ts` / `projectsAndDispatch.ts` / `timesheetsAndSettlement.ts` / `dingtalk.ts` / `masterPlan.ts`）**：新增 `dispatches.target_utilization` 快照列与回填保障历史派工单价不随基准调整漂移；统一 `runInTx`（支持 `db.isTransaction` 嵌套）与细粒度跨月锁月校验（仅锁周六/周日对应月份，保护跨月周 `2026-W53` 未锁月加班并保护跨 PM `'待批'` 加班不被覆盖）；封堵管理员自停用、`PUT /engineers/:id` 双活跃账号、PM 自身档案越权财务与非负责项目 DCN 成本、`PATCH /dispatches/:id` 跨周/跨倍率篡改、项目终止与成员退出漏跳锁月、月结 `confirm` 滞后重算、钉钉按周核对误计周末加班与无打卡未签退判缺卡、以及主计划已完成阶段重复计入已占工时与按月 KPI 加权失真。
  - **前端全页面竞态、布局与 RBAC 闭环（`App.tsx` / 全量 6 个通用组件 / 12 个业务页面）**：为多页面异步加载/切换添加单调序列号防竞态（`DispatchPage`、`TimesheetsPage`、`MasterPlanPage`、`MaintenanceQualityPage`、`ManualsPage`、`DingtalkReconcilePanel`）与提交防重锁；补全 `ProjectsPage` 详情财务看板 `canSeeProjectFinancials` 严格跨 PM 隔离、`DispatchPage` 协调/请假/加班弹窗与已完成阶段禁用防呆、`AdminSettingsPage` `canDeactivate` 精准门禁与弹窗错误回抛；统一将 `fixed inset-0` 弹窗/抽屉移出 `space-y-*` 容器并加 `m-0!` 修复 Tailwind v4 底部 20px 缝隙与滚动锁死。

---

## 2026-12-25

- **全套文档勘误与同步对齐（`00`/`07`/`08`/`09`/`10`/`11`/`README.md`/`HANDOFF.md`）**：
  - 修复《00-总览与通用入门手册》中失效的更新日志链接（`2026-12-23` → `2026-12-25`）及登录按钮文案，统一《09-企业微信集成与使用说明》按钮名称为「企业微信扫码 / 免登」；对齐《07》《08》《README.md》中收紧后的容器端口架构（`127.0.0.1:3080` + Nginx `15081`）与宿主机双目录定时热备说明；补全《11-项目技术说明手册》中 `zipBuilder.ts`、`manuals.ts`、`aiAssistant.ts`、`AiAssistantWidget.tsx`、`MarkdownViewer.tsx`、`deploy_prod.ps1` 等目录模块与 `docs:sync`/`docs:check` 脚本；更新《HANDOFF.md》交接基线至 `868305b` 并记录生产库与公网外部环境实测结果。
- **登录页文案与双栏视觉排版优化（`LoginPage.tsx` / `LoginPage.css`）**：
  - 移除主标题中的 `· 实景驾驶舱` 文案，调整为「`COLIBRI · SMART MANUFACTURING`」眉标 +「成就智造典范」主标题 + 平台定位副标题的三段式层级结构；同步收束宽屏双栏最大宽度与间距、固定左侧能力卡片最小高度防止切换跳动、统一右侧表单控件圆角与高度并增加企微登录分隔线及 `prefers-reduced-motion` 支持。
- **全流程端到端实测与三项业务口径收口（Suite 66）**：
  - **锁月后漏导人员补导放开（`timesheetsAndSettlement.ts` / `dingtalk.ts`）**：`POST /api/attendance-snapshots/import-csv` 与 `POST /api/dingtalk/sync-to-snapshots` 移除整月一刀切拦截，允许 HR 在月度锁月后继续补导该月尚未建档的漏导人员（初始未锁状态，待再次执行锁月），同时严格保护已锁定快照（`is_settled = 1`）与已确认归档月结（`is_confirmed = 1`）不被覆盖。
  - **钉钉双侧加班时长不等标记（`dingtalk.ts`）**：每日与每周核对同步支持当钉钉打卡加班与系统加班工时均 `> 0` 且差值 `> 0.5h` 时，除超报/漏报外同步附加「加班不一致」异常标签。
  - **周五 16:00 企微提醒口径统一**：确认并统一全套操作手册与技术说明中周五 16:00 报工提醒阈值为「当周可报工时上限（默认 `40h`）」。

---

## 2026-12-24

- **项目与项目组全栈深修与严格跨 PM 隔离（Suite 65）**：
  - **严格跨 PM 隔离与后端强防线（`projectsAndDispatch.ts` / `authAndMaster.ts` / `db.ts`）**：`GET /api/projects`、`GET /api/projects/:id`、`/members`、`/open-pool`、`/borrow-requests` 全面执行严格 PM 归属隔离（PM 仅可查看本人负责、本人参与及开放认领池公开基础信息，非本人项目自动脱敏报价/成本/`cbb_ratio` 且越权访问返回 `403`）；封堵 PM 立项指定他人 PM、冒充他人认领开放池及修改全局业务线；新增 `project_members` 同项目同工程师仅 1 条「在组」部分唯一索引及主责移交防重；锁定「已完成」阶段与「归档 / 已终止」终态项目不可修改或逆流转；修复阶段排期覆盖独立需求、修改阶段工时漏算阶段成本、终态归档阶段状态留存及多表原子事务与 CSV 200 行/多行引号解析。
  - **前端交互闭环与排版重塑（`ProjectsPage.tsx` / `EngineerTreePicker.tsx` / `ActionDialog.tsx` / `App.tsx`）**：修复详情抽屉内点「转为正式项目」被遮挡、批量/CSV 导入明细被瞬间清空及全失败丢失明细、`load()` 缺失 `catch` 与快速切换竞态、缺失「恢复入组」入口及删除阶段/需求无确认问题；抽屉升级为全高吸顶双栏、成员表零横向溢出不裁切「退出项目组」、卡片 4 列指标与泳道看板底部避让悬浮 AI 球、全局左侧导航栏吸顶锁屏，并补齐工程师看板防泄露与全弹窗 `Escape`/遮罩关闭。
- **人力资源主计划全栈深修与布局排版重构（Suite 64）**：
  - **后端测算与引擎修复（`masterPlanDemand.ts` / `masterPlan.ts` / `masterPlanBalance.ts` / `projectsAndDispatch.ts`）**：修复正常周期（`+0%~+15%`）误报超 56h 极限硬缺口、按月周末加班考勤工时漏乘周数、独立起止日显式需求在模拟中漂移与手工覆盖双倍放大、月度 `减员` 超额倒扣其他岗位、虚拟平移静默偏移后续自动窗口阶段及边界 0 工作日周漏入加班表等口径漏洞；升级旧引擎 `buildMasterResourcePlan` 支持 `24 周 / 12 个月`、按全剩余跨度均摊并剔除已完成阶段、补全 `normalizeExpLevel` 与按工作日跨月拆分，修复 `buildAnnualDemandActualTrend` 丢弃 `全周期` 需求；新增草稿 `created_by_user_id` 鉴权隔离、过期草稿基线冲突检测与全量 `驳回` 成员校验，修正 AI 文案 `urgentProjects` 误标与搜索预算提前消耗。
  - **前端交互逻辑、RBAC 与视觉排版重构（`MasterPlanPage.tsx` / `MasterPlanGanttSim.tsx` / `App.tsx`）**：修复载入草稿取消勾选后回写必报 400、载入草稿保留旧筛选/月视角破损/双发请求、暂停项目撤销恢复卡死、`simNotice` 跳转后不可见与 `修改后采纳` 重勾失真；消除负荷矩阵/岗位平衡表/甘特图冻结列与表头透字、悬浮 AI 按钮遮挡底部操作、9 页签换行孤立竖线、双轴图阈值标签压柱与卡片单字折行；增加 `<` / `>` 周次步进、24 周选项、上下文敏感 CSV 导出、非破坏性加载态、甘特图就近拦截提示及弹窗 `Esc`/点击遮罩关闭。

---

## 2026-12-23

- **Suite 62 终验 7 项收尾（2 P1 + 5 P2）全量闭环（Suite 63）**：
  - **转正阶段锁值保护与横向防自审统一收口**：修复 `ProjectsPage` 售前转正式弹窗 `useEffect` 及「按默认比例填充」覆盖已完成阶段真实工时/成本的问题（引入 `promoteCompletedStageMap` 与 `buildPromoteStageAllocs`）；将超派工 `确认放行`、开放池认领、周末加班审批、月结定级、维保/质量闭环、钉钉异常核实 7 处相邻审批面统一收口为 `role !== 'admin'` 横向防自审拦截（覆盖绑定档案的 `hr` / `dispatcher` / `pm`）。
  - **细节协同与文档收口**：`PATCH /users/:id` 与 `bindExistingUserId` 改名同步级联 `master_plan_scenarios.created_by`，CSV 导入单行越权改名不再回滚整批；修正立项跨业务 Core 主责告警优先级与初始主责筛选；工作台 `pendingBorrowCount` 与 AI `inspect_pending_approvals` 排除调度/PM 本人待审，企微推送剔除调度岗申请人本人；《02-PM操作手册》与 AI 词典同步补齐禁自审附注。

- **基线 `98ff538` 深度审查 16 项（2 P0 + 8 P1 + 6 P2）全量闭环修复（Suite 62）**：
  - **P0 自审防线全面封堵**：`PATCH /settlements/:id/confirm`、`PATCH /maintenance-orders/:id`、`PATCH /quality-records/:id`、`POST /dispatches/:id/coordinate`（确认放行）与 `POST /claims/:id/review` 全部禁止「PM 兼工程师」自审自改自放行本人单据（返回 `403`）；同步拦截绑定档案的调度岗自批/自改本人非项目报工与 Core 借用单（`403`）；前端结算/维保/派工/报工页同步隐藏本人自审按钮并展示转审提示。
  - **P1/P2 协同、边界与精度修复**：对齐工作台 `pendingTimesheetCount` 与企微周五/月底定时提醒（覆盖 PM 兼工程师及 PM 本人单转催调度/管理员）；修正 `TimesheetsPage` 跨项目 PM 待审标签与批量/单笔 Toast；为管理员新增工程师提供「仅建档案（绑定已有纯 PM 账号）」模式；禁止非管理员改绑有管理账号工程师姓名并级联更新 `projects.pm_name` 与主计划草稿；补齐 PM 本人跨项目维保/质量/导出视野；禁止暂停/终止/归档项目移交主责；`DispatchPage` 派工弹窗改用独立 `batchModalQuotas` 状态；修复立项大类字段名、跨业务 Core PM 默认勾选、槽位到位状态刷新、暂停售前可中止与转正锁死阶段回填；修复 AI `inspect_engineer` 本周派工口径、PM 手册引用与本地降级汇总、`ManualsPage` 更新日志别名跳转、企微建档折算标准单价、月结 `billing_rate` 综合单价精度、维保默认闭环日、钉钉跨月加班与主计划跨年兜底。

- **新建「PM 兼工程师」全链路防双号与立项自动入组优化（Suite 61）**：
  - **三种规范创建入口全打通**：① 管理员在「资源档案 → 新增工程师」可直接勾选 **「一步创建为 PM 兼工程师」**（`POST /api/engineers` 支持 `accountRole: 'pm'`，非管理员传参返回 `403`）；② 保留并升级 **「标准两步法」**，HR/调度先建档生成工号账号后，管理员在「账号与 RBAC」可按 `PM 兼工程师` 筛选并一键点击 **「升为 PM」**（弹窗二次确认，保留原工号、档案与企微绑定，零重复账号，且绑定下拉框自动屏蔽已占用档案）；③「企业微信集成 → 差异预览导入」支持选择 `PM` 角色时勾选 **「兼工程师建档」** 一步导入。
  - **立项联动与个人履历权限完善**：`GET /api/users/pm-options` 返回绑定工程师信息，立项弹窗支持勾选 **「同步将负责 PM 加入项目组成员」**（非主责且非跨业务 CORE 时立项即同步入组，跨业务 CORE 仍受 F01 硬拦截）及「同步设为主责」快捷按钮；同步修复 PM 兼工程师在 `GET /api/engineers` 与 `GET /api/engineers/:id/dossier` 查看本人指标与跨项目履历时的权限边界。

- **禁止 PM 自批本人待审报工与周末加班（Suite 60）**：
  - **PM 合规免审 + 异常/加班转审**：PM 兼任工程师时，本人正常合规报工（派工余量内 + 周额度内 + 每日 `≤ 8h` + 非加班）仍保持免审直通；一旦待审报工或周末加班的申请人就是项目 PM 本人（含批量代报本人超额/加班），系统禁止 PM 自行审批或改工时（返回 `403`），强制转由 **资源调度岗与系统管理员** 审批，并自动推送企业微信待审批卡片给已绑定企微的调度岗与管理员（普通工程师项目单仍维持仅 PM/管理员审批，调度岗不可越权）。

- **Suite 58 工作区深度复审与 19 项 P0/P1/P2 回归清零（Suite 59）**：
  - **P0 防线全面封堵**：修复请求体伪造 `weekCode` 绕过跨月「每周报工」锁月防线及工作日派工单放行周末锚点 `每周报工` 问题；修正 `validateAndInsertTimesheet` `'周末双休加班'` 字面量匹配失效与未知类型兜底，并给 `PATCH /api/dispatches/:id` 补齐锁月与有报工禁切倍率防线；禁止 `syncAutoSettledDispatchHours` 清零或向上扩增自动收口上限，统一 `PATCH`/`review` 对 `is_auto_settled = 1` 驳回单上限与历史在组/借用期校验，并将自动收口拆单收缩逻辑复用到 Core 借用归还、项目中止与主计划终止 3 处。
  - **P1/P2 核算、权限与体验完善**：在 `monthly_settlements` 持久化 `billing_rate` 与 `weighted_effective_hours`（防职级晋升篡改已归档月结）、修复 `disp_cost` `ROUND(..., 2)` 与 `unlock-rerun` 清空 `snapshot_id` 顺序；修复阶段预算解锁重算不清零自定义阶段、售前转正直填归一化与 `PATCH /projects/:id` 事务/借用元数据/主责升任及前端选择器；补齐工作台加权完成率与主计划季/年跨月周拆分、`已停用` 筛选、批量代报周末兼容过滤与 PM 本人加班修改、模板/成员校验、AI 流式中断清理与 `inspect_project` 全量计数，以及《00》《01》《06》《09》《11》手册口径与 `ManualsPage` 更新日志跳转。

- **全量深度复审与 28 项 P0/P1/P2 缺陷全面清零（Suite 58）**：
  - **P0 核心防线闭环**：统一跨月「每周报工」5 个写入口的锁月整笔拦截与锁月/月结/AI/企微待审口径；`projects.reported_cost`、`project_stages.reported_cost` 与月结全面采用派工快照单价与职级，修复周末派工 `date_type` 错报校验与 `已完成` 派工倍率刷新；打通超派工驳回单/自动收口派工单「退回重报 → 改工时 → 重批」闭环并拦截已停用工程师审批；修复 `PATCH /projects/:id` 主责空值 500 与 Core 跨业务绕过、`PATCH /users/:id` 停用账号误停用在职工程师、含已完成阶段项目升级/需求变动配比超 100% 与重复累加问题；`ApiError` 完整透传 `data` 以启用删除拦截「改为直接停用」按钮；同步修正 `docs/06` 林致远算例与 `docs/00` 核心口径。
  - **P1/P2 体验、权限与运维加固**：补齐考勤原地更新置空过期月结快照、维保/质量跨月闭环放行与客诉全链路汇总、PM 本人跨项目加班与主计划 `sanitizePlanForRole` 财务脱敏、钉钉核对整周标记、工作台顶部 `weekCode` 联动与 `Core` 按月越界预警、四段差异孤儿阶段与加权完成率、CSV 留空标签保护、AI 会话删除接口 `DELETE /api/ai-assistant/sessions/:id` 与流式 401/中断状态清理、`App.tsx` 登出状态重置、`ActionDialog` 防重入及 `wecom.ts` `db.isOpen` 关库保护。

- **全系统第一性原理深度审查全量修复（Suite 57）**：
  - **月度结算与项目成本口径统一（`timesheetsAndSettlement.ts` / `projectsAndDispatch.ts`）**：修复月度结算产出价值（`output_value`）误用原始等级工价的问题，统一改为 `加权有效工时（含已批准周末加班 1.5 倍系数）× 结算单价（等级工价 ÷ 目标利用率）`，可用成本保留 `可用工时 × 等级工价`，确保达到目标利用率时盈亏平衡（`monthly_profit = 0`）；同步修复项目 `reported_cost` 与阶段 `reported_cost` 未乘已批准周末加班 `1.5×` 系数的问题，并将维保工单 `has_complaint = 1` 纳入月结 `complaint_count` 与评分考核。
  - **跨月「每周报工」拆分与钉钉核对口径对齐（`domain.ts` / `dingtalk.ts` / `timesheetsAndSettlement.ts`）**：新增 `getIsoWeeksInYear`、`getIsoWeekDays`、`getWeekMonthOverlapRatio` 与 `getMonthOverlappingWeeks` 共享工具函数；月度结算、异常对账与钉钉核对均按「实际工作日（周一~周五）重叠比例」将跨月 `每周报工` 拆分归属至各自然月；钉钉核对对含 `每周报工` 的周次改为按整周维度核对，并仅按显式 `is_overtime = 1` 判定加班一致性，消除 Mon–Fri 日度误报漏报与周末加班误判。
  - **工时/派工状态机与多角色自报/自撤权限闭环**：修复驳回单恢复通过时误按日上限拦截 `每周报工` 的问题，按 `84h` 周累计与 `24h`（仅每日报工）分别校验；允许审批人员处理因退组/归还/中止而自动收口（`is_auto_settled = 1`）或已完结派工单下的「待审」报工；放开 PM 本人在其他项目报工、PM/调度本人撤回自己未通过报工及 PM 本人周末加班申报；统一 `'待主管确认'` 为 `'待PM确认'`，并补充月结确认快照过期校验、考勤模板与钉钉模板按月生成及仅导出异常筛选。
  - **AI 助手、企微集成与前端交互协同加固**：更新知识提取器 `extract_system_knowledge.ts` 规则口径；修复 `aiTools.ts` SQL 下推过滤、暂停项目派工过滤、`休假` 状态与 PM 待批加班隔离；企微组织树缓存纳入 `sync_dept_ids` 并同步更新调岗部门、补全企微登录弱口令标记与周五提醒基准对齐；修复前端 `DispatchPage`（Core 借用岗位选择、加班上限 `16h`、`+加日期` 跨周校验）、`TimesheetsPage`（切换周次同步账期月份、调度代报拦截、本人撤回、更正上限校验）、`SettlementPage` 与 `DingtalkReconcilePanel` 参数传递。
- **工时报工「每日 24h / 每周 84h」限额分口径与代报交互优化（Suite 56）**：
  - **后端按报工周期分离上限与免审判定（`timesheetsAndSettlement.ts`）**：定义 `MAX_DAILY_HOURS = 24`、`MAX_WEEKLY_HOURS = 84`；`每周报工` 支持单笔及周累计 `1 ~ 84h`（不再受单日 `24h` 硬截断），且免审判定不再误触「单日累计 > 8h」或周末填报日期，只要在派工余量与本周可用额度内且未勾选加班即自动通过；`每日报工` 保持单日（按日行）累计 `≤ 24h` 与 `≤ 8h` 免审线，且与同日 `每周报工` 记录互不干扰；`PATCH /api/timesheets/:id` 更正工时同步按原记录的报工周期执行 `24h / 84h` 与周累计 `84h` 校验。
  - **前端报工与批量代报体验优化（`TimesheetsPage.tsx`）**：修复前端 `max="24"` 写死与 `exceeds24hCap` 误锁提交按钮问题，动态区分每日（`1~24h`）/ 每周（`1~84h`）上限与触发提示；过滤停用工程师下拉选项、统一「代报 / 填报工时」标题与当前对象标识、桌面端可报工时表格支持行点击选单、工时台账新增 `按周`/`按日` 徽标；「项目内批量代报」弹窗新增周期切换（默认 `每周报工 1~84h`）与弹窗层级 `z-[60]` 加固。

## 2026-12-22

- **人力资源主计划全栈深度审查与排版/算法/权限全面修复（Suite 55）**：
  - **计算口径与约束加固（`masterPlanDemand.ts` / `masterPlan.ts` / `masterPlanBalance.ts`）**：修复按月汇总视图对 `month_role` 未来供给的双重折算及跨月周阶段需求泄漏问题，改为按实际阶段工作日重叠归属月份、月度编制调整单次直接计入目标月；修复虚拟模拟下 `manual_weekly_overrides` 偏移误判、零预算/无阶段项目的 `budget_hours` 兜底、零供给周次 `overtimeMode` 误标与自动排期窗口重叠；AI 自动平衡支持仅含显式需求/兜底预算的阶段与紧张周前拉错峰（仅硬保护 `紧急` 项目，`重要` 项目仅作软优先级排序），`applyMasterPlanAdjustments` 全量校验与快照纳入 `BEGIN IMMEDIATE` 原子事务并保留独立子阶段需求日期。
  - **接口权限与校验闭环（`projectsAndDispatch.ts`）**：收紧 `PATCH /projects/:id/stages/:stageId/schedule` 对暂停/已验收项目、零工作日窗口、进行中/历史起点改写及自动窗口重叠的校验；对 PM 角色脱敏 `demand-by-week` / `simulate` / `advise` 中的非本人项目成本金额并隔离 `GET /master-plan/scenarios` 草稿列表；禁止保存空草稿与删除非草稿方案；明确 `/future-supply` 由 `admin` / `dispatcher` / `hr` 共管维护，`/master-plan/apply` 正式回写仅限 `admin` 与 `dispatcher`。
  - **甘特图与前端界面优化（`MasterPlanGanttSim.tsx` / `MasterPlanPage.tsx`）**：修复 12+ 周甘特网格对齐、阶段微调气泡跨行遮挡/右边界溢出/首行拖拽提示裁剪与 `Escape` 关闭；双轴趋势图补充右侧 `%` 刻度轴与 X 轴防碰撞；修复静默吞错与弹窗共用错误态、补充中长期供给备注栏、为负荷矩阵/岗位平衡表增加吸顶表头与冻结首列、统一「职级」术语与动态年份选项，并提升模态框层级至 `z-[60]` 避免被悬浮 AI 助手遮挡。
- **全站 38 项术语/字段/功能词典与 AI 助手深度学习升级**：
  - 在 `extract_system_knowledge.ts` 中构建覆盖全站 9 大模块的 **38 项核心术语、页面字段与功能作用词典（`fieldGlossary`）** 及全页面真实 UI 表单标签自动扫描（`pageUiLabels`），全面覆盖 Core/Float、4 档职级、项目基准报价、CBB 物料、售前转正、组队高配/低配、主计划四大系列/五大硬约束/摊分曲线、超派工五种协调动作、四类工时与免审直通、维保 DCN/终身回写、钉钉 4 类异常/锁月/盈亏定级、四段差异、安全物理删除等全部核心概念。
  - 修复并强化 `aiAssistant.ts` 与 `aiTools.ts`：严格区分「系统页面 RBAC 权限」与「AI 对话零财务脱敏铁律」，固化 5 大标准角色与主按钮名称，增强短缩写词（`D3/BD/BU/CBB/DCN`）及同义词召回，要求 AI 回答词语解释与功能作用时必须先查词典并按「入口位置 + 含义作用 + 规则阈值 + 可见权限」结构化作答。
  - 同步在《总览与通用入门手册》《PM 操作手册》及《系统标准口径与核心逻辑表》中新增全站高频术语与字段速查词典，让全体用户与 AI 助手共享同一套权威口径。
- **工程师 CSV 导入标签原子性与带括号标签组名修复**：
  - 修复工程师导入行校验失败（如缺少工号）时仍提前创建新标签与新标签组的问题，确保仅在整行校验及权限通过后才写入标签库。
  - 修复系统自带模板中带括号的标签组（如 `设备技能（海外）`）导入时被误截断为 `设备技能` 的问题，仅精准剥离末尾模板提示后缀，完整保留组名括号及筛选归属。
- **全量审查 6 项问题修复与系统加固**：
  - 修复 AI 主计划诊断工具 `inspect_master_plan_bottleneck` 读取错位字段问题，改为调用 `buildDemandSupplyPlan` 真实供需口径并剔除财务成本字段；修复 `inspect_engineer` 多账号翻倍与 `LIMIT 60` 截断失真，改为单行关联与 SQL 下推过滤。
  - 统一 `POST /api/ai-llm/test` 与 `PUT /api/ai-llm/config` 的 SSRF 私网地址拦截与 `redirect: 'error'` 防护，并禁止测试接口跨 Base URL 复用库内已保存密钥。
  - 补齐 `initProd.ts` 与 `seed.ts` 清库脚本中的 5 张新增表（AI 会话、标签库、企微部门缓存），防止重置后串号。
  - 扩展 `backup.ts` 兼容宿主机定时（`cron`）、`pre_deploy`、`pre_restore` 快照展示与 30 天过期清理；清理冗余未跟踪 `docs/word.zip`、同步《项目技术说明手册》至 36 张表 / 51 项测试口径，并微调暂停项目允许减派/撤销与工作台 Core 预警过滤停用人员。
- **全流程边界审查 9 项深度修复（Suite 52）**：
  - **免审直通/代报纠偏闭环**：工时台账为「通过」状态报工单补充 PM/调度/管理员 **「退回重报」** 入口（退回后工程师可撤回重报或改工时再批），并锁定当月月结已确认归档时连管理员亦不可直接退回。
  - **跨周切换与派工联动**：`reportable-dispatches` 严格按周次过滤，前端切换报工日期跨周时自动切换/置空派工单，杜绝旧周残留报错；批量代报弹窗跨周改日期同步重载派工，超余量直通保留超额留痕，月台账展示上限提升至 `2000` 条。
  - **退组/归还收口与跨 PM 仲裁**：成员退组与 Core 借用归还自动驳回名下「待审」报工、仅按「通过」工时收口，并统一「待审/驳回」审批在组与借用校验；跨 PM 超派工冲突时单方 PM 不可「确认放行」，须由调度岗/管理员仲裁。
  - **混派防护与修订同步**：禁止同一派工单混选工作日与周末（防工作日被放大 1.5 倍成本），双休须两天均批才计 `1.5x`；修订 `dueDate`（含缩短与向后延展）同步重算日期与加班倍率，修订 `stageName` 同步关联报工阶段；对齐暂停项目纯减派契约、协调撤销状态字面量、月结已确认归档全接口防篡改锁及报工页手改周次联动。
- **项目立项后批量拉人 / CSV 导入成员 + AI 助手功能边界防幻觉加固（Suite 53）**：
  - 项目详情「项目组成员」页签新增 **「企微树批量拉人」**（`POST /api/projects/:id/members/batch`，企微部门树多选勾选、自动匹配未满需求槽位）与 **「CSV 批量导入成员」**（`GET /api/projects/:id/members/import-template` + `POST /api/projects/:id/members/import-csv`），全部严格保留 F01 跨业务 Core 借用审批、停用人员与非活跃项目拦截；并修复多人需求槽位事务内双重计数与前置失败吞槽位（`P1-S53-1`）、中文自定义项目编号下载模板 500 崩溃（`P1-S53-2`）及 CSV 表头关键词优先级与工号/姓名错位防呆（`P2-S53-1`）。
  - 在 `extract_system_knowledge.ts` 自动提取全量 API 路由能力并新增 8 大模块结构化「功能支持边界清单（`capabilityBoundaries`）」，同步强化 `aiTools.ts` 检索与 `aiAssistant.ts` 零幻觉提示词，杜绝 AI 助手编造不存在的按钮或批量导入能力。
- **全链路「异常与拦截日志」排查系统（Suite 54）**：
  - 新增 `error_event_logs` 数据表与全局零遗漏捕获中间件（[errorLogger.ts](file:///C:/Users/w/Desktop/Dispatch%20System/server/errorLogger.ts)），自动留痕全站所有 API 业务拦截（400）、批量部分拦截（200 含 `failed`/`errors`）、认证失败（401）、权限拒绝（403）、资源不存在（404）与系统异常（5xx），并对密码/密钥/Token 自动脱敏为 `[REDACTED]`。
  - 在「RBAC 与系统配置」新增 **「异常与拦截日志」** 页签（近 24h 4 项汇总卡、多维筛选、展开脱敏请求参数与一键复制排查信息、CSV 导出与历史清理），严格仅限 `admin` 访问。
- **正式环境业务线整合与生产发布**：
  - 梳理并合并线上业务线字典：删除 `Mylar`、`叠片组`，统一新增并切换为 **`BD1研发`**，同步更新关联 9 名 `CORE` 工程师与在建项目 `PD-MYLAR01` 归属（变更前已留存热备 `pre_bizline_change_20261222_141010.sqlite`），并完成正式环境发布与公网健康核验。

---

## 2026-12-21

- **全站悬浮 Agentic「AI 智能助手」（真正懂系统、能实时查库排障）**：
  - 全站右下角新增 **「AI 助手」** 悬浮入口与流式对话抽屉，支持多轮连续追问与个人历史会话留痕。
  - 内置 **7 大严格按角色 RBAC 鉴权的只读诊断工具**（查本人派工额度、项目归档阻塞、工程师状态/Core 借用、待审待办、主计划瓶颈、规则/手册检索、系统健康），结合 `docs:sync` 自动从源码提取的 `system-knowledge.json`，精准定位业务卡点并附带手册与菜单直达按钮。
  - 复用后台「AI 大模型配置」（新增「测试连通性」与「全员提问记录洞察」面板），未配置 Key 或超时自动降级为本地智能诊断；发往外部大模型的数据严格零财务脱敏（绝不发送单价、成本、盈亏、手机号与密钥）。
- **全账号内置「帮助与手册」在线查阅与导出中心**：
  - 左侧主导航新增 **「帮助与手册」** 菜单，按登录角色（工程师/PM/调度岗/HR/管理员）严格隔离可见手册范围，默认自动打开本角色推荐手册。
  - 支持左树目录分组浏览、全文关键词检索与上下文摘录高亮、右侧吸顶章节大纲定位、文内跨手册链接跳转，以及 **单篇导出 Word（`.docx`）**、**按当前角色实时打包导出 `.zip`** 与 **在线打印 / 另存 PDF**。
- **文档随功能部署同步更新机制**：
  - 建立 `manuals-catalog.json` + `docs:sync` / `docs:check` 哈希一致性门禁 + `deploy_prod.ps1` 一键发布流水线，确保后续每次修改并部署新功能时，全套操作手册、Word 文件与容器内在线内容自动保持一致。
  - 更新日志切换为按日（`YYYY-MM-DD`）汇总格式，同一天内的多次变更统一归并至当日日期标题下。
- **全套 13 份操作手册全面审校刷新**：统一全套手册的公网 HTTPS 访问地址、8 位强密码策略与弱口令提醒、职级术语、双目录灾备规范与最新界面操作说明。

---

## 2026-12-18

- **生产环境安全与双目录灾备加固**：
  - 数据库热备与恢复增加 `PRAGMA integrity_check` 只读完整性校验；宿主机每日 2 次自动备份至主目录（留存 30 天）与独立二级异目录（留存 60 天 + 月度归档 365 天），同步生成 `.sha256` 校验与安全配置包。
  - 容器端口收紧至 `127.0.0.1:3080`（仅经 Nginx HTTPS 接入），启用资源配额、日志轮转、防提权与每 10 分钟健康自愈巡检；Nginx 配置登录/API 限流与安全响应头。
  - 强密码策略升级（至少 8 位且含字母与数字），默认弱口令账号登录后顶部自动弹出修改提醒。
- **档案标签体系与界面体验升级**：
  - 工程师工号改为强制必填，新建默认「在岗 · 待派中」，全系统「经验等级」统一更名为「职级」，按「职级 × 等级工价」统一核定个人标准单价。
  - 新增零默认两级「标签组 → 标签名称」库，导入模板自动按标签组生成 `标签-<组名>` 分列（自动跳过示例行、兼容 Excel 日期格式）。
  - 资源档案页升级为双带卡片并新增独立「标签」栏与标签筛选；恢复企微部门树正常宽度，主左侧导航栏支持一键收起变窄；工作台总览优化四段工时与完成率卡片布局。
- **企微深度绑定与角色规范**：
  - 资源档案与选人弹窗全面接入企微组织树与姓名/工号搜索；新建/导入工程师默认以工号为登录账号并自动绑定企微；全系统「项目经理 / 主管」更名为「PM」；新增管理员专属「安全物理删除」按钮。

---

## 2026-12-17

- **主计划阶段一（供需看板与周末加班）**：新增按工作日按周摊分的需求趋势与缺口看板（周/月切换、标准工时/人头双轴）、四大系列与 5 类关键岗位统计、紧张周（缺口 >15%）周末加班自动测算及 HR 未来供给维护。
- **主计划阶段二/三（AI 平衡与拖拽模拟）**：支持一键生成平衡建议与甘特时间轴直接拖拽模拟（人工拖拽不限周期），实时校验五大硬约束，支持多方案草稿比选、逐项确认回写、项目暂停/恢复/终止模拟与不可篡改调整单留痕。
- **立项多维定位与终审加固**：项目立项新增「客户、部门、产品、业务线、BD、BU」6 维归属检索；统一派工/报工/预算成本按标准单价核算；锁定月结防覆盖、归档自动收口派工并补齐全流程权限与稳定性防线。
- **文档与模板完善**：支持自由新增/重命名/删除自定义阶段模板分类，补齐《项目技术说明手册》及五大角色详细操作手册。

---

## 2026-12-16

- **售前项目闭环管理**：立项支持切换「正式项目 / 售前项目（`PRE-` 编号）」，售前阶段可正常组队、派工、报工并计入主计划与月结，成单后支持一键「转为正式项目」且 100% 保留成员与历史工时；项目列表、进度泳道看板、总览、主计划与报表全面支持按正式/售前筛选并带 `[售前]` 标识。
- **阶段预算直接填报与标准单价核算**：立项与阶段预算调整支持直接填写预计工时与成本（自动反算占比），派工时实时比对阶段预算结余；统一按「等级工价 ÷ 目标利用率」核算标准单价并隐藏工程师视角的基准工价。
- **企业微信协同集成**：支持企微工作台免登、PC 扫码登录、限定部门通讯录树状同步及差异预览一键批量建档，接入报工审批、派工下发、Core 借用与定时催办消息卡片。
- **全新登录页**：上线「智造实景全息」品牌登录界面，兼容桌面与移动端。

---

## 2026-12-15

- **全站移动端响应式适配**：手机端新增角色化底部 5 键快捷栏、报工卡片视图、单列响应式布局与首屏登录优化。
- **岗位模板扁平化与 4 档职级升级**：岗位模板简化为项目全周期「岗位 × 职级 × 人数 × 人均工时」，选人进组新增岗位需求到位与高配/低配/超编实时对照；全系统职级规范升级为「助理工程师 / 工程师 / 高级工程师 / 资深工程师」，旧库数据自动无损迁移。
- **每周非项目预留免审额度**：培训、内部支持、待派闲置共用自然周免审额度，超出自动送审并标明原因；报工工时强制按正整数小时填报，归档前硬拦截未审报工。
- **自动热备与生产切换**：上线每日 02:30 SQLite 自动热备（30 天留存）、管理员备份下载页签及灾备恢复脚本；完成本机测试环境与生产纯净库分离，开放池升级三态认领与各角色精细权限视图。

---

## 2026-12-11

- **权限与口径全面加固**：支持立项指定与移交 PM，账号停用/改密即时撤销旧令牌，统一北京时间（UTC+8）日期计算，严守历史已锁定月份与终态单据防篡改。
- **效率与交互升级**：全站弹窗美化、高频列表检索分页、待审报工撤回、月结绩效评分制与周次规范化迁移全面落地。
- **钉钉考勤核对面板**：支持 CSV 导入与 API 同步，自动识别超报、漏报、请假冲突、加班不一致 4 类异常，并可一键同步写入月度考勤快照。
- **审批流简化与实操改造**：合理工时免审直通、异常多报/周末加班由 PM 一审、批量代报直通；新增自由选日期多人批量派工、自定义阶段、业务线字典、模板库自由增删改及工程师 CSV 导入。
- **容器化上线**：完成 Docker 容器化构建、Nginx 反向代理模板与初始化纯净库脚本上线。

---

## 2026-12-10

- **核心业务闭环**：完成 RBAC 权限、工程师档案、项目立项与开放认领池、Core 跨业务先批后入、周派工防超额协调、工时填报审批、考勤月结与维保质量统计全流程上线。
- **可视化看板**：上线项目进度泳道看板、工程师绩效排行、人力资源主计划（周/月双视角与全年趋势图）及 18 项核心规则校验（F01–F18）。
