import type { WalletProviderInfo } from "@thruputchain/client/provider";

/**
 * The identity that the wallet announces to pages. Thruput Varial uses
 * `network.thruput.varial`, so both wallets can be installed together.
 */
export const PROVIDER_INFO: WalletProviderInfo = Object.freeze({
  id: "network.thruput.wallet",
  name: "Thruput Wallet",
  version: "2.0.0",
});

/** The native DefaultWallet limit on calls in one atomic batch. */
export const MAX_BATCH_CALLS = 16;
