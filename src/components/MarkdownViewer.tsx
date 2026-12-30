import React from 'react';

interface MarkdownViewerProps {
  content: string;
  highlightQuery?: string;
  onNavigateManual?: (mdFileName: string) => void;
}

function renderHighlightedText(text: string, query: string): React.ReactNode {
  const q = query.trim();
  if (!q) return text;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(${escaped})`, 'ig');
  const parts = text.split(regex);
  if (parts.length === 1) return text;
  const qLower = q.toLowerCase();
  return parts.map((part, idx) =>
    part.toLowerCase() === qLower ? (
      <mark key={idx} className="bg-amber-200/80 text-slate-900 rounded px-0.5">
        {part}
      </mark>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    )
  );
}

function renderInline(
  text: string,
  highlightQuery: string,
  onNavigateManual?: (mdFileName: string) => void
): React.ReactNode[] {
  // 先保护行内代码 `...`，再按 <br> 拆分换行
  const codePlaceholders: string[] = [];
  const safeText = text.replace(/`[^`]+`/g, (m) => {
    const token = `\u0000CODE${codePlaceholders.length}\u0000`;
    codePlaceholders.push(m);
    return token;
  });
  const segments = safeText.split(/<br\s*\/?>/gi);
  const out: React.ReactNode[] = [];

  segments.forEach((rawSeg, segIdx) => {
    const seg = rawSeg.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codePlaceholders[Number(idx)] || '');
    if (segIdx > 0) {
      out.push(<br key={`br-${segIdx}`} />);
    }
    const tokenRegex = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
    const tokens = seg.split(tokenRegex);
    tokens.forEach((tok, idx) => {
      if (!tok) return;
      if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
        out.push(
          <strong key={`${segIdx}-${idx}`} className="font-semibold text-slate-900">
            {renderInline(tok.slice(2, -2), highlightQuery, onNavigateManual)}
          </strong>
        );
      } else if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
        out.push(
          <code
            key={`${segIdx}-${idx}`}
            className="px-1.5 py-0.5 mx-0.5 rounded bg-slate-100 text-indigo-700 font-mono text-[12px] border border-slate-200/70"
          >
            {renderHighlightedText(tok.slice(1, -1), highlightQuery)}
          </code>
        );
      } else {
        const linkMatch = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
        if (linkMatch) {
          const label = linkMatch[1];
          const href = linkMatch[2].trim();
          const cleanMd = href.replace(/^\.\//, '').split('#')[0];
          if (cleanMd.endsWith('.md') && !href.startsWith('http')) {
            const fileName = cleanMd.split('/').pop() || cleanMd;
            out.push(
              <button
                key={`${segIdx}-${idx}`}
                type="button"
                onClick={() => onNavigateManual?.(fileName)}
                className="text-indigo-600 hover:text-indigo-800 underline underline-offset-2 font-medium cursor-pointer"
                title={`跳转至 ${fileName}`}
              >
                {renderHighlightedText(label, highlightQuery)}
              </button>
            );
          } else if (/^https?:\/\//i.test(href)) {
            out.push(
              <a
                key={`${segIdx}-${idx}`}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="text-indigo-600 hover:text-indigo-800 underline underline-offset-2"
              >
                {renderHighlightedText(label, highlightQuery)}
              </a>
            );
          } else {
            out.push(
              <span key={`${segIdx}-${idx}`} className="font-medium text-slate-700">
                {renderHighlightedText(label, highlightQuery)}
              </span>
            );
          }
        } else {
          out.push(
            <React.Fragment key={`${segIdx}-${idx}`}>
              {renderHighlightedText(tok, highlightQuery)}
            </React.Fragment>
          );
        }
      }
    });
  });

  return out;
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

