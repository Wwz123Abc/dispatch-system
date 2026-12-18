# 工程师资源调度与工时绩效结算系统 — 更新日志（CHANGELOG）

> **维护约定**：后续每次系统功能新增、业务规则调整、数据库结构变更或缺陷修复完成后，**必须同步在本日志顶部追加一条更新记录**，精确标明 **更新时间（YYYY-MM-DD HH:mm）** 与 **修改内容明细**。

---

## `v2.6.3` 工程师工号必填、零默认标签组库、动态分列模板与总览布局优化 — 2026-12-18 15:18

- **工程师建档规则与零默认「标签组 → 标签名称」两级标签库**：
  - 工程师工号改为强制必填（含手工建档与 CSV 批量导入）；新建档案移除「当前状态」选择，入库默认「在岗 · 待派中」（仅编辑既有工程师时支持切换出差/休假）；全系统「经验等级」统一更名为「职级」。
  - 新增 `engineer_tag_groups` 与 `engineer_tags` 两级标签库（**零默认预置数据**），HR 与管理角色可在「标签库管理」自由建组、在组下添加标签名称、跨组迁移、改名级联同步工程师档案，并在用防误删。
- **方案 B 动态标签分列导入模板与解析优化**：
  - `GET /api/engineers/import-template` 自动按已建「标签组」生成 `标签-<组名>` 独立列（未建组时自动回退为单列 `标签`），消除表头英文逗号、移除冗余状态列、`EXAMPLE-*` 示例行导入自动跳过、兼容 Excel 斜杠/中文日期格式及中文资源类型，并支持在 Excel 中直接新增 `标签-新组名` 列批量建组。
- **运营管控总览布局优化**：核心 KPI 栅格按角色盈亏权限自适应 3/4 列，将统计范围筛选、四段工时对比与报工完成率整合为一体化双栏卡片并补齐空态提示。
- **专题使用说明与全量回归**：新增《工程师标签库与模板导入操作说明》并同步导出全套 Word/ZIP；自动化 E2E 回归测试 **49 项** 100% 通过。

---

## `v2.6.3` 正式上线启动、全量审查闭环与企微/HR 建档深度优化 — 2026-12-18 11:30

- **全量审查 8 项安全与业务修复闭环**：
  - 加固 `PUT /api/engineers/:id` 与 `syncWecomOrgTreeCache`：限制 HR 仅可联动停用工程师绑定账号，禁止自锁与停用最后活跃管理员并立即失效旧 JWT；企微组织树刷新默认只更新缓存，不再静默自动绑定系统账号且严格排除管理员账号。
  - 完善代理可信网段（`trust proxy` 支持 Docker 网桥与 `ERS_TRUST_PROXY`），保障容器反代场景下真实客户端 IP 限流准确生效。
  - 修复售前转正「已完成」阶段稀释正式阶段预算及删除阶段未同步更新项目总预算的问题；项目单阶段排期补齐前后相邻阶段严格串联不重叠校验。
  - 修复「已到位」需求误阻断周覆盖与阶段跨周平移后周覆盖自动平移；工时报工页切换日期跨月时自动同步台账月份并为审核人合并全库待审工时；资源档案页为已停用员工补充绿色「恢复启用」按钮及职级折算标准单价提示。
- **企微深度绑定、HR 11 列极简导入与安全物理删除**：
  - 资源档案页左侧与立项/项目组选人弹窗全面接入企业微信部门树状架构与姓名/工号检索；新建或导入工程师默认以工号作为登录账号（初始密码默认 `123456`）并自动同步企微部门。
  - 统一按「经验等级 × 等级工价」核定个人标准单价（系统基准变更自动同步更新），HR 导入模板精简为 11 列并移除冗余的个人单价与越界阈值列；新增管理员专属「安全物理删除」按钮（有业务数据自动拦截，无数据彻底清理且不影响企微）。
- **角色命名规范与全量自动化测试升级**：全系统「项目经理 / 主管」统一更名为「PM」，正式服务器清理所有演示模拟项目以纯净状态上线；端到端自动化回归套件扩充至 **48 项** 100% 通过。

---

## `v2.6.3` 状态筛选联动、自定义阶段模板与全套操作/技术手册完善 — 2026-12-17 17:25

- **人员状态筛选更准确**：资源档案的「待派中 / 项目占用中」改为结合在组项目与本周派工实时更新，并在下拉筛选中直接显示人数统计。
- **阶段模板支持自由新增分类**：管理员可在系统设置中随时新增、复制、重命名和删除自定义阶段模板分类，立项和看板自动同步支持。
- **文档与操作手册全面升级**：新增《项目技术说明手册》，并全面补充五大角色（工程师、PM、资源调度岗、HR、系统管理员）逐菜单、逐按钮级的详细操作手册与 Word 导出版本。

---

## `v2.6.3` 正式上线前全栈终审与全面加固 — 2026-12-17 13:45

- **财务与考勤计算口径完全统一**：项目及各阶段派工成本、报工成本与预算成本统一按「标准单价」核算，消除预算与实际对比偏差；钉钉考勤一键同步快照完整保留加班工时；月度结算一经确认归档即自动锁定当月报工与考勤，重算时自动跳过已确认记录防止误覆盖。
- **全流程状态机与权限防线加固**：补充暂停/已终止/已归档项目及已完成阶段的派工、报工、审批与改期拦截；项目归档自动收口未结派工与在组/借用关系；账号停用同步停用工程师档案并移出主计划供给，改名同步更新显示名；收紧无 PM 归属项目、调度立项指定 PM、质量记录成本脱敏及 PM 报表/调整台账隔离。
- **服务器安全与高并发稳定性提升**：启用代理真实 IP 识别以防全员共享限流桶，补齐 SQLite 并发锁等待与优雅停机 WAL 落盘，企业微信回调与跳转全面切换为 HTTPS 默认地址并修复并发刷新竞态。
- **前端防重提交与移动端体验完善**：全应用接入异常边界兜底、请求超时提示与高频按钮防重提交锁；锁定本月考勤快照增加二次确认弹窗；修复弹窗报错被遮挡、移动端抽屉联动及报表导出异常提示。
- **立项排期联动、容量重算与界面细节再完善**：立项阶段预算锁定不再被新增全周期需求覆盖；项目阶段排期严格按顺序校验，清空排期或主计划回写时自动保护「已到位」岗位需求；项目归档、终止与重启同步重算同周跨项目超派工状态，暂停恢复同步刷新阶段停留起点，并修补钉钉考勤导入请假工时计算与派工/账号弹窗布局细节。
- **全项目深度审计闭环加固**：修复页面立项默认带出阶段工时导致后续需求无法自动联动的问题；项目归档自动按实报工时结清并释放未报工差额；解除月结确认与重刷考勤、待审报工间的锁定冲突并支持管理员撤销确认；允许暂停项目释放未执行派工容量；锁定主计划已开工阶段的历史起点并统一派工标准单价、离职过滤、脱敏隔离与按页签懒加载。

---

## 主计划阶段二与阶段三升级（`v2.6.0`–`v2.6.2`）：AI 平衡建议、拖拽模拟、多方案比选与调整单回写 — 2026-12-17 09:50

- **AI 平衡建议与交互式拖拽模拟**：主计划新增「AI 平衡与拖拽模拟」页签，支持一键生成平衡建议（优先调整长周期与标准项目、保护紧急/重要项目），可在甘特时间轴上直接拖拽阶段条或按周微调，实时对比调整前后的供需曲线、峰谷差与超载周数。
- **五大硬约束实时校验**：模拟调整时自动拦截项目总周期超限、阶段顺序颠倒、AI 自动建议单阶段偏移超 14 天（人工拖拽不限）、阶段工时缩水及历史已发生时段改动，且不改动 D3 交付日期。
- **多方案草稿存盘与对比**：支持保存多个模拟调整方案并在页面内对比各方案的超载周数、峰值缺口与预计工时，随时加载或删除草稿。
- **可选大模型解释配置**：系统设置新增「AI 大模型配置」页签（仅管理员可用），支持配置兼容 OpenAI 的接口与模型以生成自然语言平衡说明；未配置或超时时自动切换内置规则引擎生成中文建议。
- **逐项确认回写与调整单台账**：支持管理员与资源调度岗将模拟方案逐项确认并正式回写项目阶段日期（PM 与 HR 仅可查看模拟结果，无权回写），每次回写自动生成不可篡改的计划调整单，可在「计划调整单台账」按项目、来源、结论筛选并同步按当前筛选条件导出 CSV。
- **合规性细节完善**：补充回写后二次拖拽联动、历史派工/报工前后双向保护、全量 5 类关键岗位瓶颈识别、模拟页周末加班参考明细实时刷新以及 AI 建议唯一编号在调整单中的完整留痕。
- **主计划体验与界面升级**：将 9 个页签整合为「主计划核心 / HR 协同 / 排班与预警」三组工作流导航，顶部 KPI 按当前视角自动切换；模拟推演升级为支持直接左右拖动的横向时间轴甘特图（含 D3 红线、调整前虚线幽灵条、热区底色、悬浮趋势详情与待回写标签快捷撤销）。
- **深度代码审查全面加固**：修复部分阶段设日期后后续阶段排期坍缩、全周期需求双倍计入工时、HR 新入职误按 8 小时算产能、跨月增员人头虚高、整周请假误计入周末加班、切换关键岗位覆盖阶段预算、下钻覆盖清空他周设置等 15 项问题，并强化硬约束④/⑤、AI 平衡引擎剪枝性能及双轴比例一致性。
- **主计划人工放开与立项多维定位**：取消主计划人工拖拽与改期的 2 周上限（仅 AI 自动建议保留 2 周上限），支持在主计划直接模拟并回写项目「暂停 / 恢复 / 终止」并记入调整单；项目立项与详情新增「客户、部门、产品、业务线、BD、BU」6 维归属字段，支持项目列表多维筛选检索与资源详情展示。
- **8 项细节与权限边界修复**：考勤导入严格核对表格月份与当前选定月份是否一致，防止误传错月数据覆盖工时与结算；修复主计划连续拖拽与保存草稿报错；统一手工周覆盖在模拟与正式回写时的周次平移结果，并限制手工周覆盖合计不可超过阶段可摊分预算；项目页禁止改动已完成阶段及把阶段结束日排到 D3 之后；切换草稿失败时不再污染当前方案编号且回写时校验草稿一致性；新增全周期岗位需求不再清空已手工保存的阶段工时；工程师退出项目后，项目经理仅可查看及确认其在组月份的考勤与月结，无权查看或确认退组后月份的数据。
- **全栈深度审查与全面加固**：修复主计划极端周覆盖缩减归零、暂停项目恢复后无法顺带移期、阶段微调浮窗被遮挡及弹窗报错不可见等问题；打通项目设置页修改 D3 交付日及 6 维归属自动联想，锁定直接填报阶段预算不被全周期需求覆盖，补齐项目终态/暂停态守卫与批量派工切换周次刷新；收紧钉钉核对、工程师档案、异常看板、审计日志及调度岗批量代报的跨角色与退组权限隔离，修复钉钉加班双倍计数与考勤锁月/重复行校验，并通过 35 项全量自动化回归测试。

---

## 主计划阶段一升级：需求按周摊分看板、四系列与关键岗位、周末加班参考与 HR 未来供给 — 2026-12-17 09:38

