#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/opt/dispatch-system"
DATA_DIR="${APP_DIR}/data"
PRIMARY_BACKUP_DIR="${DATA_DIR}/backups"
SECONDARY_BACKUP_DIR="/home/ehr/backups/dispatch-system"
LOG_FILE="${APP_DIR}/backups/backup.log"

mkdir -p "${PRIMARY_BACKUP_DIR}" "${SECONDARY_BACKUP_DIR}" "$(dirname "${LOG_FILE}")"
chmod 700 "${SECONDARY_BACKUP_DIR}"

# 日志文件超过 2MB 自动轮转
if [ -f "${LOG_FILE}" ] && [ "$(stat -c%s "${LOG_FILE}" 2>/dev/null || echo 0)" -ge 2097152 ]; then
  mv -f "${LOG_FILE}" "${LOG_FILE}.1"
fi

STAMP="$(date +%Y%m%d_%H%M%S)"
DAY_OF_MONTH="$(date +%d)"
FILENAME="ers_backup_${STAMP}.sqlite"
BACKUP_IN_CONTAINER="/app/data/backups/${FILENAME}"
PRIMARY_FILE="${PRIMARY_BACKUP_DIR}/${FILENAME}"
SECONDARY_FILE="${SECONDARY_BACKUP_DIR}/${FILENAME}"

# 1. 容器内执行 WAL 截断 + VACUUM INTO 热备份 + 立即只读完整性校验
docker exec ers-dispatch-system node -e "
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/app/data/ers_platform.sqlite');
db.exec('PRAGMA busy_timeout = 10000;');
db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
db.exec(\"VACUUM INTO '${BACKUP_IN_CONTAINER}'\");
db.close();
const chk = new DatabaseSync('${BACKUP_IN_CONTAINER}', { readOnly: true });
const row = chk.prepare('PRAGMA integrity_check').get();
const engCnt = chk.prepare('SELECT COUNT(*) AS c FROM engineers').get().c;
chk.close();
if (!row || row.integrity_check !== 'ok') {
  try { fs.unlinkSync('${BACKUP_IN_CONTAINER}'); } catch {}
  throw new Error('integrity_check failed: ' + JSON.stringify(row));
}
console.log('Verified backup integrity=ok, engineers=' + engCnt);
"

# 2. 收敛主备份权限并生成 SHA-256 校验文件
if [ -f "${PRIMARY_FILE}" ]; then
  sudo -n chown ehr:ehr "${PRIMARY_FILE}" 2>/dev/null || true
  sudo -n chmod 600 "${PRIMARY_FILE}" 2>/dev/null || chmod 600 "${PRIMARY_FILE}" 2>/dev/null || true
  sha256sum "${PRIMARY_FILE}" > "${PRIMARY_FILE}.sha256" 2>/dev/null || sudo -n sh -c "sha256sum '${PRIMARY_FILE}' > '${PRIMARY_FILE}.sha256'"
  sudo -n chown ehr:ehr "${PRIMARY_FILE}.sha256" 2>/dev/null || true
  sudo -n chmod 600 "${PRIMARY_FILE}.sha256" 2>/dev/null || chmod 600 "${PRIMARY_FILE}.sha256" 2>/dev/null || true
fi

# 3. 同步独立二级异目录灾备副本（含月度长期快照）
sudo -n cp "${PRIMARY_FILE}" "${SECONDARY_FILE}" 2>/dev/null || cp "${PRIMARY_FILE}" "${SECONDARY_FILE}"
sudo -n chown ehr:ehr "${SECONDARY_FILE}" 2>/dev/null || true
chmod 600 "${SECONDARY_FILE}"
sha256sum "${SECONDARY_FILE}" > "${SECONDARY_FILE}.sha256"
chmod 600 "${SECONDARY_FILE}.sha256"

if [ "${DAY_OF_MONTH}" = "01" ]; then
  MONTHLY_FILE="${SECONDARY_BACKUP_DIR}/ers_monthly_$(date +%Y%m).sqlite"
  if [ ! -f "${MONTHLY_FILE}" ]; then
    cp "${SECONDARY_FILE}" "${MONTHLY_FILE}"
    chmod 600 "${MONTHLY_FILE}"
  fi
fi

# 4. 备份关键安全配置（JWT 密钥、docker-compose、Nginx 站点配置）
CFG_TAR="${SECONDARY_BACKUP_DIR}/config_latest.tar.gz"
TMP_CFG_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_CFG_DIR}"' EXIT
sudo -n cp "${DATA_DIR}/.jwt_secret" "${TMP_CFG_DIR}/.jwt_secret" 2>/dev/null || true
sudo -n chown ehr:ehr "${TMP_CFG_DIR}/.jwt_secret" 2>/dev/null || true
cp "${APP_DIR}/docker-compose.yml" "${TMP_CFG_DIR}/docker-compose.yml" 2>/dev/null || true
cp /etc/nginx/sites-available/dispatch-prod "${TMP_CFG_DIR}/nginx-dispatch-prod.conf" 2>/dev/null || true
tar -czf "${CFG_TAR}" -C "${TMP_CFG_DIR}" .
chmod 600 "${CFG_TAR}"

# 5. 留存清理：主目录保留 30 天（含发版前快照），二级目录常规快照保留 60 天，月度快照保留 365 天
find "${PRIMARY_BACKUP_DIR}" \( -name 'ers_backup_*.sqlite' -o -name 'ers_backup_*.sqlite.sha256' -o -name 'pre_deploy_*.sqlite' \) -mtime +30 -delete 2>/dev/null || \
  sudo -n find "${PRIMARY_BACKUP_DIR}" \( -name 'ers_backup_*.sqlite' -o -name 'ers_backup_*.sqlite.sha256' -o -name 'pre_deploy_*.sqlite' \) -mtime +30 -delete
find "${SECONDARY_BACKUP_DIR}" \( -name 'ers_backup_*.sqlite' -o -name 'ers_backup_*.sqlite.sha256' \) -mtime +60 -delete
find "${SECONDARY_BACKUP_DIR}" -name 'ers_monthly_*.sqlite' -mtime +365 -delete

echo "[$(date '+%F %T')] Backup ok: ${FILENAME} (primary + secondary + sha256 + config)"
