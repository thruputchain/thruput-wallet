import {
  FUTURENET_RPC_URL,
  isThruputError,
  ThruputError,
  type CoreThruputClient,
} from "@thruputchain/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { fakeBrowser } from "wxt/testing/fake-browser";
import {
  connectRpc,
  createNetworks,
  isNetworkChange,
  type RpcIdentity,
} from "./networks";
import { createSession } from "./session";
import { createSettings } from "./settings";
import { createStore } from "./store";

const HASH_A = "11111111111111111111111111111112";
const HASH_B = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM";
const CUSTOM_URL = "https://rpc.example.com/";

interface Endpoint {
  networkHash: string;
  airdrop: boolean;
  down?: boolean;
  /** Delays `refresh` until it resolves, to order a race. */
  refreshGate?: Promise<void>;
  /** The endpoint stopped advertising a method that the client needs. */
  methodGone?: boolean;
}

let endpoints: Record<string, Endpoint>;
let time = 0;

/** A fake RPC: the SDK's pin check and discovery refresh, without HTTP. */
async function connectFake(
  rpcUrl: string,
  pin: string | null,
): Promise<RpcIdentity> {
  const endpoint = endpoints[rpcUrl];
  if (!endpoint || endpoint.down) throw new Error("fetch failed");
  if (endpoint.methodGone)
    throw new ThruputError("rpcIncompatible", "A method is missing", {
      context: { kind: "method" },
    });
  if (pin !== null && pin !== endpoint.networkHash) throw networkChange();
  const connected = endpoint.networkHash;
  return {
    client: { rpcUrl } as unknown as CoreThruputClient,
    networkHash: connected,
    faucet: endpoint.airdrop,
    refresh: async () => {
      if (endpoint.refreshGate) await endpoint.refreshGate;
      if (endpoint.down) throw new Error("fetch failed");
      if (endpoint.methodGone)
        throw new ThruputError("rpcIncompatible", "A method is missing", {
          context: { kind: "method" },
        });
      if (endpoint.networkHash !== connected) throw networkChange();
    },
  };
}

/** What the SDK throws when an endpoint is not on the pinned network. */
const networkChange = () =>
  new ThruputError("rpcIncompatible", "RPC network identity does not match", {
    context: { kind: "network" },
  });
const connect = vi.fn(connectFake);

beforeEach(() => {
  vi.restoreAllMocks();
  fakeBrowser.reset();
  connect.mockClear();
  time = 1_000_000;
  endpoints = {
    [FUTURENET_RPC_URL]: { networkHash: HASH_A, airdrop: true },
    [CUSTOM_URL]: { networkHash: HASH_B, airdrop: false },
  };
});

async function start({ unlocked = true } = {}) {
  const store = createStore();
  const settings = createSettings(store);
  const session = createSession({ store, settings });
  const networks = createNetworks({
    store,
    session,
    connect,
    now: () => time,
  });
  await store.load();
  await session.restore();
  if (unlocked) await session.unlock(new Uint8Array(32));
  return { networks, session };
}

describe("built-in networks", () => {
  it("starts on Futurenet, with a fixed local hash", async () => {
    const { networks } = await start();
    expect(networks.selected()).toMatchObject({
      id: "futurenet",
      networkHash: null,
      capabilities: ["airdrop"],
    });
    expect(networks.list().find((n) => n.id === "local")).toMatchObject({
      rpcUrl: "http://127.0.0.1:9545",
      networkHash: "11111111111111111111111111111111",
    });
  });

  it("learns the Futurenet hash on first use, then pins it", async () => {
    const { networks } = await start();
    await networks.client();

    expect(networks.selected().networkHash).toBe(HASH_A);
    expect(connect).toHaveBeenLastCalledWith(FUTURENET_RPC_URL, HASH_A);
    const after = await start({ unlocked: false });
    expect(after.networks.selected().networkHash).toBe(HASH_A);
  });

  it("reports the first saved Futurenet hash, once", async () => {
    const store = createStore();
    const settings = createSettings(store);
    const session = createSession({ store, settings });
    const onPinLearned = vi.fn();
    const networks = createNetworks({ store, session, connect, onPinLearned });
    await store.load();

    await networks.status();
    await networks.status();
    expect(onPinLearned).toHaveBeenCalledOnce();
  });

  it("reuses one connection per network and pin", async () => {
    const { networks } = await start();
    await networks.client();
    const calls = connect.mock.calls.length;
    await networks.client();
    await networks.client();
    expect(connect.mock.calls.length).toBe(calls);
  });
});

