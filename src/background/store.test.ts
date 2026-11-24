import { beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { createStore, type Migration } from "./store";

beforeEach(() => fakeBrowser.reset());

async function loadedItem<T>(fallback: T, migrations: Migration[] = []) {
  const store = createStore({ migrations });
  const item = store.item("local", "thing", fallback);
  await store.load();
  return item;
}

describe("store items", () => {
  it("returns the fallback, then saved values", async () => {
    const item = await loadedItem({ count: 0 });
    expect(item.get()).toEqual({ count: 0 });

    await item.set({ count: 1 });
    expect(item.get()).toEqual({ count: 1 });
    expect(await browser.storage.local.get("thing")).toEqual({
      thing: { count: 1 },
    });
  });

  it("freezes values, and gives update a copy to edit", async () => {
    const item = await loadedItem({ list: [1] });
    expect(Object.isFrozen(item.get().list)).toBe(true);

    await item.update((draft) => {
      draft.list.push(2);
    });
    expect(item.get()).toEqual({ list: [1, 2] });
  });

  it("can set a nullable value to null", async () => {
    const item = await loadedItem<{ a: number } | null>({ a: 1 });
    await item.update(() => null);
    expect(item.get()).toBeNull();
  });

  it("runs writes one at a time", async () => {
    const item = await loadedItem({ count: 0 });
    await Promise.all(
      Array.from({ length: 5 }, () =>
        item.update((draft) => ({ count: draft.count + 1 })),
      ),
    );
    expect(item.get()).toEqual({ count: 5 });
  });

  it("keeps memory unchanged when a write fails, and keeps writing after it", async () => {
    const item = await loadedItem({ count: 0 });
    vi.spyOn(browser.storage.local, "set").mockRejectedValueOnce(
      new Error("disk full"),
    );

    await expect(item.set({ count: 1 })).rejects.toThrow("disk full");
    expect(item.get()).toEqual({ count: 0 });

    await item.set({ count: 2 });
    expect(item.get()).toEqual({ count: 2 });
  });

  it("commits several items in one write, or none of them", async () => {
    const store = createStore();
    const first = store.item("local", "first", 0);
    const second = store.item("local", "second", 0);
    await store.load();

    await store.commit(first.write(1), second.write(2));
    expect([first.get(), second.get()]).toEqual([1, 2]);
    expect(await browser.storage.local.get(["first", "second"])).toEqual({
      first: 1,
      second: 2,
    });

    vi.spyOn(browser.storage.local, "set").mockRejectedValueOnce(
      new Error("disk full"),
    );
    await expect(store.commit(first.write(3), second.write(4))).rejects.toThrow(
      "disk full",
    );
    expect([first.get(), second.get()]).toEqual([1, 2]);
  });

  it("refuses a commit across storage areas", async () => {
    const store = createStore();
    const local = store.item("local", "a", 0);
    const session = store.item("session", "b", 0);
    await store.load();
    await expect(
      store.commit(local.write(1), session.write(1)),
    ).rejects.toThrow();
  });

  it("reads saved values after a restart", async () => {
    const first = await loadedItem({ count: 0 });
    await first.set({ count: 7 });

    const second = await loadedItem({ count: 0 });
    expect(second.get()).toEqual({ count: 7 });
  });

  it("rejects reads before load and registration after it", async () => {
    const store = createStore();
    const item = store.item("local", "thing", 0);
    expect(() => item.get()).toThrow();
    await store.load();
    expect(() => store.item("local", "other", 0)).toThrow();
  });
});

describe("schema versions", () => {
  it("writes the current version on a new install", async () => {
    await loadedItem(0);
    expect(await browser.storage.local.get("schemaVersion")).toEqual({
      schemaVersion: 1,
    });
  });

  it("migrates old data in order and removes dropped keys", async () => {
    await browser.storage.local.set({ schemaVersion: 1, old: "a", thing: 1 });
    const migrations: Migration[] = [
      ({ old, ...rest }) => ({ ...rest, renamed: old }),
      (data) => ({ ...data, thing: (data.thing as number) + 1 }),
    ];

    const item = await loadedItem(0, migrations);

    expect(item.get()).toBe(2);
    expect(await browser.storage.local.get(null)).toEqual({
      schemaVersion: 3,
      renamed: "a",
      thing: 2,
    });
  });

  it("finishes removing dropped keys on the next start", async () => {
    await browser.storage.local.set({ schemaVersion: 1, old: "a" });
    const migrations: Migration[] = [({ old: _old, ...rest }) => rest];
    vi.spyOn(browser.storage.local, "remove").mockRejectedValueOnce(
      new Error("failed"),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await loadedItem(0, migrations);
    expect(await browser.storage.local.get(null)).toEqual({
      schemaVersion: 2,
      old: "a",
      pendingRemoval: ["old"],
    });

    await loadedItem(0, migrations);
    expect(await browser.storage.local.get(null)).toEqual({ schemaVersion: 2 });
  });

  it("refuses data from a newer wallet", async () => {
    await browser.storage.local.set({ schemaVersion: 2 });
    const store = createStore();
    store.item("local", "thing", 0);
    await expect(store.load()).rejects.toMatchObject({ code: "internal" });
  });
});
