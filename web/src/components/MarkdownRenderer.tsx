import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, FileCode2 } from 'lucide-react';

export interface MarkdownRendererProps {
  content: string;
  onFileClick?: (filePath: string) => void;
}

/* -------------------------------------------------------------------------- */
/*  Block parser                                                              */
/* -------------------------------------------------------------------------- */

type Block =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { type: 'code'; lang: string; code: string }
  | { type: 'list'; ordered: boolean; start: number; items: string[] }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'hr' }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'paragraph'; lines: string[] };

const FENCE_RE = /^\s*(`{3,}|~{3,})\s*([^\s`~]*)\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,4})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const UL_RE = /^\s*[-*+]\s+(.*)$/;
const OL_RE = /^\s*(\d+)[.)]\s+(.*)$/;
const BQ_RE = /^\s{0,3}>\s?(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((cell) => cell.trim());
}

function isTableStart(lines: string[], i: number): boolean {
  if (i + 1 >= lines.length) return false;
  const header = lines[i];
  const sep = lines[i + 1];
  if (!header.includes('|') || !sep.includes('-')) return false;
  if (!TABLE_SEP_RE.test(sep)) return false;
  const hCells = splitTableRow(header);
  const sCells = splitTableRow(sep);
  return hCells.length >= 1 && hCells.length === sCells.length;
}

function isFenceClose(line: string, marker: string): boolean {
  const t = line.trim();
  if (t.length < marker.length) return false;
  for (const ch of t) {
    if (ch !== marker[0]) return false;
  }
  return true;
}

function isBlockStart(lines: string[], i: number): boolean {
  const line = lines[i];
  return (
    FENCE_RE.test(line) ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    BQ_RE.test(line) ||
    UL_RE.test(line) ||
    OL_RE.test(line) ||
    isTableStart(lines, i)
  );
}

function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1];
      const lang = (fence[2] || '').trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        if (isFenceClose(lines[i], marker)) {
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    // Heading
    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({
        type: 'heading',
        level: heading[1].length as 1 | 2 | 3 | 4,
        text: heading[2],
      });
      i++;
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    // Blockquote
    if (BQ_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && BQ_RE.test(lines[i])) {
        const m = BQ_RE.exec(lines[i]);
        quoteLines.push(m ? m[1] : '');
        i++;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // Table
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        const cells = splitTableRow(lines[i]);
        rows.push(headers.map((_, idx) => cells[idx] ?? ''));
        i++;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // List
    const ul = UL_RE.exec(line);
    const ol = OL_RE.exec(line);
    if (ul || ol) {
      const ordered = !ul;
      const start = ol ? parseInt(ol[1], 10) : 1;
      const items: string[] = [];
      while (i < lines.length) {
        const current = lines[i];
        const mUl = UL_RE.exec(current);
        const mOl = OL_RE.exec(current);
        if (!ordered && mUl) {
          items.push(mUl[1]);
          i++;
          continue;
        }
        if (ordered && mOl) {
          items.push(mOl[2]);
          i++;
          continue;
        }
        // Indented continuation of the previous item
        if (items.length > 0 && current.trim() && /^\s{2,}/.test(current)) {
          items[items.length - 1] += ` ${current.trim()}`;
          i++;
          continue;
        }
        break;
      }
      blocks.push({ type: 'list', ordered, start, items });
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < lines.length) {
      const current = lines[i];
      if (!current.trim()) break;
      if (paraLines.length > 0 && isBlockStart(lines, i)) break;
      paraLines.push(current.trim());
      i++;
    }
    blocks.push({ type: 'paragraph', lines: paraLines });
  }

  return blocks;
}

/* -------------------------------------------------------------------------- */
/*  Inline parser                                                             */
/* -------------------------------------------------------------------------- */

const INLINE_PATTERN =
  /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*([^\n]+?)\*\*|__([^_\n]+?)__|~~([^\n]+?)~~|\*([^*\n]+)\*|_([^_\n]+)_/;

const FILE_EXT_RE =
  /\.(?:tsx?|jsx?|mjs|cjs|jsonc?|mdx?|css|scss|less|html?|vue|svelte|py|rs|go|java|kt|kts|rb|php|swift|c|cc|cpp|h|hpp|cs|sh|zsh|bash|fish|yml|yaml|toml|ini|xml|sql|prisma|graphql|gql|txt|env|lock|gitignore)$/i;
const PATH_WITH_SLASH_RE = /^(?:\.{1,2}\/)?(?:[\w@.+-]+\/)+[\w@.+-]+$/;

function isFilePath(value: string): boolean {
  if (/\s/.test(value)) return false;
  if (!PATH_WITH_SLASH_RE.test(value)) return false;
  return FILE_EXT_RE.test(value) || /^\.{1,2}\//.test(value);
}

