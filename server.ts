/**
 * server.ts — the notes server. It stores opaque blobs per identity key and nothing else.
 *
 * What it can see, by design: the identity key a request is signed with, the blob ids (random or
 * keyed hashes), each blob's padded size and version, and when requests arrive. What it can't: any
 * note, board name, link or image, which the browser encrypts with a key the user's wallet derives
 * and the server never receives.
 *
 * Privacy choices that are easy to get wrong by default:
 *   - No request logging, and the auth middleware's logger is off. Express itself logs nothing.
 *   - No IP addresses are read or stored ("trust proxy" stays off; nothing uses req.ip).
 *   - No timestamps are stored with blobs.
 *   - Identity keys are stored as an HMAC under this server's own secret, so a copy of the database
 *     alone doesn't list who uses the service. (The running server can still compute it.)
 *   - Every blob is application/octet-stream: there is no separate image or board endpoint.
 *
 * Environment:
 *   PORT (8090), HOST (127.0.0.1)
 *   COMMONPLACE_DATA_DIR (./data)       SQLite file and, if no key is given, the server key file
 *   COMMONPLACE_SERVER_KEY              the server key as hex (Cloud Run: from Secret Manager)
 *   COMMONPLACE_FREE_MB (10)            free storage per identity
 *   COMMONPLACE_TOTAL_MB (5120)         cap across all identities (storage bought is added on top)
 *   COMMONPLACE_PACK_MB (100)           storage added by one purchase, kept for good
 *   COMMONPLACE_PACK_SATS (3000000)     price of one pack
 *   COMMONPLACE_PAYMENTS_STORAGE_URL    BRC-100 storage server for the wallet that receives payments
 *                                       (unset: buying storage is off, e.g. in tests)
 *   CHAIN (main), BLOCK_HEADERS_URL     for checking payments (BLOCK_HEADERS_URL required when buying is on)
 *   MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE, CLOUD_SQL_CONNECTION_NAME or MYSQL_HOST/MYSQL_PORT
 *                                       use MySQL instead of SQLite (see storage.ts)
 */
import express from "express";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { BlockHeadersService, CachedKeyDeriver, PrivateKey, ProtoWallet, Transaction, type WalletInterface } from "@bsv/sdk";
import { createAuthMiddleware, type AuthRequest } from "@bsv/auth-express-middleware";
import { createPaymentMiddleware, type PaymentRequest } from "@bsv/payment-express-middleware";
import { Services, StorageClient, Wallet, WalletStorageManager, createDefaultWalletServicesOptions } from "@bsv/wallet-toolbox-client";
import { openStore, type Limits } from "./storage";

const PORT = Number(process.env.PORT ?? 8090);
const HOST = process.env.HOST ?? "127.0.0.1";
const DATA = path.resolve(process.env.COMMONPLACE_DATA_DIR ?? path.join(import.meta.dir, "data"));
const MB = 1024 * 1024;
const LIMITS: Limits = {
  perOwner: Number(process.env.COMMONPLACE_FREE_MB ?? 10) * MB,
  total: Number(process.env.COMMONPLACE_TOTAL_MB ?? 5120) * MB,
};
const PACK = {
  bytes: Number(process.env.COMMONPLACE_PACK_MB ?? 100) * MB,
  sats: Number(process.env.COMMONPLACE_PACK_SATS ?? 3_000_000),
};
const PAYMENTS_STORAGE_URL = process.env.COMMONPLACE_PAYMENTS_STORAGE_URL?.trim() || "";
const CHAIN = (process.env.CHAIN === "test" ? "test" : "main") as "main" | "test";
const BLOCK_HEADERS_URL = process.env.BLOCK_HEADERS_URL?.trim() || "";
const buying = PAYMENTS_STORAGE_URL !== "" && PACK.sats > 0 && PACK.bytes > 0;
if (buying && !BLOCK_HEADERS_URL) {
  console.error("BLOCK_HEADERS_URL is required when buying is on (COMMONPLACE_PAYMENTS_STORAGE_URL is set): a block-header service for checking payments");
  process.exit(1);
}
// 16 MB, the largest padded size; Cloud Run refuses request bodies over 32 MiB.
const MAX_BLOB = 16 * 1024 * 1024;
const ID_RE = /^[0-9a-f]{32}$/;

