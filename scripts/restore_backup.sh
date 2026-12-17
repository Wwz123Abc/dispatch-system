#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "用法: $0 <备份文件名或完整路径>"
  echo "示例: $0 ers_auto_2026-12-15_02-30-00.sqlite"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DATA_DIR="${APP_DIR}/data"
BACKUP_DIR="${DATA_DIR}/backups"
DB_FILE="${DATA_DIR}/ers_platform.sqlite"

INPUT="$1"
if [ -f "${INPUT}" ]; then
  SRC_FILE="${INPUT}"
elif [ -f "${BACKUP_DIR}/${INPUT}" ]; then
  SRC_FILE="${BACKUP_DIR}/${INPUT}"
else
  echo "❌ 找不到备份文件: ${INPUT}"
  exit 1
fi

# 校验 SQLite 文件头
HEADER="$(head -c 15 "${SRC_FILE}" 2>/dev/null || true)"
if [ "${HEADER}" != "SQLite format 3" ]; then
  echo "❌ 文件不是有效的 SQLite 数据库: ${SRC_FILE}"
  exit 1
fi

mkdir -p "${BACKUP_DIR}"
STAMP="$(date +%Y-%m-%d_%H-%M-%S)"
PRE_BAK="${BACKUP_DIR}/ers_pre_restore_${STAMP}.sqlite"

cd "${APP_DIR}"
if docker ps --format '{{.Names}}' | grep -qx 'ers-dispatch-system'; then
  echo "▶ 1a. 通过在线热备份留存恢复前完整快照 (含 WAL)..."
  docker exec ers-dispatch-system node -e "
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync('/app/data/ers_platform.sqlite');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.exec(\"VACUUM INTO '/app/data/backups/ers_pre_restore_${STAMP}.sqlite'\");
  "
  echo "✅ 已留存恢复前快照: ${PRE_BAK}"
fi

echo "▶ 1b. 停止容器以安全释放数据库文件锁..."
docker compose stop dispatch-system

if [ ! -f "${PRE_BAK}" ] && [ -f "${DB_FILE}" ]; then
  cp "${DB_FILE}" "${PRE_BAK}"
  [ -f "${DB_FILE}-wal" ] && cp "${DB_FILE}-wal" "${PRE_BAK}-wal" || true
  [ -f "${DB_FILE}-shm" ] && cp "${DB_FILE}-shm" "${PRE_BAK}-shm" || true
  echo "✅ 已留存恢复前快照: ${PRE_BAK}"
fi

echo "▶ 2. 清理旧 WAL/SHM 缓存并覆盖主库..."
rm -f "${DB_FILE}-wal" "${DB_FILE}-shm"
cp "${SRC_FILE}" "${DB_FILE}"
chmod 644 "${DB_FILE}"

echo "▶ 3. 重新启动容器并验证健康状态..."
docker compose up -d dispatch-system
sleep 3
curl -fsS http://127.0.0.1:3080/api/health
echo ""
echo "✅ 数据库已成功恢复自: ${SRC_FILE}"
