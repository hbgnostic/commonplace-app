/**
 * markdown.ts — a small, safe Markdown renderer for note cards.
 *
 * Supports: # / ## / ### headings, paragraphs, - and 1. lists, - [ ] / - [x] tasks, > quotes,
 * --- rules, **bold**, *italic*, ~~strike~~, `code`, [text](url) and bare URLs.
 *
 * Safety: all user text is HTML-escaped; links are only http(s) or mailto, open in a new tab, and
 * send no referrer. Task checkboxes carry the source line number so a click can toggle it.
 */
export function safeHref(u?: string): string | null {
  try { const x = new URL(u ?? ""); return ["http:", "https:", "mailto:"].includes(x.protocol) ? x.href : null; } catch { return null; }
}
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const link = (href: string, text: string) => `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>`;

function inline(src: string): string {
  const tokens: string[] = [];
  const put = (html: string) => `\u0000${tokens.push(html) - 1}\u0000`;
  let s = src.replace(/\u0000/g, "");
  s = s.replace(/`([^`]+)`/g, (_, c: string) => put(`<code>${esc(c)}</code>`));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t: string, u: string) => {
    const h = safeHref(/^[a-z][a-z0-9+.-]*:/i.test(u) ? u : "https://" + u);
    return h ? put(link(h, t)) : m;
  });
  s = s.replace(/\bhttps?:\/\/[^\s<>()]*[^\s<>().,;:!?'"]/g, (u) => { const h = safeHref(u); return h ? put(link(h, u)) : u; });
  s = esc(s)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, n: string) => tokens[Number(n)]);
}

export function renderMarkdown(src: string): string {
  const out: string[] = [];
  let list: "ul" | "ol" | null = null;
  let para: string[] = [];
  const flush = () => { if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`); para = []; };
  const close = () => { if (list) out.push(`</${list}>`); list = null; };
  const open = (kind: "ul" | "ol") => { flush(); if (list !== kind) { close(); out.push(`<${kind}>`); list = kind; } };

  src.split("\n").forEach((line, i) => {
    let m: RegExpMatchArray | null;
    if (/^\s*$/.test(line)) { flush(); close(); return; }
    if ((m = line.match(/^(#{1,3})\s+(.*)$/))) { flush(); close(); out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); return; }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { flush(); close(); out.push("<hr>"); return; }
    if ((m = line.match(/^>\s?(.*)$/))) { flush(); close(); out.push(`<blockquote>${inline(m[1])}</blockquote>`); return; }
    if ((m = line.match(/^\s*[-*]\s+\[([ xX])\]\s*(.*)$/))) {
      open("ul");
      const done = m[1] !== " ";
      out.push(`<li class="task${done ? " done" : ""}"><input type="checkbox" data-line="${i}"${done ? " checked" : ""}><span>${inline(m[2])}</span></li>`);
      return;
    }
    if ((m = line.match(/^\s*[-*•]\s+(.*)$/))) { open("ul"); out.push(`<li>${inline(m[1])}</li>`); return; }
    if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) { open("ol"); out.push(`<li>${inline(m[1])}</li>`); return; }
    close();
    para.push(line);
  });
  flush(); close();
  return out.join("");
}

/** Flips the task checkbox on a given source line. */
export function toggleTask(src: string, line: number): string {
  const lines = src.split("\n");
  lines[line] = lines[line]?.replace(/\[([ xX])\]/, (_, c: string) => (c === " " ? "[x]" : "[ ]")) ?? lines[line];
  return lines.join("\n");
}
