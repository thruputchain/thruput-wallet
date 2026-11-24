import {
  registerWalletProvider,
  WalletProviderError,
  type ProviderRequest,
  type WalletProvider,
  type WalletProviderErrorCode,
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
    if (window !== window.top) return;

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
        for (const listener of [...listeners]) {
          try {
            listener(data.change);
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
      if (data.error)
        request.reject(
          new WalletProviderError(
            data.error.code as WalletProviderErrorCode,
            data.error.message,
          ),
        );
      else request.resolve(data.result);
    });

    const provider: WalletProvider = Object.freeze({
      info: PROVIDER_INFO,
      supportedMethods: Object.freeze(["getCapabilities"]),
      request(request: ProviderRequest): Promise<unknown> {
        if (pending.size >= MAX_PENDING_REQUESTS)
          return Promise.reject(
            new WalletProviderError(-32002, "Too many pending wallet requests"),
          );
        return new Promise((resolve, reject) => {
          const id = crypto.randomUUID();
          pending.set(id, { resolve, reject });
          const message: PageRequestMessage = {
            channel: PAGE_CHANNEL,
            id,
            request,
          };
          window.postMessage(message, location.origin);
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
