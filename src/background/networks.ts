import {
  createThruputClient,
  defineCluster,
  FUTURENET_RPC_URL,
  futurenet,
  hashFromBase58,
  HttpTransport,
  LOCALNET_RPC_URL,
  isThruputError,
  localnet,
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
/** How long a cached client is trusted before its identity is read again. */
const IDENTITY_CHECK_MS = 60_000;
/**
 * Hosts that may use plain HTTP. For an RPC URL, these are the hosts that the
 * extension's CSP lets it reach; explorer URLs follow the same rule.
 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

const LOCALNET = localnet();
/** The local node's network hash, fixed by the SDK. */
const LOCAL_HASH = toBase58(LOCALNET.networkHash!);
/** The RPC method of the test-token faucet. */
const FAUCET_METHOD = "faucet_requestAirdrop";

/**
 * Built-in networks, with the SDK's RPC URLs and the capabilities of its
 * cluster presets. Their pins are learned (Futurenet) or fixed (local).
 */
const BUILT_IN: readonly Omit<WalletNetwork, "networkHash">[] = [
  {
    id: "futurenet",
    name: "Futurenet",
    kind: "futurenet",
    rpcUrl: FUTURENET_RPC_URL,
    explorerUrl: "https://explorer.thruput.network",
    capabilities: [...futurenet().capabilities],
  },
  {
    id: "local",
    name: "Local node",
    kind: "local",
    rpcUrl: LOCALNET_RPC_URL,
    explorerUrl: null,
    capabilities: [...LOCALNET.capabilities],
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
  now?: () => number;
  /** Called when the first Futurenet hash is saved, outside a UI change. */
  onPinLearned?: () => void;
}

/** What the wallet learns from an RPC endpoint. */
export interface RpcIdentity {
  client: CoreThruputClient;
  networkHash: string;
  /** Whether the endpoint advertises the test-token faucet. */
  faucet: boolean;
  /**
   * Read the endpoint's discovery again: its network, methods and limits.
   * Throws as the connection does if the network hash changed.
   */
  refresh(): Promise<void>;
}

/**
 * Whether an error says that the endpoint is not on the expected network.
 * The SDK reports it as `rpcIncompatible` with kind `network`.
 */
export function isNetworkChange(error: unknown): boolean {
  return (
    isThruputError(error, "rpcIncompatible") && error.context.kind === "network"
  );
}

/**
 * Why a connection failed, for the user. An endpoint that answers but does
 * not match what the SDK needs, such as a newer RPC wire format, is not
 * unreachable.
 */
function connectFailure(subject: string, error: unknown): string {
  return isThruputError(error, "rpcIncompatible")
    ? `This wallet version does not support ${subject}`
    : `Cannot reach ${subject}`;
}

/** A network in messages, such as "Futurenet at https://…". */
const where = (network: { name: string; rpcUrl: string }) =>
  `${network.name} at ${network.rpcUrl}`;

/**
 * Connect to an RPC endpoint. With `pin`, the SDK checks that the endpoint has
 * that network hash; see {@link isNetworkChange}. The connection requires no
 * optional method, so a network whose faucet goes away still works. `faucet`
 * says whether the endpoint advertises one, when the user adds it.
 */
export async function connectRpc(
  rpcUrl: string,
  pin: string | null,
): Promise<RpcIdentity> {
  const client = await createThruputClient({
    cluster: defineCluster({
      rpcUrl,
      capabilities: [],
      ...(pin !== null && {
        networkHash: toNetworkHash(hashFromBase58(pin)),
      }),
    }),
    transport: new HttpTransport(rpcUrl, { timeoutMs: RPC_TIMEOUT_MS }),
  });
  return {
    client,
    networkHash: toBase58(client.network.networkHash),
    faucet: client.discovery.version.supportedMethods.includes(FAUCET_METHOD),
    refresh: async () => {
      await client.refreshDiscovery();
    },
  };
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
  now = Date.now,
  onPinLearned,
}: NetworksOptions) {
  const state = store.item<NetworksState>("local", "networks", INITIAL);
  const clients = new Map<
    string,
    { identity: Promise<RpcIdentity>; checkedAt: number }
  >();
  const endedListeners = new Set<(networkId: string) => void>();
  const changeListeners = new Set<() => void>();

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

  /**
   * A client for a pinned network, cached by network and pin. The SDK checks
   * the pin when it connects. A cached client older than a minute reads its
   * discovery again, so that a reset is noticed without a status check.
   */
  async function connected(network: WalletNetwork): Promise<RpcIdentity> {
    const key = `${network.id}:${network.networkHash}`;
    const cached = clients.get(key);
    if (!cached) {
      const entry = {
        identity: connect(network.rpcUrl, network.networkHash),
        checkedAt: now(),
      };
      clients.set(key, entry);
      // A failed connection is not cached, so the next call tries again.
      entry.identity.catch(() => {
        if (clients.get(key) === entry) clients.delete(key);
      });
      return entry.identity;
    }
    const identity = await cached.identity;
    if (now() - cached.checkedAt >= IDENTITY_CHECK_MS) {
      try {
        await identity.refresh();
      } catch (error) {
        if (!isNetworkChange(error)) throw error;
        // Drop only this entry, and only if it is still the cached one: a
        // newer client for a newer pin may have replaced it meanwhile.
        if (clients.get(key) === cached) clients.delete(key);
        throw error;
      }
      cached.checkedAt = now();
    }
    return identity;
  }

  /** Tell listeners that work tied to a network must end. */
  function networkEnded(id: string) {
    for (const listener of endedListeners) {
      try {
        listener(id);
      } catch (error) {
        console.error("A network listener failed", error);
      }
    }
  }

  function forget(id: string) {
    for (const key of clients.keys())
      if (key.startsWith(`${id}:`)) clients.delete(key);
  }

  /**
   * Read the endpoint's identity now, without the cache. Learns the first
   * Futurenet hash: this is the one network write outside the edit queue, and
   * it never replaces a saved pin.
   */
  async function status(network: WalletNetwork): Promise<NetworkStatus> {
    let identity: RpcIdentity;
    try {
      identity = await connect(network.rpcUrl, null);
    } catch (error) {
      return {
        status: "unreachable",
        message: connectFailure(where(network), error),
      };
    }
    let pin = network.networkHash;
    if (pin === null && network.kind === "futurenet") {
      await state.update((draft) => {
        draft.pins[network.id] ??= identity.networkHash;
      });
      // Another call may have pinned a different hash first.
      pin = state.get().pins[network.id] ?? null;
      if (pin === identity.networkHash) onPinLearned?.();
    }
    if (identity.networkHash !== pin) {
      // Drop the cached client, so that the next use fails the pin check.
      forget(network.id);
      return { status: "changed", networkHash: identity.networkHash };
    }
    return { status: "ok", networkHash: identity.networkHash };
  }

  /**
   * Read an endpoint's hash and capabilities, before the user adds it. The
   * faucet is a capability when the endpoint advertises its method.
   */
  async function probe(rpcUrl: string) {
    let identity: RpcIdentity;
    try {
      identity = await connect(rpcUrl, null);
    } catch (error) {
      throw new WalletError(
        "unavailable",
        connectFailure("the RPC at this URL", error),
      );
    }
    const capabilities: ClusterCapability[] = identity.faucet
      ? ["airdrop"]
      : [];
    return { networkHash: identity.networkHash, capabilities };
  }

  function changeNetwork() {
    // Work for the old network, such as an approval, must not complete.
    session.advanceEpoch();
    for (const listener of changeListeners) {
      try {
        listener();
      } catch (error) {
        console.error("A network listener failed", error);
      }
    }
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

  const api = {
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
        let first: NetworkStatus;
        try {
          first = await status(network);
        } catch {
          throw new WalletError("unavailable", "Could not save the network");
        }
        if (first.status === "unreachable")
          throw new WalletError("unavailable", first.message);
        network = selected();
        if (network.networkHash === null)
          throw new WalletError("networkChanged", "The network changed");
      }
      try {
        return (await connected(network)).client;
      } catch (error) {
        if (error instanceof WalletError) throw error;
        if (isNetworkChange(error))
          throw new WalletError(
            "networkChanged",
            `${network.name} has a new network identity. Confirm it in the wallet.`,
          );
        throw new WalletError(
          "unavailable",
          connectFailure(where(network), error),
        );
      }
    },

    /**
     * A client together with the network it belongs to. Throws
     * `networkChanged` if the selection changes while it connects. Learning
     * the first Futurenet hash is not a change.
     */
    async connect(): Promise<{
      client: CoreThruputClient;
      network: WalletNetwork & { networkHash: string };
    }> {
      const before = selected();
      const client = await api.client();
      const network = selected();
      if (
        network.id !== before.id ||
        network.networkHash === null ||
        (before.networkHash !== null &&
          before.networkHash !== network.networkHash)
      )
        throw new WalletError("networkChanged", "The network changed");
      return {
        client,
        network: { ...network, networkHash: network.networkHash },
      };
    },

    /** Check a network's identity now, for the status display. */
    status: (id?: string) => status(id === undefined ? selected() : find(id)),

    /**
     * Called when work tied to a network must end: after the user confirms a
     * reset, or removes the network. Connections, approvals and tokens use it.
     */
    onNetworkEnded(listener: (networkId: string) => void) {
      endedListeners.add(listener);
      return () => endedListeners.delete(listener);
    },

    /** Called when the selected network, or its identity, changes. */
    onNetworkChange(listener: () => void) {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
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
    add: async (input: {
      name: string;
      rpcUrl: string;
      explorerUrl?: string | undefined;
      networkHash: string;
    }) => {
      requireUnlocked();
      const name = checkName(input.name);
      const rpcUrl = checkRpcUrl(input.rpcUrl);
      const explorerUrl =
        input.explorerUrl === undefined || input.explorerUrl.trim() === ""
          ? null
          : checkExplorerUrl(input.explorerUrl);
      const checkRoom = () => {
        checkNotAdded(list(), rpcUrl);
        checkNameFree(list(), name);
        if (state.get().custom.length >= MAX_CUSTOM_NETWORKS)
          throw new WalletError(
            "invalidInput",
            `You can add at most ${MAX_CUSTOM_NETWORKS} networks`,
          );
      };
      checkRoom();
      // Probe before joining the queue, so that a slow endpoint does not hold
      // up other network edits. The checks run again inside the queue.
      const probing = probe(rpcUrl);
      // The queue awaits it; this only stops an unhandled-rejection report
      // when the edit fails before it gets there.
      probing.catch(() => undefined);
      return edit(async (assertCurrent) => {
        const { networkHash, capabilities } = await probing;
        if (networkHash !== input.networkHash)
          throw new WalletError(
            "networkChanged",
            "The network's identity changed while you added it. Try again.",
          );
        assertCurrent();
        checkRoom();
        const id = crypto.randomUUID();
        await state.update((draft) => {
          draft.custom.push({ id, name, rpcUrl, explorerUrl, capabilities });
          draft.pins[id] = networkHash;
          draft.selectedId = id;
        });
        changeNetwork();
      });
    },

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
        networkEnded(id);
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
        networkEnded(id);
      }),
  };
  return api;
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

/** Explorer links append `/tx/<hash>`, so a query string would break them. */
function checkExplorerUrl(input: string): string {
  const url = new URL(checkHttpUrl(input, "explorer URL"));
  url.search = "";
  return url.href;
}

function checkNameFree(networks: WalletNetwork[], name: string) {
  const lower = name.toLowerCase();
  if (networks.some((network) => network.name.toLowerCase() === lower))
    throw new WalletError(
      "invalidInput",
      "A network with this name is already in the wallet",
    );
}

function checkNotAdded(networks: WalletNetwork[], rpcUrl: string) {
  if (networks.some((network) => new URL(network.rpcUrl).href === rpcUrl))
    throw new WalletError(
      "invalidInput",
      "A network with this RPC URL is already in the wallet",
    );
}
