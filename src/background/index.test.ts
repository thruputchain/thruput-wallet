import { beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { createUiRequest } from "@/shared/messages";
import { startBackground } from "./index";

const PHRASE =
  "bench hurt jump file august wise shallow faculty impulse spring exact slush thunder author capable act festival slice deposit sauce coconut afford frown better";
const ORIGIN = "https://app.example";

beforeEach(() => {
  fakeBrowser.reset();
  // The fake browser has no runtime ports. These tests use none.
  vi.spyOn(fakeBrowser.runtime.onConnect, "addListener").mockImplementation(
    () => {},
  );
});

/**
 * A started background with an unlocked wallet on the local network, a
 * connected site and one signed approval that is still valid.
 */
async function started() {
  const background = startBackground();
  await background.ready;
  await background.accounts.create(PHRASE, "correct horse");
  await background.networks.select("local");
  const [account] = background.accounts.list();
  await background.connections.grant("local", ORIGIN, [account!.address]);
  await background.signatures.add(
    {
      origin: ORIGIN,
      networkId: "local",
      networkHash: background.networks.selected().networkHash!,
      account: account!.address,
      // The site's session, as the provider writes it.
      session: JSON.stringify(["local", [account!.address]]),
    },
    { signedTransaction: "0x01", hash: "x" },
  );
  const stored = async () =>
    ((await fakeBrowser.storage.session.get("approvals")).approvals ??
      []) as unknown[];
  // Publication keeps an approval that is still valid.
  await background.provider.publish();
  expect(await stored()).toHaveLength(1);
  return { ...background, stored };
}

describe("background wiring", () => {
  it("clears signed approvals when the wallet locks", async () => {
    const background = await started();
    await background.session.lock();
    await vi.waitFor(async () => expect(await background.stored()).toEqual([]));
  });

  it("clears signed approvals when the network changes", async () => {
    const background = await started();
    await background.networks.select("futurenet");
    await vi.waitFor(async () => expect(await background.stored()).toEqual([]));
  });

  it.each([
    ["listTransactions", undefined],
    ["listConnections", undefined],
    ["stopTransaction", { networkId: "local", networkHash: "x", hash: "x" }],
    ["resendTransaction", { networkId: "local", networkHash: "x", hash: "x" }],
    ["clearTransactions", { account: "x" }],
  ] as const)("refuses %s while the wallet is locked", async (op, input) => {
    const background = await started();
    await background.session.lock();
    const response = await background.route(
      createUiRequest(op, input as never),
      { id: browser.runtime.id, url: browser.runtime.getURL("/popup.html") },
    );
    expect(response).toMatchObject({ ok: false, error: { code: "locked" } });
  });
});
