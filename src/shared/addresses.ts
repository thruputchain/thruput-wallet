import {
  addressToStrkey,
  toBase58,
  type ContractAddress,
} from "@thruputchain/client";

/**
 * An address as the user sees it: base58, or a Z StrKey when Stellar mode is
 * on. Address inputs accept both forms in either mode.
 */
export function formatAddress(
  address: ContractAddress,
  stellarMode: boolean,
): string {
  return stellarMode ? addressToStrkey(address) : toBase58(address);
}
