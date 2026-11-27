import {
  assertTransactionSuccess,
  hashFromBase58,
  isThruputError,
  type TransactionReceipt,
  hashSignedTransaction,
  sendTransaction,
  toBase58,
  type CoreThruputClient,
} from "@thruputchain/client";
import { parseSignedTransactionHex } from "@thruputchain/client/provider";
import { browser } from "wxt/browser";
import { WalletError } from "@/shared/errors";
import type { TransactionState, WalletTransaction } from "@/shared/messages";
import type { NetworksModule } from "./networks";
import type { Store } from "./store";

export const TRANSACTIONS_ALARM = "transactions";
/** At most this many transactions wait for an outcome at once. */
export const MAX_PENDING = 32;
/** The newest finished records that the wallet keeps on each network. */
export const MAX_FINISHED = 100;
/** How often the background checks pending transactions while it runs. */
const CHECK_INTERVAL_MS = 3_000;
/** Seconds to wait before each resend: 2, 4, 8, then every 15. */
const BACKOFF_S = [2, 4, 8, 15];

/**
 * A transaction that the wallet broadcast. It is saved before the broadcast,
 * so that the wallet never loses track of signed bytes that may be on the
 * network.
 */
interface TransactionRecord {
  hash: string;
  networkId: string;
  networkHash: string;
  account: string;
  origin: string;
  summary: string;
  /** The signed bytes as hex, kept until the record is final. */
  signedTransaction: string | null;
  /** The last block that can include the transaction, a decimal string. */
  expiryHeight: string;
  createdAt: number;
  state: TransactionState;
  note: string | null;
  /** Sends so far, for the backoff. */
  sends: number;
  /** When the wallet may send the bytes again, in milliseconds. */
  nextSendAt: number;
  /** Whether the last status was `dropped`. Only the user resends those. */
  dropped: boolean;
}

export interface NewTransaction {
  networkId: string;
  networkHash: string;
  account: string;
  origin: string;
  summary: string;
  signedTransaction: string;
}

export interface TransactionsOptions {
  store: Store;
  networks: NetworksModule;
  /** Called after records change, so that open pages refresh. */
  onChange?: () => void;
  now?: () => number;
  /** Schedule the next check. Tests replace this. */
  schedule?: (check: () => void, ms: number) => void;
}

const NOTES = {
  dropped:
    "The network dropped this transaction. Its compute limit may be larger than the account's free balance. Add funds, then send it again.",
  expired: "The transaction expired without committing. It can never commit.",
  refused: "The network refused this transaction.",
  reset: "The network was reset or removed, so the wallet cannot know.",
};

/**
 * Transaction records. This module owns the `transactions` key in
 * `storage.local`.
 *
 * The wallet checks each pending record until it is final. When the node
 * excludes a transaction (`retry`) or does not know it, the wallet sends the
 * same signed bytes again with backoff. A transaction commits at most once,
 * so this cannot run it twice. The wallet never signs a replacement.
 */
