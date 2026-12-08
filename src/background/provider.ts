import {
  addressFromBase58,
  fromHex0x,
  hashFromBase58,
  networkHash as toNetworkHash,
  type CoreThruputClient,
} from "@thruputchain/client";
import {
  assertWalletTransaction,
  MAX_DEFAULT_WALLET_CALLS,
  MAX_WALLET_ACCOUNTS,
  parseProviderRequest,
  parseTransactionHex,
  WalletProviderError,
  type ProviderRequest,
  type SignOperationResult,
  type SignTransactionResult,
  type WalletCapabilities,
  type WalletSession,
} from "@thruputchain/client/provider";
import { browser, type Browser } from "wxt/browser";
import {
  CHANGE_MESSAGE,
  isBridgeId,
  MAX_PENDING_REQUESTS,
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
import { signFor, signOperationFor, toWire } from "./signing";
import type { SessionModule } from "./session";
import {
  signedDigest,
  type SignedApprovalsModule,
  type SignedScope,
} from "./signatures";
import type { Store } from "./store";
import {
  sendFailureMessage,
  TransactionNotSaved,
  type TransactionsModule,
} from "./transactions";

/** A document that has used the wallet, so that it gets session changes. */
interface KnownDocument {
  documentId: string;
  tabId: number;
  origin: string;
  /** The last session sent to it, as JSON. */
  lastSession: string | null;
}

/**
 * The furthest expiry that a site can ask for, in blocks after the tip:
 * about an hour at 2 seconds a block. The site keeps a signed transaction or
 * operation, and can use it until it expires.
 */
export const MAX_EXPIRY_BLOCKS = 1_800n;

/**
 * Refuse a transaction that the user cannot review in full: one that the
 * preview cannot read, one with calls or grants that it does not show, or
 * an expiry that the wallet cannot check or that is too far away.
 */
function assertReviewable(summary: TransactionSummary) {
  const { preview, blocksLeft } = summary;
  // The wallet signs only for an account whose root the chain runs as the
  // native DefaultWallet, so a request that it can read is an execute or a
  // deploy. An unread one could hide anything: a slow node, or a network
  // with another default wallet.
  if (preview.action === "unknown")
    throw new WalletProviderError(
      -32603,
      "The wallet could not read this transaction. Try again. Networks whose accounts do not run the native DefaultWallet are not supported.",
    );
  if (preview.omitted > 0 || preview.omittedGrants > 0)
    throw new WalletProviderError(
      -32602,
      `The wallet shows at most ${MAX_DEFAULT_WALLET_CALLS} calls and their grants. Split the transaction.`,
    );
  if (preview.incompleteCalls > 0)
    throw new WalletProviderError(
      -32602,
      "A call has more or longer arguments than the wallet can show in full",
    );
  if (preview.truncated)
    throw new WalletProviderError(
      -32602,
      "The wallet cannot show this transaction in full",
    );
  assertExpiry(blocksLeft, "transaction");
}

/**
 * Refuse an expiry that the wallet could not check, that has passed, or that
 * is more than {@link MAX_EXPIRY_BLOCKS} ahead: the site keeps what the user
 * signs, and can use it until then.
 */
function assertExpiry(
  blocksLeft: string | null,
  what: "transaction" | "operation",
) {
  if (blocksLeft === null)
    throw new WalletProviderError(
      -32603,
      "The wallet could not read the network. Try again.",
    );
  if (BigInt(blocksLeft) <= 0n)
    throw new WalletProviderError(-32602, `The ${what} has expired`);
  if (BigInt(blocksLeft) > MAX_EXPIRY_BLOCKS)
    throw new WalletProviderError(
      -32602,
      `The ${what} must expire within ${MAX_EXPIRY_BLOCKS} blocks`,
    );
}

/** Documents are kept in `storage.session`, at most this many. */
const MAX_DOCUMENTS = 256;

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

  /**
   * A site's session as a key: the selected network and the accounts that it
   * sees. Signed approvals and sign requests keep the key from when the site
   * asked, so that any change to its session ends them.
   */
  function siteSession(origin: string): string {
    return JSON.stringify([
      networks.selected().id,
      connectedAccounts(origin).map((account) => account.address),
    ]);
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
        session: siteSession(origin),
      },
    };
  }

  /**
   * Throw unless the wallet's epoch is still the one from `started`, and the
   * site's session has not changed since it asked.
   */
  function assertAllowed(started: number, scope: SignedScope) {
    try {
      session.assertEpoch(started);
    } catch (error) {
      throw toProviderError(error);
    }
    if (siteSession(scope.origin) !== scope.session)
      throw new WalletProviderError(4100, "The site's session changed");
  }

  /**
   * End the sign requests and signed approvals of every site whose session
   * changed since it asked: a lock, a connect or disconnect, an account
   * change, or a network change. The provider contract allows no approval to
   * survive a changed session.
   */
  async function endStale() {
    approvals.endWhere(
      "The site's session changed",
      (view, asked) =>
        (view.kind === "sign" || view.kind === "operation") &&
        asked !== siteSession(view.origin),
    );
    const { networkHash: current } = networks.selected();
    await signatures.retire(
      (approval) =>
        approval.networkHash !== current ||
        approval.session !== siteSession(approval.origin),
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

  /**
   * Deliver a change. True if delivered, false if the page is gone, and
   * "timeout" if the tab did not answer in time. A connect or disconnect
   * reply waits for delivery, so a frozen tab that times out can get its
   * reply before the change: a known limit, so that one tab cannot hold up
   * every site.
   */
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
   * Retire stale approvals at once, then send each known document its session
   * if it changed. Waits until each content script has passed the change to
   * its page.
   */
  function publish(): Promise<void> {
    // Not behind earlier deliveries: a slow tab can hold them for seconds,
    // and a change that is undone meanwhile, such as hiding an account and
    // showing it again, would leave nothing stale to see. The retirement
    // joins the store's write queue now, ahead of the write that undoes it.
    const retired = endStale().catch((error: unknown) =>
      console.error("Could not retire old approvals", error),
    );
    return inOrder(async () => {
      await retired;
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
      // A tab's top frame shows one document at a time, so one site that
      // reloads cannot push the other sites' documents out of the list.
      const others = draft.filter(
        (entry) => entry !== known && entry.tabId !== document.tabId,
      );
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

      case "signOperation":
        return signOperation(origin, documentId, request.params, isOpen);
    }
  }

  /**
   * Show a `SignedOp` operation, typed from the verifying contract's
   * on-chain spec, and sign it if the user approves. The site keeps the
   * signature, so the wallet keeps no approval and broadcasts nothing.
   */
  async function signOperation(
    origin: string,
    documentId: string,
    params: {
      account: string;
      networkHash: string;
      verifyingContract: string;
      blockExpiryHeight: string;
      nonce: string;
      body: string;
    },
    isOpen: () => boolean,
  ): Promise<SignOperationResult> {
    const started = session.epoch();
    const { account, scope } = await scopeOf(origin, params);
    // The parser checked each field's form, so these conversions hold.
    const expiry = BigInt(params.blockExpiryHeight);
    approvals.assertCanRequest(origin);
    if (previewing.has(origin))
      throw new WalletProviderError(
        -32002,
        "This site already has a request waiting in the wallet",
      );
    previewing.add(origin);
    let described: Awaited<ReturnType<PreviewsModule["summarizeOperation"]>>;
    try {
      described = await previews
        .summarizeOperation({
          network: toNetworkHash(hashFromBase58(params.networkHash)),
          verifyingContract: addressFromBase58(params.verifyingContract),
          blockExpiryHeight: expiry,
          nonce: BigInt(params.nonce),
          body: fromHex0x(params.body),
        })
        .catch((error: unknown) => {
          throw toProviderError(error);
        });
    } finally {
      previewing.delete(origin);
    }
    const checkpoint = () => {
      if (!isOpen()) throw new WalletProviderError(4900, "The page closed");
      assertAllowed(started, scope);
    };
    // First, so that a change during the preview reports as a change.
    checkpoint();
    const { summary, preimage, truncated } = described;
    if (truncated)
      throw new WalletProviderError(
        -32602,
        "The wallet cannot show this request in full",
      );
    assertExpiry(summary.blocksLeft, "operation");
    await approvals.requestOperation({
      origin,
      documentId,
      session: scope.session,
      networkId: scope.networkId,
      account: account.address,
      operation: summary,
    });
    // The user can take a while: the operation may expire meanwhile.
    const tip = await chainTip();
    checkpoint();
    if (tip >= expiry)
      throw new WalletProviderError(
        -32602,
        "The operation expired while it waited",
      );
    const result = await signOperationFor(accounts, account, preimage);
    checkpoint();
    return result;
  }

  /** The chain tip's height, as a provider error if the node does not answer. */
  async function chainTip(): Promise<bigint> {
    try {
      return (await (await networks.client()).getChainTip()).blockHeight;
    } catch {
      throw new WalletProviderError(
        -32603,
        "The wallet could not read the network. Try again.",
      );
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
      summary = await previews.summarize(
        transaction,
        params.transaction,
        account.address,
      );
    } finally {
      previewing.delete(origin);
    }
    // The page, the session or the site's access can change at each wait.
    const checkpoint = () => {
      if (!isOpen()) throw new WalletProviderError(4900, "The page closed");
      assertAllowed(started, scope);
    };
    // First, so that a change during the preview reports as a change.
    checkpoint();
    assertReviewable(summary);
    await approvals.requestSign({
      origin,
      documentId,
      session: scope.session,
      networkId: scope.networkId,
      account: account.address,
      transaction: summary,
    });
    // The user can take a while: the transaction may expire meanwhile.
    const tip = await chainTip();
    checkpoint();
    if (tip >= transaction.uniquifier.block_expiry_height)
      throw new WalletProviderError(
        -32602,
        "The transaction expired while it waited",
      );
    const result = await signFor(
      accounts,
      account,
      transaction,
      params.transaction,
      params.networkHash,
    );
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
    // The record is saved before the broadcast, so that the wallet never
    // loses track of it. A session change before the send stops it.
    try {
      await transactions.broadcast(
        client,
        {
          networkId: scope.networkId,
          networkHash: scope.networkHash,
          account: scope.account,
          origin,
          summary: approval.summary,
          signedTransaction: params.signedTransaction,
        },
        checkpoint,
      );
    } catch (error) {
      if (error instanceof WalletProviderError) throw error;
      throw submissionError(error);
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
    // The bridge limits this too; the background does not rely on it.
    let pending = 0;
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
      if (pending >= MAX_PENDING_REQUESTS) {
        reply(port, {
          id,
          error: { code: -32002, message: "Too many pending wallet requests" },
        });
        return;
      }
      pending++;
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
        )
        .finally(() => pending--);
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
      // The message can name the RPC URL, which can hold a credential. It
      // stays in the wallet.
      case "unavailable":
        return new WalletProviderError(
          4900,
          "The wallet could not reach the network",
        );
      case "invalidInput":
        return new WalletProviderError(-32602, error.message);
      default:
        return new WalletProviderError(-32603, "The wallet failed");
    }
  }
  return new WalletProviderError(-32603, "The wallet failed");
}

/** The error for a failed submission, for the site. */
export function submissionError(error: unknown): WalletProviderError {
  if (error instanceof WalletProviderError || error instanceof WalletError)
    return toProviderError(error);
  if (error instanceof TransactionNotSaved)
    return new WalletProviderError(-32603, `${error.message}. Sign it again.`);
  return new WalletProviderError(-32603, sendFailureMessage(error));
}

/** The longest error message that the provider contract allows. */
const MAX_ERROR_MESSAGE = 1024;

function toErrorData(error: unknown): ProviderErrorData {
  const { code, message } = toProviderError(error);
  // A longer message would fail the page's parser, and lose its code.
  return { code, message: message.slice(0, MAX_ERROR_MESSAGE) };
}
