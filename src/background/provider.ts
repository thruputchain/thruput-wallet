import {
  MAX_WALLET_ACCOUNTS,
  parseProviderRequest,
  WalletProviderError,
  type ProviderRequest,
  type WalletAccount as WireAccount,
  type WalletCapabilities,
  type WalletSession,
} from "@thruputchain/client/provider";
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
import type { WalletAccount } from "@/shared/messages";
import { MAX_BATCH_CALLS } from "@/shared/provider";
import type { AccountsModule } from "./accounts";
import type { ApprovalsModule } from "./approvals";
import type { ConnectionsModule } from "./connections";
import type { NetworksModule } from "./networks";
import type { SessionModule } from "./session";
import type { Store } from "./store";

/** A document that has used the wallet, so that it gets session changes. */
interface KnownDocument {
  documentId: string;
  tabId: number;
  origin: string;
  /** The last session sent to it, as JSON. */
  lastSession: string | null;
}

/** Signing arrives with GH-723. Until then, batches are not offered. */
const SIGNING_SUPPORTED = false;

/** Documents are kept in `storage.session`, at most this many. */
const MAX_DOCUMENTS = 256;

export interface ProviderOptions {
  store: Store;
  session: SessionModule;
  accounts: AccountsModule;
  networks: NetworksModule;
  connections: ConnectionsModule;
  approvals: ApprovalsModule;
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
  ready: loaded = () => Promise.resolve(),
  sendChange = (tabId, message) =>
    browser.tabs.sendMessage(tabId, message, { frameId: 0 }),
  changeTimeoutMs = CHANGE_TIMEOUT_MS,
}: ProviderOptions) {
  const documents = store.item<KnownDocument[]>("session", "documents", []);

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
        const { account, networkHash: requested } = request.params;
        if (requested !== (await networkHash()))
          throw new WalletProviderError(4901, "Wrong network");
        if (
          !connectedAccounts(origin).some((entry) => entry.address === account)
        )
          throw new WalletProviderError(
            4100,
            "This account is not connected to this site",
          );
        // Batches need signing, which comes in a later version.
        const capabilities: WalletCapabilities = {
          account,
          networkHash: requested,
          atomicBatch: SIGNING_SUPPORTED ? { maxCalls: MAX_BATCH_CALLS } : null,
        };
        return capabilities;
      }

      case "signTransaction":
      case "submitTransaction":
        throw new WalletProviderError(
          4200,
          "This wallet version cannot sign transactions yet",
        );
    }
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

function toErrorData(error: unknown): ProviderErrorData {
  const { code, message } = toProviderError(error);
  return { code, message };
}