/**
 * This server's own key: its identity in the BRC-103 handshake and the secret for owner ids. With
 * buying turned on it is also the root key of the wallet that receives storage payments (BRC-29
 * payments are made to this identity), so it controls money and is a secret like any wallet key.
 * Losing it orphans every stored blob (owner ids are keyed by it) and the payments received, so it is
 * backed up along with the database.
 */
function serverKey(): PrivateKey {
  if (process.env.COMMONPLACE_SERVER_KEY) return PrivateKey.fromHex(process.env.COMMONPLACE_SERVER_KEY.trim());
  fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
  const file = path.join(DATA, "server-key");
  if (!fs.existsSync(file)) fs.writeFileSync(file, PrivateKey.fromRandom().toHex(), { mode: 0o600 });
  return PrivateKey.fromHex(fs.readFileSync(file, "utf8").trim());
}
const key = serverKey();
const ownerSecret = crypto.createHash("sha256").update("commonplace owner ids").update(key.toHex()).digest();
const ownerOf = (identityKey: string) => crypto.createHmac("sha256", ownerSecret).update(identityKey).digest("hex");

const { store, kind } = await openStore(DATA);

/**
 * The wallet that receives storage payments: this server's key, with its records on a BRC-100
 * storage server (no local copy). Opened on first use, so the notes work even if that server is down.
 */
let payWallet: Promise<Wallet> | null = null;
function paymentsWallet(): Promise<Wallet> {
  if (!payWallet) {
    payWallet = (async () => {
      const keyDeriver = new CachedKeyDeriver(key);
      const storage = new WalletStorageManager(keyDeriver.identityKey);
      const options = createDefaultWalletServicesOptions(CHAIN);
      options.chainTracker = new BlockHeadersService(BLOCK_HEADERS_URL);
      const wallet = new Wallet({ chain: CHAIN, keyDeriver, storage, services: new Services(options) });
      await storage.addWalletStorageProvider(new StorageClient(wallet, PAYMENTS_STORAGE_URL));
      await storage.makeAvailable();
      return wallet;
    })();
    payWallet.catch(() => { payWallet = null; });
  }
  return payWallet;
}

/**
 * The payment middleware needs a wallet for two things: nonces for the 402 challenge (an HMAC under
 * this key, which the plain key can do) and internalizeAction for the payment itself, which needs
 * the records. Only the second opens the storage-backed wallet.
 */
const keyOnly = new ProtoWallet(key);
/**
 * Records a payment. The payer's wallet has already broadcast it, so if recording fails (the storage
 * server is down, say) the coins would sit at this server's key with nothing saying how to spend
 * them. Instead the payment and its remittance are kept in the database, the payer is told it didn't
 * go through, and recordUnrecorded() tries again after the next start and grants the storage then.
 */
