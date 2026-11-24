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
    [node, dappServer, browser] = await Promise.all([
      startNode(),
      serveDapp(),
      launch(BROWSER),
    ]);
    wallet = await browser.open(browser.extensionUrl("popup.html?view=tab"));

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
    await browser?.close();
    dappServer?.close();
    await node?.stop();
  });

  it("connects a @thruputchain/react dapp through the approval window", async () => {
    const dapp = await browser.open(
      `${dappServer.url}?rpc=${encodeURIComponent(node.rpcUrl)}`,
    );
    await waitFor(
      async () =>
        (await dapp.text("providers")).includes("network.thruput.wallet"),
      "the dapp to discover the wallet",
    );
    expect(await dapp.text("status")).toBe("disconnected");

    await dapp.click("Connect");
    const approval = await browser.waitForPage("approval.html");
    await waitFor(
      async () => (await approval.bodyText()).includes("Connect to 127.0.0.1"),
      "the connect approval",
    );
    await approval.click("Connect");

    await waitFor(
      async () => (await dapp.text("status")) === "connected",
      "the dapp to connect",
    );
    expect(await dapp.text("address")).toBe(account.address);
    // A new account holds no tokens. The read proves the dapp's client and
    // the wallet agree on the network.
    await waitFor(
      async () => (await dapp.text("balance")) === "0",
      "the balance read",
    );

    await dapp.click("Disconnect");
    await waitFor(
      async () => (await dapp.text("status")) === "disconnected",
      "the dapp to disconnect",
    );
    const sites = await callWallet<unknown[]>(wallet, "listConnections");
    expect(sites).toEqual([]);
  });
});
