import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { db, DB_PATH, writeAuditLog } from './db.js';
import { getLocalDateStr, getLocalDateTimeStr } from '../src/shared/domain.js';

export type BackupSource =
  | 'auto'
  | 'manual'
  | 'cron'
  | 'pre_deploy'
  | 'pre_restore'
  | 'pre_initprod';

export interface BackupConfig {
  enabled: boolean;
  hour: number;
  minute: number;
  retentionDays: number;
  scheduleText: string;
  backupDir: string;
}

export interface BackupItem {
  filename: string;
  source: BackupSource;
  sizeBytes: number;
  createdAt: string;
}

const BACKUP_APP_RE =
  /^ers_(auto|manual)_(\d{4}-\d{2}-\d{2})_(\d{2}-\d{2}-\d{2})(?:_\d{1,3})?\.sqlite$/;
const BACKUP_CRON_RE = /^ers_backup_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.sqlite$/;
const BACKUP_PRE_DEPLOY_RE = /^pre_deploy_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.sqlite$/;
const BACKUP_PRE_OP_ISO_RE =
  /^ers_(pre_restore|pre_initprod)_(\d{4}-\d{2}-\d{2})[_T](\d{2}-\d{2}-\d{2})\.sqlite$/;
const BACKUP_PRE_RESTORE_COMPACT_RE =
  /^ers_pre_restore_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.sqlite$/;

export function parseBackupFilename(
  name: string
): { source: BackupSource; createdAt: string } | null {
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
    return null;
  }
  let m = name.match(BACKUP_APP_RE);
  if (m) {
    return { source: m[1] as BackupSource, createdAt: `${m[2]} ${m[3].replace(/-/g, ':')}` };
  }
  m = name.match(BACKUP_CRON_RE);
  if (m) {
    return { source: 'cron', createdAt: `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` };
  }
  m = name.match(BACKUP_PRE_DEPLOY_RE);
  if (m) {
    return { source: 'pre_deploy', createdAt: `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` };
  }
  m = name.match(BACKUP_PRE_OP_ISO_RE);
  if (m) {
    return { source: m[1] as BackupSource, createdAt: `${m[2]} ${m[3].replace(/-/g, ':')}` };
  }
  m = name.match(BACKUP_PRE_RESTORE_COMPACT_RE);
  if (m) {
    return { source: 'pre_restore', createdAt: `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` };
  }
  return null;
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function getBackupDir(): string {
  const custom = process.env.ERS_BACKUP_DIR?.trim();
  const dir = custom ? path.resolve(custom) : path.join(path.dirname(DB_PATH), 'backups');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function getBackupConfig(): BackupConfig {
  const enabled = process.env.ERS_BACKUP_ENABLED !== 'false';
  const hour = clampInt(process.env.ERS_BACKUP_HOUR, 2, 0, 23);
  const minute = clampInt(process.env.ERS_BACKUP_MINUTE, 30, 0, 59);
  const retentionDays = clampInt(process.env.ERS_BACKUP_RETENTION_DAYS, 30, 1, 365);
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return {
    enabled,
    hour,
    minute,
    retentionDays,
    scheduleText: enabled ? `每日 ${hh}:${mm}` : '已关闭',
    backupDir: getBackupDir(),
  };
}

export function isSafeBackupFilename(name: string): boolean {
  return parseBackupFilename(name) !== null;
}

export function pruneExpiredBackups(retentionDays = getBackupConfig().retentionDays): number {
  const dir = getBackupDir();
  const cutoffMs = Date.now() - retentionDays * 86_400_000;
  let pruned = 0;
    for (const entry of fs.readdirSync(dir)) {
      if (!isSafeBackupFilename(entry)) continue;
      const fullPath = path.join(dir, entry);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && stat.mtimeMs < cutoffMs) {
          fs.unlinkSync(fullPath);
          for (const sidecar of [`${fullPath}-wal`, `${fullPath}-shm`]) {
            try {
              if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
            } catch {
              // ignore
            }
          }
          pruned++;
        }
      } catch {
        // ignore single file unlink errors
      }
    }
  return pruned;
}

function buildUniqueBackupFilename(source: BackupSource, dir: string): string {
  const stamp = getLocalDateTimeStr().replace(' ', '_').replace(/:/g, '-');
  const base = `ers_${source}_${stamp}`;
  let candidate = `${base}.sqlite`;
  let seq = 1;
  while (fs.existsSync(path.join(dir, candidate)) && seq <= 999) {
    candidate = `${base}_${seq}.sqlite`;
    seq++;
  }
  return candidate;
}

