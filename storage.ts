/**
 * storage.ts — where the server keeps blobs. Two backends with the same behaviour:
 *
 *   SQLite (bun:sqlite)  local use and tests; one file under the data directory.
 *   MySQL (mysql2)       Cloud Run, where the filesystem doesn't survive a restart.
 *
 * Both store the same thing: owner (an HMAC of the identity key), blob id, version, padded size and
 * the ciphertext. No timestamps, no IPs. Writes enforce two limits in the same transaction as the
 * write: a per-identity quota (the free allowance plus any storage bought) and a total cap across
 * everyone (the base cap plus all storage bought), so new identities can't run up the storage bill
 * and nobody who paid is ever told the server is full.
 *
 * Bought storage lives in `allowances` (owner → extra bytes). `payments` holds only the txids of
 * accepted payments, so one payment can't be used twice; it doesn't say who paid. `unrecorded`
 * holds payments that arrived but couldn't be recorded (normally empty; see keepUnrecorded): those
 * rows do include the payer's identity key, which is needed to claim the coins.
 */
import * as fs from "fs";
import * as path from "path";
import { Database } from "bun:sqlite";
import mysql from "mysql2/promise";

export interface Limits { perOwner: number; total: number }
export type PutResult = { version: number } | { status: 409 | 507; error: string };

export interface Store {
  list(owner: string): Promise<Array<{ id: string; version: number; size: number }>>;
  get(owner: string, id: string): Promise<Uint8Array | null>;
  usage(owner: string): Promise<{ blobs: number; bytes: number }>;
  /** expect = the version being replaced; 0 means the blob must not exist yet. */
  put(owner: string, id: string, expect: number, data: Uint8Array, limits: Limits): Promise<PutResult>;
  /** False if the blob is gone or its version isn't `expect`. */
  remove(owner: string, id: string, expect: number): Promise<boolean>;
  /** Extra bytes this owner has bought (0 if none). */
  extra(owner: string): Promise<number>;
  /** Records a payment's txid; false if it was already recorded (a replay). */
  claimPayment(txid: string): Promise<boolean>;
  /** Adds bought bytes to an owner's allowance; returns the new extra total. */
  grant(owner: string, bytes: number): Promise<number>;
  /**
   * Keeps a payment the receiving wallet couldn't record (it was already broadcast by the payer), so
   * it can be recorded and the storage granted later instead of being stranded. Kept until handled.
   */
  keepUnrecorded(txid: string, payload: string): Promise<void>;
  listUnrecorded(): Promise<Array<{ txid: string; payload: string }>>;
  dropUnrecorded(txid: string): Promise<void>;
}

const CONFLICT = { status: 409 as const, error: "changed elsewhere" };
/** extra = this owner's bought bytes; extraAll = bought bytes across everyone. */
const quotaError = (limits: Limits, ownerBytes: number, totalBytes: number, prev: number, size: number, extra: number, extraAll: number) => {
  if (ownerBytes - prev + size > limits.perOwner + extra) return { status: 507 as const, error: "storage quota reached" };
  if (totalBytes - prev + size > limits.total + extraAll) return { status: 507 as const, error: "this server is full" };
  return null;
};

