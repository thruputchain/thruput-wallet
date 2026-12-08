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
 * The epoch increases on every unlock, lock and network change. Async work
 * reads the epoch before it starts and calls {@link assertEpoch} before it has
 * an effect, so work from an older session can never complete.
 */
export function createSession({
  store,
  settings,
  now = Date.now,
}: SessionOptions) {
  const record = store.item<UnlockRecord | null>("session", "unlock", null);
  // This instance's view. Lock clears it at once, before storage is written.
  let active: UnlockRecord | null = null;
  // The work epoch: every lock, unlock and network change increases it.
  let epoch = 0;
  // Only locks and unlocks increase this one. Session-record updates check it,
  // so that a network change cannot cancel a key or timer update.
  let lockEpoch = 0;
  // The epoch of a lock that has not yet cleared `storage.session`, or null.
  // Activity and the lock alarm retry the write, but only while no unlock has
  // started since, so a retry can never erase a newer session.
  let clearPendingEpoch: number | null = null;
  // Whether the last write that had to remove the vault key failed. Until a
  // retry succeeds, a background restart can restore the old session.
  let clearFailed = false;
  const lockListeners = new Set<() => void>();

  /** Tell listeners that the wallet locked or unlocked. */
  function lockChanged() {
    for (const listener of lockListeners) {
      try {
        listener();
      } catch (error) {
        console.error("A lock listener failed", error);
      }
    }
  }

  const duration = () => settings.get().autoLockMinutes * 60_000;

  // Session updates run one at a time. Each one builds its record when it
  // runs, from the latest state, so a timer update can never write back an
  // older key.
  let saves: Promise<unknown> = Promise.resolve();

  /**
   * Queue a session update. `build` returns null to skip it, for example when
   * the wallet locked first. The update is dropped if the epoch is no longer
   * `expected` when it runs, and has no effect in memory if a lock happens
   * during its write.
   */
  function save(
    build: () => UnlockRecord | null,
    expected = lockEpoch,
  ): Promise<void> {
    const run = saves.then(async () => {
      if (expected !== lockEpoch) return;
      const next = build();
      if (next === null) return;
      try {
        await record.set(next);
      } catch (error) {
        // A failed unlock leaves storage unknown, so clear it on a later retry.
        if (expected === lockEpoch && active === null) {
          clearPendingEpoch = lockEpoch;
          clearFailed = true;
        }
        throw error;
      }
      // A lock during the write wins. Its own write is queued after this one.
      if (expected !== lockEpoch) return;
      active = next;
      clearFailed = false;
      // Best effort: isUnlocked checks the deadline itself, so the wallet
      // locks on time without the alarm. Without it, the lock event comes
      // late, and a failed lock write is retried only on the next activity.
      await browser.alarms
        .create(LOCK_ALARM, { when: next.deadline })
        .catch((error: unknown) =>
          console.warn("Could not set the auto-lock alarm", error),
        );
    });
    saves = run.catch(() => undefined);
    return run;
  }

  /** The active record with a new deadline, or null when locked. */
  const extended = () =>
    isUnlocked() ? { ...active!, deadline: now() + duration() } : null;

  function isUnlocked(): boolean {
    if (active === null) return false;
    if (active.deadline > now()) return true;
    // The alarm has not fired yet. Treat the wallet as locked now.
    void lock();
    return false;
  }

  async function lock() {
    // Change memory first: if the write below fails, this instance stays locked.
    const wasUnlocked = active !== null;
    active = null;
    epoch++;
    lockEpoch++;
    if (wasUnlocked) lockChanged();
    try {
      await clearSavedSession();
    } catch (error) {
      // Tell open pages again, so that they show that the lock is incomplete.
      lockChanged();
      throw error;
    }
  }

  /**
   * Remove the vault key from `storage.session`. If the write fails, the lock
   * alarm stays, so a restart can restore the old session only until its
   * deadline. Activity, the alarm and another lock retry the write.
   */
  async function clearSavedSession() {
    const started = lockEpoch;
    clearPendingEpoch = started;
    try {
      await record.set(null);
    } catch (error) {
      if (started === lockEpoch) clearFailed = true;
      throw error;
    }
    if (started === lockEpoch && clearFailed) {
      clearFailed = false;
      // A retry fixed an earlier failure. Open pages can drop their warning.
      lockChanged();
    }
    if (clearPendingEpoch === started) clearPendingEpoch = null;
    if (started === lockEpoch) await browser.alarms.clear(LOCK_ALARM);
  }

  /** Retry a failed lock write, if no unlock has started since that lock. */
  function retryClear(): Promise<void> | undefined {
    return clearPendingEpoch === lockEpoch ? clearSavedSession() : undefined;
  }

  return {
    /** Read the saved session after a background start. */
    async restore() {
      active = record.get();
      // The lock clears memory first. If its storage write fails, the next
      // lock retries it; the background must still start.
      if (active !== null && active.deadline <= now())
        await lock().catch((error: unknown) =>
          console.warn("Could not clear the expired session", error),
        );
    },

    isUnlocked,

    /**
     * Whether the wallet is locked in memory, but a failed write left the
     * vault key in `storage.session`. Another lock retries the write.
     */
    lockIncomplete: () => active === null && clearFailed,

    /** The vault key. Throws `locked` when the wallet is locked. */
    vaultKey(): Uint8Array {
      if (!isUnlocked())
        throw new WalletError("locked", "Unlock the wallet first");
      return fromBase64(active!.key);
    },

    /** Start a new session. A lock that happens first wins. */
    async unlock(vaultKey: Uint8Array) {
      const key = toBase64(vaultKey);
      epoch++;
      const expected = ++lockEpoch;
      await save(() => ({ key, deadline: now() + duration() }), expected);
      if (expected === lockEpoch && active !== null) lockChanged();
    },

    lock,

    /**
     * Keep the session but use a new vault key, after a password change. The
     * epoch does not change, so work in progress continues.
     */
    async replaceKey(vaultKey: Uint8Array) {
      if (!isUnlocked())
        throw new WalletError("locked", "Unlock the wallet first");
      const key = toBase64(vaultKey);
      await save(() => (isUnlocked() ? { ...active!, key } : null));
    },

    /** Restart the auto-lock timer, for example after a settings change. */
    async restartTimer() {
      await save(extended);
    },

    /** Record user activity, which delays auto-lock. */
    async touch() {
      const retry = retryClear();
      if (retry) return retry;
      await save(() =>
        isUnlocked() &&
        active!.deadline - now() < duration() - TOUCH_INTERVAL_MS
          ? extended()
          : null,
      );
    },

    async handleAlarm(name: string) {
      if (name !== LOCK_ALARM) return;
      const retry = retryClear();
      if (retry) return retry;
      if (active !== null && active.deadline <= now()) await lock();
    },

    /** Called after the wallet locks or unlocks. */
    onLockChange(listener: () => void) {
      lockListeners.add(listener);
      return () => lockListeners.delete(listener);
    },

    epoch: () => epoch,

    /**
     * Start a new epoch without locking, for example after a network change,
     * so that work for the old network cannot complete.
     */
    advanceEpoch() {
      epoch++;
    },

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