- **新增「需求趋势与缺口看板」**：在人力资源主计划中新增按工作日把阶段工时摊分到 ISO 周的趋势图，支持周/月切换、左轴标准工时与右轴折算人头双轴对比、前紧/均布/后紧曲线与手工周覆盖，以及点击柱子下钻查看并微调各项目阶段明细。
- **四系列与关键岗位双标签汇总**：岗位新增「维保调试」，需求统计按机械、电气、软件、其他四大系列汇总（合计 100% 全量），并将机械高工、电气高工、软件高工、系统工程师、项目管理纳入关键岗位独立筛选视图（不重复计数），支持单条需求手工覆盖。
- **周末加班自动测算与 HR 参考表**：正常周按 40h/周测算，缺口率超 +15% 的紧张周自动按周六 48h/周、周日 56h/周阶梯计算所需加班标准工时与建议人次，新增「周末加班参考 (HR)」页签与导出表格。
- **HR 未来供给维护与项目调度标记**：支持 HR/调度/管理员按未来 4 周（按周/人请假、调出、新入职，自动与周额度请假去重）及次月至年底（按月增减员）维护未来产能；项目主单新增「周期标记（长周期/标准/紧急）」与「重要度标记（标准/重要）」。

---

## 新增售前项目流程与看板区分及阶段预算直接填报 — 2026-12-16 19:27

- **新增售前项目流程**：项目立项弹窗顶部支持切换「正式项目立项」与「售前项目登记」，售前项目只需填基础信息并自动生成 `PRE-` 编号，期间可正常拉人进组、周派工、报工并计入月结与人力主计划；确定推进时支持一键「转为正式项目」，补全模板、报价与阶段预算后无缝转正并 100% 保留售前成员与历史工时。
- **全系统看板与列表区分售前与正式**：项目页拆分「正式项目」与「售前项目」页签，进度泳道看板顶部单辟「售前项目专区」；运营管控总览拆分展示正式在研数与售前跟进数；报表分析、人力资源主计划、派工与报工均支持筛选并带 `[售前]` 标识。
- **阶段预算支持直接填报预计工时与成本**：立项与阶段预算调整改为直接填写各阶段预计工时与预计成本，系统实时自动反算占比。
- **细节优化**：项目详情抽屉第 4 个页签更名为「项目设置、移交与验收」，PM 移交入口更直观。

---

## 登录页升级、标准单价口径优化与全系统体验完善 — 2026-12-16 17:08

- **全新「智造实景全息」登录页**：上线新版品牌视觉登录界面，适配电脑端与手机端访问，保留账号密码与企业微信扫码/免登入口。
- **项目预算统一按「标准单价」核算**：系统管理页新增按「等级工价 ÷ 利用率基准」自动换算的「标准单价」预览；项目立项、模板预算与选人比对统一采用标准单价，新增工程师档案时自动同步系统最新等级工价。
- **全系统稳定性与边界体验修复**：优化项目派工与阶段预算比对、考勤与工时审批校验、企业微信通讯录同步与提醒稳定性等日常使用细节，全面提升系统可靠性。

---

## 新增立项阶段节点工时/成本占比与派工阶段实时对比及安全加固 — 2026-12-16 13:52

- **立项支持按阶段分配工时与成本比例**：在立项登记卡片备注上方新增 6/7 阶段工时占比与成本占比配置表（默认预置标准比例，支持跟随、均分与自定义），立项后自动算出每个阶段的计划工时与预算成本，并可在项目阶段页随时调整。
- **派工实时比对阶段预算**：下发周派工时，页面上方实时对比每个阶段的计划工时/预算成本与历史已派工、本次拟派工的工时和成本差异（结余或超支一目了然）。
- **权限安全加固**：收紧企业微信通讯录同步为仅系统管理员可操作，防止停用最后一个活跃管理员；对工程师角色隐藏等级基准工价。

---

## 同步更新企业微信与操作手册文档 — 2026-12-16 13:39

- 更新企业微信使用说明、管理员手册与总览手册，补充树状部门选择、差异预览内一键勾选批量导入新员工的操作步骤与注意事项，并同步重新导出全套 Word 版手册。

---

## 企业微信差异预览支持一键勾选批量导入员工 — 2026-12-16 11:26

- 在企业微信通讯录同步的差异预览中，支持直接勾选待建档同事，批量或逐行设置系统角色、主岗位、经验等级、资源类型（浮动/CORE）及单价，一键完成建档、开通账号并绑定企业微信。

---

## 优化企业微信部门同步界面 — 2026-12-16 11:14

- 将企业微信通讯录同步的部门列表整理为树状层级结构，支持按部门名称或编号快速搜索、展开/收起下级部门、只看已选部门以及一键保存勾选范围。
- 勾选上级部门时自动覆盖下级子部门，并在右侧清晰列出已选部门路径；同步优化下方人员差异预览区的统计与列表排版。

---

## 全套手册与口径文档同步更新 — 2026-12-16 11:08

- 将全套操作手册、标准口径表、全流程演示剧本与运维指南统一升级至当前正式版，补充企业微信扫码/免登、消息卡片提醒、公网访问地址及新版 4 档工程师职级与立项成本估算说明，并重新生成全套 Word 版手册与打包文件。

---

## v2.3.0 文档补充（企业微信集成与使用说明） — 2026-12-16 10:59

**更新类型**：用户手册与运维文档

1. **新增全员与管理员使用说明**：
   - 新增 [09-企业微信集成与使用说明.md](docs/09-企业微信集成与使用说明.md)（并导出 Word 版），涵盖企微工作台免登、PC 浏览器扫码登录、5 类实时推送与 2 类定时提醒说明、UserID 查询与单人/部门通讯录同步步骤、投递日志排查及 FAQ。
2. **同步更新既有手册并重打手册包**：
   - 更新 [00-总览与通用入门手册.md](docs/00-总览与通用入门手册.md) 与 [05-系统管理员操作手册.md](docs/05-系统管理员操作手册.md) 至 `v2.3.0`（公网地址 `http://dispatch.colibri.com.cn:15081`、企微登录入口、4 档位经验等级、扁平化岗位模板及企微集成页签）。
   - 重新导出 `docs/word/*.docx` 并更新 `docs/操作手册.zip`。

---

## v2.3.0（企业微信免登/扫码、消息提醒与通讯录同步） — 2026-12-16 10:25

**更新类型**：企业协同集成

1. **数据库与底层企微客户端**：
   - [db.ts](server/db.ts) 在 `users` 表新增 `wecom_userid` / `wecom_bound_at` 列及唯一索引，并新增 `wecom_config` 与 `wecom_notify_logs` 表。
   - 新增 [wecom.ts](server/wecom.ts) 封装 `access_token` 缓存、授权身份换取、限定部门通讯录只读拉取、文本卡片推送及周五催报工 / 月底 PM 清审定时催办调度器。
2. **免登、扫码登录与动态域名校验**：
   - 新增 [wecom.ts](server/routes/wecom.ts) 与 [index.ts](server/index.ts) 根目录 `WW_verify_*.txt` 动态托管；[App.tsx](src/App.tsx) 支持企微工作台静默免登与消息卡片 `?tab=` 直达，[LoginPage.tsx](src/pages/LoginPage.tsx) 保留默认账号密码登录并在启用企微后展示「企业微信扫码 / 免登」快捷按钮（白名单强管控，未绑定账号拦截至提示页）。
3. **4 类业务消息卡片提醒与管理后台**：
   - [timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts) 与 [projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts) 接入工时待审/审批结果、周派工下发、Core 借用提交/审批非阻塞消息推送。
   - [AdminSettingsPage.tsx](src/pages/AdminSettingsPage.tsx) 与 [authAndMaster.ts](server/routes/authAndMaster.ts) 新增「企业微信集成」页签（凭证配置、连通性测试、部门同步向导与投递日志）及账号列表企微绑定管理。
4. **测试与校验**：
   - 通过 `npx tsc --noEmit`、`npm run build` 及 [verify.ts](server/verify.ts) 全部 28 项 E2E 回归测试。

---

## v2.2.3（经验等级/职级字典全面升级） — 2026-12-16 09:28

**更新类型**：职级体系规范化与旧库无损迁移

1. **全系统升级 4 级经验等级名称**：
   - 将 [domain.ts](src/shared/domain.ts) 中的 `EXP_LEVELS` 与 `DEFAULT_LEVEL_CONFIG` 统一升级为 **`助理工程师 / 工程师 / 高级工程师 / 资深工程师`**（对应原 初级 / 中级 / 高级 / 专家，保留基准工价 `300 / 350 / 400 / 450` 与目标利用率 `90% / 80% / 70% / 60%`）。
   - 同步更新 [EngineersPage.tsx](src/pages/EngineersPage.tsx)、[ProjectsPage.tsx](src/pages/ProjectsPage.tsx)、[AdminSettingsPage.tsx](src/pages/AdminSettingsPage.tsx)、[DispatchPage.tsx](src/pages/DispatchPage.tsx)、[MasterPlanPage.tsx](src/pages/MasterPlanPage.tsx) 及 [seed.ts](server/seed.ts) / [initProd.ts](server/initProd.ts)。
2. **旧库无损自动迁移与向后兼容**：
   - [db.ts](server/db.ts) 启动迁移自动将 `level_benchmarks`、`engineers`、`role_templates`、`projects`、`project_members`、`project_role_demands`、`dispatches` 中的历史旧职级名称无损映射至新名称。
   - [authAndMaster.ts](server/routes/authAndMaster.ts)、[projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts)、[masterPlan.ts](server/masterPlan.ts) 与 [helpers.ts](server/helpers.ts) 接入 `normalizeExpLevel()`，确保新增档案、模板编辑、CSV 批量导入与高级别趋势筛选均兼容新旧名称。
3. **测试与校验**：
   - 通过 `npx tsc --noEmit`、`npm run build` 及 [verify.ts](server/verify.ts) 全部 27 项 E2E 回归测试。

---

## v2.2.2（岗位模板扁平化、立项成本估算与选人进组匹配对照） — 2026-12-16 09:15

**更新类型**：核心业务体验升级

1. **取消按阶段配人力，全面扁平化为项目级配置**：
   - [db.ts](server/db.ts)、[seed.ts](server/seed.ts) 与 [initProd.ts](server/initProd.ts) 将 `role_templates` 统一合并为项目级（`stage_name = '全周期'`，同模板同岗位职级人数取峰值、工时累加），并保持 A/B/C 标准包总工时不变（440h / 360h / 128h）。
   - [AdminSettingsPage.tsx](src/pages/AdminSettingsPage.tsx) 岗位模板库与项目详情「岗位需求」页签同步移除阶段输入框，改为按「岗位 × 职级 × 人数 × 人均工时」配置并实时显示小计工时与基准估算成本，支持在线编辑模板明细行。
2. **项目立项登记支持可视化展开模板、修改明细并自动算成本**：
   - [ProjectsPage.tsx](src/pages/ProjectsPage.tsx) 立项弹窗在选择模板后自动展开可编辑「岗位人力与预算成本配置表」，支持随时增删改岗位、职级、人数与人均工时，联动重算小计工时、基准单价、预计总人力成本及占基准报价比例，并由 [projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts) 直接持久化且自动为主责工程师匹配需求槽位。
