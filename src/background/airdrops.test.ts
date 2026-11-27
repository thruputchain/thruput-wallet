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
    request.mockRejectedValue(new Error("offline"));
    await expect(airdrops.request(ACCOUNT)).rejects.toThrow("Ask again later");
    expect(request).toHaveBeenCalledOnce();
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

  it("forgets unfinished requests on a network that was reset", async () => {
    const { airdrops, request } = await start();
    request.mockRejectedValueOnce(stopped());
    await expect(airdrops.request(ACCOUNT)).rejects.toThrow();
    selected.networkHash = "11111111111111111111111111111111";
    await airdrops.endNetwork("local");
    selected.networkHash = HASH;
    expect(airdrops.hasUnfinished(ACCOUNT)).toBe(false);
  });
});
