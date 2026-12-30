#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/opt/dispatch-system"
LOG_FILE="${APP_DIR}/backups/monitor.log"
BACKUP_DIR="${APP_DIR}/data/backups"
CERT_FILE="/etc/ssl/dispatch/fullchain.pem"

mkdir -p "$(dirname "${LOG_FILE}")"
if [ -f "${LOG_FILE}" ] && [ "$(stat -c%s "${LOG_FILE}" 2>/dev/null || echo 0)" -ge 2097152 ]; then
  mv -f "${LOG_FILE}" "${LOG_FILE}.1"
fi

log() {
  echo "[$(date '+%F %T')] $*" >> "${LOG_FILE}"
}

# 1. 容器与本地健康探测（连续两次失败则自动尝试拉起容器）
HEALTH_OK=1
if ! curl -sf --max-time 5 http://127.0.0.1:3080/api/health >/dev/null 2>&1; then
  sleep 5
  if ! curl -sf --max-time 5 http://127.0.0.1:3080/api/health >/dev/null 2>&1; then
    log "[ALERT] /api/health 连续探测失败，尝试自动重建/拉起 ers-dispatch-system..."
    cd "${APP_DIR}" && docker compose up -d dispatch-system >> "${LOG_FILE}" 2>&1 || true
    sleep 5
    if curl -sf --max-time 5 http://127.0.0.1:3080/api/health >/dev/null 2>&1; then
      log "[RECOVERED] ers-dispatch-system 自动拉起恢复成功"
    else
      HEALTH_OK=0
      log "[CRITICAL] ers-dispatch-system 自动拉起后仍不可用，请立即人工排查！"
    fi
  fi
fi

# 2. 根分区磁盘使用率检查
DISK_USE=$(df -P / | awk 'NR==2 {gsub(/%/,"",$5); print $5}')
if [ -n "${DISK_USE}" ] && [ "${DISK_USE}" -ge 85 ]; then
  log "[WARN] 根分区磁盘使用率已达 ${DISK_USE}%，请及时清理冗余文件"
fi

# 3. TLS 证书有效期检查（剩余不足 30 天告警）
if [ -f "${CERT_FILE}" ]; then
  END_DATE=$(openssl x509 -in "${CERT_FILE}" -noout -enddate 2>/dev/null | cut -d= -f2 || true)
  if [ -n "${END_DATE}" ]; then
    END_TS=$(date -d "${END_DATE}" +%s 2>/dev/null || echo 0)
    NOW_TS=$(date +%s)
    DAYS_LEFT=$(( (END_TS - NOW_TS) / 86400 ))
    if [ "${DAYS_LEFT}" -lt 30 ]; then
      log "[WARN] HTTPS 证书 ${CERT_FILE} 剩余有效期仅 ${DAYS_LEFT} 天（到期时间: ${END_DATE}）"
    fi
  fi
fi

# 4. 最近 26 小时内是否存在有效备份文件
RECENT_BAK=$(find "${BACKUP_DIR}" -maxdepth 1 \( -name 'ers_auto_*.sqlite' -o -name 'ers_backup_*.sqlite' \) -mmin -1560 2>/dev/null | head -n 1 || true)
if [ -z "${RECENT_BAK}" ]; then
  log "[WARN] 最近 26 小时内未检测到新的定时备份文件，请检查 cron 与应用定时备份"
fi

if [ "${HEALTH_OK}" -eq 1 ]; then
  log "[OK] health=up disk=${DISK_USE}% cert_days=${DAYS_LEFT:-unknown}"
else
  log "[FAIL] health=down disk=${DISK_USE}% cert_days=${DAYS_LEFT:-unknown}"
  exit 1
fi
