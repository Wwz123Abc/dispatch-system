import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { requireAuth } from '../auth.js';
import { writeAuditLog } from '../db.js';
import { buildZipBuffer } from '../zipBuilder.js';
import { ROLE_LABELS, type UserRole } from '../../src/shared/domain.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCS_DIR = path.resolve(__dirname, '..', '..', 'docs');
const WORD_DIR = path.resolve(DOCS_DIR, 'word');

interface ManualCatalogItem {
  id: string;
  title: string;
  shortTitle: string;
  category: string;
  mdFile: string;
  docxFile: string;
  roles: UserRole[];
  recommendedFor: UserRole[];
  summary: string;
  order: number;
}

interface ManifestItem {
  id: string;
  mdFile: string;
  docxFile: string;
  mdSha256: string;
  mdBytes: number;
  docxBytes: number;
  updatedAt: string;
}

interface ManualsManifest {
  version: string;
  syncedAt: string;
  items: ManifestItem[];
}

export interface TocHeading {
  level: number;
  text: string;
  slug: string;
}

function loadCatalog(): ManualCatalogItem[] {
  const catalogPath = path.join(DOCS_DIR, 'manuals-catalog.json');
  if (!fs.existsSync(catalogPath)) return [];
  try {
    const raw = fs.readFileSync(catalogPath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ManualCatalogItem[]) : [];
  } catch {
    return [];
  }
}

function loadManifest(): ManualsManifest {
  const manifestPath = path.join(DOCS_DIR, 'manuals-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { version: 'v2.6.3', syncedAt: '', items: [] };
  }
  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ManualsManifest;
  } catch {
    return { version: 'v2.6.3', syncedAt: '', items: [] };
  }
}

function resolveDocFile(baseDir: string, fileName: string): string | null {
  if (!fileName || fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
    return null;
  }
  const resolved = path.resolve(baseDir, fileName);
  if (!resolved.startsWith(baseDir + path.sep)) return null;
  if (!fs.existsSync(resolved)) return null;
  return resolved;
}

function extractToc(mdContent: string): TocHeading[] {
  const lines = mdContent.split(/\r?\n/);
  const toc: TocHeading[] = [];
  let inCode = false;
  let headingIdx = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const m = trimmed.match(/^(#{2,3})\s+(.+)$/);
    if (!m) continue;
    const level = m[1].length;
    const text = m[2].replace(/`/g, '').replace(/\*\*/g, '').trim();
    toc.push({
      level,
      text,
      slug: `sec-${headingIdx}`,
    });
    headingIdx++;
  }
  return toc;
}

function searchMarkdown(content: string, queryLower: string): { matchCount: number; snippets: string[] } {
  const lines = content.split(/\r?\n/);
  let matchCount = 0;
  const snippets: string[] = [];

  for (const line of lines) {
    const clean = line.trim();
    if (!clean || clean === '---') continue;
    const lower = clean.toLowerCase();
    let idx = lower.indexOf(queryLower);
    if (idx === -1) continue;

    while (idx !== -1) {
      matchCount++;
      idx = lower.indexOf(queryLower, idx + queryLower.length);
    }

    if (snippets.length < 2) {
      const firstIdx = lower.indexOf(queryLower);
      const start = Math.max(0, firstIdx - 24);
      const end = Math.min(clean.length, firstIdx + queryLower.length + 56);
      const rawSnippet = clean.slice(start, end).replace(/[#*`]/g, '');
      snippets.push(`${start > 0 ? '...' : ''}${rawSnippet}${end < clean.length ? '...' : ''}`);
    }
  }
  return { matchCount, snippets };
}

function getBeijingToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function extractLatestDateFromMd(mdPath: string | null): string {
  if (!mdPath) return getBeijingToday();
  try {
    const content = fs.readFileSync(mdPath, 'utf-8');
    const matches = Array.from(content.matchAll(/^##\s+(\d{4}-\d{2}-\d{2})\b/gm)).map((m) => m[1]);
    if (matches.length > 0) {
      return matches.sort().reverse()[0];
    }
  } catch {
    // ignore and fall back to today
  }
  return getBeijingToday();
}

function resolveDisplayNames(item: ManualCatalogItem) {
  if (item.id === 'changelog') {
    const today = getBeijingToday();
    return {
      title: `系统更新日志-${today}`,
      shortTitle: `系统更新日志（${today}）`,
      mdFile: `系统更新日志-${today}.md`,
      docxFile: `系统更新日志-${today}.docx`,
    };
  }
  if (item.id === 'changelog-report') {
    const latestDate = extractLatestDateFromMd(resolveDocFile(DOCS_DIR, item.mdFile));
    return {
      title: `更新日志-${latestDate}`,
      shortTitle: `更新日志-${latestDate}`,
      mdFile: `更新日志-${latestDate}.md`,
      docxFile: `更新日志-${latestDate}.docx`,
    };
  }
  return {
    title: item.title,
    shortTitle: item.shortTitle,
    mdFile: item.mdFile,
    docxFile: item.docxFile,
  };
}

function buildManualMeta(
  item: ManualCatalogItem,
  role: UserRole,
  manifestMap: Map<string, ManifestItem>
) {
  const m = manifestMap.get(item.id);
  const mdPath = resolveDocFile(DOCS_DIR, item.mdFile);
  const docxPath = resolveDocFile(WORD_DIR, item.docxFile);
  const mdStat = mdPath ? fs.statSync(mdPath) : null;
  const docxStat = docxPath ? fs.statSync(docxPath) : null;
  const recommended = item.recommendedFor.includes(role);
  const display = resolveDisplayNames(item);

  return {
    id: item.id,
    title: display.title,
    shortTitle: display.shortTitle,
    category: item.category,
    summary: item.summary,
    mdFile: display.mdFile,
    docxFile: display.docxFile,
    order: item.order,
    recommended,
    updatedAt: m?.updatedAt || (mdStat ? mdStat.mtime.toISOString().slice(0, 16).replace('T', ' ') : ''),
    mdBytes: m?.mdBytes ?? mdStat?.size ?? 0,
    docxBytes: m?.docxBytes ?? docxStat?.size ?? 0,
    hasDocx: Boolean(docxPath),
  };
}

export const manualsRouter = Router();

// 1. 获取当前角色可见手册目录（支持全文检索 ?q=）
manualsRouter.get('/manuals', requireAuth, (req, res) => {
  const role = req.user!.role;
  const q = String(req.query.q || '').trim();
  const qLower = q.toLowerCase();

  const catalog = loadCatalog();
  const manifest = loadManifest();
  const manifestMap = new Map(manifest.items.map((x) => [x.id, x]));

  const visible = catalog
    .filter((item) => item.roles.includes(role))
    .sort((a, b) => {
      const recA = a.recommendedFor.includes(role) ? 0 : 1;
      const recB = b.recommendedFor.includes(role) ? 0 : 1;
      if (recA !== recB) return recA - recB;
      return a.order - b.order;
    });

  const manuals = visible
    .map((item) => {
      const meta = buildManualMeta(item, role, manifestMap);
      if (!qLower) {
        return { ...meta, matchCount: 0, snippets: [] as string[] };
      }
      const mdPath = resolveDocFile(DOCS_DIR, item.mdFile);
      const content = mdPath ? fs.readFileSync(mdPath, 'utf8') : '';
      const display = resolveDisplayNames(item);
      const titleHit =
        display.title.toLowerCase().includes(qLower) ||
        display.mdFile.toLowerCase().includes(qLower) ||
        item.summary.toLowerCase().includes(qLower);
      const bodyHit = searchMarkdown(content, qLower);
      const totalHits = bodyHit.matchCount + (titleHit ? 1 : 0);
      return {
        ...meta,
        matchCount: totalHits,
        snippets: bodyHit.snippets.length > 0 ? bodyHit.snippets : titleHit ? [item.summary] : [],
      };
    })
    .filter((m) => (!qLower ? true : m.matchCount > 0));

  res.json({
    version: manifest.version || 'v2.6.3',
    syncedAt: manifest.syncedAt || '',
    query: q,
    manuals,
  });
});

// 2. 按当前登录角色动态打包下载全部可见 Word 手册 (.zip)
//    注意：必须注册在 /manuals/:id 之前
manualsRouter.get('/manuals/bundle.zip', requireAuth, (req, res) => {
  const role = req.user!.role;
  const catalog = loadCatalog();
  const manifest = loadManifest();

  const allowed = catalog
    .filter((item) => item.roles.includes(role))
    .sort((a, b) => a.order - b.order);

  const entries: { name: string; data: Buffer; mtime?: Date }[] = [];
  for (const item of allowed) {
    const docxPath = resolveDocFile(WORD_DIR, item.docxFile);
    if (!docxPath) continue;
    const stat = fs.statSync(docxPath);
    const display = resolveDisplayNames(item);
    entries.push({
      name: display.docxFile,
      data: fs.readFileSync(docxPath),
      mtime: stat.mtime,
    });
  }

  if (entries.length === 0) {
    res.status(404).json({ error: '当前角色暂无可导出的操作手册文件' });
    return;
  }

  const zipBuf = buildZipBuffer(entries);
  const roleLabel = ROLE_LABELS[role] || role;
  const ver = manifest.version || 'v2.6.3';
  const downloadName = `工程资源调度系统-操作手册(${roleLabel})-${ver}.zip`;

  writeAuditLog({
    module: '帮助与手册',
    action: '打包下载操作手册',
    targetCode: role,
    detail: `${req.user!.displayName} (${role}) 打包下载了当前角色可见的 ${entries.length} 份 Word 手册 [IP: ${req.ip || 'unknown'}]`,
    operatorName: req.user!.displayName,
    operatorRole: role,
  });

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="manuals-${role}.zip"; filename*=UTF-8''${encodeURIComponent(downloadName)}`
  );
  res.send(zipBuf);
});

// 3. 获取单篇手册正文与章节目录 (TOC)
manualsRouter.get('/manuals/:id', requireAuth, (req, res) => {
  const rawId = String(req.params.id || '').trim();
  const catalog = loadCatalog();
  const item = catalog.find((x) => x.id === rawId);
  if (!item) {
    res.status(404).json({ error: '未找到指定的操作手册' });
    return;
  }
  const role = req.user!.role;
  if (!item.roles.includes(role)) {
    res.status(403).json({ error: '权限不足：当前账号角色无权查阅该手册' });
    return;
  }
  const mdPath = resolveDocFile(DOCS_DIR, item.mdFile);
  if (!mdPath) {
    res.status(404).json({ error: '手册源文件缺失，请联系系统管理员' });
    return;
  }

  const manifest = loadManifest();
  const manifestMap = new Map(manifest.items.map((x) => [x.id, x]));
  const content = fs.readFileSync(mdPath, 'utf8');
  const toc = extractToc(content);

  res.json({
    manual: buildManualMeta(item, role, manifestMap),
    content,
    toc,
    version: manifest.version || 'v2.6.3',
    syncedAt: manifest.syncedAt || '',
  });
});

// 4. 下载单篇 Word (.docx) 手册
manualsRouter.get('/manuals/:id/docx', requireAuth, (req, res) => {
  const rawId = String(req.params.id || '').trim();
  const catalog = loadCatalog();
  const item = catalog.find((x) => x.id === rawId);
  if (!item) {
    res.status(404).json({ error: '未找到指定的操作手册' });
    return;
  }
  const role = req.user!.role;
  if (!item.roles.includes(role)) {
    res.status(403).json({ error: '权限不足：当前账号角色无权导出该手册' });
    return;
  }
  const docxPath = resolveDocFile(WORD_DIR, item.docxFile);
  if (!docxPath) {
    res.status(404).json({ error: 'Word 手册文件尚未生成，请联系管理员执行文档同步' });
    return;
  }

  const display = resolveDisplayNames(item);

  writeAuditLog({
    module: '帮助与手册',
    action: '导出Word手册',
    targetCode: item.id,
    detail: `${req.user!.displayName} (${role}) 导出了手册《${display.docxFile}》[IP: ${req.ip || 'unknown'}]`,
    operatorName: req.user!.displayName,
    operatorRole: role,
  });

  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${item.id}.docx"; filename*=UTF-8''${encodeURIComponent(display.docxFile)}`
  );
  res.sendFile(docxPath);
});
