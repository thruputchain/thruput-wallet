import { WalletProviderError } from "@thruputchain/client/provider";
import { browser } from "wxt/browser";
import { WalletError } from "@/shared/errors";
import type {
  ApprovalView,
  ConnectApprovalView,
  OperationApprovalView,
  SignApprovalView,
} from "@/shared/messages";

/** How long a site waits for the user before its request fails. */
export const APPROVAL_TIMEOUT_MS = 2 * 60_000;
/** At most this many approvals wait at once, and one for each site. */
export const MAX_APPROVALS = 8;
/**
 * A site whose requests the user turned down twice within this time cannot
 * open the window again until it passes, so it cannot reopen it in a loop.
 */
export const REJECTION_COOLDOWN_MS = 60_000;

interface Pending {
  view: ApprovalView;
  documentId: string;
  /** The site's session when it asked, for sign requests. */
  session?: string;
  windowId?: number;
  timer: ReturnType<typeof setTimeout>;
  /** Connect approvals get the chosen account IDs; sign approvals ignore them. */
  resolve: (accountIds: string[]) => void;
  reject: (error: WalletProviderError) => void;
}

/** A type without its `id`, for each member of a union. */
type WithoutId<V> = V extends unknown ? Omit<V, "id"> : never;
/** An approval's details before it has an ID. */
type Details = WithoutId<ApprovalView>;

/** What a site asks for, and the document that asks. */
type SiteRequest<V extends ApprovalView> = Omit<V, "id" | "kind"> & {
  documentId: string;
};

export interface ApprovalsOptions {
  now?: () => number;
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
  now = Date.now,
}: ApprovalsOptions = {}) {
  const pending = new Map<string, Pending>();
  /** For each site, when the user last turned down its requests. */
  const declined = new Map<string, number[]>();

  function recordDecline(origin: string) {
    const recent = (declined.get(origin) ?? []).filter(
      (time) => now() - time < REJECTION_COOLDOWN_MS,
    );
    declined.set(origin, [...recent, now()].slice(-2));
  }

  function coolingDown(origin: string): boolean {
    const recent = (declined.get(origin) ?? []).filter(
      (time) => now() - time < REJECTION_COOLDOWN_MS,
    );
    return recent.length >= 2;
  }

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

  function reject(id: string, message: string, byUser = false) {
    const approval = finish(id);
    if (!approval) return;
    if (byUser) recordDecline(approval.view.origin);
    approval.reject(new WalletProviderError(4001, message));
  }

  /** End every waiting approval that matches. */
  function endWhere(
    message: string,
    matches: (view: ApprovalView, session?: string) => boolean,
  ) {
    for (const [id, approval] of [...pending])
      if (matches(approval.view, approval.session)) reject(id, message);
  }

  // Windows that closed before the wallet learned their ID. A user can close
  // a window that fast; its approval must not wait for the timeout.
  const closedEarly: number[] = [];
  const CLOSE_MESSAGE = "The user closed the approval window";

  if (browser.windows?.onRemoved)
    browser.windows.onRemoved.addListener((windowId) => {
      let found = false;
      for (const [id, approval] of [...pending])
        if (approval.windowId === windowId) {
          found = true;
          reject(id, CLOSE_MESSAGE, true);
        }
      if (!found) {
        closedEarly.push(windowId);
        if (closedEarly.length > 8) closedEarly.shift();
      }
    });

  /** Throw unless a site may open a new approval now. */
  function assertCanRequest(origin: string) {
    if (coolingDown(origin))
      throw new WalletProviderError(
        4001,
        "The user turned down this site's recent requests. Try again later.",
      );
    if (pending.size >= MAX_APPROVALS)
      throw new WalletProviderError(-32002, "Too many wallet requests wait");
    for (const approval of pending.values())
      if (approval.view.origin === origin)
        throw new WalletProviderError(
          -32002,
          "This site already has a request waiting in the wallet",
        );
  }

  /**
   * Open the approval window and wait for the user. Resolves with the chosen
   * account IDs; rejects with provider error 4001 when the request ends
   * otherwise.
   */
  async function open(
    details: Details,
    documentId: string,
    session?: string,
  ): Promise<string[]> {
    assertCanRequest(details.origin);

    const id = crypto.randomUUID();
    const decision = new Promise<string[]>((onApprove, onEnd) => {
      pending.set(id, {
        view: { ...details, id },
        documentId,
        ...(session !== undefined && { session }),
        resolve: onApprove,
        reject: onEnd,
        timer: setTimeout(
          // An ignored request counts as turned down, so a site cannot
          // reopen the window forever by letting requests time out.
          () => reject(id, "The request timed out", true),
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
    } else if (closedEarly.includes(windowId)) {
      reject(id, CLOSE_MESSAGE, true);
    } else approval.windowId = windowId;
    return decision;
  }

  return {
    /**
     * Throw unless a site may open a new approval now. Call it before
     * expensive work for a request, so that a site cannot make the wallet do
     * that work for requests that would be refused.
     */
    assertCanRequest,

    /** Ask the user which accounts a site may see. Resolves with their IDs. */
    requestConnect: ({
      documentId,
      ...details
    }: SiteRequest<ConnectApprovalView>) =>
      open({ ...details, kind: "connect" }, documentId),

    /**
     * Ask the user to sign a transaction. Resolves when they approve.
     * `session` is the site's session; a change to it ends the request.
     */
    async requestSign({
      documentId,
      session,
      ...details
    }: SiteRequest<SignApprovalView> & { session: string }): Promise<void> {
      await open({ ...details, kind: "sign" }, documentId, session);
    },

    /**
     * Ask the user to sign a `SignedOp` operation. Resolves when they
     * approve. `session` is the site's session; a change to it ends the
     * request.
     */
    async requestOperation({
      documentId,
      session,
      ...details
    }: SiteRequest<OperationApprovalView> & {
      session: string;
    }): Promise<void> {
      await open({ ...details, kind: "operation" }, documentId, session);
    },

    /** The approval for the window that shows it. */
    view(id: string): ApprovalView {
      const approval = pending.get(id);
      if (!approval)
        throw new WalletError("invalidInput", "This request has ended");
      return approval.view;
    },

    approve(id: string, accountIds: string[]) {
      const approval = finish(id);
      if (!approval)
        throw new WalletError("invalidInput", "This request has ended");
      approval.resolve(accountIds);
    },

    reject: (id: string) => reject(id, "The user rejected the request", true),

    /** End every approval of a document, after it goes away. */
    endDocument(documentId: string) {
      for (const [id, approval] of [...pending])
        if (approval.documentId === documentId)
          reject(id, "The page closed or navigated");
    },

    /** End approvals that a session change makes invalid. */
    endAll(message: string, origin?: string) {
      endWhere(
        message,
        (view) => origin === undefined || view.origin === origin,
      );
    },

    endWhere,
  };
}

export type ApprovalsModule = ReturnType<typeof createApprovals>;
