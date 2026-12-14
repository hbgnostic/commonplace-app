/**
 * crypto.ts — everything the server must not learn happens here, in the browser.
 *
 * One wallet call per session: createHmac under protocol [2, "commonplace"], keyID "v1",
 * counterparty "self". Its 32-byte output is the root secret. It derives from the user's own
 * wallet keys, so it is the same in every session and on every device using that wallet, and it
 * never leaves the browser. Two keys are split from it:
 *
 *   encKey  AES-256-GCM, encrypts every blob
 *   idKey   HMAC-SHA256, names the blobs that need stable names (the manifest, deduplicated images)
 *
 * Every blob the server stores looks the same: 12-byte IV, then AES-GCM ciphertext of a padded
 * plaintext, sized to one of a fixed set of buckets. The blob's id is bound in as associated
 * data, so the server can't swap one blob's contents for another's without decryption failing.
 *
 * Plaintext layout (before padding):  [kind: 1 byte][body length: 4 bytes BE][body][zeros…]
 *   kind 1 = JSON (manifest or board), kind 2 = image ([type length: 1][type utf8][bytes])
 */
import type { WalletInterface } from "@bsv/sdk";

export const PROTOCOL: [2, string] = [2, "commonplace"];
const ENC = new TextEncoder();
const DEC = new TextDecoder();
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Stored blob sizes. Everything is padded up to one of these, so sizes reveal only a rough band. */
export const BUCKETS = [4, 16, 64, 256, 512, 1024, 2048, 4096, 8192, 16384].map((k) => k * 1024);
export const MAX_BLOB = BUCKETS[BUCKETS.length - 1];

export interface Keys { encKey: CryptoKey; idKey: CryptoKey; manifestId: string }

const subtle = globalThis.crypto.subtle;
const hex = (b: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");

export async function deriveKeys(wallet: WalletInterface): Promise<Keys> {
  const { hmac } = await wallet.createHmac({
    data: Array.from(ENC.encode("commonplace root key v1")),
    protocolID: PROTOCOL,
    keyID: "v1",
    counterparty: "self",
  });
  const root = await subtle.importKey("raw", new Uint8Array(hmac), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const encBytes = await subtle.sign("HMAC", root, ENC.encode("enc"));
  const idBytes = await subtle.sign("HMAC", root, ENC.encode("id"));
  const encKey = await subtle.importKey("raw", encBytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  const idKey = await subtle.importKey("raw", idBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return { encKey, idKey, manifestId: await keyedId(idKey, ENC.encode("manifest")) };
}

/** A 32-hex id the server can't tell apart from a random one. */
export async function keyedId(idKey: CryptoKey, data: Uint8Array): Promise<string> {
  return hex(await subtle.sign("HMAC", idKey, data as BufferSource)).slice(0, 32);
}

export function randomId(): string {
  return hex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}

function bucketFor(plainLen: number): number {
  const b = BUCKETS.find((size) => size - IV_BYTES - TAG_BYTES >= plainLen);
  if (!b) throw new Error("too large to store (the limit is 16 MB per image)");
  return b;
}

async function seal(keys: Keys, id: string, kind: number, body: Uint8Array): Promise<Uint8Array> {
  const total = bucketFor(5 + body.length);
  const plain = new Uint8Array(total - IV_BYTES - TAG_BYTES); // zero-filled: the padding
  plain[0] = kind;
  new DataView(plain.buffer).setUint32(1, body.length);
  plain.set(body, 5);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: ENC.encode(id) }, keys.encKey, plain);
  const out = new Uint8Array(IV_BYTES + ct.byteLength);
  out.set(iv);
  out.set(new Uint8Array(ct), IV_BYTES);
  return out;
}

async function open(keys: Keys, id: string, sealed: Uint8Array): Promise<{ kind: number; body: Uint8Array }> {
  const iv = sealed.subarray(0, IV_BYTES);
  const plain = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: iv as BufferSource, additionalData: ENC.encode(id) }, keys.encKey, sealed.subarray(IV_BYTES) as BufferSource));
  const len = new DataView(plain.buffer).getUint32(1);
  return { kind: plain[0], body: plain.subarray(5, 5 + len) };
}

export async function sealJson(keys: Keys, id: string, value: unknown): Promise<Uint8Array> {
  return seal(keys, id, 1, ENC.encode(JSON.stringify(value)));
}

export async function openJson<T>(keys: Keys, id: string, sealed: Uint8Array): Promise<T> {
  const { kind, body } = await open(keys, id, sealed);
  if (kind !== 1) throw new Error("expected a JSON blob");
  return JSON.parse(DEC.decode(body)) as T;
}

export async function sealImage(keys: Keys, id: string, type: string, bytes: Uint8Array): Promise<Uint8Array> {
  const t = ENC.encode(type.slice(0, 100));
  const body = new Uint8Array(1 + t.length + bytes.length);
  body[0] = t.length;
  body.set(t, 1);
  body.set(bytes, 1 + t.length);
  return seal(keys, id, 2, body);
}

export async function openImage(keys: Keys, id: string, sealed: Uint8Array): Promise<{ type: string; bytes: Uint8Array }> {
  const { kind, body } = await open(keys, id, sealed);
  if (kind !== 2) throw new Error("expected an image blob");
  const tl = body[0];
  return { type: DEC.decode(body.subarray(1, 1 + tl)), bytes: body.subarray(1 + tl) };
}
