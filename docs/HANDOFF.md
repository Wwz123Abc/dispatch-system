# 工程师资源调度与工时绩效结算系统（`v2.6.3`）— 开发交接文档（`docs/HANDOFF.md`）

> **交接基准**：Git `main` 分支（已推进至 2026-12-31 `Suite 70`，含第 3 轮全仓深度审查 20 项修复与全 5 角色浏览器冒烟）。  
> **文档日期**：2026-12-31 · **正式访问入口**：`https://dispatch.colibri.com.cn:15081` · **正式服务器**：`172.16.9.62:/opt/dispatch-system`（容器 `ers-dispatch-system`）

---

## 一、 项目目标与当前架构

### 1.1 项目目标
面向企业内部研发工程团队的资源管控、工时核算与绩效结算全链路平台，覆盖：
- **五大严格 RBAC 角色**：系统管理员（`admin`）、资源调度岗（`dispatcher`）、项目经理（`pm`）、HR（`hr`）、工程师（`engineer`），支持 **PM/调度/HR 兼工程师** 绑定个人工程师档案。
- **核心业务闭环**：资源建档与企微同步开户 → 售前（`PRE-`）/正式项目立项与阶段链管控 → 跨业务 `CORE` 借用四重拦截与 `FLOAT` 开放池认领 → 人力资源主计划（周/月双视角 + AI 自动平衡模拟与回写） → 周派工与超派工 5 态协调 → 周末加班申请与 1.5x 倍率联动 → 每日（`1~24h`）/每周（`1~84h`）报工与跨月锁月防线 → 钉钉考勤逐日核对与月末锁月 → 月度盈亏/利用率/绩效等级结算 → 四段差异报表、全链路异常拦截日志、SQLite 自动热备与内置 Agentic AI 智能助手。

### 1.2 技术栈
- **前端**：React 19.1 + TypeScript 5.8 + Vite 6.3 + **Tailwind CSS v4**（`@tailwindcss/vite` `4.1.7`）+ `lucide-react`
- **后端**：Express 5.1 + Node.js 22+ 原生 `node:sqlite`（`DatabaseSync`，WAL 模式，共 37 张业务/审计/配置表）+ `tsx`
- **文档与知识工程**：`scripts/extract_system_knowledge.ts`（提取菜单、规则、词典、报错码到 `docs/system-knowledge.json`）+ Python `scripts/export_docs_to_docx.py`（生成 14 份 Word `.docx`、`docs/操作手册.zip` 与 `docs/manuals-manifest.json`）
- **部署架构**：Docker（`Dockerfile` + `docker-compose.yml`，宿主机持久化卷 `./data:/app/data`）+ Nginx TLS 反向代理（`scripts/nginx-dispatch-prod.conf.template`）

### 1.3 核心目录与模块职责