function sanitizeHref(href: string): string | null {
  const h = href.trim();
  if (!h) return null;
  if (/^(https?:\/\/|mailto:)/i.test(h)) return h;
  if (/^(\/|\.\/|\.\.\/|#)/.test(h)) return h;
  return null;
}

function renderPlainText(text: string, keyPrefix: string): React.ReactNode[] {
  const parts = text.split('\n');
  const out: React.ReactNode[] = [];
  parts.forEach((part, idx) => {
    if (idx > 0) out.push(<br key={`${keyPrefix}-br-${idx}`} />);
    if (part) out.push(part);
  });
  return out;
}

function renderInline(
  text: string,
  onFileClick: ((filePath: string) => void) | undefined,
  keyPrefix: string,
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const re = new RegExp(INLINE_PATTERN.source, 'g');
  let last = 0;
  let token = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(text)) !== null) {
    const full = match[0];
    if (full.length === 0) {
      re.lastIndex++;
      continue;
    }

    const [
      ,
      code,
      linkText,
      linkHref,
      boldStar,
      boldUnderscore,
      strike,
      italicStar,
      italicUnderscore,
    ] = match;

    // Avoid turning snake_case identifiers into italic via `_..._`
    if (full.startsWith('_')) {
      const before = match.index > 0 ? text[match.index - 1] : '';
      const after = match.index + full.length < text.length ? text[match.index + full.length] : '';
      if (/[A-Za-z0-9_]/.test(before) || /[A-Za-z0-9_]/.test(after)) {
        nodes.push(...renderPlainText(full, `${keyPrefix}-u${token++}`));
        last = match.index + full.length;
        continue;
      }
    }

    if (match.index > last) {
      nodes.push(...renderPlainText(text.slice(last, match.index), `${keyPrefix}-t${token++}`));
    }

    const key = `${keyPrefix}-m${token++}`;

    if (code !== undefined) {
      if (onFileClick && isFilePath(code)) {
        nodes.push(
          <button
            key={key}
            type="button"
            title={`打开文件 ${code}`}
            onClick={() => onFileClick(code)}
            className="mx-0.5 inline-flex max-w-full items-center gap-1 rounded-md border border-sky-400/25 bg-sky-400/10 px-1.5 py-0.5 align-baseline font-mono text-[12px] leading-5 text-sky-300 transition-colors hover:border-sky-400/50 hover:bg-sky-400/20 hover:text-sky-200"
          >
            <FileCode2 className="h-3 w-3 shrink-0" />
            <span className="truncate">{code}</span>
          </button>,
        );
      } else {
        nodes.push(
          <code
            key={key}
            className="mx-0.5 rounded-md border border-white/[0.06] bg-white/[0.07] px-1.5 py-0.5 font-mono text-[12px] text-sky-200"
          >
            {code}
          </code>,
        );
      }
    } else if (linkText !== undefined) {
      const href = sanitizeHref(linkHref ?? '');
      if (!href) {
        nodes.push(...renderPlainText(full, `${key}-raw`));
      } else {
        nodes.push(
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sky-400 underline decoration-sky-400/40 underline-offset-2 transition-colors hover:text-sky-300 hover:decoration-sky-300/60"
          >
            {renderInline(linkText, onFileClick, `${key}-l`)}
            <ExternalLink className="ml-0.5 inline h-3 w-3 -translate-y-px" />
          </a>,
        );
      }
    } else if (boldStar !== undefined || boldUnderscore !== undefined) {
      nodes.push(
        <strong key={key} className="font-semibold text-slate-100">
          {renderInline(boldStar ?? boldUnderscore ?? '', onFileClick, `${key}-b`)}
        </strong>,
      );
    } else if (strike !== undefined) {
      nodes.push(
        <del key={key} className="text-slate-500 line-through">
          {renderInline(strike, onFileClick, `${key}-s`)}
        </del>,
      );
    } else if (italicStar !== undefined || italicUnderscore !== undefined) {
      nodes.push(
        <em key={key} className="italic text-slate-200">
          {renderInline(italicStar ?? italicUnderscore ?? '', onFileClick, `${key}-i`)}
        </em>,
      );
    }

    last = match.index + full.length;
  }

  if (last < text.length) {
    nodes.push(...renderPlainText(text.slice(last), `${keyPrefix}-t${token++}`));
  }

  return nodes;
}

/* -------------------------------------------------------------------------- */
/*  Fenced code block                                                         */
/* -------------------------------------------------------------------------- */

