import {
  ThruputError,
  toHex0x,
  type CoreThruputClient,
} from "@thruputchain/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { createAirdrops } from "./airdrops";
import type { NetworksModule } from "./networks";
import { createStore } from "./store";

const HASH = "DFizVugYrvktaiKivvCx2P1ApArLuyYmH6vN3HN7FcNT";
const ACCOUNT = "BHfqrDnWrT259PjciruPMzWQuHRS8c5ebK34PqpAtLig";

let selected: {
  id: string;
  name: string;
  networkHash: string | null;
  capabilities: string[];
};

beforeEach(() => {
  fakeBrowser.reset();
  selected = {
    id: "local",
    name: "Local",
    networkHash: HASH,
    capabilities: ["airdrop"],
  };
});

async function start() {
  const store = createStore();
  const request = vi.fn();
  const airdrops = createAirdrops({
    store,
    networks: {
      selected: () => selected,
      list: () => [selected],
      client: async () => ({}) as CoreThruputClient,
    } as unknown as NetworksModule,
    request,
  });
  await store.load();
  const saved = async () =>
    ((await fakeBrowser.storage.local.get("airdrops")).airdrops ?? []) as {
      nonce: string;
    }[];
  return { airdrops, request, saved };
}

const stopped = (lastResponse?: unknown) =>
  new ThruputError("fundingStopped", "stopped", {
    context: {
      request: {
        recipient: new Uint8Array(32),
        clientNonce: new Uint8Array(32),
        networkHash: new Uint8Array(32),
      },
      ...(lastResponse !== undefined && { lastResponse }),
    } as never,
  });

