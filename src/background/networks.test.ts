import {
  FUTURENET_RPC_URL,
  NetworkMismatchError,
  type Cluster,
  type CoreThruputClient,
  type NetworkInfo,
} from "@thruputchain/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { createNetworks, type RpcIdentity } from "./networks";
import { createSession } from "./session";
import { createSettings } from "./settings";
import { createStore } from "./store";

const HASH_A = "11111111111111111111111111111112";
const HASH_B = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM";
const CUSTOM_URL = "https://rpc.example.com";

interface Endpoint {
  networkHash: string;
  airdrop: boolean;
  down?: boolean;
}

let endpoints: Record<string, Endpoint>;

/** A fake RPC: the SDK's pin check and capability check, without HTTP. */
const connect = vi.fn(
  async (
    rpcUrl: string,
    pin: string | null,
    capabilities: readonly string[],
  ): Promise<RpcIdentity> => {
    const endpoint = endpoints[rpcUrl];
    if (!endpoint || endpoint.down) throw new Error("fetch failed");
    if (capabilities.includes("airdrop") && !endpoint.airdrop)
      throw new Error("missing capability");
    if (pin !== null && pin !== endpoint.networkHash)
      throw new NetworkMismatchError(
        { capabilities: [] } as Cluster,
        {
          networkHash: new Uint8Array(32),
        } as unknown as NetworkInfo,
      );
    return {
      client: { rpcUrl } as unknown as CoreThruputClient,
      networkHash: endpoint.networkHash,
    };
  },
);

beforeEach(() => {
  fakeBrowser.reset();
  connect.mockClear();
  endpoints = {
    [FUTURENET_RPC_URL]: { networkHash: HASH_A, airdrop: true },
    [CUSTOM_URL]: { networkHash: HASH_B, airdrop: false },
  };
});

async function start({ unlocked = true } = {}) {
  const store = createStore();
  const settings = createSettings(store);
  const session = createSession({ store, settings });
  const networks = createNetworks({ store, session, connect });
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
    expect(connect).toHaveBeenLastCalledWith(FUTURENET_RPC_URL, HASH_A, [
      "airdrop",
    ]);
    const after = await start({ unlocked: false });
    expect(after.networks.selected().networkHash).toBe(HASH_A);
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
    networks.onReset(listener);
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
    const preview = await networks.preview(`${CUSTOM_URL}/`);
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
    endpoints["http://localhost:9600"] = { networkHash: HASH_B, airdrop: true };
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
      const rpcUrl = `https://rpc${i}.example.com`;
      endpoints[rpcUrl] = { networkHash: HASH_B, airdrop: false };
      await networks.add({ name: `N${i}`, rpcUrl, networkHash: HASH_B });
    }
    endpoints["https://more.example.com"] = {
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
