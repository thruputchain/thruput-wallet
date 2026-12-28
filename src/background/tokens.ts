import {
  addressFromBase58,
  classifyReadError,
  parseAddress,
  toBase58,
  type ContractAddress,
  type CoreThruputClient,
} from "@thruputchain/client";
import { readViews } from "@thruputchain/client/actions";
import type { ContractViewOutcome } from "@thruputchain/client/contract";
import {
  ERC20,
  ERC20Metadata,
  Token,
  TokenMetadata,
} from "@thruputchain/client/contracts";
import { WalletError } from "@/shared/errors";
import type { WalletNetwork, WalletToken } from "@/shared/messages";
import { NATIVE_TOKEN } from "@/shared/tokens";
import type { NetworksModule } from "./networks";
import { MAX_SYMBOL, shown, visible } from "./preview-format";
import type { Store } from "./store";

function needsTokenFallback(result: ContractViewOutcome<unknown, unknown>) {
  return (
    result.kind === "fault" ||
    result.kind === "abort" ||
    (result.kind === "return" && result.value === null)
  );
}

/** At most this many tokens are tracked on each network. */
export const MAX_TOKENS = 32;
/** A token name shows at most this many characters. */
const MAX_NAME = 48;
/** Decimals that amounts can show. */
const MAX_DECIMALS = 30;
/** A slow read must not hold up the home screen. */
const READ_TIMEOUT_MS = 10_000;

interface TrackedToken extends WalletToken {
  networkId: string;
  /** The network identity that the token was added on. */
  networkHash: string;
}

/** A token name to show, or null if it would show nothing. */
function shownName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = shown(value, MAX_NAME);
  return visible(text) ? text : null;
}

export interface TokensOptions {
  store: Store;
  networks: NetworksModule;
}

/**
 * Tokens that the user tracks. This module owns the `tokens` key in
 * `storage.local`. There is no API that lists the tokens an account holds,
 * so only tokens that the user adds are tracked. A token belongs to one
 * network identity: a reset drops it.
 */
