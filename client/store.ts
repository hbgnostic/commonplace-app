/**
 * store.ts — the notes data model on top of the server's opaque blob API.
 *
 * The server knows only blobs: an id, a version number and padded ciphertext. Everything with
 * meaning lives inside the encryption:
 *
 *   manifest  (id = keyed hash of "manifest")   { boards: [{ id, name }] }
 *   board     (random id)                       { cards: [...] }
 *   image     (id = keyed hash of its bytes)     the image and its type
 *
 * Board names are in the manifest, so they are encrypted along with everything else. Each write
 * names the version it expects to replace (0 = the blob must not exist yet); the server answers 409
 * if someone else wrote in between, and the caller decides what to do.
 *
 * Requests go through AuthFetch (BRC-103/104), so every one is signed by the user's identity key
 * and the server stores blobs under that key.
 */
import { AuthFetch, type WalletInterface } from "@bsv/sdk";
import { deriveKeys, keyedId, openImage, openJson, randomId, sealImage, sealJson, type Keys } from "./crypto";

export interface Card {
  id: string; type: "text" | "image" | "link" | "video" | "frame";
  x: number; y: number; w: number; h: number; z: number;
  /** text: the note (Markdown). image: imageId + caption in title. link/video: url + title. frame: label in title, color. */
  text?: string; imageId?: string; url?: string; title?: string; color?: string;
}
export interface BoardRef { id: string; name: string }
export interface Manifest { boards: BoardRef[] }
export interface Board { id: string; version: number; cards: Card[] }

export class ConflictError extends Error {
  constructor() { super("changed elsewhere"); }
}

/** A save refused because this identity's storage is full (or the whole server is). */
export class QuotaError extends Error {
  constructor(message: string, readonly serverFull: boolean) { super(message); }
}

/** What one purchase adds; usd is a rough figure from the server, or null. */
export interface Pack { bytes: number; sats: number; usd: number | null }
export interface Usage { blobs: number; bytes: number; quota: number; free: number; bought: number; pack: Pack | null }

export class NotesStore {
  private keys!: Keys;
  private auth: AuthFetch;
  private versions = new Map<string, number>();
  manifest: Manifest = { boards: [] };
  identityKey = "";

  constructor(private wallet: WalletInterface, private baseUrl: string) {
    this.auth = new AuthFetch(wallet);
  }

  /** One identity lookup and one createHmac, then load (or create) the manifest. */
  async connect(): Promise<void> {
    this.versions.clear();
    this.identityKey = (await this.wallet.getPublicKey({ identityKey: true })).publicKey;
    this.keys = await deriveKeys(this.wallet);
    const list = await this.request("GET", "/api/blobs");
    for (const b of (await list.json()).blobs as Array<{ id: string; version: number }>) this.versions.set(b.id, b.version);
    if (this.versions.has(this.keys.manifestId)) {
      this.manifest = await openJson<Manifest>(this.keys, this.keys.manifestId, await this.getBytes(this.keys.manifestId));
    } else {
      await this.createBoard("Scratch");
    }
  }

  private async request(method: string, path: string, body?: Uint8Array, expect?: number): Promise<Response> {
    const headers: Record<string, string> = {};
    if (body) headers["content-type"] = "application/octet-stream";
    if (expect !== undefined) headers["x-bsv-expect-version"] = String(expect);
    const res = (await this.auth.fetch(this.baseUrl + path, { method, headers, body })) as unknown as Response;
    if (res.status === 409) throw new ConflictError();
    if (!res.ok) {
      let msg = "HTTP " + res.status;
      try { msg = (await res.json()).error || msg; } catch { /* not JSON */ }
      if (res.status === 507) throw new QuotaError(msg, /server is full/.test(msg));
      throw new Error(msg);
    }
    return res;
  }

  private async getBytes(id: string): Promise<Uint8Array> {
    return new Uint8Array(await (await this.request("GET", "/api/blobs/" + id)).arrayBuffer());
  }

  private async put(id: string, sealed: Uint8Array): Promise<void> {
    const expect = this.versions.get(id) ?? 0;
    const res = await this.request("PUT", "/api/blobs/" + id, sealed, expect);
    this.versions.set(id, (await res.json()).version);
  }

  private async remove(id: string): Promise<void> {
    if (!this.versions.has(id)) return;
    await this.request("DELETE", "/api/blobs/" + id, undefined, this.versions.get(id));
    this.versions.delete(id);
  }