3. **选人进组新增岗位需求到位看板与成本差异对照**：
   - [ProjectsPage.tsx](src/pages/ProjectsPage.tsx) 项目详情「项目组成员」页签新增顶部「岗位需求到位与成本对照看板」；「+ 加入项目组」支持关联需求槽位（自动推荐同岗位未满槽位）或标记「计划外/超编增补（可填预估工时）」，提交前实时预警【完全匹配 / 高配 / 低配 / 跨岗 / 超编 / 计划外】及单人/全项目预估成本差异；继续严格对 `engineer` 角色脱敏所有单价与成本金额。
4. **测试与校验**：
   - 通过 `npx tsc --noEmit`、`npm run build` 及 [verify.ts](server/verify.ts) 全部 27 项 E2E 回归测试。

---

## v2.2.1（项目立项卡片精简） — 2026-12-16 08:55

**更新类型**：表单精简优化

1. **移除项目立项登记中的冗余「项目类型」字段**：
   - 在 [ProjectsPage.tsx](src/pages/ProjectsPage.tsx) 项目立项登记卡片中移除「项目类型」下拉框及对应表单状态，减少立项录入项；后端 [projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts) 保留默认值 `'新方案'` 兼容落库，不影响已有项目数据。

---

## v2.2.0（全站手机端响应式适配） — 2026-12-15 11:25

**更新类型**：移动端适配优化（保持桌面端交互不变）

1. **全局视口、安全区与防误缩放**：
   - [index.html](index.html) 启用 `viewport-fit=cover`、`theme-color` 与移动端 WebApp 元信息。
   - [index.css](src/index.css) 增加 `overflow-x: clip` 消除页面级横向溢出，新增小屏（`<640px`）表单控件 `16px` 字号防止 iOS Safari 聚焦自动放大，并补充 `.no-scrollbar` 与 `.pb-safe` 底部安全区工具类。
2. **移动端导航壳层与角色化底部快捷栏**：
   - [App.tsx](src/App.tsx) 手机端顶栏动态显示当前页面标题与账号入口；新增固定底部 5 键快捷导航栏（按 `engineer` / `pm` / `dispatcher` / `hr` / `admin` 角色定制 4 个高频入口 +「更多」抽屉入口）；抽屉开启时锁定背景滚动并支持 `Esc` 关闭，退出登录时自动收起抽屉。
3. **登录页移动端首屏优先**：
   - [LoginPage.tsx](src/pages/LoginPage.tsx) 手机端将登录表单置于首屏上方（`order-1 lg:order-2`），品牌视觉区顺延至下方（`order-2 lg:order-1`），打开即见账号密码输入框，桌面端保持左右分栏不变。
4. **高频「工时报工与审核」移动卡片视图**：
   - [TimesheetsPage.tsx](src/pages/TimesheetsPage.tsx) 在手机端（`<768px`）将「可报工时视图」与「工时报工台账」改为单列卡片：点击可报工时卡片即可一键选中派工单并滚回表单；台账卡片完整支持「改工时 / 通过 / 驳回 / 撤回」等审批与操作按钮。
5. **全站页面、抽屉、弹窗与表格容器加固**：
   - 统一改造 [ProjectsPage.tsx](src/pages/ProjectsPage.tsx)、[DashboardPage.tsx](src/pages/DashboardPage.tsx)、[EngineersPage.tsx](src/pages/EngineersPage.tsx)、[DispatchPage.tsx](src/pages/DispatchPage.tsx)、[SettlementPage.tsx](src/pages/SettlementPage.tsx)、[DingtalkReconcilePanel.tsx](src/components/DingtalkReconcilePanel.tsx)、[MaintenanceQualityPage.tsx](src/pages/MaintenanceQualityPage.tsx)、[MasterPlanPage.tsx](src/pages/MasterPlanPage.tsx)、[ReportsPage.tsx](src/pages/ReportsPage.tsx)、[AdminSettingsPage.tsx](src/pages/AdminSettingsPage.tsx) 与 [ActionDialog.tsx](src/components/ActionDialog.tsx)：多列网格改为 `grid-cols-1 sm:grid-cols-*` 响应式堆叠，页签条支持横向滑动，宽表格统一包入 `overflow-x-auto` 容器，弹窗统一支持 `max-h-[90vh] overflow-y-auto`。
6. **测试与校验**：
   - 通过 `npx tsc --noEmit`、`npm run build`、26 项全量 E2E 回归测试，以及真实浏览器 `390×844` 手机视口全流程巡检（零页面级横向溢出）。

---

## v2.1.5（全套文档同步） — 2026-12-15 10:30

**更新类型**：全面更新系统总览、各岗位操作手册、标准口径与演示/运维文档

1. **理顺编号并补全运维文档**
   - 将原重号的 `07-正式上线切换与灾备恢复操作指南` 规范重编为 [08-正式上线切换与灾备恢复操作指南.md](docs/08-正式上线切换与灾备恢复操作指南.md)，补充本机测试环境一键启动、服务器正式纯净库架构及 `dispatch.colibri.com.cn` 独立 Nginx 隔离接入流程。
2. **全面刷新全员与分岗位操作手册（对齐 `v2.1.5`）**
   - 更新 [00-总览与通用入门手册.md](docs/00-总览与通用入门手册.md)（双环境访问说明、10 菜单完整 RBAC 权限表与全部最新业务口径）。
   - 更新 [01-工程师操作手册.md](docs/01-工程师操作手册.md)（资源档案直接平铺展开、项目页「我所在的项目 / 开放认领池」双页签与三态认领、正整数小时报工、每周非项目预留额度、结算页无排行）。
   - 更新 [02-项目经理与主管操作手册.md](docs/02-项目经理与主管操作手册.md)（PM 新增工程师档案与建 `engineer` 账号、仅看/审本人项目报工、「待我审核」筛选、无全员结算重算权、待审工时禁归档）。
   - 更新 [03-资源调度岗操作手册.md](docs/03-资源调度岗操作手册.md)（建档与 CSV 导入同步建 `engineer` 账号、每周非项目预留额度配置与审批、主计划与多人批量派工）。
   - 更新 [04-HR操作手册.md](docs/04-HR操作手册.md)（新增建档/编辑/CSV 开户、工时报工台账只读视图、锁月前查待审、钉钉单边打卡与重名校验、F10 考勤阈值口径）。
   - 更新 [05-系统管理员操作手册.md](docs/05-系统管理员操作手册.md)（补全 7 个配置页签与「数据库备份」定时自动热备管理、钉钉快照解锁不二次扣减请假）。
   - 更新 [06-系统标准口径与核心逻辑表.md](docs/06-系统标准口径与核心逻辑表.md) 与 [07-从0开始全流程演示脚本.md](docs/07-从0开始全流程演示脚本.md)，批量重新导出全部 Word 版 `.docx` 并更新 `docs/操作手册.zip`。

---

## v2.1.5 — 2026-12-15 10:05

**更新类型**：业务规则闭环修复（项目归档前强制清零待审报工）

1. **归档前待审工时硬拦截（[projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts)）**
   - 新增统一校验 `getProjectPendingTimesheetGuardError`：当项目仍存在 `status = '待审'` 的报工记录时，禁止通过 `PATCH /api/projects/:id`（状态设为 `归档`）或阶段推进接口（推进至含 `归档`/`结项` 的阶段）执行归档，提示待审条数、工时与涉及工程师姓名，要求 PM 先完成审批或驳回后再归档，彻底消除「先归档导致待审工时无法通过且月末无法锁定考勤」的死锁场景。
   - 推进至归档阶段同步将 `is_open_pool` 置为 `0`。

---

## v2.1.4（运维与环境切换） — 2026-12-15 09:56

**更新类型**：测试库迁移至本机 & `172.16.9.62` 正式纯净库切换就绪

1. **本机测试环境一键启动（[启动本机测试环境.bat](启动本机测试环境.bat)）**
   - 从服务器完整迁移原测试库至本地 `data/ers_platform.sqlite`，配置本机独立一键启动脚本（`http://localhost:3080`，环境标签 `本机测试环境`，开启演示快捷登录）。
2. **服务器正式环境纯净初始化与公网 Nginx 模板（[nginx-dispatch-prod.conf.template](scripts/nginx-dispatch-prod.conf.template)）**
   - 服务器 `172.16.9.62:3080` 切换为 `正式运行环境`（`ERS_DEMO_MODE=false`、`ERS_AUTO_SEED=false`），执行 `init:prod` 清空演示数据、重置独立 JWT 密钥并设置强随机管理员密码，同时生成首个正式库基线热备。
   - 新增公网 HTTPS Nginx 反向代理模板并预置至服务器 `/etc/nginx/sites-available/dispatch-prod.template`，待域名与 SSL 证书到位后一键启用。

---

## v2.1.4 — 2026-12-15 09:45

**更新类型**：工时报工台账浏览权限细化、审批文案统一与非工程师建档开户扩展

### 优化与权限调整明细

1. **报工审批文案统一（[TimesheetsPage.tsx](src/pages/TimesheetsPage.tsx)）**
   - 报工台账审批按钮统一为「通过」，并将页内残留「PM 一审」副标题与弹窗提示统一简化为「PM 审批」。
2. **工时报工台账按角色精细化浏览权限（[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)、[App.tsx](src/App.tsx)、[TimesheetsPage.tsx](src/pages/TimesheetsPage.tsx)）**
   - **PM**：`GET /api/timesheets` 严格限制仅返回本人负责项目的报工记录。
   - **HR**：左侧导航开放「工时报工与审核」入口，可只读浏览全员报工台账用于考勤核对与结算复核（隐藏提交表单、批量代报与审批按钮，后端继续严禁 HR 提交/审批）。
   - **调度岗 / 管理员**：可浏览全员全部报工（调度仅审非项目工时，管理员全局兜底）。
   - **工程师**：仅查看本人报工。
3. **非工程师角色开放「新增工程师档案 + 同步新建工程师账号」（[authAndMaster.ts](server/routes/authAndMaster.ts)、[EngineersPage.tsx](src/pages/EngineersPage.tsx)）**
   - `admin`、`dispatcher`、`pm`、`hr` 均可通过单条新增弹窗或 CSV 批量导入创建工程师档案，并勾选同步创建固定为 `engineer` 角色的登录账号（事务原子写入，禁止提权创建高权角色）。
   - **编辑与覆盖边界**：已有工程师档案编辑（`PUT /api/engineers/:id` 与 CSV 更新）开放给 `admin`、`dispatcher`、`hr`；`pm` 仅限新增档案与开户，不可覆盖已有档案。

---

## v2.1.3 — 2026-12-15 09:30

**更新类型**：工程师端体验优化、认领三态闭环与整小时工时强制校验

### 优化与修复明细

1. **「我要认领」按钮三态闭环与工时步长修复（[projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts)、[ProjectsPage.tsx](src/pages/ProjectsPage.tsx)）**
   - `GET /api/projects`（工程师视角）补充返回 `my_member_role`、`my_assigned_job_role` 与最新 `my_claim_status`；提交认领后立即刷新列表，按钮按「已在项目组 / 已申请待审核 / 我要认领」三态精准展示，防止重复点击。
   - 开放池认领弹窗「每周可投入工时」由 `step=4` 调整为整小时 `step=1, min=1`，后端同步校验正整数小时。
