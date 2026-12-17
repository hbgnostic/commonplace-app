/**
 * UI test in headless Chrome: connects through a throwaway in-page wallet, then exercises notes
 * (Markdown, tasks), frames (carrying their cards), video cards (nothing loads from YouTube until
 * Play), zoom/pan/fit, the overview map, and save + reload.
 *
 *   bun test/ui.ts          UI_SHOTS=<dir> keeps screenshots there
 */
import puppeteer, { type Page } from "puppeteer-core";
import { PrivateKey } from "@bsv/sdk";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const PORT = 8197, BASE = `http://127.0.0.1:${PORT}`;
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commonplace-ui-"));
const shots = process.env.UI_SHOTS ?? "";
const root = path.join(import.meta.dir, "..");

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

const built = Bun.spawnSync(["bun", "build", path.join(import.meta.dir, "fake-wallet.ts"), "--target", "browser", "--minify"], { cwd: root });
const walletJs = built.stdout.toString();
Bun.spawnSync(["bun", "run", "build"], { cwd: root });
const server = Bun.spawn(["bun", path.join(root, "server.ts")], { env: { ...process.env, PORT: String(PORT), COMMONPLACE_DATA_DIR: dir }, stdout: "ignore", stderr: "inherit" });
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--window-size=1400,900"] });
const errors: string[] = [];
const shot = (page: Page, name: string) => shots ? page.screenshot({ path: path.join(shots, name) }) : Promise.resolve();

