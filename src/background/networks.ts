import {
  createThruputClient,
  defineCluster,
  FUTURENET_RPC_URL,
  hashFromBase58,
  HttpTransport,
  LOCALNET_RPC_URL,
  localnet,
  NetworkMismatchError,
  networkHash as toNetworkHash,
  toBase58,
  type ClusterCapability,
  type CoreThruputClient,
} from "@thruputchain/client";
import { WalletError } from "@/shared/errors";
import type {
  NetworkStatus,
  WalletNetwork,
  WalletNetworkKind,
} from "@/shared/messages";
import type { SessionModule } from "./session";
import type { Store } from "./store";

export const MAX_CUSTOM_NETWORKS = 16;
const MAX_NAME_LENGTH = 32;
const RPC_TIMEOUT_MS = 15_000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The local node's network hash, fixed by the SDK. */
const LOCAL_HASH = toBase58(localnet().networkHash!);

/** Built-in networks. Their pins are learned (Futurenet) or fixed (local). */
const BUILT_IN: readonly Omit<WalletNetwork, "networkHash">[] = [
  {
    id: "futurenet",
    name: "Futurenet",
    kind: "futurenet",
    rpcUrl: FUTURENET_RPC_URL,
    explorerUrl: "https://explorer.thruput.network",
    capabilities: ["airdrop"],
  },
  {
    id: "local",
    name: "Local node",
    kind: "local",
    rpcUrl: LOCALNET_RPC_URL,
    explorerUrl: null,
    capabilities: ["airdrop"],
  },
];

type CustomNetwork = Omit<WalletNetwork, "kind" | "networkHash">;

/** Network data in `storage.local`. */
interface NetworksState {
  custom: CustomNetwork[];
  /** Pinned network hash (base58) for each network ID. */
  pins: Record<string, string>;
  selectedId: string;
}

const INITIAL: NetworksState = {
  custom: [],
  pins: {},
  selectedId: "futurenet",
};

export interface NetworksOptions {
  store: Store;
  session: SessionModule;
  /** Connect to an RPC. Tests replace this. */
  connect?: typeof connectRpc;
}

/** What the wallet learns from an RPC endpoint. */
export interface RpcIdentity {
  client: CoreThruputClient;
  networkHash: string;
}

/**
 * Connect to an RPC endpoint. With `pin`, the SDK checks that the endpoint has
 * that network hash, and throws `NetworkMismatchError` if not.
 */
export async function connectRpc(
  rpcUrl: string,
  pin: string | null,
  capabilities: readonly ClusterCapability[],
): Promise<RpcIdentity> {
  const client = await createThruputClient({
    cluster: defineCluster({
      rpcUrl,
      capabilities: [...capabilities],
      ...(pin !== null && {
        networkHash: toNetworkHash(hashFromBase58(pin)),
      }),
    }),
    transport: new HttpTransport(rpcUrl, { timeoutMs: RPC_TIMEOUT_MS }),
  });
  return { client, networkHash: toBase58(client.network.networkHash) };
}

/**
 * Network records, identity pins and RPC clients. This module owns the
 * `networks` key in `storage.local`.
 *
 * Every client proves the pinned network hash when it connects. The wallet
 * never accepts a changed hash without the user's confirmation; only the
 * first Futurenet hash is learned without a prompt.
 */
