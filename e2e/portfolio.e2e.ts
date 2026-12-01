import { readFileSync } from "node:fs";
import {
  addressFromBase58,
  addressToStrkey,
  createPubkeyAccount,
  createThruputClient,
  createWalletClient,
  Ed25519Signer,
  gasAmount,
  formatUnits,
  hashFromBase58,
  localnet,
  parseUnits,
  prepareContractDeployment,
  rv32Contract,
  toBase58,
  walletGasLimit,
  type ContractAddress,
  type Invocation,
} from "@thruputchain/client";
import { ERC20, ERC20Metadata } from "@thruputchain/client/contracts";
import { NATIVE_TOKEN_ADDRESS } from "@thruputchain/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  callWallet,
  startWallet,
  waitFor,
  waitForText,
  type WalletSetup,
} from "./harness";

const BROWSER = process.env.E2E_BROWSER ?? "chromium";
const GAS = gasAmount(5_000_000n);
/** The DefaultWallet's own work around a call, with a wide margin. */
const WALLET_OVERHEAD = gasAmount(5_000_000n);

/** A funded account on the test node, outside the wallet. */
async function funder(rpcUrl: string) {
  const client = await createThruputClient({ cluster: localnet({ rpcUrl }) });
  const account = createPubkeyAccount({
    signer: Ed25519Signer.fromSeed(crypto.getRandomValues(new Uint8Array(32))),
    nonce: 0n,
  });
  const wallet = createWalletClient({ client, account });
  await wallet.requestAirdrop();
  return wallet;
}

/** Execute one call from a funded account, and wait for success. */
function executeCall(
  wallet: Awaited<ReturnType<typeof funder>>,
  invocation: Invocation,
) {
  return wallet.executeAndWait({
    invocation,
    gasLimit: walletGasLimit([invocation], WALLET_OVERHEAD),
  });
}

describe(`portfolio and sends (${BROWSER})`, () => {
  let setup: WalletSetup;
  let client: Awaited<ReturnType<typeof createThruputClient>>;
  let token: ContractAddress;

  beforeAll(async () => {
    setup = await startWallet(BROWSER);
    client = await createThruputClient({
      cluster: localnet({ rpcUrl: setup.node.rpcUrl }),
    });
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
    const other = await funder(setup.node.rpcUrl);
    const sent = parseUnits("1.5", 7);
    await executeCall(
      other,
      ERC20.v0_1.transfer.invocation(NATIVE_TOKEN_ADDRESS, GAS, {
        receiver: addressFromBase58(setup.account.address),
        amount: sent,
      }),
    );
    await wallet.click("Refresh balances");
    await waitForText(
      wallet,
      "balance-native",
      formatUnits(parseUnits(String(funded), 7) + sent, 7),
    );
  });

  it("adds a token by its contract address, and shows its balance", async () => {
    const owner = await funder(setup.node.rpcUrl);
    const deployment = prepareContractDeployment({
      deployer: owner.account.address,
      contract: rv32Contract(
        readFileSync(new URL("./fixtures/erc20.rv32a", import.meta.url)),
      ),
    });
    await owner.deployContractAndWait(deployment, {
      gasLimit: gasAmount(20_000_000n),
      amount: parseUnits("1", 7),
      initializer: ERC20Metadata.v0_1.initialize.invocation(
        deployment.address,
        GAS,
        {
          administrator: owner.account.address,
          name: "Test USDC",
          symbol: "tUSDC",
          decimals: 6n,
        },
      ),
    });
    await executeCall(
      owner,
      ERC20.v0_1.mint.invocation(deployment.address, GAS, {
        receiver: owner.account.address,
        amount: 1_500_000n,
      }),
    );
    // A transfer, not a mint, so the history shows it as received.
    await executeCall(
      owner,
      ERC20.v0_1.transfer.invocation(deployment.address, GAS, {
        receiver: addressFromBase58(setup.account.address),
        amount: 1_500_000n,
      }),
    );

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
        (
          await callWallet<{ hash: string; state: string }[]>(
            wallet,
            "listTransactions",
          )
        ).some((entry) => entry.hash === hash && entry.state === "succeeded"),
      "the transfer to commit",
    );
    await wallet.click("Done");
    return (await client.waitForTransactionReceipt(hashFromBase58(hash)))
      .blockHeight;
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
    const other = await funder(setup.node.rpcUrl);
    const before = (await client.getBalance({ address: other.account.address }))
      .rawBalance;
    await review(
      "Native token",
      addressToStrkey(other.account.address),
      "1.25",
    );
    await waitFor(
      async () =>
        (await setup.wallet.bodyText()).includes("Send 1.25 native tokens"),
      "the review",
      { context: () => setup.wallet.bodyText() },
    );
    // Entered as a Z StrKey, shown as base58: Stellar mode is off.
    await waitForText(
      setup.wallet,
      "send-recipient",
      toBase58(other.account.address),
    );
    await send();
    // getBalance has no freshness floor, so wait for the new balance.
    await waitFor(
      async () =>
        (await client.getBalance({ address: other.account.address }))
          .rawBalance -
          before ===
        parseUnits("1.25", 7),
      "the recipient's balance",
    );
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
    // The node reads at or after the transfer's block, so one read is enough.
    const { value } = await ERC20.v0_1.getBalanceOf.view({
      client,
      address: token,
      args: { addr: recipient },
      minStateBlockHeight: block,
    });
    expect(value).toBe(500_000n);
  });

  it("shows the history that the node indexed for the account", async () => {
    const { wallet, account } = setup;
    // Every page of the wallet's history.
    type Item = { kind: string; hash: string; amount?: string };
    const items: Item[] = [];
    let cursors: unknown;
    for (let i = 0; i < 20; i++) {
      const page = await callWallet<{
        items: Item[];
        cursors: unknown;
        hasMore: boolean;
      }>(wallet, "getHistory", {
        account: account.address,
        ...(cursors ? { cursors } : {}),
      });
      items.push(...page.items);
      if (!page.hasMore) break;
      cursors = page.cursors;
    }
    // The node's own index of the account's transactions.
    const expected: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await client.getTransactionsByRootAddress({
        address: addressFromBase58(account.address),
        limit: 50,
        ...(cursor
          ? { cursor }
          : { start: { anchor: { kind: "atEnd" }, order: "descending" } }),
      });
      expected.push(
        ...page.transactions.map((ref) => toBase58(ref.transactionHash)),
      );
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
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
    const sender = await funder(setup.node.rpcUrl);
    await executeCall(
      sender,
      ERC20.v0_1.transfer.invocation(NATIVE_TOKEN_ADDRESS, GAS, {
        receiver: addressFromBase58(account.address),
        amount: parseUnits("0.25", 7),
      }),
    );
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
});
