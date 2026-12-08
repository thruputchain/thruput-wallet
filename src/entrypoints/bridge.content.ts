import { browser, type Browser } from "wxt/browser";
import { defineContentScript } from "wxt/utils/define-content-script";
import {
  CHANGE_MESSAGE,
  CONTENT_CHANNEL,
  isBridgeId,
  MAX_PENDING_REQUESTS,
  PORT_NAME,
  readPageRequest,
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
    // Only a top-level document with a real origin. A sandboxed document
    // has an opaque origin, and must not act for the site that serves it.
    if (window !== window.top || window.origin !== location.origin) return;
    // The wallet needs a secure context: HTTPS, or a local address such as
    // localhost. A plain-HTTP site gets no provider.
    if (!window.isSecureContext) return;

    const documentId = crypto.randomUUID();
    const pending = new Set<string>();
    let port: Browser.runtime.Port | undefined;
    // Whether this page has used the wallet.
    let used = false;

    const post = (message: ContentMessage) =>
      window.postMessage(message, location.origin);
    const fail = (id: string, error: ProviderErrorData) =>
      post({ channel: CONTENT_CHANNEL, id, error });

    /** Forget the port, and fail the requests that waited on it. */
    function dropPort() {
      port = undefined;
      for (const id of pending)
        fail(id, { code: 4900, message: "The wallet disconnected" });
      pending.clear();
    }

    function connect(restored = false): Browser.runtime.Port {
      if (port) return port;
      used = true;
      const next = browser.runtime.connect({ name: PORT_NAME });
      next.postMessage({
        type: "hello",
        documentId,
        restored,
      } satisfies PortRequest);
      next.onMessage.addListener((reply: PortReply) => {
        if (!isBridgeId(reply?.id) || !pending.delete(reply.id)) return;
        post({ channel: CONTENT_CHANNEL, ...reply });
      });
      next.onDisconnect.addListener(() => {
        // The background stopped or restarted. Its approvals are gone, so
        // waiting requests fail; the next request connects again. A late
        // event from a port that was already replaced changes nothing.
        if (port === next) dropPort();
      });
      port = next;
      return next;
    }

    window.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (event.source !== window || event.origin !== location.origin) return;
      const read = readPageRequest(event.data);
      if (!read || pending.has(read.id)) return;
      if ("error" in read) return fail(read.id, read.error);
      if (pending.size >= MAX_PENDING_REQUESTS)
        return fail(read.id, {
          code: -32002,
          message: "Too many pending wallet requests",
        });
      pending.add(read.id);
      try {
        connect().postMessage({
          type: "request",
          id: read.id,
          request: read.request,
        } satisfies PortRequest);
      } catch {
        pending.delete(read.id);
        fail(read.id, { code: 4900, message: "The wallet is not available" });
      }
    });

    // The browser closes the port when the page enters the back-forward
    // cache, but it may not tell this script: a message on that port would
    // never get a reply. On a restored page, drop the port, and connect
    // again if the page used the wallet, so that it gets session changes.
    window.addEventListener("pageshow", (event) => {
      if (!event.persisted) return;
      const stale = port;
      dropPort();
      try {
        stale?.disconnect();
      } catch {
        // Already closed.
      }
      try {
        if (used) connect(true);
      } catch {
        // The extension was updated or removed. The next request reports it.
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