describe("connect", () => {
  it("returns the client with its network, and allows the first Futurenet hash", async () => {
    const { networks } = await start();
    const { network } = await networks.connect();
    expect(network).toMatchObject({ id: "futurenet", networkHash: HASH_A });
  });

  it("refuses a client when the selection changes while it connects", async () => {
    const { networks } = await start();
    await networks.client(); // Learn the Futurenet hash first.
    await networks.add({
      name: "Custom",
      rpcUrl: CUSTOM_URL,
      networkHash: HASH_B,
    });
    expect(networks.selected().rpcUrl).toBe(CUSTOM_URL);
    // A fresh connection for the custom network is slow.
    let release: (() => void) | undefined;
    connect.mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (release = resolve));
      return connectFake(...args);
    });
    const connecting = networks.connect();
    await vi.waitFor(() => expect(release).toBeDefined());
    await networks.select("futurenet");
    release!();
    await expect(connecting).rejects.toMatchObject({ code: "networkChanged" });
  });
});

describe("resets", () => {
  it("detects a new identity and refuses the old pin until the user confirms", async () => {
    const { networks, session } = await start();
    await networks.client();
    endpoints[FUTURENET_RPC_URL]!.networkHash = HASH_B;

    expect(await networks.status()).toEqual({
      status: "changed",
      networkHash: HASH_B,
    });
    await expect(networks.client()).rejects.toMatchObject({
      code: "networkChanged",
    });

    const listener = vi.fn();
    networks.onNetworkEnded(listener);
    const epoch = session.epoch();
    await expect(
      networks.confirmReset("futurenet", HASH_A),
    ).rejects.toMatchObject({ code: "networkChanged" });

    await networks.confirmReset("futurenet", HASH_B);
    expect(networks.selected().networkHash).toBe(HASH_B);
    expect(listener).toHaveBeenCalledWith("futurenet");
    expect(session.epoch()).toBeGreaterThan(epoch);
    await expect(networks.client()).resolves.toBeDefined();
  });

  it("reports a reset that a new connection finds as a change", async () => {
    const before = await start();
    await before.networks.client();
    endpoints[FUTURENET_RPC_URL]!.networkHash = HASH_B;

    // A restarted background has no cached client: the pinned connection
    // itself fails.
    const { networks } = await start();
    await expect(networks.client()).rejects.toMatchObject({
      code: "networkChanged",
    });
  });
});

/**
 * The real SDK client against a fake HTTP endpoint, with Futurenet's
 * discovery answers. It checks what `connectRpc` and `isNetworkChange` rely
 * on, not what the fake above assumes.
 */