describe("airdrops", () => {
  it("saves the nonce before the request, and clears it after a success", async () => {
    const { airdrops, request, saved } = await start();
    let before: { nonce: string }[] = [];
    request.mockImplementation(async (_client, { clientNonce }) => {
      before = await saved();
      expect(before[0]!.nonce).toBe(toHex0x(clientNonce));
      return { rawAmount: 100_000_000n };
    });
    expect(await airdrops.request(ACCOUNT)).toEqual({ amount: "100000000" });
    expect(before).toHaveLength(1);
    expect(await saved()).toEqual([]);
    expect(airdrops.hasUnfinished(ACCOUNT)).toBe(false);
  });

  it("keeps the nonce after an unclear result, and uses it for the next request", async () => {
    const { airdrops, request } = await start();
    request.mockRejectedValueOnce(stopped());
    await expect(airdrops.request(ACCOUNT)).rejects.toThrow(
      "cannot fund twice",
    );
    expect(airdrops.hasUnfinished(ACCOUNT)).toBe(true);

    request.mockResolvedValueOnce({ rawAmount: 5n });
    await airdrops.request(ACCOUNT);
    const [first, second] = request.mock.calls.map(([, options]) =>
      toHex0x(options.clientNonce),
    );
    expect(second).toBe(first);
    expect(airdrops.hasUnfinished(ACCOUNT)).toBe(false);
  });

  it("never repeats a request by itself", async () => {
    const { airdrops, request } = await start();
    request.mockRejectedValue(stopped());
    await expect(airdrops.request(ACCOUNT)).rejects.toThrow();
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "the faucet was never called",
      new Error("missing method"),
      "not available",
    ],
    [
      "the node is on another chain",
      Object.assign(stopped(), {
        cause: new ThruputError("rpcIncompatible", "network", {
          context: { kind: "network" } as never,
        }),
      }),
      "does not match",
    ],
    [
      "the node stopped advertising the faucet",
      Object.assign(stopped(), {
        cause: new ThruputError("rpcIncompatible", "method", {
          context: { kind: "method" } as never,
        }),
      }),
      "not available",
    ],
    [
      "the receipt proves the transfer failed",
      Object.assign(stopped(), {
        transaction: {
          hash: new Uint8Array(32),
          outcome: "failed",
          reason: "aborted",
        },
      }),
      "transfer failed",
    ],
  ])("forgets the nonce when %s", async (_, error, message) => {
    const { airdrops, request, saved } = await start();
    request.mockRejectedValueOnce(error);
    await expect(airdrops.request(ACCOUNT)).rejects.toThrow(message);
    expect(await saved()).toEqual([]);
    expect(airdrops.hasUnfinished(ACCOUNT)).toBe(false);
  });

  it("keeps one attempt per chain, even across network records", async () => {
    const { airdrops, request } = await start();
    request.mockRejectedValueOnce(stopped());
    await expect(airdrops.request(ACCOUNT)).rejects.toThrow();
    // Another record for the same node, such as localhost and 127.0.0.1.
    selected = { ...selected, id: "local-2", name: "Local again" };
    expect(airdrops.hasUnfinished(ACCOUNT)).toBe(true);
    request.mockResolvedValueOnce({ rawAmount: 1n });
    await airdrops.request(ACCOUNT);
    const [first, second] = request.mock.calls.map(([, options]) =>
      toHex0x(options.clientNonce),
    );
    expect(second).toBe(first);
  });

  it("does not ask the faucet after the session ends", async () => {
    const { airdrops, request, saved } = await start();
    await expect(
      airdrops.request(ACCOUNT, () => {
        throw new Error("locked");
      }),
    ).rejects.toThrow("locked");
    expect(request).not.toHaveBeenCalled();
    expect(await saved()).toEqual([]);
  });

  it("starts a new request when the user abandons the old one", async () => {
    const { airdrops, request } = await start();
    request.mockRejectedValueOnce(stopped());
    await expect(airdrops.request(ACCOUNT)).rejects.toThrow();
    await airdrops.abandon(ACCOUNT);
    expect(airdrops.hasUnfinished(ACCOUNT)).toBe(false);
  });

  it("still reports a success when the clear fails", async () => {
    const { airdrops, request } = await start();
    const set = vi.spyOn(fakeBrowser.storage.local, "set");
    request.mockImplementationOnce(async () => {
      // The nonce is saved. The write that clears it fails.
      set.mockRejectedValueOnce(new Error("disk full"));
      return { rawAmount: 7n };
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(airdrops.request(ACCOUNT)).resolves.toEqual({ amount: "7" });
  });

  it("says when the faucet asks to wait", async () => {
    const { airdrops, request } = await start();
    request.mockRejectedValue(
      stopped({
        attemptStatus: "pending",
        retryAfterSeconds: 30,
        rawAmount: 1n,
      }),
    );
    await expect(airdrops.request(ACCOUNT)).rejects.toThrow("in 30 seconds");
  });

  it("runs one request at a time for an account", async () => {
    const { airdrops, request } = await start();
    let finish!: (value: unknown) => void;
    request.mockImplementationOnce(
      () => new Promise((resolve) => (finish = resolve)),
    );
    const first = airdrops.request(ACCOUNT);
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    await expect(airdrops.request(ACCOUNT)).rejects.toThrow("in progress");
    finish({ rawAmount: 1n });
    await first;
  });

  it("refuses a network with no faucet", async () => {
    selected.capabilities = [];
    const { airdrops, request } = await start();
    expect(airdrops.available()).toBe(false);
    await expect(airdrops.request(ACCOUNT)).rejects.toThrow(
      "no test-token faucet",
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("forgets unfinished requests on chains that no network uses", async () => {
    const { airdrops, request } = await start();
    request.mockRejectedValueOnce(stopped());
    await expect(airdrops.request(ACCOUNT)).rejects.toThrow();
    await airdrops.endNetwork();
    expect(airdrops.hasUnfinished(ACCOUNT)).toBe(true); // Still in use.

    const reset = {
      ...selected,
      networkHash: "11111111111111111111111111111111",
    };
    const before = selected;
    selected = reset;
    await airdrops.endNetwork();
    selected = before;
    expect(airdrops.hasUnfinished(ACCOUNT)).toBe(false);
  });
});