export function sqliteStore(dir: string): Store {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "blobs.db");
  const db = new Database(file, { create: true, strict: true });
  fs.chmodSync(file, 0o600);
  db.run("PRAGMA journal_mode = WAL");
  db.run(`CREATE TABLE IF NOT EXISTS blobs (
    owner TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL,
    PRIMARY KEY (owner, id))`);
  db.run("CREATE TABLE IF NOT EXISTS allowances (owner TEXT PRIMARY KEY, extra INTEGER NOT NULL)");
  db.run("CREATE TABLE IF NOT EXISTS payments (txid TEXT PRIMARY KEY)");
  db.run("CREATE TABLE IF NOT EXISTS unrecorded (txid TEXT PRIMARY KEY, payload TEXT NOT NULL)");
  const q = {
    list: db.query<{ id: string; version: number; size: number }, [string]>("SELECT id, version, size FROM blobs WHERE owner = ? ORDER BY id"),
    get: db.query<{ data: Uint8Array }, [string, string]>("SELECT data FROM blobs WHERE owner = ? AND id = ?"),
    usage: db.query<{ n: number; bytes: number | null }, [string]>("SELECT COUNT(*) AS n, SUM(size) AS bytes FROM blobs WHERE owner = ?"),
    total: db.query<{ bytes: number | null }, []>("SELECT SUM(size) AS bytes FROM blobs"),
    sizeOf: db.query<{ size: number }, [string, string]>("SELECT size FROM blobs WHERE owner = ? AND id = ?"),
    insert: db.query("INSERT INTO blobs (owner, id, version, size, data) VALUES (?, ?, 1, ?, ?)"),
    update: db.query("UPDATE blobs SET version = version + 1, size = ?, data = ? WHERE owner = ? AND id = ? AND version = ?"),
    remove: db.query("DELETE FROM blobs WHERE owner = ? AND id = ? AND version = ?"),
    extra: db.query<{ extra: number }, [string]>("SELECT extra FROM allowances WHERE owner = ?"),
    extraAll: db.query<{ bytes: number | null }, []>("SELECT SUM(extra) AS bytes FROM allowances"),
    claim: db.query("INSERT OR IGNORE INTO payments (txid) VALUES (?)"),
    grant: db.query("INSERT INTO allowances (owner, extra) VALUES (?, ?) ON CONFLICT(owner) DO UPDATE SET extra = extra + excluded.extra"),
    keep: db.query("INSERT OR IGNORE INTO unrecorded (txid, payload) VALUES (?, ?)"),
    listU: db.query<{ txid: string; payload: string }, []>("SELECT txid, payload FROM unrecorded"),
    dropU: db.query("DELETE FROM unrecorded WHERE txid = ?"),
  };
  return {
    async list(owner) { return q.list.all(owner); },
    async get(owner, id) { return q.get.get(owner, id)?.data ?? null; },
    async usage(owner) { const u = q.usage.get(owner)!; return { blobs: u.n, bytes: u.bytes ?? 0 }; },
    async put(owner, id, expect, data, limits) {
      return db.transaction((): PutResult => {
        const prev = q.sizeOf.get(owner, id)?.size;
        const err = quotaError(limits, q.usage.get(owner)!.bytes ?? 0, q.total.get()!.bytes ?? 0, prev ?? 0, data.length,
          q.extra.get(owner)?.extra ?? 0, q.extraAll.get()!.bytes ?? 0);
        if (err) return err;
        if (expect === 0) {
          if (prev !== undefined) return CONFLICT;
          q.insert.run(owner, id, data.length, data);
          return { version: 1 };
        }
        return q.update.run(data.length, data, owner, id, expect).changes === 1 ? { version: expect + 1 } : CONFLICT;
      })();
    },
    async remove(owner, id, expect) { return q.remove.run(owner, id, expect).changes === 1; },
    async extra(owner) { return q.extra.get(owner)?.extra ?? 0; },
    async claimPayment(txid) { return q.claim.run(txid).changes === 1; },
    async grant(owner, bytes) { q.grant.run(owner, bytes); return q.extra.get(owner)!.extra; },
    async keepUnrecorded(txid, payload) { q.keep.run(txid, payload); },
    async listUnrecorded() { return q.listU.all(); },
    async dropUnrecorded(txid) { q.dropU.run(txid); },
  };
}

/**
 * MySQL: `totals` holds one row with the bytes stored across everyone. Every write locks that row
 * first, so the total-cap check and the write can't interleave with another write. That serializes
 * writes, which is fine for a notes app; it would be the thing to change at much larger scale.
 */