2. **填报工时统一按每小时（正整数）计算（[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)、[TimesheetsPage.tsx](src/pages/TimesheetsPage.tsx)、[06-系统标准口径与核心逻辑表.md](docs/06-系统标准口径与核心逻辑表.md)）**
   - 前后端统一要求日常报工、批量代报与更正工时均为 `1 ~ 24h` 正整数小时（`step="1" min="1" max="24"`），拦截小数填报。
3. **工程师端项目、档案与结算页专项优化（[ProjectsPage.tsx](src/pages/ProjectsPage.tsx)、[EngineersPage.tsx](src/pages/EngineersPage.tsx)、[SettlementPage.tsx](src/pages/SettlementPage.tsx)）**
   - **项目与项目组页面**：工程师视图顶部拆分为「我所在的项目」与「开放认领池」两个清晰页签，卡片隐藏已脱敏的成本/预算/CBB 字段，聚焦展示参与角色、派工/报工进度与 D3 交付日；修复成员表中「加入日期 / 状态」列内容顺序写反的问题。
   - **资源档案与画像**：工程师进入页面直接全页平铺展示个人能力画像、核心指标与终身交付履历（免去单行表与抽屉二次点击）。
   - **月度考勤结算**：彻底移除工程师视角的排行排序条与 `#1` 排名徽标，仅保留个人月度绩效结算明细。

---

## v2.1.2 — 2026-12-15 09:20

**更新类型**：上线前运维底座增强（每日自动热备 + 后台备份管理 + 正式切换与灾备指南）

### 新增功能与运维能力

1. **SQLite 每日自动定时热备与过期留存清理（[backup.ts](server/backup.ts)、[index.ts](server/index.ts)、[docker-compose.yml](docker-compose.yml)）**
   - 服务内置每日定时调度器（默认凌晨 `02:30`，可通过 `ERS_BACKUP_ENABLED`、`ERS_BACKUP_HOUR`、`ERS_BACKUP_MINUTE`、`ERS_BACKUP_RETENTION_DAYS` 配置），通过 `PRAGMA wal_checkpoint(TRUNCATE)` + `VACUUM INTO` 生成一致性热备至宿主机持久化目录 `/opt/dispatch-system/data/backups/`，自动清理超过 30 天的过期备份并写入审计日志。
2. **管理员后台备份管理接口与页面（[authAndMaster.ts](server/routes/authAndMaster.ts)、[AdminSettingsPage.tsx](src/pages/AdminSettingsPage.tsx)）**
   - 新增 `GET /api/admin/backups`、`POST /api/admin/backups`、`GET /api/admin/backups/:filename`（仅 `admin` 可访问，严格文件名白名单防路径穿越与审计留痕）。
   - 在「RBAC 与系统配置」新增「数据库备份」页签，展示定时策略、历史备份列表、文件大小与生成时间，支持「立即创建备份」与下载任意历史 `.sqlite` 快照；页面禁止高危覆盖恢复，仅开放服务器命令行安全回滚。
3. **灾备恢复脚本与正式上线切换指南（[restore_backup.sh](scripts/restore_backup.sh)、[07-正式上线切换与灾备恢复操作指南.md](docs/07-正式上线切换与灾备恢复操作指南.md)）**
   - 新增服务器一键安全恢复脚本 `scripts/restore_backup.sh`（校验 SQLite 文件头、自动留存恢复前快照、停容器清 WAL 后覆盖并校验健康检查）。
   - 新增《正式上线切换与灾备恢复操作指南》并同步导出 Word 版，完整覆盖测试库转正式纯净库切换 SOP 与灾备回滚流程。

---

## v2.1.1 — 2026-12-15 09:10

**更新类型**：全量审查复核问题修复（#01–#13）与业务口径/交互完善

### 安全性、数据完整性与权限边界修复

1. **生产默认 fail-closed 启动（#01，[index.ts](server/index.ts)、[docker-compose.yml](docker-compose.yml)）**
   - `demoMode` 改为 `process.env.ERS_DEMO_MODE === 'true'`，空库自动灌入演示数据改为 `process.env.ERS_AUTO_SEED === 'true'` 显式开启；`docker-compose.yml` 设置 `ERS_DEMO_MODE=false`。
2. **归档/已验收项目闭环校验（#03、#10，[projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts)、[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)）**
   - 状态设为「已验收」强制校验必填 `actualAcceptDate`；校验 `cbbMaterialAmount ≤ totalMaterialAmount`；空白 `acceptScore` 存为 `NULL`。
   - 状态设为「归档」自动关闭 `is_open_pool = 0`；「归档」「已终止」项目禁止提交新报工、禁止恢复驳回报工，并从 `reportable-dispatches` 列表中排除。
3. **考勤解锁、月末锁定与月度结算权限（#04、#05、#06，[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)、[SettlementPage.tsx](src/pages/SettlementPage.tsx)）**
   - 钉钉同步来源考勤快照执行管理员 `unlock-rerun` / 另存更正版时，保持净出勤口径不再二次扣减 `leave_hours`。
   - `POST /api/attendance-snapshots/settle-month` 锁定前校验当月在册快照工程师无「待审」报工，存在未审记录时阻断锁定。
   - `POST /api/settlements/calculate` 权限收口至 `admin`、`hr`，前端对 PM 隐藏「重算本月盈亏」按钮。
4. **钉钉对账范围隔离与同步健壮性（#07、#08，[dingtalk.ts](server/routes/dingtalk.ts)）**
   - `GET /api/dingtalk/reconcile` 与 `GET /api/exports/dingtalk-reconcile` 对 PM 按其负责项目关联工程师隔离，与考勤快照视图保持一致。
   - 修复单边打卡伪造 8h 问题（改为 `0h` 并标为 `缺卡待核实`）；部分批次拉取失败改为返回 HTTP `400` 并记录中断原因；CSV 导入未填工号且遇到重名工程师时拒绝该行提示补充工号；规范 `work_date` 与 `monthCode` 首尾空白清理。
5. **主计划匹配确定性与 Core 0% 阈值（#09、#13，[masterPlan.ts](server/masterPlan.ts)、[authAndMaster.ts](server/routes/authAndMaster.ts)、[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)）**
   - `buildMasterResourcePlan` 改为两阶段确定性抵扣：先按 `(job_role, exp_level)` 精确抵扣，再按同 `job_role` 确定性跨等级兜底，彻底消除需求录入顺序对等级缺口的影响。
   - 统一使用 `core_warning_threshold ?? 0.3` 与 `warnThr`，修复 `0%` 阈值被回退成 `30%` 的缺陷。

### 前端交互与文档口径对齐

1. **界面精准提示与角色化体验（#11、#12，[TimesheetsPage.tsx](src/pages/TimesheetsPage.tsx)、[ProjectsPage.tsx](src/pages/ProjectsPage.tsx)、[EngineersPage.tsx](src/pages/EngineersPage.tsx)、[SettlementPage.tsx](src/pages/SettlementPage.tsx)、[MasterPlanPage.tsx](src/pages/MasterPlanPage.tsx)）**
   - 非项目工时提交待审 toast 精准提示「等待资源调度岗 / 管理员审批」；报工台账新增「待我审核 (N)」快捷筛选、待审责任方徽标（`待项目 PM 审核` / `待调度/管理员审核`），并将按钮统一为「通过」。
   - 开放认领池基于 `is_current_member` 隐藏重复认领按钮并显示「已在项目组」；非管理员导入工程师 CSV 隐藏「同步创建账号」并强制禁用 `autoCreateAccount`；工程师在结算页隐藏「绩效排行榜排序」；主计划页补充跨月周归口说明。
2. **标准口径文档同步（[06-系统标准口径与核心逻辑表.md](docs/06-系统标准口径与核心逻辑表.md)）**
   - 同步修正 F10 考勤超报/漏报阈值（总已通过报工 & `< 70% 且缺口 ≥ 24h`）、单级审批口径、跨月周归口规则及 Core 借用日期说明，并重新导出 Word 文档。

---

## v2.1.0 — 2026-12-15 09:00

**更新类型**：每周非项目预留免审额度闭环 + 全项目 P0 安全/逻辑/性能加固

### 新增功能：每周非项目预留免审额度

1. **按自然周统一管控非项目工时免审额度（[db.ts](server/db.ts)、[helpers.ts](server/helpers.ts)、[projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts)、[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)）**
   - 培训、内部支持、待派闲置共用同一套「每周非项目预留免审额度」（归属工作日期所在自然周，支持调度/管理员在周额度界面按人按周自定义，留空按 `周可报上限 - 周推荐项目额度` 自动计算）。
   - 待审与已通过记录均占用额度，驳回/撤回后立即释放；刚好用完仍可免审直通，超出时整笔提交转资源调度岗或管理员审批，并自动生成触发原因「`本周非项目工时累计 X 小时，超出预留 Y 小时`」。
   - 保留单日累计 `> 8h`、周末报工、勾选加班触发审批与单笔/单日累计 `> 24h` 硬拦截；普通提交与批量代报采用同一套判断。
2. **前后端展示联动（[DispatchPage.tsx](src/pages/DispatchPage.tsx)、[TimesheetsPage.tsx](src/pages/TimesheetsPage.tsx)、[domain.ts](src/shared/domain.ts)）**
   - 周额度台账与维护弹窗新增「每周非项目预留免审额度」配置与实时占用/超额展示；报工页面随工作日期自动切换自然周并实时提示剩余免审额度与超额送审预警；审批列表同步展示该周预留、累计与超额明细。

### P0 安全、逻辑与性能加固

1. **非项目工时防串单与审批状态兜底（[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)）**
   - 非项目工时强制忽略 `dispatchId`（置 `NULL`），所有派工已报汇总严格限定 `work_category = '项目有效工时'`；`待审 → 通过` 审批同样拦截 `超派工待协调`、`待确认`、`已撤销` 状态的派工单。
2. **RBAC 越权拦截与工程师全量脱敏（[projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts)、[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)、[authAndMaster.ts](server/routes/authAndMaster.ts)）**
   - `GET /api/dispatches`、`GET /api/timesheets/reportable-dispatches`、`GET /api/dashboard/overview` 与 `stripProjectFinancialFields` 对工程师全面剔除 `unit_rate`、`planned_cost`、`dcn_material_cost`、`dcn_labor_cost`、`quality_total_cost`；未入组工程师不可读取开放池项目成员名单。
   - `PUT /api/weekly-quotas` 与 `POST /api/borrow-requests` 严格校验 PM 项目归属与项目状态；收紧 `GET /api/settlements`、`GET /api/attendance-snapshots`、`GET /api/exports/settlements`、`GET /api/exports/attendance` 对调度岗的访问及 PM 确认他人已锁定月结的权限；限制仅管理员可在 CSV 导入工程师时批量创建账号。
3. **注入防护、事务完整性与 DoS 修复（[helpers.ts](server/helpers.ts)、[projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts)、[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)、[dingtalk.ts](server/routes/dingtalk.ts)）**
   - `GET /api/exports/:type` 严格校验 `monthCode`/`weekCode` 并净化 `Content-Disposition` 文件名；全站 CSV 导出与模板统一使用 `escapeCsvCell` 防公式注入。
   - `countWeekdaysBetween()` 改写为 O(1) 算术计算并校验在岗日期合法性；`approve-overtime` 拦截空申请/0h 加班；`已改派`/`已顺延` 纳入事务并补齐 `is_auto_settled = 1` 与 `job_role` 同步；`terminate` 自动归还已通过的 Core 借用单；前端 `demoMode` 默认改为 `false`（fail-closed）。

