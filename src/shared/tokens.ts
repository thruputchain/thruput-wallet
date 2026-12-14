import {
  kNativeTokenDivisibility,
  NATIVE_TOKEN_ADDRESS,
  toBase58,
} from "@thruputchain/protocol";

/**
 * The native token's decimal places. The protocol sets its base units per
 * token, a power of ten.
 */
export const NATIVE_DECIMALS = kNativeTokenDivisibility.toString().length - 1;

/** Display unit until the network confirms its native symbol. */
export const NATIVE_SYMBOL = "native tokens";

/** The native token's contract address, base58. */
export const NATIVE_TOKEN = toBase58(NATIVE_TOKEN_ADDRESS);
