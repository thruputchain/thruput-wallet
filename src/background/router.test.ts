import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { browser, type Browser } from "wxt/browser";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { WalletError } from "@/shared/errors";
import {
  createUiRequest,
  operations,
  type UiRequest,
  type WalletState,
} from "@/shared/messages";
import { createRouter, type Handlers } from "./router";

beforeEach(() => fakeBrowser.reset());

const state: WalletState = {
  hasVault: false,
  locked: true,
  lockIncomplete: false,
  autoLockMinutes: 15,
  stellarMode: false,
  accounts: [],
  selectedAccountId: null,
  network: {
    id: "futurenet",
    name: "Futurenet",
    kind: "futurenet",
    rpcUrl: "https://rpc.thruput.network",
    explorerUrl: null,
    networkHash: null,
    capabilities: [],
  },
  networks: [],
};

function setup(overrides: Partial<Handlers> = {}) {
  // Every handler returns the same state; these tests check routing only.
  const handlers = {
    ...Object.fromEntries(
      Object.keys(operations).map((op) => [op, vi.fn(async () => state)]),
    ),
    ...overrides,
  } as Handlers;
  const beforeHandle = vi.fn(async () => {});
  const afterChange = vi.fn();
  return {
    handlers,
    beforeHandle,
    afterChange,
    route: createRouter({ handlers, beforeHandle, afterChange }),
  };
}

const walletPage = (): Browser.runtime.MessageSender => ({
  id: browser.runtime.id,
  url: browser.runtime.getURL("/popup.html"),
});

describe("router", () => {
  it("runs a valid request from a wallet page", async () => {
    const { route, handlers, beforeHandle } = setup();
    const response = await route(
      createUiRequest("setAutoLock", { minutes: 5 }),
      walletPage(),
    );

    expect(response).toEqual({ ok: true, value: state });
    expect(handlers.setAutoLock).toHaveBeenCalledWith({ minutes: 5 });
    expect(beforeHandle).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "a content script",
      { id: browser.runtime.id, url: "https://example.com/" },
    ],
    [
      "another extension",
      { id: "other", url: "chrome-extension://other/popup.html" },
    ],
    ["an unknown sender", {}],
  ])("rejects %s", async (_name, sender) => {
    const { route, handlers, beforeHandle } = setup();
    const response = await route(createUiRequest("lock", undefined), sender);

    expect(response).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(handlers.lock).not.toHaveBeenCalled();
    expect(beforeHandle).not.toHaveBeenCalled();
  });

  it("counts only user actions as activity, not reads that pages make on their own", async () => {
    const { route, beforeHandle } = setup();
    await route(createUiRequest("getNetworkStatus", {}), walletPage());
    await route(createUiRequest("getState", undefined), walletPage());
    await route(createUiRequest("getApproval", { id: "x" }), walletPage());
    expect(beforeHandle).not.toHaveBeenCalled();
    await route(createUiRequest("lock", undefined), walletPage());
    expect(beforeHandle).toHaveBeenCalledOnce();
  });

  it("announces changes, but not reads or failures", async () => {
    const { route, afterChange } = setup({
      selectNetwork: async () => {
        throw new WalletError("invalidInput", "Unknown network");
      },
    });
    await route(createUiRequest("getState", undefined), walletPage());
    await route(
      createUiRequest("exportMnemonic", { password: "x" }),
      walletPage(),
    );
    await route(createUiRequest("selectNetwork", { id: "x" }), walletPage());
    expect(afterChange).not.toHaveBeenCalled();
    await route(createUiRequest("lock", undefined), walletPage());
    expect(afterChange).toHaveBeenCalledOnce();
  });

  it("runs the operation when recording activity fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { handlers } = setup();
    const failing = createRouter({
      handlers,
      beforeHandle: async () => {
        throw new Error("storage failed");
      },
    });

    const response = await failing(
      createUiRequest("lock", undefined),
      walletPage(),
    );
    expect(response).toEqual({ ok: true, value: state });
    expect(handlers.lock).toHaveBeenCalledOnce();
  });

  it("rejects an unknown operation", async () => {
    const { route } = setup();
    const request = {
      ...createUiRequest("lock", undefined),
      op: "toString",
    } as unknown;
    const response = await route(request as UiRequest, walletPage());
    expect(response).toMatchObject({
      ok: false,
      error: { code: "unknownOperation" },
    });
  });

  it("sets Stellar mode, and refuses a value that is not a boolean", async () => {
    const { route, handlers } = setup();
    expect(
      await route(
        createUiRequest("setStellarMode", { enabled: true }),
        walletPage(),
      ),
    ).toMatchObject({ ok: true });
    expect(handlers.setStellarMode).toHaveBeenCalledWith({ enabled: true });
    const response = await route(
      {
        ...createUiRequest("setStellarMode", { enabled: true }),
        input: { enabled: "yes" },
      } as UiRequest,
      walletPage(),
    );
    expect(response).toMatchObject({
      ok: false,
      error: { code: "invalidInput" },
    });
    expect(handlers.setStellarMode).toHaveBeenCalledOnce();
  });

  it.each([{ minutes: 7 }, { minutes: 5, extra: true }, undefined])(
    "rejects invalid input %j",
    async (input) => {
      const { route, handlers } = setup();
      const request = {
        ...createUiRequest("setAutoLock", { minutes: 5 }),
        input,
      } as UiRequest;
      const response = await route(request, walletPage());

      expect(response).toMatchObject({
        ok: false,
        error: { code: "invalidInput" },
      });
      expect(handlers.setAutoLock).not.toHaveBeenCalled();
    },
  );

  it("returns wallet errors from handlers", async () => {
    const { route } = setup({
      lock: async () => {
        throw new WalletError("locked", "Unlock the wallet first");
      },
    });
    const response = await route(
      createUiRequest("lock", undefined),
      walletPage(),
    );
    expect(response).toEqual({
      ok: false,
      error: { code: "locked", message: "Unlock the wallet first" },
    });
  });

  it("hides the details of unexpected errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { route } = setup({
      lock: async () => {
        throw new Error("secret detail");
      },
    });
    const response = await route(
      createUiRequest("lock", undefined),
      walletPage(),
    );

    expect(response).toMatchObject({ ok: false, error: { code: "internal" } });
    expect(JSON.stringify(response)).not.toContain("secret detail");
  });
});