export async function mysqlStore(pool: mysql.Pool): Promise<Store> {
  await pool.query(`CREATE TABLE IF NOT EXISTS blobs (
    owner CHAR(64) NOT NULL, id CHAR(32) NOT NULL, version INT UNSIGNED NOT NULL, size INT UNSIGNED NOT NULL,
    data LONGBLOB NOT NULL, PRIMARY KEY (owner, id))`);
  await pool.query("CREATE TABLE IF NOT EXISTS totals (k TINYINT PRIMARY KEY, bytes BIGINT UNSIGNED NOT NULL)");
  await pool.query("INSERT IGNORE INTO totals (k, bytes) SELECT 1, COALESCE(SUM(size), 0) FROM blobs");
  await pool.query("CREATE TABLE IF NOT EXISTS allowances (owner CHAR(64) PRIMARY KEY, extra BIGINT UNSIGNED NOT NULL)");
  await pool.query("CREATE TABLE IF NOT EXISTS payments (txid CHAR(64) PRIMARY KEY)");
  await pool.query("CREATE TABLE IF NOT EXISTS unrecorded (txid CHAR(64) PRIMARY KEY, payload LONGTEXT NOT NULL)");

  /**
   * Cloud Run pauses the CPU between requests, so a pooled connection can be closed by the other
   * end while it sits idle, and the next query on it fails. mysql2 drops a connection once it has
   * failed, so one retry gets a fresh one. Safe because nothing was committed on the failed try.
   */
  const DEAD = new Set(["PROTOCOL_CONNECTION_LOST", "ECONNRESET", "EPIPE", "ETIMEDOUT", "ER_CLIENT_INTERACTION_TIMEOUT"]);
  async function retry<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (e) {
      if (!DEAD.has((e as { code?: string }).code ?? "") && !/connection lost|closed state/i.test((e as Error).message)) throw e;
      return fn();
    }
  }
  const query = (sql: string, args?: unknown[]) => retry(() => pool.query(sql, args));

  function tx<T>(fn: (c: mysql.PoolConnection) => Promise<T>): Promise<T> { return retry(() => tx1(fn)); }
  async function tx1<T>(fn: (c: mysql.PoolConnection) => Promise<T>): Promise<T> {
    const c = await pool.getConnection();
    try {
      await c.beginTransaction();
      const out = await fn(c);
      await c.commit();
      return out;
    } catch (e) {
      await c.rollback().catch(() => {});
      throw e;
    } finally {
      // A connection that failed mid-transaction is destroyed rather than reused.
      try { c.release(); } catch { /* already gone */ }
    }
  }
  const rows = <T>(r: unknown) => (r as [T[]])[0];
  const extraOf = async (owner: string) =>
    Number(rows<{ extra: string }>(await query("SELECT extra FROM allowances WHERE owner = ?", [owner]))[0]?.extra ?? 0);

  return {
    async list(owner) {
      return rows<{ id: string; version: number; size: number }>(
        await query("SELECT id, version, size FROM blobs WHERE owner = ? ORDER BY id", [owner]));
    },
    async get(owner, id) {
      const r = rows<{ data: Buffer }>(await query("SELECT data FROM blobs WHERE owner = ? AND id = ?", [owner, id]));
      return r[0] ? new Uint8Array(r[0].data) : null;
    },
    async usage(owner) {
      const r = rows<{ n: number; bytes: string | null }>(
        await query("SELECT COUNT(*) AS n, SUM(size) AS bytes FROM blobs WHERE owner = ?", [owner]))[0];
      return { blobs: Number(r.n), bytes: Number(r.bytes ?? 0) };
    },
    async put(owner, id, expect, data, limits) {
      return tx(async (c): Promise<PutResult> => {
        const total = Number(rows<{ bytes: string }>(await c.query("SELECT bytes FROM totals WHERE k = 1 FOR UPDATE"))[0].bytes);
        const cur = rows<{ version: number; size: number }>(
          await c.query("SELECT version, size FROM blobs WHERE owner = ? AND id = ?", [owner, id]))[0];
        const mine = Number(rows<{ bytes: string | null }>(
          await c.query("SELECT SUM(size) AS bytes FROM blobs WHERE owner = ?", [owner]))[0].bytes ?? 0);
        const prev = cur?.size ?? 0;
        const extra = Number(rows<{ extra: string }>(await c.query("SELECT extra FROM allowances WHERE owner = ?", [owner]))[0]?.extra ?? 0);
        const extraAll = Number(rows<{ bytes: string | null }>(await c.query("SELECT SUM(extra) AS bytes FROM allowances"))[0].bytes ?? 0);
        const err = quotaError(limits, mine, total, prev, data.length, extra, extraAll);
        if (err) return err;
        const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        if (expect === 0) {
          if (cur) return CONFLICT;
          await c.query("INSERT INTO blobs (owner, id, version, size, data) VALUES (?, ?, 1, ?, ?)", [owner, id, data.length, buf]);
        } else {
          if (!cur || cur.version !== expect) return CONFLICT;
          await c.query("UPDATE blobs SET version = version + 1, size = ?, data = ? WHERE owner = ? AND id = ?", [data.length, buf, owner, id]);
        }
        await c.query("UPDATE totals SET bytes = bytes - ? + ? WHERE k = 1", [prev, data.length]);
        return { version: expect + 1 };
      });
    },
    async remove(owner, id, expect) {
      return tx(async (c) => {
        await c.query("SELECT bytes FROM totals WHERE k = 1 FOR UPDATE");
        const cur = rows<{ version: number; size: number }>(
          await c.query("SELECT version, size FROM blobs WHERE owner = ? AND id = ?", [owner, id]))[0];
        if (!cur || cur.version !== expect) return false;
        await c.query("DELETE FROM blobs WHERE owner = ? AND id = ?", [owner, id]);
        await c.query("UPDATE totals SET bytes = bytes - ? WHERE k = 1", [cur.size]);
        return true;
      });
    },
    extra: extraOf,
    async claimPayment(txid) {
      const r = (await query("INSERT IGNORE INTO payments (txid) VALUES (?)", [txid])) as unknown as [{ affectedRows: number }];
      return r[0].affectedRows === 1;
    },
    async grant(owner, bytes) {
      await query("INSERT INTO allowances (owner, extra) VALUES (?, ?) ON DUPLICATE KEY UPDATE extra = extra + VALUES(extra)", [owner, bytes]);
      return extraOf(owner);
    },
    async keepUnrecorded(txid, payload) {
      await query("INSERT IGNORE INTO unrecorded (txid, payload) VALUES (?, ?)", [txid, payload]);
    },
    async listUnrecorded() { return rows<{ txid: string; payload: string }>(await query("SELECT txid, payload FROM unrecorded")); },
    async dropUnrecorded(txid) { await query("DELETE FROM unrecorded WHERE txid = ?", [txid]); },
  };
}

/** MySQL when MYSQL_USER is set (Cloud Run), SQLite otherwise. */
export async function openStore(dataDir: string): Promise<{ store: Store; kind: string }> {
  if (!process.env.MYSQL_USER) return { store: sqliteStore(dataDir), kind: "sqlite " + path.join(dataDir, "blobs.db") };
  const config: mysql.PoolOptions = {
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD ?? "",
    database: process.env.MYSQL_DATABASE ?? "commonplace",
    waitForConnections: true,
    connectionLimit: 5,
    // Close idle connections before the other end does; keep-alive helps while the CPU is running.
    maxIdle: 2,
    idleTimeout: 60_000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10_000,
  };
  if (process.env.CLOUD_SQL_CONNECTION_NAME) config.socketPath = `/cloudsql/${process.env.CLOUD_SQL_CONNECTION_NAME}`;
  else { config.host = process.env.MYSQL_HOST ?? "127.0.0.1"; config.port = Number(process.env.MYSQL_PORT ?? 3306); }
  return { store: await mysqlStore(mysql.createPool(config)), kind: "mysql " + config.database };
}