---

## v2.0.8 — 2026-12-11 14:50

**更新类型**：旧库迁移顺序与周额度去重合并无损修复

### 修复明细

1. **#01 合并同周重复额度时无损保留请假、自定义在岗工时、待审批加班与备注（[db.ts](server/db.ts)）**
   - 升级 `initSchema()` 中 `weekly_quotas` 大小写重复周次合并逻辑：按 `已批准 > 待批 > 驳回 > 未申请` 优先级（同状态取更大工时）合并周六/周日加班及关联项目，取较大请假工时 `MAX(leave_hours)`，保留非默认 `weekday_hours` 与在岗日期区间，并拼接非重复 `notes`，整个合并过程纳入 `BEGIN / COMMIT / ROLLBACK` 事务。
2. **#02 调整旧库结构迁移顺序，杜绝启动访问尚未添加的列（[db.ts](server/db.ts)）**
   - 将 `initSchema()` 重构为「先执行全部结构迁移（`dispatches.dispatch_dates`/`is_auto_settled`、`users` 角色与 `token_version`、`weekly_quotas.sat_project_id`/`sun_project_id`、`timesheets.approval_trigger_reason`）→ 再执行历史数据规范化与 `weekly_quotas` 去重合并」，同时支持 `initSchema(targetDb)` 传入独立库实例验证，确保任意版本旧库平滑升级启动。

---

## v2.0.7 — 2026-12-11 14:33

**更新类型**：v2.0.6 复审 6 项核心流程与历史数据兼容修复

### 修复明细

1. **#01 修复新增派工（单笔/批量）小写或带空格周次事务一致性（[projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts)）**
   - `insertSingleDispatchInTx()` 返回规范化 `weekCode`；`POST /api/dispatches` 与 `POST /api/dispatches/batch` 将单笔/整批插入与 `syncEngineerWeekOverDispatchStatus()` 同置于 `BEGIN / COMMIT / ROLLBACK` 事务内并使用规范周次，彻底杜绝返回错误却已入库或提交后抛错的问题。
2. **#02 兼容并平滑迁移历史库非标准周次派工容量（[db.ts](server/db.ts)、[helpers.ts](server/helpers.ts)、[projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts)、[masterPlan.ts](server/masterPlan.ts)）**
   - `initSchema()` 启动时自动规范化 `dispatches`/`timesheets`/`weekly_quotas` 历史非标准周次（含去重合并已批准加班状态）与带空格日期；同时 `getEngineerWeeklyQuotaSummary()`、`syncEngineerWeekOverDispatchStatus()`、`GET /api/dispatches`、`recomputeEngineerWeekDispatchOvertime()` 与主计划查询统一使用 `UPPER(TRIM(week_code))` 匹配，确保旧库遗留数据与新数据合并计入周容量。
3. **#03 兼容历史带空格日期进入月度结算、预警与钉钉核对（[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)、[dingtalk.ts](server/routes/dingtalk.ts)）**
   - 月结 `recalculateMonthSettlement()`、异常预警 `buildAnomalies()`、月结 D3/返修/质量统计及钉钉核对查询统一对日期字段使用 `TRIM(...)`，确保历史带空格 `work_date` 报工精准计入月结有效工时。
4. **#04 精确区分自动收口与手动完成派工，防止手动完成单被误撤销（[db.ts](server/db.ts)、[projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts)、[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)）**
   - 为 `dispatches` 表新增 `is_auto_settled` 标记（旧库自动迁移回填），仅项目中止、成员退组与 Core 借用归还自动收口置 `1`，手动完成置 `0`；`syncAutoSettledDispatchHours()` 严格仅对 `is_auto_settled = 1` 的单据联动缩减或撤销。
5. **#05 审批含无效日期的历史待审报工返回 400 业务拦截（[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)）**
   - `POST /api/timesheets/:id/review` 在调用 `dateToWeekCode()` 前先校验 `isValidIsoDate(cleanWorkDate)` 与 `isValidWeekCode(normDispWeek)`，无效历史日期返回清晰 `400` 提示（可通过驳回重填处理），不再触发全局 `500` 异常；审批通过时同步将报工日期/周次规范落库。
6. **#06 更正待审报工工时后自动收口派工与周容量即时联动重算（[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)）**
   - `PATCH /api/timesheets/:id` 拦截将已完结派工单关联的待审报工调增超出当前收口工时；在更正工时、审批通过/驳回及撤回后均调用 `syncAutoSettledDispatchHours()` 联动缩减自动收口派工工时并释放对应周容量。

---

## v2.0.6 — 2026-12-11 14:15

**更新类型**：工作区复审全部 7 项核心边界与体验修复

### 修复明细

1. **#01 & #02 日期与 ISO 周次严格规范化（[helpers.ts](server/helpers.ts)、[projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts)、[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)）**
   - `isValidIsoDate()` / `isValidWeekCode()` 严格拒绝未 trim 或小写周次；入口统一调用 `normalizeIsoDate()` / `normalizeWeekCode()` 规范化为 `YYYY-MM-DD` 与大写 `YYYY-W##` 再校验与入库，消除小写周次拆分周容量、带空格日期漏计月结的问题。
2. **#03 退组/借用归还自动收口单随驳回/撤回联动缩减（[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)）**
   - 新增 `syncAutoSettledDispatchAfterTimesheetDrop()`，在 `POST /timesheets/:id/review`（驳回）和 `DELETE /timesheets/:id`（撤回）后重算关联自动收口派工单的剩余有效工时并同步释放工程师周容量。
3. **#04 审批/恢复报工核验派工人员与周次一致性（[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)）**
   - `POST /timesheets/:id/review` 通过/恢复报工时强制复核 `disp.engineer_id === existing.engineer_id` 及 `disp.week_code === dateToWeekCode(work_date)`，拦截已改派或已顺延派工单恢复旧报工。
4. **#05 保护已完成派工的历史加班倍率（[projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts)）**
   - `recomputeEngineerWeekDispatchOvertime()` 排除 `已完成` 派工单；`PUT /api/weekly-quotas` 仅在加班状态或加班项目变更时触发倍率重算，修改请假/工作日工时不再改写历史倍率。
5. **#06 测试脚本防止清空显式指定的已有非空库（[verify.ts](server/verify.ts)）**
   - 若显式传入 `ERS_DB_PATH` 指向已存在且非空的 SQLite 文件，未设置 `ALLOW_VERIFY_RESET_EXISTING_DB=1` 时自动拦截退出。
6. **#07 终态派工单隐藏不可提交按钮（[DispatchPage.tsx](src/pages/DispatchPage.tsx)）**
   - 派工列表中 `已完成` 与 `已撤销` 单据直接展示「已终态锁定」，不再渲染无法提交的「修订」「协调」按钮。

---

## v2.0.5 — 2026-12-11 14:04

**更新类型**：内网试运行封版加固（8 项终态状态机防护、入参校验与前端错误反馈）

### 修复明细

1. **终态单据与已终止项目状态机防护（[projectsAndDispatch.ts](server/routes/projectsAndDispatch.ts)）**
   - **#01 终态派工防复活**：`PATCH /api/dispatches/:id` 与 `POST /api/dispatches/:id/coordinate` 拦截 `已撤销/已完成` 终态派工单及 `已终止/归档` 所属项目，并校验修订状态枚举。
   - **#02 已终止项目阶段/模板/需求拦截**：`POST /projects/:id/transition-stage`、`apply-template`、`demands` 统一拦截 `已终止` 项目，防止绕过重启流程修改已中止项目。
   - **#04 项目设置全量参数校验**：`PATCH /api/projects/:id` 校验项目状态枚举、`actualAcceptDate` 真实日期、`acceptScore` `[1, 10]` 及非负工时/报价/物料金额。

2. **报工与管理接口加固（[timesheetsAndSettlement.ts](server/routes/timesheetsAndSettlement.ts)、[authAndMaster.ts](server/routes/authAndMaster.ts)）**
   - **#03 报工列表单价脱敏 & 禁止重复审批**：`GET /api/timesheets` 对 `engineer` 角色剔除 `standard_rate` 并校验 `weekCode`；`POST /api/timesheets/:id/review` 拦截对已 `通过` 或已 `驳回` 单据的重复同态审批，避免覆写原审批留痕。
   - **#05 业务线重命名级联同步借用单**：`PATCH /api/business-lines/:id` 同步级联更新 `borrow_requests.from_business`。
   - **#06 账号与模板明细校验**：`POST/PATCH /users` 校验角色枚举与 `engineerId` 存在性（`404`）并捕获数据库约束错误；`POST /templates` 拦截 `standardHeadcount < 1` 或 `standardHours < 0`。
   - **#08 工程师 CSV 导入边界校验**：`POST /engineers/import-csv` 拦截非法入职日期、超出 `[0, 1]` 的预警阈值及非正数标准单价。

3. **前端写操作错误提示补齐（[AdminSettingsPage.tsx](src/pages/AdminSettingsPage.tsx)、[DispatchPage.tsx](src/pages/DispatchPage.tsx)）**
   - **#07**：为模板增删、账号启停、基准保存、业务线启停及周末加班审批补全 `try/catch`，后端拦截时界面明确弹出错误提示。

---

## v2.0.4 — 2026-12-11 13:57

**更新类型**：二次全栈全面审查 12 项缺陷修复（P1 5 项 + P2 7 项，#13 钉钉同步快照加班口径暂保留）

### 修复明细

1. **项目成员、开放池与重启生命周期闭环**
   - **#01 手动退组自动收口/撤销派工 & 恢复入组校验**：`PATCH /api/projects/:id/members/:memberId` 改为事务处理，成员手动退出时自动收口/撤销其在该项目的未完成派工并重算周容量（改用本地日期 `getLocalDateStr()`）；将已退出成员恢复 `在组` 时强制拦截 `已终止/归档` 项目、重复在组及未审批 Core 借用。
   - **#02 开放池认领权限与项目状态校验**：`POST /api/open-pool/:projectId/claim` 补充 `requireRoles`（拦截 HR）、禁止工程师伪造 `engineerId`，并校验项目必须为 `status === '进行中'`。
   - **#08 已终止/归档项目禁加成员 & 重启校验**：`POST /api/projects/:id/members` 拦截已终止/归档项目；`POST /api/projects/:id/restart` 校验新 D3 日期合法性及 `>= plan_start_date`，按 `engineer_id` 去重恢复成员避免重复在组。

2. **钉钉同步、CSV 导入与导出安全**
   - **#03 钉钉 API `hasMore` 全量翻页**：`POST /api/dingtalk/sync` 按 `offset/limit=50` + `hasMore` 循环拉取 7 天窗口全部打卡记录，并按实际工作日期归属 `month_code` 与更新 `should_attend_hours`。
   - **#04 钉钉 CSV 严格校验**：`normalizeWorkDate` 校验真实日历（拦截 `2026-02-30`），导入时拒绝空应出勤/实际出勤单元格及超出 `[0, 24]` 的负数/异常值。
   - **#11 钉钉接口月份校验与 CSV 全量转义**：`reconcile`、`sync-to-snapshots`、`exports/dingtalk-reconcile` 均校验 `YYYY-MM` 格式，导出全列使用 `csvCell` 转义防错列。

