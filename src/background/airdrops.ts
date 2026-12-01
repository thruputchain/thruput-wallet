import {
  addressFromBase58,
  fromHex0x,
  hashFromBase58,
  isThruputError,
  toHex0x,
} from "@thruputchain/client";
import { requestAirdrop } from "@thruputchain/client/actions";
import { WalletError } from "@/shared/errors";
import type { AirdropResult } from "@/shared/messages";
import { isNetworkChange, type NetworksModule } from "./networks";
import type { Store } from "./store";

/** A faucet request whose outcome is not known yet. */
interface UnfinishedAirdrop {
  /** The chain that the request went to. One chain, one attempt. */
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
 * The faucet binds each attempt to the recipient and a client nonce, on one
 * chain. The wallet saves the nonce before the request, and clears it only
 * when the outcome is known: a success, a failure that the receipt proves,
 * or a failure before the faucet was called. After any other result it keeps
 * the nonce, and the user's next request uses it again: that finishes the
 * same attempt, so it cannot fund twice. The wallet never repeats a request
 * by itself.
 */
export function createAirdrops({
  store,
  networks,
  request = requestAirdrop,
}: AirdropsOptions) {
  const item = store.item<UnfinishedAirdrop[]>("local", "airdrops", []);
  /** Requests in progress, by chain and account. */
  const inFlight = new Set<string>();

  const matches =
    (networkHash: string, account: string) => (entry: UnfinishedAirdrop) =>
      entry.networkHash === networkHash && entry.account === account;

  function unfinished(account: string): UnfinishedAirdrop | undefined {
    const { networkHash } = networks.selected();
    if (networkHash === null) return undefined;
    return item.get().find(matches(networkHash, account));
  }

  const forget = (networkHash: string, account: string) =>
    item.update((draft) =>
      draft.filter((entry) => !matches(networkHash, account)(entry)),
    );

  return {
    /** Whether the selected network has a faucet. */
    available: () => networks.selected().capabilities.includes("airdrop"),

    /** Whether a request for an account has no known outcome yet. */
    hasUnfinished: (account: string) => unfinished(account) !== undefined,

    /**
     * Ask the faucet for test tokens for an account. `assertCurrent` throws
     * if the session ended; it runs before each effect.
     */
    async request(
      account: string,
      assertCurrent: () => void = () => {},
    ): Promise<AirdropResult> {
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
      const key = `${networkHash}:${account}`;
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
          const saved = {
            networkHash,
            account,
            nonce: toHex0x(crypto.getRandomValues(new Uint8Array(32))),
          };
          assertCurrent();
          await item.update((draft) => [...draft, saved]);
          entry = saved;
        }
        assertCurrent();
        let result;
        try {
          result = await request(client, {
            recipient: addressFromBase58(account),
            clientNonce: fromHex0x(entry.nonce),
            expectedNetworkHash: hashFromBase58(networkHash),
          });
        } catch (error) {
          const failure = classify(error);
          if (failure.final)
            await forget(networkHash, account).catch(() => undefined);
          throw new WalletError("unavailable", failure.message);
        }
        // The tokens arrived. A failed clear only leaves a nonce whose next
        // use finds the same finished attempt.
        await forget(networkHash, account).catch((error: unknown) =>
          console.error("Could not clear a finished faucet request", error),
        );
        return { amount: result.rawAmount.toString() };
      } finally {
        inFlight.delete(key);
      }
    },

    /**
     * Forget an unfinished request, so that the next one is new. The old
     * one may still fund the account, so this can fund twice.
     */
    async abandon(account: string) {
      const { networkHash } = networks.selected();
      if (networkHash !== null) await forget(networkHash, account);
    },

    /** Forget requests on chains that no network uses any more. */
    endNetwork() {
      const hashes = new Set(
        networks.list().map((network) => network.networkHash),
      );
      return item.update((draft) =>
        draft.filter((entry) => hashes.has(entry.networkHash)),
      );
    },

    /** Forget every request, after the wallet resets. */
    clear: () => item.set([]),
  };
}

export type AirdropsModule = ReturnType<typeof createAirdrops>;

/**
 * What a faucet failure means. `final` failures have a known outcome, so the
 * wallet forgets their nonce. The others keep it, so that asking again
 * finishes the same attempt.
 */
function classify(error: unknown): { final: boolean; message: string } {
  // The SDK throws other errors before it calls the faucet.
  if (!isThruputError(error, "fundingStopped"))
    return {
      final: true,
      message: "This network's test-token faucet is not available.",
    };
  // A local check failed, so the wallet did not ask the faucet.
  if (isThruputError(error.cause, "rpcIncompatible"))
    return {
      final: true,
      message: isNetworkChange(error.cause)
        ? "The network's identity does not match. The wallet did not ask the faucet."
        : "This network's test-token faucet is not available.",
    };
  if (error.transaction?.outcome === "failed")
    return {
      final: true,
      message: "The faucet's transfer failed. You can ask again.",
    };
  const last = error.context.lastResponse;
  const retry =
    last && "attemptStatus" in last && last.attemptStatus === "pending"
      ? last.retryAfterSeconds
      : undefined;
  return {
    final: false,
    message:
      retry === undefined
        ? "The faucet did not finish this request. Ask again to finish it: it cannot fund twice."
        : `The faucet is busy. Ask again in ${retry} seconds to finish this request: it cannot fund twice.`,
  };
}