export function createTransactions({
  store,
  networks,
  onChange = () => {},
  now = Date.now,
  schedule = (check, ms) => void setTimeout(check, ms),
}: TransactionsOptions) {
  const item = store.item<TransactionRecord[]>("local", "transactions", []);
  let checking: Promise<void> | null = null;
  let scheduled = false;

  const pending = () =>
    item.get().filter((record) => record.state === "pending");

  /** Keep every pending record and the newest finished ones per network. */
  function prune(records: TransactionRecord[]): TransactionRecord[] {
    const kept = new Map<string, number>();
    return records
      .slice()
      .sort((a, b) => b.createdAt - a.createdAt)
      .filter((record) => {
        if (record.state === "pending") return true;
        const count = kept.get(record.networkId) ?? 0;
        kept.set(record.networkId, count + 1);
        return count < MAX_FINISHED;
      });
  }

  async function change(
    edit: (records: TransactionRecord[]) => TransactionRecord[],
  ) {
    await item.update((draft) => prune(edit(draft)));
    onChange();
  }

  function patch(hash: string, fields: Partial<TransactionRecord>) {
    return change((records) =>
      records.map((record) =>
        record.hash === hash && record.state === "pending"
          ? { ...record, ...fields }
          : record,
      ),
    );
  }

  /** End a record. A final record does not keep its signed bytes. */
  const finish = (hash: string, state: TransactionState, note: string | null) =>
    patch(hash, { state, note, signedTransaction: null, dropped: false });

  async function send(client: CoreThruputClient, record: TransactionRecord) {
    await patch(record.hash, {
      sends: record.sends + 1,
      nextSendAt: now() + backoff(record.sends + 1),
    });
    // A failed resend changes nothing: the next check reads the status again.
    await sendTransaction(
      client,
      parseSignedTransactionHex(record.signedTransaction),
    ).catch(() => undefined);
  }

  /** Check one pending record, and move it on if it can. */
  async function checkRecord(
    client: CoreThruputClient,
    tip: bigint,
    record: TransactionRecord,
  ) {
    const transactionHash = hashFromBase58(record.hash);
    // The tip is read before the receipt, so a missing receipt after expiry
    // is final.
    const receipt = await client.getTransactionReceipt({ transactionHash });
    if (receipt) return finish(record.hash, outcomeOf(receipt), null);
    if (tip > BigInt(record.expiryHeight))
      return finish(record.hash, "expired", NOTES.expired);
    const status = await client.getTransactionStatus({ transactionHash });
    const kind = "status" in status ? status.status : "other";
    if (kind === "dropped") {
      if (!record.dropped)
        await patch(record.hash, { dropped: true, note: NOTES.dropped });
      return;
    }
    if (record.dropped || record.note)
      await patch(record.hash, { dropped: false, note: null });
    // The node holds excluded transactions without including them again, and
    // forgets ones it never received. Send the same bytes.
    if ((kind === "retry" || kind === "unknown") && now() >= record.nextSendAt)
      await send(client, record);
  }

  /** Check every pending record on the selected network once. */
  async function checkAll() {
    const network = networks.selected();
    const records = pending().filter(
      (record) =>
        record.networkId === network.id &&
        record.networkHash === network.networkHash,
    );
    if (records.length === 0) return;
    let client: CoreThruputClient;
    try {
      client = await networks.client();
    } catch {
      return; // The network is unreachable or changed. Try again later.
    }
    const current = networks.selected();
    if (
      current.id !== network.id ||
      current.networkHash !== network.networkHash
    )
      return;
    let tip: bigint;
    try {
      tip = (await client.getChainTip()).blockHeight;
    } catch {
      return;
    }
    for (const record of records) {
      // A failed check leaves the record as it is, for the next check.
      await checkRecord(client, tip, record).catch(() => undefined);
    }
  }

  /** Check now, then keep checking while anything is pending. */
  function track(): Promise<void> {
    checking ??= checkAll().finally(() => {
      checking = null;
      void keepTracking();
    });
    return checking;
  }

  async function keepTracking() {
    if (pending().length === 0) {
      await browser.alarms.clear(TRANSACTIONS_ALARM);
      return;
    }
    // The alarm wakes a stopped background; the timer checks more often
    // while it runs.
    await browser.alarms.create(TRANSACTIONS_ALARM, { periodInMinutes: 0.5 });
    if (scheduled) return;
    scheduled = true;
    schedule(() => {
      scheduled = false;
      void track();
    }, CHECK_INTERVAL_MS);
  }

  return {
    /**
     * Save a record before the first broadcast. The bytes then reach the
     * network even if the background stops before it sends them.
     */
    async add(entry: NewTransaction): Promise<string> {
      if (pending().length >= MAX_PENDING)
        throw new WalletError(
          "forbidden",
          "Too many transactions wait for an outcome. Try again later.",
        );
      const signed = parseSignedTransactionHex(entry.signedTransaction);
      const record: TransactionRecord = {
        ...entry,
        hash: toBase58(hashSignedTransaction(signed)),
        expiryHeight: signed.tx.uniquifier.block_expiry_height.toString(),
        createdAt: now(),
        state: "pending",
        note: null,
        sends: 1,
        // Checks wait before they send these bytes, so the first send is
        // the caller's.
        nextSendAt: now() + backoff(1),
        dropped: false,
      };
      await change((records) => [
        ...records.filter((existing) => existing.hash !== record.hash),
        record,
      ]);
      return record.hash;
    },

    track,

    /** Record that the first send failed, from what the SDK knows. */
    async sendFailed(
      hash: string,
      outcome: "notSubmitted" | "refused" | "unknown",
    ) {
      if (outcome === "notSubmitted")
        // The bytes never left the wallet, and the caller said so. Forget
        // them, so that a check never sends them.
        await change((records) =>
          records.filter((record) => record.hash !== hash),
        );
      else if (outcome === "refused")
        await finish(hash, "failed", NOTES.refused);
    },

    /** Remove a record that was never sent, because the request ended. */
    remove: (hash: string) =>
      change((records) => records.filter((record) => record.hash !== hash)),

    /** Records on a network, newest first. */
    list(networkId: string): WalletTransaction[] {
      return item
        .get()
        .filter((record) => record.networkId === networkId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((record) => ({
          hash: record.hash,
          networkId: record.networkId,
          account: record.account,
          origin: record.origin,
          summary: record.summary,
          state: record.state,
          note: record.note,
          resendable: record.state === "pending" && record.dropped,
          createdAt: record.createdAt,
        }));
    },

    /** Send a dropped transaction's bytes again, after the user adds funds. */
    async resend(hash: string) {
      const record = pending().find((entry) => entry.hash === hash);
      if (!record?.dropped || record.signedTransaction === null)
        throw new WalletError(
          "invalidInput",
          "This transaction cannot be sent again",
        );
      const network = networks.selected();
      if (
        record.networkId !== network.id ||
        record.networkHash !== network.networkHash
      )
        throw new WalletError(
          "invalidInput",
          "Switch to the transaction's network first",
        );
      const client = await networks.client();
      await patch(hash, { dropped: false, note: null });
      await send(client, { ...record, sends: 0 });
      void track();
    },

    /** Remove finished records on a network. */
    clearFinished: (networkId: string) =>
      change((records) =>
        records.filter(
          (record) =>
            record.networkId !== networkId || record.state === "pending",
        ),
      ),

    /**
     * After a network reset or removal, the wallet cannot learn the outcome
     * of transactions sent to the old network.
     */
    async endNetwork(networkId: string) {
      const network = networks.list().find((entry) => entry.id === networkId);
      const stale = pending().filter(
        (record) =>
          record.networkId === networkId &&
          record.networkHash !== network?.networkHash,
      );
      for (const record of stale)
        await finish(record.hash, "unknown", NOTES.reset);
    },

    handleAlarm(name: string) {
      if (name === TRANSACTIONS_ALARM) void track();
    },
  };
}

export type TransactionsModule = ReturnType<typeof createTransactions>;

/** A receipt's final state. A value this client does not know is `unknown`. */
function outcomeOf(receipt: TransactionReceipt): TransactionState {
  try {
    assertTransactionSuccess(receipt);
    return "succeeded";
  } catch (error) {
    return isThruputError(error, "transactionFailed") ? "failed" : "unknown";
  }
}

function backoff(sends: number): number {
  return BACKOFF_S[Math.min(sends, BACKOFF_S.length) - 1]! * 1_000;
}
