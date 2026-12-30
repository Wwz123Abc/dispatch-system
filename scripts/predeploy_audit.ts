import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

interface Finding {
  severity: 'FAIL' | 'WARN';
  rule: string;
  file: string;
  line?: number;
  message: string;
}

function walkTsFiles(dir: string): string[] {
  const absDir = path.join(REPO_ROOT, dir);
  if (!fs.existsSync(absDir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(rel));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(rel.replace(/\\/g, '/'));
    }
  }
  return out;
}

function runGit(args: string[]): string {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).replace(/[\r\n]+$/, '');
  } catch {
    return '';
  }
}

function getChangedFiles(baseRef?: string): string[] {
  const files = new Set<string>();
  if (baseRef) {
    const diffOut = runGit(['diff', '--name-only', `${baseRef}...HEAD`]);
    for (const f of diffOut.split(/\r?\n/)) {
      if (f.trim()) files.add(f.trim().replace(/\\/g, '/'));
    }
  }
  const statusOut = runGit(['status', '--porcelain']);
  for (const line of statusOut.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const rawPath = line.length > 3 ? line.slice(3).trim() : '';
    const cleanPath = rawPath.includes(' -> ') ? rawPath.split(' -> ').pop()!.trim() : rawPath;
    if (cleanPath) files.add(cleanPath.replace(/^"|"$/g, '').replace(/\\/g, '/'));
  }
  return Array.from(files).sort();
}

/**
 * Strip // and /* *\/ comments using TypeScript's parser while keeping line numbers intact
 * (immune to RegExp literals containing quotes such as /[`*]/g).
 */
function stripCommentsPreserveLines(src: string, fileName = 'file.tsx'): string {
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const chars = src.split('');
  const visitedLead = new Set<number>();
  const visitedTrail = new Set<number>();
  const maskRange = (pos: number, end: number) => {
    for (let i = pos; i < end; i++) {
      if (chars[i] !== '\r' && chars[i] !== '\n') chars[i] = ' ';
    }
  };
  const visit = (node: ts.Node) => {
    if (!visitedLead.has(node.pos)) {
      visitedLead.add(node.pos);
      for (const r of ts.getLeadingCommentRanges(src, node.pos) || []) maskRange(r.pos, r.end);
    }
    if (!visitedTrail.has(node.end)) {
      visitedTrail.add(node.end);
      for (const r of ts.getTrailingCommentRanges(src, node.end) || []) maskRange(r.pos, r.end);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!visitedLead.has(sf.endOfFileToken.pos)) {
    for (const r of ts.getLeadingCommentRanges(src, sf.endOfFileToken.pos) || []) maskRange(r.pos, r.end);
  }
  return chars.join('');
}

/**
 * Multi-line, string/nesting-aware call argument counter for `fnName(...)`.
 * Skips `function fnName(...)` declarations.
 */
function findCallsWithArgCount(
  strippedCode: string,
  fnName: string
): { line: number; argCount: number }[] {
  const results: { line: number; argCount: number }[] = [];
  const callRx = new RegExp(`\\b${fnName}\\s*\\(`, 'g');
  let m: RegExpExecArray | null;

  while ((m = callRx.exec(strippedCode)) !== null) {
    // Skip function declarations like `function fnName(`
    const prefix = strippedCode.slice(Math.max(0, m.index - 20), m.index);
    if (/\bfunction\s+$/.test(prefix)) continue;

    const line = strippedCode.slice(0, m.index).split(/\r?\n/).length;
    const openParenIdx = strippedCode.indexOf('(', m.index);
    let parenDepth = 0;
    let braceDepth = 0;
    let bracketDepth = 0;
    let argCount = 0;
    let hasContent = false;
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;

    for (let i = openParenIdx; i < strippedCode.length; i++) {
      const ch = strippedCode[i];
      if (inSingle || inDouble || inTemplate) {
        if (ch === '\\') {
          i++;
          continue;
        }
        if (inSingle && ch === "'") inSingle = false;
        else if (inDouble && ch === '"') inDouble = false;
        else if (inTemplate && ch === '`') inTemplate = false;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        if (parenDepth === 1) hasContent = true;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        if (parenDepth === 1) hasContent = true;
        continue;
      }
      if (ch === '`') {
        inTemplate = true;
        if (parenDepth === 1) hasContent = true;
        continue;
      }
      if (ch === '(') {
        parenDepth++;
        if (parenDepth > 1) hasContent = true;
        continue;
      }
      if (ch === ')') {
        parenDepth--;
        if (parenDepth === 0) {
          // Handle trailing comma like fn(a, b,)
          const innerTrim = strippedCode.slice(openParenIdx + 1, i).trim();
          const finalCount = !hasContent
            ? 0
            : innerTrim.endsWith(',')
            ? argCount
            : argCount + 1;
          results.push({ line, argCount: finalCount });
          break;
        }
        continue;
      }
      if (ch === '{') {
        braceDepth++;
        if (parenDepth === 1) hasContent = true;
        continue;
      }
      if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        continue;
      }
      if (ch === '[') {
        bracketDepth++;
        if (parenDepth === 1) hasContent = true;
        continue;
      }
      if (ch === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1);
        continue;
      }
      if (parenDepth === 1 && braceDepth === 0 && bracketDepth === 0) {
        if (ch === ',') {
          argCount++;
        } else if (!/\s/.test(ch)) {
          hasContent = true;
        }
      }
    }
  }
  return results;
}

