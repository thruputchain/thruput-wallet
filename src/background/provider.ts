import { sha256 } from "@noble/hashes/sha2.js";
import {
  addressFromBase58,
  Ed25519Signer,
  fromHex0x,
  hashFromBase58,
  hashSignedTransaction,
  isThruputError,
  networkHash as toNetworkHash,
  sendTransaction,
  toBase58,
  toHex0x,
  type CoreThruputClient,
  type Transaction,
} from "@thruputchain/client";
import {
  assertWalletTransaction,
  MAX_DEFAULT_WALLET_CALLS,
  MAX_WALLET_ACCOUNTS,
  parseProviderRequest,
  parseSignedTransactionHex,
  parseTransactionHex,
  verifySignTransactionResult,
  WalletProviderError,
  type ProviderRequest,
  type SignTransactionResult,
  type WalletAccount as WireAccount,
  type WalletCapabilities,
  type WalletSession,
} from "@thruputchain/client/provider";
import {
  serializeSignedTransaction,
  signTransaction,
} from "@thruputchain/client/transaction";
import { browser, type Browser } from "wxt/browser";
import {
  CHANGE_MESSAGE,
  isBridgeId,
  PORT_NAME,
  type ChangeMessage,
  type PortReply,
  type PortRequest,
  type ProviderErrorData,
} from "@/shared/bridge";
import { WalletError } from "@/shared/errors";
import type { TransactionSummary, WalletAccount } from "@/shared/messages";
import type { AccountsModule } from "./accounts";
import type { ApprovalsModule } from "./approvals";
import type { ConnectionsModule } from "./connections";
import type { NetworksModule } from "./networks";
import { summaryOf, type PreviewsModule } from "./previews";
import type { SessionModule } from "./session";
import {
  signedDigest,
  type SignedApprovalsModule,
  type SignedScope,
} from "./signatures";
import type { Store } from "./store";
import type { TransactionsModule } from "./transactions";

/** A document that has used the wallet, so that it gets session changes. */
interface KnownDocument {
  documentId: string;
  tabId: number;
  origin: string;
  /** The last session sent to it, as JSON. */
  lastSession: string | null;
}

/** Documents are kept in `storage.session`, at most this many. */
const MAX_DOCUMENTS = 256;

/** A slow balance read must not hold up the approval window. */
const BALANCE_TIMEOUT_MS = 5_000;

export interface ProviderOptions {
  store: Store;
  session: SessionModule;
  accounts: AccountsModule;
  networks: NetworksModule;
  connections: ConnectionsModule;
  approvals: ApprovalsModule;
  signatures: SignedApprovalsModule;
  previews: PreviewsModule;
  transactions: TransactionsModule;
  /** Resolves when storage has loaded. Ports can connect before that. */
  ready?: () => Promise<void>;
  /** Send a session change to a tab. Tests replace this. */
  sendChange?: (tabId: number, message: ChangeMessage) => Promise<unknown>;
  /** How long to wait for a tab to take a change. */
  changeTimeoutMs?: number;
  /** How long to wait for the balance that the approval window shows. */
  balanceTimeoutMs?: number;
}

/** A frozen or slow tab must not hold up changes for every other site. */
const CHANGE_TIMEOUT_MS = 2_000;

/**
 * The wallet side of the provider contract 2.0.0. This module owns the
 * `documents` key in `storage.session`.
 *
 * The origin comes from the port's sender, never from the page. Only frame 0
 * of HTTP(S) documents can connect.
 */
