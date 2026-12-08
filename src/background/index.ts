import type { ContractAddress } from "@thruputchain/client";
import { browser } from "wxt/browser";
import { formatAddress } from "@/shared/addresses";
import { serializeError } from "@/shared/errors";
import {
  createWalletEvent,
  isUiRequest,
  type UiResponse,
} from "@/shared/messages";
import { createAccounts } from "./accounts";
import { createAirdrops } from "./airdrops";
import { createApprovals } from "./approvals";
import { createConnections } from "./connections";
import { createHandlers } from "./handlers";
import { createHistory } from "./history";
import { createNetworks } from "./networks";
import { createPreviews } from "./previews";
import { createProvider } from "./provider";
import { createRouter } from "./router";
import { createSends } from "./sends";
import { createSession } from "./session";
import { createSettings } from "./settings";
import { createSignedApprovals } from "./signatures";
import { createStore } from "./store";
import { createTokens } from "./tokens";
import { createTransactions } from "./transactions";

/**
 * Build the background modules and connect them to browser events.
 *
 * Event listeners are added synchronously, so a background that the browser
 * starts for an event receives that event. Each listener waits for `ready`,
 * which reads storage, before it does anything.
 */
export function startBackground() {
  // Open wallet pages read the new state after any change: one made by
  // another page, or by the background itself, such as auto-lock.
  const broadcast = () => {
    browser.runtime.sendMessage(createWalletEvent()).catch(() => {
      // No wallet page is open.
    });
  };
  const store = createStore();
  const settings = createSettings(store);
  const session = createSession({ store, settings });
  const accounts = createAccounts({ store, session });
  const networks = createNetworks({ store, session, onPinLearned: broadcast });
  const connections = createConnections({ store });
  const approvals = createApprovals();
  const signatures = createSignedApprovals({ store });
  // Addresses in text that the background writes follow Stellar mode.
  const showAddress = (address: ContractAddress) =>
    formatAddress(address, settings.get().stellarMode);
  const tokens = createTokens({ store, networks });
  const previews = createPreviews({
    networks,
    accounts,
    tracked: tokens,
    showAddress,
  });
  const airdrops = createAirdrops({ store, networks });
  const transactions = createTransactions({
    showAddress,
    store,
    networks,
    onChange: broadcast,
  });
  const sends = createSends({
    session,
    accounts,
    networks,
    tokens,
    previews,
    transactions,
  });
  const history = createHistory({ networks, tokens, previews });
  const provider = createProvider({
    store,
    session,
    accounts,
    networks,
    connections,
    approvals,
    signatures,
    previews,
    transactions,
    ready: () => ready,
  });

  const clearSignatures = () => {
    signatures
      .clear()
      .catch((error: unknown) =>
        console.error("Could not clear signed approvals", error),
      );
  };

  // Every change can change what sites see: tell open wallet pages, then
  // send connected sites their new sessions.
  const changed = () => {
    broadcast();
    provider.publish().catch(() => undefined);
  };
  session.onLockChange(() => {
    // Signatures never outlive the session that made them. Unlock clears
    // them too, in case the clear at lock failed. Waiting requests survive
    // an unlock: the approval window asks to unlock first.
    clearSignatures();
    sends.clear();
    if (!session.isUnlocked()) approvals.endAll("The wallet locked");
    changed();
  });
  networks.onNetworkChange(() => {
    clearSignatures();
    sends.clear();
    approvals.endAll("The network changed");
    // Records on the new network may wait for checks.
    void transactions.track();
    changed();
  });
  networks.onNetworkEnded((networkId) => {
    void connections.endNetwork(networkId).then(changed, changed);
    Promise.all([tokens.endNetwork(networkId), airdrops.endNetwork()]).catch(
      (error: unknown) =>
        console.error("Could not end the network's data", error),
    );
    transactions
      .endNetwork()
      .catch((error: unknown) =>
        console.error("Could not end the network's transactions", error),
      );
  });
  accounts.onReset(() => {
    Promise.all([tokens.clear(), airdrops.clear()]).catch((error: unknown) =>
      console.error("Could not clear tokens after a reset", error),
    );
    void connections.clear().then(changed, changed);
  });

  const route = createRouter({
    handlers: createHandlers({
      accounts,
      approvals,
      networks,
      provider,
      session,
      settings,
      transactions,
      tokens,
      airdrops,
      sends,
      history,
    }),
    beforeHandle: session.touch,
    afterChange: changed,
  });

  const ready = (async () => {
    await restrictStorageToExtensionPages();
    await store.load();
    await session.restore();
    // Resume tracking transactions sent before the background stopped.
    void transactions.track();
  })();
  ready.catch((error: unknown) =>
    console.error("Wallet background failed to start", error),
  );

  // Pages connect when they first use the wallet. The listener must attach
  // now, so that the port's first message is not lost.
  browser.runtime.onConnect.addListener((port) => provider.onConnect(port));

  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!isUiRequest(message)) return false;
    // Every routing failure becomes a response.
    void ready
      .then(() => route(message, sender))
      .catch((error: unknown): UiResponse => ({
        ok: false,
        error: serializeError(error),
      }))
      .then(sendResponse);
    // Keep the channel open for the async reply. This works in Chrome and Firefox.
    return true;
  });

  // A new install opens onboarding in a tab, where the recovery phrase is
  // safe from a popup that closes.
  browser.runtime.onInstalled.addListener(({ reason }) => {
    if (reason === "install")
      void browser.tabs.create({
        url: browser.runtime.getURL("/popup.html?view=tab"),
      });
  });

  browser.alarms.onAlarm.addListener((alarm) => {
    void ready.then(() => {
      void session.handleAlarm(alarm.name);
      transactions.handleAlarm(alarm.name);
    });
  });

  return {
    ready,
    store,
    settings,
    session,
    accounts,
    networks,
    connections,
    signatures,
    transactions,
    provider,
    /** The UI's message API, as wallet pages reach it. */
    route,
  };
}

/** Content scripts must not read wallet storage. Not every browser supports this. */
async function restrictStorageToExtensionPages() {
  for (const area of [browser.storage.local, browser.storage.session]) {
    try {
      await area.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
    } catch {
      // Firefox does not support access levels. Its content scripts cannot
      // read `storage.session`, and our content scripts never read storage.
    }
  }
}
