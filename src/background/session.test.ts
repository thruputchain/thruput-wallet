import { beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { createSession, LOCK_ALARM } from "./session";
import { createSettings } from "./settings";
import { createStore } from "./store";

const KEY = new Uint8Array(32).fill(7);
const MINUTE = 60_000;
let time = 0;

beforeEach(() => {
  fakeBrowser.reset();
  time = 1_000_000;
});

/** A new background instance that reads the current storage, as after a restart. */
async function startSession() {
  const store = createStore();
  const settings = createSettings(store);
  const session = createSession({ store, settings, now: () => time });
  await store.load();
  await session.restore();
  return { session, settings };
}

describe("session", () => {
  it("starts locked, and unlocks with a vault key", async () => {
    const { session } = await startSession();
    expect(session.isUnlocked()).toBe(false);
    expect(() => session.vaultKey()).toThrow(
      expect.objectContaining({ code: "locked" }),
    );

    await session.unlock(KEY);

    expect(session.isUnlocked()).toBe(true);
    expect(session.vaultKey()).toEqual(KEY);
    expect(await browser.alarms.get(LOCK_ALARM)).toMatchObject({
      scheduledTime: time + 15 * MINUTE,
    });
  });

  it("stays unlocked after a background restart", async () => {
    const first = await startSession();
    await first.session.unlock(KEY);

    const { session } = await startSession();
    expect(session.isUnlocked()).toBe(true);
    expect(session.vaultKey()).toEqual(KEY);
  });

  it("locks on restart when the deadline has passed", async () => {
    const first = await startSession();
    await first.session.unlock(KEY);
    time += 16 * MINUTE;

    const { session } = await startSession();
    expect(session.isUnlocked()).toBe(false);
    expect(
      (await browser.storage.session.get("unlock")).unlock ?? null,
    ).toBeNull();
  });

  it("locks when the alarm fires at the deadline", async () => {
    const { session } = await startSession();
    await session.unlock(KEY);

    time += 15 * MINUTE;
    await session.handleAlarm(LOCK_ALARM);

    expect(session.isUnlocked()).toBe(false);
    expect(await browser.alarms.get(LOCK_ALARM)).toBeUndefined();
  });

  it("treats a passed deadline as locked even before the alarm fires", async () => {
    const { session } = await startSession();
    await session.unlock(KEY);
    time += 15 * MINUTE;
    expect(session.isUnlocked()).toBe(false);
  });

  it("delays auto-lock on activity", async () => {
    const { session } = await startSession();
    await session.unlock(KEY);

    time += 10 * MINUTE;
    await session.touch();
    time += 10 * MINUTE;
    await session.handleAlarm(LOCK_ALARM);

    expect(session.isUnlocked()).toBe(true);
  });

  it("uses the auto-lock setting", async () => {
    const { session, settings } = await startSession();
    await settings.setAutoLock(5);
    await session.unlock(KEY);

    time += 5 * MINUTE;
    expect(session.isUnlocked()).toBe(false);
  });
});

describe("key replacement", () => {
  it("keeps the new key when a timer update runs at the same time", async () => {
    const { session } = await startSession();
    await session.unlock(KEY);
    const next = new Uint8Array(32).fill(8);

    await Promise.all([
      session.replaceKey(next),
      session.restartTimer(),
      session.touch(),
    ]);

    expect(session.vaultKey()).toEqual(next);
    const restarted = await startSession();
    expect(restarted.session.vaultKey()).toEqual(next);
  });
});

describe("network epochs", () => {
  it("do not cancel a key replacement", async () => {
    const { session } = await startSession();
    await session.unlock(KEY);
    const next = new Uint8Array(32).fill(8);

    const replacing = session.replaceKey(next);
    session.advanceEpoch();
    await replacing;

    expect(session.vaultKey()).toEqual(next);
  });
});

describe("queued updates across a network change", () => {
  it("still restart the timer", async () => {
    const { session } = await startSession();
    await session.unlock(KEY);
    time += 10 * MINUTE;

    const restarting = session.restartTimer();
    session.advanceEpoch();
    await restarting;

    time += 10 * MINUTE;
    expect(session.isUnlocked()).toBe(true);
  });
});

describe("lock events", () => {
  it("fire once for each real lock and unlock", async () => {
    const { session } = await startSession();
    const listener = vi.fn();
    session.onLockChange(listener);

    await session.unlock(KEY);
    expect(listener).toHaveBeenCalledTimes(1);
    await session.lock();
    await session.lock();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("do not fire for an unlock that a lock overtook", async () => {
    const { session } = await startSession();
    const listener = vi.fn();
    session.onLockChange(listener);

    const unlocking = session.unlock(KEY);
    await session.lock();
    await unlocking;
    expect(listener).not.toHaveBeenCalled();
  });

  it("keep running when one listener throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { session } = await startSession();
    const after = vi.fn();
    session.onLockChange(() => {
      throw new Error("listener failed");
    });
    session.onLockChange(after);
    await session.unlock(KEY);
    expect(after).toHaveBeenCalledOnce();
  });
});

describe("epochs", () => {
  it("stops work that started before a lock", async () => {
    const { session } = await startSession();
    await session.unlock(KEY);

    const started = session.epoch();
    await session.lock();

    expect(() => session.assertEpoch(started)).toThrow(
      expect.objectContaining({ code: "stale" }),
    );
  });

  it("does not let an unlock that is still writing undo a lock", async () => {
    const { session } = await startSession();
    const unlocking = session.unlock(KEY);
    const locking = session.lock();
    await Promise.all([unlocking, locking]);

    expect(session.isUnlocked()).toBe(false);
    expect(
      (await browser.storage.session.get("unlock")).unlock ?? null,
    ).toBeNull();
  });

  it("starts after a restart even when clearing the expired session fails", async () => {
    const { session } = await startSession();
    await session.unlock(KEY);
    time += 60 * 60_000;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(browser.storage.session, "set").mockRejectedValueOnce(
      new Error("failed"),
    );
    // restore() resolves, so the background answers requests.
    const restarted = await startSession();
    expect(restarted.session.isUnlocked()).toBe(false);
    expect(restarted.session.lockIncomplete()).toBe(true);
  });

  it("unlocks even when the auto-lock alarm cannot be set, and still locks on time", async () => {
    const { session } = await startSession();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(browser.alarms, "create").mockRejectedValueOnce(
      new Error("no alarms"),
    );
    await session.unlock(KEY);
    expect(session.isUnlocked()).toBe(true);
    time += 60 * 60_000;
    expect(session.isUnlocked()).toBe(false);
  });

  it("stays locked when the lock write fails, and retries the write", async () => {
    const { session } = await startSession();
    await session.unlock(KEY);
    vi.spyOn(browser.storage.session, "set").mockRejectedValueOnce(
      new Error("failed"),
    );

    await expect(session.lock()).rejects.toThrow("failed");
    expect(session.isUnlocked()).toBe(false);
    expect(session.lockIncomplete()).toBe(true);
    // The alarm stays, so the old session cannot outlive its deadline.
    expect(await browser.alarms.get(LOCK_ALARM)).toBeDefined();

    await session.touch();
    expect(session.lockIncomplete()).toBe(false);
    expect(
      (await browser.storage.session.get("unlock")).unlock ?? null,
    ).toBeNull();
    expect(await browser.alarms.get(LOCK_ALARM)).toBeUndefined();
  });

  it("tells pages when a lock fails to save, and a second lock clears it", async () => {
    const { session } = await startSession();
    await session.unlock(KEY);
    const listener = vi.fn();
    session.onLockChange(listener);
    vi.spyOn(browser.storage.session, "set").mockRejectedValueOnce(
      new Error("failed"),
    );
    await expect(session.lock()).rejects.toThrow("failed");
    // Once for the lock, once for the failed write.
    expect(listener).toHaveBeenCalledTimes(2);
    expect(session.lockIncomplete()).toBe(true);

    await session.lock();
    expect(session.lockIncomplete()).toBe(false);
    expect(
      (await browser.storage.session.get("unlock")).unlock ?? null,
    ).toBeNull();
  });

  it("tells pages when a retry from the alarm completes a failed lock", async () => {
    const { session } = await startSession();
    await session.unlock(KEY);
    vi.spyOn(browser.storage.session, "set").mockRejectedValueOnce(
      new Error("failed"),
    );
    await expect(session.lock()).rejects.toThrow("failed");
    const listener = vi.fn();
    session.onLockChange(listener);

    await session.handleAlarm(LOCK_ALARM);
    expect(session.lockIncomplete()).toBe(false);
    expect(listener).toHaveBeenCalledOnce();
  });

  it("does not restore a session after a failed lock once its deadline passes", async () => {
    const first = await startSession();
    await first.session.unlock(KEY);
    vi.spyOn(browser.storage.session, "set").mockRejectedValueOnce(
      new Error("failed"),
    );
    await expect(first.session.lock()).rejects.toThrow("failed");

    time += 15 * MINUTE;
    const { session } = await startSession();
    expect(session.isUnlocked()).toBe(false);
  });

  it("does not let a lock retry erase an unlock that is still writing", async () => {
    const { session } = await startSession();
    await session.unlock(KEY);
    vi.spyOn(browser.storage.session, "set").mockRejectedValueOnce(
      new Error("failed"),
    );
    await expect(session.lock()).rejects.toThrow("failed");

    const unlocking = session.unlock(KEY);
    await session.touch();
    await session.handleAlarm(LOCK_ALARM);
    await unlocking;

    expect(session.isUnlocked()).toBe(true);
    expect((await browser.storage.session.get("unlock")).unlock).not.toBeNull();
    expect(await browser.alarms.get(LOCK_ALARM)).toBeDefined();
  });

  it("clears an old session when an unlock after a failed lock also fails", async () => {
    const { session } = await startSession();
    await session.unlock(KEY);
    vi.spyOn(browser.storage.session, "set")
      .mockRejectedValueOnce(new Error("lock failed"))
      .mockRejectedValueOnce(new Error("unlock failed"));
    await expect(session.lock()).rejects.toThrow("lock failed");
    await expect(session.unlock(KEY)).rejects.toThrow("unlock failed");

    await session.touch();
    expect(session.isUnlocked()).toBe(false);
    expect(
      (await browser.storage.session.get("unlock")).unlock ?? null,
    ).toBeNull();
  });

  it("does not let a new unlock cancel a lock write that is still failing", async () => {
    const { session } = await startSession();
    await session.unlock(KEY);
    vi.spyOn(browser.storage.session, "set").mockRejectedValueOnce(
      new Error("failed"),
    );
    await expect(session.lock()).rejects.toThrow("failed");

    await session.unlock(KEY);
    await session.touch();
    expect(session.isUnlocked()).toBe(true);
  });
});
