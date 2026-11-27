import {
  addressFromBase58,
  parseAddress,
  toBase58,
  type ContractAddress,
  type CoreThruputClient,
} from "@thruputchain/client";
import { readViews } from "@thruputchain/client/actions";
import { ERC20, ERC20Metadata } from "@thruputchain/client/contracts";
import { NATIVE_TOKEN_ADDRESS } from "@thruputchain/protocol";
import { WalletError } from "@/shared/errors";
import type { WalletNetwork, WalletToken } from "@/shared/messages";
import type { NetworksModule } from "./networks";
import { clean } from "./preview-format";
import type { Store } from "./store";

/** At most this many tokens are tracked on each network. */
export const MAX_TOKENS = 32;
/** Token metadata shows at most this many characters. */
const MAX_SYMBOL = 16;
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

/** Characters that draw as nothing, such as fillers and joiners. */
const BLANK = /[\p{Default_Ignorable_Code_Point}\p{White_Space}\uFFFD]/gu;

/** Whether text has a character that shows, after cleaning. */
const visible = (text: string) => clean(text).replace(BLANK, "") !== "";

/** A token name to show, or null if it would show nothing. */
function shownName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = shown(value, MAX_NAME);
  return visible(text) ? text : null;
}

/** Text from a contract: cleaned, trimmed and cut to whole characters. */
const shown = (text: string, max: number) =>
  Array.from(clean(text).trim()).slice(0, max).join("");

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
    let results;
    try {
      ({ results } = await readViews(
        client,
        {
          calls: [
            ERC20Metadata.v0_1.symbol.viewRequest({ address }),
            ERC20Metadata.v0_1.name.viewRequest({ address }),
            ERC20Metadata.v0_1.decimals.viewRequest({ address }),
          ],
        },
        { signal: AbortSignal.timeout(READ_TIMEOUT_MS) },
      ));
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

    /** Track a token by its contract address: base58 or a Z StrKey. */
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
          "Enter a contract address that starts with Z, or a base58 address",
        );
      }
      const base58 = toBase58(address);
      if (base58 === toBase58(NATIVE_TOKEN_ADDRESS))
        throw new WalletError(
          "invalidInput",
          "The native token is always shown",
        );
      // Connect first: the first use of Futurenet learns its identity.
      const client = await networks.client();
      const network = networks.selected();
      if (network.networkHash === null)
        throw new WalletError("unavailable", "The network is not available");
      if (list().some((token) => token.address === base58))
        throw new WalletError("invalidInput", "This token is already added");
      if (list().length >= MAX_TOKENS)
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
      // Connect first: the first use of Futurenet learns its identity.
      const client = await networks.client();
      const network = networks.selected();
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
      const [native, tokenBalances] = await Promise.all([
        client
          .getBalance({ address }, { signal })
          .then((result) => result.rawBalance.toString())
          .catch(() => null),
        tokens.length === 0
          ? Promise.resolve([])
          : readViews(
              client,
              {
                calls: tokens.map((token) =>
                  ERC20.v0_1.getBalanceOf.viewRequest({
                    address: addressFromBase58(token.address),
                    args: { addr: address },
                  }),
                ),
              },
              { signal },
            )
              .then(({ results }) =>
                results.map((result) =>
                  result.kind === "return" ? result.value.toString() : null,
                ),
              )
              .catch(() => tokens.map(() => null)),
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
