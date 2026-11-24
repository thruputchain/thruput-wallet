import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  callWallet,
  decide,
  openDapp,
  startWallet,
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
    const sites = await callWallet<unknown[]>(setup.wallet, "listConnections");
    expect(sites).toEqual([]);
  });
});
