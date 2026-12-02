// A small Markdown renderer for LLM output. It builds React elements directly (never HTML strings),
// so whatever the model writes — including raw HTML — is shown as text and cannot inject markup.
// Supported: headings, paragraphs, line breaks, **bold**, *italic*, ~~strike~~, `code`, fenced code
// blocks, links/autolinks, block quotes, ordered/unordered/task lists (nested), tables and rules.

const SAFE_URL = /^(https?:|mailto:|#|\/)/i;

// ---------- inline ----------
const INLINE = [
  // `code` (any number of backticks)
  [/^(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/, (m, k) => <code key={k}>{m[2].replace(/^ (.*) $/, "$1")}</code>],
  // [text](url)
  [/^\[([^\]\n]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/, (m, k) =>
    SAFE_URL.test(m[2]) ? <a key={k} href={m[2]} target="_blank" rel="noreferrer noopener">{inline(m[1])}</a> : <span key={k}>{m[0]}</span>],
  // <https://…>
  [/^<(https?:\/\/[^>\s]+)>/, (m, k) => <a key={k} href={m[1]} target="_blank" rel="noreferrer noopener">{m[1]}</a>],
  // bare URLs
  [/^https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"*_]/, (m, k) => <a key={k} href={m[0]} target="_blank" rel="noreferrer noopener">{m[0]}</a>],
  [/^(\*\*|__)(?=\S)([\s\S]*?\S)\1/, (m, k) => <strong key={k}>{inline(m[2])}</strong>],
  [/^~~(?=\S)([\s\S]*?\S)~~/, (m, k) => <del key={k}>{inline(m[1])}</del>],
  [/^\*(?=[^\s*])([\s\S]*?[^\s*])\*(?!\*)/, (m, k) => <em key={k}>{inline(m[1])}</em>],
  // _italic_ only at word boundaries, so snake_case_names stay intact
  [/^_(?=[^\s_])([\s\S]*?[^\s_])_(?![A-Za-z0-9_])/, (m, k) => <em key={k}>{inline(m[1])}</em>],
  [/^\\([\\`*_{}[\]()#+\-.!|~<>])/, (m) => m[1]],
  [/^ {2,}\n|^\\\n/, (m, k) => <br key={k} />],
];
const SPECIAL = /[`[<h*_~\\ ]/;

function inline(src) {
  const out = [];
  let buf = "";
  let i = 0;
  let k = 0;
  const prevIsWord = () => /[A-Za-z0-9]/.test(src[i - 1] ?? "");
  while (i < src.length) {
    const ch = src[i];
    if (SPECIAL.test(ch) && !(ch === "_" && prevIsWord())) {
      const rest = src.slice(i);
      let hit = null;
      for (const [re, make] of INLINE) {
        const m = re.exec(rest);
        if (m) { hit = [m, make]; break; }
      }
      if (hit) {
        if (buf) { out.push(buf); buf = ""; }
        out.push(hit[1](hit[0], k++));
        i += hit[0][0].length;
        continue;
      }
    }
    buf += ch;
    i++;
  }
  if (buf) out.push(buf);
  return out;
}

// ---------- blocks ----------
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>\s?/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const cells = (row) => row.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
const startsBlock = (line, next) =>
  FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line) ||
  (line.includes("|") && next !== undefined && TABLE_SEP.test(next));

function blocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const key = out.length;
    let m;

    if (!line.trim()) { i++; continue; }

    if ((m = FENCE.exec(line))) {
      const close = new RegExp(`^ {0,3}${m[1][0]}{${m[1].length},}\\s*$`);
      const body = [];
      for (i++; i < lines.length && !close.test(lines[i]); i++) body.push(lines[i]);
      i++; // closing fence (or end of text)
      out.push(<pre key={key} className="md-code" data-lang={m[2] || undefined}><code>{body.join("\n")}</code></pre>);
      continue;
    }

    if ((m = HEADING.exec(line))) {
      const H = `h${Math.min(m[1].length + 2, 6)}`; // keep headings below the page's own
      out.push(<H key={key}>{inline(m[2])}</H>);
      i++;
      continue;
    }

    if (RULE.test(line)) { out.push(<hr key={key} />); i++; continue; }

    if (QUOTE.test(line)) {
      const body = [];
      for (; i < lines.length && lines[i].trim() && (QUOTE.test(lines[i]) || body.length); i++) body.push(lines[i].replace(QUOTE, ""));
      out.push(<blockquote key={key}>{blocks(body)}</blockquote>);
      continue;
    }

    if (ITEM.test(line)) {
      const [node, next] = list(lines, i, key);
      out.push(node);
      i = next;
      continue;
    }

    if (line.includes("|") && TABLE_SEP.test(lines[i + 1] ?? "")) {
      const head = cells(line);
      const align = cells(lines[i + 1]).map((c) => (c.endsWith(":") ? (c.startsWith(":") ? "center" : "right") : c.startsWith(":") ? "left" : undefined));
      const body = [];
      for (i += 2; i < lines.length && lines[i].includes("|") && lines[i].trim(); i++) body.push(cells(lines[i]));
      out.push(
        <div key={key} className="md-table">
          <table>
            <thead><tr>{head.map((c, j) => <th key={j} style={{ textAlign: align[j] }}>{inline(c)}</th>)}</tr></thead>
            <tbody>{body.map((r, n) => <tr key={n}>{head.map((_, j) => <td key={j} style={{ textAlign: align[j] }}>{inline(r[j] ?? "")}</td>)}</tr>)}</tbody>
          </table>
        </div>
      );
      continue;
    }

    // paragraph: runs until a blank line or the start of another block
    const para = [line];
    for (i++; i < lines.length && lines[i].trim() && !startsBlock(lines[i], lines[i + 1]); i++) para.push(lines[i]);
    // single newlines inside a paragraph are kept (LLMs use them as line breaks)
    const parts = para.map((l) => l.trim());
    out.push(<p key={key}>{parts.flatMap((l, j) => (j ? [<br key={`b${j}`} />, ...inline(l)] : inline(l)))}</p>);
  }
  return out;
}

function list(lines, start, key) {
  const first = ITEM.exec(lines[start]);
  const indent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const items = [];
  let i = start;
  while (i < lines.length) {
    const m = ITEM.exec(lines[i]);
    if (!m || m[1].length !== indent || /\d/.test(m[2]) !== ordered) break;
    const body = [m[3]];
    const contentIndent = m[1].length + m[2].length + 1;
    let blank = false;
    for (i++; i < lines.length; i++) {
      const l = lines[i];
      if (!l.trim()) { blank = true; continue; }
      const lead = l.length - l.trimStart().length;
      const sub = ITEM.exec(l);
      if (sub && sub[1].length <= indent) break; // next sibling (or parent) item
      if (lead < contentIndent && !sub && blank) break; // paragraph after the list
      if (blank) body.push("");
      blank = false;
      body.push(lead >= contentIndent ? l.slice(contentIndent) : l.trimStart());
    }
    let task = null;
    const t = /^\[([ xX])\]\s+/.exec(body[0]);
    if (t) { task = t[1] !== " "; body[0] = body[0].slice(t[0].length); }
    const content = blocks(body);
    // a lone paragraph inside an item is shown without paragraph spacing
    const tight = content.length >= 1 && content[0].type === "p" ? [content[0].props.children, ...content.slice(1)] : content;
    items.push(
      <li key={items.length} className={task === null ? undefined : "md-task"}>
        {task !== null && <input type="checkbox" checked={task} readOnly tabIndex={-1} />}
        {tight}
      </li>
    );
  }
  const L = ordered ? "ol" : "ul";
  const startNo = ordered ? parseInt(first[2], 10) : undefined;
  return [<L key={key} start={startNo !== 1 ? startNo : undefined}>{items}</L>, i];
}

export function Markdown({ source, className = "" }) {
  const src = String(source ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, "    ");
  return <div className={`md ${className}`}>{blocks(src.split("\n"))}</div>;
}
