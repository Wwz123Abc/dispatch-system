# 工程师资源调度与工时绩效结算系统（`v2.6.3`）

内部工程资源管控与工时绩效结算平台，支持资源分层（Core 核心 / 浮动弹性）、售前与正式项目双阶段立项、技术研发/产品设计双阶段链、A/B/C 标准岗位模板、人力资源主计划与 AI 平衡甘特图推演、周派工容量核查与跨项目冲突协调、工时报工双拦截与项目内批量代报、维保与 LOP/DCN 质量归档、钉钉考勤核对与月度快照导入锁定、个人月度盈亏与综合绩效结算、四段工时差异分析看板、企业微信扫码免登/消息推送/树状通讯录同步及严格 RBAC 权限隔离。

## 1. 运行环境要求
- **Node.js**：v22.13+ 或 v24+（直接使用内置 `node:sqlite`，无需 C++ 编译环境）
- **操作系统**：Windows / Linux / macOS

## 2. 企业内网正式上线部署步骤

### 步骤一：安装依赖与前端构建
```bash
npm install
npm run build
```

### 步骤二：纯净初始化生产库（清空演示数据，仅保留基础配置与 1 个管理员）
```bash
# 可通过环境变量指定初始管理员强密码（默认 Admin@2026!）
# PowerShell:
$env:ERS_ADMIN_PASSWORD="YourStrongPassword!2026"
npm run init:prod
```
> 若希望先以完整模拟数据试运行演示，运行 `npm run seed -- --reset` 即可。

### 步骤三：启动生产服务
```bash
# PowerShell（禁止空库自动注入演示数据）
$env:ERS_NO_AUTO_SEED="1"
$env:PORT="3080"
$env:HOST="0.0.0.0"
npm start
```
启动后，企业同事即可通过公网 HTTPS 域名 `https://dispatch.colibri.com.cn:15081` 直接访问（前端静态产物与后端 API 同端口托管，生产容器仅监听 `127.0.0.1:3080`，由前置 Nginx 终止 TLS 并限流反代）。

## 3. 环境变量说明
| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `3080` | 服务监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `ERS_JWT_SECRET` | 自动生成于 `data/.jwt_secret` | JWT 签名密钥（建议生产环境显式设置 32 位以上随机串） |
| `ERS_DB_PATH` | `data/ers_platform.sqlite` | SQLite 数据库文件路径 |
| `ERS_AUTO_SEED` | `false` | 设为 `true` 时空库自动注入演示数据，生产环境必须为 `false` |
| `ERS_NO_AUTO_SEED` | 未设置 | 设为 `1` 可强制禁止空库自动注入演示数据 |
| `ERS_DEMO_MODE` | `false` | 设为 `true` 时登录页展示一键体验账号，生产环境必须为 `false` |
| `ERS_CORS_ORIGIN` | 生产默认同源 + 公网/内网域名 | 允许跨域的 Origin 列表（逗号分隔） |
| `ERS_ADMIN_PASSWORD` | `Admin@2026!` | 仅 `npm run init:prod` 生效的初始管理员密码 |

## 4. 数据库备份与恢复
- **在线一键热备份**：系统管理员登录后台 → 进入 **RBAC 与系统配置** → 点击 **“一键备份数据库 (.sqlite)”**，系统会自动执行 WAL 检查点并导出一致性 `.sqlite` 备份文件。
- **自动双备份**：容器内置每日 `02:30` 自动热备 + 宿主机 `cron` 每日 `03:00`、`12:30` 双目录热备至主目录（30 天）与 `/home/ehr/backups/dispatch-system/`（60 天 + 月度 365 天）。
- **恢复**：执行 `scripts/restore_backup.sh <备份文件名>`（自动留存恢复前完整快照并重启容器）。

## 5. 系统角色（5 类严格 RBAC）
1. **系统管理员 (`admin`)**：账号与 RBAC 权限、工程师档案、等级基准、A/B/C 模板库、企业微信通讯录同步与配置、AI 大模型配置、主计划模拟回写、已结算考勤快照解锁重刷/更正版、数据库热备份、全链路审计日志。
2. **资源调度岗 (`dispatcher`)**：全局资源负荷看板、人力主计划 AI 平衡/拖拽模拟与确认回写、Core 越界预警、Core 借用审批、跨项目超派工协调。
3. **PM (`pm`)**：售前/正式立项同步建组、阶段流转、成员与岗位需求维护、周派工登记、周末加班审批、报工终审与本人项目内批量代报、项目验收移交与维保质量管理。
4. **HR (`hr`)**：月度考勤 CSV 模板下载与导入、钉钉考勤核对与同步、月末锁定快照、月度盈亏与绩效重算/确认、人力主计划未来供给维护、四段差异看板与全套 CSV 报表导出。
5. **工程师 (`engineer`)**：严格隔离仅看本人项目/派工/报工/绩效；其中浮动资源可在开放项目池自主报名认领项目。

## 6. 全套文档与操作手册
- 角色操作手册与系统口径详见 `docs/00` ~ `docs/10`、`docs/12-HR录入与导入工程师操作手册.md`、`docs/13-工程师标签库与模板导入操作说明.md`、`docs/CHANGELOG.md` 及 `docs/更新日志-2026-12-31.md`（含 `docs/word/` Word 版本与 `docs/操作手册.zip`；可通过 `npm run docs:sync` 与 `npm run docs:check` 同步校验）
- 项目技术说明手册（架构、数据表、算法口径与 API 清单）详见 `docs/11-项目技术说明手册.md`
- 开发交接与线上现状基线详见 `docs/HANDOFF.md`

## 7. 自动化测试与发布门禁（70 项 E2E + 全 5 角色浏览器冒烟 + Diff 审查）
```bash
npm run typecheck
npm run audit:diff
npm run build
npm run test:e2e
npm run test:smoke
```
