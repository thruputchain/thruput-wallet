import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WalletAccount, WalletState } from "@/shared/messages";
import { launch, type Page, type WalletBrowser } from "./browsers";
import { callWallet, serveDapp, waitFor } from "./harness";
import { startNode, type LocalNode } from "./node";

const BROWSER = process.env.E2E_BROWSER ?? "chromium";

describe(`connect (${BROWSER})`, () => {
  let node: LocalNode;
  let dappServer: Awaited<ReturnType<typeof serveDapp>>;
  let browser: WalletBrowser;
  let wallet: Page;
  let account: WalletAccount;

  beforeAll(async () => {
    // Keep whatever started, so that afterAll can stop it if another start
    // failed.
    const [nodeResult, dappResult, browserResult] = await Promise.allSettled([
      startNode(),
      serveDapp(),
      launch(BROWSER),
    ]);
    if (nodeResult.status === "fulfilled") node = nodeResult.value;
    if (dappResult.status === "fulfilled") dappServer = dappResult.value;
    if (browserResult.status === "fulfilled") browser = browserResult.value;
    for (const result of [nodeResult, dappResult, browserResult])
      if (result.status === "rejected") throw result.reason;
    wallet = await browser.walletPage();

    // Set up the wallet as a user would, through the same operations.
    const { mnemonic } = await callWallet<{ mnemonic: string }>(
      wallet,
      "generateMnemonic",
    );
    await callWallet(wallet, "createWallet", {
      mnemonic,
      password: "correct horse",
    });
    const preview = await callWallet<{ rpcUrl: string; networkHash: string }>(
      wallet,
      "previewNetwork",
      { rpcUrl: node.rpcUrl },
    );
    const state = await callWallet<WalletState>(wallet, "addNetwork", {
      name: "E2E node",
      rpcUrl: preview.rpcUrl,
      networkHash: preview.networkHash,
    });
    account = state.accounts[0]!;
  });

  afterAll(async () => {
    // Try every cleanup, even when one fails.
    const results = await Promise.allSettled([
      browser?.close(),
      Promise.resolve(dappServer?.close()),
      node?.stop(),
    ]);
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
  });

  it("connects a @thruputchain/react dapp through the approval window", async () => {
    const dapp = await browser.open(
      `${dappServer.url}?rpc=${encodeURIComponent(node.rpcUrl)}`,
    );
    const page = { context: () => dapp.bodyText() };
    await waitFor(
      async () =>
        (await dapp.text("providers")).includes("network.thruput.wallet"),
      "the dapp to discover the wallet",
      page,
    );
    expect(await dapp.text("status")).toBe("disconnected");

    await dapp.click("Connect");
    const approval = await browser.waitForPage("approval.html");
    await waitFor(
      async () => (await approval.bodyText()).includes("Connect to 127.0.0.1"),
      "the connect approval",
      { context: () => approval.bodyText() },
    );
    await approval.click("Connect");

    await waitFor(
      async () => (await dapp.text("status")) === "connected",
      "the dapp to connect",
      page,
    );
    // `connected`, not `wrongNetwork`: the wallet's network matches the
    // dapp's. The address is the wallet's account.
    expect(await dapp.text("address")).toBe(account.address);
    // A new account holds no tokens. The dapp reads it from the node.
    await waitFor(
      async () => (await dapp.text("balance")) === "0",
      "the balance read",
      page,
    );

    await dapp.click("Disconnect");
    await waitFor(
      async () => (await dapp.text("status")) === "disconnected",
      "the dapp to disconnect",
      page,
    );
    const sites = await callWallet<unknown[]>(wallet, "listConnections");
    expect(sites).toEqual([]);
  });
});