export function createProvider({
  store,
  session,
  accounts,
  networks,
  connections,
  approvals,
  signatures,
  previews,
  transactions,
  ready: loaded = () => Promise.resolve(),
  sendChange = (tabId, message) =>
    browser.tabs.sendMessage(tabId, message, { frameId: 0 }),
  changeTimeoutMs = CHANGE_TIMEOUT_MS,
  balanceTimeoutMs = BALANCE_TIMEOUT_MS,
}: ProviderOptions) {
  const documents = store.item<KnownDocument[]>("session", "documents", []);
  /** Sites whose sign request is building its preview. */
  const previewing = new Set<string>();

  /** The network hash for sessions. Learns the first Futurenet hash. */
  async function networkHash(): Promise<string> {
    let hash = networks.selected().networkHash;
    if (hash === null) {
      try {
        await networks.client();
      } catch (error) {
        throw toProviderError(error);
      }
      hash = networks.selected().networkHash;
    }
    if (hash === null)
      throw new WalletProviderError(4900, "The network is not available");
    return hash;
  }

  /** The visible accounts that a site may see, in the order the user chose. */
  function connectedAccounts(origin: string): WalletAccount[] {
    if (!session.isUnlocked()) return [];
    const allowed = connections.accounts(networks.selected().id, origin);
    const visible = new Map(
      accounts
        .list()
        .filter((account) => !account.hidden)
        .map((account) => [account.address, account]),
    );
    return allowed
      .map((address) => visible.get(address))
      .filter((account) => account !== undefined)
      .slice(0, MAX_WALLET_ACCOUNTS);
  }

  /** Whether a site may still use an account on a network. */
  function mayUse(origin: string, networkId: string, address: string) {
    return (
      networkId === networks.selected().id &&
      connectedAccounts(origin).some((entry) => entry.address === address)
    );
  }

  /**
   * Check that a request names the current network and an account connected
   * to the site, and return its scope.
   */
  async function scopeOf(
    origin: string,
    params: { account: string; networkHash: string },
  ): Promise<{ account: WalletAccount; scope: SignedScope }> {
    if (params.networkHash !== (await networkHash()))
      throw new WalletProviderError(4901, "Wrong network");
    const account = connectedAccounts(origin).find(
      (entry) => entry.address === params.account,
    );
    if (!account)
      throw new WalletProviderError(
        4100,
        "This account is not connected to this site",
      );
    return {
      account,
      scope: {
        origin,
        networkId: networks.selected().id,
        networkHash: params.networkHash,
        account: account.address,
      },
    };
  }

  /**
   * Throw unless the session is still the one from `started`, and the site
   * may still use the account on the network.
   */
  function assertAllowed(started: number, scope: SignedScope) {
    try {
      session.assertEpoch(started);
    } catch (error) {
      throw toProviderError(error);
    }
    if (!mayUse(scope.origin, scope.networkId, scope.account))
      throw new WalletProviderError(4100, "The site's session changed");
  }

  /**
   * End sign requests and signed approvals that a session change made
   * invalid: a lock, a disconnect, an account change or a network change.
   */
  async function endStale() {
    approvals.endWhere(
      "The site's session changed",
      (view) =>
        view.kind === "sign" &&
        !mayUse(view.origin, view.networkId, view.account),
    );
    const { networkHash: current } = networks.selected();
    await signatures.retire(
      (approval) =>
        approval.networkHash !== current ||
        !mayUse(approval.origin, approval.networkId, approval.account),
    );
  }

  async function sessionFor(origin: string): Promise<WalletSession> {
    return {
      networkHash: await networkHash(),
      accounts: connectedAccounts(origin).map(toWire),
    };
  }

  // Publications, and session reads that record what a page has seen, run
  // one at a time, so that a page never gets an older session after a newer.
  let publications: Promise<unknown> = Promise.resolve();
  function inOrder<R>(task: () => Promise<R>): Promise<R> {
    const run = publications.then(task);
    publications = run.catch(() => undefined);
    return run;
  }

  /** Deliver a change. True if delivered, false if the page is gone. */
  async function deliver(
    document: KnownDocument,
    next: WalletSession,
  ): Promise<boolean | "timeout"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), changeTimeoutMs);
    });
    try {
      const result = await Promise.race([
        sendChange(document.tabId, {
          type: CHANGE_MESSAGE,
          documentId: document.documentId,
          session: next,
        }).then(
          (reply) => reply === true,
          () => false,
        ),
        timeout,
      ]);
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Send each known document its session if it changed. Waits until each
   * content script has passed the change to its page.
   */
  function publish(): Promise<void> {
    return inOrder(async () => {
      try {
        await endStale();
      } catch (error) {
        // Submission checks the scope again, so a stale approval stays unusable.
        console.error("Could not retire old approvals", error);
      }
      const known = documents.get();
      if (known.length === 0) return;
      let hash: string;
      try {
        hash = await networkHash();
      } catch {
        return; // Without a network identity there is no valid session.
      }
      const stale = new Set<string>();
      const sent = new Map<string, string>();
      await Promise.all(
        known.map(async (document) => {
          const next: WalletSession = {
            networkHash: hash,
            accounts: connectedAccounts(document.origin).map(toWire),
          };
          const json = JSON.stringify(next);
          if (json === document.lastSession) return;
          const delivered = await deliver(document, next);
          if (delivered === true) sent.set(document.documentId, json);
          // A slow tab keeps its entry, and gets the change next time.
          else if (delivered === false) stale.add(document.documentId);
        }),
      );
      if (stale.size === 0 && sent.size === 0) return;
      await documents.update((draft) =>
        draft
          .filter((document) => !stale.has(document.documentId))
          .map((document) => ({
            ...document,
            lastSession: sent.get(document.documentId) ?? document.lastSession,
          })),
      );
    });
  }

  /**
   * Register a document, keeping the session it last saw if it was known: a
   * port also reconnects after the background idles.
   */
  async function remember(document: Omit<KnownDocument, "lastSession">) {
    await documents.update((draft) => {
      const known = draft.find(
        (entry) => entry.documentId === document.documentId,
      );
      const others = draft.filter((entry) => entry !== known);
      return [
        ...others,
        { ...document, lastSession: known?.lastSession ?? null },
      ].slice(-MAX_DOCUMENTS);
    });
  }

  /** Record the session a document has just seen in a reply. */
  async function markSeen(documentId: string, seen: WalletSession) {
    await documents.update((draft) =>
      draft.map((entry) =>
        entry.documentId === documentId
          ? { ...entry, lastSession: JSON.stringify(seen) }
          : entry,
      ),
    );
  }

  async function handle(
    request: ProviderRequest,
    origin: string,
    documentId: string,
    isOpen: () => boolean,
  ): Promise<unknown> {
    switch (request.method) {
      case "getSession":
        return inOrder(async () => {
          const current = await sessionFor(origin);
          await markSeen(documentId, current);
          return current;
        });

      case "connect": {
        const network = networks.selected();
        const chosen = await approvals.requestConnect({
          origin,
          documentId,
          networkId: network.id,
        });
        if (!session.isUnlocked())
          throw new WalletProviderError(4100, "The wallet locked");
        if (networks.selected().id !== network.id)
          throw new WalletProviderError(4901, "The network changed");
        // From here on, a lock or a network change fails the request.
        const started = session.epoch();
        const list = accounts.list();
        const addresses = [...new Set(chosen)].map((id) => {
          const account = list.find((entry) => entry.id === id);
          if (!account || account.hidden)
            throw new WalletProviderError(4100, "Unknown account");
          return account.address;
        });
        if (addresses.length === 0 || addresses.length > MAX_WALLET_ACCOUNTS)
          throw new WalletProviderError(-32602, "Choose at least one account");
        await connections.grant(network.id, origin, addresses);
        // The change reaches every page of this site before the reply.
        await publish();
        if (started !== session.epoch())
          throw new WalletProviderError(
            session.isUnlocked() ? 4901 : 4100,
            session.isUnlocked() ? "The network changed" : "The wallet locked",
          );
        return sessionFor(origin);
      }

      case "disconnect":
        await revoke(origin);
        return null;

      case "getCapabilities": {
        const { scope } = await scopeOf(origin, request.params);
        const capabilities: WalletCapabilities = {
          account: scope.account,
          networkHash: scope.networkHash,
          atomicBatch: { maxCalls: MAX_DEFAULT_WALLET_CALLS },
        };
        return capabilities;
      }

      case "signTransaction":
        return signRequest(origin, documentId, request.params, isOpen);

      case "submitTransaction":
        return submit(origin, request.params, isOpen);
    }
  }

  /** Show the transaction to the user, and sign it if they approve. */
  async function signRequest(
    origin: string,
    documentId: string,
    params: { account: string; networkHash: string; transaction: string },
    isOpen: () => boolean,
  ): Promise<SignTransactionResult> {
    // A lock, an unlock or a network change starts a new epoch. Signing
    // stops if any of them happens before it ends.
    const started = session.epoch();
    const { account, scope } = await scopeOf(origin, params);
    // The parser enforces the size limit that leaves room for the signature.
    const transaction = parseTransactionHex(params.transaction);
    assertWalletTransaction(transaction, toWire(account));
    // Before the preview, which reads the chain. One preview at a time for
    // each site, so that a site cannot make the wallet read for requests
    // that it will refuse.
    approvals.assertCanRequest(origin);
    if (previewing.has(origin))
      throw new WalletProviderError(
        -32002,
        "This site already has a request waiting in the wallet",
      );
    previewing.add(origin);
    let summary: TransactionSummary;
    try {
      summary = await summarize(transaction, params.transaction, account);
    } finally {
      previewing.delete(origin);
    }
    // The page, the session or the site's access can change at each wait.
    const checkpoint = () => {
      if (!isOpen()) throw new WalletProviderError(4900, "The page closed");
      assertAllowed(started, scope);
    };
    checkpoint();
    await approvals.requestSign({
      origin,
      documentId,
      networkId: scope.networkId,
      account: account.address,
      transaction: summary,
    });
    checkpoint();
    const result = await sign(account, transaction, params);
    // Before the write, so that an approval never outlives a lock that
    // cleared the others.
    checkpoint();
    await signatures.add(scope, result, summaryOf(summary.preview));
    try {
      checkpoint();
    } catch (error) {
      // The site will not get the signature, so nothing may submit it.
      const digest = signedDigest(result.signedTransaction);
      await signatures
        .retire((approval) => approval.digest === digest)
        .catch(() => undefined);
      throw error;
    }
    return result;
  }

  async function sign(
    account: WalletAccount,
    transaction: Transaction,
    params: { networkHash: string; transaction: string },
  ): Promise<SignTransactionResult> {
    const seed = await accounts.seedFor(account.id);
    let signed;
    try {
      signed = await signTransaction(
        transaction,
        [{ signer: Ed25519Signer.fromSeed(seed), publicKeyId: 0n }],
        toNetworkHash(hashFromBase58(params.networkHash)),
      );
    } finally {
      seed.fill(0);
    }
    // Check the result as an app would, so that a wallet bug can never hand
    // out a signature that differs from what the user approved.
    return verifySignTransactionResult(
      {
        signedTransaction: toHex0x(serializeSignedTransaction(signed)),
        hash: toBase58(hashSignedTransaction(signed)),
      },
      params.transaction,
      toWire(account),
      params.networkHash,
    );
  }

  /** What the approval window shows about a transaction. */
  async function summarize(
    transaction: Transaction,
    hex: string,
    account: WalletAccount,
  ): Promise<TransactionSummary> {
    const [balance, preview] = await Promise.all([
      freeBalance(account.address),
      previews.describe(transaction),
    ]);
    return {
      // The transaction hash is the SHA-256 of its unsigned bytes.
      hash: toBase58(sha256(fromHex0x(hex))),
      computeLimit: transaction.invocation.gas_limit.toString(),
      freeBalance: balance,
      expiryHeight: transaction.uniquifier.block_expiry_height.toString(),
      preview,
    };
  }

  /**
   * The account's free native balance in base units, or null if unknown. The
   * time limit covers the whole lookup, including the network connection.
   */
  async function freeBalance(address: string): Promise<string | null> {
    const signal = AbortSignal.timeout(balanceTimeoutMs);
    const read = async () => {
      const client = await networks.client();
      const { rawBalance } = await client.getBalance(
        { address: addressFromBase58(address) },
        { signal },
      );
      return rawBalance.toString();
    };
    const timeout = new Promise<null>((resolve) =>
      signal.addEventListener("abort", () => resolve(null), { once: true }),
    );
    return Promise.race([read().catch(() => null), timeout]);
  }

  /** Broadcast signed bytes that the user approved for this site, once. */
  async function submit(
    origin: string,
    params: { account: string; networkHash: string; signedTransaction: string },
    isOpen: () => boolean,
  ): Promise<{ hash: string }> {
    const started = session.epoch();
    const { scope } = await scopeOf(origin, params);
    // Before the approval is used, so that a full queue does not waste it.
    try {
      transactions.assertRoom(scope.networkId, params.signedTransaction.length);
    } catch (error) {
      throw new WalletProviderError(
        -32002,
        error instanceof Error ? error.message : "The wallet is busy",
      );
    }
    const approval = await signatures.take(scope, params.signedTransaction);
    if (!approval)
      throw new WalletProviderError(
        4100,
        "The wallet has no unused approval for this transaction",
      );
    // A lock, a network change, a disconnect or a closed page during a wait
    // ends the approval, even after it was taken.
    const checkpoint = () => {
      if (!isOpen()) throw new WalletProviderError(4900, "The page closed");
      assertAllowed(started, scope);
    };
    let client: CoreThruputClient;
    try {
      client = await networks.client();
    } catch (error) {
      throw submissionError(error);
    }
    checkpoint();
    // Save before the broadcast, so that the wallet never loses track of it.
    let saved: { hash: string; created: boolean };
    try {
      saved = await transactions.add({
        networkId: scope.networkId,
        networkHash: scope.networkHash,
        account: scope.account,
        origin,
        summary: approval.summary,
        signedTransaction: params.signedTransaction,
      });
    } catch {
      throw new WalletProviderError(
        -32603,
        "The wallet could not save the transaction, so it did not send it. Sign it again.",
      );
    }
    // Only this submission's own record may be removed: an earlier
    // submission of the same bytes may have sent them.
    const { hash, created } = saved;
    try {
      checkpoint();
    } catch (error) {
      if (created) await transactions.remove(hash).catch(() => undefined);
      throw error;
    }
    try {
      await sendTransaction(
        client,
        parseSignedTransactionHex(params.signedTransaction),
      );
    } catch (error) {
      const outcome = sendOutcome(error);
      if (outcome === "refused" || (outcome === "notSubmitted" && created))
        await transactions.sendFailed(hash, outcome).catch(() => undefined);
      throw submissionError(error);
    } finally {
      void transactions.track();
    }
    return { hash: approval.hash };
  }

  /** End a site's permission on every network, and its waiting requests. */
  async function revoke(origin: string) {
    approvals.endAll("The site disconnected", origin);
    for (const network of networks.list())
      await connections.revoke(network.id, origin);
    await publish();
  }

  function onConnect(port: Browser.runtime.Port) {
    if (port.name !== PORT_NAME) return;
    const origin = trustedOrigin(port.sender);
    const tabId = port.sender?.tab?.id;
    if (origin === null || tabId === undefined) {
      port.disconnect();
      return;
    }
    let documentId: string | undefined;
    let closed = false;
    // Listeners attach now, so that no early message is lost; work waits
    // for storage, then for this document's registration.
    let ready = loaded();

    port.onMessage.addListener((message: PortRequest) => {
      if (message?.type === "hello") {
        if (documentId !== undefined || !isBridgeId(message.documentId)) {
          port.disconnect();
          return;
        }
        documentId = message.documentId;
        const registered = { documentId, tabId, origin };
        ready = ready.then(() => remember(registered));
        // A page back from the back-forward cache may have missed changes.
        // Publication sends it the current session if it differs.
        if (message.restored === true)
          void ready.then(() => publish()).catch(() => undefined);
        return;
      }
      if (message?.type !== "request" || !isBridgeId(message.id)) return;
      if (documentId === undefined) {
        port.disconnect();
        return;
      }
      const { id } = message;
      const document = documentId;
      void ready
        .then(() => {
          // The page went away while this request waited for storage.
          if (closed) throw new WalletProviderError(4900, "The page closed");
          return handle(
            parseProviderRequest(message.request),
            origin,
            document,
            () => !closed,
          );
        })
        .then(
          (result) => reply(port, { id, result }),
          (error: unknown) => reply(port, { id, error: toErrorData(error) }),
        );
    });

    // A closed port ends the document's approvals. The document stays in the
    // registry: the port also closes when the page enters the back-forward
    // cache or the background idles. Publication drops documents that are
    // really gone.
    port.onDisconnect.addListener(() => {
      closed = true;
      if (documentId !== undefined) approvals.endDocument(documentId);
    });
  }

  return {
    onConnect,
    publish,
    revoke,
    /** Sites connected on the selected network, for settings. */
    list: () => connections.list(networks.selected().id),
  };
}

