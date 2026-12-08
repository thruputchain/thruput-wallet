import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  callWallet,
  decide,
  openDapp,
  PASSWORD,
  startWallet,
  waitFor,
  waitForApproval,
  waitForText,
  type WalletSetup,
} from "./harness";

const BROWSER = process.env.E2E_BROWSER ?? "chromium";

describe(`connect (${BROWSER})`, () => {
  let setup: WalletSetup;

  beforeAll(async () => {
    setup = await startWallet(BROWSER);
  });

  afterAll(() => setup?.stop());

  it("connects a @thruputchain/react dapp through the approval window", async () => {
    const dapp = await openDapp(setup);
    expect(await dapp.text("status")).toBe("disconnected");

    await dapp.click("Connect");
    const approval = await waitForApproval(
      setup.browser,
      "Connect to 127.0.0.1",
    );
    await decide(approval, "Connect");

    // `connected`, not `wrongNetwork`: the wallet's network matches the
    // dapp's. The address is the wallet's account.
    await waitForText(dapp, "status", "connected");
    expect(await dapp.text("address")).toBe(setup.account.address);
    // A new account holds no tokens. The dapp reads it from the node.
    await waitForText(dapp, "balance", "0");

    await dapp.click("Disconnect");
    await waitForText(dapp, "status", "disconnected");
    const sites = await callWallet(setup.wallet, "listConnections");
    expect(sites).toEqual([]);
  });

  it("answers a page that comes back from the back-forward cache", async () => {
    const dapp = await openDapp(setup);
    await dapp.click("Connect");
    await decide(
      await waitForApproval(setup.browser, "Connect to 127.0.0.1"),
      "Connect",
    );
    await waitForText(dapp, "status", "connected");
    await dapp.click("Check capabilities");
    await waitForText(dapp, "result", "maxCalls 16");

    // Leave for another site, then come back with Back. The page that used
    // the wallet is restored from the cache, with its port to the wallet
    // closed. A page on the same site would not be cached.
    await dapp.navigate(setup.dappUrl.replace("127.0.0.1", "localhost"));
    await dapp.back();
    await waitFor(
      async () =>
        (await dapp.text("providers")).includes("network.thruput.wallet"),
      "the dapp to show again",
      { context: () => dapp.bodyText() },
    );
    // Chromium restores the page from the cache, which this test is about.
    // Firefox under WebDriver loads it again: a new page has no old port.
    const restored = (await dapp.text("restored")) === "restored";
    if (BROWSER === "chromium") expect(restored).toBe(true);
    if (!restored) {
      // Leave no connection for the next test, as Disconnect would.
      await callWallet(setup.wallet, "revokeConnection", {
        origin: new URL(setup.dappUrl).origin,
      });
      return;
    }
    await waitForText(dapp, "status", "connected");

    // A new request gets its reply.
    await dapp.click("Check capabilities");
    await waitFor(
      async () => (await dapp.text("result")) === "maxCalls 16",
      "a reply after the page came back",
      { context: () => dapp.bodyText() },
    );
    await dapp.click("Disconnect");
    await waitForText(dapp, "status", "disconnected");
  });

  /**
   * The wallet sends a session change to the page when its own state
   * changes, not only when the page asks. The dapp shows each one.
   */
  it("follows the wallet's lock, unlock, revoke and network changes", async () => {
    const dapp = await openDapp(setup);
    await dapp.click("Connect");
    await decide(
      await waitForApproval(setup.browser, "Connect to 127.0.0.1"),
      "Connect",
    );
    await waitForText(dapp, "status", "connected");

    // A locked wallet shows no accounts to any site.
    await callWallet(setup.wallet, "lock");
    await waitForText(dapp, "status", "disconnected");
    await callWallet(setup.wallet, "unlock", { password: PASSWORD });
    await waitForText(dapp, "status", "connected");
    expect(await dapp.text("address")).toBe(setup.account.address);

    // Connections belong to a network: on another one, the site sees none.
    const state = await callWallet(setup.wallet, "getState");
    const own = state.network.id;
    await callWallet(setup.wallet, "selectNetwork", { id: "local" });
    await waitForText(dapp, "status", "disconnected");
    await callWallet(setup.wallet, "selectNetwork", { id: own });
    await waitForText(dapp, "status", "connected");

    // The user revokes the site in the wallet.
    await callWallet(setup.wallet, "revokeConnection", {
      origin: new URL(setup.dappUrl).origin,
    });
    await waitForText(dapp, "status", "disconnected");
  });

  it("ends a waiting request when the wallet locks", async () => {
    const dapp = await openDapp(setup);
    await dapp.click("Connect");
    await decide(
      await waitForApproval(setup.browser, "Connect to 127.0.0.1"),
      "Connect",
    );
    await waitForText(dapp, "status", "connected");

    await dapp.click("Sign transfer");
    const approval = await waitForApproval(setup.browser, "Sign for 127.0.0.1");
    await callWallet(setup.wallet, "lock");
    await waitFor(() => approval.isClosed(), "the approval window to close");
    await waitForText(dapp, "result", "error userRejected");
    await waitForText(dapp, "status", "disconnected");
    await callWallet(setup.wallet, "unlock", { password: PASSWORD });
  });
});