#### 后端 `server/`
| 文件路径 | 核心职责 / 关键符号 |
| :--- | :--- |
| `server/index.ts` | Express 5 入口、`createApp()`、静态资源与安全头（`Cache-Control: no-store`、`X-Frame-Options: DENY`）、`/api/health`、`/api/system/info`、后台定时调度器 |
| `server/db.ts` | `initSchema()`（37 张表建表、索引与幂等迁移）、`backfillZeroStageCosts()`（阶段预估成本回填）、`writeAuditLog()` |
| `server/seed.ts` | `seedDatabase(forceReset)` 演示数据初始化（仅 `ERS_AUTO_SEED=true` 或手动执行时运行），末尾调用 `backfillZeroStageCosts(db)` |
| `server/initProd.ts` | 生产库纯净初始化（`npm run init:prod`），清演示数据仅保留基础配置与 1 个管理员 |
| `server/auth.ts` | HS256 JWT 签发与校验（`TOKEN_TTL_SECONDS = 43200` 即 **12 小时**）、`hashPassword`（scrypt）、`requireAuth`（实时回查 `is_active` 与 `token_version`）、`requireRoles` |
| `server/helpers.ts` | ISO 周次/工作日工具（`dateToWeekCode`、`getIsoWeekDays`）、安全参数/月份/CSV/JSON 共享解析（`parseSafeInt`、`parseOptionalPositiveInt`、`isValidMonthCode`、`parseCsvRow`、`splitCsvRecords`、`getTimesheetAffectedMonths`）、`getEngineerWeeklyQuotaSummary`、`syncEngineerWeekOverDispatchStatus` |
| `server/dispatchLifecycle.ts` | 派工自动收口/撤销、待审自动驳回、项目终止资源清理与提交后超派工同步单一真源（`settleOrRevokeDispatchesInTx`、`terminateProjectResourcesInTx`、`syncAffectedEngineerWeeks`、`syncAutoSettledDispatchHours`） |
| `server/backup.ts` | `VACUUM INTO` 一致性热备、每日 `02:30` 自动备份与 30 天过期清理（`pruneExpiredBackups`） |
| `server/errorLogger.ts` | 全链路 4xx/5xx 与部分拦截事件自动捕获、敏感字段（密码/密钥/Token）脱敏写入 `error_event_logs` |
| `server/wecom.ts` | 企业微信 OAuth 回调（支持 `ERS_WECOM_MOCK_CODE_PREFIX`）、组织架构树缓存、消息卡片推送、`runWecomRemindersTick`（周五 16:00 催报 + 月底 10:00 催审） |
| `server/masterPlan.ts` / `masterPlanDemand.ts` / `masterPlanBalance.ts` | 人力资源主计划引擎：需求切片（`buildMasterPlanDemand`）、24 周/12 月供需测算（`buildMasterResourcePlan`）、AI 自动平衡建议与约束保护（`adviseMasterPlanBalance`） |
| `server/aiAssistant.ts` / `aiTools.ts` | 内置 Agentic AI 智能助手（支持 OpenAI 兼容大模型 + 本地知识降级、SSRF 防护、会话隔离、只读查库工具 `inspect_project` / `inspect_engineer` / `inspect_pending_approvals` 等） |
| `server/zipBuilder.ts` | 零依赖流式 `.zip` 构建器（用于在线打包导出全套手册 Word） |
| `server/verify.ts` | **70 项**全流程自动化 E2E 回归测试套件（`npm run test:e2e`，强制禁止直连默认生产库） |
| `server/smokeBrowser.ts` | 零依赖无头浏览器 CDP 全 5 角色前端主流程冒烟测试套件（`npm run test:smoke`，强制使用隔离临时库） |
| `scripts/predeploy_audit.ts` | 发布前 Diff 自动化硬不变量审查门禁（`npm run audit:diff`，检测正式库污染、高风险函数重复、`operatorRole` 透传、安全参数解析与 XSS） |
| `server/routes/authAndMaster.ts` | 登录（10 次失败锁 5 分钟 `429`）、改密、用户 RBAC、工程师档案/导入/画像、基准工价、模板库、业务线、阶段模板、审计/异常日志、热备 |
| `server/routes/projectsAndDispatch.ts` | 项目/售前/转正/中止/重启/归档、成员批量与 CSV 导入、开放池与认领、Core 借用审批与归还、周额度与周末加班、周派工与 5 态协调、主计划模拟/草稿/正式回写、AI 配置 |
| `server/routes/timesheetsAndSettlement.ts` | 每日/每周报工、批量代报、一审/驳回/改工时/退回重报、考勤 CSV 导入/锁月/管理员解锁更正版、月结重算/确认/撤销、维保与质量、四段差异与异常报表 |
| `server/routes/dingtalk.ts` | 钉钉开放平台配置、CSV 导入、逐日/按周核对 4 类异常、核实标记、`sync-to-snapshots` 一键同步快照 |
| `server/routes/wecom.ts` | 企微配置、免登/扫码 URL 与回调、部门通讯录同步与预览导入、消息推送日志 |
| `server/routes/manuals.ts` / `aiAssistant.ts` | 内置 14 份操作手册在线预览/Word/ZIP 导出、AI 助手对话/连通性测试/管理日志 |