function main() {
  const args = process.argv.slice(2);
  let baseRef: string | undefined;
  let strictDocs = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--base' && args[i + 1]) {
      baseRef = args[i + 1];
      i++;
    } else if (args[i] === '--strict-docs') {
      strictDocs = true;
    }
  }

  const findings: Finding[] = [];
  const changedFiles = getChangedFiles(baseRef);

  // H1: Production SQLite protection
  const dbTracked = runGit(['status', '--porcelain', '--', 'data/ers_platform.sqlite', 'data/ers_platform.sqlite-wal', 'data/ers_platform.sqlite-shm']);
  if (dbTracked) {
    findings.push({
      severity: 'FAIL',
      rule: 'H1-PROD-DB-GUARD',
      file: 'data/ers_platform.sqlite',
      message: '严禁修改或暂存正式 SQLite 数据库文件（测试必须使用独立临时 ERS_DB_PATH）',
    });
  }

  const serverFiles = walkTsFiles('server').filter((f) => f !== 'server/verify.ts');
  const srcFiles = walkTsFiles('src');

  // H2: Single-source-of-truth guard for duplicated high-risk helpers
  const singletonFns: { name: string; rx: RegExp; allowed: string }[] = [
    { name: 'parseCsvRow / parseAttCsvRow', rx: /\b(?:function\s+parse(?:Att)?CsvRow|const\s+parse(?:Att)?CsvRow\s*=)/, allowed: 'server/helpers.ts' },
    { name: 'splitCsvRecords', rx: /\b(?:function\s+splitCsvRecords|const\s+splitCsvRecords\s*=)/, allowed: 'server/helpers.ts' },
    { name: 'isValidMonthCode', rx: /\bfunction\s+isValidMonthCode\b/, allowed: 'server/helpers.ts' },
    { name: 'parseSafeInt / clampInt', rx: /\bfunction\s+(?:parseSafeInt|clampInt)\b/, allowed: 'server/helpers.ts' },
    { name: 'safeJsonArray / safeParseJsonArray', rx: /\bfunction\s+safe(?:Parse)?JsonArray\b/, allowed: 'server/helpers.ts' },
    { name: 'getTimesheetAffectedMonths', rx: /\bfunction\s+getTimesheetAffectedMonths\b/, allowed: 'server/helpers.ts' },
    { name: 'syncAutoSettledDispatchHours', rx: /\bfunction\s+syncAutoSettledDispatchHours\b/, allowed: 'server/dispatchLifecycle.ts' },
  ];

  for (const file of serverFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    const stripped = stripCommentsPreserveLines(content);
    const lines = stripped.split(/\r?\n/);

    // Check singleton functions
    for (const sf of singletonFns) {
      if (file === sf.allowed) continue;
      lines.forEach((line, idx) => {
        if (sf.rx.test(line)) {
          findings.push({
            severity: 'FAIL',
            rule: 'H2-SINGLE-SOURCE-HELPER',
            file,
            line: idx + 1,
            message: `检测到重复定义高风险基础函数 ${sf.name}，请统一从 ${sf.allowed} 导入复用`,
          });
        }
      });
    }

    // Check is_auto_settled = 1 writes outside canonical lifecycle module
    if (!['server/dispatchLifecycle.ts', 'server/db.ts'].includes(file)) {
      let autoSettleWrites = 0;
      lines.forEach((line, idx) => {
        if (
          /\bis_auto_settled\s*=\s*1\b/.test(line) &&
          !/\b(?:WHERE|AND|OR|WHEN|CASE)\b[^;\n]*\bis_auto_settled\s*=\s*1\b/i.test(line)
        ) {
          autoSettleWrites++;
          // Allowed exception: single-dispatch reassign split in projectsAndDispatch.ts
          if (file !== 'server/routes/projectsAndDispatch.ts' || autoSettleWrites > 1) {
            findings.push({
              severity: 'FAIL',
              rule: 'H2-AUTO-SETTLE-SSOT',
              file,
              line: idx + 1,
              message: '检测到散落的 is_auto_settled = 1 写入，请收敛到 server/dispatchLifecycle.ts 统一内核',
            });
          }
        }
      });
    }

    // H3: syncEngineerWeekOverDispatchStatus must propagate operatorRole in routes / balance (multi-line safe)
    if (file.startsWith('server/routes/') || file === 'server/masterPlanBalance.ts') {
      for (const call of findCallsWithArgCount(stripped, 'syncEngineerWeekOverDispatchStatus')) {
        if (call.argCount < 3) {
          findings.push({
            severity: 'FAIL',
            rule: 'H3-OVERDISPATCH-ROLE-PROPAGATION',
            file,
            line: call.line,
            message: `syncEngineerWeekOverDispatchStatus 调用缺少第 3 参数 operatorRole（当前仅 ${call.argCount} 参），会导致管理员在锁月场景被按 pm 跳过同步`,
          });
        }
      }
    }

    // H4: Guard raw Number(req.query.*) / parseInt(req.query.*) for pagination/IDs in routes
    if (file.startsWith('server/routes/')) {
      lines.forEach((line, idx) => {
        const m = /\b(?:Number|parseInt)\(\s*req\.query\.([a-zA-Z0-9_]+)/.exec(line);
        if (m && ['limit', 'offset', 'projectId', 'engineerId', 'horizon', 'retainDays', 'page', 'pageSize'].includes(m[1])) {
          findings.push({
            severity: 'FAIL',
            rule: 'H4-SAFE-QUERY-PARSING',
            file,
            line: idx + 1,
            message: `查询参数 req.query.${m[1]} 禁止直接 Number/parseInt(...) 解析，请统一使用 parseSafeInt / parseOptionalPositiveInt`,
          });
        }
      });
    }
  }

  // H5: Frontend XSS / eval / blocking native dialog guard
  for (const file of srcFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    const stripped = stripCommentsPreserveLines(content);
    const lines = stripped.split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (/\b(?:eval|Function)\s*\(|dangerouslySetInnerHTML|\.innerHTML\s*=/.test(line)) {
        findings.push({
          severity: 'FAIL',
          rule: 'H5-FRONTEND-XSS-GUARD',
          file,
          line: idx + 1,
          message: `检测到高风险前端代码注入原语：${line.trim().slice(0, 80)}`,
        });
      }
      if (/\bwindow\.(?:confirm|alert|prompt)\s*\(/.test(line)) {
        findings.push({
          severity: 'FAIL',
          rule: 'H5-NO-NATIVE-DIALOG',
          file,
          line: idx + 1,
          message: `禁止使用浏览器原生阻塞弹窗（请改用 ActionDialog 组件）：${line.trim().slice(0, 80)}`,
        });
      }
    });
  }

  // H6: Changelog sync check when code changed
  const codeChanged = changedFiles.some(
    (f) => f.startsWith('server/') || f.startsWith('src/') || f.startsWith('scripts/')
  );
  const changelogChanged = changedFiles.includes('docs/CHANGELOG.md');
  if (codeChanged && !changelogChanged) {
    findings.push({
      severity: strictDocs ? 'FAIL' : 'WARN',
      rule: 'H6-CHANGELOG-SYNC',
      file: 'docs/CHANGELOG.md',
      message: '检测到 server/src/scripts 变更但尚未更新 docs/CHANGELOG.md（发布前须同步更新并执行 docs:sync + docs:check）',
    });
  }

  // Adversarial Review Surface Summary
  const changedRoutes = changedFiles.filter((f) => f.startsWith('server/routes/'));
  const changedCore = changedFiles.filter((f) => f.startsWith('server/') && !f.startsWith('server/routes/') && f !== 'server/verify.ts');
  const changedUi = changedFiles.filter((f) => f.startsWith('src/'));

  console.log('================================================================');
  console.log('  ERS 发布前 Diff 对抗性审查门禁 (Pre-Deploy Adversarial Audit)');
  console.log('================================================================');
  console.log(`变更文件总数: ${changedFiles.length}（后端路由 ${changedRoutes.length} / 后端核心 ${changedCore.length} / 前端 ${changedUi.length}）`);
  if (changedFiles.length > 0) {
    console.log('变更清单:');
    for (const f of changedFiles.slice(0, 30)) {
      console.log(`  - ${f}`);
    }
    if (changedFiles.length > 30) {
      console.log(`  ... 其余 ${changedFiles.length - 30} 个文件`);
    }
  }

  console.log('\n[发布前 5 项对抗性人工复核清单]');
  console.log('  [ ] 1. RBAC / IDOR：新增或修改的接口是否校验了角色、PM 本人项目归属及非本人越权审批？');
  console.log('  [ ] 2. 锁月 / 终态保护：涉及归档/终止/退组/改派/报工的改动是否覆盖已锁考勤与已确认月结？');
  console.log('  [ ] 3. 事务原子性：多表写操作是否在事务内完成，且提交后同步是否透传 operatorRole？');
  console.log('  [ ] 4. 历史数据兼容：Schema/迁移改动是否在旧库与新库上均幂等可重入？');
  console.log('  [ ] 5. 前端实机冒烟：npm run test:smoke（隔离临时库真实浏览器主流程）是否全部通过？');

  const fails = findings.filter((f) => f.severity === 'FAIL');
  const warns = findings.filter((f) => f.severity === 'WARN');

  console.log('\n[自动化硬不变量检查结果]');
  if (findings.length === 0) {
    console.log('  ✅ 全部 6 项硬不变量检查通过（0 阻塞项，0 警告项）。');
  } else {
    for (const f of findings) {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      console.log(`  [${f.severity}] (${f.rule}) ${loc} -> ${f.message}`);
    }
  }

  if (fails.length > 0) {
    console.error(`\n❌ 发布前对抗性审查未通过：共 ${fails.length} 项阻塞缺陷，${warns.length} 项警告。`);
    process.exit(1);
  }
  console.log(`\n✅ 发布前自动化审查通过（0 阻塞项，${warns.length} 项警告）。`);
}

main();
