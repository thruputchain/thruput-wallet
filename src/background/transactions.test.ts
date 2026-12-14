import {
  addressToStrkey,
  blockHeight,
  createPubkeyAccount,
  createThruputClient,
  defineCluster,
  defaultWalletAdapter,
  deserializeSignedTransaction,
  fromHex0x,
  Ed25519Signer,
  gasAmount,
  hashFromBase58,
  hashTransaction,
  networkHash,
  toBase58,
  toHex0x,
  type ContractAddress,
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
  EXPIRY_MARGIN,
  MAX_FINISHED,
  MAX_PENDING,
  MAX_PENDING_CHARS,
  sendOutcome,
  TRANSACTIONS_ALARM,
} from "./transactions";
import { nodeRejected, notDispatched } from "./fixtures/sdk-errors";

const HASH = "DFizVugYrvktaiKivvCx2P1ApArLuyYmH6vN3HN7FcNT";
const signer = Ed25519Signer.fromSeed(new Uint8Array(32).fill(3));
const account = createPubkeyAccount({ signer, nonce: 0n });
let nonce = 0n;

/** A signed native transfer that expires after `expiry`, as hex. */
async function signed(expiry = 100n) {
  const transaction = createTransaction({
    invocation: defaultWalletAdapter.createRootInvocation(account.address, {
      invocation: ERC20.v0_1.transfer.invocation(
        NATIVE_TOKEN_ADDRESS,
        gasAmount(500_000n),
        { receiver: account.address, amount: 1n },
      ),
      gasLimit: gasAmount(1_000_000n),
    }),
    uniquifier: { block_expiry_height: blockHeight(expiry), nonce: ++nonce },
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

type Status = "pending" | "committed" | "retry" | "dropped" | "unknown";

/** A fake node: a chain tip, statuses and receipts by transaction hash. */
function fakeNode() {
  const node = {
    tip: 10n,
    statuses: new Map<string, Status>(),
    /** A recent failure that the node reports with a status. */
    recentFailure: undefined as unknown,
    /** The error of a retry or dropped status. */
    schedulerError: {
      code: 7,
      name: "insufficientNativeTokens",
      source: "scheduler",
    } as object,
    receipts: new Map<string, "return" | "abort">(),
    /** Runs while the node answers a status request. */
    onStatus: () => {},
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
        node.onStatus();
        const status =
          node.statuses.get(toBase58(transactionHash)) ?? "unknown";
        const recentFailure =
          node.recentFailure === undefined
            ? {}
            : { recentFailure: node.recentFailure };
        if (status === "retry" || status === "dropped")
          return {
            status,
            error: node.schedulerError,
            ...recentFailure,
          };
        if (status === "committed") return { status, blockHeight: node.tip };
        return { status };
      },
      sendTransaction: async ({
        signedTransaction,
      }: {
        signedTransaction: Uint8Array;
      }) => {
        const hash = hashTransaction(
          deserializeSignedTransaction(signedTransaction).tx,
        );
        node.sent.push(toBase58(hash));
        return { admission: "accepted", transactionHash: hash };
      },
    },
  };
  return node;
}

let time: number;
let node: ReturnType<typeof fakeNode>;
let selected: { id: string; networkHash: string | null };
let networkList: { id: string; networkHash: string | null }[];

beforeEach(() => {
  fakeBrowser.reset();
  time = 1_000_000;
  node = fakeNode();
  selected = { id: "local", networkHash: HASH };
  networkList = [selected];
});

/** The module over storage that persists between calls, as after a restart. */
async function start({
  showAddress,
}: { showAddress?: (address: ContractAddress) => string } = {}) {
  const store = createStore();
  const onChange = vi.fn();
  const schedule = vi.fn();
  const transactions = createTransactions({
    ...(showAddress && { showAddress }),
    store,
    networks: {
      selected: () => selected,
      list: () => networkList,
      client: async () => node.client as unknown as CoreThruputClient,
    } as unknown as NetworksModule,
    onChange,
    now: () => time,
    schedule,
  });
  await store.load();
  return { transactions, onChange, schedule };
}

const entry = (signedTransaction: string, networkId = "local") => ({
  networkId,
  networkHash: HASH,
  account: toBase58(account.address),
  origin: "https://app.example",
  summary: "ERC20.transfer",
  signedTransaction,
});

const only = (
  transactions: Awaited<ReturnType<typeof start>>["transactions"],
) => transactions.list("local")[0];

describe("transactions", () => {
  it("adds a pending record without sending it", async () => {
    const { transactions, onChange } = await start();
    const { hash } = await transactions.add(entry(await signed()));
    expect(transactions.list("local")).toEqual([
      expect.objectContaining({
        hash,
        state: "pending",
        summary: "ERC20.transfer",
        resendable: false,
      }),
    ]);
    expect(node.sent).toEqual([]);
    expect(onChange).toHaveBeenCalled();
  });

  it("keeps tracking after a restart during submission, and never makes the first send", async () => {
    const first = await start();
    const { hash } = await first.transactions.add(entry(await signed()));
    // The background stops before or during its send. The node may or may
    // not have the bytes.

    const { transactions } = await start();
    time += 60_000;
    await transactions.track();
    expect(node.sent).toEqual([]);
    expect(only(transactions)).toMatchObject({ state: "pending" });

    // The send had reached the node, and the transaction committed.
    node.receipts.set(hash, "return");
    await transactions.track();
    expect(only(transactions)).toMatchObject({ state: "succeeded" });
  });

  it("sends an excluded transaction again with backoff until it commits", async () => {
    const { transactions } = await start();
    const { hash } = await transactions.add(entry(await signed()));
    node.statuses.set(hash, "retry");

    // Each resend waits 2, 4, 8, then 15 s after the send before it.
    const sendsAt: number[] = [];
    const start0 = time;
    for (let second = 0; second <= 45; second++) {
      time = start0 + second * 1_000;
      const before = node.sent.length;
      await transactions.track();
      if (node.sent.length > before) sendsAt.push(second);
    }
    expect(sendsAt).toEqual([2, 6, 14, 29, 44]);

    node.receipts.set(hash, "return");
    await transactions.track();
    expect(only(transactions)).toMatchObject({ state: "succeeded" });
    time += 60_000;
    await transactions.track();
    expect(node.sent).toHaveLength(5); // A final record is never sent again.
  });

  it("ends records whose network was reset or removed when tracking resumes", async () => {
    const { transactions } = await start();
    await transactions.add(entry(await signed()));
    await transactions.add(entry(await signed(), "gone"));
    // The network changed while the background was stopped.
    selected = { id: "local", networkHash: "11111111111111111111111111111111" };
    networkList = [selected];
    await transactions.track();
    expect(only(transactions)).toMatchObject({ state: "unknown" });
    expect(transactions.list("gone")[0]).toMatchObject({ state: "unknown" });
  });

  it("checks the session just before a user resend", async () => {
    const { transactions } = await start();
    const { hash } = await transactions.add(entry(await signed()));
    node.statuses.set(hash, "dropped");
    await transactions.track();
    let calls = 0;
    // The session ends during the writes, after the first check passed.
    await expect(
      transactions.resend(only(transactions)!, () => {
        if (++calls > 1) throw new Error("locked");
      }),
    ).rejects.toThrow("locked");
    expect(node.sent).toEqual([]);
  });

  it("never sends a record that ends while a check runs", async () => {
    const { transactions } = await start();
    const id = await transactions.add(entry(await signed()));
    node.statuses.set(id.hash, "retry");
    time += 60_000;
    // The site's submission removes the record while the check waits.
    node.onStatus = () => void transactions.sendFailed(id, "notSubmitted");
    await transactions.track();
    expect(node.sent).toEqual([]);
  });

  it("marks a transaction expired only well past its expiry", async () => {
    const { transactions } = await start();
    const { hash } = await transactions.add(entry(await signed(20n)));
    node.statuses.set(hash, "retry");
    time += 60_000;

    node.tip = 21n; // Past the expiry: no more sends, but no verdict yet.
    await transactions.track();
    expect(only(transactions)).toMatchObject({ state: "pending" });
    expect(node.sent).toEqual([]);

    node.tip = 21n + EXPIRY_MARGIN;
    await transactions.track();
    expect(only(transactions)).toMatchObject({
      state: "expired",
      note: expect.stringContaining("no record that it committed"),
    });
  });

  it("waits for the receipt of a committed transaction, even past its expiry", async () => {
    const { transactions } = await start();
    const { hash } = await transactions.add(entry(await signed(20n)));
    node.statuses.set(hash, "committed");
    node.tip = 21n + EXPIRY_MARGIN - 1n;
    await transactions.track();
    expect(only(transactions)).toMatchObject({ state: "pending" });

    node.receipts.set(hash, "abort");
    await transactions.track();
    expect(only(transactions)).toMatchObject({ state: "failed" });
  });

  it("gives up on a committed transaction whose receipt never comes", async () => {
    const { transactions } = await start();
    const { hash } = await transactions.add(entry(await signed(20n)));
    node.statuses.set(hash, "committed");
    node.tip = 21n + EXPIRY_MARGIN;
    await transactions.track();
    expect(only(transactions)).toMatchObject({
      state: "unknown",
      note: expect.stringContaining("committed"),
    });
  });

  it.each([
    [{ code: 3, source: "auth" }, "auth error, code 3"],
    [
      { code: 5, name: "nonceTooHigh", source: "executor" },
      "executor error nonceTooHigh, code 5",
    ],
  ])("names the error of a dropped transaction: %j", async (error, reason) => {
    const { transactions } = await start();
    node.schedulerError = error;
    const { hash } = await transactions.add(entry(await signed()));
    node.statuses.set(hash, "dropped");
    await transactions.track();
    expect(only(transactions)?.note).toContain(`(${reason})`);
  });

  it("explains a dropped transaction, and sends it again only when the user asks", async () => {
    const { transactions } = await start();
    const { hash } = await transactions.add(entry(await signed()));
    node.statuses.set(hash, "dropped");
    time += 60_000;
    await transactions.track();
    expect(node.sent).toHaveLength(0);
    expect(only(transactions)).toMatchObject({
      state: "pending",
      resendable: true,
      note: expect.stringContaining(
        "scheduler error insufficientNativeTokens, code 7",
      ),
    });

    const assertCurrent = vi.fn();
    await transactions.resend(only(transactions)!, assertCurrent);
    expect(assertCurrent).toHaveBeenCalled();
    expect(node.sent).toEqual([hash]);
    expect(only(transactions)).toMatchObject({ resendable: false, note: null });
  });

  it("does not offer or allow a resend after the transaction expires", async () => {
    const { transactions } = await start();
    const { hash } = await transactions.add(entry(await signed(20n)));
    node.statuses.set(hash, "dropped");
    await transactions.track();
    expect(only(transactions)).toMatchObject({ resendable: true });

    node.tip = 21n; // Past the expiry, before the verdict.
    await expect(transactions.resend(only(transactions)!)).rejects.toThrow(
      "expired",
    );
    expect(node.sent).toEqual([]);
    await transactions.track();
    expect(only(transactions)).toMatchObject({
      state: "pending",
      resendable: false,
    });
  });

  it("reports a resend that the node refuses", async () => {
    const { transactions } = await start();
    const { hash } = await transactions.add(entry(await signed()));
    node.statuses.set(hash, "dropped");
    await transactions.track();
    node.client.sendTransaction = async () => {
      throw nodeRejected();
    };
    await expect(
      transactions.resend(only(transactions)!),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("refused"),
    });
  });

  it("does not resend when the session ends while it connects", async () => {
    const { transactions } = await start();
    const { hash } = await transactions.add(entry(await signed()));
    node.statuses.set(hash, "dropped");
    await transactions.track();
    await expect(
      transactions.resend(only(transactions)!, () => {
        throw new Error("locked");
      }),
    ).rejects.toThrow("locked");
    expect(node.sent).toEqual([]);
  });

  it("refuses to resend a transaction that was not dropped, or is on another network", async () => {
    const { transactions } = await start();
    const { hash } = await transactions.add(entry(await signed()));
    await expect(
      transactions.resend(only(transactions)!),
    ).rejects.toMatchObject({
      code: "invalidInput",
    });
    node.statuses.set(hash, "dropped");
    await transactions.track();
    selected = { id: "other", networkHash: HASH };
    await expect(transactions.resend(only(transactions)!)).rejects.toThrow(
      "network",
    );
  });

  it("removes the record when the SDK refuses the send before dispatch", async () => {
    const { transactions } = await start();
    // A real client for an endpoint that does not list sendTransaction: its
    // own check refuses the send, so the bytes never leave the wallet.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: string }) => {
        const { id, method } = JSON.parse(init.body) as {
          id: number;
          method: string;
        };
        const result =
          method === "getVersionInfo"
            ? {
                wireFormat: "14.7.0",
                supportedMethods: ["getNetworkInfo", "getVersionInfo"],
                implementation: "0.48.0",
                commitHash: "78e09ba6d3cc29cf0b6ab711f190469dfcc8c207",
                releaseVersion: "0.1.38",
                bundleManifestDigest:
                  "sha256:3e2c5608d6a84b0da2079ea32da1a4ec2962d9835d9ae808340e9e74af10df66",
              }
            : { networkHash: HASH };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
          headers: { "content-type": "application/json" },
        });
      }),
    );
    try {
      const client = await createThruputClient({
        cluster: defineCluster({
          rpcUrl: "https://rpc.example/",
          capabilities: [],
        }),
      });
      const failure = await transactions
        .broadcast(client, entry(await signed()))
        .catch((error: unknown) => error);
      expect(sendOutcome(failure)).toBe("notSubmitted");
      expect(transactions.list("local")).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the record while another broadcast of the same bytes runs", async () => {
    const { transactions } = await start();
    const bytes = await signed();
    // The second broadcast waits in its send until the first has ended.
    let release!: () => void;
    const send = node.client.sendTransaction;
    node.client.sendTransaction = async (request) => {
      await new Promise<void>((resolve) => (release = resolve));
      return send(request);
    };
    const first = transactions
      .broadcast(
        node.client as unknown as CoreThruputClient,
        entry(bytes),
        () => {
          throw new Error("The page closed");
        },
      )
      .catch((error: unknown) => error);
    const second = transactions.broadcast(
      node.client as unknown as CoreThruputClient,
      entry(bytes),
    );
    expect(await first).toMatchObject({ message: "The page closed" });
    // The second broadcast still sends these bytes: their record stays.
    expect(transactions.list("local")).toHaveLength(1);
    await vi.waitFor(() => expect(release).toBeDefined());
    release();
    await second;
    expect(node.sent).toHaveLength(1);
    expect(transactions.list("local")).toHaveLength(1);
  });

  describe("two broadcasts of the same bytes", () => {
    /** Two broadcasts whose sends wait until the test lets them go. */
    async function twoBroadcasts(
      first: { beforeSend?: () => void; send: "ok" | "notSubmitted" },
      second: { beforeSend?: () => void; send: "ok" | "notSubmitted" },
    ) {
      const { transactions } = await start();
      const bytes = await signed();
      const hash = hashTransaction(
        deserializeSignedTransaction(fromHex0x(bytes)).tx,
      );
      const gates: (() => void)[] = [];
      const plans = [first.send, second.send];
      const send = node.client.sendTransaction;
      let calls = 0;
      node.client.sendTransaction = async (request) => {
        const plan = plans[calls++]!;
        await new Promise<void>((resolve) => gates.push(resolve));
        if (plan === "notSubmitted") throw notDispatched(hash);
        return send(request);
      };
      const client = node.client as unknown as CoreThruputClient;
      const run = (beforeSend?: () => void) =>
        transactions.broadcast(client, entry(bytes), beforeSend).then(
          () => "sent",
          () => "failed",
        );
      return {
        transactions,
        gates,
        a: run(first.beforeSend),
        b: run(second.beforeSend),
      };
    }

    it("keeps the record when one send reached the network and the other did not", async () => {
      const { transactions, gates, a, b } = await twoBroadcasts(
        { send: "notSubmitted" },
        { send: "ok" },
      );
      await vi.waitFor(() => expect(gates).toHaveLength(2));
      gates[1]!(); // The second one sends first.
      expect(await b).toBe("sent");
      gates[0]!();
      expect(await a).toBe("failed");
      expect(transactions.list("local")).toHaveLength(1);
    });

    it("forgets the record when neither sent the bytes", async () => {
      const { transactions, gates, a, b } = await twoBroadcasts(
        { send: "notSubmitted" },
        {
          beforeSend: () => {
            throw new Error("The page closed");
          },
          send: "ok",
        },
      );
      await vi.waitFor(() => expect(gates).toHaveLength(1));
      gates[0]!();
      expect([await a, await b]).toEqual(["failed", "failed"]);
      expect(transactions.list("local")).toEqual([]);
    });
  });

  it("forgets bytes that never left the wallet", async () => {
    const { transactions } = await start();
    const id = await transactions.add(entry(await signed()));
    await transactions.sendFailed(id, "notSubmitted");
    expect(transactions.list("local")).toEqual([]);
  });

  it("keeps tracking a refused transaction, because the site may send it", async () => {
    const { transactions } = await start();
    const id = await transactions.add(entry(await signed()));
    const { hash } = id;
    await transactions.sendFailed(id, "refused");
    expect(only(transactions)).toMatchObject({
      state: "pending",
      note: expect.stringContaining("refused"),
    });
    node.receipts.set(hash, "return");
    await transactions.track();
    expect(only(transactions)).toMatchObject({ state: "succeeded" });
  });

  it("tracks the same transaction independently on two local nodes", async () => {
    const { transactions } = await start();
    const other = { id: "other", networkHash: HASH };
    networkList.push(other);
    const bytes = await signed();
    const { hash } = await transactions.add(entry(bytes));
    const otherId = await transactions.add(entry(bytes, other.id));
    node.receipts.set(hash, "return");
    await transactions.track();
    expect(only(transactions)?.state).toBe("succeeded");
    expect(transactions.list(other.id)[0]?.state).toBe("pending");
    selected = other;
    await expect(transactions.stop(only(transactions)!)).rejects.toThrow(
      "network",
    );
    await transactions.stop(otherId);
    expect(transactions.list(other.id)[0]?.state).toBe("unknown");
    expect(only(transactions)?.state).toBe("succeeded");
  });

  it("keeps the record of a transaction signed twice to the same bytes", async () => {
    const { transactions } = await start();
    const bytes = await signed();
    const { hash } = await transactions.add(entry(bytes));
    node.receipts.set(hash, "return");
    await transactions.track();
    await transactions.add(entry(bytes));
    expect(transactions.list("local")).toEqual([
      expect.objectContaining({ hash, state: "succeeded" }),
    ]);
  });

  it("checks only the selected network, and ends records after a reset or removal", async () => {
    const { transactions } = await start();
    const { hash } = await transactions.add(entry(await signed()));
    selected = { id: "local", networkHash: "11111111111111111111111111111111" };
    networkList = [selected];
    node.statuses.set(hash, "retry");
    time += 60_000;
    await transactions.track();
    expect(node.sent).toHaveLength(0);

    await transactions.endNetwork();
    expect(only(transactions)).toMatchObject({
      state: "unknown",
      note: expect.stringContaining("reset"),
    });

    const { hash: other } = await transactions.add(
      entry(await signed(), "removed"),
    );
    await transactions.endNetwork();
    expect(transactions.list("removed")[0]).toMatchObject({
      hash: other,
      state: "unknown",
    });
  });

  it("stops tracking when the user asks", async () => {
    const { transactions } = await start();
    await transactions.add(entry(await signed()));
    await transactions.stop(only(transactions)!);
    expect(only(transactions)).toMatchObject({
      state: "unknown",
      note: expect.stringContaining("stopped"),
    });
  });

  it("keeps one alarm while transactions wait, and clears it after", async () => {
    const { transactions } = await start();
    const { hash } = await transactions.add(entry(await signed()));
    await transactions.track();
    await vi.waitFor(async () =>
      expect(await fakeBrowser.alarms.get(TRANSACTIONS_ALARM)).toBeDefined(),
    );
    const alarm = await fakeBrowser.alarms.get(TRANSACTIONS_ALARM);
    await transactions.track();
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Not created again, so its period does not restart.
    expect(await fakeBrowser.alarms.get(TRANSACTIONS_ALARM)).toEqual(alarm);

    node.receipts.set(hash, "return");
    await transactions.track();
    await vi.waitFor(async () =>
      expect(await fakeBrowser.alarms.get(TRANSACTIONS_ALARM)).toBeUndefined(),
    );
  });

  it("does not wake the background for other networks", async () => {
    const { transactions, schedule } = await start();
    networkList = [selected, { id: "elsewhere", networkHash: HASH }];
    await transactions.add(entry(await signed(), "elsewhere"));
    await transactions.track();
    // A check reads only the selected network. Selecting another network
    // starts a new check there.
    expect(await fakeBrowser.alarms.get(TRANSACTIONS_ALARM)).toBeUndefined();
    expect(schedule).not.toHaveBeenCalled();
  });

  it("limits pending records per network and in size", async () => {
    const { transactions } = await start();
    for (let i = 0; i < MAX_PENDING; i++)
      await transactions.add(entry(await signed()));
    await expect(transactions.add(entry(await signed()))).rejects.toMatchObject(
      {
        code: "forbidden",
      },
    );
    // Another network still has room.
    await transactions.add(entry(await signed(), "other"));
    expect(() => transactions.assertRoom("third", MAX_PENDING_CHARS)).toThrow(
      "too large",
    );
  });

  it("keeps the newest finished records, and clears them on request", async () => {
    const { transactions } = await start();
    for (let round = 0; round < 8; round++) {
      for (let i = 0; i < MAX_PENDING; i++) {
        time += 1;
        node.receipts.set(
          (await transactions.add(entry(await signed()))).hash,
          "return",
        );
      }
      await transactions.track();
    }
    expect(transactions.list("local")).toHaveLength(MAX_FINISHED);

    const { hash: waiting } = await transactions.add(entry(await signed()));
    // Another account's records stay.
    await transactions.clearFinished("local", "another");
    expect(transactions.list("local")).toHaveLength(MAX_FINISHED + 1);
    await transactions.clearFinished("local", toBase58(account.address));
    expect(transactions.list("local").map((record) => record.hash)).toEqual([
      waiting,
    ]);
  });

  it.each([
    ["base58", undefined, toBase58(NATIVE_TOKEN_ADDRESS)],
    [
      "a Z StrKey in Stellar mode",
      addressToStrkey,
      addressToStrkey(NATIVE_TOKEN_ADDRESS),
    ],
  ] as const)(
    "says whose storage deposit is missing, as %s",
    async (_name, showAddress, shown) => {
      const { transactions } = await start(showAddress ? { showAddress } : {});
      const { hash } = await transactions.add(entry(await signed()));
      node.statuses.set(hash, "retry");
      node.recentFailure = {
        attemptBlockHeight: 9n,
        cause: {
          kind: "dbConflict",
          conflict: {
            address: NATIVE_TOKEN_ADDRESS,
            code: "insufficientFunds",
            key: new Uint8Array(),
          },
        },
      };
      await transactions.track();
      expect(only(transactions)).toMatchObject({
        state: "pending",
        note: expect.stringContaining(
          `${shown} lacks the native tokens for a storage deposit`,
        ),
      });
    },
  );
});
