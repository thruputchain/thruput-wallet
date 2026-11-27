import {
  addressFromBase58,
  fromHex0x,
  hashFromBase58,
  isThruputError,
  toHex0x,
  type RpcClient,
} from "@thruputchain/client";
import { requestAirdrop } from "@thruputchain/client/actions";
import { WalletError } from "@/shared/errors";
import type { AirdropResult } from "@/shared/messages";
import type { NetworksModule } from "./networks";
import type { Store } from "./store";

/** A faucet request whose outcome is not known yet. */
interface UnfinishedAirdrop {
  networkId: string;
  networkHash: string;
  /** The recipient address, base58. */
  account: string;
  /** The client nonce, as hex. */
  nonce: string;
}

export interface AirdropsOptions {
  store: Store;
  networks: NetworksModule;
  /** Tests replace the faucet call. */
  request?: typeof requestAirdrop;
}

/**
 * Test tokens from a network's faucet. This module owns the `airdrops` key
 * in `storage.local`.
 *
 * Each request is bound to a client nonce, which the wallet saves before the
 * request. The wallet clears it only after a known success. After any other
 * result it keeps the nonce, and the user's next request uses it again: that
 * finishes the same attempt, so it can never fund twice. The wallet never
 * repeats a request by itself.
 */
export function createAirdrops({
  store,
  networks,
  request = requestAirdrop,
}: AirdropsOptions) {
  const item = store.item<UnfinishedAirdrop[]>("local", "airdrops", []);
  /** Accounts with a request in progress, by network and account. */
  const inFlight = new Set<string>();

  const matches =
    (networkId: string, networkHash: string, account: string) =>
    (entry: UnfinishedAirdrop) =>
      entry.networkId === networkId &&
      entry.networkHash === networkHash &&
      entry.account === account;

  function unfinished(account: string): UnfinishedAirdrop | undefined {
    const { id, networkHash } = networks.selected();
    if (networkHash === null) return undefined;
    return item.get().find(matches(id, networkHash, account));
  }

  return {
    /** Whether the selected network has a faucet. */
    available: () => networks.selected().capabilities.includes("airdrop"),

    /** Whether a request for an account has no known outcome yet. */
    hasUnfinished: (account: string) => unfinished(account) !== undefined,

    /** Ask the faucet for test tokens for an account. */
    async request(account: string): Promise<AirdropResult> {
      const network = networks.selected();
      if (!network.capabilities.includes("airdrop"))
        throw new WalletError(
          "invalidInput",
          `${network.name} has no test-token faucet`,
        );
      const client = await networks.client();
      const { networkHash } = networks.selected();
      if (networkHash === null || networks.selected().id !== network.id)
        throw new WalletError("networkChanged", "The network changed");
      const key = `${network.id}:${networkHash}:${account}`;
      if (inFlight.has(key))
        throw new WalletError(
          "invalidInput",
          "A request for this account is in progress",
        );
      inFlight.add(key);
      try {
        // Reuse the nonce of an unfinished request, or save a new one first.
        let entry = unfinished(account);
        if (!entry) {
          entry = {
            networkId: network.id,
            networkHash,
            account,
            nonce: toHex0x(crypto.getRandomValues(new Uint8Array(32))),
          };
          const saved = entry;
          await item.update((draft) => [...draft, saved]);
        }
        let result;
        try {
          result = await request(client as unknown as RpcClient, {
            recipient: addressFromBase58(account),
            clientNonce: fromHex0x(entry.nonce),
            expectedNetworkHash: hashFromBase58(networkHash),
          });
        } catch (error) {
          throw faucetError(error);
        }
        await item.update((draft) =>
          draft.filter(
            (other) => !matches(network.id, networkHash, account)(other),
          ),
        );
        return { amount: result.rawAmount.toString() };
      } finally {
        inFlight.delete(key);
      }
    },

    /** Forget requests on a network that ended, or on its old identity. */
    endNetwork: (networkId: string) => {
      const network = networks.list().find((entry) => entry.id === networkId);
      return item.update((draft) =>
        draft.filter(
          (entry) =>
            entry.networkId !== networkId ||
            entry.networkHash === network?.networkHash,
        ),
      );
    },
  };
}

export type AirdropsModule = ReturnType<typeof createAirdrops>;

/** A faucet failure for the user. The nonce stays, so asking again is safe. */
function faucetError(error: unknown): WalletError {
  if (isThruputError(error, "fundingStopped")) {
    const last = error.context.lastResponse;
    const retry =
      last && "attemptStatus" in last && last.attemptStatus === "pending"
        ? last.retryAfterSeconds
        : undefined;
    return new WalletError(
      "unavailable",
      retry === undefined
        ? "The faucet did not finish this request. Ask again to check it: it cannot fund twice."
        : `The faucet is busy. Ask again in ${retry} seconds: it cannot fund twice.`,
    );
  }
  return new WalletError(
    "unavailable",
    "Could not reach the faucet. Ask again later: it cannot fund twice.",
  );
}
