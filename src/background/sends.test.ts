import {
  addressFromBase58,
  addressToStrkey,
  deserializeSignedTransaction,
  hashFromBase58,
  hashTransaction,
  toBase58,
  type CoreThruputClient,
} from "@thruputchain/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { createAccounts } from "./accounts";
import { createNetworks } from "./networks";
import { createPreviews } from "./previews";
import { createSends, SEND_LIMITS } from "./sends";
import { createSession } from "./session";
import { createSettings } from "./settings";
import { createStore } from "./store";
import { createTokens } from "./tokens";
import { createTransactions } from "./transactions";
import { nodeRejected } from "./fixtures/sdk-errors";

const actions = vi.hoisted(() => ({ readViews: vi.fn() }));
vi.mock("@thruputchain/client/actions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...actions,
}));

const PHRASE =
  "bench hurt jump file august wise shallow faculty impulse spring exact slush thunder author capable act festival slice deposit sauce coconut afford frown better";
const HASH = "DFizVugYrvktaiKivvCx2P1ApArLuyYmH6vN3HN7FcNT";
const RECIPIENT = "BHfqrDnWrT259PjciruPMzWQuHRS8c5ebK34PqpAtLig";
const TOKEN = "8SWGT4cBqcADCAbjYfV1GLP6EyMEYhevqHax1pyjE1e8";
const ONE = 10_000_000n; // One native token.

/** A fake node: balances by address, token balances, and sent bytes. */
function fakeNode() {
  const node = {
    native: new Map<string, bigint>(),
    token: new Map<string, bigint>(),
    sent: [] as string[],
    client: {
      discovery: { network: { networkHash: hashFromBase58(HASH) } },
      getChainTip: async () => ({
        blockHeight: 10n,
        blockHash: new Uint8Array(32),
      }),
      getChainConfig: async () => ({
        stated: {},
        execution: { storageCosts: { balanceCost: "1234" } },
      }),
      getBalance: async ({ address }: { address: Uint8Array }) => ({
        rawBalance: node.native.get(toBase58(address)) ?? 0n,
      }),
      sendTransaction: vi.fn(
        async ({ signedTransaction }: { signedTransaction: Uint8Array }) => {
          const hash = hashTransaction(
            deserializeSignedTransaction(signedTransaction).tx,
          );
          node.sent.push(toBase58(hash));
          return { admission: "accepted", transactionHash: hash };
        },
      ),
    },
  };
  return node;
}

let node: ReturnType<typeof fakeNode>;

beforeEach(() => {
  fakeBrowser.reset();
  node = fakeNode();
  // By default every token balance is zero.
  actions.readViews
    .mockReset()
    .mockImplementation(
      async (_client: unknown, { calls }: { calls: unknown[] }) => ({
        stateBlockHeight: 1n,
        results: calls.map(() => ({ kind: "return", value: 0n })),
      }),
    );
});

async function start() {
  const store = createStore();
  const settings = createSettings(store);
  const session = createSession({ store, settings });
  const accounts = createAccounts({ store, session, iterations: 1_000 });
  const networks = createNetworks({
    store,
    session,
    connect: async () => ({
      client: node.client as unknown as CoreThruputClient,
      networkHash: HASH,
      faucet: true,
      refresh: async () => {},
    }),
  });
  const tokens = createTokens({ store, networks });
  const previews = createPreviews({ networks, accounts, balanceTimeoutMs: 50 });
  const transactions = createTransactions({
    store,
    networks,
    schedule: () => {},
  });
  const sends = createSends({
    session,
    accounts,
    networks,
    tokens,
    previews,
    transactions,
  });
  await store.load();
  await accounts.create(PHRASE, "correct horse");
  const [account] = accounts.list();
  node.native.set(account!.address, 10n * ONE);
  node.native.set(RECIPIENT, ONE);
  return {
    session,
    accounts,
    networks,
    tokens,
    transactions,
    sends,
    account: account!,
  };
}

const native = (amount: string, recipient = RECIPIENT) => ({
  token: null,
  recipient,
  amount,
});

