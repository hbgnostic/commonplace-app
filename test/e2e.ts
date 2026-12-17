/**
 * End-to-end test: starts the server on a scratch data dir, then drives it with NotesStore over
 * real BRC-103/104 auth, using throwaway in-memory wallets (ProtoWallet) in place of a user's wallet.
 *
 *   bun test/e2e.ts                 against SQLite in a temporary directory
 *   MYSQL_USER=… bun test/e2e.ts    against MySQL (MYSQL_HOST/PORT/PASSWORD/DATABASE); it drops
 *                                   and recreates the blobs and totals tables, so use a scratch database
 *
 * It runs the server with small limits (2 MB free per identity, 3 MB total) to check both.
 */
import { PrivateKey, ProtoWallet, type WalletInterface } from "@bsv/sdk";
import { Database } from "bun:sqlite";
import mysql from "mysql2/promise";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ConflictError, NotesStore, QuotaError } from "../client/store";
import { BUCKETS } from "../client/crypto";

const PORT = 8199;
const BASE = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commonplace-e2e-"));
const MYSQL = !!process.env.MYSQL_USER;
const pool = MYSQL ? mysql.createPool({
  host: process.env.MYSQL_HOST ?? "127.0.0.1", port: Number(process.env.MYSQL_PORT ?? 3306),
  user: process.env.MYSQL_USER, password: process.env.MYSQL_PASSWORD ?? "", database: process.env.MYSQL_DATABASE ?? "commonplace",
}) : null;
if (pool) await pool.query("DROP TABLE IF EXISTS blobs, totals, allowances, payments, unrecorded");

const server = Bun.spawn(["bun", path.join(import.meta.dir, "..", "server.ts")], {
  env: { ...process.env, PORT: String(PORT), COMMONPLACE_DATA_DIR: dir, COMMONPLACE_FREE_MB: "2", COMMONPLACE_TOTAL_MB: "3",
    // Buying on, with nowhere real to keep payments: enough to check the price quote (402) path.
    COMMONPLACE_PACK_MB: "1", COMMONPLACE_PACK_SATS: "1000", COMMONPLACE_PAYMENTS_STORAGE_URL: "http://127.0.0.1:9", BLOCK_HEADERS_URL: "http://127.0.0.1:9" },
  stdout: "pipe", stderr: "inherit",
});

/** The blobs table as the server stored it, and its column names. */
async function dbRows(): Promise<{ rows: Array<{ owner: string; id: string; size: number; data: Uint8Array }>; cols: string }> {
  if (pool) {
    const [rows] = await pool.query("SELECT owner, id, size, data FROM blobs");
    const [cols] = await pool.query("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'blobs' ORDER BY ordinal_position");
    return { rows: rows as any, cols: (cols as Array<{ c: string }>).map((x) => x.c).join(",") };
  }
  const db = new Database(path.join(dir, "blobs.db"), { readonly: true });
  const rows = db.query<{ owner: string; id: string; size: number; data: Uint8Array }, []>("SELECT owner, id, size, data FROM blobs").all();
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(blobs)").all().map((c) => c.name).join(",");
  db.close();
  return { rows, cols };
}
/** Distinct bytes, so the server can't recognise or deduplicate them. */
const noise = (n: number) => crypto.getRandomValues(new Uint8Array(n));
async function errorOf(p: Promise<unknown>): Promise<string> {
  try { await p; return "succeeded"; } catch (e) { return (e as Error).message; }
}

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}
const wallet = () => new ProtoWallet(PrivateKey.fromRandom()) as unknown as WalletInterface;

