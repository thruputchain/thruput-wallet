import { MetadataInit } from "./fixtures/token";
import {
  addressFromBase58,
  addressToStrkey,
  createPubkeyAccount,
  Ed25519Signer,
  formatUnits,
  gasAmount,
  hashFromBase58,
  parseUnits,
  toBase58,
  type ContractAddress,
} from "@thruputchain/client";
import { Token, TokenMint } from "@thruputchain/client/contracts";
import { NATIVE_TOKEN_ADDRESS } from "@thruputchain/protocol";
import { loadArtifacts } from "@thruputchain/testkit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  callWallet,
  startWallet,
  waitFor,
  waitForText,
  type WalletSetup,
} from "./harness";
import type { HistoryCursors, HistoryItem } from "@/shared/messages";

const GAS = gasAmount(5_000_000n);

/** A native transfer from an actor outside the wallet. */
const nativeTransfer = (receiver: ContractAddress, amount: bigint) =>
  Token.v0_1.transfer.call({
    address: NATIVE_TOKEN_ADDRESS,
    gasLimit: GAS,
    args: { receiver, amount },
  });

describe("portfolio and sends", () => {
  let setup: WalletSetup;
  let token: ContractAddress;

  beforeAll(async () => {
    setup = await startWallet();
    // The wallet page opened before the wallet existed. Load it again.
    await setup.wallet.reload();
  });

  afterAll(() => setup?.stop());

  it("gets test tokens from the faucet, and refreshes the balance", async () => {
    const { wallet } = setup;
    await waitForText(wallet, "balance-native", "0");
    await wallet.click("Get test tokens");
    // The local faucet sends 10 native tokens. The first credit also pays a
    // small storage deposit for the new balance, so the balance is less.
    await waitFor(
      async () =>
        (await wallet.bodyText()).includes("You received 10 test tokens."),
      "the faucet",
      { context: () => wallet.bodyText() },
    );
    const funded = await waitFor(async () => {
      const text = await wallet.text("balance-native");
      return text !== "0" && text;
    }, "the new balance");

    // Tokens that arrive from elsewhere show after a refresh.
    const sent = parseUnits("1.5", 7);
    await setup.scenario
      .actor("sender")
      .call([nativeTransfer(addressFromBase58(setup.account.address), sent)]);
    await wallet.click("Refresh balances");
    await waitForText(
      wallet,
      "balance-native",
      formatUnits(parseUnits(String(funded), 7) + sent, 7),
    );
  });

  it("adds a token by its contract address, and shows its balance", async () => {
    const issuer = setup.scenario.actor("issuer");
    const { token: artifact } = await loadArtifacts({
      token: new URL("./fixtures/token.rv32a", import.meta.url),
    });
    const deployment = artifact.prepare(issuer.account.address);
    await issuer.deploy(deployment, {
      amount: parseUnits("1", 7),
      initializer: MetadataInit.v0_1.initialize.call({
        address: deployment.address,
        gasLimit: GAS,
        args: {
          administrator: issuer.account.address,
          name: "Test USDC",
          symbol: "tUSDC",
          decimals: 6n,
        },
      }),
    });
    // A mint, then a transfer, in one transaction. The wallet gets only the
    // transfer, so the history shows it as received.
    await issuer.call([
      TokenMint.v0_1.mint.call({
        address: deployment.address,
        gasLimit: GAS,
        args: { receiver: issuer.account.address, amount: 1_500_000n },
      }),
      Token.v0_1.transfer.call({
        address: deployment.address,
        gasLimit: GAS,
        args: {
          receiver: addressFromBase58(setup.account.address),
          amount: 1_500_000n,
        },
      }),
    ]);

    token = deployment.address;
    const { wallet } = setup;
    await wallet.click("Add token");
    await wallet.fill("Contract address", addressToStrkey(deployment.address));
    await wallet.click("Add token");
    await waitForText(wallet, `balance-${toBase58(deployment.address)}`, "1.5");
  });

  /** Fill in the send form, and open the review. */
  async function review(asset: string, recipient: string, amount: string) {
    const { wallet } = setup;
    await wallet.click("Send");
    await wallet.select("Token", asset);
    await wallet.fill("To", recipient);
    await wallet.fill("Amount", amount);
    await wallet.click("Review");
  }

  /**
   * Confirm the review, and wait until the transfer commits. Returns the
   * block that holds it.
   */
  async function send(): Promise<bigint> {
    const { wallet } = setup;
    await wallet.click("Send");
    const hash = await waitFor(
      async () => (await wallet.text("sent-hash")) || null,
      "the sent transaction",
      { context: () => wallet.bodyText() },
    );
    await waitFor(
      async () =>
        (await callWallet(wallet, "listTransactions")).some(
          (entry) => entry.hash === hash && entry.state === "succeeded",
        ),
      "the transfer to commit",
    );
    await wallet.click("Done");
    return (
      await setup.scenario.client.waitForTransactionReceipt(
        hashFromBase58(hash),
      )
    ).blockHeight;
  }

  /**
   * An account's balance of a token, at or after a block. The scenario's
   * view waits for a snapshot that includes it.
   */
  async function balanceOf(
    token: ContractAddress,
    owner: ContractAddress,
    block = 0n,
  ): Promise<bigint> {
    const { value } = await setup.scenario.view(
      Token.v0_1.getBalanceOf.viewRequest({
        address: token,
        args: { addr: owner },
      }),
      { minStateBlockHeight: block },
    );
    return value;
  }

  it("refuses a send above the balance", async () => {
    const { wallet } = setup;
    await review("Native token", addressToStrkey(token), "1000");
    await waitFor(
      async () =>
        (await wallet.bodyText()).includes("Not enough native tokens"),
      "the balance error",
      { context: () => wallet.bodyText() },
    );
    await wallet.click("Back");
  });

  it("sends native tokens", async () => {
    const { address: recipient } = setup.scenario.actor("recipient").account;
    const before = await balanceOf(NATIVE_TOKEN_ADDRESS, recipient);
    await review("Native token", addressToStrkey(recipient), "1.25");
    await waitFor(
      async () =>
        (await setup.wallet.bodyText()).includes("Send 1.25 native tokens"),
      "the review",
      { context: () => setup.wallet.bodyText() },
    );
    // Entered as a Z StrKey, shown as base58: Stellar mode is off.
    await waitForText(setup.wallet, "send-recipient", toBase58(recipient));
    const block = await send();
    expect(
      (await balanceOf(NATIVE_TOKEN_ADDRESS, recipient, block)) - before,
    ).toBe(parseUnits("1.25", 7));
  });

  it("sends a token to a new address, and explains its storage deposit", async () => {
    const recipient = createPubkeyAccount({
      signer: Ed25519Signer.fromSeed(
        crypto.getRandomValues(new Uint8Array(32)),
      ),
      nonce: 0n,
    }).address;
    await review("tUSDC", addressToStrkey(recipient), "0.5");
    await waitFor(
      async () =>
        (await setup.wallet.bodyText()).includes(
          "The token contract pays a storage deposit",
        ),
      "the deposit note",
      { context: () => setup.wallet.bodyText() },
    );
    const block = await send();
    expect(await balanceOf(token, recipient, block)).toBe(500_000n);
  });

  it("shows the history that the node indexed for the account", async () => {
    const { wallet, account } = setup;
    // Every page of the wallet's history.
    const items: HistoryItem[] = [];
    let cursors: HistoryCursors | undefined;
    for (let i = 0; i < 20; i++) {
      const page = await callWallet(wallet, "getHistory", {
        account: account.address,
        ...(cursors ? { cursors } : {}),
      });
      items.push(...page.items);
      if (!page.hasMore) break;
      cursors = page.cursors;
    }
    // The node's own index of the account's transactions, every page.
    const expected: string[] = [];
    for await (const page of setup.scenario.client.iterateTransactionsByRootAddress(
      {
        address: addressFromBase58(account.address),
        limit: 50,
        start: { anchor: { kind: "atEnd" }, order: "descending" },
      },
    ))
      expected.push(
        ...page.transactions.map((ref) => toBase58(ref.transactionHash)),
      );
    expect(
      items.filter((item) => item.kind === "sent").map((item) => item.hash),
    ).toEqual(expected);
    expect(expected.length).toBeGreaterThanOrEqual(2); // Two sends.
    // The faucet and the 1.5 transfer arrived as native transfers.
    const received = items.filter((item) => item.kind === "received");
    expect(received.map((item) => item.amount)).toEqual(
      expect.arrayContaining(["1.5 native tokens", "1.5 tUSDC"]),
    );

    await wallet.click("Activity");
    await waitFor(
      async () => {
        const text = await wallet.bodyText();
        // Newest first: the sends came after the transfers in.
        const order = [
          "Send 0.5 tUSDC",
          "Send 1.25 native tokens",
          "Received 1.5 tUSDC",
        ].map((entry) => text.indexOf(entry));
        return order.every(
          (at, i) => at >= 0 && (i === 0 || at > order[i - 1]!),
        );
      },
      "the history in Activity",
      { context: () => wallet.bodyText() },
    );
    // Refresh shows a transfer that arrived while Activity was open.
    await setup.scenario
      .actor("sender")
      .call([
        nativeTransfer(
          addressFromBase58(account.address),
          parseUnits("0.25", 7),
        ),
      ]);
    await wallet.click("Refresh");
    await waitFor(
      async () =>
        (await wallet.bodyText()).includes("Received 0.25 native tokens"),
      "the new transfer after a refresh",
      { context: () => wallet.bodyText() },
    );
    await wallet.click("Home");
  });

  it("shows base58 addresses, and Z StrKeys in Stellar mode", async () => {
    const { wallet, account } = setup;
    const strkey = addressToStrkey(addressFromBase58(account.address));
    await wallet.click("Receive");
    await waitForText(wallet, "receive-address", account.address);

    await callWallet(wallet, "setStellarMode", { enabled: true });
    await waitForText(wallet, "receive-address", strkey);

    await callWallet(wallet, "setStellarMode", { enabled: false });
    await waitForText(wallet, "receive-address", account.address);
    await wallet.click("Back");
  });

  it("never substitutes native tokens and clears the draft on account change", async () => {
    const { wallet, account } = setup;
    await wallet.click("Send");
    await wallet.select("Token", "tUSDC");
    await wallet.fill("To", account.address);
    await wallet.fill("Amount", "1");
    await callWallet(wallet, "removeToken", { address: toBase58(token) });
    await waitFor(
      () =>
        wallet.evaluate<boolean>(
          `return document.querySelector('[name=token]').selectedOptions[0].disabled && document.querySelector('button[type=submit]').disabled`,
        ),
      "the unavailable token to block review",
    );
    await callWallet(wallet, "addAccount", { name: "Second" });
    await waitFor(
      () =>
        wallet.evaluate<boolean>(
          `return document.querySelector('[name=recipient]').value === '' && document.querySelector('[name=amount]').value === ''`,
        ),
      "a fresh transfer for the second account",
    );
    await wallet.click("Back");
  });

  it("keeps the hash and warning when the account changes during submission", async () => {
    const { wallet, account } = setup;
    await wallet.select("Account", account.name);
    const recipient = toBase58(
      setup.scenario.actor("recipient").account.address,
    );
    await review("Native token", recipient, "0.1");
    await waitForText(wallet, "send-recipient", recipient);

    // Send to the real node. Hold the reply at the UI boundary and simulate
    // an uncertain outcome after the user switches accounts.
    await wallet.evaluate(`
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = async (request) => {
        const response = await send(request);
        if (request.op !== "confirmSend" || !response.ok) return response;
        chrome.runtime.sendMessage = send;
        return new Promise(resolve => {
          window.releaseSend = () => {
            resolve({ ok: true, value: { ...response.value, confirmed: false } });
            return response.value.hash;
          };
        });
      };
    `);
    await wallet.click("Send");
    await waitFor(
      () => wallet.evaluate<boolean>("return !!window.releaseSend"),
      "the background to submit the transfer",
      { context: () => wallet.bodyText() },
    );
    await wallet.select("Account", "Second");
    await waitFor(
      () =>
        wallet.evaluate<boolean>(
          `return document.querySelector('[name=account]').selectedOptions[0].text === "Second"`,
        ),
      "the second account to be selected",
    );
    const hash = await wallet.evaluate<string>("return window.releaseSend()");
    await waitForText(wallet, "sent-hash", hash);
    expect(await wallet.bodyText()).toContain("Not confirmed");
    await wallet.select("Account", account.name);
    await waitForText(wallet, "sent-hash", hash);
    await wallet.click("Done");
  });
});
