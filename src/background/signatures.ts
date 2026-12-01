import { sha256 } from "@noble/hashes/sha2.js";
import { fromHex0x, toBase58 } from "@thruputchain/client";
import type { Store } from "./store";

/** How long a site may wait between signing and submission. */
export const SIGNED_APPROVAL_TTL_MS = 10 * 60_000;
/** At most this many signed approvals wait at once. The oldest go first. */
export const MAX_SIGNED_APPROVALS = 32;

/** Who may submit a signed transaction, and where. */
export interface SignedScope {
  origin: string;
  networkId: string;
  networkHash: string;
  /** The signing account address, base58. */
  account: string;
  /**
   * The site's session when it asked: its network and connected accounts.
   * Any change to the session retires the approval.
   */
  session: string;
}

/**
 * A transaction that the user approved and the wallet signed, which its site
 * may submit once. It keeps a digest of the signed bytes, not the bytes:
 * `storage.session` is small, and a transaction can be 1 MiB.
 */
export interface SignedApproval extends SignedScope {
  /** SHA-256 of the signed transaction bytes, base58. */
  digest: string;
  /** Transaction hash, base58. */
  hash: string;
  /** A short description for the activity list. Untrusted: it can come from a spec. */
  summary: string;
  expiresAt: number;
}

export interface SignedApprovalsOptions {
  store: Store;
  now?: () => number;
}

/** The digest that binds an approval to the exact signed bytes. */
export function signedDigest(signedTransaction: string): string {
  return toBase58(sha256(fromHex0x(signedTransaction)));
}

/**
 * Signed approvals that wait for `submitTransaction`. This module owns the
 * `approvals` key in `storage.session`, so a background restart between sign
 * and submit does not lose them. Each one works once and expires after
 * {@link SIGNED_APPROVAL_TTL_MS}.
 */
export function createSignedApprovals({
  store,
  now = Date.now,
}: SignedApprovalsOptions) {
  const item = store.item<SignedApproval[]>("session", "approvals", []);
  const live = (list: SignedApproval[]) =>
    list.filter((entry) => entry.expiresAt > now());

  return {
    /** Save an approval for the signed bytes. */
    add: (
      scope: SignedScope,
      { signedTransaction, hash }: { signedTransaction: string; hash: string },
      summary = "Transaction",
    ) =>
      item.update((draft) =>
        [
          ...live(draft),
          {
            ...scope,
            digest: signedDigest(signedTransaction),
            hash,
            summary,
            expiresAt: now() + SIGNED_APPROVAL_TTL_MS,
          },
        ].slice(-MAX_SIGNED_APPROVALS),
      ),

    /**
     * Use the approval for these exact bytes in this scope. Returns null if
     * there is none. Two calls for the same bytes never both succeed.
     */
    async take(
      scope: SignedScope,
      signedTransaction: string,
    ): Promise<SignedApproval | null> {
      const digest = signedDigest(signedTransaction);
      const matches = (entry: SignedApproval) =>
        entry.digest === digest &&
        entry.origin === scope.origin &&
        entry.networkId === scope.networkId &&
        entry.networkHash === scope.networkHash &&
        entry.account === scope.account &&
        entry.session === scope.session;
      if (!live(item.get()).some(matches)) return null;
      let taken: SignedApproval | null = null;
      // Find and remove in one queued update, so that it is atomic.
      await item.update((draft) => {
        const remaining = live(draft);
        taken = remaining.find(matches) ?? null;
        return remaining.filter((entry) => entry !== taken);
      });
      return taken;
    },

    /** Drop approvals that a session change makes invalid. */
    retire: (stale: (approval: SignedApproval) => boolean) =>
      // In the queue, so that it also sees approvals that wait to be saved.
      item.update((draft) => draft.filter((entry) => !stale(entry))),

    clear: () => item.set([]),
  };
}

export type SignedApprovalsModule = ReturnType<typeof createSignedApprovals>;
