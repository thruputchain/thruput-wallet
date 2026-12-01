import { beforeEach, describe, expect, it } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import {
  createSignedApprovals,
  MAX_SIGNED_APPROVALS,
  SIGNED_APPROVAL_TTL_MS,
  type SignedScope,
} from "./signatures";
import { createStore } from "./store";

const SCOPE: SignedScope = {
  origin: "https://app.example",
  networkId: "futurenet",
  networkHash: "DFizVugYrvktaiKivvCx2P1ApArLuyYmH6vN3HN7FcNT",
  account: "8hX1kQh2pZ7eR3m4n5o6p7q8r9s1t2u3v4w5x6y7z8a",
  session: '["futurenet",["8hX1kQh2pZ7eR3m4n5o6p7q8r9s1t2u3v4w5x6y7z8a"]]',
};
const BYTES = "0x0102";

beforeEach(() => fakeBrowser.reset());

async function setup() {
  let time = 1_000_000;
  const store = createStore();
  const signatures = createSignedApprovals({ store, now: () => time });
  await store.load();
  return {
    signatures,
    advance: (ms: number) => (time += ms),
    stored: async () =>
      (await fakeBrowser.storage.session.get("approvals"))
        .approvals as unknown[],
  };
}

describe("signed approvals", () => {
  it("works once, for the exact bytes", async () => {
    const { signatures } = await setup();
    await signatures.add(SCOPE, { signedTransaction: BYTES, hash: "h" });
    expect(await signatures.take(SCOPE, "0x0103")).toBeNull();
    expect(await signatures.take(SCOPE, BYTES)).toMatchObject({ hash: "h" });
    expect(await signatures.take(SCOPE, BYTES)).toBeNull();
  });

  it.each([
    ["origin", { origin: "https://other.example" }],
    ["network", { networkId: "local" }],
    ["network hash", { networkHash: "11111111111111111111111111111111" }],
    ["account", { account: "other" }],
    ["site session", { session: '["futurenet",[]]' }],
  ])("refuses another %s", async (_, change) => {
    const { signatures } = await setup();
    await signatures.add(SCOPE, { signedTransaction: BYTES, hash: "h" });
    expect(await signatures.take({ ...SCOPE, ...change }, BYTES)).toBeNull();
    expect(await signatures.take(SCOPE, BYTES)).not.toBeNull();
  });

  it("expires after ten minutes", async () => {
    const { signatures, advance } = await setup();
    await signatures.add(SCOPE, { signedTransaction: BYTES, hash: "h" });
    advance(SIGNED_APPROVAL_TTL_MS);
    expect(await signatures.take(SCOPE, BYTES)).toBeNull();
  });

  it("keeps a digest in storage, not the signed bytes", async () => {
    const { signatures, stored } = await setup();
    await signatures.add(SCOPE, { signedTransaction: BYTES, hash: "h" });
    expect(JSON.stringify(await stored())).not.toContain("0102");
  });

  it("keeps at most the newest approvals", async () => {
    const { signatures, stored } = await setup();
    for (let i = 0; i <= MAX_SIGNED_APPROVALS; i++)
      await signatures.add(SCOPE, {
        signedTransaction: `0x${i.toString(16).padStart(4, "0")}`,
        hash: String(i),
      });
    expect(await stored()).toHaveLength(MAX_SIGNED_APPROVALS);
    expect(await signatures.take(SCOPE, "0x0000")).toBeNull();
  });

  it("lets only one of two concurrent takes succeed", async () => {
    const { signatures } = await setup();
    await signatures.add(SCOPE, { signedTransaction: BYTES, hash: "h" });
    const results = await Promise.all([
      signatures.take(SCOPE, BYTES),
      signatures.take(SCOPE, BYTES),
    ]);
    expect(results.filter((result) => result !== null)).toHaveLength(1);
  });

  it("retires approvals that a session change makes invalid", async () => {
    const { signatures } = await setup();
    await signatures.add(SCOPE, { signedTransaction: BYTES, hash: "h" });
    await signatures.retire((approval) => approval.origin === SCOPE.origin);
    expect(await signatures.take(SCOPE, BYTES)).toBeNull();
  });
});