  /** Changes the manifest; on a conflict, reloads it and applies the change again once. */
  private async editManifest(change: (m: Manifest) => void): Promise<void> {
    const id = this.keys.manifestId;
    for (let attempt = 0; ; attempt++) {
      const next: Manifest = JSON.parse(JSON.stringify(this.manifest));
      change(next);
      try {
        await this.put(id, await sealJson(this.keys, id, next));
        this.manifest = next;
        return;
      } catch (e) {
        if (!(e instanceof ConflictError) || attempt > 0) throw e;
        const list = await (await this.request("GET", "/api/blobs")).json();
        const cur = (list.blobs as Array<{ id: string; version: number }>).find((b) => b.id === id);
        if (cur) this.versions.set(id, cur.version); else this.versions.delete(id);
        this.manifest = cur ? await openJson<Manifest>(this.keys, id, await this.getBytes(id)) : { boards: [] };
      }
    }
  }

  async createBoard(name: string): Promise<BoardRef> {
    const ref = { id: randomId(), name };
    await this.put(ref.id, await sealJson(this.keys, ref.id, { cards: [] }));
    await this.editManifest((m) => { m.boards.push(ref); });
    return ref;
  }

  renameBoard(id: string, name: string): Promise<void> {
    return this.editManifest((m) => { const b = m.boards.find((x) => x.id === id); if (b) b.name = name; });
  }

  async deleteBoard(id: string): Promise<void> {
    await this.editManifest((m) => { m.boards = m.boards.filter((b) => b.id !== id); });
    await this.remove(id);
  }

  /**
   * Deletes everything this identity has stored on the server (every board and image, and the
   * manifest), then starts over with one empty board. The manifest goes first, so if this stops
   * part way the app never points at a board that's gone; what's left is unreferenced ciphertext
   * that running this again removes. Storage bought is kept: it's an allowance, not a blob.
   */
  async deleteEverything(onProgress?: (done: number, total: number) => void): Promise<void> {
    const list = (await (await this.request("GET", "/api/blobs")).json()).blobs as Array<{ id: string; version: number }>;
    const mid = this.keys.manifestId;
    list.sort((a, b) => (a.id === mid ? -1 : b.id === mid ? 1 : 0));
    let done = 0;
    for (const b of list) {
      try {
        await this.request("DELETE", "/api/blobs/" + b.id, undefined, b.version);
      } catch (e) {
        // Changed or deleted elsewhere since the list: delete whatever version is there now.
        if (!(e instanceof ConflictError)) throw e;
        const cur = ((await (await this.request("GET", "/api/blobs")).json()).blobs as Array<{ id: string; version: number }>).find((x) => x.id === b.id);
        if (cur) await this.request("DELETE", "/api/blobs/" + b.id, undefined, cur.version);
      }
      onProgress?.(++done, list.length);
    }
    this.versions.clear();
    this.manifest = { boards: [] };
    await this.createBoard("Scratch");
  }

  async loadBoard(id: string): Promise<Board> {
    const data = await openJson<{ cards: Card[] }>(this.keys, id, await this.getBytes(id));
    return { id, version: this.versions.get(id) ?? 0, cards: data.cards || [] };
  }

  /** Saves a board's cards. Throws ConflictError if another tab or device saved it first. */
  async saveBoard(id: string, cards: Card[]): Promise<void> {
    await this.put(id, await sealJson(this.keys, id, { cards }));
  }

  /** Stores an image (once per distinct image) and returns its blob id. */
  async putImage(bytes: Uint8Array, type: string): Promise<string> {
    const id = await keyedId(this.keys.idKey, bytes);
    if (!this.versions.has(id)) await this.put(id, await sealImage(this.keys, id, type, bytes));
    return id;
  }

  async getImage(id: string): Promise<Blob> {
    const img = await openImage(this.keys, id, await this.getBytes(id));
    return new Blob([img.bytes as BlobPart], { type: img.type });
  }

  /** What the server holds for this identity, its allowance, and what buying more costs. */
  async usage(): Promise<Usage> {
    return (await this.request("GET", "/api/usage")).json();
  }

  /**
   * Buys one storage pack. The server answers 402 with a price; AuthFetch asks the wallet to pay it
   * (the wallet's own spending prompt or budget applies) and sends the request again with the payment.
   */
  async buyStorage(): Promise<{ quota: number; bought: number }> {
    const res = (await this.auth.fetch(this.baseUrl + "/api/storage/buy", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    })) as unknown as Response;
    let body: { quota?: number; bought?: number; error?: string; description?: string } = {};
    try { body = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) throw new Error(body.error || body.description || "HTTP " + res.status);
    return { quota: body.quota!, bought: body.bought! };
  }
}