3. **维保质量越权、月结、主计划、报表与档案校验**
   - **#05 维保与质量 PM 归属隔离及数值校验**：`POST/PATCH /maintenance-orders` 与 `/quality-records` 校验 PM 仅可操作本人负责项目，校验 `projectId`/`engineerId` 存在性（返回 `404`）、合法日期与非负扣分/金额/工时。
   - **#06 月结评级枚举与月份格式校验**：`PATCH /settlements/:id/confirm` 校验 `grade` 仅允许 `A/B/C/D`，月结与考勤接口统一校验 `YYYY-MM` 格式。
   - **#07 主计划导出与趋势年份校验**：`GET /exports/master-plan`、`GET /exports/dispatches` 校验合法周次（拦截 `2026-W54` 返回 `400`），`GET /master-plan/trend` 校验年份区间 `1970~2100`，`masterPlan.ts` 容错过滤历史异常日期。
   - **#09 工程师全量财务与未入组明细脱敏**：工程师视角隐藏 `baseline_quote`、`cbb_material_amount`、`total_material_amount`、`dcn_material_cost`、`dcn_labor_cost`，浏览未加入的开放池项目详情时不返回成员、维保、质量及流转日志明细。
   - **#10 异常报表周次筛选 & 月结 CSV 补齐列**：`buildAnomaliesData` 按 `weekCode` 过滤 `overDispatched` 并排除 `已顺延` 派工；`GET /exports/settlements` 补全导出 `平均交付偏差(天)` 与 `返工次数`。
   - **#12 阶段/需求/工程师档案边界校验**：禁止负数工时、0 人需求、跨项目越权删改需求，以及非法 `resourceType`、`standardRate <= 0`、`coreWarningThreshold` 越界与非法入职日期。

---

## v2.0.3 — 2026-12-11 13:46

**更新类型**：3 项待确认业务口径收口与权限隔离加固

### 更新明细

1. **#20 收紧工程师基础名录范围（[authAndMaster.ts](server/routes/authAndMaster.ts)）**：
   - `GET /api/engineers?scope=basic` 在 `engineer` 角色下不再返回全员基础名录，收紧为**仅返回本人及同项目组「在组」成员**，并在 `server/verify.ts` 新增 Test 15k 回归验证。
2. **#15 & #18 对齐标准口径文档（[06-系统标准口径与核心逻辑表.md](docs/06-系统标准口径与核心逻辑表.md)）**：
   - 明确「锁定本月快照」仅锁定当前已存在的最新版快照（同月漏导人员仍可后续补导）。
   - 将第 6.3 节更新为与后端一致的 **综合绩效评分制公式与 A/B/C/D 评级门槛**（利用率饱和度、盈亏加减分、D3 准时加分、质量/投诉/返工扣分及 Core 履约率扣分）。
3. **版本与部署**：系统版本号升级为 `v2.0.3`。

---

## v2.0.2 — 2026-12-11 13:42

**更新类型**：工作区终审 16 项已确认缺陷（8 项 P1 + 8 项 P2）及 2 项安全/测试风险修复

### 核心修复明细

1. **项目状态、阶段与认领/借用闭环**
   - **#01 禁止跳过中止收尾流程**：`PATCH /api/projects/:id` 禁止直接将项目状态设为 `已终止` 或直接从 `已终止` 改回其他状态（强制引导使用「一键中止 / 重新启动」）；前端项目设置页同步禁用/隐藏绕过入口。
   - **#03 中止时先驳回待审报工再收口派工**：`POST /api/projects/:id/terminate` 在收口未完成派工前先将该项目 `待审` 报工置为 `驳回`，确保未批待审工时不再占用工程师周容量。
   - **#07 Core 借用归还自动释放未执行派工**：`POST /api/borrow-requests/:id/review` 审批 `已归还` 时在事务内自动收口/撤销该工程师在借入项目的未完成派工并重算周容量。
   - **#08 已拒绝认领禁止复审入组**：`POST /api/claims/:id/review` 校验认领单必须为 `待确认`、目标项目非 `已终止/归档`，并复核跨业务 Core 借用审批。
   - **#09 删除项目阶段校验岗位需求**：`DELETE /api/projects/:id/stages/:stageId` 同步检查 `project_role_demands` 引用数，存在岗位需求时禁止删除。

2. **周派工、协调与周末加班倍率一致性**
   - **#02 改派与顺延超额自动拦截**：`syncEngineerWeekOverDispatchStatus()` 改为对除 `已确认放行` 以外的所有活跃派工（含 `已改派`、`已顺延`、`已减派`）重算超派工协调状态，进入超额周次即标记 `超派工待协调` 并拦截报工。
   - **#04 & #05 周末加班倍率幂等与项目隔离**：新增 `recomputeEngineerWeekDispatchOvertime()` 按项目作用域幂等重算周六/周日加班倍率，消除审批顺序差异与跨项目误命中；修改加班工时回到 `待批` 时同步重置 `overtime_approved = 0, overtime_multiplier = 1.0`。
   - **#06 严格日期与 ISO 周次校验**：`dateToWeekCode()`、`weekCodeToDateRange()` 及派工/报工/借用/额度接口强制校验真实日期与合法 ISO 周次（拦截 `2026-02-30`、`2026-W54` 等非法值，不再静默回退 `2026-W50`）。

3. **报工上限、审批修改与考勤快照原子性**
   - **#10 禁止直接修改已通过报工**：`PATCH /api/timesheets/:id` 拦截 `status === '通过'` 的单据（前端同步仅对 `待审/驳回` 行展示「改工时」按钮）。
   - **#11 恢复驳回单复核全套额度**：`POST /api/timesheets/:id/review` 从 `驳回` 恢复 `通过` 时，复核单日 24h 上限、在组/Core 借用资格、派工剩余工时与周可用额度。
   - **#12 强制 24h 单笔及单日上限**：`validateAndInsertTimesheet()` 与 `PATCH /api/timesheets/:id` 统一拦截单笔或单日累计超过 `24h` 的报工（含批量代报）。
   - **#13 & #14 批量代报默认过滤与非项目周次归属**：前端批量代报仅默认勾选 `已派工` 且有余额的派工单；非项目工时（培训/内部支持/待派闲置）强制按 `workDate` 推导归属周次。
   - **#16 & #17 考勤更正版原子唯一与空值拦截**：`db.ts` 清理历史重复最新标志并建立 `idx_attendance_one_latest` 唯一部分索引；`unlock-rerun` (`new_version`) 校验 `is_latest === 1` 并在事务内原子切换版本；`import-csv` 拒绝空应出勤/实际出勤单元格，防止覆盖已有工时为 0。

4. **安全与测试隔离加固**
   - **#19 改密/重置密码即刻撤销旧会话**：`users` 表新增 `token_version`，`change-password` 与管理员 `resetPassword` 均自增版本号；`change-password` 同步签发新 Token 并由前端无感替换，所有旧 Token 立即 `401` 失效。
   - **#21 E2E 测试默认隔离临时库**：`server/verify.ts` 默认使用 `os.tmpdir()` 独立临时 SQLite 库并在结束时自动清理，严禁未显式授权时触碰默认业务库 `data/ers_platform.sqlite`。

---

## v2.0.1 — 2026-12-11 11:23

**更新类型**：全面代码与逻辑审查缺陷修复（16+ 项前后端 Bug 与边界条件加固）

### 核心修复明细

1. **项目与自定义阶段完整性修复**
   - `mapStageToProjectCategory()` 在传入 `projectId` 时优先查询 `project_stages`，保留项目自定义或重命名后的阶段名称（不再被静态阶段映射覆盖），并同步汇总 `project_stages.planned_hours`。
   - `POST /api/projects/:id/apply-template` 增加重复套用拦截（已有 `project_role_demands` 时返回 `400`，除非显式传入 `force: true`）。
   - `POST /api/projects` 校验 `planD3Date >= planStartDate`，防止计划日期倒挂；`POST /api/projects/:id/terminate` 同步驳回该项目的 `待批` 借用申请与 `待审` 工时记录。
   - `POST /api/projects/:id/transition-stage` 修复了流转到末尾自定义阶段时误触发归档的问题（改为仅含“归档/结项”字样阶段才自动归档，且从归档退回非归档阶段时自动恢复为 `进行中`）。

2. **派工、协调与 Core 借用状态机加固**
   - `insertSingleDispatchInTx` 逐一校验自由选择的 `dispatchDates` 是否全部属于当前 `weekCode`；`POST /api/dispatches` 与 `/dispatches/batch` 禁止向 `已终止` 或 `归档` 状态项目新增派工。
   - `PATCH /api/dispatches/:id` 禁止将派工工时调低至已报工时以下，或撤销已有报工的派工单；`POST /api/dispatches/:id/coordinate` 全面加固：`已减派` 不可低于已报工时、`已撤销`/`已顺延` 拦截已有报工的派工单、`已顺延` 同步更新 `plan_start_date`/`due_date`、`已改派` 校验非同一工程师、Core 跨业务借用审批以及新工程师周六/周日加班倍率重算。
   - `POST /api/borrow-requests` 校验 `expectedReturnDate >= startDate`、`resource_type === 'CORE'` 及跨业务线差异；`POST /api/borrow-requests/:id/review` 严格执行状态机（`通过`/`驳回` 仅限 `待批`，`已归还` 仅限 `通过`），并在 `已归还` 时自动将该工程师退出借入项目组。

3. **账号安全、基准配置、周额度与主计划测算**
   - `POST /api/users` 强制校验密码长度不少于 6 位，禁止同一工程师档案重复绑定多个启用账号；`PATCH /api/users/:id` 重置密码不足 6 位直接返回 `400` 而非静默忽略。
   - `PUT /api/benchmarks` 在事务内校验 `benchmark_rate > 0` 与 `0 < target_utilization <= 1`；`GET /api/engineers` 在已完成项目数为 0 时将 `d3AchievementRate` 返回 `null`（前端显示 `-`），不再虚标 `100%`。
   - `PUT /api/weekly-quotas` 限定角色（`admin/dispatcher/pm/engineer`）并校验工时范围（周六/周日 `[0, 16]`、请假 `[0, 56]`、工作日 `[0, 40]`）。
   - `server/masterPlan.ts` 修复 `weekday_hours || 40` 导致 `0` 值被误覆盖为 `40` 的问题（改为 `?? 40`），按 `MAX(派工工时, 已批报工)` 扣除已承诺工时避免重复计算，并使用 `dateToWeekCode('${year}-12-28')` 完整覆盖 53 周年份（如 2026 年）。

4. **报工代报、考勤导入、钉钉同步与前端交互修复**
   - `POST /api/timesheets/batch-proxy` 强制要求绑定 `dispatchId` 并校验月度结算锁定状态；`PATCH /api/quality-records/:id` 放开 `hr` 闭环权限。
   - `POST /api/attendance-snapshots/import-csv` 升级为带引号 CSV 解析、姓名兜底匹配、数值合法性与非负校验，并纳入 SQLite 事务。
   - `POST /api/dingtalk/sync` 按 50 人分批拉取考勤并基于打卡时间戳精确计算当日工时；`GET /api/exports/:type` 透传 `templateCategory` 过滤四段差异导出。
   - 前端 `DashboardPage`、`MaintenanceQualityPage`、`TimesheetsPage`、`ReportsPage`、`ProjectsPage`、`DispatchPage`、`AdminSettingsPage`、`EngineersPage` 同步完成刷新防失焦、HR 权限视图裁剪、未过滤工时校验、动态项目阶段下拉及动态 PM 默认值修复。
   - `server/helpers.ts` 的 `nextCode()` 改用 `COALESCE(MAX(id), 0)` 避免删除记录后编码碰撞；`/api/system/info` 版本号更新为 `v2.0.1`；`server/verify.ts` 补齐 Test 14（14 组全量回归 100% 通过）。

