/**
 * app.ts — the canvas UI. Connects to the BRC-100 wallet the user picks, then edits boards through
 * NotesStore.
 *
 * The canvas is an infinite plane: #world holds the cards in world coordinates and is moved with a
 * CSS transform (pan x/y, zoom s). Frames live in a layer under the cards, so they always sit
 * behind them; moving a frame carries the cards inside it.
 */
import { WalletClient, type WalletInterface } from "@bsv/sdk";
import { ConflictError, NotesStore, QuotaError, type Board, type Card, type Usage } from "./store";
import { renderMarkdown, safeHref, toggleTask } from "./markdown";
import { parseVideo } from "./video";
import { enter, link, setLines, wrap, type Edit } from "./format";

const BAR = 26;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const world = $("world"), canvas = $("canvas"), statusEl = $("status");
const frameLayer = $("frames"), cardLayer = $("cards");
const minimap = $<HTMLCanvasElement>("minimap");

const COLORS = ["#019AA8", "#4C7DFF", "#9B6BFF", "#E85D9E", "#E0A030", "#3FB57A", "#8796A8"];

let store: NotesStore;
let board: Board | null = null;
let dirty = false, saving = false, conflict = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let active: HTMLElement | null = null;
const imageUrls = new Map<string, Promise<string>>();

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function rid(): string { return Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => b.toString(16).padStart(2, "0")).join(""); }
function remember(k: string, v: string) { try { localStorage.setItem(k, v); } catch { /* storage blocked */ } }
function recall(k: string): string | null { try { return localStorage.getItem(k); } catch { return null; } }
const lastBoardKey = () => "commonplace:last:" + store.identityKey.slice(0, 16);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function setStatus(text: string, cls = "", action?: { label: string; run: () => void }) {
  statusEl.className = cls;
  statusEl.textContent = text;
  if (action) { const b = el("button", "btn quiet", action.label); b.onclick = action.run; statusEl.appendChild(b); }
}
// Bug reports go to email. The address is also shown as text in the tips, because mailto: links do
// nothing in some in-app and wallet browsers.
const REPORT_TO = "hello@utxoengineer.com";
function reportLink(error?: string): string {
  let wallet = "";
  try { wallet = localStorage.getItem("commonplace:wallet") ?? ""; } catch { /* storage blocked */ }
  const body = [
    "What I did:", "", "", "What happened:", "", "",
    "Wallet (MetaNet Desktop, Hodos, BSV Browser…):", "",
    "---",
    error ? "Error shown: " + error : "",
    "Wallet type: " + (wallet === "window.CWI" ? "browser wallet" : wallet === "json-api" ? "desktop wallet" : "not chosen"),
    "Browser: " + navigator.userAgent,
    "Page: " + location.host,
  ].join("\n");
  return "mailto:" + REPORT_TO + "?subject=" + encodeURIComponent("Commonplace bug") + "&body=" + encodeURIComponent(body);
}
function fail(err: unknown) {
  console.error(err);
  const msg = err instanceof Error ? err.message : String(err);
  const report = { label: "Report", run: () => { location.href = reportLink(msg); } };
  // A wallet refusing to sign a large request (BSV Browser stops at 1 MB) says something like
  // "…must be at most 1048576 bytes (got …)". Say what that means instead.
  if (/must be at most \d+ bytes/.test(msg)) return setStatus("Your wallet won't sign an upload this large. Try a smaller image.", "err", report);
  setStatus(msg, "err", report);
}
const timeShort = () => new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