#### 前端 `src/`
- `src/shared/domain.ts`：前后端共享枚举、职级工价与利用率配置（`DEFAULT_LEVEL_CONFIG`、`calcStandardRate`）、阶段链（`STAGE_CHAINS`）、岗位清单（`JOB_ROLES`）
- `src/api.ts`、`src/App.tsx`：请求封装、全局吸顶侧边栏（`lg:sticky lg:top-0 lg:h-screen`）、移动端底部导航、弱口令提醒与改密弹窗
- **12 个页面（`src/pages/`）**：`LoginPage.tsx`、`DashboardPage.tsx`、`EngineersPage.tsx`、`ProjectsPage.tsx`、`MasterPlanPage.tsx`、`DispatchPage.tsx`、`TimesheetsPage.tsx`、`MaintenanceQualityPage.tsx`、`SettlementPage.tsx`、`ReportsPage.tsx`、`AdminSettingsPage.tsx`、`ManualsPage.tsx`
- **10 个组件（`src/components/`）**：`ActionDialog.tsx`、`AiAssistantWidget.tsx`、`DingtalkReconcilePanel.tsx`、`EngineerDeptTreeSidebar.tsx`、`EngineerTreePicker.tsx`、`ErrorBoundary.tsx`、`MarkdownViewer.tsx`、`MasterPlanGanttSim.tsx`、`WecomDeptTreePicker.tsx`、`WecomPendingImportTable.tsx`

---

## 二、 已确定的关键决策与约定

### 2.1 业务与架构决策（含选型原因）
1. **严格跨 PM 隔离 + 零财务脱敏铁律**（`server/routes/projectsAndDispatch.ts`）
   - `pm` 在「项目与项目组」仅能查看本人负责（`pm_user_id === user.userId`）、本人当前在组（`member_status = '在组'`）或进行中开放池项目；他人私有项目返回 `403`，非本人项目剥离 `baseline_quote`、`cbb_ratio` 等全部财务字段；禁止 PM 立项指定他人 PM 或冒名认领。
   - **原因**：防止不同 PM 之间横向窥探合同报价、CBB 占比与人工成本。
2. **全链路横向防自审 (`role !== 'admin'`)**
   - 绑定工程师档案的 `pm` / `dispatcher` / `hr` 严禁自批自核本人相关单据（本人待审报工、周末加班、非项目报工、跨业务借用、超派工「确认放行」、开放池认领、钉钉异常核实、月结绩效定级、维保/质量记录修改均返回 `403`，转交其他同权人或管理员处理）。PM 本人正常合规报工仍保留免审直通。
   - **原因**：企业高频存在“PM/调度/HR 兼项目工程师”角色，必须阻断既当运动员又当裁判员的合规漏洞。
3. **PM 兼工程师标准建档防双号**（`Suites 60–61`）
   - 统一保留原工号与企微绑定，提供三种正规入口：① 管理员新增工程师勾选「一步创建为 PM 兼工程师」；② 标准两步法（先建档开户，再在 RBAC 中一键「升为 PM」）；③ 企微差异预览导入勾选 `PM + 兼工程师建档`。
4. **报工正整数双周期限额 + 跨月锁月整笔防线**（`Suites 56, 58, 59`）
   - 仅正整数小时：每日报工 `1~24h`（单日 `≤24h`），每周报工 `1~84h`（本周 `≤84h`，不受单日 8h 与周末日期限制，合规即直通）。跨月每周报工覆盖任一已锁月或已确认月结月份时整笔拦截，提示改按未锁定月份具体日期使用「每日报工」。
5. **锁月后允许 HR 补导漏导人员 + 钉钉双侧加班差异标记**（`Suite 66`）
   - `POST /api/attendance-snapshots/import-csv` 与 `POST /api/dingtalk/sync-to-snapshots` 仅跳过已有 `is_settled = 1` 快照或已有 `is_confirmed = 1` 月结的个人，**允许 HR 补导同月尚未建档的漏导人员**（初始 `is_settled = 0`，待再次执行 `settle-month`）。
   - 钉钉核对当双侧加班均 `> 0` 且差值 `> 0.5h` 时，除「超报/漏报」外同步附加「加班不一致」标签。
