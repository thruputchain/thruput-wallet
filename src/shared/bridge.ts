import {
  parseProviderRequest,
  type ProviderRequest,
  type WalletSession,
} from "@thruputchain/client/provider";

/**
 * The provider bridge has three hops:
 *
 * 1. Page (MAIN world) and content script (isolated world): `window.postMessage`
 *    on the channels below, same window and same origin only.
 * 2. Content script to background: one runtime port per document, named
 *    {@link PORT_NAME}. Requests and their replies travel on it. The port
 *    closes when the document goes away, which cancels its approvals.
 * 3. Background to content script: session changes travel as runtime messages
 *    to the tab, so that they still arrive after a background restart.
 */

/** Messages from the page's provider to the content script. */
export const PAGE_CHANNEL = "thruput-wallet:page";
/** Messages from the content script to the page's provider. */
export const CONTENT_CHANNEL = "thruput-wallet:content";
export const PORT_NAME = "thruput-wallet:provider";
export const CHANGE_MESSAGE = "thruput-wallet/session-change";

/** At most this many requests can wait for a reply in one document. */
export const MAX_PENDING_REQUESTS = 16;
/**
 * The largest request, in JSON characters: a maximal signed transaction
 * (2,097,154 hex characters) plus room for the envelope.
 */
export const MAX_REQUEST_CHARS = 2_100_000;

export interface ProviderErrorData {
  code: number;
  message: string;
}

/** Page to content script. */
export interface PageRequestMessage {
  channel: typeof PAGE_CHANNEL;
  id: string;
  request: unknown;
}

/** Content script to page: a reply, or a session change. */
export type ContentMessage =
  | {
      channel: typeof CONTENT_CHANNEL;
      id: string;
      result?: unknown;
      error?: ProviderErrorData;
    }
  | { channel: typeof CONTENT_CHANNEL; change: WalletSession };

/** Content script to background, on the port. The first message is `hello`. */
export type PortRequest =
  /**
   * `restored` is true when a page that used the wallet comes back from the
   * back-forward cache. The background then sends it the current session.
   */
  | { type: "hello"; documentId: string; restored?: boolean }
  | { type: "request"; id: string; request: unknown };

/** Background to content script, on the port. */
export interface PortReply {
  id: string;
  result?: unknown;
  error?: ProviderErrorData;
}

/** Background to content script, as a runtime message to the tab. */
export interface ChangeMessage {
  type: typeof CHANGE_MESSAGE;
  documentId: string;
  session: WalletSession;
}

const ID = /^[0-9a-f-]{36}$/;

/** A request ID or document ID: a UUID. */
export function isBridgeId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

/**
 * Read a page message for the content script. Returns null for anything that
 * is not a wallet request, an error for a bad request, or the checked request.
 * The background checks the request again.
 */
export function readPageRequest(
  data: unknown,
):
  | null
  | { id: string; error: ProviderErrorData }
  | { id: string; request: ProviderRequest } {
  const message = data as Partial<PageRequestMessage> | null;
  if (message?.channel !== PAGE_CHANNEL || !isBridgeId(message.id)) return null;
  const { id } = message;
  try {
    const json = JSON.stringify(message.request);
    if (json === undefined || json.length > MAX_REQUEST_CHARS)
      return { id, error: { code: -32602, message: "Invalid wallet request" } };
    return { id, request: parseProviderRequest(message.request) };
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    return {
      id,
      error: {
        code: typeof code === "number" ? code : -32602,
        message:
          error instanceof Error ? error.message : "Invalid wallet request",
      },
    };
  }
}
