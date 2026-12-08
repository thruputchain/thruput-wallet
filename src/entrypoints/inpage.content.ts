import {
  parseWalletProviderError,
  parseWalletSession,
  registerWalletProvider,
  WalletProviderError,
  type ProviderRequest,
  type WalletProvider,
  type WalletSession,
} from "@thruputchain/client/provider";
import { defineContentScript } from "wxt/utils/define-content-script";
import {
  CONTENT_CHANNEL,
  MAX_PENDING_REQUESTS,
  PAGE_CHANNEL,
  type ContentMessage,
  type PageRequestMessage,
} from "@/shared/bridge";
import { PROVIDER_INFO } from "@/shared/provider";

/**
 * The wallet provider that pages discover. It runs in the page's own world,
 * holds no state worth stealing, and trusts nothing: the content script and
 * the background check every request again.
 */
export default defineContentScript({
  matches: ["http://*/*", "https://*/*"],
  runAt: "document_start",
  world: "MAIN",
  main() {
    // The same documents as the bridge: a sandboxed document has no bridge,
    // so a provider there would never answer.
    if (window !== window.top || window.origin !== location.origin) return;
    // The same documents as the bridge: it needs a secure context.
    if (!window.isSecureContext) return;

    const pending = new Map<
      string,
      { resolve: (value: unknown) => void; reject: (error: unknown) => void }
    >();
    const listeners = new Set<(session: WalletSession) => void>();

    window.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (event.source !== window || event.origin !== location.origin) return;
      const data = event.data as Partial<ContentMessage> | null;
      if (data?.channel !== CONTENT_CHANNEL) return;
      if ("change" in data && data.change) {
        // A frozen snapshot, so that no listener can change what the others
        // get.
        let session: WalletSession;
        try {
          session = parseWalletSession(data.change);
        } catch {
          return;
        }
        for (const listener of [...listeners]) {
          try {
            listener(session);
          } catch {
            // One page listener must not stop the others.
          }
        }
        return;
      }
      if (!("id" in data) || typeof data.id !== "string") return;
      const request = pending.get(data.id);
      if (!request) return;
      pending.delete(data.id);
      if (data.error) request.reject(readError(data.error));
      else request.resolve(data.result);
    });

    const provider: WalletProvider = Object.freeze({
      info: PROVIDER_INFO,
      // "tokenAuthorization": the preview shows every grant and forwarded
      // token, and the wallet refuses what it cannot show (assertReviewable).
      // "signOperation": the wallet types a SignedOp request from the
      // verifying contract's on-chain spec, and refuses what it cannot type.
      supportedMethods: Object.freeze([
        "getCapabilities",
        "tokenAuthorization",
        "signOperation",
      ]),
      request(request: ProviderRequest): Promise<unknown> {
        if (pending.size >= MAX_PENDING_REQUESTS)
          return Promise.reject(
            new WalletProviderError(-32002, "Too many pending wallet requests"),
          );
        return new Promise((resolve, reject) => {
          const id = crypto.randomUUID();
          const message: PageRequestMessage = {
            channel: PAGE_CHANNEL,
            id,
            request,
          };
          try {
            window.postMessage(message, location.origin);
          } catch {
            // The request holds a value that cannot be cloned, such as a function.
            reject(new WalletProviderError(-32602, "Invalid wallet request"));
            return;
          }
          pending.set(id, { resolve, reject });
        });
      },
      on(event: "change", listener: (session: WalletSession) => void) {
        if (event !== "change") return () => {};
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    });

    registerWalletProvider(provider);
  },
});

/** Rebuild a provider error from the bridge, keeping its code and message. */
function readError(error: unknown): WalletProviderError {
  try {
    return parseWalletProviderError(error);
  } catch {
    return new WalletProviderError(-32603, "The wallet failed");
  }
}