describe("connectRpc with the SDK", () => {
  const METHODS = [
    "faucet_requestAirdrop",
    "getBalance",
    "getNetworkInfo",
    "getVersionInfo",
  ];
  let served: { networkHash: string; methods: string[] };

  beforeEach(() => {
    served = { networkHash: HASH_A, methods: METHODS };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: string }) => {
        const { id, method } = JSON.parse(init.body) as {
          id: number;
          method: string;
        };
        const result =
          method === "getVersionInfo"
            ? {
                wireFormat: "14.7.0",
                supportedMethods: served.methods,
                implementation: "0.48.0",
                commitHash: "78e09ba6d3cc29cf0b6ab711f190469dfcc8c207",
                releaseVersion: "0.1.38",
                bundleManifestDigest:
                  "sha256:3e2c5608d6a84b0da2079ea32da1a4ec2962d9835d9ae808340e9e74af10df66",
              }
            : { networkHash: served.networkHash };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
          headers: { "content-type": "application/json" },
        });
      }),
    );
  });

  afterEach(() => vi.unstubAllGlobals());

  it("reports the faucet from the advertised methods", async () => {
    expect((await connectRpc(CUSTOM_URL, null)).faucet).toBe(true);
    // A network without the faucet still connects.
    served.methods = METHODS.filter((m) => m !== "faucet_requestAirdrop");
    expect((await connectRpc(CUSTOM_URL, HASH_A)).faucet).toBe(false);
  });

  it("reports another network at connection as a network change", async () => {
    served.networkHash = HASH_B;
    const error = await connectRpc(CUSTOM_URL, HASH_A).catch((e) => e);
    expect(isNetworkChange(error)).toBe(true);
  });

  it("reports a reset at refresh as a network change", async () => {
    const identity = await connectRpc(CUSTOM_URL, HASH_A);
    await expect(identity.refresh()).resolves.toBeUndefined();
    served.networkHash = HASH_B;
    const error = await identity.refresh().catch((e) => e);
    expect(isNetworkChange(error)).toBe(true);
  });

  it("does not report a missing method as a network change", async () => {
    served.methods = METHODS.filter((m) => m !== "getNetworkInfo");
    const error = await connectRpc(CUSTOM_URL, HASH_A).catch((e) => e);
    expect(isThruputError(error, "rpcIncompatible")).toBe(true);
    expect(isNetworkChange(error)).toBe(false);
  });
});

describe("incompatible networks", () => {
  it("says that an endpoint that answers runs an RPC the wallet does not support", async () => {
    const { networks } = await start();
    endpoints[FUTURENET_RPC_URL]!.methodGone = true;
    expect(await networks.status()).toMatchObject({
      status: "unreachable",
      message: expect.stringContaining("does not support"),
    });
    await expect(networks.client()).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("does not support"),
    });
    await expect(networks.preview(CUSTOM_URL)).resolves.toBeDefined();
  });
});

describe("unreachable networks", () => {
  it("reports the failure, and connects again later", async () => {
    const { networks } = await start();
    await networks.client();
    endpoints[CUSTOM_URL]!.down = true;
    endpoints["http://127.0.0.1:9545"] = {
      networkHash: "11111111111111111111111111111111",
      airdrop: true,
      down: true,
    };
    await networks.select("local");

    expect(await networks.status()).toMatchObject({ status: "unreachable" });
    await expect(networks.client()).rejects.toMatchObject({
      code: "unavailable",
    });

    endpoints["http://127.0.0.1:9545"]!.down = false;
    await expect(networks.client()).resolves.toBeDefined();
  });
});