6. **周五 16:00 企微报工提醒阈值**：确认保留按 `maxReportableHours`（当周可报工时上限，默认 `40h`）触发（`server/wecom.ts:1267`），全套手册已同步对齐。
7. **月结核算口径**：`产出价值 = 加权有效工时（含已批准周末加班 1.5x）× (等级工价 ÷ 目标利用率)`，`人力成本 = 考勤可用工时 × 等级工价`（钉钉同步来源不二次扣减请假）；无考勤快照禁止估算或默认 `168h` 兜底。
8. **AI 大模型配置**：OpenAI 兼容格式已验证服务器可直连 Google Gemini（`https://generativelanguage.googleapis.com/v1beta/openai` + 模型 `gemini-3.5-flash-lite`；注意谷歌已对新用户下线 `gemini-2.5-flash`）。
9. **双份更新日志规范**：`docs/CHANGELOG.md`（详细版）与 `docs/更新日志-YYYY-MM-DD.md`（精炼汇报版，不含“用途说明”提示语）均按日（`## YYYY-MM-DD`）汇总，每次发版同步更新。

### 2.2 已沉淀与建议长期放进 `.agents/rules/` 的规则
目前已存在 2 条工作区规则：[manuals-sync-on-feature-change.md](file:///C:/Users/w/Desktop/Dispatch%20System/.agents/rules/manuals-sync-on-feature-change.md)（功能改动必须同步更新手册、`docs:sync`/`docs:check`、E2E 并随包发布）与 [predeploy-adversarial-review.md](file:///C:/Users/w/Desktop/Dispatch%20System/.agents/rules/predeploy-adversarial-review.md)（发布前 Diff 对抗性审查与 `audit:diff` / `test:smoke` 门禁）。建议后续补充沉淀以下 4 条长期规则：
1. **生产发布节奏与安全门禁**：非重大、不影响系统运行的改动先汇总在本地验证，不零散上线；正式发版必须使用 `scripts/deploy_prod.ps1`（禁止人工直接 `scp` 覆盖服务器 `data/`），且必须保证 `docs:check`、`typecheck`、`build` 与 `test:e2e` 100% 通过。
2. **RBAC 零财务脱敏与全链路防自审铁律**：凡新增/修改审批、核实、定级、闭环接口，必须统一校验 `req.user!.role !== 'admin' && req.user!.engineerId === targetEngineerId` 返回 `403`；工程师接口严禁泄漏他人单价、项目报价与 DCN 成本。
3. **Tailwind CSS v4 与 PowerShell 5.1 编码铁律**：前端样式禁止使用 v3 `!mt-0`（须用 `mt-0!` / `m-0!`），且 `fixed inset-0` 弹窗/抽屉严禁放在 `space-y-*` 容器内；Windows 终端命令禁止使用 `&&`（须用 `; if ($LASTEXITCODE -eq 0) { ... }`）。
4. **隔离测试库防污染铁律**：任何本地脚本、临时调试或浏览器 QA 严禁直连 `data/ers_platform.sqlite`，必须在动态导入 `server/db.ts` 之前设置独立 `$env:ERS_DB_PATH`。

---

## 三、 已完成进度

最近已完成并验证的核心里程碑（`Suites 55–69`）：

| 模块 / 里程碑 | 对应文件 | 验证状态 |
| :--- | :--- | :--- |
| 全栈基线回归（权限、借用、派工、报工、月结、企微、AI 助手、异常日志等 `Suites 1–63`） | `server/*.ts`、`server/routes/*.ts`、`src/**` | **已通过**（`npm run test:e2e`） |
| **人力资源主计划全栈深修与布局重构**（`Suite 64`） | `server/masterPlan*.ts`、`src/pages/MasterPlanPage.tsx`、`src/components/MasterPlanGanttSim.tsx` | **已通过**（`Suite 64` + 浏览器 `1440×900` / `1280×800` 实机视觉复验通过） |
| **项目与项目组全栈深修与严格跨 PM 隔离**（`Suite 65`） | `server/routes/projectsAndDispatch.ts`、`authAndMaster.ts`、`db.ts`、`seed.ts`、`src/pages/ProjectsPage.tsx`、`EngineerTreePicker.tsx`、`ActionDialog.tsx`、`App.tsx` | **已通过**（`Suite 65` + 浏览器实机复验通过，含抽屉 `0px` 底部缝隙与 `PRJ-2026-001` 阶段成本回填 `¥229,394`） |
| **多角色全流程端到端实测与三项口径收口**（`Suite 66`） | `server/routes/timesheetsAndSettlement.ts`、`server/routes/dingtalk.ts`、`server/verify.ts`、`docs/*`、`scripts/extract_system_knowledge.ts`、`README.md` | **已通过**（`npm run test:e2e` **66 / 66** 通过；独立全流程实测 **25 / 25** 步骤、**14 / 14** 硬规则、**20 / 20** 异常场景 100% 通过，`0` 缺陷） |
| **文档同步与生产部署** | 全套 14 份 `.md` + `.docx` + `操作手册.zip` + `system-knowledge.json` | **已通过**（`docs:sync` / `docs:check` 一致 `v2.6.3`；正式环境 `ers-dispatch-system` 健康、`DB integrity=ok`、`https://dispatch.colibri.com.cn:15081/api/health` 200 OK） |
| **登录页文案与双栏视觉排版优化**（`868305b`） | `src/pages/LoginPage.tsx`、`src/pages/LoginPage.css`、`docs/*` | **已通过**（移除 `· 实景驾驶舱`、优化眉标/主副标题层级与双栏间距、三端 `1440×900` / `1280×800` / `390×844` 浏览器实机核验通过、`66 / 66` E2E 通过并已上线） |
| **全栈深度审查 38 项缺陷闭环修复**（`Suite 67`） | `server/*.ts`、`server/routes/*.ts`、`src/**`、`scripts/nginx-dispatch-prod.conf.template`、`docs/*` | **已通过**（修复 22 P1 + 16 P2 问题；`typecheck`、`build`、`docs:sync`/`docs:check` 与 `npm run test:e2e` **67 / 67** 通过） |
| **二轮全栈深度审查 46 项缺陷闭环修复**（`Suite 68`） | `server/*.ts`、`server/routes/*.ts`、`scripts/*`、`src/**`、`docs/*` | **已通过**（修复 5 P0 + 24 P1 + 17 P2 问题及二轮复审补充修复；`typecheck`、`build`、`docs:sync`/`docs:check` 与 `npm run test:e2e` **68 / 68** 通过） |
| **高风险规则单一真源收敛、Diff 审查门禁与前端无头冒烟体系**（`Suite 69`） | `server/dispatchLifecycle.ts`、`server/helpers.ts`、`scripts/predeploy_audit.ts`、`server/smokeBrowser.ts`、`scripts/deploy_prod.ps1`、`.agents/rules/predeploy-adversarial-review.md`、`src/pages/EngineersPage.tsx`、`docs/*` | **已通过**（`docs:sync`/`docs:check`、`typecheck`、`audit:diff`、`build`、`test:smoke` 与 `npm run test:e2e` **69 / 69** 通过） |
| **第 3 轮全仓深度审查 20 项缺陷闭环与全 5 角色浏览器冒烟**（`Suite 70`） | `server/routes/*.ts`、`server/aiTools.ts`、`server/wecom.ts`、`server/backup.ts`、`src/pages/*.tsx`、`src/components/EngineerDeptTreeSidebar.tsx`、`src/api.ts`、`server/verify.ts`、`server/smokeBrowser.ts`、`docs/*` | **已通过**（修复 5 High + 8 Medium + 7 Low 问题，`docs:sync`/`docs:check`、`typecheck`、`audit:diff`、`build`、全 5 角色 `test:smoke` 与 `npm run test:e2e` **70 / 70** 通过） |

**已实测与未在真实外部环境直接实测的边界**：
1. **公网已实测通过项**：公网 HTTPS（`TLS 1.3`，证书 `CN=dispatch.colibri.com.cn` 有效期至 `2027-07-03`）、企微域名校验文件、企微 QR/OAuth 跳转链接、容器内直连企微 `gettoken` / `agent/get` / `department/simplelist`（实时 949 部门）、线上真实企微 OAuth 登录与 `36/36` 条消息卡片推送成功记录、Gemini `gemini-3.5-flash-lite` 连通（`885ms`）、线上 14 次 JWT `401` 过期拦截记录。
2. **未实测项**：钉钉开放平台公网 API（线上 `dingtalk_config` 尚为空，当前仅走 CSV 导入）；主动触发公网连续 10 次登录失败 `429` 锁定与额外发送测试企微卡片（为避免污染生产日志与打扰员工未主动触发）。
3. `DispatchPage.tsx`、`TimesheetsPage.tsx`、`SettlementPage.tsx`、`EngineersPage.tsx`、`ReportsPage.tsx`、`AdminSettingsPage.tsx` 尚未执行与 `MasterPlanPage`/`ProjectsPage` 同等级别的逐像素多分辨率专项布局审查。

---

## 四、 当前进行中 / 未完成

- **当前无任何进行中或阻塞任务，无报错**。
- 本地仓库与 GitHub `origin/main` 及正式环境容器保持同步。
- **生产库实时状态（2026-12-25 SSH 只读核实）**：
  - 业务线 5 条全启用：`新能源锂电产线`、`半导体封装线`、`汽车电子装配`、`消费电子检测`、`BD1研发`（`id=34`）。
  - 系统账号 `25` 人（100% 启用且 100% 绑定企微：`admin` 4、`dispatcher` 1、`hr` 2、`pm` 3、`engineer` 15）；工程师 `18` 人（`9` 名 `CORE` 归属 `BD1研发`、`9` 名 `FLOAT`）；进行中正式项目 `3` 个（`PD-MYLAR01`、`PD-0LFDB01`、`PD-0MWCA20`）；`dispatches = 23` 条，`timesheets / attendance_snapshots / dingtalk_daily_records / monthly_settlements = 0`。
  - 注：Nginx 与 Express 响应头重复问题已在 `Suite 67` 通过 `scripts/nginx-dispatch-prod.conf.template` 中的 `proxy_hide_header` 完成去重；企微实时部门数 `949`，本地缓存 `946`（可按需点一次通讯录同步）。

---

## 五、 踩过的坑与避坑提示

1. **Tailwind CSS v4 `!` 语法与 `space-y-*` 陷阱**
   - `@tailwindcss/vite` v4 要求 `!` 后置（`m-0!` / `mt-0!`），写成 v3 的 `!mt-0` 会直接无效。
   - Tailwind v4 的 `space-y-5` 会给 `:not(:last-child)` 子元素施加 `margin-block-end: 20px`。`ProjectsPage.tsx` 曾把 `fixed inset-0` 抽屉放在 `space-y-5` 内且后面有 `<datalist>` 等元素，导致抽屉底边少 20px 露出底层卡片。**所有 `fixed` 弹窗/抽屉必须放在 `space-y-*` 容器之外（用 `<>...</>` 包裹）并使用 `m-0!`**。
2. **PowerShell 5.1 不支持 `&&`**
   - 终端默认是 Windows PowerShell 5.1，链式命令必须用 `; if ($LASTEXITCODE -eq 0) { ... }`。
3. **`initSchema` 与 `seedDatabase` 的回填执行顺序**
   - `seedDatabase(true)` 会先 `DROP TABLE` 再调用 `initSchema(db)`，此时业务表为空，之后才插入演示数据。因此类似 `backfillZeroStageCosts(db)` 的数据回填函数必须在 `initSchema` 末尾和 `seedDatabase` 末尾**两处都调用**。
4. **环境变量注入时机**
   - 写独立测试脚本时，必须在动态 `import('./server/db.js')` **之前**设置 `process.env.ERS_DB_PATH`、`ERS_BACKUP_DIR`、`ERS_DISABLE_WECOM_SCHEDULER='1'`，否则 `db.ts` 顶层模块加载时会直接打开默认库。
5. **SQLite 测试数据清理外键顺序**
   - 手工清理测试库数据时，须先删 `monthly_settlements` 再删 `attendance_snapshots`，先删 `project_members` 再删 `borrow_requests`，否则触发 `FOREIGN KEY constraint failed`。
6. **2026 年 ISO 日历跨月周**
   - `2026-W50`（`12-07~12-13`）与 `2026-W51`（`12-14~12-20`）均完整落在 12 月，不跨月；12 月前后的真实跨月周为 `2026-W49` 和 `2026-W53`。
7. **Google Gemini API 模型下线**
   - 正式环境实测直连 `https://generativelanguage.googleapis.com/v1beta/openai` 延迟约 `113ms`（可用），但谷歌已对新用户下线 `gemini-2.5-flash`（返回 HTTP 404），需填写 `gemini-3.5-flash-lite`（不带 `models/` 前缀）。
8. **生产部署与跨天日志文件名**
   - 严禁手动覆盖服务器 `/opt/dispatch-system/data/`；跨天后首次运行 `npm run test:e2e`（`Test 50d-2`）会校验 `docs/更新日志-<北京时间当天>.md` 与 `manuals-manifest.json` 一致，发版前务必运行 `npm run docs:sync`。

---

## 六、 常用命令（均在 `C:\Users\w\Desktop\Dispatch System` 下执行）

```powershell
# 1. 本地前后端热重载开发（默认连接 data/ers_platform.sqlite）
npm run dev

# 2. 启动独立临时演示库（不污染 data/ers_platform.sqlite，demo 账号密码 Erp@2026）
$env:ERS_DB_PATH="$env:TEMP\ers_demo.sqlite"; $env:ERS_AUTO_SEED="true"; $env:ERS_DEMO_MODE="true"; $env:HOST="127.0.0.1"; $env:PORT="3098"; npx tsx server/index.ts

# 3. 同步 14 份 Word 手册、ZIP、清单与 AI 知识库，并校验一致性
npm run docs:sync; if ($LASTEXITCODE -eq 0) { npm run docs:check }

# 4. 类型检查、Diff 审查、生产构建、70 项 E2E 与全 5 角色前端浏览器冒烟测试
npm run typecheck; if ($LASTEXITCODE -eq 0) { npm run audit:diff }; if ($LASTEXITCODE -eq 0) { npm run build }; if ($LASTEXITCODE -eq 0) { npm run test:e2e }; if ($LASTEXITCODE -eq 0) { npm run test:smoke }

# 5. 一键正式环境部署（含文档同步、Diff审查、70项E2E、前端冒烟、远程SQLite热备、Docker重建与HTTPS校验）
powershell -ExecutionPolicy Bypass -File .\scripts\deploy_prod.ps1

# 6. 正式环境公网健康检查
curl.exe -sf https://dispatch.colibri.com.cn:15081/api/health
```

---

## 七、 下一步计划（按优先级）

1. **P1 — 其余核心页面逐页深度复查（逻辑 + UI 排版 + 浏览器实机）**：参照 `MasterPlanPage.tsx` 与 `ProjectsPage.tsx` 的全栈审查标准，依次复查 `DispatchPage.tsx`（周派工与借用审批）、`TimesheetsPage.tsx`（工时报工与审核）、`SettlementPage.tsx`（考勤与月度结算）、`EngineersPage.tsx`（资源档案与画像）、`ReportsPage.tsx` 与 `AdminSettingsPage.tsx`。
2. **P2 — 沉淀长期 `.agents/rules/` 规范**：将本交接文档 2.2 节中建议的 4 条长期约束（发布门禁、防自审与零财务脱敏、Tailwind v4 + PowerShell 5.1、孤立测试库规范）整理写入 `.agents/rules/`。
3. **P3 — 线上运行巡检与 AI 助手持续调优**：定期通过「RBAC 与系统配置 → 异常与拦截日志」(`GET /api/error-logs`) 与 AI 问答日志 (`GET /api/ai-assistant/admin/logs`) 排查高频拦截原因并优化交互提示。
