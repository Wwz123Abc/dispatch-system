# 强制规则：功能修改与部署必须同步更新操作手册

凡是在本仓库（`Dispatch System`）中执行以下任意改动：
- 新增或修改业务功能、页面布局、菜单/按钮交互；
- 调整业务计算口径、状态机、RBAC 权限或字段校验；
- 变更服务器运维架构、安全策略、备份/恢复或部署流程；
- 准备提交并部署到正式服务器（`172.16.9.62`）。

**必须严格执行以下 4 步闭环，禁止遗漏：**

1. **同步更新 Markdown 手册**：
   - 更新受影响的角色手册（`00`～`05`）、专题手册（`06`/`09`/`10`/`12`/`13`）、技术手册（`11`）以及**两份更新日志**（详细版 `docs/CHANGELOG.md` + 精炼版 `docs/更新日志-YYYY-MM-DD.md`；`npm run docs:sync` 会自动将精炼版文件名同步为最新日期；如有新增手册须同步登记在 `docs/manuals-catalog.json`）。
   - `docs/CHANGELOG.md` 与 `docs/更新日志-YYYY-MM-DD.md` 均必须使用纯日期二级标题（`## YYYY-MM-DD`）**按日汇总更新**，同一天内的多次变更合并至当日日期段，不再以版本号作为日志标题。
2. **重新生成 Word 与校验清单**：
   - 运行 `npm run docs:sync`，自动导出最新 `docs/word/*.docx`、刷新 `docs/manuals-manifest.json`（含 SHA-256 与同步时间）及 `docs/操作手册.zip`。
3. **运行一致性与全量门禁**：
   - 运行 `npm run docs:check`（确保 `.md` ↔ `.docx` ↔ `manuals-manifest.json` 零漂移）。
   - 运行 `npm run typecheck`、`npm run build` 与 `npm run test:e2e`。
4. **连同 `docs/` 一起发布**：
   - 优先使用 `scripts/deploy_prod.ps1` 部署正式环境（脚本会自动将 `docs/*.md`、`docs/word/*.docx`、`docs/manuals-catalog.json` 与 `docs/manuals-manifest.json` 一并打入容器镜像并保留生产库 `data/`）。
   - 同步提交并推送到 GitHub `origin/main`。
