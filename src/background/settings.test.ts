import { beforeEach, describe, expect, it } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { createSettings } from "./settings";
import { createStore } from "./store";

beforeEach(() => fakeBrowser.reset());

describe("settings", () => {
  it("shows base58 addresses until the user turns Stellar mode on", async () => {
    const store = createStore();
    const settings = createSettings(store);
    await store.load();
    expect(settings.get()).toEqual({ autoLockMinutes: 15, stellarMode: false });

    await settings.setStellarMode(true);
    const again = createStore();
    const reloaded = createSettings(again);
    await again.load();
    expect(reloaded.get().stellarMode).toBe(true);
  });

  it("reads settings saved before Stellar mode existed", async () => {
    await fakeBrowser.storage.local.set({ settings: { autoLockMinutes: 60 } });
    const store = createStore();
    const settings = createSettings(store);
    await store.load();
    expect(settings.get()).toEqual({ autoLockMinutes: 60, stellarMode: false });
  });
});