---

## v2.0.0 — 2026-12-11 11:10

### 全面深度审查修复与体验/运维加固（第一批 + 第二批全量落地）
1. **核心权限与业务流程修复（P0）**：
   - **立项指定 PM 与项目移交**：[projectsAndDispatch.ts](../server/routes/projectsAndDispatch.ts)、[authAndMaster.ts](../server/routes/authAndMaster.ts) 新增 `/api/users/pm-options`；[ProjectsPage.tsx](../src/pages/ProjectsPage.tsx) 立项登记与项目设置页签支持指定并移交「负责项目经理（PM）」，彻底解决管理员/调度岗代立项后实际 PM 无权审批工时/加班的问题。
   - **RBAC 全链路加固**：
     - [projectsAndDispatch.ts](../server/routes/projectsAndDispatch.ts)：`GET /api/projects/:id` 对工程师角色脱敏成员单价（`standard_rate`）与项目成本字段；新增 `assertCanManageProject` 校验 PM 仅可操作本人负责项目；
     - [auth.ts](../server/auth.ts)：`verifyToken` 改用 `crypto.timingSafeEqual`，`requireAuth` 实时查库校验 `is_active` 与最新角色，账号停用/改角色即时生效；
     - [timesheetsAndSettlement.ts](../server/routes/timesheetsAndSettlement.ts)：`POST /api/timesheets` 严格限制仅 `admin/dispatcher/pm/engineer` 可提交（拦截 `hr`）并校验 PM 项目归属。
   - **钉钉半天请假不双扣 & CSV 表头精准匹配**：[dingtalk.ts](../server/routes/dingtalk.ts) 修复 `sync-to-snapshots` 对净出勤工时重复减 `leave_hours` 的缺陷，并修复 `import-csv` 中「应出勤工时」误匹配为「实际出勤工时」的表头优先级问题；同时升级 `/api/dingtalk/sync` 在 Token 鉴权后自动按手机号匹配钉钉 `userid` 并拉取考勤打卡明细。
2. **数据一致性与时区/编码加固（P1）**：
   - **北京时间（UTC+8）本地日期统一**：[domain.ts](../src/shared/domain.ts) 新增 `getLocalDateStr`、`getLocalDateOffsetStr`、`getLocalDateTimeStr`，全栈清理 `toISOString()` 导致凌晨 00:00–07:59 日期错位与审批时间慢 8 小时问题。
   - **超额待审工时微调与锁月防篡改**：[timesheetsAndSettlement.ts](../server/routes/timesheetsAndSettlement.ts) 放宽主管修改待审超额工时的旧版硬拦截，并拦截非管理员修改/审批/补报「已结算锁定月份」的历史工时。
   - **业务线重命名级联 + 驳回加班重提 + 账号重置密码 + GBK CSV 兼容**：业务线改名事务级联同步项目与工程师档案；周末加班被驳回后按原工时重提自动重置为「待批」；[AdminSettingsPage.tsx](../src/pages/AdminSettingsPage.tsx) 补齐「编辑 / 重置密码」弹窗并将页签更名为「岗位模板库」；[api.ts](../src/api.ts) 新增 `readCsvFileWithEncoding` 自动识别 UTF-8 / GB18030 中文 Excel CSV。
3. **全站弹窗美化、检索分页、移动端适配与服务器运维（P2）**：
   - **全站消除原生弹窗**：新增 [ActionDialog.tsx](../src/components/ActionDialog.tsx)，替换全站全部 12 处 `window.prompt()` / `window.confirm()`。
   - **高频页面检索筛选与分页**：为项目列表、工程师列表、报工台账、派工列表与全链路审计日志（含后端 `module`/`keyword`/`limit`/`offset` 支持）补齐搜索筛选与分页。
   - **移动端抽屉菜单 + 待审报工撤回**：[App.tsx](../src/App.tsx) 新增窄屏/手机端自适应抽屉侧边栏；[TimesheetsPage.tsx](../src/pages/TimesheetsPage.tsx) 支持工程师撤回本人「待审/驳回」报工单（`DELETE /api/timesheets/:id`）。
   - **SQLite 索引、定时 WAL 落盘与自动备份**：[db.ts](../server/db.ts) 新增 11 条高频索引；[index.ts](../server/index.ts) 新增 `/api/system/info`（支持 `ERS_ENV_LABEL=内网测试环境`、`ERS_DEMO_MODE`）、30 分钟定时 WAL checkpoint 及 `SIGTERM`/`SIGINT` 优雅停机；内网服 `172.16.9.62` 配置每日 03:00 自动热备份脚本（保留 30 天）；下线本机 `localhost:5173`，全面收敛至内网测试服 `http://172.16.9.62:3080`。

---

## v1.9.3 — 2026-12-11 10:47

### 上线前全量代码审查加固与手册同步
1. **生产级隐患修复**：
   - [initProd.ts](../server/initProd.ts)：补齐生产纯净库初始化时的默认 `business_lines`（4 条基础业务线）、`stage_templates`（技术研发类 6 阶段 / 产品设计类 7 阶段）与 `dingtalk_config (id=1)` 初始化，确保纯净库开箱即可立项、配置钉钉。
   - [dingtalk.ts](../server/routes/dingtalk.ts)：将 `PUT /api/dingtalk/config` 改为 `INSERT ... ON CONFLICT(id) DO UPDATE` 幂等写入，并将默认月份/模板日期改为动态当前日期。
   - 清理前后端硬编码日期兜底（[TimesheetsPage.tsx](../src/pages/TimesheetsPage.tsx)、[ProjectsPage.tsx](../src/pages/ProjectsPage.tsx)、[DispatchPage.tsx](../src/pages/DispatchPage.tsx)、[timesheetsAndSettlement.ts](../server/routes/timesheetsAndSettlement.ts)、[projectsAndDispatch.ts](../server/routes/projectsAndDispatch.ts)），统一改为动态 `getCurrentWeekCode()` / `getCurrentMonthCode()` / 当天日期。
2. **全套手册与 Word 同步**：
   - 全面核对并更新 `00`～`07` 手册及标准口径表（同步内网地址 `http://172.16.9.62:3080`、简化一审与免审直通口径、钉钉考勤核对页签、自定义岗位模板库），并重新导出全部 9 份 Word 文档。

---

## v1.9.2 — 2026-12-11 10:42

### 服务器容器化部署
- **新增 Docker 生产部署配置**：在项目根目录新增 [Dockerfile](../Dockerfile)（基于 `node:24-slim`、`TZ=Asia/Shanghai`）、[docker-compose.yml](../docker-compose.yml) 与 [.dockerignore](../.dockerignore)。
- **生产部署上线**：已部署至内网服务器 `172.16.9.62:/opt/dispatch-system`，容器名 `ers-dispatch-system`，映射独立端口 **`3080`**（避开原有 `22/80/443/3306/5080/5432/8000/15080` 全部端口），挂载 `/opt/dispatch-system/data:/app/data` 持久化 SQLite 数据库与 JWT 密钥。

---

## v1.9.1 — 2026-12-11 10:36

### 视觉升级
- **登录页面仿科瑞技术官网主页风格重构**（[LoginPage.tsx](../src/pages/LoginPage.tsx)）：
  - 顶部采用白底企业导航条 + 科瑞环形飞翼 SVG 标志（`#005BAC` 钴蓝 + `#E8831A` 琥珀橙点缀）与右上角标志性实心钴蓝方块。
  - 主体采用左深右白分栏：左侧还原科瑞官网紫-靛-钴蓝弧形波纹与透视科技网格视觉，支持 3 组智能制造/调度定位标语切换；右侧采用纯白工程风锐利直角表单、`SIGN IN` 水印、钴蓝主登录按钮与密码显隐开关，并保留 6 个预置验收账号一键填充。
  - 底部呼应科瑞官网深海蓝（`#031836`）企业页脚栏。

---

## v1.9.0 — 2026-12-11 10:20

### 新增：钉钉考勤核对面板
1. **双通道数据接入**：
   - 新增 [dingtalk.ts](../server/routes/dingtalk.ts) 与数据库表 `dingtalk_config`、`dingtalk_daily_records`、`dingtalk_reconciliations`。
   - 支持 **钉钉每日考勤 CSV 导入**（兼容常见中文表头自动映射）与标准模板下载（`GET /api/dingtalk/template.csv`），同时预留钉钉开放平台 `AppKey / AppSecret / AgentId / CorpId` 配置与一键测试同步入口（`AppSecret` 脱敏返回）。
2. **「人 × 月度汇总 + 逐日明细」两层联动核对与 4 类异常标红**：
   - 在 [SettlementPage.tsx](../src/pages/SettlementPage.tsx) 新增第 3 个页签 **「钉钉考勤核对」**（[DingtalkReconcilePanel.tsx](../src/components/DingtalkReconcilePanel.tsx)）。
   - 以「系统全部非驳回报工」对比「钉钉实际出勤 + 加班」（容差 `±0.5h`），自动识别 **超报、漏报（含打卡未报工）、请假冲突、加班不一致** 4 类异常；点击任意工程师行可展开逐日考勤与报工对比明细。
3. **闭环联动与权限隔离**：
   - HR 与系统管理员支持标记人工核实状态（`待核对 / 已核实一致 / 异常待跟进` + 备注）、**一键将钉钉月度汇总同步写入「月度考勤快照台账」**（自动跳过已结算锁定记录）及导出核对差异 CSV（UTF-8 BOM）；PM 与工程师只读查看（工程师仅看本人）。

---

## v1.8.0 — 2026-12-11 10:10

### 岗位模板库全面升级
- **支持自由新建 / 复制 / 重命名 / 删除整套岗位模板**：
  - 新增 `template_sets` 表及 `/api/template-sets` 完整 CRUD 接口（支持基于已有模板一键复制明细；重命名同步级联明细与历史项目；已被项目引用的模板禁止删除）。
  - [AdminSettingsPage.tsx](../src/pages/AdminSettingsPage.tsx)「岗位模板库」页签新增「新建整套模板」面板与模板管理标签栏（实时统计每套模板的行数、总人数、总工时）。
  - [ProjectsPage.tsx](../src/pages/ProjectsPage.tsx) 立项弹窗、[projectsAndDispatch.ts](../server/routes/projectsAndDispatch.ts) 立项汇总与 [ReportsPage.tsx](../src/pages/ReportsPage.tsx) 四段差异筛选全面改用动态模板库联动。

---

## v1.7.2 — 2026-12-11 10:05

### 交互体验优化
- **周次输入框旁实时显示日期范围（`MM/DD ~ MM/DD`）**：在 [domain.ts](../src/shared/domain.ts) 新增 `formatWeekCodeRange()`，并在工作台总览（[DashboardPage.tsx](../src/pages/DashboardPage.tsx)）、人力资源主计划（[MasterPlanPage.tsx](../src/pages/MasterPlanPage.tsx)）、周派工与借用审批顶部与批量派工弹窗（[DispatchPage.tsx](../src/pages/DispatchPage.tsx)）及工时报工与审核（[TimesheetsPage.tsx](../src/pages/TimesheetsPage.tsx)）全部 6 处周次输入框旁实时展示周一～周日日期范围。