// ---- saving ----
function markDirty() {
  if (!board || conflict) return;
  dirty = true;
  setStatus("Unsaved changes");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 500);
}
async function save(): Promise<void> {
  if (!board || !dirty || conflict) return;
  if (saving) { clearTimeout(saveTimer); saveTimer = setTimeout(save, 300); return; }
  saving = true; dirty = false;
  const b = board;
  setStatus("Saving…");
  try {
    await store.saveBoard(b.id, b.cards);
    if (!dirty) setStatus("Saved " + timeShort());
  } catch (e) {
    if (e instanceof ConflictError) {
      conflict = true;
      setStatus("Changed in another tab or device.", "warn", { label: "Reload", run: () => { openBoard(b.id).catch(fail); } });
    } else if (e instanceof QuotaError) {
      // Not retried on a timer: it can't succeed until there's room. Buying storage saves again.
      dirty = true;
      storageFull(e, () => save());
    } else {
      dirty = true;
      setStatus("Save failed: " + (e as Error).message + " (retrying)", "err");
      clearTimeout(saveTimer); saveTimer = setTimeout(save, 3000);
    }
  } finally { saving = false; }
}
async function flush() {
  clearTimeout(saveTimer);
  while (saving) await new Promise((r) => setTimeout(r, 50));
  await save();
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") save(); });

// ---- the view: pan and zoom ----
const view = { x: 0, y: 0, s: 1 };
const MIN_S = 0.1, MAX_S = 2.5;
let viewSaveTimer: ReturnType<typeof setTimeout> | undefined;
const viewKey = () => "commonplace:view:" + board!.id;

function applyView() {
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.s})`;
  const g = 24 * view.s;
  canvas.style.backgroundSize = `${g}px ${g}px`;
  canvas.style.backgroundPosition = `${view.x}px ${view.y}px`;
  $("zoomPct").textContent = Math.round(view.s * 100) + "%";
  scheduleMinimap();
  clearTimeout(viewSaveTimer);
  if (board) viewSaveTimer = setTimeout(() => remember(viewKey(), JSON.stringify(view)), 400);
}
/** A point on the screen, in world coordinates. */
function toWorld(clientX: number, clientY: number) {
  const r = canvas.getBoundingClientRect();
  return { x: (clientX - r.left - view.x) / view.s, y: (clientY - r.top - view.y) / view.s };
}
function zoomAt(cx: number, cy: number, s: number) {
  s = clamp(s, MIN_S, MAX_S);
  view.x = cx - (cx - view.x) * (s / view.s);
  view.y = cy - (cy - view.y) * (s / view.s);
  view.s = s;
  applyView();
}
function zoomCenter(factor: number) { zoomAt(canvas.clientWidth / 2, canvas.clientHeight / 2, view.s * factor); }
function bounds(cards: Card[]) {
  if (!cards.length) return null;
  return {
    x0: Math.min(...cards.map((c) => c.x)), y0: Math.min(...cards.map((c) => c.y)),
    x1: Math.max(...cards.map((c) => c.x + c.w)), y1: Math.max(...cards.map((c) => c.y + c.h)),
  };
}
function fit() {
  const b = bounds(board?.cards ?? []);
  if (!b) { view.x = 40; view.y = 40; view.s = 1; applyView(); return; }
  const pad = 60, cw = canvas.clientWidth, ch = canvas.clientHeight;
  view.s = clamp(Math.min((cw - pad * 2) / (b.x1 - b.x0), (ch - pad * 2) / (b.y1 - b.y0)), MIN_S, 1);
  view.x = cw / 2 - ((b.x0 + b.x1) / 2) * view.s;
  view.y = ch / 2 - ((b.y0 + b.y1) / 2) * view.s;
  applyView();
}
function restoreView() {
  try {
    const v = JSON.parse(recall(viewKey()) ?? "null");
    if (v && [v.x, v.y, v.s].every(Number.isFinite)) { Object.assign(view, { x: v.x, y: v.y, s: clamp(v.s, MIN_S, MAX_S) }); applyView(); return; }
  } catch { /* ignore a bad saved view */ }
  fit();
}
$("zoomIn").onclick = () => zoomCenter(1.25);
$("zoomOut").onclick = () => zoomCenter(0.8);
$("zoomPct").onclick = () => zoomCenter(1 / view.s);
$("zoomFit").onclick = fit;

// Ctrl/⌘ + wheel (and trackpad pinch, which arrives as ctrl + wheel) zooms; plain wheel pans.
canvas.addEventListener("wheel", (e) => {
  const t = e.target as HTMLElement;
  if (!e.ctrlKey && !e.metaKey) {
    const scroller = t.closest<HTMLElement>(".md, textarea");
    if (scroller && scroller.scrollHeight > scroller.clientHeight) return;
  }
  e.preventDefault();
  if (e.ctrlKey || e.metaKey) {
    const r = canvas.getBoundingClientRect();
    zoomAt(e.clientX - r.left, e.clientY - r.top, view.s * Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0025) * (e.ctrlKey && !e.metaKey ? 4 : 1)));
  } else {
    view.x -= e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
    view.y -= e.shiftKey && !e.deltaX ? 0 : e.deltaY;
    applyView();
  }
}, { passive: false });

/**
 * Empty canvas, or the empty inside of a frame: double-clicking either adds a note. Dragging empty
 * canvas pans; dragging the inside of a frame moves that frame (see drag()).
 */
const isFrameBody = (t: EventTarget | null) => t instanceof HTMLElement && t.classList.contains("fbody");
const isBackground = (t: EventTarget | null) =>
  t === canvas || t === world || t === frameLayer || t === cardLayer || isFrameBody(t);

// Both the pan and the frame drag capture the pointer, which stops the browser's own dblclick from
// arriving, so a double-click is detected here: two presses close in time and place.
let lastPress = { t: 0, x: 0, y: 0 };
// Anything in between (a click elsewhere, a key) means the next press isn't a double-click.
document.addEventListener("pointerdown", (e) => { if (!isBackground(e.target)) lastPress.t = 0; }, true);
document.addEventListener("keydown", () => { lastPress.t = 0; }, true);
/** Records a press; on the second of a double-click, adds a note there and returns true. */
function doubleClickAddsNote(e: PointerEvent): boolean {
  const now = performance.now();
  if (now - lastPress.t < 350 && Math.hypot(e.clientX - lastPress.x, e.clientY - lastPress.y) < 6) {
    lastPress = { t: 0, x: 0, y: 0 };
    const p = toWorld(e.clientX, e.clientY);
    const c = addCard({ type: "text", text: "", w: 260, h: 180 }, { x: p.x - 20, y: p.y - 13 });
    setTimeout(() => editNote(c.id), 0);
    return true;
  }
  lastPress = { t: now, x: e.clientX, y: e.clientY };
  return false;
}
canvas.addEventListener("pointerdown", (e) => {
  if (!(e.button === 1 || (e.button === 0 && isBackground(e.target)))) return;
  e.preventDefault();
  if (active) { active.classList.remove("active"); active = null; }
  (document.activeElement as HTMLElement | null)?.blur?.();
  if (e.button === 0 && board && doubleClickAddsNote(e)) return;
  canvas.setPointerCapture(e.pointerId);
  const sx = e.clientX, sy = e.clientY, ox = view.x, oy = view.y;
  document.body.classList.add("panning");
  const onMove = (ev: PointerEvent) => { view.x = ox + ev.clientX - sx; view.y = oy + ev.clientY - sy; applyView(); };
  const onUp = () => {
    canvas.removeEventListener("pointermove", onMove);
    canvas.removeEventListener("pointerup", onUp);
    canvas.removeEventListener("pointercancel", onUp);
    document.body.classList.remove("panning");
  };
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointercancel", onUp);
});

// ---- minimap ----
let mapQueued = false;
let mapGeom: { x0: number; y0: number; k: number; ox: number; oy: number } | null = null;
function scheduleMinimap() {
  if (mapQueued) return;
  mapQueued = true;
  requestAnimationFrame(() => { mapQueued = false; drawMinimap(); });
}
function drawMinimap() {
  const cards = board?.cards ?? [];
  minimap.classList.toggle("off", cards.length === 0);
  if (!cards.length) return;
  const dpr = window.devicePixelRatio || 1, W = 180, H = 120;
  if (minimap.width !== W * dpr) { minimap.width = W * dpr; minimap.height = H * dpr; }
  const g = minimap.getContext("2d")!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const vp = { x0: -view.x / view.s, y0: -view.y / view.s, x1: (canvas.clientWidth - view.x) / view.s, y1: (canvas.clientHeight - view.y) / view.s };
  const b = bounds(cards)!;
  const x0 = Math.min(b.x0, vp.x0), y0 = Math.min(b.y0, vp.y0), x1 = Math.max(b.x1, vp.x1), y1 = Math.max(b.y1, vp.y1);
  const pad = 6, k = Math.min((W - pad * 2) / (x1 - x0), (H - pad * 2) / (y1 - y0));
  const ox = (W - (x1 - x0) * k) / 2, oy = (H - (y1 - y0) * k) / 2;
  mapGeom = { x0, y0, k, ox, oy };
  const rx = (x: number) => ox + (x - x0) * k, ry = (y: number) => oy + (y - y0) * k;
  for (const c of cards.filter((c) => c.type === "frame")) {
    g.fillStyle = (c.color ?? COLORS[0]) + "33"; g.strokeStyle = (c.color ?? COLORS[0]) + "aa"; g.lineWidth = 1;
    g.fillRect(rx(c.x), ry(c.y), c.w * k, c.h * k); g.strokeRect(rx(c.x) + 0.5, ry(c.y) + 0.5, c.w * k - 1, c.h * k - 1);
  }
  const css = getComputedStyle(document.documentElement);
  g.fillStyle = css.getPropertyValue("--map-card").trim() || "#3a4866";
  for (const c of cards.filter((c) => c.type !== "frame")) g.fillRect(rx(c.x), ry(c.y), Math.max(2, c.w * k), Math.max(2, c.h * k));
  g.strokeStyle = css.getPropertyValue("--map-view").trim() || "#01b3bd"; g.lineWidth = 1.5;
  g.strokeRect(rx(vp.x0), ry(vp.y0), (vp.x1 - vp.x0) * k, (vp.y1 - vp.y0) * k);
}
minimap.addEventListener("pointerdown", (e) => {
  e.preventDefault(); e.stopPropagation();
  minimap.setPointerCapture(e.pointerId);
  const go = (ev: PointerEvent) => {
    if (!mapGeom) return;
    const r = minimap.getBoundingClientRect();
    const wx = mapGeom.x0 + (ev.clientX - r.left - mapGeom.ox) / mapGeom.k;
    const wy = mapGeom.y0 + (ev.clientY - r.top - mapGeom.oy) / mapGeom.k;
    view.x = canvas.clientWidth / 2 - wx * view.s;
    view.y = canvas.clientHeight / 2 - wy * view.s;
    applyView();
  };
  go(e);
  const up = () => { minimap.removeEventListener("pointermove", go); minimap.removeEventListener("pointerup", up); };
  minimap.addEventListener("pointermove", go);
  minimap.addEventListener("pointerup", up);
});
window.addEventListener("resize", scheduleMinimap);

// ---- boards ----
function renderBoardSel() {
  const sel = $<HTMLSelectElement>("boardSel");
  sel.innerHTML = "";
  for (const b of store.manifest.boards) { const o = el("option", undefined, b.name); o.value = b.id; sel.appendChild(o); }
  if (board) sel.value = board.id;
}
const boardName = (id: string) => store.manifest.boards.find((b) => b.id === id)?.name ?? "";

async function openBoard(id: string) {
  await flush();
  setStatus("Opening…");
  const b = await store.loadBoard(id);
  board = b; conflict = false; dirty = false; active = null;
  remember(lastBoardKey(), id);
  history.replaceState(null, "", location.pathname + location.search + "#" + id);
  document.title = boardName(id) + " · Commonplace";
  renderBoardSel(); renderAll(); restoreView();
  setStatus(b.cards.length ? "Saved" : "Empty board");
}
$<HTMLSelectElement>("boardSel").onchange = (e) => { openBoard((e.target as HTMLSelectElement).value).catch(fail); };

let nameMode: "new" | "rename" | null = null;
function showNameForm(mode: typeof nameMode) {
  nameMode = mode;
  $("boardBtns").classList.toggle("on", !mode);
  $("nameForm").classList.toggle("on", !!mode);
  const inp = $<HTMLInputElement>("nameInput");
  if (mode) { inp.value = mode === "rename" && board ? boardName(board.id) : ""; inp.focus(); inp.select(); }
}
async function submitName() {
  const name = $<HTMLInputElement>("nameInput").value.replace(/\s+/g, " ").trim().slice(0, 80);
  if (!name) return;
  const mode = nameMode;
  showNameForm(null);
  await flush();
  if (mode === "new") {
    setStatus("Creating…");
    const ref = await store.createBoard(name);
    await openBoard(ref.id);
  } else if (board) {
    await store.renameBoard(board.id, name);
    renderBoardSel();
    document.title = name + " · Commonplace";
    setStatus("Renamed");
  }
}
$("newBoardBtn").onclick = () => showNameForm("new");
$("renameBtn").onclick = () => showNameForm("rename");
$("nameOk").onclick = () => { submitName().catch(fail); };
$("nameCancel").onclick = () => showNameForm(null);
$<HTMLInputElement>("nameInput").onkeydown = (e) => {
  if (e.key === "Enter") submitName().catch(fail);
  if (e.key === "Escape") showNameForm(null);
};

let delArmed: ReturnType<typeof setTimeout> | null = null;
$("deleteBtn").onclick = async (e) => {
  const btn = e.currentTarget as HTMLButtonElement;
  if (!board) return;
  if (store.manifest.boards.length < 2) { setStatus("Keep at least one board", "warn"); return; }
  const reset = () => { delArmed = null; btn.textContent = "Delete"; btn.classList.remove("danger"); };
  if (!delArmed) {
    btn.textContent = `Delete "${boardName(board.id)}"?`;
    btn.classList.add("danger");
    delArmed = setTimeout(reset, 4000);
    return;
  }
  clearTimeout(delArmed); reset();
  try {
    clearTimeout(saveTimer); dirty = false;
    const id = board.id; board = null;
    await store.deleteBoard(id);
    await openBoard(store.manifest.boards[0].id);
  } catch (err) { fail(err); }
};

// ---- cards ----
const topZ = (frames: boolean) => board!.cards.filter((c) => (c.type === "frame") === frames).reduce((m, c) => Math.max(m, c.z || 0), 0);
/**
 * Where a new card goes: the free spot nearest the middle of the view, searching outward in rings.
 * Cards mustn't overlap other cards; overlapping a frame is fine (that's how you put things in one).
 * A new frame avoids other frames instead.
 */
function viewCenter(w: number, h: number, frame = false) {
  const r = canvas.getBoundingClientRect();
  const c = toWorld(r.left + canvas.clientWidth / 2, r.top + canvas.clientHeight / 2);
  const others = board!.cards.filter((x) => (x.type === "frame") === frame);
  const gap = 16;
  const free = (x: number, y: number) => others.every((o) =>
    x + w + gap <= o.x || o.x + o.w + gap <= x || y + h + gap <= o.y || o.y + o.h + gap <= y);
  const x0 = c.x - w / 2, y0 = c.y - h / 2, step = 40;
  for (let ring = 0; ring <= 30; ring++) {
    for (let i = -ring; i <= ring; i++) for (let j = -ring; j <= ring; j++) {
      if (Math.max(Math.abs(i), Math.abs(j)) !== ring) continue;
      const x = x0 + i * step, y = y0 + j * step;
      if (free(x, y)) return { x: Math.round(x), y: Math.round(y) };
    }
  }
  return { x: Math.round(x0), y: Math.round(y0) };
}
function addCard(card: Omit<Card, "id" | "x" | "y" | "z">, at?: { x: number; y: number }): Card {
  const p = at ?? viewCenter(card.w, card.h, card.type === "frame");
  const c: Card = { ...card, id: rid(), x: Math.round(p.x), y: Math.round(p.y), z: topZ(card.type === "frame") + 1 };
  board!.cards.push(c);
  renderCard(c);
  markDirty();
  // A brief glow, so it's clear where the new card went.
  const node = nodeOf(c.id);
  if (node) { node.classList.add("fresh"); setTimeout(() => node.classList.remove("fresh"), 1400); }
  return c;
}
function normalizeUrl(s: string) {
  s = s.trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s) && /^[^\s]+\.[^\s]+$/.test(s)) s = "https://" + s;
  return s;
}
const isUrl = (s: string) => /^https?:\/\/[^\s]+$/i.test(s.trim());
const nodeOf = (id: string) => world.querySelector<HTMLElement>(`.card[data-id="${id}"]`);

function renderAll() {
  frameLayer.innerHTML = ""; cardLayer.innerHTML = "";
  if (!board!.cards.length) {
    const hint = el("div", "hint");
    hint.innerHTML = "<b>An empty board.</b><br>Double-click anywhere to write a note.<br>Paste (⌘V) a link, a YouTube video or a screenshot straight onto the canvas.<br>Use <b>+ Frame</b> to make sections, and <b>?</b> at the top right for more tips.";
    cardLayer.appendChild(hint);
  }
  board!.cards.forEach(renderCard);
  scheduleMinimap();
}

function imageUrl(id: string): Promise<string> {
  let p = imageUrls.get(id);
  if (!p) {
    p = store.getImage(id).then((blob) => URL.createObjectURL(blob));
    p.catch(() => imageUrls.delete(id));
    imageUrls.set(id, p);
  }
  return p;
}

const LABEL: Record<Card["type"], string> = { text: "Note", image: "Image", link: "Link", video: "Video", frame: "Frame" };

function renderCard(c: Card) {
  cardLayer.querySelector(".hint")?.remove();
  const node = el("div", "card " + c.type);
  node.dataset.id = c.id;
  const head = el("div", "head");
  const del = el("button", "del", "×"); del.title = c.type === "frame" ? "Remove frame (keeps its cards)" : "Remove";
  const body = el("div", "body");

  if (c.type === "frame") {
    node.style.setProperty("--fc", c.color ?? COLORS[0]);
    const label = el("input", "flabel"); label.value = c.title ?? ""; label.placeholder = "Untitled frame"; label.readOnly = true;
    label.size = Math.max(8, Math.min(40, (c.title ?? "").length + 2));
    label.oninput = () => { c.title = label.value; label.size = Math.max(8, Math.min(40, label.value.length + 2)); markDirty(); };
    const endEdit = () => { label.readOnly = true; node.classList.remove("editing"); };
    label.onblur = endEdit;
    label.onkeydown = (e) => { if (e.key === "Enter" || e.key === "Escape") label.blur(); };
    head.ondblclick = (e) => { e.stopPropagation(); label.readOnly = false; node.classList.add("editing"); label.focus(); label.select(); };
    const sw = el("button", "swatch"); sw.title = "Colour";
    const pal = el("div", "palette");
    for (const col of COLORS) {
      const b = el("button"); b.style.background = col; b.title = col;
      b.onclick = (e) => { e.stopPropagation(); c.color = col; node.style.setProperty("--fc", col); pal.classList.remove("on"); markDirty(); scheduleMinimap(); };
      pal.appendChild(b);
    }
    sw.onclick = (e) => { e.stopPropagation(); pal.classList.toggle("on"); };
    head.append(label, el("span", "grow"), sw, del, pal);
    body.className = "fbody";
  } else {
    head.appendChild(el("span", "grow", c.type === "video" ? (parseVideo(c.url ?? "")?.provider ?? "Video") : LABEL[c.type]));
    if ((c.type === "video" || c.type === "link") && safeHref(c.url)) {
      const out = el("a", "out", "↗"); out.href = safeHref(c.url)!; out.target = "_blank"; out.rel = "noopener noreferrer"; out.title = "Open in a new tab";
      head.appendChild(out);
    }
    head.appendChild(del);
  }

  if (c.type === "text") {
    renderNoteBody(body, c);
  } else if (c.type === "image") {
    const slot = el("div", "loading", "Decrypting…");
    body.appendChild(slot);
    if (c.imageId) imageUrl(c.imageId).then((url) => {
      const img = el("img"); img.alt = c.title || "image"; img.src = url; img.draggable = false;
      slot.replaceWith(img);
    }).catch((e) => { slot.textContent = "Couldn't load: " + e.message; });
    const cap = el("input", "cap"); cap.placeholder = "Caption"; cap.value = c.title ?? "";
    cap.oninput = () => { c.title = cap.value; markDirty(); };
    body.appendChild(cap);
  } else if (c.type === "video") {
    const v = parseVideo(c.url ?? "");
    const poster = el("button", "poster");
    poster.title = "Play (loads the player from " + (v?.provider ?? "the video site") + ")";
    poster.append(el("span", "play"), el("span", "vhost", v ? v.provider + (v.start ? " · from " + fmtTime(v.start) : "") : "Unrecognised video link"));
    poster.onclick = () => {
      if (!v) return;
      const f = el("iframe");
      f.src = v.embed;
      f.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
      f.allowFullscreen = true;
      // YouTube refuses to play with no referrer at all; send only this site's origin.
      f.referrerPolicy = "strict-origin-when-cross-origin";
      poster.replaceWith(f);
    };
    const ttl = el("input", "cap"); ttl.placeholder = "Title"; ttl.value = c.title ?? "";
    ttl.oninput = () => { c.title = ttl.value; markDirty(); };
    body.append(poster, ttl);
  } else if (c.type === "link") {
    const ttl = el("input", "ttl"); ttl.placeholder = "Title"; ttl.value = c.title ?? "";
    ttl.oninput = () => { c.title = ttl.value; markDirty(); };
    const href = safeHref(c.url);
    const a = href ? el("a", undefined, c.url) : el("span", undefined, c.url);
    if (href && a instanceof HTMLAnchorElement) { a.href = href; a.target = "_blank"; a.rel = "noopener noreferrer"; }
    body.appendChild(ttl); body.appendChild(a);
  }

  const grip = el("div", "grip"); grip.title = "Resize";
  node.append(head, body, grip);
  place(node, c);
  del.onclick = () => {
    board!.cards = board!.cards.filter((x) => x.id !== c.id);
    node.remove();
    if (!board!.cards.length) renderAll();
    markDirty(); scheduleMinimap();
  };
  node.addEventListener("pointerdown", () => focusCard(c, node));
  drag(head, c, node, "move");
  if (c.type === "frame") drag(body, c, node, "move"); // grab a frame anywhere it's empty
  drag(grip, c, node, "size");
  (c.type === "frame" ? frameLayer : cardLayer).appendChild(node);
}
const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

/** A note shows formatted Markdown; clicking it switches to editing the source. */
function renderNoteBody(body: HTMLElement, c: Card) {
  body.innerHTML = "";
  const md = el("div", "md");
  if ((c.text ?? "").trim()) md.innerHTML = renderMarkdown(c.text ?? "");
  else md.appendChild(el("span", "placeholder", "Click to write…"));
  md.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (t.closest("a")) return;
    if (t instanceof HTMLInputElement && t.type === "checkbox") {
      c.text = toggleTask(c.text ?? "", Number(t.dataset.line));
      markDirty(); renderNoteBody(body, c);
      return;
    }
    editNote(c.id);
  });
  body.appendChild(md);
}
function editNote(id: string) {
  const c = board?.cards.find((x) => x.id === id), node = nodeOf(id);
  if (!c || !node) return;
  const body = node.querySelector<HTMLElement>(".body")!;
  if (body.querySelector("textarea")) return;
  const scroll = body.querySelector<HTMLElement>(".md")?.scrollTop ?? 0;
  body.innerHTML = "";
  const ta = el("textarea"); ta.value = c.text ?? ""; ta.placeholder = "Write…";
  ta.oninput = () => { c.text = ta.value; markDirty(); };
  const apply = (op: (e: Edit) => Edit | null): boolean => {
    const r = op({ text: ta.value, start: ta.selectionStart, end: ta.selectionEnd });
    if (!r) return false;
    ta.value = r.text;
    ta.setSelectionRange(r.start, r.end);
    c.text = ta.value; markDirty();
    return true;
  };
  ta.onkeydown = (e) => {
    if (e.key === "Escape") { ta.blur(); return; }
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === "Enter" && !e.shiftKey && !mod && apply(enter)) { e.preventDefault(); return; }
    if (mod && !e.shiftKey && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === "b") { e.preventDefault(); apply((x) => wrap(x, "**")); }
      if (k === "i") { e.preventDefault(); apply((x) => wrap(x, "*")); }
      if (k === "k") { e.preventDefault(); apply(link); }
    }
  };
  ta.onblur = () => renderNoteBody(body, c);
  // The toolbar writes the formatting, so nobody has to know Markdown. Its buttons don't take focus,
  // so the note stays open and the selection is kept.
  const bar = el("div", "fmt");
  const tools: Array<[string, string, string, (e: Edit) => Edit | null]> = [
    ["B", "Bold (⌘B)", "b", (x) => wrap(x, "**")],
    ["I", "Italic (⌘I)", "i", (x) => wrap(x, "*")],
    ["H", "Heading", "h", (x) => setLines(x, "heading")],
    ["•", "Bulleted list", "ul", (x) => setLines(x, "bullet")],
    ["1.", "Numbered list", "ol", (x) => setLines(x, "number")],
    ["☐", "Checklist", "task", (x) => setLines(x, "task")],
    ["🔗", "Link (⌘K)", "link", link],
  ];
  for (const [label, title, cls, op] of tools) {
    const b = el("button", "f-" + cls, label); b.title = title; b.type = "button";
    b.addEventListener("pointerdown", (e) => { e.preventDefault(); e.stopPropagation(); });
    b.addEventListener("click", (e) => { e.preventDefault(); apply(op); ta.focus(); });
    bar.appendChild(b);
  }
  body.append(bar, ta);
  node.classList.add("editing");
  ta.addEventListener("blur", () => node.classList.remove("editing"), { once: true });
  ta.focus();
  ta.scrollTop = scroll;
  ta.setSelectionRange(ta.value.length, ta.value.length);
}

function place(node: HTMLElement, c: Card) {
  node.style.left = c.x + "px"; node.style.top = c.y + "px";
  node.style.width = c.w + "px"; node.style.height = c.h + "px"; node.style.zIndex = String(c.z);
}
function focusCard(c: Card, node: HTMLElement) {
  if (active !== node) { active?.classList.remove("active"); active = node; node.classList.add("active"); }
  const z = topZ(c.type === "frame");
  if ((c.z || 0) < z) { c.z = z + 1; node.style.zIndex = String(c.z); markDirty(); }
}

/** Cards whose centre is inside the frame, and smaller frames wholly inside it. */
function contents(f: Card): Card[] {
  return board!.cards.filter((c) => {
    if (c === f) return false;
    if (c.type === "frame") return c.x >= f.x && c.y >= f.y && c.x + c.w <= f.x + f.w && c.y + c.h <= f.y + f.h;
    const cx = c.x + c.w / 2, cy = c.y + c.h / 2;
    return cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h;
  });
}

const MIN_SIZE: Record<Card["type"], [number, number]> = { text: [120, 80], image: [120, 80], link: [160, 70], video: [240, 170], frame: [200, 120] };

function drag(handle: HTMLElement, c: Card, node: HTMLElement, mode: "move" | "size") {
  handle.addEventListener("pointerdown", (e) => {
    const t = e.target as HTMLElement;
    if (e.button !== 0 || t.closest("button, a") || (t instanceof HTMLInputElement && !t.readOnly)) return;
    e.preventDefault(); e.stopPropagation();
    if (isFrameBody(t)) {
      // The inside of a frame: close any open note, and a double-click still adds a note here.
      (document.activeElement as HTMLElement | null)?.blur?.();
      if (doubleClickAddsNote(e)) return;
    }
    focusCard(c, node);
    handle.setPointerCapture(e.pointerId);
    const sx = e.clientX, sy = e.clientY;
    const ox = mode === "move" ? c.x : c.w, oy = mode === "move" ? c.y : c.h;
    const riders = mode === "move" && c.type === "frame" ? contents(c).map((r) => ({ r, x: r.x, y: r.y, n: nodeOf(r.id) })) : [];
    let moved = false;
    document.body.classList.add("dragging");
    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - sx) / view.s, dy = (ev.clientY - sy) / view.s;
      moved = true;
      if (mode === "move") {
        c.x = Math.round(ox + dx); c.y = Math.round(oy + dy);
        for (const m of riders) { m.r.x = Math.round(m.x + dx); m.r.y = Math.round(m.y + dy); if (m.n) place(m.n, m.r); }
      } else {
        const [mw, mh] = MIN_SIZE[c.type];
        c.w = Math.max(mw, Math.round(ox + dx)); c.h = Math.max(mh, Math.round(oy + dy));
      }
      place(node, c);
      scheduleMinimap();
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      document.body.classList.remove("dragging");
      if (moved) markDirty();
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  });
}

// ---- adding ----
$("addNote").onclick = () => { if (!board) return; const c = addCard({ type: "text", text: "", w: 260, h: 180 }); editNote(c.id); };
$("addFrame").onclick = () => {
  if (!board) return;
  const n = board!.cards.filter((c) => c.type === "frame").length;
  const c = addCard({ type: "frame", title: "", color: COLORS[n % COLORS.length], w: 640, h: 420 });
  nodeOf(c.id)?.querySelector(".head")?.dispatchEvent(new MouseEvent("dblclick"));
};
function addLink(raw: string, at?: { x: number; y: number }) {
  if (!board) return;
  const url = normalizeUrl(raw);
  if (!url) return;
  if (parseVideo(url)) { addCard({ type: "video", url, title: "", w: 480, h: 270 + BAR + 30 }, at); return; }
  let host = "";
  try { host = new URL(url).hostname.replace(/^www\./, ""); } catch { /* not a URL; kept as text */ }
  addCard({ type: "link", url, title: host, w: 280, h: 96 }, at);
}
// The link box says what will happen as you type, and has an Add button as well as Enter.
const linkInput = $<HTMLInputElement>("linkInput"), linkAdd = $<HTMLButtonElement>("linkAdd"), linkHint = $("linkHint");
function linkState(): { ok: boolean; text: string } {
  const raw = linkInput.value.trim();
  if (!raw) return { ok: false, text: "" };
  const url = normalizeUrl(raw);
  if (!isUrl(url)) return { ok: false, text: "That doesn't look like a web address yet" };
  const v = parseVideo(url);
  return { ok: true, text: v ? `Press Enter or Add for a ${v.provider} video card` : "Press Enter or Add for a link card" };
}
function updateLinkBox() {
  const s = linkState();
  linkAdd.disabled = !s.ok;
  linkHint.textContent = s.text;
  linkHint.className = s.text ? (s.ok ? "on" : "on warn") : "";
}
function submitLink() {
  if (!linkState().ok) return;
  addLink(linkInput.value);
  linkInput.value = ""; updateLinkBox(); linkInput.blur();
}
linkInput.oninput = updateLinkBox;
linkInput.onfocus = updateLinkBox;
linkInput.onblur = () => setTimeout(() => { linkHint.className = ""; }, 150);
linkInput.onkeydown = (e) => {
  if (e.key === "Enter") submitLink();
  if (e.key === "Escape") { linkInput.value = ""; updateLinkBox(); linkInput.blur(); }
};
linkAdd.addEventListener("pointerdown", (e) => e.preventDefault());
linkAdd.onclick = submitLink;
updateLinkBox();

// ---- sections: the board's frames, as a table of contents ----
const sectionsPanel = $("sectionsPanel");
/** Frames in reading order: top to bottom, then left to right within a row. */
function sections(): Card[] {
  const fs = (board?.cards ?? []).filter((c) => c.type === "frame");
  return fs.sort((a, b) => (Math.abs(a.y - b.y) < 80 ? a.x - b.x : a.y - b.y));
}
function renderSections() {
  sectionsPanel.innerHTML = "";
  const list = sections();
  sectionsPanel.appendChild(el("div", "ptitle", "Sections"));
  if (!list.length) {
    sectionsPanel.appendChild(el("p", "muted", "No sections yet. + Frame makes one: a labelled area you can drag cards into. Each frame shows up here, so you can jump between them."));
    return;
  }
  for (const f of list) {
    const b = el("button", "sec");
    const dot = el("span", "dot"); dot.style.background = f.color ?? COLORS[0];
    b.append(dot, el("span", f.title ? "" : "muted", f.title || "Untitled frame"));
    b.onclick = () => { closePanels(); glideTo(f); };
    sectionsPanel.appendChild(b);
  }
  const all = el("button", "sec all", "Whole board"); all.onclick = () => { closePanels(); fit(); };
  sectionsPanel.appendChild(all);
}
/** Moves the view smoothly so a card (usually a frame) fills the screen. */
function glideTo(c: Card) {
  const pad = 50, cw = canvas.clientWidth, ch = canvas.clientHeight;
  const s = clamp(Math.min((cw - pad * 2) / c.w, (ch - pad * 2) / c.h), MIN_S, 1);
  const to = { x: cw / 2 - (c.x + c.w / 2) * s, y: ch / 2 - (c.y + c.h / 2) * s, s };
  const from = { ...view }, t0 = performance.now(), dur = 420;
  const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
  const step = (now: number) => {
    const k = ease(Math.min(1, (now - t0) / dur));
    view.x = from.x + (to.x - from.x) * k; view.y = from.y + (to.y - from.y) * k; view.s = from.s + (to.s - from.s) * k;
    applyView();
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  const n = nodeOf(c.id);
  if (n) { n.classList.add("fresh"); setTimeout(() => n.classList.remove("fresh"), 1400); }
}

// ---- tips ----
const tipsPanel = $("tipsPanel"), storagePanel = $("storagePanel");
function closePanels() { for (const p of [sectionsPanel, tipsPanel, storagePanel]) p.classList.remove("on"); }
function togglePanel(p: HTMLElement) {
  const open = !p.classList.contains("on");
  closePanels();
  if (open) { if (p === sectionsPanel) renderSections(); p.classList.add("on"); }
}
$("sectionsBtn").onclick = (e) => { e.stopPropagation(); togglePanel(sectionsPanel); };
$("tipsBtn").onclick = (e) => { e.stopPropagation(); togglePanel(tipsPanel); remember("commonplace:tips-seen", "1"); };
$("tipsClose").onclick = closePanels;
$<HTMLAnchorElement>("reportBug").href = reportLink();
for (const p of [sectionsPanel, tipsPanel, storagePanel, $("sectionsBtn"), $("tipsBtn"), $("storageBtn")]) p.addEventListener("pointerdown", (e) => e.stopPropagation());

// ---- storage: what's used, and buying more ----
const MBf = (b: number) => b < 1048576 ? Math.max(1, Math.round(b / 1024)) + " KB" : (b / 1048576).toFixed(b < 10 * 1048576 ? 1 : 0).replace(/\.0$/, "") + " MB";
let afterBuy: (() => void) | null = null;

async function showStorage(fullMsg?: string) {
  $("storageMsg").textContent = fullMsg ?? "";
  $("storageMsg").style.display = fullMsg ? "" : "none";
  $("storageBuyRow").style.display = "none";
  $("storageNote").style.display = "none";
  $("storageNums").textContent = "Checking…";
  closePanels(); storagePanel.classList.add("on");
  let u: Usage;
  try { u = await store.usage(); } catch (e) { $("storageNums").textContent = "Couldn't check: " + (e as Error).message; return; }
  const pct = Math.min(100, (u.bytes / u.quota) * 100);
  const bar = $("storageBar"); bar.style.width = pct + "%"; bar.classList.toggle("full", pct >= 99);
  $("storageNums").textContent = `${MBf(u.bytes)} of ${MBf(u.quota)} used` +
    (u.bought ? ` (${MBf(u.free)} free + ${MBf(u.bought)} bought).` : ` (free allowance).`);
  if (u.pack) {
    const usd = u.pack.usd != null ? ` (about $${u.pack.usd.toFixed(2)})` : "";
    const btn = $<HTMLButtonElement>("storageBuy");
    btn.textContent = `Add ${MBf(u.pack.bytes)} for ${u.pack.sats.toLocaleString()} sats${usd}`;
    btn.disabled = false;
    $("storageBuyRow").style.display = "";
    $("storageNote").style.display = "";
  }
}

/** A save or upload hit the limit: say so, offer storage, and finish the job once it's bought. */
function storageFull(e: QuotaError, retry: () => void) {
  if (e.serverFull) { setStatus("This server is full right now. Your boards are safe and readable.", "err"); return; }
  afterBuy = retry;
  setStatus("Storage full. Not saved yet.", "err", { label: "Add storage", run: () => { showStorage(); } });
  showStorage("Your storage is full, so the last change isn't saved yet. Add storage and it saves straight away.");
}

$("storageBtn").onclick = (e) => { e.stopPropagation(); if (storagePanel.classList.contains("on")) closePanels(); else showStorage(); };
$("storageClose").onclick = closePanels;

// Delete all my data: click once to arm, again within 6 seconds to delete.
let wipeArmed: ReturnType<typeof setTimeout> | null = null;
function resetWipe() {
  if (wipeArmed) clearTimeout(wipeArmed);
  wipeArmed = null;
  const btn = $<HTMLButtonElement>("wipeBtn");
  btn.textContent = "Delete all my data"; btn.classList.remove("danger"); btn.disabled = false;
}
$("wipeBtn").onclick = async () => {
  const btn = $<HTMLButtonElement>("wipeBtn");
  if (!wipeArmed) {
    btn.textContent = "Delete everything? Click again";
    btn.classList.add("danger");
    wipeArmed = setTimeout(resetWipe, 6000);
    return;
  }
  clearTimeout(wipeArmed); wipeArmed = null;
  btn.disabled = true; btn.textContent = "Deleting…";
  // Stop any pending save so it can't write the old board back after it's deleted.
  clearTimeout(saveTimer);
  while (saving) await new Promise((r) => setTimeout(r, 50));
  dirty = false;
  const oldIds = store.manifest.boards.map((b) => b.id);
  board = null;
  try {
    await store.deleteEverything((done, total) => { btn.textContent = `Deleting… ${done} of ${total}`; });
    for (const id of oldIds) { try { localStorage.removeItem("commonplace:view:" + id); } catch { /* storage blocked */ } }
    for (const p of imageUrls.values()) p.then((u) => URL.revokeObjectURL(u), () => {});
    imageUrls.clear();
    await openBoard(store.manifest.boards[0].id);
    resetWipe();
    await showStorage();
    setStatus("All your data was deleted. This is a fresh board.");
  } catch (err) {
    resetWipe();
    $("storageNums").textContent = "Not finished: " + (err as Error).message + ". Click Delete all my data again to finish.";
    // Whatever survived, reconnect so the screen matches the server.
    try { await store.connect(); await openBoard(store.manifest.boards[0].id); } catch (e) { fail(e); }
  }
};
$("storageBuy").onclick = async () => {
  const btn = $<HTMLButtonElement>("storageBuy");
  btn.disabled = true; btn.textContent = "Waiting for your wallet…";
  try {
    await store.buyStorage();
    setStatus("Storage added.");
    const retry = afterBuy; afterBuy = null;
    await showStorage();
    retry?.();
  } catch (err) {
    btn.disabled = false;
    $("storageNums").textContent = "Not bought: " + (err as Error).message + ". Check your wallet's activity to see whether a payment went out.";
  }
};

// ---- light / dark ----
function applyTheme(t: string) {
  document.documentElement.dataset.theme = t;
  $("themeBtn").textContent = t === "light" ? "☾" : "☀";
  $("themeBtn").title = t === "light" ? "Dark mode" : "Light mode";
  scheduleMinimap();
}
applyTheme(document.documentElement.dataset.theme === "light" ? "light" : "dark");
$("themeBtn").onclick = () => {
  const t = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  remember("commonplace:theme", t);
  applyTheme(t);
};
document.addEventListener("pointerdown", closePanels);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closePanels(); });
$("addImage").onclick = () => $("fileInput").click();
$<HTMLInputElement>("fileInput").onchange = (e) => {
  const input = e.target as HTMLInputElement;
  addImages(Array.from(input.files ?? []));
  input.value = "";
};

function imageSize(file: Blob): Promise<{ w: number; h: number }> {
  return new Promise((res) => {
    const u = URL.createObjectURL(file), i = new Image();
    i.onload = () => { res({ w: i.naturalWidth, h: i.naturalHeight }); URL.revokeObjectURL(u); };
    i.onerror = () => { res({ w: 400, h: 300 }); URL.revokeObjectURL(u); };
    i.src = u;
  });
}
async function addImages(files: File[], at?: { x: number; y: number }) {
  if (!board) return;
  files = files.filter((f) => /^image\//.test(f.type));
  for (let n = 0; n < files.length; n++) {
    const f = files[n];
    setStatus(`Encrypting and uploading ${f.name || "image"}…`);
    try {
      const dim = await imageSize(f);
      const scale = Math.min(1, 380 / dim.w, 420 / dim.h);
      const w = Math.max(160, Math.round(dim.w * scale));
      const h = Math.max(100, Math.round(dim.h * scale)) + BAR + 30;
      const img = await shrinkImage(f);
      const imageId = await store.putImage(img.bytes, img.type);
      imageUrls.set(imageId, Promise.resolve(URL.createObjectURL(new Blob([img.bytes as BlobPart], { type: img.type }))));
      addCard({ type: "image", imageId, title: "", w, h }, at ? { x: at.x + n * 24, y: at.y + n * 24 } : undefined);
    } catch (err) {
      if (err instanceof QuotaError) { storageFull(err, () => addImages(files.slice(n), at)); return; }
      fail(err);
    }
  }
}

/**
 * Images are made smaller before they're encrypted, for two reasons:
 *   - storage is limited, and above 1 MB padded sizes double (1, 2, 4… MB);
 *   - every upload is signed by the user's wallet (BRC-103/104), and wallets limit what they will
 *     sign: BSV Browser refuses anything over 1 MB. So an image must fit the 512 KB padded size,
 *     which keeps the signed request at about half that limit, whatever wallet is used.
 * Steps: at most 2000 px on the long side as WebP (JPEG where the browser can't write WebP, as on
 * iPhones), then lower quality, then smaller sizes, until it fits IMAGE_TARGET. GIFs (may be
 * animated) and SVGs are kept as they are if they fit, and refused if they don't.
 */
const IMAGE_TARGET = 500_000;
const SIDES = [2000, 1600, 1280, 1024];
const QUALITIES = [0.85, 0.72, 0.6];

/** An image that can't be made small enough for every wallet to sign. */
class ImageTooLarge extends Error {
  constructor() { super("This image is too large for some wallets to sign, even after shrinking it. Try a smaller image or a screenshot."); }
}

async function shrinkImage(f: Blob): Promise<{ bytes: Uint8Array; type: string }> {
  const original = async () => ({ bytes: new Uint8Array(await f.arrayBuffer()), type: f.type });
  if (/gif|svg/i.test(f.type)) {
    if (f.size <= IMAGE_TARGET) return original();
    throw new ImageTooLarge();
  }
  let bmp: ImageBitmap;
  try { bmp = await createImageBitmap(f); } catch {
    if (f.size <= IMAGE_TARGET) return original();
    throw new ImageTooLarge();
  }
  try {
    const c = document.createElement("canvas");
    const g = c.getContext("2d")!;
    let type = "";
    for (const side of SIDES) {
      const scale = Math.min(1, side / Math.max(bmp.width, bmp.height));
      c.width = Math.max(1, Math.round(bmp.width * scale)); c.height = Math.max(1, Math.round(bmp.height * scale));
      for (const q of QUALITIES) {
        if (type === "") type = await webpWorks(c) ? "image/webp" : "image/jpeg";
        g.clearRect(0, 0, c.width, c.height);
        if (type === "image/jpeg") { g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); } // JPEG has no transparency
        g.drawImage(bmp, 0, 0, c.width, c.height);
        const out = await new Promise<Blob | null>((r) => c.toBlob(r, type, q));
        if (!out) continue;
        // An original that's already small and no larger is kept as it is.
        if (side === SIDES[0] && q === QUALITIES[0] && f.size <= IMAGE_TARGET && f.size <= out.size) return original();
        if (out.size <= IMAGE_TARGET) return { bytes: new Uint8Array(await out.arrayBuffer()), type: out.type };
      }
    }
  } finally { bmp.close(); }
  throw new ImageTooLarge();
}

/** Whether this browser can write WebP (iPhone browsers can't; they fall back to PNG). */
async function webpWorks(c: HTMLCanvasElement): Promise<boolean> {
  const b = await new Promise<Blob | null>((r) => c.toBlob(r, "image/webp", 0.8));
  return b?.type === "image/webp";
}

const editing = (t: EventTarget | null) =>
  t instanceof HTMLElement && ((t.tagName === "TEXTAREA") || (t instanceof HTMLInputElement && !t.readOnly) || t.isContentEditable);
document.addEventListener("paste", (e) => {
  if (!board) return;
  const items = Array.from(e.clipboardData?.items ?? []);
  const files = items.filter((i) => i.kind === "file" && /^image\//.test(i.type)).map((i) => i.getAsFile()).filter((f): f is File => !!f);
  if (files.length) { e.preventDefault(); addImages(files); return; }
  if (editing(e.target)) return;
  const text = (e.clipboardData?.getData("text/plain") ?? "").trim();
  if (!text) return;
  e.preventDefault();
  if (isUrl(text)) addLink(text);
  else addCard({ type: "text", text, w: 280, h: Math.min(400, 80 + 18 * Math.ceil(text.length / 34)) });
});

canvas.addEventListener("dragover", (e) => { e.preventDefault(); canvas.classList.add("drop"); });
canvas.addEventListener("dragleave", (e) => { if (e.target === canvas) canvas.classList.remove("drop"); });
canvas.addEventListener("drop", (e) => {
  e.preventDefault(); canvas.classList.remove("drop");
  if (!board || !e.dataTransfer) return;
  const p = toWorld(e.clientX, e.clientY), files = Array.from(e.dataTransfer.files ?? []);
  if (files.length) { addImages(files, p); return; }
  const uri = (e.dataTransfer.getData("text/uri-list") || e.dataTransfer.getData("text/plain") || "").split("\n")[0].trim();
  if (isUrl(uri)) addLink(uri, p);
});

// ---- connecting ----
// "auto" tries a browser-injected wallet (window.CWI) before a desktop wallet on localhost, so
// with a wallet extension installed it never reaches the desktop wallet. The user picks instead,
// and the choice is remembered on this browser.
type WalletChoice = "json-api" | "window.CWI";
const CHOICE_KEY = "commonplace:wallet";
const choiceLabel: Record<WalletChoice, string> = {
  "json-api": "desktop wallet",
  "window.CWI": "browser or extension wallet",
};

/**
 * The browser's own wallet, called directly. The SDK's window.CWI substrate wraps window.CWI in a
 * Proxy that returns a substitute for each method, and browsers forbid that when the method is a
 * read-only, non-configurable property, which is how Hodos and BSV Browser install it ("'get' on
 * proxy: property 'getPublicKey' is a read-only and non-configurable data property…"). So this
 * looks each method up on window.CWI at call time and passes the arguments straight through.
 */
function browserWallet(): WalletInterface {
  const cwi = (window as unknown as { CWI?: Record<string, unknown> }).CWI;
  if (!cwi || typeof cwi !== "object") throw new Error("No wallet available in this browser");
  return new Proxy({} as WalletInterface, {
    get(_t, name) {
      const fn = cwi[name as string];
      return typeof fn === "function" ? (...args: unknown[]) => (fn as (...a: unknown[]) => unknown).apply(cwi, args) : fn;
    },
  });
}

/**
 * The desktop wallet. Safari refuses calls from an https page to plain-http localhost, so the
 * wallet's https port (localhost:2121, which BSV Desktop and MetaNet Desktop serve with a
 * certificate they install) is tried first, then plain http on localhost:3321 (Vela and others).
 * The SDK's own "auto" goes in the same order. Each try is short: a port nothing listens on
 * fails at once, and an answer means the wallet is there.
 */
async function desktopWallet(): Promise<WalletInterface> {
  const secure = new WalletClient("secure-json-api");
  try {
    await Promise.race([
      secure.getVersion({}),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 2000)),
    ]);
    return secure;
  } catch {
    return new WalletClient("json-api");
  }
}

async function start(choice: WalletChoice | null) {
  const gate = $("gate"), msg = $("gateMsg"), errBox = $("gateErr"), picker = $("picker");
  errBox.classList.remove("on");
  if (!choice) {
    msg.textContent = "Which wallet should hold the key to your notes?";
    picker.style.display = "";
    $("useCwi").style.display = (window as unknown as { CWI?: unknown }).CWI ? "" : "none";
    return;
  }
  picker.style.display = "none";
  msg.textContent = "Connecting to your " + choiceLabel[choice] + "… (approve the request in your wallet if it asks)";
  try {
    store = new NotesStore(choice === "window.CWI" ? browserWallet() : await desktopWallet(), location.origin);
    await store.connect();
    remember(CHOICE_KEY, choice);
    const k = store.identityKey;
    $("who").textContent = k.slice(0, 6) + "…" + k.slice(-4);
    $("who").title = "Connected through your " + choiceLabel[choice] + " (click to switch wallets).\nIdentity key, which the server stores your encrypted notes under:\n" + k;
    const want = location.hash.slice(1) || recall(lastBoardKey());
    const ids = store.manifest.boards.map((b) => b.id);
    await openBoard(want && ids.includes(want) ? want : ids[0]);
    gate.classList.add("off");
    // First visit in this browser: show the tips once.
    if (!recall("commonplace:tips-seen")) { remember("commonplace:tips-seen", "1"); togglePanel(tipsPanel); }
  } catch (e) {
    console.error(e);
    const m = e instanceof Error ? e.message : String(e);
    msg.textContent = /No wallet available|Failed to fetch|NetworkError|Load failed|ECONNREFUSED/i.test(m)
      ? (choice === "json-api"
        ? "Your desktop wallet didn't answer, or it refused this page. Browsers can't tell those apart. Check the wallet is running. If it keeps a list of allowed sites, add " + location.origin + ". Then try again."
        : "No wallet answered in this browser. Unlock or install it, or pick the desktop wallet.")
      : "Your wallet or the notes server refused the connection.";
    errBox.textContent = m;
    errBox.classList.add("on");
    picker.style.display = "";
    $("useCwi").style.display = (window as unknown as { CWI?: unknown }).CWI ? "" : "none";
  }
}
$("useJson").onclick = () => { start("json-api"); };
$("useCwi").onclick = () => { start("window.CWI"); };
$("who").onclick = () => {
  try { localStorage.removeItem(CHOICE_KEY); } catch { /* storage blocked */ }
  location.reload();
};
const saved = recall(CHOICE_KEY);
start(saved === "json-api" || saved === "window.CWI" ? saved : null);
