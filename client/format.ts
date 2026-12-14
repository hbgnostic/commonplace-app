/**
 * format.ts — the note toolbar's editing operations, as pure functions on (text, selection).
 *
 * Notes are stored as Markdown, but nobody has to type it: the toolbar and shortcuts insert it.
 * Each operation returns the new text and where the selection should go.
 */
export interface Edit { text: string; start: number; end: number }

/** **bold** / *italic*: wraps the selection, or unwraps it if it's already wrapped. */
export function wrap(e: Edit, marker: string): Edit {
  const { text, start, end } = e, m = marker.length;
  const before = text.slice(start - m, start), after = text.slice(end, end + m);
  if (before === marker && after === marker && !(marker === "*" && (text[start - m - 1] === "*" || text[end + m] === "*"))) {
    return { text: text.slice(0, start - m) + text.slice(start, end) + text.slice(end + m), start: start - m, end: end - m };
  }
  const sel = text.slice(start, end);
  if (sel.length > 2 * m && sel.startsWith(marker) && sel.endsWith(marker)) {
    const inner = sel.slice(m, -m);
    return { text: text.slice(0, start) + inner + text.slice(end), start, end: start + inner.length };
  }
  return { text: text.slice(0, start) + marker + sel + marker + text.slice(end), start: start + m, end: end + m };
}

const PREFIX = /^(\s*)(#{1,3}\s+|[-*]\s+\[[ xX]\]\s+|[-*•]\s+|\d+[.)]\s+)?/;
export type LineKind = "heading" | "bullet" | "task" | "number";
const kindOf = (p: string | undefined): LineKind | null =>
  !p ? null : p.startsWith("#") ? "heading" : /\[[ xX]\]/.test(p) ? "task" : /^\d/.test(p) ? "number" : "bullet";

/**
 * Heading, bullet, checklist or numbered list for every line the selection touches. If they all
 * already are that kind, it's switched off; otherwise any other prefix is replaced.
 */
export function setLines(e: Edit, kind: LineKind): Edit {
  const { text } = e;
  const a = text.lastIndexOf("\n", e.start - 1) + 1;
  let b = text.indexOf("\n", Math.max(e.end - (e.end > e.start && text[e.end - 1] === "\n" ? 1 : 0), e.start));
  if (b === -1) b = text.length;
  const lines = text.slice(a, b).split("\n");
  const allOn = lines.every((l) => kindOf(l.match(PREFIX)![2]) === kind);
  let n = 0;
  const out = lines.map((l) => {
    const [, indent, p] = l.match(PREFIX)!;
    const rest = l.slice(indent.length + (p?.length ?? 0));
    if (allOn) return indent + rest;
    n++;
    const pre = kind === "heading" ? "## " : kind === "bullet" ? "- " : kind === "task" ? "- [ ] " : `${n}. `;
    return indent + pre + rest;
  }).join("\n");
  const single = lines.length === 1;
  const caret = a + out.length;
  return { text: text.slice(0, a) + out + text.slice(b), start: single ? caret : a, end: caret };
}

/** A link: the selection becomes the link text and the URL part is selected, ready to paste over. */
export function link(e: Edit): Edit {
  const { text, start, end } = e, sel = text.slice(start, end);
  if (/^https?:\/\/\S+$/.test(sel)) {
    const ins = `[link](${sel})`;
    return { text: text.slice(0, start) + ins + text.slice(end), start: start + 1, end: start + 5 };
  }
  const label = sel || "link text";
  const ins = `[${label}](https://)`;
  const urlAt = start + label.length + 3;
  return { text: text.slice(0, start) + ins + text.slice(end), start: urlAt, end: urlAt + 8 };
}

/**
 * Enter inside a list continues it: the next bullet, checkbox or number. Enter on an empty item
 * ends the list. Returns null when the line isn't a list item, so the newline is typed as usual.
 */
export function enter(e: Edit): Edit | null {
  const { text, start, end } = e;
  if (start !== end) return null;
  const a = text.lastIndexOf("\n", start - 1) + 1;
  const line = text.slice(a, start);
  const m = line.match(/^(\s*)([-*•]\s+\[[ xX]\]\s+|[-*•]\s+|(\d+)([.)])\s+)/);
  if (!m) return null;
  if (line.slice(m[0].length).trim() === "" && text.slice(start, (text.indexOf("\n", start) + 1 || text.length + 1) - 1).trim() === "") {
    return { text: text.slice(0, a) + text.slice(start), start: a, end: a };
  }
  const next = m[3] ? `${m[1]}${Number(m[3]) + 1}${m[4]} ` : /\[/.test(m[2]) ? `${m[1]}- [ ] ` : m[1] + m[2];
  const ins = "\n" + next;
  return { text: text.slice(0, start) + ins + text.slice(end), start: start + ins.length, end: start + ins.length };
}