describe("sends", () => {
  it("prepares a native transfer, and sends it once after the user confirms", async () => {
    const { sends, transactions } = await start();
    const prepared = await sends.prepare(
      native("1.5", addressToStrkey(addressFromBase58(RECIPIENT))),
    );
    expect(prepared).toMatchObject({
      // Entered as a Z StrKey, returned as base58 for the UI to format.
      recipient: RECIPIENT,
      amount: "1.5 native tokens",
      notes: [],
      transaction: { computeLimit: SEND_LIMITS.native.root.toString() },
    });
    expect(node.sent).toEqual([]); // Preparing never signs or sends.

    const { hash } = await sends.confirm(prepared.id);
    expect(node.sent).toEqual([hash]);
    expect(hash).toBe(prepared.transaction.hash);
    expect(transactions.list("futurenet")).toEqual([
      expect.objectContaining({
        hash,
        origin: "wallet",
        summary: "Send 1.5 native tokens",
      }),
    ]);
    await expect(sends.confirm(prepared.id)).rejects.toThrow("no longer ready");
    expect(node.sent).toHaveLength(1);
  });

  it("decrypts the seed only to sign, not to prepare", async () => {
    const { sends, accounts } = await start();
    const seedFor = vi.spyOn(accounts, "seedFor");
    const prepared = await sends.prepare(native("1"));
    expect(seedFor).not.toHaveBeenCalled();

    await sends.confirm(prepared.id);
    expect(seedFor).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "an address that does not parse",
      native("1", "nope"),
      "Enter a base58 address",
    ],
    ["too many decimals", native("1.000000001"), "at most 7 decimal places"],
    ["a zero amount", native("0"), "above zero"],
    ["an amount that does not parse", native("one"), "decimal places"],
    ["more than the balance", native("10.1"), "Not enough native tokens"],
    [
      "a token that is not added",
      { token: TOKEN, recipient: RECIPIENT, amount: "1" },
      "Add this token",
    ],
  ])("refuses %s", async (_, request, message) => {
    const { sends } = await start();
    await expect(sends.prepare(request)).rejects.toThrow(message);
  });

  it("refuses a transfer when the free balance cannot cover the compute limit", async () => {
    const { sends, account } = await start();
    node.native.set(account.address, SEND_LIMITS.native.root - 1n);
    await expect(sends.prepare(native("0.00001"))).rejects.toThrow(
      "must cover the compute limit",
    );
  });

  it("explains the storage deposit of a new recipient, and refuses an amount below it", async () => {
    const { sends } = await start();
    const fresh = toBase58(new Uint8Array(32).fill(9));
    await expect(sends.prepare(native("0.0001", fresh))).rejects.toThrow(
      "send more than that",
    );
    const prepared = await sends.prepare(native("1", fresh));
    expect(prepared.notes).toEqual([
      expect.stringContaining("so 0.9998766 native tokens is free to use"),
    ]);
  });

  it("prepares a token transfer with the token's limits and a deposit note", async () => {
    const { sends, tokens } = await start();
    actions.readViews.mockResolvedValueOnce({
      stateBlockHeight: 1n,
      results: [
        { kind: "return", value: [true, true] },
        { kind: "return", value: "tUSDC" },
        { kind: "return", value: "Test USDC" },
        { kind: "return", value: 6n },
      ],
    });
    await tokens.add(TOKEN);
    // The sender holds 5 tUSDC; the recipient holds none.
    const balance = (value: bigint) => ({
      stateBlockHeight: 1n,
      results: [{ kind: "return", value }],
    });
    actions.readViews
      .mockResolvedValueOnce(balance(5_000_000n))
      .mockResolvedValueOnce(balance(0n));
    const prepared = await sends.prepare({
      token: TOKEN,
      recipient: RECIPIENT,
      amount: "1.25",
    });
    expect(prepared).toMatchObject({
      amount: "1.25 tUSDC",
      notes: [expect.stringContaining("token contract pays a storage deposit")],
      transaction: { computeLimit: SEND_LIMITS.token.root.toString() },
    });
  });

  it("sends nothing after the wallet locks", async () => {
    const { sends, session } = await start();
    const prepared = await sends.prepare(native("1"));
    await session.lock();
    await expect(sends.confirm(prepared.id)).rejects.toThrow(
      "locked or changed",
    );
    expect(node.sent).toEqual([]);
  });

  it("sends nothing after the network changes", async () => {
    const { sends, networks } = await start();
    const prepared = await sends.prepare(native("1"));
    await networks.select("local");
    await expect(sends.confirm(prepared.id)).rejects.toThrow(
      "locked or changed",
    );
    expect(node.sent).toEqual([]);
  });

  it("returns the hash, unconfirmed, when it cannot tell whether the send arrived", async () => {
    const { sends, transactions } = await start();
    const prepared = await sends.prepare(native("1"));
    node.client.sendTransaction.mockRejectedValueOnce(
      new Error("socket hang up"),
    );
    // The bytes may be on the network: no error that invites a second send.
    expect(await sends.confirm(prepared.id)).toEqual({
      hash: prepared.transaction.hash,
      confirmed: false,
    });
    expect(transactions.list("futurenet")[0]).toMatchObject({
      state: "pending",
    });
  });

  it("explains a refused send, and ends its record", async () => {
    const { sends, transactions } = await start();
    const prepared = await sends.prepare(native("1"));
    node.client.sendTransaction.mockRejectedValueOnce(nodeRejected());
    await expect(sends.confirm(prepared.id)).rejects.toThrow("refused");
    // No receipt shows a failed execution, so the outcome is unknown.
    expect(transactions.list("futurenet")[0]).toMatchObject({
      state: "unknown",
      note: expect.stringContaining("refused"),
    });
  });

  it("does not send when the record cannot be saved", async () => {
    const { sends } = await start();
    const prepared = await sends.prepare(native("1"));
    vi.spyOn(fakeBrowser.storage.local, "set").mockRejectedValueOnce(
      new Error("disk full"),
    );
    await expect(sends.confirm(prepared.id)).rejects.toThrow("could not save");
    expect(node.sent).toEqual([]);
  });

  it("refuses a transfer that would expire before it could commit", async () => {
    const { sends } = await start();
    const prepared = await sends.prepare(native("1"));
    const expiry = BigInt(prepared.transaction.expiryHeight);
    node.client.getChainTip = async () => ({
      blockHeight: expiry - 5n,
      blockHash: new Uint8Array(32),
    });
    await expect(sends.confirm(prepared.id)).rejects.toThrow(
      "expired while it waited",
    );
    expect(node.sent).toEqual([]);
  });

  it("keeps a review ready when another page confirms a stale one", async () => {
    const { sends } = await start();
    const prepared = await sends.prepare(native("1"));
    await expect(sends.confirm("stale")).rejects.toThrow("no longer ready");
    await expect(sends.confirm(prepared.id)).resolves.toMatchObject({
      confirmed: true,
    });
  });

  it("sends nothing after the account changes", async () => {
    const { sends, accounts } = await start();
    const prepared = await sends.prepare(native("1"));
    await accounts.addAccount();
    await expect(sends.confirm(prepared.id)).rejects.toThrow(
      "The wallet changed",
    );
    expect(node.sent).toEqual([]);
  });

  it("refuses a token amount above the token balance", async () => {
    const { sends, tokens } = await start();
    actions.readViews.mockResolvedValueOnce({
      stateBlockHeight: 1n,
      results: [
        { kind: "return", value: [true, true] },
        { kind: "return", value: "tUSDC" },
        { kind: "return", value: "Test USDC" },
        { kind: "return", value: 6n },
      ],
    });
    await tokens.add(TOKEN);
    await expect(
      sends.prepare({ token: TOKEN, recipient: RECIPIENT, amount: "1" }),
    ).rejects.toThrow("Not enough tUSDC");
  });

  it("says when a token reports no balance, not that the network is down", async () => {
    const { sends, tokens } = await start();
    actions.readViews.mockResolvedValueOnce({
      stateBlockHeight: 1n,
      results: [
        { kind: "return", value: [true, true] },
        { kind: "return", value: "tUSDC" },
        { kind: "return", value: "Test USDC" },
        { kind: "return", value: 6n },
      ],
    });
    await tokens.add(TOKEN);
    actions.readViews.mockResolvedValue({
      stateBlockHeight: 1n,
      results: [{ kind: "abort" }],
    });
    await expect(
      sends.prepare({ token: TOKEN, recipient: RECIPIENT, amount: "1" }),
    ).rejects.toMatchObject({
      code: "invalidInput",
      message: "The tUSDC contract did not report a balance",
    });
  });
});