describe("custom networks", () => {
  it("previews, adds and selects a network with the hash the user saw", async () => {
    const { networks, session } = await start();
    const preview = await networks.preview("https://rpc.example.com#ignored");
    expect(preview).toEqual({
      rpcUrl: CUSTOM_URL,
      networkHash: HASH_B,
      capabilities: [],
    });

    const epoch = session.epoch();
    await networks.add({
      name: " Private ",
      rpcUrl: CUSTOM_URL,
      networkHash: HASH_B,
    });
    expect(networks.selected()).toMatchObject({
      name: "Private",
      kind: "custom",
      rpcUrl: CUSTOM_URL,
      networkHash: HASH_B,
      capabilities: [],
      explorerUrl: null,
    });
    expect(session.epoch()).toBeGreaterThan(epoch);
  });

  it("reads the faucet from discovery, in one connection", async () => {
    const { networks } = await start();
    endpoints[CUSTOM_URL]!.airdrop = true;
    expect(await networks.preview(CUSTOM_URL)).toMatchObject({
      capabilities: ["airdrop"],
    });
    expect(connect).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledWith(CUSTOM_URL, null);
  });

  it("refuses a network whose hash changed after the preview", async () => {
    const { networks } = await start();
    await expect(
      networks.add({
        name: "Private",
        rpcUrl: CUSTOM_URL,
        networkHash: HASH_A,
      }),
    ).rejects.toMatchObject({ code: "networkChanged" });
    expect(networks.list()).toHaveLength(2);
  });

  it.each([
    ["plain HTTP to a remote host", "http://rpc.example.com"],
    ["a user name", "https://user:pass@rpc.example.com"],
    ["a non-HTTP URL", "ftp://rpc.example.com"],
    ["text that is not a URL", "rpc example"],
    ["a built-in network", "https://rpc.thruput.network/"],
  ])("rejects %s", async (_name, rpcUrl) => {
    const { networks } = await start();
    await expect(networks.preview(rpcUrl)).rejects.toMatchObject({
      code: "invalidInput",
    });
  });

  it("allows plain HTTP on this computer", async () => {
    const { networks } = await start();
    endpoints["http://localhost:9600/"] = {
      networkHash: HASH_B,
      airdrop: true,
    };
    expect(await networks.preview("http://localhost:9600")).toMatchObject({
      capabilities: ["airdrop"],
    });
  });

  it("removes a custom network and falls back to Futurenet", async () => {
    const { networks } = await start();
    await networks.add({
      name: "Private",
      rpcUrl: CUSTOM_URL,
      networkHash: HASH_B,
    });
    const { id } = networks.selected();

    await networks.remove(id);
    expect(networks.selected().id).toBe("futurenet");
    expect(networks.list().some((n) => n.id === id)).toBe(false);
    await expect(networks.remove("futurenet")).rejects.toMatchObject({
      code: "invalidInput",
    });
  });

  it("allows at most 16 custom networks", async () => {
    const { networks } = await start();
    for (let i = 0; i < 16; i++) {
      const rpcUrl = `https://rpc${i}.example.com/`;
      endpoints[rpcUrl] = { networkHash: HASH_B, airdrop: false };
      await networks.add({ name: `N${i}`, rpcUrl, networkHash: HASH_B });
    }
    endpoints["https://more.example.com/"] = {
      networkHash: HASH_B,
      airdrop: false,
    };
    await expect(
      networks.add({
        name: "More",
        rpcUrl: "https://more.example.com",
        networkHash: HASH_B,
      }),
    ).rejects.toMatchObject({ code: "invalidInput" });
  });
});

describe("selection", () => {
  it("needs an unlocked wallet and a known network, and starts a new epoch", async () => {
    const locked = await start({ unlocked: false });
    await expect(locked.networks.select("local")).rejects.toMatchObject({
      code: "locked",
    });

    const { networks, session } = await start();
    await expect(networks.select("nope")).rejects.toMatchObject({
      code: "invalidInput",
    });
    const epoch = session.epoch();
    await networks.select("local");
    expect(networks.selected().id).toBe("local");
    expect(session.epoch()).toBeGreaterThan(epoch);
  });
});