export function createNetworks({
  store,
  session,
  connect = connectRpc,
}: NetworksOptions) {
  const state = store.item<NetworksState>("local", "networks", INITIAL);
  const clients = new Map<string, Promise<RpcIdentity>>();
  const resetListeners = new Set<(networkId: string) => void>();

  function list(): WalletNetwork[] {
    const { custom, pins } = state.get();
    return [
      ...BUILT_IN.map((network) => ({
        ...network,
        networkHash:
          network.kind === "local" ? LOCAL_HASH : (pins[network.id] ?? null),
      })),
      ...custom.map((network) => ({
        ...network,
        kind: "custom" as WalletNetworkKind,
        networkHash: pins[network.id] ?? null,
      })),
    ];
  }

  function find(id: string): WalletNetwork {
    const network = list().find((entry) => entry.id === id);
    if (!network) throw new WalletError("invalidInput", "Unknown network");
    return network;
  }

  const selected = () => find(state.get().selectedId);

  function requireUnlocked() {
    if (!session.isUnlocked())
      throw new WalletError("locked", "Unlock the wallet first");
  }

  /** A client for a network, connected once and cached by network and pin. */
  function connected(network: WalletNetwork): Promise<RpcIdentity> {
    const key = `${network.id}:${network.networkHash ?? ""}`;
    let pending = clients.get(key);
    if (!pending) {
      pending = connect(
        network.rpcUrl,
        network.networkHash,
        network.capabilities,
      );
      clients.set(key, pending);
      // A failed connection is not cached, so the next call tries again.
      pending.catch(() => clients.delete(key));
    }
    return pending;
  }

  function forget(id: string) {
    for (const key of clients.keys())
      if (key.startsWith(`${id}:`)) clients.delete(key);
  }

  /**
   * Read the endpoint's identity now, without the cache. Learns the first
   * Futurenet hash.
   */
  async function status(network: WalletNetwork): Promise<NetworkStatus> {
    let identity: RpcIdentity;
    try {
      identity = await connect(network.rpcUrl, null, network.capabilities);
    } catch {
      return {
        status: "unreachable",
        message: `Cannot reach ${network.name} at ${network.rpcUrl}`,
      };
    }
    if (network.networkHash === null && network.kind === "futurenet") {
      await state.update((draft) => {
        draft.pins[network.id] ??= identity.networkHash;
      });
      return { status: "ok", networkHash: identity.networkHash };
    }
    if (identity.networkHash !== network.networkHash) {
      // Drop the cached client, so that the next use fails the pin check.
      forget(network.id);
      return { status: "changed", networkHash: identity.networkHash };
    }
    return { status: "ok", networkHash: identity.networkHash };
  }

  /** Read an endpoint's hash and capabilities, before the user adds it. */
  async function probe(rpcUrl: string) {
    try {
      const { networkHash } = await connect(rpcUrl, null, ["airdrop"]);
      return { networkHash, capabilities: ["airdrop"] as ClusterCapability[] };
    } catch {
      // The endpoint may work without the faucet.
    }
    try {
      const { networkHash } = await connect(rpcUrl, null, []);
      return { networkHash, capabilities: [] as ClusterCapability[] };
    } catch {
      throw new WalletError(
        "unavailable",
        "Cannot reach a Thruput RPC at this URL",
      );
    }
  }

  function changeNetwork() {
    // Work for the old network, such as an approval, must not complete.
    session.advanceEpoch();
  }

  // Network edits run one at a time, and check their conditions inside the
  // queue, so two edits never act on the same stale state.
  let edits: Promise<unknown> = Promise.resolve();
  function exclusive<R>(task: () => Promise<R>): Promise<R> {
    const run = edits.then(task);
    edits = run.catch(() => undefined);
    return run;
  }

  /**
   * Run an edit for the current session. It fails with `stale` if the wallet
   * locks or the network changes before it writes.
   */
  async function edit<R>(
    task: (assertCurrent: () => void) => Promise<R>,
  ): Promise<R> {
    requireUnlocked();
    const started = session.epoch();
    return exclusive(() => {
      const assertCurrent = () => {
        session.assertEpoch(started);
        requireUnlocked();
      };
      assertCurrent();
      return task(assertCurrent);
    });
  }

  return {
    list,
    selected,

    /**
     * A connected client for the selected network. The SDK checks the pin
     * when it connects. Throws `networkChanged` after a reset.
     */
    async client(): Promise<CoreThruputClient> {
      let network = selected();
      if (network.networkHash === null) {
        // Learn the first Futurenet hash. Never connect without a pin.
        const first = await status(network);
        if (first.status === "unreachable")
          throw new WalletError("unavailable", first.message);
        network = selected();
        if (network.networkHash === null)
          throw new WalletError("networkChanged", "The network changed");
      }
      try {
        return (await connected(network)).client;
      } catch (error) {
        if (error instanceof NetworkMismatchError)
          throw new WalletError(
            "networkChanged",
            `${network.name} has a new network identity. Confirm it in the wallet.`,
          );
        throw new WalletError(
          "unavailable",
          `Cannot reach ${network.name} at ${network.rpcUrl}`,
        );
      }
    },

    /** Check a network's identity now, for the status display. */
    status: (id?: string) => status(id === undefined ? selected() : find(id)),

    /** Called after the user confirms a reset, to end old connections. */
    onReset(listener: (networkId: string) => void) {
      resetListeners.add(listener);
      return () => resetListeners.delete(listener);
    },

    select: (id: string) =>
      edit(async () => {
        find(id);
        if (state.get().selectedId === id) return;
        await state.update((draft) => {
          draft.selectedId = id;
        });
        changeNetwork();
      }),

    async preview(rpcUrl: string) {
      requireUnlocked();
      const url = checkRpcUrl(rpcUrl);
      checkNotAdded(list(), url);
      return { rpcUrl: url, ...(await probe(url)) };
    },

    /**
     * Add a custom network. `networkHash` is the hash the user confirmed; the
     * wallet reads it again and adds the network only if it did not change.
     */
    add: (input: {
      name: string;
      rpcUrl: string;
      explorerUrl?: string | undefined;
      networkHash: string;
    }) =>
      edit(async (assertCurrent) => {
        const name = checkName(input.name);
        const rpcUrl = checkRpcUrl(input.rpcUrl);
        const explorerUrl =
          input.explorerUrl === undefined || input.explorerUrl.trim() === ""
            ? null
            : checkHttpUrl(input.explorerUrl, "explorer URL");
        if (state.get().custom.length >= MAX_CUSTOM_NETWORKS)
          throw new WalletError(
            "invalidInput",
            `You can add at most ${MAX_CUSTOM_NETWORKS} networks`,
          );
        checkNotAdded(list(), rpcUrl);
        const { networkHash, capabilities } = await probe(rpcUrl);
        if (networkHash !== input.networkHash)
          throw new WalletError(
            "networkChanged",
            "The network's identity changed while you added it. Try again.",
          );
        assertCurrent();
        const id = crypto.randomUUID();
        await state.update((draft) => {
          draft.custom.push({ id, name, rpcUrl, explorerUrl, capabilities });
          draft.pins[id] = networkHash;
          draft.selectedId = id;
        });
        changeNetwork();
      }),

    remove: (id: string) =>
      edit(async () => {
        if (find(id).kind !== "custom")
          throw new WalletError("invalidInput", "Built-in networks stay");
        const wasSelected = state.get().selectedId === id;
        await state.update((draft) => {
          draft.custom = draft.custom.filter((network) => network.id !== id);
          delete draft.pins[id];
          if (wasSelected) draft.selectedId = "futurenet";
        });
        forget(id);
        if (wasSelected) changeNetwork();
      }),

    /**
     * Accept a network's new identity after a reset. `networkHash` is the hash
     * the user confirmed; the wallet reads it again first.
     */
    confirmReset: (id: string, networkHash: string) =>
      edit(async (assertCurrent) => {
        const network = find(id);
        if (network.kind === "local")
          throw new WalletError(
            "invalidInput",
            "The local node's network hash is fixed. Check that the node runs at this address.",
          );
        const current = await status(network);
        if (current.status === "unreachable")
          throw new WalletError("unavailable", current.message);
        if (current.networkHash !== networkHash)
          throw new WalletError(
            "networkChanged",
            "The network's identity changed again. Check it and try again.",
          );
        if (current.status === "ok") return;
        assertCurrent();
        await state.update((draft) => {
          draft.pins[id] = networkHash;
        });
        forget(id);
        if (state.get().selectedId === id) changeNetwork();
        for (const listener of resetListeners) listener(id);
      }),
  };
}

export type NetworksModule = ReturnType<typeof createNetworks>;

function checkName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_NAME_LENGTH)
    throw new WalletError(
      "invalidInput",
      `Use a network name of 1 to ${MAX_NAME_LENGTH} characters`,
    );
  return trimmed;
}

/**
 * Check a user-supplied URL. Remote hosts must use HTTPS. Plain HTTP is
 * allowed only for this computer.
 */
function checkHttpUrl(input: string, label: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new WalletError("invalidInput", `Enter a valid ${label}`);
  }
  if (url.username || url.password)
    throw new WalletError(
      "invalidInput",
      `The ${label} must not contain a user name or password`,
    );
  const local = LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local))
    throw new WalletError(
      "invalidInput",
      `The ${label} must use HTTPS, or HTTP on localhost`,
    );
  // The fragment never reaches the server. Keep the path exactly.
  url.hash = "";
  return url.href;
}

function checkRpcUrl(input: string): string {
  return checkHttpUrl(input, "RPC URL");
}

function checkNotAdded(networks: WalletNetwork[], rpcUrl: string) {
  if (networks.some((network) => new URL(network.rpcUrl).href === rpcUrl))
    throw new WalletError(
      "invalidInput",
      "A network with this RPC URL is already in the wallet",
    );
}
