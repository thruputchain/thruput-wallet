import {
  blockHeight,
  createPubkeyAccount,
  defaultWalletAdapter,
  deserializeSignedTransaction,
  Ed25519Signer,
  gasAmount,
  hashFromBase58,
  hashSignedTransaction,
  networkHash,
  toBase58,
  toHex0x,
  type CoreThruputClient,
} from "@thruputchain/client";
import { ERC20 } from "@thruputchain/client/contracts";
import {
  createTransaction,
  serializeSignedTransaction,
  signTransaction,
} from "@thruputchain/client/transaction";
import { NATIVE_TOKEN_ADDRESS } from "@thruputchain/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import type { NetworksModule } from "./networks";
import { createStore } from "./store";
import {
  createTransactions,
  MAX_FINISHED,
  MAX_PENDING,
  TRANSACTIONS_ALARM,
} from "./transactions";

const HASH = "DFizVugYrvktaiKivvCx2P1ApArLuyYmH6vN3HN7FcNT";
const signer = Ed25519Signer.fromSeed(new Uint8Array(32).fill(3));
const account = createPubkeyAccount({ signer, nonce: 0n });

/** A signed native transfer that expires after `expiry`, as hex. */
async function signed(
  expiry = 100n,
  nonce = BigInt(Math.floor(Math.random() * 1e9)),
) {
  const transaction = createTransaction({
    invocation: defaultWalletAdapter.createRootInvocation(account.address, {
      invocation: ERC20.v0_1.transfer.invocation(
        NATIVE_TOKEN_ADDRESS,
        gasAmount(500_000n),
        { receiver: account.address, amount: 1n },
      ),
      gasLimit: gasAmount(1_000_000n),
    }),
    uniquifier: { block_expiry_height: blockHeight(expiry), nonce },
    contracts_to_deploy: [],
    auth_claim: account.authClaim,
  });
  const result = await signTransaction(
    transaction,
    [{ signer, publicKeyId: 0n }],
    networkHash(hashFromBase58(HASH)),
  );
  return toHex0x(serializeSignedTransaction(result));
}

/** A fake node: a chain tip, statuses and receipts by transaction hash. */
function fakeNode() {
  const node = {
    tip: 10n,
    statuses: new Map<string, string>(),
    receipts: new Map<string, "return" | "abort">(),
    sent: [] as string[],
    client: {
      discovery: { network: { networkHash: hashFromBase58(HASH) } },
      getChainTip: async () => ({ blockHeight: node.tip }),
      getTransactionReceipt: async ({
        transactionHash,
      }: {
        transactionHash: Uint8Array;
      }) => {
        const result = node.receipts.get(toBase58(transactionHash));
        if (!result) return null;
        return {
          transactionHash,
          blockHeight: node.tip,
          events: [],
          gasUsed: "1",
          execution:
            result === "return"
              ? { result: "return", returnData: new Uint8Array() }
              : { result: "abort", abortData: new Uint8Array() },
        };
      },
      getTransactionStatus: async ({
        transactionHash,
      }: {
        transactionHash: Uint8Array;
      }) => {
        const status =
          node.statuses.get(toBase58(transactionHash)) ?? "unknown";
        return status === "retry" || status === "dropped"
          ? { status, error: { code: 1, source: "scheduler" } }
          : { status };
      },
      sendTransaction: vi.fn(
        async ({ signedTransaction }: { signedTransaction: Uint8Array }) => {
          const hash = hashSignedTransaction(
            deserializeSignedTransaction(signedTransaction),
          );
          node.sent.push(toBase58(hash));
          return { admission: "accepted", transactionHash: hash };
        },
      ),
    },
  };
  return node;
}

let time: number;
let node: ReturnType<typeof fakeNode>;
let selected: { id: string; networkHash: string | null };

beforeEach(() => {
  fakeBrowser.reset();
  time = 1_000_000;
  node = fakeNode();
  selected = { id: "local", networkHash: HASH };
});

/** The module over storage that persists between calls, as after a restart. */
async function start() {
  const store = createStore();
  const onChange = vi.fn();
  const transactions = createTransactions({
    store,
    networks: {
      selected: () => selected,
      list: () => [selected],
      client: async () => node.client as unknown as CoreThruputClient,
    } as unknown as NetworksModule,
    onChange,
    now: () => time,
    schedule: () => {},
  });
  await store.load();
  return { transactions, onChange };
}

const entry = (signedTransaction: string) => ({
  networkId: "local",
  networkHash: HASH,
  account: toBase58(account.address),
  origin: "https://app.example",
  summary: "ERC20.transfer",
  signedTransaction,
});

