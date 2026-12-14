/**
 * A throwaway in-page wallet for the UI test: a ProtoWallet exposed as window.CWI, the way a wallet
 * browser or extension would. The key comes from window.__TESTKEY so a reload keeps the identity.
 *
 * Like Hodos and BSV Browser, it installs window.CWI as a frozen object whose methods are read-only,
 * non-configurable properties. That is what broke the SDK's own window.CWI substrate, so the test
 * keeps it that way.
 */
import { PrivateKey, ProtoWallet } from "@bsv/sdk";
const w = window as unknown as { __TESTKEY: string; CWI: unknown };
const pw = new ProtoWallet(PrivateKey.fromHex(w.__TESTKEY)) as unknown as Record<string, (...a: unknown[]) => unknown>;
const cwi: Record<string, unknown> = {
  getVersion: async () => ({ version: "test-1.0.0" }),
  isAuthenticated: async () => ({ authenticated: true }),
  waitForAuthentication: async () => ({ authenticated: true }),
  getNetwork: async () => ({ network: "mainnet" }),
};
for (let proto = Object.getPrototypeOf(pw); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name !== "constructor" && !(name in cwi) && typeof pw[name] === "function") cwi[name] = pw[name].bind(pw);
  }
}
w.CWI = Object.freeze(cwi);