export type ProviderModule = ReturnType<typeof createProvider>;

/**
 * The origin of a top-level HTTP(S) document, from the browser's sender
 * record. Null for frames, opaque origins and other schemes.
 */
export function trustedOrigin(
  sender: Browser.runtime.MessageSender | undefined,
): string | null {
  if (!sender || sender.frameId !== 0 || !sender.url) return null;
  let url: URL;
  try {
    url = new URL(sender.url);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  // Chrome also reports `origin`; it must agree with the URL.
  if (sender.origin !== undefined && sender.origin !== url.origin) return null;
  return url.origin;
}

function toWire(account: WalletAccount): WireAccount {
  return { address: account.address, publicKey: account.publicKey, nonce: "0" };
}

function reply(port: Browser.runtime.Port, message: PortReply) {
  try {
    port.postMessage(message);
  } catch {
    // The document went away; its request ended with it.
  }
}

function toProviderError(error: unknown): WalletProviderError {
  if (error instanceof WalletProviderError) return error;
  if (error instanceof WalletError) {
    switch (error.code) {
      case "locked":
      case "stale":
        return new WalletProviderError(4100, error.message);
      case "networkChanged":
        return new WalletProviderError(4901, error.message);
      case "unavailable":
        return new WalletProviderError(4900, error.message);
      case "invalidInput":
        return new WalletProviderError(-32602, error.message);
      default:
        return new WalletProviderError(-32603, "The wallet failed");
    }
  }
  return new WalletProviderError(-32603, "The wallet failed");
}

/**
 * The error for a failed submission. Only a refusal from the node proves that
 * the transaction was not accepted; any other failure after the send started
 * may still have reached the network.
 */
export function submissionError(error: unknown): WalletProviderError {
  if (error instanceof WalletProviderError || error instanceof WalletError)
    return toProviderError(error);
  switch (sendOutcome(error)) {
    case "refused":
      return new WalletProviderError(
        -32603,
        `The network refused the transaction: ${(error as Error).message.slice(0, 256)}`,
      );
    case "notSubmitted":
      return new WalletProviderError(
        -32603,
        "The wallet did not send the transaction",
      );
    case "unknown":
      return new WalletProviderError(
        -32603,
        "The wallet could not confirm the submission. Check the transaction hash before you try again.",
      );
  }
}

/**
 * What a failed send means, from the facts the SDK attaches. Only a refusal
 * from the node or a failure before dispatch proves that the transaction did
 * not reach the network.
 */
function sendOutcome(error: unknown): "refused" | "notSubmitted" | "unknown" {
  if (!isThruputError(error)) return "unknown";
  if (error.transaction?.reason === "nodeRejected") return "refused";
  if (error.transaction?.outcome === "notSubmitted") return "notSubmitted";
  return "unknown";
}

function toErrorData(error: unknown): ProviderErrorData {
  const { code, message } = toProviderError(error);
  return { code, message };
}
