/** Unit tests for the note renderer and video-link parser.  bun test/unit.ts */
import { renderMarkdown, toggleTask } from "../client/markdown";
import { parseVideo } from "../client/video";
import { enter, link, setLines, wrap, type Edit } from "../client/format";
import { sqliteStore } from "../storage";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}
const md = renderMarkdown;

// Formatting
check("heading", md("# Title") === "<h1>Title</h1>", md("# Title"));
check("bold, italic, code", md("**b** *i* `c`") === "<p><strong>b</strong> <em>i</em> <code>c</code></p>", md("**b** *i* `c`"));
check("bullets", md("- a\n- b") === "<ul><li>a</li><li>b</li></ul>", md("- a\n- b"));
check("numbered", md("1. a\n2. b") === "<ol><li>a</li><li>b</li></ol>");
check("task list carries line numbers", md("x\n- [ ] one\n- [x] two").includes('data-line="1"') && md("x\n- [ ] one\n- [x] two").includes('data-line="2" checked'));
check("toggle task", toggleTask("a\n- [ ] one", 1) === "a\n- [x] one" && toggleTask("- [x] one", 0) === "- [ ] one");
check("paragraph line breaks", md("a\nb\n\nc") === "<p>a<br>b</p><p>c</p>", md("a\nb\n\nc"));
check("markdown link", md("[BEEF](https://example.com/a?b=1&c=2)") === '<p><a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">BEEF</a></p>', md("[BEEF](https://example.com/a?b=1&c=2)"));
check("bare URL, trailing period left out", md("see https://x.org/p.") === '<p>see <a href="https://x.org/p" target="_blank" rel="noopener noreferrer">https://x.org/p</a>.</p>', md("see https://x.org/p."));

// Safety: nothing the user types becomes markup or script
check("HTML is escaped", !md("<img src=x onerror=alert(1)>").includes("<img"), md("<img src=x onerror=alert(1)>"));
check("script tag escaped", !md("<script>alert(1)</script>").includes("<script"));
check("javascript: link refused", !md("[x](javascript:alert(1))").includes("href"), md("[x](javascript:alert(1))"));
check("data: link refused", !md("[x](data:text/html,hi)").includes("href"));
check("quote in URL can't break the attribute", !md('[x](https://a.com/"onmouseover="alert(1))').includes('" onmouseover'), md('[x](https://a.com/"onmouseover="alert(1))'));
check("code span keeps HTML escaped", md("`<b>`") === "<p><code>&lt;b&gt;</code></p>", md("`<b>`"));
check("placeholder bytes can't smuggle tokens", !md("\u00000\u0000 `x`").includes("\u0000"));

// Video links
const yt = (u: string) => parseVideo(u)?.embed ?? null;
check("youtube watch", yt("https://www.youtube.com/watch?v=dQw4w9WgXcQ") === "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0");
check("youtu.be with t=", yt("https://youtu.be/dQw4w9WgXcQ?t=90") === "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&start=90");
check("t=1m30s", parseVideo("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s")?.start === 90);
check("shorts", parseVideo("https://youtube.com/shorts/abcDEF12345")?.id === "abcDEF12345");
check("mobile + live", parseVideo("https://m.youtube.com/live/abcDEF12345")?.id === "abcDEF12345");
check("vimeo", parseVideo("https://vimeo.com/76979871")?.embed === "https://player.vimeo.com/video/76979871?autoplay=1&dnt=1");
check("ordinary link isn't a video", parseVideo("https://youtube.com/@somechannel") === null && parseVideo("https://example.com/watch?v=abc") === null);
check("bad id rejected", parseVideo("https://youtu.be/<script>") === null);

