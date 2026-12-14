import {
  assertTransactionSuccess,
  hashFromBase58,
  hashTransaction,
  isThruputError,
  isUnsupportedRpcValue,
  sendTransaction,
  toBase58,
  type ContractAddress,
  type CoreThruputClient,
  type RpcSchedulerError,
  type RpcTransactionStatus,
  type TransactionReceipt,
} from "@thruputchain/client";
import { parseSignedTransactionHex } from "@thruputchain/client/provider";
import { browser } from "wxt/browser";
import { WalletError } from "@/shared/errors";
import type { TransactionState, WalletTransaction } from "@/shared/messages";
import type { NetworksModule } from "./networks";
import type { Store } from "./store";

export const TRANSACTIONS_ALARM = "transactions";
/** At most this many transactions wait for an outcome on each network. */
export const MAX_PENDING = 16;
/**
 * The signed bytes of pending transactions take at most this many hex
 * characters in all, so that records stay well inside the storage quota.
 */
export const MAX_PENDING_CHARS = 4 * 1024 * 1024;
/** The newest finished records that the wallet keeps on each network. */
export const MAX_FINISHED = 100;
/**
 * Blocks past the expiry before the wallet decides that a transaction did
 * not commit. The node's receipt index can lag behind its chain tip.
 */
export const EXPIRY_MARGIN = 20n;
/** How often the background checks pending transactions while it runs. */
const CHECK_INTERVAL_MS = 3_000;
/** Seconds to wait before each resend: 2, 4, 8, then every 15. */
const BACKOFF_S = [2, 4, 8, 15];

/**
 * A transaction that a site or the wallet broadcast. It is saved before the
 * broadcast, so that the wallet never loses track of signed bytes that may
 * be on the network.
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
  /** Resends so far, for the backoff. */
  resends: number;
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

// The SDK hash excludes the network. Two independent local nodes can even
// share a network hash, so include both the configured endpoint and its pin.
type RecordId = Pick<TransactionRecord, "networkId" | "networkHash" | "hash">;

function recordKey({ networkId, networkHash, hash }: RecordId) {
  return `${networkId}:${networkHash}:${hash}`;
}

function decode(entry: NewTransaction) {
  const signed = parseSignedTransactionHex(entry.signedTransaction);
  const hash = toBase58(hashTransaction(signed.tx));
  return {
    signed,
    id: { networkId: entry.networkId, networkHash: entry.networkHash, hash },
  };
}

export interface TransactionsOptions {
  store: Store;
  networks: NetworksModule;
  /** Called when a record appears, ends, or changes its note. */
  onChange?: () => void;
  now?: () => number;
  /** Schedule the next check. Tests replace this. */
  schedule?: (check: () => void, ms: number) => void;
  /**
   * An address in notes, as the user sees it. Base58 by default. A pending
   * record's note follows a Stellar mode change at its next check.
   */
  showAddress?: (address: ContractAddress) => string;
}

const NOTES = {
  dropped: (reason: string) =>
    `The network dropped this transaction (${reason}). If the account's free balance does not cover the compute limit, add funds, then send it again.`,
  expired: "The transaction expired. The node has no record that it committed.",
  refused: "The network refused this transaction when the wallet sent it.",
  committed:
    "The node reports that the transaction committed, but it has no receipt for it.",
  reset: "The network was reset or removed, so the wallet cannot know.",
  stopped: "You stopped tracking this transaction.",
};

/**
 * Transaction records. This module owns the `transactions` key in
 * `storage.local`.
 *
 * The wallet checks each pending record on the selected network until it is
 * final. It sends bytes again only when the node reports `retry`: the node
 * has them, but a block excluded them and it will not include them by
 * itself. A transaction commits at most once, so this cannot run it twice.
 * The wallet never makes a first broadcast here, and never signs a
 * replacement.
 */