describe("edits", () => {
  it("never pins Futurenet from a connection after a failed first check", async () => {
    const { networks } = await start();
    endpoints[FUTURENET_RPC_URL]!.down = true;
    await expect(networks.client()).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(networks.selected().networkHash).toBeNull();
    expect(connect.mock.calls.every(([, pin]) => pin === null)).toBe(true);

    endpoints[FUTURENET_RPC_URL]!.down = false;
    await networks.client();
    expect(networks.selected().networkHash).toBe(HASH_A);
  });

  it("keeps the selection valid when a removal and a selection overlap", async () => {
    const { networks } = await start();
    await networks.add({
      name: "Private",
      rpcUrl: CUSTOM_URL,
      networkHash: HASH_B,
    });
    const { id } = networks.selected();
    await networks.select("futurenet");

    const removing = networks.remove(id);
    const selecting = networks.select(id);
    await removing;
    await expect(selecting).rejects.toMatchObject({ code: "invalidInput" });
    expect(networks.selected().id).toBe("futurenet");
  });

  it("refuses the same RPC URL twice", async () => {
    const { networks } = await start();
    const input = { name: "Private", rpcUrl: CUSTOM_URL, networkHash: HASH_B };
    await networks.add(input);
    await networks.select("futurenet");
    await expect(
      networks.add({ ...input, name: "Other" }),
    ).rejects.toMatchObject({ code: "invalidInput" });
    await expect(networks.preview(CUSTOM_URL)).rejects.toMatchObject({
      code: "invalidInput",
    });
  });

  it("refuses a name that is already used, in any case", async () => {
    const { networks } = await start();
    await expect(
      networks.add({
        name: "futurenet",
        rpcUrl: CUSTOM_URL,
        networkHash: HASH_B,
      }),
    ).rejects.toMatchObject({ code: "invalidInput" });
    await expect(
      networks.add({
        name: "x".repeat(33),
        rpcUrl: CUSTOM_URL,
        networkHash: HASH_B,
      }),
    ).rejects.toMatchObject({ code: "invalidInput" });
  });

  it("adds a network once when two adds overlap", async () => {
    const { networks } = await start();
    const input = { name: "Private", rpcUrl: CUSTOM_URL, networkHash: HASH_B };
    const results = await Promise.allSettled([
      networks.add(input),
      networks.add(input),
    ]);
    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(networks.list().filter((n) => n.kind === "custom")).toHaveLength(1);
  });

  it("drops an add when the wallet locks while the RPC is probed", async () => {
    const { networks, session } = await start();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    connect.mockImplementationOnce(async (...args) => {
      await gate;
      return connectFake(...args);
    });

    const adding = networks.add({
      name: "Private",
      rpcUrl: CUSTOM_URL,
      networkHash: HASH_B,
    });
    await Promise.resolve();
    await session.lock();
    release();

    await expect(adding).rejects.toMatchObject({
      code: expect.stringMatching(/^(stale|locked)$/),
    });
    expect(networks.list().filter((n) => n.kind === "custom")).toHaveLength(0);
  });

  it("refuses to re-pin the local node", async () => {
    const { networks } = await start();
    await expect(networks.confirmReset("local", HASH_B)).rejects.toMatchObject({
      code: "invalidInput",
    });
  });

  it("keeps RPC paths exactly, without the fragment", async () => {
    const { networks } = await start();
    endpoints["https://host.example.com/rpc/"] = {
      networkHash: HASH_B,
      airdrop: false,
    };
    expect(
      (await networks.preview("https://host.example.com/rpc/#a")).rpcUrl,
    ).toBe("https://host.example.com/rpc/");
  });
});

