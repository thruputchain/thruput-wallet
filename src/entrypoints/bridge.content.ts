import { parseProviderRequest } from "@thruputchain/client/provider";
import { browser, type Browser } from "wxt/browser";
import { defineContentScript } from "wxt/utils/define-content-script";
import {
  CHANGE_MESSAGE,
  CONTENT_CHANNEL,
  isBridgeId,
  MAX_PENDING_REQUESTS,
  MAX_REQUEST_CHARS,
  PAGE_CHANNEL,
  PORT_NAME,
  type ChangeMessage,
  type ContentMessage,
  type PortReply,
  type PortRequest,
  type ProviderErrorData,
} from "@/shared/bridge";

/**
 * The bridge between the page's provider and the background. It checks every
 * page message before it passes it on, and connects to the background only
 * when the page first uses the wallet.
 */
export default defineContentScript({
  matches: ["http://*/*", "https://*/*"],
  runAt: "document_start",
  main() {
    if (window !== window.top) return;

    const documentId = crypto.randomUUID();
    const pending = new Set<string>();
    let port: Browser.runtime.Port | undefined;

    const post = (message: ContentMessage) =>
      window.postMessage(message, location.origin);
    const fail = (id: string, error: ProviderErrorData) =>
      post({ channel: CONTENT_CHANNEL, id, error });

    function connect(): Browser.runtime.Port {
      if (port) return port;
      const next = browser.runtime.connect({ name: PORT_NAME });
      next.postMessage({ type: "hello", documentId } satisfies PortRequest);
      next.onMessage.addListener((reply: PortReply) => {
        if (!isBridgeId(reply?.id) || !pending.delete(reply.id)) return;
        post({ channel: CONTENT_CHANNEL, ...reply });
      });
      next.onDisconnect.addListener(() => {
        // The background stopped or restarted. Its approvals are gone, so
        // waiting requests fail; the next request connects again.
        port = undefined;
        for (const id of pending)
          fail(id, { code: 4900, message: "The wallet disconnected" });
        pending.clear();
      });
      port = next;
      return next;
    }

    window.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (event.source !== window || event.origin !== location.origin) return;
      const data = event.data as Partial<{
        channel: string;
        id: unknown;
        request: unknown;
      }> | null;
      if (data?.channel !== PAGE_CHANNEL || !isBridgeId(data.id)) return;
      const id = data.id;
      if (pending.has(id)) return;
      if (pending.size >= MAX_PENDING_REQUESTS)
        return fail(id, {
          code: -32002,
          message: "Too many pending wallet requests",
        });
      let request: unknown;
      try {
        if (JSON.stringify(data.request).length > MAX_REQUEST_CHARS)
          throw new RangeError("Request too large");
        request = parseProviderRequest(data.request);
      } catch (error) {
        return fail(id, toErrorData(error));
      }
      pending.add(id);
      try {
        connect().postMessage({
          type: "request",
          id,
          request,
        } satisfies PortRequest);
      } catch {
        pending.delete(id);
        fail(id, { code: 4900, message: "The wallet is not available" });
      }
    });

    browser.runtime.onMessage.addListener(
      (message: unknown, _sender, sendResponse) => {
        const change = message as Partial<ChangeMessage> | null;
        if (change?.type !== CHANGE_MESSAGE) return false;
        if (change.documentId !== documentId || !change.session) return false;
        post({ channel: CONTENT_CHANNEL, change: change.session });
        // The background waits for this reply, so that a connect or
        // disconnect reply cannot reach the page before its change event.
        sendResponse(true);
        return false;
      },
    );
  },
});

function toErrorData(error: unknown): ProviderErrorData {
  const code = (error as { code?: unknown })?.code;
  return {
    code: typeof code === "number" ? code : -32602,
    message: error instanceof Error ? error.message : "Invalid wallet request",
  };
}