describe("router, on any message", () => {
  const ops = Object.keys(operations);
  const request = fc.oneof(
    fc.anything(),
    fc.record({
      op: fc.oneof(
        fc.constantFrom(...ops, "__proto__", "toString"),
        fc.string(),
      ),
      input: fc.anything(),
    }),
  );

  it("never runs a handler for another sender", async () => {
    const sender = fc.record(
      {
        id: fc.oneof(fc.constant(browser.runtime.id), fc.string()),
        url: fc.oneof(
          fc.webUrl(),
          fc.string(),
          fc.constant(`chrome-extension://other/popup.html`),
        ),
      },
      { requiredKeys: [] },
    );
    await fc.assert(
      fc.asyncProperty(request, sender, async (message, from) => {
        const { route, handlers } = setup();
        const response = await route(message as UiRequest, from);
        expect(response).toMatchObject({
          ok: false,
          error: { code: "forbidden" },
        });
        for (const handler of Object.values(handlers))
          expect(handler).not.toHaveBeenCalled();
      }),
      { numRuns: 500 },
    );
  });

  it("answers any message from a wallet page, and runs only checked input", async () => {
    await fc.assert(
      fc.asyncProperty(request, async (message) => {
        const { route, handlers } = setup();
        const response = await route(message as UiRequest, walletPage());
        const called = Object.entries(handlers).filter(
          ([, handler]) => vi.mocked(handler).mock.calls.length > 0,
        );
        if (response.ok) expect(called).toHaveLength(1);
        else expect(called).toHaveLength(0);
      }),
      { numRuns: 1_000 },
    );
  });
});