const CodeBlock: React.FC<{ lang: string; code: string }> = ({ lang, code }) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      const textarea = document.createElement('textarea');
      textarea.value = code;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand('copy');
      } catch {
        /* ignore */
      }
      document.body.removeChild(textarea);
    }
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-white/10 bg-[#0a0e16] first:mt-0 last:mb-0">
      <div className="flex items-center justify-between border-b border-white/5 bg-white/[0.03] px-3 py-1.5">
        <span className="font-mono text-[11px] font-medium tracking-wide text-slate-500">
          {lang || 'text'}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] transition-colors ${
            copied
              ? 'text-emerald-400'
              : 'text-slate-400 hover:bg-white/[0.06] hover:text-slate-200'
          }`}
          aria-label={copied ? '已复制代码' : '复制代码'}
        >
          {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-[12.5px] leading-relaxed text-slate-200">
        <code>{code}</code>
      </pre>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/*  Renderer                                                                  */
/* -------------------------------------------------------------------------- */

const HEADING_CLASSES: Record<1 | 2 | 3 | 4, string> = {
  1: 'mt-4 mb-2 text-[16px] font-semibold tracking-tight text-slate-50 first:mt-0',
  2: 'mt-4 mb-2 text-[15px] font-semibold tracking-tight text-slate-100 first:mt-0',
  3: 'mt-3 mb-1.5 text-[14px] font-semibold text-slate-100 first:mt-0',
  4: 'mt-3 mb-1 text-[13px] font-semibold text-slate-300 first:mt-0',
};

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = ({ content, onFileClick }) => {
  const blocks = useMemo(() => parseMarkdown(content), [content]);

  return (
    <div className="min-w-0 break-words text-[13.5px] leading-relaxed text-slate-300 selection:bg-sky-500/30">
      {blocks.map((block, idx) => {
        const key = `b-${idx}`;

        switch (block.type) {
          case 'heading': {
            const className = HEADING_CLASSES[block.level];
            return React.createElement(
              `h${block.level}`,
              { key, className },
              renderInline(block.text, onFileClick, `${key}-h`),
            );
          }

          case 'code':
            return <CodeBlock key={key} lang={block.lang} code={block.code} />;

          case 'hr':
            return <hr key={key} className="my-4 border-0 border-t border-white/10" />;

          case 'blockquote': {
            const paragraphs: string[][] = [];
            let current: string[] = [];
            for (const qLine of block.lines) {
              if (!qLine.trim()) {
                if (current.length > 0) {
                  paragraphs.push(current);
                  current = [];
                }
              } else {
                current.push(qLine);
              }
            }
            if (current.length > 0) paragraphs.push(current);
            if (paragraphs.length === 0) paragraphs.push(['']);

            return (
              <blockquote
                key={key}
                className="my-2 rounded-r-lg border-l-2 border-sky-400/50 bg-sky-400/[0.04] py-1.5 pl-3 pr-2 text-slate-400 first:mt-0 last:mb-0"
              >
                {paragraphs.map((para, pi) => (
                  <p key={pi} className="my-1 first:mt-0 last:mb-0">
                    {renderInline(para.join('\n'), onFileClick, `${key}-q${pi}`)}
                  </p>
                ))}
              </blockquote>
            );
          }

          case 'table':
            return (
              <div
                key={key}
                className="my-2 overflow-x-auto rounded-lg border border-white/10 first:mt-0 last:mb-0"
              >
                <table className="w-full border-collapse text-left text-[12.5px]">
                  <thead>
                    <tr className="bg-white/[0.04]">
                      {block.headers.map((header, hi) => (
                        <th
                          key={hi}
                          className="whitespace-nowrap border-b border-white/10 px-3 py-1.5 font-medium text-slate-200"
                        >
                          {renderInline(header, onFileClick, `${key}-th${hi}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, ri) => (
                      <tr key={ri} className="even:bg-white/[0.015]">
                        {row.map((cell, ci) => (
                          <td
                            key={ci}
                            className={`px-3 py-1.5 align-top text-slate-300 ${
                              ri === block.rows.length - 1
                                ? ''
                                : 'border-b border-white/5'
                            }`}
                          >
                            {renderInline(cell, onFileClick, `${key}-td${ri}-${ci}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );

          case 'list': {
            const listClass = `my-2 space-y-1 pl-5 marker:text-slate-500 first:mt-0 last:mb-0 ${
              block.ordered ? 'list-decimal' : 'list-disc'
            }`;
            const items = block.items.map((item, ii) => (
              <li key={ii} className="pl-1 text-slate-300 marker:font-mono marker:text-[12px]">
                {renderInline(item, onFileClick, `${key}-li${ii}`)}
              </li>
            ));
            return block.ordered ? (
              <ol key={key} start={block.start !== 1 ? block.start : undefined} className={listClass}>
                {items}
              </ol>
            ) : (
              <ul key={key} className={listClass}>
                {items}
              </ul>
            );
          }

          case 'paragraph':
          default:
            return (
              <p
                key={key}
                className="my-2 break-words text-[13.5px] leading-relaxed text-slate-300 first:mt-0 last:mb-0"
              >
                {renderInline(block.lines.join('\n'), onFileClick, `${key}-p`)}
              </p>
            );
        }
      })}
    </div>
  );
};

export default MarkdownRenderer;
