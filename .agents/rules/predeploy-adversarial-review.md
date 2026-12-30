# 强制规则：发布前 Diff 对抗性审查与前端冒烟门禁

凡是准备合入 `main` 或通过 `scripts/deploy_prod.ps1` 部署正式环境的代码变更，必须执行以下工程质量闭环：

1. **高风险业务规则单一真源（Single Source of Truth）**：
   - 派工自动收口/撤销、待审报工自动驳回、项目终止资源清理与提交后超派工容量重算统一收敛在 `server/dispatchLifecycle.ts`（`settleOrRevokeDispatchesInTx` / `terminateProjectResourcesInTx` / `syncAffectedEngineerWeeks` / `syncAutoSettledDispatchHours`），严禁在各路由或引擎中复制粘贴同类逻辑。
   - 安全整型/分页/ID 解析（`parseSafeInt` / `parseOptionalPositiveInt`）、月份校验（`isValidMonthCode`）、CSV/JSON 数组解析（`parseCsvRow` / `splitCsvRecords` / `safeParseStringArray`）及跨月报工影响月份提取（`getTimesheetAffectedMonths`）统一由 `server/helpers.ts` 导出复用。
   - 路由与主计划引擎调用 `syncEngineerWeekOverDispatchStatus` 时**必须**显式传入第 3 参数 `operatorRole`，防止管理员在已锁考勤月操作时被按 `pm` 静默跳过同步。
2. **自动化发布前 Diff 对抗性审查门禁**：
   - 执行 `npm run audit:diff`（`scripts/predeploy_audit.ts`），自动拦截正式库污染、高风险函数重复定义、缺失 `operatorRole` 透传、裸 `Number(req.query.*)` 分页/ID 解析及前端 XSS/eval 风险，并逐项复核 RBAC/IDOR、锁月/终态、事务原子性、历史库兼容与前端实机冒烟 5 项清单。
3. **隔离临时库自动化前端浏览器冒烟测试**：
   - 执行 `npm run build` 后运行 `npm run test:smoke`（`server/smokeBrowser.ts`），使用隔离临时 SQLite 库（绝不触碰 `data/ers_platform.sqlite`）在真实无头浏览器中验证登录、工作台、立项与详情、主计划、派工、报工、结算、全站配置与工程师 RBAC 隔离，确保零 JS 未捕获异常、零 `console.error` 与零 API 4xx/5xx 错误。