export const MarkdownViewer: React.FC<MarkdownViewerProps> = ({
  content,
  highlightQuery = '',
  onNavigateManual,
}) => {
  const lines = content.split(/\r?\n/);
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let tocHeadingCounter = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // 分隔线
    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      blocks.push(<hr key={`hr-${i}`} className="my-5 border-slate-200" />);
      i++;
      continue;
    }

    // 代码块
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <div key={`code-${i}`} className="my-3 rounded-xl overflow-hidden border border-slate-200 bg-slate-900 text-slate-100">
          {lang && (
            <div className="px-3.5 py-1 bg-slate-800 text-[11px] font-mono text-slate-300 border-b border-slate-700">
              {lang}
            </div>
          )}
          <pre className="p-3.5 text-xs font-mono overflow-x-auto leading-relaxed">
            <code>{codeLines.join('\n')}</code>
          </pre>
        </div>
      );
      continue;
    }

    // 标题 H1 - H6
    const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const rawText = hMatch[2].trim();
      let slug: string | undefined;
      if (level === 2 || level === 3) {
        slug = `sec-${tocHeadingCounter}`;
        tocHeadingCounter++;
      }
      if (level === 1) {
        blocks.push(
          <h1
            key={`h1-${i}`}
            className="text-xl sm:text-2xl font-bold text-slate-900 pb-3 mb-4 border-b-2 border-indigo-100"
          >
            {renderInline(rawText, highlightQuery, onNavigateManual)}
          </h1>
        );
      } else if (level === 2) {
        blocks.push(
          <h2
            key={`h2-${i}`}
            id={slug}
            className="scroll-mt-4 text-lg font-bold text-slate-900 mt-7 mb-3 pb-1.5 border-b border-slate-200 flex items-center gap-2"
          >
            <span className="w-1 h-4 rounded-full bg-indigo-600 shrink-0" />
            <span>{renderInline(rawText, highlightQuery, onNavigateManual)}</span>
          </h2>
        );
      } else if (level === 3) {
        blocks.push(
          <h3
            key={`h3-${i}`}
            id={slug}
            className="scroll-mt-4 text-base font-semibold text-slate-800 mt-5 mb-2"
          >
            {renderInline(rawText, highlightQuery, onNavigateManual)}
          </h3>
        );
      } else if (level === 4) {
        blocks.push(
          <h4 key={`h4-${i}`} className="text-sm font-semibold text-slate-800 mt-4 mb-1.5">
            {renderInline(rawText, highlightQuery, onNavigateManual)}
          </h4>
        );
      } else if (level === 5) {
        blocks.push(
          <h5 key={`h5-${i}`} className="text-[13px] font-semibold text-slate-800 mt-3 mb-1">
            {renderInline(rawText, highlightQuery, onNavigateManual)}
          </h5>
        );
      } else {
        blocks.push(
          <h6 key={`h6-${i}`} className="text-xs font-semibold text-slate-600 mt-2.5 mb-1">
            {renderInline(rawText, highlightQuery, onNavigateManual)}
          </h6>
        );
      }
      i++;
      continue;
    }

    // 引用块
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push(
        <blockquote
          key={`q-${i}`}
          className="my-3.5 px-4 py-3 rounded-r-xl border-l-4 border-indigo-500 bg-indigo-50/70 text-[13px] text-slate-700 space-y-1 leading-relaxed"
        >
          {quoteLines.map((ql, idx) => (
            <div key={idx}>{renderInline(ql, highlightQuery, onNavigateManual)}</div>
          ))}
        </blockquote>
      );
      continue;
    }

    // GFM 表格
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      lines[i + 1].trim().includes('|') &&
      isTableSeparator(lines[i + 1])
    ) {
      const headers = splitTableRow(lines[i]);
      const alignCells = splitTableRow(lines[i + 1]);
      const alignments = alignCells.map((c) => {
        if (c.startsWith(':') && c.endsWith(':')) return 'text-center';
        if (c.endsWith(':')) return 'text-right';
        return 'text-left';
      });
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && !lines[i].trim().startsWith('>')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push(
        <div key={`tbl-${i}`} className="my-4 overflow-x-auto rounded-xl border border-slate-200 shadow-xs">
          <table className="w-full text-xs border-collapse">
            <thead>
              <tr className="bg-slate-800 text-white">
                {headers.map((h, hIdx) => (
                  <th
                    key={hIdx}
                    className={`px-3 py-2.5 font-semibold whitespace-nowrap border-b border-slate-700 ${
                      alignments[hIdx] || 'text-left'
                    }`}
                  >
                    {renderInline(h, highlightQuery, onNavigateManual)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 bg-white">
              {rows.map((r, rIdx) => (
                <tr key={rIdx} className={rIdx % 2 === 1 ? 'bg-slate-50/70' : 'bg-white'}>
                  {headers.map((_, cIdx) => (
                    <td
                      key={cIdx}
                      className={`px-3 py-2 text-slate-700 align-top leading-relaxed ${
                        alignments[cIdx] || 'text-left'
                      }`}
                    >
                      {renderInline(r[cIdx] ?? '', highlightQuery, onNavigateManual)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // 列表（支持无序与有序连续块）
    const listMatch = line.match(/^(\s*)([-*•]|\d+\.)\s+(.*)$/);
    if (listMatch) {
      const items: { indent: number; marker: string; text: string }[] = [];
      while (i < lines.length) {
        const m = lines[i].match(/^(\s*)([-*•]|\d+\.)\s+(.*)$/);
        if (!m) break;
        items.push({
          indent: Math.min(3, Math.floor(m[1].length / 2)),
          marker: m[2],
          text: m[3],
        });
        i++;
      }
      blocks.push(
        <ul key={`list-${i}`} className="my-2.5 space-y-1.5 text-[13.5px] text-slate-700 leading-relaxed">
          {items.map((it, idx) => {
            const isOrdered = /^\d+\.$/.test(it.marker);
            return (
              <li
                key={idx}
                style={{ paddingLeft: `${it.indent * 1.1}rem` }}
                className="flex items-start gap-2"
              >
                <span className="shrink-0 font-semibold text-indigo-600 select-none mt-0.5 text-xs">
                  {isOrdered ? it.marker : '•'}
                </span>
                <span className="min-w-0 flex-1">
                  {renderInline(it.text, highlightQuery, onNavigateManual)}
                </span>
              </li>
            );
          })}
        </ul>
      );
      continue;
    }

    // 普通段落
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^#{1,6}\s+/.test(lines[i].trim()) &&
      !lines[i].trim().startsWith('>') &&
      !lines[i].trim().startsWith('```') &&
      !/^(-{3,}|\*{3,})$/.test(lines[i].trim()) &&
      !/^(\s*)([-*•]|\d+\.)\s+/.test(lines[i])
    ) {
      if (
        lines[i].trim().includes('|') &&
        i + 1 < lines.length &&
        isTableSeparator(lines[i + 1])
      ) {
        break;
      }
      paraLines.push(lines[i].trim());
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push(
        <p key={`p-${i}`} className="my-2.5 text-[13.5px] text-slate-700 leading-relaxed">
          {renderInline(paraLines.join(' '), highlightQuery, onNavigateManual)}
        </p>
      );
    } else {
      i++;
    }
  }

  return <div className="manual-markdown-body">{blocks}</div>;
};