async function internalize(args: Parameters<Wallet["internalizeAction"]>[0], originator?: string) {
  try {
    return await (await paymentsWallet()).internalizeAction(args, originator);
  } catch (e) {
    const tx = Array.from(args.tx as number[]);
    let txid = "";
    try { txid = Transaction.fromAtomicBEEF(tx).id("hex"); } catch { txid = crypto.createHash("sha256").update(Buffer.from(tx)).digest("hex"); }
    const remittance = args.outputs[0]?.paymentRemittance;
    await store.keepUnrecorded(txid, JSON.stringify({ tx: Buffer.from(tx).toString("base64"), outputs: args.outputs, packBytes: PACK.bytes,
      owner: remittance ? ownerOf(remittance.senderIdentityKey) : null, error: (e as Error).message }))
      .catch((k) => console.error("payment: couldn't keep an unrecorded payment:", (k as Error).message));
    console.error(`payment: recording failed, kept as unrecorded ${txid}:`, (e as Error).message);
    throw e;
  }
}
/** Retries payments kept by internalize(); on success grants the storage they paid for. */
async function recordUnrecorded() {
  for (const { txid, payload } of await store.listUnrecorded()) {
    const p = JSON.parse(payload) as { tx: string; outputs: never; packBytes: number; owner: string | null };
    try {
      const r = await (await paymentsWallet()).internalizeAction({
        tx: Array.from(Buffer.from(p.tx, "base64")), outputs: p.outputs, description: "Payment for request (recorded late)",
      });
      if (!r.accepted) continue;
      if (p.owner && (await store.claimPayment(txid))) await store.grant(p.owner, p.packBytes);
      await store.dropUnrecorded(txid);
      console.log(`payment: recorded ${txid} late and granted its storage`);
    } catch (e) {
      console.error(`payment: ${txid} still unrecorded:`, (e as Error).message);
    }
  }
}
if (buying) setTimeout(() => { recordUnrecorded().catch((e) => console.error("payment: retry failed:", (e as Error).message)); }, 15_000);

const lazyWallet = new Proxy(keyOnly as unknown as WalletInterface, {
  get: (target, name) => name === "internalizeAction"
    ? internalize
    : (target as unknown as Record<string | symbol, unknown>)[name],
});
const payment = buying ? createPaymentMiddleware({
  wallet: lazyWallet,
  calculateRequestPrice: () => PACK.sats,
  replayStore: { claim: (txid) => store.claimPayment(txid) },
  logger: { error: (m) => console.error("payment:", m), warn: (m) => console.warn("payment:", m) },
}) : null;

/**
 * A rough dollar figure for the price, so people see more than a sat count. Fetched by the server
 * (hourly at most), so no visitor's browser contacts a price service.
 */