// Note toolbar operations ("|" marks the selection: one = caret, two = a range)
const ed = (s: string): Edit => {
  const a = s.indexOf("|"), b = s.indexOf("|", a + 1);
  return b < 0 ? { text: s.replace("|", ""), start: a, end: a } : { text: s.slice(0, a) + s.slice(a + 1, b) + s.slice(b + 1), start: a, end: b - 1 };
};
const show = (e: Edit) => e.start === e.end ? e.text.slice(0, e.start) + "|" + e.text.slice(e.start) : e.text.slice(0, e.start) + "|" + e.text.slice(e.start, e.end) + "|" + e.text.slice(e.end);
const t = (name: string, got: Edit | null, want: string | null) => check(name, (got ? show(got) : null) === want, got ? JSON.stringify(show(got)) : "null");
t("bold wraps selection", wrap(ed("a |word| b"), "**"), "a **|word|** b");
t("bold again unwraps", wrap(ed("a **|word|** b"), "**"), "a |word| b");
t("bold with no selection puts caret inside", wrap(ed("a |"), "**"), "a **|**");
t("italic inside bold isn't mistaken for unwrapping", wrap(ed("**|x|**"), "*"), "***|x|***");
t("bullet on a line", setLines(ed("milk|"), "bullet"), "- milk|");
t("bullet again removes it", setLines(ed("- milk|"), "bullet"), "milk|");
t("checklist over several lines", setLines(ed("|a\nb|"), "task"), "|- [ ] a\n- [ ] b|");
t("numbered replaces bullets", setLines(ed("|- a\n- b|"), "number"), "|1. a\n2. b|");
t("heading", setLines(ed("Title|"), "heading"), "## Title|");
t("link from selected text selects the URL", link(ed("see |docs| here")), "see [docs](|https://|) here");
t("link from a selected URL selects the text", link(ed("|https://x.org|")), "[|link|](https://x.org)");
t("enter continues a bullet", enter(ed("- a|")), "- a\n- |");
t("enter continues a checklist unticked", enter(ed("- [x] a|")), "- [x] a\n- [ ] |");
t("enter continues numbering", enter(ed("1. a\n2. b|")), "1. a\n2. b\n3. |");
t("enter on an empty item ends the list", enter(ed("- a\n- |")), "- a\n|");
t("enter outside a list is left alone", enter(ed("plain|")), null);

// Bought storage (SQLite store): quota is free + bought, the total cap grows with purchases, and a
// payment txid can only be claimed once.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commonplace-unit-"));
  const st = sqliteStore(dir);
  const lim = { perOwner: 1000, total: 1500 };
  const put = (o: string, id: string, n: number) => st.put(o, id, 0, new Uint8Array(n), lim);
  const refused = async (o: string, id: string, n: number) => "status" in (await put(o, id, n));
  check("over the free allowance is refused", await refused("alice", "a1".padEnd(32, "0"), 1200));
  check("first claim of a txid succeeds", await st.claimPayment("t".repeat(64)));
  check("second claim of the same txid fails", !(await st.claimPayment("t".repeat(64))));
  check("grant returns the new extra", (await st.grant("alice", 1000)) === 1000 && (await st.grant("alice", 500)) === 1500);
  check("bought storage lifts the quota", !(await refused("alice", "a2".padEnd(32, "0"), 1200)));
  check("other identities don't get it", await refused("bob", "b1".padEnd(32, "0"), 1200));
  check("total cap grows with purchases", !(await refused("bob", "b2".padEnd(32, "0"), 900)), "1200 + 900 under 1500 + 1500");
  check("extra() reads back", (await st.extra("alice")) === 1500 && (await st.extra("bob")) === 0);
  await st.keepUnrecorded("u".repeat(64), '{"x":1}');
  await st.keepUnrecorded("u".repeat(64), '{"x":2}');
  const kept = await st.listUnrecorded();
  check("unrecorded payment kept once", kept.length === 1 && kept[0].payload === '{"x":1}', JSON.stringify(kept));
  await st.dropUnrecorded("u".repeat(64));
  check("unrecorded payment dropped once handled", (await st.listUnrecorded()).length === 0);
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