---

## v1.7.1 — 2026-12-11 09:49

### 表单精简
- **项目立项表单移除「概览经验等级要求」**：在 [ProjectsPage.tsx](../src/pages/ProjectsPage.tsx) 中删除「概览经验等级要求」下拉框及前端状态，减少立项时的冗余填写（后端保留主责工程师等级作为兼容兜底）；同步更新 [02-项目经理与主管操作手册.md](./02-项目经理与主管操作手册.md) 并刷新 Word 手册。

---

## v1.7.0 — 2026-12-11 09:44

### 审批流简化与体验优化
1. **每日工时填报：合理工时免审直通 + 异常多报/加班转 PM 一审**
   - 同时满足「派工剩余工时内 + 本周可用额度内 + 当日累计总工时 ≤ 8h + 非周末且未勾选加班」的报工，提交后**直接自动通过（`通过`）**，免去日常审批。
   - 存在超出派工剩余、超出周额度、单日累计 > 8h、周末报工或勾选加班任意一项时，**不再硬拦截报错**，改为允许提交进入 `待审` 并自动标注触发原因（`approval_trigger_reason`）。
   - 项目类待审工时由 **所属项目 PM（限本人负责项目）一审直接 `通过`/`驳回`**（取消原二审 `初审通过` 环节与调度岗对项目工时的审批权限；保留管理员全局兜底，非项目工时由管理员/调度岗兜底）；PM 批准超派工多报后**保留原派工工时不变**，四段差异分析如实呈现超支。
2. **周六 / 周日加班申请：按项目路由至对应 PM 一审**
   - `weekly_quotas` 新增 `sat_project_id` / `sun_project_id`，申请周末加班时必选本人当前在组项目，提交后自动路由给该项目 PM 一审（移除调度岗对周末加班的审批权限，保留管理员兜底）。
   - 「工时报工与审核」页面新增 **「申请周末加班」** 快捷入口，工程师可直接选项目发起周六/周日加班申请。
3. **批量代报免审直通**
   - `POST /api/timesheets/batch-proxy`（PM 限本人项目 / 调度岗 / 管理员）提交后**直接置为 `通过`**，无需任何审批。

---

## v1.6.1 — 2026-12-11 09:18

### 角色体系调整与权限同步
1. **「管理 / 财务岗（`finance`）」正式更名为「HR（`hr`）」**
   - **共享类型与前端界面**：`src/shared/domain.ts` 将 `UserRole` 由 `'finance'` 调整为 `'hr'`（显示名称 `HR`）；同步更新 `App.tsx` 菜单权限、`LoginPage.tsx` 演示账号卡片、`SettlementPage.tsx` 与 `DashboardPage.tsx` 角色校验及文案。
   - **后端 RBAC 与种子数据**：全面更新 `authAndMaster.ts`、`projectsAndDispatch.ts`、`timesheetsAndSettlement.ts` 中的 `requireRoles` 校验为 `'hr'`；`server/seed.ts` 演示账号调整为 `hr`（显示名 `HR·人事绩效`，部门 `人力资源部`，初始密码 `Erp@2026`）；`server/verify.ts` 同步更新为 `hr` 账号验证。
   - **数据库平滑迁移**：`server/db.ts` 更新 `users.role` 的 `CHECK` 约束为 `('admin', 'dispatcher', 'pm', 'engineer', 'hr')`，并在 `initSchema()` 内新增旧库自动迁移逻辑（自动将既有 `'finance'` 角色及默认账号 `finance` 迁移为 `'hr'` / `hr`，并同步修正审计日志 `operator_role`）。
   - **操作手册同步**：新增 [04-HR操作手册.md](./04-HR操作手册.md) 替换原财务岗手册，并同步更新 `00`～`07` 全套手册中的角色名称与账号引用。

---

## v1.6.0 — 2026-12-11 09:05

### 新增与优化（6 项企业高频实操改造）
1. **工程师资源档案与能力画像一键导入**
   - 新增标准导入模板下载（`GET /api/engineers/import-template`，UTF-8 BOM CSV）与批量导入接口（`POST /api/engineers/import-csv`）。
   - 按「工程师编号」自动匹配：已有编号覆盖更新档案，新编号或留空编号自动新增入库；支持勾选 **「同步为新工程师自动创建默认登录账号」**（初始密码 `Erp@2026`）。
2. **派工日期自由选择与周末倍率自动判定**
   - 取消「工作日 / 周六加班 / 周日加班」固定下拉限制，`dispatches` 表新增 `dispatch_dates` 数组字段并放开 `date_type` 约束。
   - 前端支持一键多选本周 `一`～`日` 或用日期选择器自由添加任意日期；后端自动识别所选日期是否包含周六/周日，并结合当周加班审批状态自动计算 `1.5×` 加班成本倍率。
3. **新增周派工改为多人多行一次提交**
   - 新增原子批量派工接口 `POST /api/dispatches/batch`；前端弹窗升级为多人多行派工工作台（表头共用周次、项目、派工类型），支持 **「+ 加一行」** 与 **「一键载入全部在组成员」**，整批事务提交（单行校验失败全批回滚并提示具体行号）。
4. **阶段流转管控支持自定义阶段（双层支持）**
   - **全局模板层**：新增 `stage_templates` 表与「RBAC 与系统配置 → 默认阶段模板」页签，管理员可维护「技术研发类 / 产品设计类」默认阶段链与排序。
   - **单项目层**：新增单项目阶段增删改排序接口，并在项目详情「阶段流转管控」内提供新增、重命名、上移/下移调序与删除按钮（已有派工/报工的阶段禁止删除）；进度泳道看板同步兼容自定义阶段。
5. **业务线字典自定义维护与双向联动**
   - 新增 `business_lines` 主数据表与「RBAC 与系统配置 → 业务线字典」管理页签（支持启用/停用，已被项目或工程师引用的业务线禁止物理删除）。
   - 项目立项「所属客户 / 业务线」（旁置 **「+ 新增业务线」** 快捷按钮）与工程师档案「Core 归属业务」同步改用统一下拉选择。
6. **项目立项新增「项目唯一号」与精简项目类型**
   - 立项表单新增 **「项目唯一号（留空自动生成）」** 输入框，支持手填合同号/内部编号并强制全库唯一校验；「项目类型」精简并默认选中 **`新方案`**。

---

## v1.5.0 — 2026-12-10 17:59

### 新增
- **人力资源主计划与派工指引模块**（`GET /api/master-plan`、`GET /api/exports/master-plan`、独立主菜单「人力资源主计划」）
  - 支持 **按周滚动（4/8/12 周）** 与 **按月汇总（3/6 个月）** 双视角测算，按 4 级优先级（同业务 Core → 临近 D3 紧急项目 → 同岗位同等级/高配低用 → 剩余容量最大浮动资源）自动推演排班建议。
  - 提供三大联动视图：**工程师排班负荷矩阵**、**岗位/等级供需平衡热力表**、**缺口与调配建议清单**，并支持一键导出 UTF-8 BOM CSV。
- **全年人力需求与实际折线图**（`GET /api/master-plan/trend`）
  - 在「人力资源主计划」新增第 4 页签「全年需求与实际折线图」，支持 **按周（52 周）/ 按月（12 月）/ 按季（Q1–Q4）/ 按年（近 3 年）** 切换，同屏展示 **全级别岗位** 与 **高级别岗位（高级 / 专家）** 双折线图（计划需求 vs 实际有效工时 vs 已派工时）。

---

## v1.4.0 — 2026-12-10 17:34

### 新增
- **售前/中途项目「一键中止 / 关闭」**（`POST /api/projects/:id/terminate`）：专为售前丢单或中途取消项目设计，一键自动撤销未报派工（已报部分收口为已完成）并释放周容量、全员批量退出项目组、关闭开放池、停止 D3 逾期与阶段停滞预警，项目归入顶部「已终止」独立页签。
- **「重新启动项目」**（`POST /api/projects/:id/restart`）：支持将「已终止 / 暂停」项目恢复为「进行中」，支持调整新 D3 日期与自动恢复中止前退出的成员（跨业务 Core 仍受先批后入红线校验）。

---

## v1.3.0 — 2026-12-10 15:55

### 新增与优化
- **项目进度泳道看板**：在「项目与项目组」新增「进度泳道看板」，按技术研发类与产品设计类阶段分列展示在手项目与逾期/停滞预警。
- **工程师绩效排行榜**：在「考勤与月度结算」新增按 **盈亏 / 利用率 / D3 准时 / 质量零投诉** 一键排序及 `#1/#2/#3` 徽标。
- **项目卡片指标完善**：补充非工程师可见的 **项目综合单价**（`派工总成本 ÷ 派工总工时`）、**工时偏差率** 与 **报工覆盖率**。
- **全流程演示剧本**：新增《07-从0开始全流程演示脚本.md》及 Word 版。

---

## v1.2.0 — 2026-12-10 15:35

### 新增与更新
- **标准口径与逻辑表**：新增《06-系统标准口径与核心逻辑表.md》（涵盖 9 大口径表与 16 项高频 Q&A 速查，明确阶段停滞阈值为 14 天）。
- **手册全面对齐**：同步修订《00》～《05》全部 6 份角色操作手册，消除旧版口径冲突，并编写 `scripts/export_docs_to_docx.py` 导出全套排版 Word（`.docx`）文件。

---

## v1.1.0 — 2026-12-10 15:28

### 修复（严格对齐 18 项需求审查清单 F01–F18）
- **F01**：Core 跨业务必须「先批后入」，立项/入组/派工/报工四重拦截，审批通过自动入组。
- **F02 / F15**：处于「超派工待协调」的派工单未确认放行前禁止报工；确认放行后置为「已确认放行」且不被后续额度更新覆写。
- **F03 / F04 / F09**：PM 仅限审批/代报本人负责项目；工时实行 **PM 初审（初审通过）→ 调度/管理员二级复核（通过）** 两级审批制；驳回单据重审二次校验防超限。
- **F05 / F14**：强制校验报工日期所属自然周与派工单周次一致；工时分类严格白名单校验。
- **F06**：移除月结 168h 兜底估算，无当月考勤快照禁止重算结算。
- **F07**：已有报工的派工单改派他人时，原单保留原执行人并收口为已报工时，剩余工时拆出新派工单。
- **F08**：已批周末加班派工计划成本自动按 `1.5×` 系数核算。
- **F10 / F16**：新增「考勤超报预警」与「考勤漏报预警」，并在 `/api/exports/anomalies` 支持导出 UTF-8 BOM CSV。
- **F11 / F12 / F13**：调度修改在岗区间自动重算工作日工时；模板跨类别自动对齐阶段，增删改需求自动同步更新阶段计划工时。
- **F17 / F18**：补全全链路审计日志；新增项目、个人及月结维度的 **交付周期偏差** 与 **返工次数** 统计。

---

## v1.0.0 — 2026-12-10 14:17

### 初始化上线
- 系统迁移至 `C:\Users\w\Desktop\Dispatch System`，完成 10 大业务模块、5 角色 RBAC 权限隔离、SQLite WAL 单文件存储与热备份、UTF-8 BOM CSV 导出及初版 6 份分角色操作手册。
