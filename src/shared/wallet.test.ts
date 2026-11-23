import { beforeEach, describe, expect, it } from "vitest";
import { browser } from "wxt/browser";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { callWallet } from "./wallet";

beforeEach(() => fakeBrowser.reset());

describe("callWallet", () => {
  it("returns the background's value", async () => {
    browser.runtime.onMessage.addListener((_message, _sender, sendResponse) => {
      sendResponse({ ok: true, value: { locked: true, autoLockMinutes: 15 } });
      return true;
    });
    await expect(callWallet("getState")).resolves.toEqual({
      locked: true,
      autoLockMinutes: 15,
    });
  });

  it("rejects with the background's wallet error", async () => {
    browser.runtime.onMessage.addListener((_message, _sender, sendResponse) => {
      sendResponse({ ok: false, error: { code: "locked", message: "Locked" } });
      return true;
    });
    await expect(callWallet("lock")).rejects.toMatchObject({
      name: "WalletError",
      code: "locked",
    });
  });

  it("rejects with `unavailable` when the background cannot be reached", async () => {
    await expect(callWallet("getState")).rejects.toMatchObject({
      name: "WalletError",
      code: "unavailable",
    });
  });
});