describe("transactions", () => {
  it("saves a pending record before the broadcast", async () => {
    const { transactions, onChange } = await start();
    const hash = await transactions.add(entry(await signed()));
    expect(transactions.list("local")).toEqual([
      expect.objectContaining({
        hash,
        state: "pending",
        summary: "ERC20.transfer",
        resendable: false,
      }),
    ]);
    expect(onChange).toHaveBeenCalled();
  });

  it("sends a transaction again after a restart that stopped its first send", async () => {
    const first = await start();
    const hash = await first.transactions.add(entry(await signed()));
    // The background stops before the first send. The node does not know it.

    const { transactions } = await start();
    time += 2_000;
    await transactions.track();
    expect(node.sent).toEqual([hash]);

    node.receipts.set(hash, "return");
    await transactions.track();
    expect(transactions.list("local")[0]).toMatchObject({ state: "succeeded" });
  });

  it("sends an excluded transaction again with backoff until it commits", async () => {
    const { transactions } = await start();
    const hash = await transactions.add(entry(await signed()));
    node.statuses.set(hash, "retry");

    await transactions.track();
    expect(node.sent).toHaveLength(0); // The caller's own send was the first.
    time += 2_000;
    await transactions.track();
    expect(node.sent).toHaveLength(1);
    time += 1_000;
    await transactions.track();
    expect(node.sent).toHaveLength(1); // The next wait is 4 s.
    time += 3_000;
    await transactions.track();
    expect(node.sent).toHaveLength(2);

    node.receipts.set(hash, "return");
    await transactions.track();
    expect(transactions.list("local")[0]).toMatchObject({ state: "succeeded" });
    time += 60_000;
    await transactions.track();
    expect(node.sent).toHaveLength(2); // A final record is never sent again.
  });

  it("marks a transaction expired when the tip passes its expiry with no receipt", async () => {
    const { transactions } = await start();
    const hash = await transactions.add(entry(await signed(20n)));
    node.statuses.set(hash, "retry");
    node.tip = 21n;
    await transactions.track();
    expect(transactions.list("local")[0]).toMatchObject({
      state: "expired",
      note: expect.stringContaining("never commit"),
    });
    expect(node.sent).toHaveLength(0);
  });

  it("reads the receipt of a transaction that committed before it expired", async () => {
    const { transactions } = await start();
    const hash = await transactions.add(entry(await signed(20n)));
    node.tip = 25n;
    node.receipts.set(hash, "abort");
    await transactions.track();
    expect(transactions.list("local")[0]).toMatchObject({ state: "failed" });
  });

  it("explains a dropped transaction, and sends it again only when the user asks", async () => {
    const { transactions } = await start();
    const hash = await transactions.add(entry(await signed()));
    node.statuses.set(hash, "dropped");
    time += 60_000;
    await transactions.track();
    expect(node.sent).toHaveLength(0);
    expect(transactions.list("local")[0]).toMatchObject({
      state: "pending",
      resendable: true,
      note: expect.stringContaining("free balance"),
    });

    await transactions.resend(hash);
    expect(node.sent).toEqual([hash]);
    expect(transactions.list("local")[0]).toMatchObject({
      resendable: false,
      note: null,
    });
  });

  it("refuses to resend a transaction that was not dropped", async () => {
    const { transactions } = await start();
    const hash = await transactions.add(entry(await signed()));
    await expect(transactions.resend(hash)).rejects.toMatchObject({
      code: "invalidInput",
    });
  });

  it("forgets bytes that never left the wallet, and ends refused ones", async () => {
    const { transactions } = await start();
    const unsent = await transactions.add(entry(await signed()));
    const refused = await transactions.add(entry(await signed()));
    await transactions.sendFailed(unsent, "notSubmitted");
    await transactions.sendFailed(refused, "refused");
    expect(transactions.list("local")).toEqual([
      expect.objectContaining({ hash: refused, state: "failed" }),
    ]);
  });

  it("checks only the selected network, and ends records after a reset", async () => {
    const { transactions } = await start();
    const hash = await transactions.add(entry(await signed()));
    selected = { id: "local", networkHash: "11111111111111111111111111111111" };
    time += 60_000;
    await transactions.track();
    expect(node.sent).toHaveLength(0);

    await transactions.endNetwork("local");
    expect(transactions.list("local")[0]).toMatchObject({
      hash,
      state: "unknown",
      note: expect.stringContaining("reset"),
    });
  });

  it("keeps an alarm while transactions wait, and clears it after", async () => {
    const { transactions } = await start();
    const hash = await transactions.add(entry(await signed()));
    await transactions.track();
    await vi.waitFor(async () =>
      expect(await fakeBrowser.alarms.get(TRANSACTIONS_ALARM)).toBeDefined(),
    );
    node.receipts.set(hash, "return");
    await transactions.track();
    await vi.waitFor(async () =>
      expect(await fakeBrowser.alarms.get(TRANSACTIONS_ALARM)).toBeUndefined(),
    );
  });

  it("limits pending records, and keeps the newest finished ones", async () => {
    const { transactions } = await start();
    const bytes = await signed();
    const hashes: string[] = [];
    for (let i = 0; i < MAX_PENDING; i++)
      hashes.push(await transactions.add(entry(await signed(100n, BigInt(i)))));
    await expect(transactions.add(entry(bytes))).rejects.toMatchObject({
      code: "forbidden",
    });

    for (const hash of hashes) node.receipts.set(hash, "return");
    await transactions.track();
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < MAX_PENDING; j++) {
        time += 1;
        await transactions.add(
          entry(await signed(100n, BigInt(1000 + i * 100 + j))),
        );
      }
      await transactions.track();
      for (const record of transactions.list("local"))
        node.receipts.set(record.hash, "return");
      await transactions.track();
    }
    expect(transactions.list("local")).toHaveLength(MAX_FINISHED);
  });

  it("clears finished records on a network", async () => {
    const { transactions } = await start();
    const done = await transactions.add(entry(await signed()));
    const waiting = await transactions.add(entry(await signed()));
    node.receipts.set(done, "return");
    await transactions.track();
    await transactions.clearFinished("local");
    expect(transactions.list("local").map((record) => record.hash)).toEqual([
      waiting,
    ]);
  });
});