try {
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + "/"); break; } catch { await Bun.sleep(100); } }
  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  const key = PrivateKey.fromRandom().toHex();
  await page.evaluateOnNewDocument(`window.__TESTKEY = ${JSON.stringify(key)};\n${walletJs}`);
  page.on("pageerror", (e) => errors.push(String(e)));
  const videoRequests: string[] = [];
  page.on("request", (r) => { if (/youtube|ytimg|googlevideo/.test(r.url())) videoRequests.push(r.url()); });

  await page.goto(BASE + "/");
  await page.waitForSelector("#useCwi", { visible: true });
  await page.click("#useCwi");
  await page.waitForSelector("#gate.off", { timeout: 15000 });
  check("connects through a BRC-100 wallet", true);
  check("tips open on a first visit", await page.$eval("#tipsPanel", (e) => e.classList.contains("on")));
  await page.keyboard.press("Escape");
  check("Escape closes the tips", await page.$eval("#tipsPanel", (e) => !e.classList.contains("on")));

  const box = (sel: string) => page.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  const transform = () => page.$eval("#world", (e) => (e as HTMLElement).style.transform);
  /** A point on empty canvas: not on a card, a frame, or the controls. */
  const blank = () => page.evaluate(() => {
    const c = document.getElementById("canvas")!.getBoundingClientRect();
    const bg = new Set(["canvas", "world", "frames", "cards"]);
    for (let y = c.bottom - 80; y > c.top + 40; y -= 37) for (let x = c.left + 240; x < c.right - 220; x += 41) {
      const e = document.elementFromPoint(x, y) as HTMLElement | null;
      if (e && bg.has(e.id)) return { x, y };
    }
    throw new Error("no empty spot on the canvas");
  });
  const clickBlank = async () => { const p = await blank(); await page.mouse.click(p.x, p.y); };

  // A formatted note.
  await page.click("#addNote");
  await page.waitForSelector(".card.text textarea");
  // Enter continues the checklist by itself; Enter on the empty item ends it.
  await page.keyboard.type("# Reading list\n- [ ] BRC-100 spec\nBEEF format\n\n**Key idea**: wallets hold keys\nhttps://example.com/brc");
  await clickBlank();
  await page.waitForSelector(".card.text .md h1");
  const noteHtml = await page.$eval(".card.text .md", (e) => e.innerHTML);
  check("note renders heading, tasks, bold and link", /<h1>Reading list<\/h1>/.test(noteHtml) && (noteHtml.match(/type="checkbox"/g) ?? []).length === 2 && noteHtml.includes("<strong>Key idea</strong>") && noteHtml.includes('href="https://example.com/brc"'), noteHtml.slice(0, 200));
  await page.click('.card.text .md input[data-line="1"]');
  check("ticking a task", await page.$eval('.card.text .md input[data-line="1"]', (e) => (e as HTMLInputElement).checked));
  check("ticking doesn't open the editor", !(await page.$(".card.text textarea")));

  // The toolbar writes the formatting: bold, then make it a checklist, and Enter adds an item.
  await page.click("#addNote");
  await page.waitForSelector(".card.text.editing .fmt");
  await page.click(".card.text.editing .fmt .f-b");
  await page.keyboard.type("bold");
  await page.click(".card.text.editing .fmt .f-task");
  await page.keyboard.press("End");
  await page.keyboard.type("\nsecond");
  const src = await page.$eval(".card.text.editing textarea", (e) => (e as HTMLTextAreaElement).value);
  check("toolbar writes bold and a checklist, Enter continues it", src === "- [ ] **bold**\n- [ ] second", JSON.stringify(src));
  await clickBlank();
  const tb = await page.$$eval(".card.text .md", (ms) => ms[ms.length - 1].innerHTML);
  check("toolbar note shows formatted", tb.includes("<strong>bold</strong>") && (tb.match(/type="checkbox"/g) ?? []).length === 2, tb.slice(0, 160));

  // A frame, named, with the note dragged into it.
  await page.click("#addFrame");
  await page.waitForSelector(".card.frame.editing .flabel");
  await page.keyboard.type("Basics");
  await page.keyboard.press("Enter");
  check("frame gets a label", await page.$eval(".card.frame .flabel", (e) => (e as HTMLInputElement).value) === "Basics");
  const fr = await box(".card.frame"), nh = await box(".card.text .head");
  await page.mouse.move(nh.x + 40, nh.y + 10); await page.mouse.down();
  await page.mouse.move(fr.x + 60, fr.y + 60, { steps: 8 }); await page.mouse.up();
  const before = await box(".card.text");
  const fh = await box(".card.frame .head");
  await page.mouse.move(fh.x + fh.w - 120, fh.y + 15); await page.mouse.down();
  await page.mouse.move(fh.x + fh.w - 120 + 150, fh.y + 15 + 80, { steps: 8 }); await page.mouse.up();
  const after = await box(".card.text");
  check("moving a frame carries its cards", Math.abs(after.x - before.x - 150) < 3 && Math.abs(after.y - before.y - 80) < 3, `moved ${Math.round(after.x - before.x)},${Math.round(after.y - before.y)}`);
  check("frames sit behind cards", await page.$eval(".card.frame", (e) => e.parentElement!.id) === "frames");

  // A second frame, clicked so it's on top of the frames, must still sit behind every card.
  await page.click("#addFrame");
  await page.waitForSelector(".card.frame.editing .flabel");
  await page.keyboard.type("Second");
  await page.keyboard.press("Enter");
  // Fit, so both frames are on screen in the small test window. The new frame already has the
  // higher z (2), which is what used to lift a frame above the cards.
  await page.click("#zoomFit");
  await Bun.sleep(300);
  const f2b = await box(".card.frame:nth-child(2)");
  // Put the note inside the second frame, then resize it by its corner.
  const nh2 = await box(".card.text .head");
  await page.mouse.move(nh2.x + 40, nh2.y + 10); await page.mouse.down();
  await page.mouse.move(f2b.x + 80, f2b.y + 70, { steps: 8 }); await page.mouse.up();
  const g = await box(".card.text .grip"), nb = await box(".card.text");
  const onTop = await page.evaluate((x, y) => document.elementFromPoint(x, y)?.className, g.x + 8, g.y + 8);
  check("a note's corner can be grabbed inside a second frame", onTop === "grip", String(onTop));
  await page.mouse.move(g.x + 8, g.y + 8); await page.mouse.down();
  await page.mouse.move(g.x + 68, g.y + 48, { steps: 6 }); await page.mouse.up();
  const nb2 = await box(".card.text");
  check("and resizing it works", Math.abs(nb2.w - nb.w - 60) < 3 && Math.abs(nb2.h - nb.h - 40) < 3, `${Math.round(nb2.w - nb.w)}x${Math.round(nb2.h - nb.h)}`);

  // Dragging the empty inside of a frame moves that frame (and its cards), not the whole canvas.
  const tBefore = await transform(), fA = await box(".card.frame:nth-child(1)"), fB = await box(".card.frame:nth-child(2)"), nIn = await box(".card.text");
  const inside = await page.evaluate((b) => {
    for (let y = b.y + b.h - 20; y > b.y + 40; y -= 10) for (let x = b.x + 20; x < b.x + b.w - 20; x += 10) {
      const e = document.elementFromPoint(x, y);
      if (e?.classList.contains("fbody") && e.closest(".card.frame:nth-child(2)")) return { x, y };
    }
    return null;
  }, fB);
  if (!inside) throw new Error("no empty spot inside the second frame");
  await page.mouse.move(inside.x, inside.y); await page.mouse.down();
  await page.mouse.move(inside.x + 100, inside.y + 60, { steps: 8 }); await page.mouse.up();
  const fB2 = await box(".card.frame:nth-child(2)"), fA2 = await box(".card.frame:nth-child(1)"), nIn2 = await box(".card.text");
  check("dragging inside a frame moves just that frame", (await transform()) === tBefore && Math.abs(fB2.x - fB.x - 100) < 3 && fA2.x === fA.x && fA2.y === fA.y, `B moved ${Math.round(fB2.x - fB.x)}, A moved ${Math.round(fA2.x - fA.x)}`);
  check("its note comes along", Math.abs(nIn2.x - nIn.x - 100) < 3 && Math.abs(nIn2.y - nIn.y - 60) < 3);
  // Double-clicking inside a frame still adds a note there.
  const textsBefore = (await page.$$(".card.text")).length;
  await page.mouse.click(inside.x + 100, inside.y + 60, { count: 2 });
  await page.waitForSelector(".card.text.editing textarea");
  await page.keyboard.press("Escape");
  check("double-click inside a frame adds a note", (await page.$$(".card.text")).length === textsBefore + 1);
  // Tidy up so the rest of the test sees one frame and the cards it expects.
  await page.$$eval(".card.text", (ns) => (ns[ns.length - 1].querySelector(".del") as HTMLButtonElement).click());
  await page.$eval(".card.frame:nth-child(2) .del", (b) => (b as HTMLButtonElement).click());

  // A video card: nothing loads from YouTube until Play.
  await page.click("#linkInput");
  await page.keyboard.type("not a link");
  check("link box warns about a non-link", (await page.$eval("#linkHint", (e) => e.className)).includes("warn") && await page.$eval("#linkAdd", (e) => (e as HTMLButtonElement).disabled));
  await page.click("#linkInput", { count: 3 });
  await page.keyboard.type("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s");
  check("link box says it will make a video card", (await page.$eval("#linkHint", (e) => e.textContent)) === "Press Enter or Add for a YouTube video card" && !(await page.$eval("#linkAdd", (e) => (e as HTMLButtonElement).disabled)));
  await page.click("#linkAdd");
  await page.waitForSelector(".card.video .poster");
  check("new card glows so you can find it", await page.$eval(".card.video", (e) => e.classList.contains("fresh")));
  check("link box clears after adding", (await page.$eval("#linkInput", (e) => (e as HTMLInputElement).value)) === "");
  await Bun.sleep(500);
  check("video card shows a poster, not a player", !(await page.$(".card.video iframe")) && (await page.$eval(".card.video .vhost", (e) => e.textContent)) === "YouTube · from 1:30");
  check("nothing requested from YouTube before Play", videoRequests.length === 0, videoRequests.join(" "));
  await shot(page, "1-board.png");
  await page.click(".card.video .poster");
  const frame = await page.$eval(".card.video iframe", (e) => ({ src: (e as HTMLIFrameElement).src, ref: (e as HTMLIFrameElement).referrerPolicy }));
  check("Play loads the nocookie player from 1:30", frame.src === "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&start=90", frame.src);
  check("player gets only this site's origin as referrer", frame.ref === "strict-origin-when-cross-origin");

  // Zoom, pan, fit, overview map.
  const t0 = await transform();
  const c = await box("#canvas");
  await page.mouse.move(c.x + c.w / 2, c.y + c.h / 2);
  // A trackpad pinch arrives as a wheel event with ctrlKey set.
  await page.evaluate((x, y) => document.getElementById("canvas")!.dispatchEvent(new WheelEvent("wheel", { clientX: x, clientY: y, deltaY: 60, ctrlKey: true, bubbles: true, cancelable: true })), c.x + c.w / 2, c.y + c.h / 2);
  const pct = await page.$eval("#zoomPct", (e) => e.textContent);
  check("ctrl-wheel zooms out", pct !== "100%" && parseInt(pct!) < 100, pct ?? "");
  const p = await blank();
  await page.mouse.move(p.x, p.y); await page.mouse.down(); await page.mouse.move(p.x + 200, p.y - 100, { steps: 6 }); await page.mouse.up();
  check("dragging the background pans", (await transform()) !== t0);
  await page.click("#zoomFit");
  check("overview map is shown", await page.$eval("#minimap", (e) => !e.classList.contains("off")));
  await shot(page, "2-fit.png");
  const fitted = await transform();

  // Sections: the frames, as a list; picking one glides to it.
  await page.click("#sectionsBtn");
  const secs = await page.$$eval("#sectionsPanel .sec:not(.all)", (bs) => bs.map((b) => b.textContent));
  check("sections list the frames", JSON.stringify(secs) === '["Basics"]', JSON.stringify(secs));
  const away = await blank();
  await page.mouse.move(away.x, away.y); await page.mouse.down(); await page.mouse.move(away.x + 700, away.y - 500, { steps: 4 }); await page.mouse.up();
  await page.click("#sectionsBtn");
  await page.click("#sectionsPanel .sec:not(.all)");
  await Bun.sleep(700);
  const fb = await box(".card.frame"), cb = await box("#canvas");
  check("picking a section brings its frame into view", fb.x >= cb.x && fb.y >= cb.y && fb.x + fb.w <= cb.x + cb.w + 1 && fb.y + fb.h <= cb.y + cb.h + 1, JSON.stringify(fb));
  check("the panel closes after picking", await page.$eval("#sectionsPanel", (e) => !e.classList.contains("on")));
  await shot(page, "2b-section.png");

  // Double-click empty canvas for a note.
  const p2 = await blank();
  await page.mouse.click(p2.x, p2.y, { count: 2 });
  await page.waitForSelector(".card.text.editing textarea");
  await page.keyboard.type("quick thought");
  await clickBlank();
  check("double-click adds a note", (await page.$$(".card.text")).length === 3);

  // Save, reload, everything comes back.
  await page.waitForFunction(() => /^Saved/.test(document.getElementById("status")!.textContent ?? ""), { timeout: 15000 });
  await Bun.sleep(600);
  const viewBeforeReload = await transform();
  await page.reload();
  await page.waitForSelector("#gate.off", { timeout: 15000 });
  await page.waitForSelector(".card.video");
  check("tips don't reopen after the first visit", await page.$eval("#tipsPanel", (e) => !e.classList.contains("on")));
  check("reload restores frame label", await page.$eval(".card.frame .flabel", (e) => (e as HTMLInputElement).value) === "Basics");
  check("reload restores ticked task", await page.$eval('.card.text .md input[data-line="1"]', (e) => (e as HTMLInputElement).checked));
  check("reload restores all cards", (await page.$$(".card")).length === 5, String((await page.$$(".card")).length));
  check("reload restores the view", (await transform()) === viewBeforeReload, `${await transform()} vs ${viewBeforeReload} (fit was ${fitted})`);
  await shot(page, "3-reloaded.png");

  // Light / dark: the moon flips the theme, and the choice survives a reload.
  const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
  const themeWas = await theme();
  await page.click("#themeBtn");
  const themeNow = await theme();
  check("theme button flips light/dark", themeWas !== themeNow && (themeNow === "light" || themeNow === "dark"), `${themeWas} -> ${themeNow}`);
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check("light theme has a light background", themeNow !== "light" || /rgb\(2\d\d, 2\d\d, 2\d\d\)/.test(bg), bg);
  await shot(page, "4-" + themeNow + ".png");
  await page.reload();
  await page.waitForSelector("#gate.off", { timeout: 15000 });
  check("theme choice survives a reload", (await theme()) === themeNow);
  await page.click("#themeBtn");
  await shot(page, "4-" + (await theme()) + ".png");

  // Storage panel: shows what's used (buying is off on this test server, so no offer).
  await page.click("#storageBtn");
  await page.waitForFunction(() => /used/.test(document.getElementById("storageNums")!.textContent ?? ""), { timeout: 10000 });
  const nums = await page.$eval("#storageNums", (e) => e.textContent ?? "");
  check("storage panel shows usage", /KB of 10 MB used/.test(nums), nums);
  check("no purchase offered when buying is off", await page.$eval("#storageBuyRow", (e) => (e as HTMLElement).style.display === "none"));
  await shot(page, "5-storage.png");
  await page.click("#storageClose");

  // Images are shrunk before upload: a 3200x2400 PNG goes up as WebP, at most 2000 px wide.
  const pngB64 = await page.evaluate(() => {
    const c = document.createElement("canvas"); c.width = 3200; c.height = 2400;
    const g = c.getContext("2d")!;
    const grad = g.createLinearGradient(0, 0, 3200, 2400); grad.addColorStop(0, "#019AA8"); grad.addColorStop(1, "#E85D9E");
    g.fillStyle = grad; g.fillRect(0, 0, 3200, 2400);
    g.fillStyle = "#fff"; g.font = "120px sans-serif";
    for (let i = 0; i < 18; i++) g.fillText("Screenshot text line " + i, 80, 140 + i * 125);
    return c.toDataURL("image/png").split(",")[1];
  });
  const pngPath = path.join(dir, "big.png");
  fs.writeFileSync(pngPath, Buffer.from(pngB64, "base64"));
  const nImages = (await page.$$(".card.image img")).length;
  const input = await page.$("#fileInput");
  await (input as unknown as { uploadFile(p: string): Promise<void> }).uploadFile(pngPath);
  await page.waitForFunction((n) => document.querySelectorAll(".card.image img").length > n, { timeout: 20000 }, nImages);
  const up = await page.evaluate(async () => {
    const imgs = document.querySelectorAll<HTMLImageElement>(".card.image img");
    const img = imgs[imgs.length - 1];
    await img.decode().catch(() => {});
    const b = await (await fetch(img.src)).blob();
    return { type: b.type, size: b.size, w: img.naturalWidth };
  });
  const orig = fs.statSync(pngPath).size;
  check("big image is shrunk before upload", up.type === "image/webp" && up.w <= 2000 && up.size < orig && up.size <= 500_000, `${JSON.stringify(up)} from ${orig} bytes`);

  // The iPhone path: a browser that can't write WebP (toBlob hands back PNG, as Safari does), and a
  // photo-like image full of detail that won't fit at the first try. It must still come out as a
  // JPEG under 500,000 bytes, so the signed upload stays well under BSV Browser's 1 MB limit.
  const photoPath = path.join(dir, "photo.png");
  fs.writeFileSync(photoPath, Buffer.from(await page.evaluate(() => {
    const c = document.createElement("canvas"); c.width = 4032; c.height = 3024;
    const g = c.getContext("2d")!;
    const d = g.createImageData(4032, 3024);
    let x = 12345;
    for (let i = 0; i < d.data.length; i += 4) {
      x = (x * 1103515245 + 12345) & 0x7fffffff;
      const p = i / 4, row = Math.floor(p / 4032), col = p % 4032;
      d.data[i] = (col / 16 + (x & 63)) & 255; d.data[i + 1] = (row / 12 + ((x >> 6) & 63)) & 255; d.data[i + 2] = ((x >> 12) & 127) + 60; d.data[i + 3] = 255;
    }
    g.putImageData(d, 0, 0);
    return c.toDataURL("image/png").split(",")[1];
  }), "base64"));
  await page.evaluate(() => {
    const real = HTMLCanvasElement.prototype.toBlob;
    (window as unknown as { __realToBlob: typeof real }).__realToBlob = real;
    HTMLCanvasElement.prototype.toBlob = function (cb: BlobCallback, type?: string, q?: number) {
      return real.call(this, cb, type === "image/webp" ? "image/png" : type, q);
    };
  });
  const nBefore = (await page.$$(".card.image img")).length;
  await (input as unknown as { uploadFile(p: string): Promise<void> }).uploadFile(photoPath);
  await page.waitForFunction((n) => document.querySelectorAll(".card.image img").length > n, { timeout: 30000 }, nBefore);
  const phone = await page.evaluate(async () => {
    const imgs = document.querySelectorAll<HTMLImageElement>(".card.image img");
    const img = imgs[imgs.length - 1];
    await img.decode().catch(() => {});
    const b = await (await fetch(img.src)).blob();
    return { type: b.type, size: b.size, w: img.naturalWidth };
  });
  await page.evaluate(() => { HTMLCanvasElement.prototype.toBlob = (window as unknown as { __realToBlob: typeof HTMLCanvasElement.prototype.toBlob }).__realToBlob; });
  const photoSize = fs.statSync(photoPath).size;
  check("without WebP, a detailed photo still fits (JPEG, under 500 KB)", phone.type === "image/jpeg" && phone.size <= 500_000 && phone.w <= 2000, `${JSON.stringify(phone)} from ${photoSize} bytes`);

  // An animated GIF can't be shrunk: one over the limit is refused with a readable message.
  const gifPath = path.join(dir, "big.gif");
  fs.writeFileSync(gifPath, Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(600_000, 7)]));
  const nGif = (await page.$$(".card.image")).length;
  await (input as unknown as { uploadFile(p: string): Promise<void> }).uploadFile(gifPath);
  await page.waitForFunction(() => /too large for some wallets/.test(document.getElementById("status")!.textContent ?? ""), { timeout: 10000 });
  check("an oversized GIF is refused with a readable message", (await page.$$(".card.image")).length === nGif);

  // Delete all my data: the first click only arms it; the second deletes and leaves one empty board.
  await page.click("#storageBtn");
  await page.waitForFunction(() => /used/.test(document.getElementById("storageNums")!.textContent ?? ""), { timeout: 10000 });
  await page.click("#wipeBtn");
  check("first click on delete-all only asks", (await page.$$(".card")).length > 0 && /Click again/.test(await page.$eval("#wipeBtn", (e) => e.textContent ?? "")));
  await page.click("#wipeBtn");
  await page.waitForFunction(() => /All your data was deleted/.test(document.getElementById("status")!.textContent ?? ""), { timeout: 20000 });
  const wiped = await page.evaluate(() => ({ cards: document.querySelectorAll(".card").length, boards: document.querySelectorAll("#boardSel option").length }));
  check("delete all leaves one empty board", wiped.cards === 0 && wiped.boards === 1, JSON.stringify(wiped));
  await shot(page, "6-deleted.png");
  await page.reload();
  await page.waitForSelector("#gate.off", { timeout: 15000 });
  check("delete all holds after a reload", (await page.$$(".card")).length === 0 && (await page.$$("#boardSel option")).length === 1);

  check("no page errors", errors.length === 0, errors.join(" | "));
} catch (e) {
  console.error(String(e).split("\n")[0]); failures++;
  if (errors.length) console.error("page errors:", errors.join(" | "));
} finally {
  await browser.close();
  server.kill();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