export function createTransactions({
  store,
  networks,
  onChange = () => {},
  now = Date.now,
  schedule = (check, ms) => void setTimeout(check, ms),
  showAddress = toBase58,
}: TransactionsOptions) {
  const item = store.item<TransactionRecord[]>("local", "transactions", []);
  let checking: Promise<void> | null = null;
  let scheduled = false;

  const pending = (networkId?: string) =>
    item
      .get()
      .filter(
        (record) =>
          record.state === "pending" &&
          (networkId === undefined || record.networkId === networkId),
      );

  function assertSelected(id: RecordId) {
    const network = networks.selected();
    if (network.id !== id.networkId || network.networkHash !== id.networkHash)
      throw new WalletError(
        "invalidInput",
        "Switch to the transaction's network first",
      );
  }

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

  /** Change a pending record in the store queue, from its latest value. */
  async function patch(
    id: RecordId,
    change: (record: TransactionRecord) => Partial<TransactionRecord>,
    notify = true,
  ) {
    await item.update((draft) =>
      prune(
        draft.map((record) =>
          record.state === "pending" && recordKey(record) === recordKey(id)
            ? { ...record, ...change(record) }
            : record,
        ),
      ),
    );
    if (notify) onChange();
  }

  /** End a record. A final record does not keep its signed bytes. */
  const finish = (id: RecordId, state: TransactionState, note: string | null) =>
    patch(id, () => ({
      state,
      note,
      signedTransaction: null,
      dropped: false,
    }));

  /**
   * Send a pending record's bytes again. It reads the record when it runs,
   * so a record that ended or was removed meanwhile is never sent.
   */
  async function resendBytes(
    client: CoreThruputClient,
    id: RecordId,
    beforeSend: () => void = () => {},
  ) {
    let bytes: string | null = null;
    await patch(
      id,
      (record) => {
        bytes = record.signedTransaction;
        return {
          resends: record.resends + 1,
          // The wait before the next resend, after this one.
          nextSendAt: now() + backoff(record.resends + 2),
        };
      },
      false,
    );
    if (bytes === null) return;
    beforeSend();
    assertSelected(id);
    // A failed resend changes nothing: the next check reads the status again.
    // The caller decides whether to report the error.
    return sendTransaction(client, parseSignedTransactionHex(bytes)).then(
      () => undefined,
      (error: unknown) => error,
    );
  }

  /** Check one pending record, and move it on if it can. */
  async function checkRecord(
    client: CoreThruputClient,
    tip: bigint,
    record: TransactionRecord,
  ) {
    const transactionHash = hashFromBase58(record.hash);
    const receipt = await client.getTransactionReceipt({ transactionHash });
    if (receipt) return finish(record, outcomeOf(receipt), null);
    const status = await client.getTransactionStatus({ transactionHash });
    const kind = "status" in status ? status.status : "other";
    // A committed transaction gets a receipt soon. Wait for it, but not
    // forever.
    if (kind === "committed") {
      if (tip > BigInt(record.expiryHeight) + EXPIRY_MARGIN)
        return finish(record, "unknown", NOTES.committed);
      return;
    }
    if (tip > BigInt(record.expiryHeight) + EXPIRY_MARGIN)
      return finish(record, "expired", NOTES.expired);
    if (tip >= BigInt(record.expiryHeight)) {
      // No more sends: no later block can include the bytes, so the user cannot resend them.
      if (record.dropped) await patch(record, () => ({ dropped: false }));
      return;
    }
    if (kind === "dropped" && "error" in status) {
      const note = NOTES.dropped(droppedReason(status.error));
      if (!record.dropped || record.note !== note)
        await patch(record, () => ({ dropped: true, note }));
      return;
    }
    // A missing storage deposit is the usual reason a block excludes a
    // transaction. Say whose deposit it is.
    const note =
      depositNote(status, showAddress) ?? (record.dropped ? null : record.note);
    if (record.dropped || note !== record.note)
      await patch(record, () => ({ dropped: false, note }));
    if (kind === "retry" && now() >= record.nextSendAt)
      await resendBytes(client, record);
  }

  /**
   * End pending records whose network was removed, or reset to a new
   * identity. The wallet cannot learn their outcome. Every check runs this,
   * so an interrupted cleanup finishes later.
   */
  async function endStale() {
    const networkList = networks.list();
    const stale = pending().filter((record) => {
      const network = networkList.find(
        (entry) => entry.id === record.networkId,
      );
      return (
        !network ||
        (network.networkHash !== null &&
          network.networkHash !== record.networkHash)
      );
    });
    for (const record of stale) await finish(record, "unknown", NOTES.reset);
  }

  /** Check every pending record on the selected network once. */
  async function checkAll() {
    await endStale();
    const network = networks.selected();
    const records = pending(network.id).filter(
      (record) => record.networkHash === network.networkHash,
    );
    if (records.length === 0) return;
    let client: CoreThruputClient;
    let tip: bigint;
    try {
      client = await networks.client();
      const current = networks.selected();
      if (
        current.id !== network.id ||
        current.networkHash !== network.networkHash
      )
        return;
      tip = (await client.getChainTip()).blockHeight;
    } catch {
      return; // The network is unreachable or changed. Try again later.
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
      keepTracking().catch((error: unknown) =>
        console.error("Could not schedule transaction checks", error),
      );
    });
    return checking;
  }

  /**
   * Keep checking while the selected network has pending records. A check
   * reads only that network; a network change starts a new check.
   */
  async function keepTracking() {
    if (pending(networks.selected().id).length === 0) {
      await browser.alarms.clear(TRANSACTIONS_ALARM);
      return;
    }
    // The alarm wakes a stopped background. Creating it again would restart
    // its period, so create it only when it is missing.
    if (!(await browser.alarms.get(TRANSACTIONS_ALARM)))
      await browser.alarms.create(TRANSACTIONS_ALARM, { periodInMinutes: 0.5 });
    // While the background runs, check more often. Only then: a timer keeps
    // the background awake.
    if (scheduled) return;
    scheduled = true;
    schedule(() => {
      scheduled = false;
      void track();
    }, CHECK_INTERVAL_MS);
  }

  /** Throw unless a network can take one more pending record of this size. */
  function assertRoom(networkId: string, chars: number) {
    if (pending(networkId).length >= MAX_PENDING)
      throw new WalletError(
        "forbidden",
        "Too many transactions wait for an outcome on this network",
      );
    const used = pending().reduce(
      (sum, record) => sum + (record.signedTransaction?.length ?? 0),
      0,
    );
    if (used + chars > MAX_PENDING_CHARS)
      throw new WalletError(
        "forbidden",
        "The transactions that wait for an outcome are too large",
      );
  }

  /**
   * Broadcasts in progress, by record: how many run, whether one
   * of them created the record, and whether any may have sent the bytes.
   */
  const sending = new Map<
    string,
    { active: number; created: boolean; reached: boolean }
  >();

  /** Save before broadcast. Checks never make the first send. */
  async function save(
    entry: NewTransaction,
    { signed, id }: ReturnType<typeof decode>,
  ) {
    const record: TransactionRecord = {
      ...entry,
      hash: id.hash,
      expiryHeight: signed.tx.uniquifier.block_expiry_height.toString(),
      createdAt: now(),
      state: "pending",
      note: null,
      resends: 0,
      nextSendAt: now() + backoff(1),
      dropped: false,
    };
    let created = false;
    await item.update((draft) => {
      // The same transaction signed twice has the same hash. Keep its
      // record: an earlier submission may have sent it.
      if (draft.some((existing) => recordKey(existing) === recordKey(id)))
        return draft;
      assertRoom(entry.networkId, entry.signedTransaction.length);
      created = true;
      return prune([...draft, record]);
    });
    if (created) onChange();
    return { ...id, created };
  }

  const api = {
    assertRoom,
    add: (entry: NewTransaction) => save(entry, decode(entry)),
    track,

    /**
     * Save a record, run `beforeSend`, then send the bytes: the first and only
     * broadcast that the wallet makes for them. If `beforeSend` throws, the
     * record is removed and nothing is sent. Throws `TransactionNotSaved`,
     * `beforeSend`'s error, or the SDK's send error.
     */
    async broadcast(
      client: CoreThruputClient,
      entry: NewTransaction,
      beforeSend: () => void = () => {},
    ): Promise<string> {
      // Count this broadcast before anything waits, so that a concurrent
      // broadcast of the same bytes always sees it.
      let decoded: ReturnType<typeof decode>;
      try {
        decoded = decode(entry);
      } catch (error) {
        throw new TransactionNotSaved(error);
      }
      const { id, signed } = decoded;
      const key = recordKey(id);
      const state = sending.get(key) ?? {
        active: 0,
        created: false,
        reached: false,
      };
      state.active++;
      sending.set(key, state);
      try {
        try {
          if ((await save(entry, decoded)).created) state.created = true;
        } catch (error) {
          throw new TransactionNotSaved(error);
        }
        beforeSend();
        try {
          await sendTransaction(client, signed);
        } catch (error) {
          const outcome = sendOutcome(error);
          // Only "not submitted" proves that these bytes did not leave.
          if (outcome !== "notSubmitted") state.reached = true;
          if (outcome === "refused")
            await api
              .sendFailed(id, outcome, entry.origin)
              .catch(() => undefined);
          throw error;
        } finally {
          void track();
        }
        state.reached = true;
        return id.hash;
      } finally {
        // The last broadcast of these bytes to end decides, from what all of
        // them did: a record that one of them created goes only if none of
        // them may have sent the bytes. An earlier record, from before these
        // broadcasts, always stays.
        if (--state.active === 0) {
          sending.delete(key);
          if (state.created && !state.reached)
            await api.sendFailed(id, "notSubmitted").catch(() => undefined);
        }
      }
    },

    /** Record that the first send failed, from what the SDK knows. */
    async sendFailed(
      id: RecordId,
      outcome: "notSubmitted" | "refused",
      origin = "",
    ) {
      if (outcome === "notSubmitted") {
        // The bytes never left the wallet, and the caller said so.
        await item.update((draft) =>
          draft.filter(
            (record) =>
              record.state !== "pending" || recordKey(record) !== recordKey(id),
          ),
        );
        onChange();
      }
      // The wallet's own sends: no one else holds the bytes, so a refusal
      // ends the record. Its outcome is unknown, not failed: no receipt shows
      // a failed execution. A site may send its bytes itself, so its record
      // stays until it has a receipt or expires.
      else if (origin === "wallet") await finish(id, "unknown", NOTES.refused);
      else await patch(id, () => ({ note: NOTES.refused }));
    },

    /** Records on a network, newest first. */
    list(networkId: string): WalletTransaction[] {
      return item
        .get()
        .filter((record) => record.networkId === networkId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((record) => ({
          hash: record.hash,
          networkId: record.networkId,
          networkHash: record.networkHash,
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
    async resend(id: RecordId, assertCurrent: () => void = () => {}) {
      assertSelected(id);
      const record = pending(id.networkId).find(
        (entry) => recordKey(entry) === recordKey(id),
      );
      if (!record?.dropped)
        throw new WalletError(
          "invalidInput",
          "This transaction cannot be sent again",
        );
      const client = await networks.client();
      let tip: bigint;
      try {
        tip = (await client.getChainTip()).blockHeight;
      } catch {
        throw new WalletError(
          "unavailable",
          "Could not reach the network. Try again.",
        );
      }
      // The expiry is the last block that can include the transaction.
      if (tip >= BigInt(record.expiryHeight))
        throw new WalletError(
          "invalidInput",
          "This transaction has expired, so it cannot be sent again",
        );
      assertCurrent();
      await patch(record, () => ({ dropped: false, note: null, resends: 0 }));
      // Check again just before the send: a lock can come during the writes.
      const error = await resendBytes(client, record, assertCurrent);
      void track();
      if (error !== undefined)
        throw new WalletError("unavailable", sendFailureMessage(error));
    },

    /** Stop tracking a pending transaction. Its outcome stays unknown. */
    async stop(id: RecordId) {
      assertSelected(id);
      await finish(id, "unknown", NOTES.stopped);
    },

    /** Remove an account's finished records on a network. */
    async clearFinished(networkId: string, account: string) {
      await item.update((draft) =>
        draft.filter(
          (record) =>
            record.networkId !== networkId ||
            record.account !== account ||
            record.state === "pending",
        ),
      );
      onChange();
    },

    /** After a network reset or removal, end the records on the old network. */
    endNetwork: () => endStale(),

    handleAlarm(name: string) {
      if (name === TRANSACTIONS_ALARM) void track();
    },
  };
  return api;
}

export type TransactionsModule = ReturnType<typeof createTransactions>;

/** The wallet could not save a record, so it did not send the transaction. */
export class TransactionNotSaved extends Error {
  override readonly name = "TransactionNotSaved";
  constructor(cause: unknown) {
    super(
      cause instanceof WalletError && cause.code === "forbidden"
        ? cause.message
        : "The wallet could not save the transaction, so it did not send it",
      { cause },
    );
  }
}

/**
 * What a failed send means, from the facts the SDK attaches. Only a refusal
 * from the node or a failure before dispatch proves that the transaction did
 * not reach the network.
 */
export function sendOutcome(
  error: unknown,
): "refused" | "notSubmitted" | "unknown" {
  if (!isThruputError(error)) return "unknown";
  if (error.transaction?.reason === "nodeRejected") return "refused";
  if (error.transaction?.outcome === "notSubmitted") return "notSubmitted";
  return "unknown";
}

/** A failed send, for the user. */
export function sendFailureMessage(error: unknown): string {
  if (error instanceof TransactionNotSaved) return error.message;
  switch (sendOutcome(error)) {
    case "refused":
      return `The network refused the transaction: ${(error as Error).message.slice(0, 256)}`;
    case "notSubmitted":
      return "The wallet did not send the transaction";
    case "unknown":
      return "The wallet could not confirm the submission. Check the transaction hash before you try again.";
  }
}

/**
 * A note when the node excluded a transaction because an address could not
 * pay a storage deposit, or null.
 */
function depositNote(
  status: RpcTransactionStatus,
  showAddress: (address: ContractAddress) => string,
): string | null {
  const failure =
    "status" in status && status.status === "recentFailure"
      ? status.cause
      : "recentFailure" in status
        ? status.recentFailure?.cause
        : undefined;
  if (
    !failure ||
    !("kind" in failure) ||
    failure.kind !== "dbConflict" ||
    failure.conflict.code !== "insufficientFunds"
  )
    return null;
  return `A block left this transaction out: ${showAddress(failure.conflict.address as ContractAddress)} lacks the native tokens for a storage deposit.`;
}

/**
 * Why the node dropped a transaction, in words: its source, its name when
 * the node gives one, and its code. Such as "scheduler error
 * insufficientNativeTokens, code 7".
 */
function droppedReason(error: RpcSchedulerError): string {
  if (isUnsupportedRpcValue(error)) return "an error this wallet does not know";
  const name =
    "name" in error && typeof error.name === "string" ? ` ${error.name}` : "";
  return `${error.source} error${name}, code ${error.code}`;
}

/** A receipt's final state. A value this client does not know is `unknown`. */
export function outcomeOf(receipt: TransactionReceipt): TransactionState {
  try {
    assertTransactionSuccess(receipt);
    return "succeeded";
  } catch (error) {
    return isThruputError(error, "transactionFailed") ? "failed" : "unknown";
  }
}

function backoff(resends: number): number {
  return BACKOFF_S[Math.min(resends, BACKOFF_S.length) - 1]! * 1_000;
}