describe("robustness", () => {
  it("does not report a refresh that fails for another reason as a change", async () => {
    const { networks } = await start();
    await networks.client();
    endpoints[FUTURENET_RPC_URL]!.methodGone = true;
    time += 60_000;
    await expect(networks.client()).rejects.toMatchObject({
      code: "unavailable",
    });
  });

  it("notices a reset on a cached client after a minute", async () => {
    const { networks } = await start();
    await networks.client();
    endpoints[FUTURENET_RPC_URL]!.networkHash = HASH_B;

    await expect(networks.client()).resolves.toBeDefined();
    time += 60_000;
    await expect(networks.client()).rejects.toMatchObject({
      code: "networkChanged",
    });
  });

  it("does not let an old identity check evict a client for a newer pin", async () => {
    const { networks } = await start();
    await networks.client();
    time += 60_000;
    const endpoint = endpoints[FUTURENET_RPC_URL]!;
    endpoint.networkHash = HASH_B;
    // The old client's check answers only after the reset and a new client.
    let release!: () => void;
    endpoint.refreshGate = new Promise((resolve) => (release = resolve));
    const stale = networks.client();
    await networks.confirmReset("futurenet", HASH_B);
    await networks.client();
    release();
    await expect(stale).rejects.toMatchObject({ code: "networkChanged" });

    const calls = connect.mock.calls.length;
    await networks.client();
    expect(connect.mock.calls.length).toBe(calls);
  });

  it("does not let a failed old connection evict a newer client", async () => {
    const { networks } = await start();
    await networks.client();
    const calls = connect.mock.calls.length;
    await networks.select("local");
    endpoints["http://127.0.0.1:9545"] = {
      networkHash: "11111111111111111111111111111111",
      airdrop: true,
    };
    let fail!: (error: Error) => void;
    connect.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (fail = reject)),
    );
    const first = networks.client();
    await networks.select("futurenet");
    await networks.select("local");
    // The pending connection is still cached: the same promise is reused.
    const second = networks.client();
    fail(new Error("fetch failed"));
    await expect(first).rejects.toMatchObject({ code: "unavailable" });
    await expect(second).rejects.toMatchObject({ code: "unavailable" });
    await expect(networks.client()).resolves.toBeDefined();
    expect(connect.mock.calls.length).toBe(calls + 2);
  });

  it("keeps state and the epoch when a selection cannot be saved", async () => {
    const { networks, session } = await start();
    const epoch = session.epoch();
    vi.spyOn(browser.storage.local, "set").mockRejectedValueOnce(
      new Error("disk full"),
    );
    await expect(networks.select("local")).rejects.toThrow("disk full");
    expect(networks.selected().id).toBe("futurenet");
    expect(session.epoch()).toBe(epoch);
  });

  it("finishes a confirmed reset when a listener throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { networks } = await start();
    await networks.client();
    endpoints[FUTURENET_RPC_URL]!.networkHash = HASH_B;
    const after = vi.fn();
    networks.onNetworkEnded(() => {
      throw new Error("listener failed");
    });
    networks.onNetworkEnded(after);

    await networks.confirmReset("futurenet", HASH_B);
    expect(networks.selected().networkHash).toBe(HASH_B);
    expect(after).toHaveBeenCalledWith("futurenet");
  });

  it("keeps the epoch when a network that is not selected resets", async () => {
    const { networks, session } = await start();
    await networks.add({
      name: "Private",
      rpcUrl: CUSTOM_URL,
      networkHash: HASH_B,
    });
    const { id } = networks.selected();
    await networks.select("futurenet");
    endpoints[CUSTOM_URL]!.networkHash = HASH_A;
    const listener = vi.fn();
    networks.onNetworkEnded(listener);

    const epoch = session.epoch();
    await networks.confirmReset(id, HASH_A);
    expect(session.epoch()).toBe(epoch);
    expect(listener).toHaveBeenCalledWith(id);
  });

  it("writes nothing when a confirmed network has not changed", async () => {
    const { networks } = await start();
    await networks.client();
    const listener = vi.fn();
    networks.onNetworkEnded(listener);
    const set = vi.spyOn(browser.storage.local, "set");

    await networks.confirmReset("futurenet", HASH_A);
    expect(set).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
  });

  it("tells listeners when a network is removed", async () => {
    const { networks } = await start();
    await networks.add({
      name: "Private",
      rpcUrl: CUSTOM_URL,
      networkHash: HASH_B,
    });
    const { id } = networks.selected();
    const listener = vi.fn();
    networks.onNetworkEnded(listener);
    await networks.remove(id);
    expect(listener).toHaveBeenCalledWith(id);
  });

  it("checks explorer URLs and drops their query", async () => {
    const { networks } = await start();
    await expect(
      networks.add({
        name: "Private",
        rpcUrl: CUSTOM_URL,
        networkHash: HASH_B,
        explorerUrl: "javascript:alert(1)",
      }),
    ).rejects.toMatchObject({ code: "invalidInput" });
    await networks.add({
      name: "Private",
      rpcUrl: CUSTOM_URL,
      networkHash: HASH_B,
      explorerUrl: "https://explorer.example.com/?network=x#top",
    });
    expect(networks.selected().explorerUrl).toBe(
      "https://explorer.example.com/",
    );
  });
});
