import { addressFromBase58, addressToStrkey } from "@thruputchain/client";

/** A base58 account address as the Z StrKey that users see. */
export function displayAddress(base58: string): string {
  return addressToStrkey(addressFromBase58(base58));
}

/** The first and last characters of a long value, for compact display. */
export function shorten(value: string, edge = 6): string {
  return value.length <= edge * 2 + 1
    ? value
    : `${value.slice(0, edge)}…${value.slice(-edge)}`;
}
