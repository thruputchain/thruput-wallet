import type { Store } from "./store";

/** One site's permission on one network. */
export interface Connection {
  networkId: string;
  origin: string;
  /** Connected account addresses, base58, in the order the user chose. */
  accounts: string[];
}

/**
 * Site connections. This module owns the `connections` key in
 * `storage.local`. A connection stays until the user revokes it, the site
 * disconnects, the network ends, or the wallet resets. Locking does not
 * remove connections.
 */
export function createConnections({ store }: { store: Store }) {
  const item = store.item<Connection[]>("local", "connections", []);

  const matches = (networkId: string, origin: string) => (entry: Connection) =>
    entry.networkId === networkId && entry.origin === origin;

  return {
    /** The connected account addresses of a site on a network. */
    accounts(networkId: string, origin: string): string[] {
      return item.get().find(matches(networkId, origin))?.accounts ?? [];
    },

    /** All connections on a network. */
    list(networkId: string): Connection[] {
      return item.get().filter((entry) => entry.networkId === networkId);
    },

    /** Replace a site's connected accounts on a network. */
    grant: (networkId: string, origin: string, accounts: string[]) =>
      item.update((draft) => [
        ...draft.filter((entry) => !matches(networkId, origin)(entry)),
        { networkId, origin, accounts: [...accounts] },
      ]),

    /** Disconnect a site from all networks in one write. */
    revoke: (origin: string) =>
      item.update((draft) => draft.filter((entry) => entry.origin !== origin)),

    /** End every connection on a network, after a reset or removal. */
    endNetwork: (networkId: string) =>
      item.update((draft) =>
        draft.filter((entry) => entry.networkId !== networkId),
      ),

    clear: () => item.set([]),
  };
}

export type ConnectionsModule = ReturnType<typeof createConnections>;