export function createTokens({ store, networks }: TokensOptions) {
  const item = store.item<TrackedToken[]>("local", "tokens", []);

  /** The tracked tokens on a network, by default the selected one. */
  function list(
    {
      id,
      networkHash,
    }: Pick<WalletNetwork, "id" | "networkHash"> = networks.selected(),
  ): WalletToken[] {
    return item
      .get()
      .filter(
        (token) => token.networkId === id && token.networkHash === networkHash,
      )
      .map(({ address, symbol, name, decimals }) => ({
        address,
        symbol,
        name,
        decimals,
      }));
  }

  /** Read a token's metadata from its contract. */
  async function readMetadata(
    client: CoreThruputClient,
    address: ContractAddress,
  ): Promise<Omit<WalletToken, "address">> {
    const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
    const read = async (
      metadata: typeof ERC20Metadata | typeof TokenMetadata,
    ) => {
      const { results } = await readViews(
        client,
        {
          calls: [
            metadata.v0_1.symbol.viewRequest({ address }),
            metadata.v0_1.name.viewRequest({ address }),
            metadata.v0_1.decimals.viewRequest({ address }),
          ],
        },
        { signal },
      );
      if (
        results[0].kind === "unsupported" ||
        results[2].kind === "unsupported"
      )
        throw new Error("Unsupported metadata response");
      return results;
    };
    let results;
    try {
      results = await read(ERC20Metadata);
      if (needsTokenFallback(results[0]) || needsTokenFallback(results[2])) {
        const [symbol, name, decimals] = await read(TokenMetadata);
        results = [
          needsTokenFallback(results[0]) ? symbol : results[0],
          needsTokenFallback(results[1]) ? name : results[1],
          needsTokenFallback(results[2]) ? decimals : results[2],
        ] as const;
      }
    } catch {
      throw new WalletError(
        "unavailable",
        "Could not read the token. Check the network and try again.",
      );
    }
    const [symbol, name, decimals] = results;
    const places =
      decimals.kind === "return" && typeof decimals.value === "bigint"
        ? Number(decimals.value)
        : Number.NaN;
    const text =
      symbol.kind === "return" && typeof symbol.value === "string"
        ? shown(symbol.value, MAX_SYMBOL)
        : null;
    // Visible after shortening: a long symbol can start with blank fillers.
    if (
      text === null ||
      !visible(text) ||
      !(places >= 0 && places <= MAX_DECIMALS)
    )
      throw new WalletError(
        "invalidInput",
        "This contract does not report a token symbol and decimals",
      );
    // A token must not pass for the native token.
    if (/native/i.test(text))
      throw new WalletError(
        "invalidInput",
        "A token symbol cannot claim to be the native token",
      );
    return {
      symbol: text,
      name: shownName(name.kind === "return" ? name.value : null),
      decimals: places,
    };
  }

  return {
    list,

    /** Track a token by its contract address: base58, or a Z StrKey. */
    async add(
      input: string,
      assertCurrent: () => void = () => {},
    ): Promise<WalletToken> {
      let address: ContractAddress;
      try {
        address = parseAddress(input.trim());
      } catch {
        throw new WalletError(
          "invalidInput",
          "Enter a base58 contract address, or a Stellar address that starts with Z",
        );
      }
      const base58 = toBase58(address);
      if (base58 === NATIVE_TOKEN)
        throw new WalletError(
          "invalidInput",
          "The native token is always shown",
        );
      const { client, network } = await networks.connect();
      if (list(network).some((token) => token.address === base58))
        throw new WalletError("invalidInput", "This token is already added");
      if (list(network).length >= MAX_TOKENS)
        throw new WalletError(
          "invalidInput",
          `A network can have at most ${MAX_TOKENS} tokens`,
        );
      const metadata = await readMetadata(client, address);
      const token: TrackedToken = {
        networkId: network.id,
        networkHash: network.networkHash,
        address: base58,
        ...metadata,
      };
      // The network must not change while the wallet reads the token.
      const current = networks.selected();
      if (
        current.id !== network.id ||
        current.networkHash !== network.networkHash
      )
        throw new WalletError("networkChanged", "The network changed");
      assertCurrent();
      // Check again in the store queue: another page may have added tokens
      // while this one read the contract.
      await item.update((draft) => {
        const onNetwork = draft.filter(
          (entry) =>
            entry.networkId === token.networkId &&
            entry.networkHash === token.networkHash,
        );
        if (onNetwork.some((entry) => entry.address === token.address))
          throw new WalletError("invalidInput", "This token is already added");
        if (onNetwork.length >= MAX_TOKENS)
          throw new WalletError(
            "invalidInput",
            `A network can have at most ${MAX_TOKENS} tokens`,
          );
        return [...draft, token];
      });
      const { networkId: _id, networkHash: _hash, ...view } = token;
      return view;
    },

    remove: (address: string) => {
      const { id } = networks.selected();
      return item.update((draft) =>
        draft.filter(
          (entry) => !(entry.networkId === id && entry.address === address),
        ),
      );
    },

    /**
     * The native balance and each tracked token's balance of an account on
     * the selected network, in base units. A balance that cannot be read is
     * null. Throws `networkChanged` if the network changes meanwhile, so
     * that the result never mixes two networks.
     */
    async balances(account: string) {
      const { client, network } = await networks.connect();
      const tokens = list(network);
      const unchanged = () => {
        const current = networks.selected();
        if (
          current.id !== network.id ||
          current.networkHash !== network.networkHash
        )
          throw new WalletError("networkChanged", "The network changed");
      };
      const address = addressFromBase58(account);
      const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
      /** Each token's balance, as a decimal string, or null if unreadable. */
      const read = async (batch: readonly WalletToken[]) => {
        const balances = (
          binding: typeof ERC20 | typeof Token,
          tokens: readonly WalletToken[],
        ) =>
          readViews(
            client,
            {
              calls: tokens.map((token) =>
                binding.v0_1.getBalanceOf.viewRequest({
                  address: addressFromBase58(token.address),
                  args: { addr: address },
                }),
              ),
            },
            { signal },
          ).then(({ results }) => results);
        const values = await balances(ERC20, batch);
        const missing = batch.filter((_, index) =>
          needsTokenFallback(values[index]!),
        );
        const fallback = missing.length
          ? await balances(Token, missing).catch((error) => {
              if (classifyReadError(error, { signal }) === "unknown")
                throw error;
              return [];
            })
          : [];
        let next = 0;
        return values.map((value) => {
          const result = needsTokenFallback(value) ? fallback[next++] : value;
          return result?.kind === "return" ? result.value.toString() : null;
        });
      };
      /**
       * One read for every token. One token that answers with bytes the
       * client cannot decode fails the whole batch, so then each token is
       * read alone, and only that one shows as unknown. A network failure
       * makes no more reads.
       */
      const readBalances = async (
        batch: readonly WalletToken[],
      ): Promise<(string | null)[]> => {
        if (batch.length === 0) return [];
        try {
          return await read(batch);
        } catch (error) {
          // A node that is down or slow fails each read the same way: only
          // an answer that the client cannot read is worth a read per token.
          if (classifyReadError(error, { signal }) !== "unknown")
            return batch.map(() => null);
          return Promise.all(
            batch.map((token) =>
              read([token]).then(
                ([balance]) => balance ?? null,
                () => null,
              ),
            ),
          );
        }
      };
      const [native, tokenBalances] = await Promise.all([
        client
          .getBalance({ address }, { signal })
          .then((result) => result.rawBalance.toString())
          .catch(() => null),
        readBalances(tokens),
      ]);
      unchanged();
      return {
        networkId: network.id,
        networkHash: network.networkHash,
        native,
        tokens: tokens.map((token, index) => ({
          ...token,
          balance: tokenBalances[index] ?? null,
        })),
      };
    },

    /** Forget every token, after the wallet resets. */
    clear: () => item.set([]),

    /** Forget tokens on a network that ended, or on its old identity. */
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

export type TokensModule = ReturnType<typeof createTokens>;
