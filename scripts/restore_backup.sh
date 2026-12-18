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
SECONDARY_DIR="/home/ehr/backups/dispatch-system"
DB_FILE="${DATA_DIR}/ers_platform.sqlite"

INPUT="$1"
if [ -f "${INPUT}" ]; then
  SRC_FILE="${INPUT}"
elif [ -f "${BACKUP_DIR}/${INPUT}" ]; then
  SRC_FILE="${BACKUP_DIR}/${INPUT}"
elif [ -f "${SECONDARY_DIR}/${INPUT}" ]; then
  SRC_FILE="${SECONDARY_DIR}/${INPUT}"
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

# 使用容器内 Node SQLite 只读校验备份完整性
TMP_CHECK="/tmp/ers_restore_check_$$.sqlite"
cp "${SRC_FILE}" "${TMP_CHECK}"
trap 'rm -f "${TMP_CHECK}"' EXIT
docker run --rm -v "${TMP_CHECK}:/check.sqlite:ro" node:24-slim node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/check.sqlite', { readOnly: true });
const row = db.prepare('PRAGMA integrity_check').get();
if (!row || row.integrity_check !== 'ok') {
  throw new Error('integrity_check failed: ' + JSON.stringify(row));
}
console.log('SQLite integrity_check = ok');
"

mkdir -p "${BACKUP_DIR}"
STAMP="$(date +%Y-%m-%d_%H-%M-%S)"
PRE_BAK="${BACKUP_DIR}/ers_pre_restore_${STAMP}.sqlite"

cd "${APP_DIR}"
echo "▶ 1. 停止容器以安全释放数据库文件锁（避免恢复期间并发写入）..."
docker compose stop dispatch-system

if [ -f "${DB_FILE}" ]; then
  cp "${DB_FILE}" "${PRE_BAK}"
  [ -f "${DB_FILE}-wal" ] && cp "${DB_FILE}-wal" "${PRE_BAK}-wal" || true
  [ -f "${DB_FILE}-shm" ] && cp "${DB_FILE}-shm" "${PRE_BAK}-shm" || true
  chmod 600 "${PRE_BAK}"* || true
  echo "✅ 已留存恢复前完整快照: ${PRE_BAK}"
fi

echo "▶ 2. 清理旧 WAL/SHM 缓存并覆盖主库..."
rm -f "${DB_FILE}-wal" "${DB_FILE}-shm"
cp "${SRC_FILE}" "${DB_FILE}"
chmod 600 "${DB_FILE}"

echo "▶ 3. 重新启动容器并验证健康状态..."
docker compose up -d dispatch-system
sleep 3
curl -fsS http://127.0.0.1:3080/api/health
echo ""
echo "✅ 数据库已成功恢复自: ${SRC_FILE}"
