import { browser } from "wxt/browser";
import { fromBase64, toBase64 } from "@/shared/bytes";
import { WalletError } from "@/shared/errors";
import type { SettingsModule } from "./settings";
import type { Store } from "./store";

export const LOCK_ALARM = "lock";

/** Extend the lock deadline on activity at most once a minute. */
const TOUCH_INTERVAL_MS = 60_000;

/** Kept in `storage.session` so that a background restart does not lock the wallet. */
interface UnlockRecord {
  /** The raw vault key, base64. */
  key: string;
  /** Lock time, in milliseconds since the epoch. */
  deadline: number;
}

export interface SessionOptions {
  store: Store;
  settings: SettingsModule;
  now?: () => number;
}

/**
 * The lock state and the session epoch. This module owns the `unlock` key in
 * `storage.session`.
 *
 * The epoch increases on every unlock and lock. Async work reads the epoch
 * before it starts and calls {@link assertEpoch} before it has an effect, so
 * work from an older session can never complete.
 */
export function createSession({
  store,
  settings,
  now = Date.now,
}: SessionOptions) {
  const record = store.item<UnlockRecord | null>("session", "unlock", null);
  // This instance's view. Lock clears it at once, before storage is written.
  let active: UnlockRecord | null = null;
  let epoch = 0;
  // The epoch of a lock that has not yet cleared `storage.session`, or null.
  // Activity and the lock alarm retry the write, but only while no unlock has
  // started since, so a retry can never erase a newer session.
  let clearPendingEpoch: number | null = null;

  const duration = () => settings.get().autoLockMinutes * 60_000;

  async function save(next: UnlockRecord) {
    const started = epoch;
    try {
      await record.set(next);
    } catch (error) {
      // A failed unlock leaves storage unknown, so clear it on a later retry.
      if (started === epoch && active === null) clearPendingEpoch = epoch;
      throw error;
    }
    // A lock during the write wins. Its own write is queued after this one.
    if (started !== epoch) return;
    active = next;
    await browser.alarms.create(LOCK_ALARM, { when: next.deadline });
  }

  function isUnlocked(): boolean {
    if (active === null) return false;
    if (active.deadline > now()) return true;
    // The alarm has not fired yet. Treat the wallet as locked now.
    void lock();
    return false;
  }

  async function lock() {
    // Change memory first: if the write below fails, this instance stays locked.
    active = null;
    epoch++;
    await clearSavedSession();
  }

  /**
   * Remove the vault key from `storage.session`. If the write fails, the lock
   * alarm stays, so a restart can restore the old session only until its
   * deadline. Activity and the alarm retry the write.
   */
  async function clearSavedSession() {
    const started = epoch;
    clearPendingEpoch = started;
    await record.set(null);
    if (clearPendingEpoch === started) clearPendingEpoch = null;
    if (started === epoch) await browser.alarms.clear(LOCK_ALARM);
  }

  /** Retry a failed lock write, if no unlock has started since that lock. */
  function retryClear(): Promise<void> | undefined {
    return clearPendingEpoch === epoch ? clearSavedSession() : undefined;
  }

  return {
    /** Read the saved session after a background start. */
    async restore() {
      active = record.get();
      if (active !== null && active.deadline <= now()) await lock();
    },

    isUnlocked,

    /** The vault key. Throws `locked` when the wallet is locked. */
    vaultKey(): Uint8Array {
      if (!isUnlocked())
        throw new WalletError("locked", "Unlock the wallet first");
      return fromBase64(active!.key);
    },

    async unlock(vaultKey: Uint8Array) {
      epoch++;
      await save({ key: toBase64(vaultKey), deadline: now() + duration() });
    },

    lock,

    /**
     * Keep the session but use a new vault key, after a password change. The
     * epoch does not change, so work in progress continues.
     */
    async replaceKey(vaultKey: Uint8Array) {
      if (!isUnlocked())
        throw new WalletError("locked", "Unlock the wallet first");
      await save({ ...active!, key: toBase64(vaultKey) });
    },

    /** Restart the auto-lock timer, for example after a settings change. */
    async restartTimer() {
      if (isUnlocked())
        await save({ ...active!, deadline: now() + duration() });
    },

    /** Record user activity, which delays auto-lock. */
    async touch() {
      const retry = retryClear();
      if (retry) return retry;
      if (
        isUnlocked() &&
        active!.deadline - now() < duration() - TOUCH_INTERVAL_MS
      )
        await save({ ...active!, deadline: now() + duration() });
    },

    async handleAlarm(name: string) {
      if (name !== LOCK_ALARM) return;
      const retry = retryClear();
      if (retry) return retry;
      if (active !== null && active.deadline <= now()) await lock();
    },

    epoch: () => epoch,

    /** Throws `stale` if the session changed since `started` was read. */
    assertEpoch(started: number) {
      if (started !== epoch)
        throw new WalletError(
          "stale",
          "The wallet locked or changed. Try again.",
        );
    },
  };
}

export type SessionModule = ReturnType<typeof createSession>;
