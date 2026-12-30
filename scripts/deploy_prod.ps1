param(
  [switch]$SkipE2E,
  [switch]$SkipSmoke
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

Write-Host "=== 1. 同步操作手册 Word 与清单 (docs:sync) ===" -ForegroundColor Cyan
npm run docs:sync
if ($LASTEXITCODE -ne 0) { throw "docs:sync 失败" }

Write-Host "=== 2. 校验操作手册一致性 (docs:check) ===" -ForegroundColor Cyan
npm run docs:check
if ($LASTEXITCODE -ne 0) { throw "docs:check 失败" }

Write-Host "=== 3. 类型检查、发布前 Diff 审查与前端构建 ===" -ForegroundColor Cyan
npm run typecheck
if ($LASTEXITCODE -ne 0) { throw "typecheck 失败" }
npm run audit:diff
if ($LASTEXITCODE -ne 0) { throw "audit:diff 失败" }
npm run build
if ($LASTEXITCODE -ne 0) { throw "build 失败" }

if (-not $SkipE2E) {
  Write-Host "=== 4. 全量 E2E 回归测试 ===" -ForegroundColor Cyan
  npm run test:e2e
  if ($LASTEXITCODE -ne 0) { throw "test:e2e 失败" }
}

if (-not $SkipSmoke) {
  Write-Host "=== 4b. 前端无头浏览器主流程冒烟测试 ===" -ForegroundColor Cyan
  npm run test:smoke
  if ($LASTEXITCODE -ne 0) { throw "test:smoke 失败" }
}

Write-Host "=== 5. 远程留存部署前数据库热备 ===" -ForegroundColor Cyan
$preSnapCmd = @'
set -e
STAMP=$(date +%Y%m%d_%H%M%S)
docker exec ers-dispatch-system node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/app/data/ers_platform.sqlite');
db.exec('PRAGMA busy_timeout = 10000;');
db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
db.exec(\"VACUUM INTO '/app/data/backups/pre_deploy_${STAMP}.sqlite'\");
"
echo "Pre-deploy backup created: pre_deploy_${STAMP}.sqlite"
'@ -replace "`r", ""
$preSnapCmd | ssh -o BatchMode=yes -o ConnectTimeout=20 172.16.9.62 bash -s
if ($LASTEXITCODE -ne 0) { throw "部署前热备失败，已中止发布" }

Write-Host "=== 6. 打包代码与全套最新文档并上传至正式服务器 ===" -ForegroundColor Cyan
$tarPath = Join-Path $env:TEMP ("ers_deploy_" + (Get-Date -Format "yyyyMMdd_HHmmss") + ".tar.gz")
tar -czf $tarPath `
  --exclude="docs/word/售前项目流程与看板区分_实施方案报告.docx" `
  --exclude="docs/*.zip" `
  server src docs scripts dist package.json package-lock.json Dockerfile docker-compose.yml .dockerignore index.html tsconfig.json vite.config.ts
if ($LASTEXITCODE -ne 0) { throw "打包失败" }

try {
  scp -o BatchMode=yes -o ConnectTimeout=20 $tarPath 172.16.9.62:/tmp/deploy_release.tar.gz
  if ($LASTEXITCODE -ne 0) { throw "scp 上传失败" }
} finally {
  Remove-Item -Force -ErrorAction SilentlyContinue $tarPath
}

Write-Host "=== 7. 远程解压、修正脚本换行并重建容器 ===" -ForegroundColor Cyan
$remoteCmd = @'
set -e
tar -xzf /tmp/deploy_release.tar.gz -C /opt/dispatch-system
rm -f /tmp/deploy_release.tar.gz
cd /opt/dispatch-system
sed -i 's/\r$//' scripts/backup_sqlite.sh scripts/restore_backup.sh scripts/health_monitor.sh scripts/nginx-dispatch-prod.conf.template docker-compose.yml
chmod +x scripts/backup_sqlite.sh scripts/restore_backup.sh scripts/health_monitor.sh
docker compose build
docker compose up -d
HEALTHY=0
for i in $(seq 1 40); do
  st=$(docker inspect --format '{{.State.Health.Status}}' ers-dispatch-system 2>/dev/null || echo starting)
  if [ "$st" = "healthy" ]; then
    HEALTHY=1
    echo "Container healthy!"
    break
  fi
  sleep 2
done
if [ "$HEALTHY" -ne 1 ]; then
  echo "Container did not become healthy in time (status=$st)"
  docker logs --tail 40 ers-dispatch-system || true
  exit 1
fi
docker ps --filter name=ers-dispatch-system --format "{{.Names}} {{.Status}}"
docker exec ers-dispatch-system node -e "
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/app/data/ers_platform.sqlite', { readOnly: true });
const m = JSON.parse(fs.readFileSync('/app/docs/manuals-manifest.json', 'utf8'));
console.log('DB integrity=' + db.prepare('PRAGMA integrity_check').get().integrity_check + ', engineers=' + db.prepare('SELECT COUNT(*) AS c FROM engineers').get().c);
console.log('Container docs manifest:', m.version, 'count=' + m.count, 'syncedAt=' + m.syncedAt);
"
'@ -replace "`r", ""
$b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($remoteCmd))
ssh -o BatchMode=yes -o ConnectTimeout=20 172.16.9.62 "echo '$b64' | base64 -d | bash"
if ($LASTEXITCODE -ne 0) { throw "远程重建容器或校验失败" }

Write-Host "=== 8. 公网 HTTPS 入口核验 ===" -ForegroundColor Cyan
curl.exe -sf https://dispatch.colibri.com.cn:15081/api/health
Write-Host ""
Write-Host "✅ 正式环境部署与操作手册同步完成！" -ForegroundColor Green
