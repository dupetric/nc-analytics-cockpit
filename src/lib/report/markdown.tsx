import type { ReactNode } from "react";

/**
 * Markdown for descriptions (eazyBI style: "add a description using Markdown").
 *
 * A small, safe subset: paragraphs, headings (`#`, `##`, `###`), bulleted lists
 * (`-` or `*`), **bold**, *italic*, `inline code` and [links](https://…). The
 * output is made of React elements and never of raw HTML, so a description can
 * neither inject markup nor break the page. Pure function: usable in server
 * and client components alike (report head, QueryCube card, dashboard tiles).
 */

type Block =
  | { kind: "h"; level: 1 | 2 | 3; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "p"; lines: string[] };

function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let para: string[] = [];
  let list: string[] | null = null;
  const flushPara = () => {
    if (para.length > 0) {
      blocks.push({ kind: "p", lines: para });
      para = [];
    }
  };
  const flushList = () => {
    if (list !== null) {
      blocks.push({ kind: "list", items: list });
      list = null;
    }
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line.trim() === "") {
      flushPara();
      flushList();
      continue;
    }
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      flushPara();
      flushList();
      blocks.push({ kind: "h", level: h[1].length as 1 | 2 | 3, text: h[2] });
      continue;
    }
    const li = /^[-*]\s+(.*)$/.exec(line);
    if (li) {
      flushPara();
      (list ??= []).push(li[1]);
      continue;
    }
    flushList();
    para.push(line);
  }
  flushPara();
  flushList();
  return blocks;
}

/** The inline constructs, tried in this order at every position. */
const INLINE = /`[^`]+`|\*\*[\s\S]+?\*\*|__[\s\S]+?__|\*[^*\n]+\*|_[^_\n]+_|\[[^\]]+\]\([^)\s]+\)/g;
const LINK = /^\[([^\]]+)\]\(([^)\s]+)\)$/;

function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const tok = m[0];
    if (tok.startsWith("`")) {
      out.push(
        <code key={`${key}-${n}`} className="md-code">
          {tok.slice(1, -1)}
        </code>,
      );
    } else if (tok.startsWith("**") || tok.startsWith("__")) {
      out.push(<strong key={`${key}-${n}`}>{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith("*")) {
      out.push(<em key={`${key}-${n}`}>{tok.slice(1, -1)}</em>);
    } else if (tok.startsWith("_")) {
      // `snake_case` identifiers must stay plain: an `_` only opens an italic
      // when it is not preceded by a word character
      const before = last > 0 ? text[last - 1] : " ";
      if (/[\p{L}\p{N}_]/u.test(before)) out.push(tok);
      else out.push(<em key={`${key}-${n}`}>{tok.slice(1, -1)}</em>);
    } else {
      const l = LINK.exec(tok);
      if (l && /^https?:\/\//i.test(l[2])) {
        out.push(
          <a key={`${key}-${n}`} href={l[2]} target="_blank" rel="noreferrer noopener">
            {l[1]}
          </a>,
        );
      } else {
        // not an http(s) link: leave the brackets as plain text
        out.push(tok);
      }
    }
    last = at + tok.length;
    n++;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** One description as React nodes, or null for empty text. */
export function renderMarkdown(text: string): ReactNode {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  return parseBlocks(trimmed).map((b, i) => {
    const key = `md-${i}`;
    if (b.kind === "h") {
      return (
        <div key={key} className={`md md-h md-h${b.level}`}>
          {inline(b.text, key)}
        </div>
      );
    }
    if (b.kind === "list") {
      return (
        <ul key={key} className="md md-list">
          {b.items.map((item, j) => (
            <li key={j}>{inline(item, `${key}-${j}`)}</li>
          ))}
        </ul>
      );
    }
    return (
      <div key={key} className="md md-p">
        {b.lines.map((line, j) => (
          <span key={j}>
            {inline(line, `${key}-${j}`)}
            {j < b.lines.length - 1 && <br />}
          </span>
        ))}
      </div>
    );
  });
}