let usd: { rate: number; at: number } | null = null;
async function usdPerBsv(): Promise<number | null> {
  if (usd && Date.now() - usd.at < 3600_000) return usd.rate;
  try {
    const r = await fetch("https://api.whatsonchain.com/v1/bsv/main/exchangerate", { signal: AbortSignal.timeout(4000) });
    const rate = Number(((await r.json()) as { rate?: number }).rate);
    if (rate > 0) usd = { rate, at: Date.now() };
  } catch { /* keep the last rate, if any */ }
  return usd?.rate ?? null;
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", false);
app.use((_req, res, next) => {
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});
// Grouped permissions (BRC-73): the wallet reads this and asks once for everything the app needs,
// instead of one prompt per protocol. Level-2 entries must name their counterparty, and the
// handshake and payment keys are with this server, so the file is built from its identity key.
const SERVER_IDENTITY = key.toPublicKey().toString();
const groupPermissions = {
  description: "Commonplace keeps your notes encrypted with a key from your wallet, and signs in to its server with your identity.",
  protocolPermissions: [
    { protocolID: [2, "commonplace"], counterparty: "self", description: "Make the key that encrypts your notes" },
    { protocolID: [2, "server hmac"], counterparty: "self", description: "Sign in to the Commonplace server" },
    { protocolID: [2, "auth message signature"], counterparty: SERVER_IDENTITY, description: "Sign requests to the Commonplace server" },
    { protocolID: [2, "3241645161d8"], counterparty: SERVER_IDENTITY, description: "Make payment keys if you buy storage (each payment still asks you)" },
  ],
};
const appManifest = JSON.stringify({ name: "Commonplace", short_name: "Commonplace", metanet: { groupPermissions }, babbage: { groupPermissions } });
app.get("/manifest.json", (_req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.type("application/json").send(appManifest);
});

// The page and its script are public; they hold no data.
app.use(express.static(path.join(import.meta.dir, "public"), { index: "index.html" }));

app.use(express.json({ limit: "1mb" }));
app.use(express.raw({ type: "application/octet-stream", limit: MAX_BLOB + 1024 }));
app.use(createAuthMiddleware({
  wallet: new ProtoWallet(key) as unknown as WalletInterface,
  allowUnauthenticated: false,
  transportLimits: { maxRequestBytes: MAX_BLOB + 64 * 1024, maxResponseBytes: MAX_BLOB + 64 * 1024 },
}));

const owner = (req: express.Request) => ownerOf((req as AuthRequest).auth!.identityKey);
const blobId = (req: express.Request, res: express.Response): string | null => {
  const id = String(req.params.id);
  if (ID_RE.test(id)) return id;
  res.status(400).json({ error: "bad blob id" });
  return null;
};
const expected = (req: express.Request) => Number(req.headers["x-bsv-expect-version"]);

/** Wraps an async handler so a storage error answers 500 instead of hanging the request. */
const h = (fn: (req: express.Request, res: express.Response) => Promise<unknown>) =>
  (req: express.Request, res: express.Response) => {
    fn(req, res).catch((e) => {
      console.error("storage error:", (e as Error).message);
      if (!res.headersSent) res.status(500).json({ error: "storage error" });
    });
  };

app.get("/api/blobs", h(async (req, res) => {
  res.json({ blobs: await store.list(owner(req)) });
}));

app.get("/api/usage", h(async (req, res) => {
  const extra = await store.extra(owner(req));
  const rate = buying ? await usdPerBsv() : null;
  res.json({
    ...(await store.usage(owner(req))),
    quota: LIMITS.perOwner + extra, free: LIMITS.perOwner, bought: extra,
    pack: buying ? { bytes: PACK.bytes, sats: PACK.sats, usd: rate ? (PACK.sats / 1e8) * rate : null } : null,
  });
}));

// Buying storage: a BRC-105 payment of PACK.sats adds PACK.bytes to this identity's allowance, for good.
app.post("/api/storage/buy", (req, res, next) => {
  if (!payment) return res.status(404).json({ error: "buying storage is not available on this server" });
  payment(req, res, next);
}, h(async (req, res) => {
  if (!(req as PaymentRequest).payment?.accepted) return res.status(402).json({ error: "payment required" });
  const extra = await store.grant(owner(req), PACK.bytes);
  res.json({ quota: LIMITS.perOwner + extra, bought: extra });
}));

app.get("/api/blobs/:id", h(async (req, res) => {
  const id = blobId(req, res); if (!id) return;
  const data = await store.get(owner(req), id);
  if (!data) return res.status(404).json({ error: "not found" });
  res.setHeader("Content-Type", "application/octet-stream");
  res.send(Buffer.from(data));
}));

app.put("/api/blobs/:id", h(async (req, res) => {
  const id = blobId(req, res); if (!id) return;
  const body = req.body;
  if (!Buffer.isBuffer(body) || body.length === 0) return res.status(400).json({ error: "send the blob as application/octet-stream" });
  if (body.length > MAX_BLOB) return res.status(413).json({ error: "blob too large" });
  const expect = expected(req);
  if (!Number.isInteger(expect) || expect < 0) return res.status(400).json({ error: "x-bsv-expect-version is required" });
  const out = await store.put(owner(req), id, expect, new Uint8Array(body), LIMITS);
  if ("status" in out) return res.status(out.status).json({ error: out.error });
  res.json({ version: out.version });
}));

app.delete("/api/blobs/:id", h(async (req, res) => {
  const id = blobId(req, res); if (!id) return;
  const expect = expected(req);
  if (!Number.isInteger(expect) || expect < 1) return res.status(400).json({ error: "x-bsv-expect-version is required" });
  if (!(await store.remove(owner(req), id, expect))) return res.status(409).json({ error: "changed elsewhere or already gone" });
  res.json({ ok: true });
}));

app.listen(PORT, HOST, () => {
  console.log(`commonplace on http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}  (server identity ${key.toPublicKey().toString()}, ${kind}, ${LIMITS.perOwner / MB} MB free each, ${LIMITS.total / MB} MB total, ` +
    (buying ? `${PACK.bytes / MB} MB for ${PACK.sats} sats, payments to ${PAYMENTS_STORAGE_URL})` : "buying off)"));
});
