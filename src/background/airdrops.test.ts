import {
  addressFromBase58,
  createThruputClient,
  defineCluster,
  ThruputError,
  toHex0x,
  type AirdropResponse,
  type CoreThruputClient,
  type FundingStoppedContext,
} from "@thruputchain/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const stopped = (lastResponse?: AirdropResponse) =>
  new ThruputError("fundingStopped", "stopped", {
    context: {
      request: {
        recipient: new Uint8Array(32),
        clientNonce: new Uint8Array(32),
        networkHash: new Uint8Array(32),
      },
      ...(lastResponse !== undefined && { lastResponse }),
    } satisfies FundingStoppedContext,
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
          context: { kind: "network" },
        }),
      }),
      "does not match",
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
        recipient: addressFromBase58(ACCOUNT),
        retryAfterSeconds: 30n,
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

/**
 * The real SDK `requestAirdrop` against a fake HTTP endpoint, so that each
 * failure has the shape the SDK really gives it.
 */
describe("airdrops with the SDK", () => {
  const OTHER_HASH = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM";
  const METHODS = [
    "faucet_requestAirdrop",
    "getNetworkInfo",
    "getTransactionReceipt",
    "getTransactionStatus",
    "getVersionInfo",
  ];
  let served: { networkHash: string; methods: string[] };
  let faucetCalls: number;

  beforeEach(() => {
    served = { networkHash: HASH, methods: METHODS };
    faucetCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: string }) => {
        const { id, method } = JSON.parse(init.body) as {
          id: number;
          method: string;
        };
        const results: Record<string, unknown> = {
          getVersionInfo: {
            wireFormat: "14.7.0",
            supportedMethods: served.methods,
            implementation: "0.48.0",
            commitHash: "78e09ba6d3cc29cf0b6ab711f190469dfcc8c207",
            releaseVersion: "0.1.38",
            bundleManifestDigest:
              "sha256:3e2c5608d6a84b0da2079ea32da1a4ec2962d9835d9ae808340e9e74af10df66",
          },
          getNetworkInfo: { networkHash: served.networkHash },
          // The faucet is busy: no transaction yet.
          faucet_requestAirdrop: {
            attemptStatus: "pending",
            recipient: ACCOUNT,
            rawAmount: "100000000",
            retryAfterSeconds: "30",
          },
        };
        if (method === "faucet_requestAirdrop") faucetCalls++;
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id, result: results[method] }),
          { headers: { "content-type": "application/json" } },
        );
      }),
    );
  });

  afterEach(() => vi.unstubAllGlobals());

  async function startWithSdk() {
    const client = await createThruputClient({
      cluster: defineCluster({
        rpcUrl: "https://rpc.example/",
        capabilities: [],
      }),
    });
    const store = createStore();
    const airdrops = createAirdrops({
      store,
      networks: {
        selected: () => selected,
        list: () => [selected],
        client: async () => client,
      } as unknown as NetworksModule,
    });
    await store.load();
    return airdrops;
  }

  it("says the faucet is not available when the endpoint does not list it", async () => {
    served.methods = METHODS.filter((m) => m !== "faucet_requestAirdrop");
    const airdrops = await startWithSdk();
    await expect(airdrops.request(ACCOUNT)).rejects.toThrow("not available");
    // The SDK refused before the faucet, from the endpoint's method list.
    expect(faucetCalls).toBe(0);
    expect(airdrops.hasUnfinished(ACCOUNT)).toBe(false);
  });

  it("does not ask the faucet of another network", async () => {
    const airdrops = await startWithSdk();
    served.networkHash = OTHER_HASH;
    await expect(airdrops.request(ACCOUNT)).rejects.toThrow("does not match");
    expect(faucetCalls).toBe(0);
    expect(airdrops.hasUnfinished(ACCOUNT)).toBe(false);
  });

  it("keeps the nonce while the faucet is busy, and says when to ask again", async () => {
    const airdrops = await startWithSdk();
    await expect(airdrops.request(ACCOUNT)).rejects.toThrow(
      "Ask again in 30 seconds",
    );
    expect(faucetCalls).toBe(1);
    expect(airdrops.hasUnfinished(ACCOUNT)).toBe(true);
  });
});
