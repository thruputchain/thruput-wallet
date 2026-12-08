import { addressFromBase58 } from "@thruputchain/client";
import { formatAddress } from "@/shared/addresses";

/** A base58 address as the user sees it: base58, or a Z StrKey in Stellar mode. */
export function displayAddress(base58: string, stellarMode: boolean): string {
  return formatAddress(addressFromBase58(base58), stellarMode);
}

/** A placeholder for an address input, in the user's address form. */
export function addressPlaceholder(stellarMode: boolean): string {
  return stellarMode ? "Z…" : "Base58 address";
}

/** The first and last characters of a long value, for compact display. */
export function shorten(value: string, edge = 6): string {
  return value.length <= edge * 2 + 1
    ? value
    : `${value.slice(0, edge)}…${value.slice(-edge)}`;
}

/** A whole number from a decimal string, with digit grouping: "1,000,000". */
export function formatCount(decimal: string): string {
  return new Intl.NumberFormat("en-US").format(BigInt(decimal));
}

/** An auto-lock duration for display, for example "15 minutes" or "1 hour". */
export function minutesLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = minutes / 60;
  return `${hours} ${hours === 1 ? "hour" : "hours"}`;
}

/** A page on a network's explorer, such as `/tx/<hash>`. */
export function explorerLink(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}${path}`;
}

/** How far away an expiry is, at about 2 seconds a block. */
export function expiresIn(blocks: bigint): string {
  if (blocks <= 0n) return "expired";
  const minutes = Math.round(Number(blocks) / 30);
  const blockText = `in ${formatCount(blocks.toString())} ${blocks === 1n ? "block" : "blocks"}`;
  return minutes < 1
    ? `${blockText}, under a minute`
    : `${blockText}, about ${formatCount(String(minutes))} ${minutes === 1 ? "minute" : "minutes"}`;
}

/** Raw hex longer than this shows collapsed, with its start as a summary. */
export const COLLAPSE_CHARS = 240;

/**
 * Whether a preview value shows collapsed: only long raw hex does. Decoded
 * text always shows whole, so that a long field cannot push the fields after
 * it out of sight.
 */
export function collapses(text: string): boolean {
  return text.length > COLLAPSE_CHARS && /^0x[0-9a-f]*$/.test(text);
}