export function createBackupSnapshot(
  source: BackupSource,
  operatorName = '系统定时任务',
  operatorRole = 'system'
): BackupItem & { prunedCount: number } {
  const config = getBackupConfig();
  const dir = config.backupDir;
  const filename = buildUniqueBackupFilename(source, dir);
  const targetPath = path.join(dir, filename);

  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
  } catch (err: any) {
    try {
      if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
    } catch {
      // ignore cleanup error
    }
    const cp = db.prepare('PRAGMA wal_checkpoint(TRUNCATE);').get() as { busy?: number } | undefined;
    if (Number(cp?.busy ?? 1) !== 0) {
      throw new Error(`数据库当前有写入占用且 VACUUM INTO 失败，为保证一致性已中止备份：${err?.message || ''}`);
    }
    fs.copyFileSync(DB_PATH, targetPath);
  }

  // 立即对生成后的备份文件做只读完整性校验，拒绝保留损坏快照
  let checkDb: DatabaseSync | null = null;
  try {
    checkDb = new DatabaseSync(targetPath, { readOnly: true });
    const row = checkDb.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
    if (row?.integrity_check !== 'ok') {
      throw new Error(`integrity_check 返回异常: ${row?.integrity_check || 'unknown'}`);
    }
  } catch (verifyErr: any) {
    try {
      checkDb?.close();
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
    } catch {
      // ignore
    }
    throw new Error(`备份文件完整性校验失败，已自动丢弃损坏快照：${verifyErr?.message || ''}`);
  }
  try {
    checkDb.close();
  } catch {
    // ignore
  }

  const stat = fs.statSync(targetPath);
  const prunedCount = pruneExpiredBackups(config.retentionDays);

  writeAuditLog({
    module: '系统运维',
    action: source === 'auto' ? '定时自动备份' : '手动创建备份',
    targetCode: filename,
    detail: `${operatorName} 生成一致性热备份 ${filename}（${stat.size} bytes）${prunedCount > 0 ? `，清理过期备份 ${prunedCount} 个` : ''}`,
    operatorName,
    operatorRole,
  });

  const parsed = parseBackupFilename(filename);
  const createdAt = parsed ? parsed.createdAt : getLocalDateTimeStr();

  return {
    filename,
    source,
    sizeBytes: stat.size,
    createdAt,
    prunedCount,
  };
}

export function listBackupSnapshots(): { backups: BackupItem[]; config: BackupConfig } {
  const config = getBackupConfig();
  const dir = config.backupDir;
  const items: { item: BackupItem; mtimeMs: number }[] = [];

  for (const entry of fs.readdirSync(dir)) {
    const parsed = parseBackupFilename(entry);
    if (!parsed) continue;
    const fullPath = path.join(dir, entry);
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      items.push({
        mtimeMs: stat.mtimeMs,
        item: {
          filename: entry,
          source: parsed.source,
          sizeBytes: stat.size,
          createdAt: parsed.createdAt,
        },
      });
    } catch {
      // ignore unreadable entry
    }
  }

  items.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.item.filename.localeCompare(a.item.filename);
  });

  return {
    backups: items.map((x) => x.item),
    config,
  };
}

export function resolveBackupFilePath(filename: string): string | null {
  if (!isSafeBackupFilename(filename)) return null;
  const dir = path.resolve(getBackupDir());
  const resolved = path.resolve(dir, filename);
  if (!resolved.startsWith(dir + path.sep)) return null;
  if (!fs.existsSync(resolved)) return null;
  try {
    const stat = fs.statSync(resolved);
    return stat.isFile() ? resolved : null;
  } catch {
    return null;
  }
}

export function startBackupScheduler(): { stop: () => void } {
  let lastAutoDate = '';

  const checkAndRun = () => {
    const config = getBackupConfig();
    if (!config.enabled) return;
    const now = new Date();
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const targetMin = config.hour * 60 + config.minute;
    if (nowMin < targetMin || nowMin >= targetMin + 10) return;

    const today = getLocalDateStr(now);
    if (lastAutoDate === today) return;

    try {
      const prefix = `ers_auto_${today}_`;
      const existsToday = fs.readdirSync(config.backupDir).some((f) => f.startsWith(prefix));
      if (existsToday) {
        lastAutoDate = today;
        return;
      }
      const res = createBackupSnapshot('auto', '系统定时任务', 'system');
      lastAutoDate = today;
      console.log(`[ERS Backup] Auto snapshot created: ${res.filename} (${res.sizeBytes} bytes)`);
    } catch (err) {
      console.error('[ERS Backup] Auto backup failed:', err);
    }
  };

  const timer = setInterval(checkAndRun, 30 * 1000);
  timer.unref();
  return {
    stop: () => clearInterval(timer),
  };
}
