import { browser } from "wxt/browser";
import { serializeError } from "@/shared/errors";
import {
  createWalletEvent,
  isUiRequest,
  type UiResponse,
} from "@/shared/messages";
import { createAccounts } from "./accounts";
import { createHandlers } from "./handlers";
import { createNetworks } from "./networks";
import { createRouter } from "./router";
import { createSession } from "./session";
import { createSettings } from "./settings";
import { createStore } from "./store";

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
  session.onLockChange(broadcast);

  const route = createRouter({
    handlers: createHandlers({ accounts, networks, session, settings }),
    beforeHandle: session.touch,
    afterChange: broadcast,
  });

  const ready = (async () => {
    await restrictStorageToExtensionPages();
    await store.load();
    await session.restore();
  })();
  ready.catch((error: unknown) =>
    console.error("Wallet background failed to start", error),
  );

  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!isUiRequest(message)) return false;
    ready
      .then(() => route(message, sender))
      .catch((error: unknown): UiResponse => ({
        ok: false,
        error: serializeError(error),
      }))
      .then(sendResponse);
    // Keep the channel open for the async reply. This works in Chrome and Firefox.
    return true;
  });

  browser.alarms.onAlarm.addListener((alarm) => {
    void ready.then(() => session.handleAlarm(alarm.name));
  });

  return { ready, store, settings, session, accounts, networks };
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