try {
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + "/"); break; } catch { await Bun.sleep(100); } }

  // Unauthenticated requests are refused.
  const anon = await fetch(BASE + "/api/blobs");
  check("unauthenticated request refused", anon.status === 401, `status ${anon.status}`);

  // A new identity gets a manifest and a first board.
  const seedWallet = wallet();
  const a = new NotesStore(seedWallet, BASE);
  await a.connect();
  check("first connect creates a board", a.manifest.boards.length === 1 && a.manifest.boards[0].name === "Scratch");

  const secret = "my bank PIN is not here but this sentence is secret";
  const board = a.manifest.boards[0];
  await a.saveBoard(board.id, [{ id: "c1", type: "text", x: 10, y: 10, w: 200, h: 100, z: 1, text: secret }]);
  const png = new Uint8Array(300_000).map((_, i) => (i * 7) % 251);
  const imgId = await a.putImage(png, "image/png");
  const imgAgain = await a.putImage(png, "image/png");
  check("same image stored once", imgId === imgAgain);
  await a.renameBoard(board.id, "Private plans");

  // The same wallet in a fresh session (another tab or device) sees the same data.
  const a2 = new NotesStore(seedWallet, BASE);
  await a2.connect();
  const loaded = await a2.loadBoard(board.id);
  check("reconnect restores board name", a2.manifest.boards[0].name === "Private plans");
  check("reconnect restores cards", loaded.cards[0]?.text === secret);
  const img = new Uint8Array(await (await a2.getImage(imgId)).arrayBuffer());
  check("image round-trips", img.length === png.length && img.every((v, i) => v === png[i]));

  // Two sessions editing the same board: the stale one gets a conflict instead of overwriting.
  await a2.saveBoard(board.id, [...loaded.cards, { id: "c2", type: "link", x: 0, y: 0, w: 200, h: 90, z: 2, url: "https://example.com" }]);
  let conflict = false;
  try { await a.saveBoard(board.id, []); } catch (e) { conflict = e instanceof ConflictError; }
  check("stale save gets a conflict", conflict);

  // Manifest edits from a stale session merge instead of failing.
  await a2.createBoard("Second");
  await a.createBoard("Third");
  const a3 = new NotesStore(seedWallet, BASE); await a3.connect();
  check("stale manifest edit merges", a3.manifest.boards.map((b) => b.name).join(",") === "Private plans,Second,Third", a3.manifest.boards.map((b) => b.name).join(","));
  await a3.deleteBoard(a3.manifest.boards.find((b) => b.name === "Third")!.id);
  check("delete board", a3.manifest.boards.length === 2);

  // A different identity sees nothing of the first one's.
  const b = new NotesStore(wallet(), BASE);
  await b.connect();
  check("other identity sees only its own board", b.manifest.boards.length === 1 && b.manifest.boards[0].name === "Scratch");
  let readOther = "";
  try { await b.loadBoard(board.id); readOther = "read it"; } catch (e) { readOther = (e as Error).message; }
  check("other identity can't read the first one's board", readOther === "not found", readOther);

  // What the server actually holds.
  const { rows, cols } = await dbRows();
  const all = Buffer.concat(rows.map((r) => Buffer.from(r.data)));
  check("no plaintext note in the database", !all.includes(Buffer.from("secret")) && !all.includes(Buffer.from("Private plans")));
  check("no image type or link in the database", !all.includes(Buffer.from("image/png")) && !all.includes(Buffer.from("example.com")));
  check("every blob is a bucket size", rows.every((r) => BUCKETS.includes(r.size)), [...new Set(rows.map((r) => r.size))].join(","));
  const idA = a.identityKey;
  check("identity keys aren't stored in the clear", !rows.some((r) => r.owner === idA) && !all.includes(Buffer.from(idA)));
  check("no timestamp or IP columns", cols === "owner,id,version,size,data", cols);
  console.log("stored blobs:", rows.map((r) => `${r.id.slice(0, 8)}… ${r.size / 1024} KB`).join(", "));

  // Delete all my data: everything goes, other identities are untouched, and a fresh board is ready.
  const dw = wallet();
  const d = new NotesStore(dw, BASE); await d.connect();
  const dBoard = await d.createBoard("To delete");
  const dImg = await d.putImage(noise(2000), "image/png");
  await d.saveBoard(dBoard.id, [{ id: "c1", type: "image", x: 0, y: 0, w: 100, h: 100, z: 1, imageId: dImg }]);
  const bBefore = (await b.usage()).blobs;
  await d.deleteEverything();
  check("delete all leaves one fresh board", d.manifest.boards.length === 1 && d.manifest.boards[0].name === "Scratch" && (await d.loadBoard(d.manifest.boards[0].id)).cards.length === 0);
  check("delete all removes boards and images", (await d.usage()).blobs === 2, String((await d.usage()).blobs));
  const d2 = new NotesStore(dw, BASE); await d2.connect();
  check("delete all holds after reconnecting", d2.manifest.boards.map((x) => x.name).join(",") === "Scratch", d2.manifest.boards.map((x) => x.name).join(","));
  check("delete all leaves other identities alone", (await b.usage()).blobs === bBefore);

  // Free allowance: 2 MB per identity here. A 1.5 MB image pads to 2 MB, which with the manifest and
  // first board goes over.
  const c = new NotesStore(wallet(), BASE); await c.connect();
  check("free allowance enforced", (await errorOf(c.putImage(noise(1_500_000), "image/png"))) === "storage quota reached");
  let typed = false;
  try { await c.putImage(noise(1_500_000), "image/png"); } catch (e) { typed = e instanceof QuotaError && !e.serverFull; }
  check("quota refusal is a QuotaError", typed);
  const u = await c.usage();
  check("usage reports free allowance and the pack", u.free === 2 * 1048576 && u.quota === u.free && u.bought === 0 && u.pack?.sats === 1000 && u.pack?.bytes === 1048576, JSON.stringify(u));

  // Buying: the server quotes the price with a 402 and the client's wallet is asked to pay it.
  // ProtoWallet can't pay, so this records what it was asked for and stops there.
  const asked: Array<{ satoshis: number; description: string }> = [];
  const payer = new ProtoWallet(PrivateKey.fromRandom()) as unknown as WalletInterface & Record<string, unknown>;
  payer.createAction = async (args: { outputs?: Array<{ satoshis: number }>; description: string }) => {
    asked.push({ satoshis: args.outputs?.[0]?.satoshis ?? 0, description: args.description });
    throw new Error("test wallet declines");
  };
  const buyer = new NotesStore(payer, BASE); await buyer.connect();
  const buyErr = await errorOf(buyer.buyStorage());
  check("buying asks the wallet for the pack price", asked.length >= 1 && asked[0].satoshis === 1000 && /Payment for request to/.test(asked[0].description), JSON.stringify(asked) + " " + buyErr);
  check("declined payment grants nothing", (await buyer.usage()).bought === 0);

  // Total cap: 3 MB across everyone here. Two identities each add a 1 MB image; a third tips it over,
  // though it's well inside its own allowance. Reads still work once the server is full.
  for (let i = 0; i < 2; i++) { const s = new NotesStore(wallet(), BASE); await s.connect(); await s.putImage(noise(700_000), "image/png"); }
  const f = new NotesStore(wallet(), BASE); await f.connect();
  check("total cap enforced", (await errorOf(f.putImage(noise(700_000), "image/png"))) === "this server is full");
  const a4 = new NotesStore(seedWallet, BASE); await a4.connect();
  check("reads still work when full", (await a4.loadBoard(board.id)).cards.length === 2);
  if (pool) {
    const [t] = await pool.query("SELECT (SELECT bytes FROM totals WHERE k = 1) AS kept, (SELECT SUM(size) FROM blobs) AS actual");
    const { kept, actual } = (t as Array<{ kept: string; actual: string }>)[0];
    check("running total matches the table", Number(kept) === Number(actual), `${kept} vs ${actual}`);
  }
} catch (e) {
  console.error(e); failures++;
} finally {
  server.kill();
  await pool?.end();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
