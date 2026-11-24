import {
  createPubkeyAccount,
  Ed25519Signer,
  toBase58,
  type PubkeyAccount,
} from "@thruputchain/client";
import { CryptographicScheme } from "@thruputchain/protocol";
import { hmac } from "@noble/hashes/hmac.js";
import { sha512 } from "@noble/hashes/sha2.js";
import {
  generateMnemonic as generateBip39,
  mnemonicToSeedSync,
  validateMnemonic,
} from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { WalletError } from "@/shared/errors";

/** SEP-0005 path prefix: `m/44'/148'`. Account `n` is `m/44'/148'/n'`. */
const SEP5_PATH = [44, 148] as const;
const HARDENED = 0x8000_0000;
const MAX_INDEX = HARDENED - 1;

/** New wallets use 24 words (256 bits), as SEP-0005 recommends. */
export function generateMnemonic(): string {
  return generateBip39(wordlist, 256);
}

/**
 * Normalize a phrase that a user typed, and check it. Restore accepts 12 or
 * 24 words, so that phrases from Stellar wallets also work.
 */
export function normalizeMnemonic(input: string): string {
  const words = input.trim().toLowerCase().split(/\s+/);
  const mnemonic = words.join(" ");
  if (
    (words.length !== 12 && words.length !== 24) ||
    !validateMnemonic(mnemonic, wordlist)
  )
    throw new WalletError(
      "invalidInput",
      "Enter a valid 12- or 24-word recovery phrase",
    );
  return mnemonic;
}

/**
 * The Ed25519 seed of account `index`, derived with SEP-0005: BIP39 (no
 * passphrase), then SLIP-0010 along `m/44'/148'/index'`.
 */
export function deriveSeed(mnemonic: string, index: number): Uint8Array {
  if (!Number.isInteger(index) || index < 0 || index > MAX_INDEX)
    throw new RangeError("Account index out of range");
  const seed = mnemonicToSeedSync(mnemonic);
  let node = hmac(sha512, new TextEncoder().encode("ed25519 seed"), seed);
  seed.fill(0);
  for (const child of [...SEP5_PATH, index]) {
    // SLIP-0010 Ed25519 allows only hardened children: 0x00 || key || index'.
    const data = new Uint8Array(37);
    data.set(node.subarray(0, 32), 1);
    new DataView(data.buffer).setUint32(33, child + HARDENED);
    const next = hmac(sha512, node.subarray(32), data);
    node.fill(0);
    data.fill(0);
    node = next;
  }
  const key = node.slice(0, 32);
  node.fill(0);
  return key;
}

/** The Thruput pubkey account for an Ed25519 seed, with account nonce zero. */
export function accountFromSeed(seed: Uint8Array): PubkeyAccount {
  return createPubkeyAccount({ signer: Ed25519Signer.fromSeed(seed) });
}

/** The public identity of a seed, as the wallet stores and shows it. */
export function publicIdentity(seed: Uint8Array) {
  const account = accountFromSeed(seed);
  if (account.publicKey.scheme !== CryptographicScheme.Ed25519)
    throw new Error("Expected an Ed25519 account");
  return {
    address: toBase58(account.address),
    publicKey: toBase58(account.publicKey.ed25519),
  };
}
