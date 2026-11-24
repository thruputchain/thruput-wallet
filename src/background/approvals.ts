import { WalletProviderError } from "@thruputchain/client/provider";
import { browser } from "wxt/browser";
import { WalletError } from "@/shared/errors";
import type { ApprovalView } from "@/shared/messages";

/** How long a site waits for the user before its request fails. */
export const APPROVAL_TIMEOUT_MS = 2 * 60_000;
/** At most this many approvals wait at once, and one for each site. */
export const MAX_APPROVALS = 8;

interface Pending extends ApprovalView {
  documentId: string;
  windowId?: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (accountIds: string[]) => void;
  reject: (error: WalletProviderError) => void;
}

export interface ApprovalsOptions {
  /** Open the approval window. Tests replace this. */
  openWindow?: (url: string) => Promise<number | undefined>;
  closeWindow?: (windowId: number) => Promise<void>;
}

async function openPopup(url: string) {
  const window = await browser.windows.create({
    url,
    type: "popup",
    width: 380,
    height: 640,
    focused: true,
  });
  return window?.id;
}

async function closePopup(windowId: number) {
  await browser.windows.remove(windowId);
}

/**
 * Requests that wait for the user in an approval window. Each one is bound to
 * the document that asked. It ends when the user decides, closes the window,
 * the document goes away, the request times out, or the wallet cancels it.
 */
export function createApprovals({
  openWindow = openPopup,
  closeWindow = closePopup,
}: ApprovalsOptions = {}) {
  const pending = new Map<string, Pending>();

  function finish(id: string): Pending | undefined {
    const approval = pending.get(id);
    if (!approval) return undefined;
    pending.delete(id);
    clearTimeout(approval.timer);
    if (approval.windowId !== undefined)
      closeWindow(approval.windowId).catch(() => {
        // The user already closed it.
      });
    return approval;
  }

  function reject(id: string, message: string) {
    finish(id)?.reject(new WalletProviderError(4001, message));
  }

  if (browser.windows?.onRemoved)
    browser.windows.onRemoved.addListener((windowId) => {
      for (const approval of pending.values())
        if (approval.windowId === windowId)
          reject(approval.id, "The user closed the approval window");
    });

  return {
    /**
     * Ask the user to approve a connection. Resolves with the chosen account
     * IDs; rejects with provider error 4001 when the request ends otherwise.
     */
    async requestConnect(request: {
      origin: string;
      documentId: string;
      networkId: string;
    }): Promise<string[]> {
      if (pending.size >= MAX_APPROVALS)
        throw new WalletProviderError(-32002, "Too many wallet requests wait");
      for (const approval of pending.values())
        if (approval.origin === request.origin)
          throw new WalletProviderError(
            -32002,
            "This site already has a request waiting in the wallet",
          );

      const id = crypto.randomUUID();
      const decision = new Promise<string[]>((onApprove, onEnd) => {
        pending.set(id, {
          id,
          kind: "connect",
          ...request,
          resolve: onApprove,
          reject: onEnd,
          timer: setTimeout(
            () => reject(id, "The request timed out"),
            APPROVAL_TIMEOUT_MS,
          ),
        });
      });
      const windowId = await openWindow(
        browser.runtime.getURL(`/approval.html?id=${id}`),
      ).catch(() => undefined);
      const approval = pending.get(id);
      if (!approval) {
        if (windowId !== undefined) closeWindow(windowId).catch(() => {});
      } else if (windowId === undefined) {
        reject(id, "Could not open the approval window");
      } else approval.windowId = windowId;
      return decision;
    },

    /** The approval for the window that shows it. */
    view(id: string): ApprovalView {
      const approval = pending.get(id);
      if (!approval)
        throw new WalletError("invalidInput", "This request has ended");
      const { kind, origin, networkId } = approval;
      return { id, kind, origin, networkId };
    },

    approve(id: string, accountIds: string[]) {
      const approval = finish(id);
      if (!approval)
        throw new WalletError("invalidInput", "This request has ended");
      approval.resolve(accountIds);
    },

    reject: (id: string) => reject(id, "The user rejected the request"),

    /** End every approval of a document, after it goes away. */
    endDocument(documentId: string) {
      for (const approval of [...pending.values()])
        if (approval.documentId === documentId)
          reject(approval.id, "The page closed or navigated");
    },

    /** End approvals that a session change makes invalid. */
    endAll(message: string, origin?: string) {
      for (const approval of [...pending.values()])
        if (origin === undefined || approval.origin === origin)
          reject(approval.id, message);
    },
  };
}

export type ApprovalsModule = ReturnType<typeof createApprovals>;
