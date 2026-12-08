import {
  Ed25519Signer,
  hashFromBase58,
  hashSignedTransaction,
  networkHash as toNetworkHash,
  toBase58,
  toHex0x,
  type Transaction,
} from "@thruputchain/client";
import {
  verifySignOperationResult,
  verifySignTransactionResult,
  type SignOperationResult,
  type SignTransactionResult,
  type WalletAccount as WireAccount,
} from "@thruputchain/client/provider";
import {
  serializeSignedTransaction,
  signTransaction,
} from "@thruputchain/client/transaction";
import type { WalletAccount } from "@/shared/messages";
import type { AccountsModule } from "./accounts";
import { accountFromSeed } from "./keys";

/** An account as the provider contract shows it to apps. */
export function toWire(account: WalletAccount): WireAccount {
  return { address: account.address, publicKey: account.publicKey, nonce: "0" };
}

/**
 * Sign a transaction with an account's key, and check the result as an app
 * would, so that a wallet bug can never produce a signature that differs
 * from what the user approved. The seed is zeroed after use.
 *
 * `hex` is the unsigned transaction as hex: the exact bytes that the user saw.
 */
export async function signFor(
  accounts: AccountsModule,
  account: WalletAccount,
  transaction: Transaction,
  hex: string,
  networkHash: string,
): Promise<SignTransactionResult> {
  const seed = await accounts.seedFor(account.id);
  let signed;
  try {
    signed = await signTransaction(
      transaction,
      accountFromSeed(seed).signers,
      toNetworkHash(hashFromBase58(networkHash)),
    );
  } finally {
    seed.fill(0);
  }
  return verifySignTransactionResult(
    {
      signedTransaction: toHex0x(serializeSignedTransaction(signed)),
      hash: toBase58(hashSignedTransaction(signed)),
    },
    hex,
    toWire(account),
    networkHash,
  );
}

/**
 * Sign a `SignedOp` operation's preimage with an account's Ed25519 key, and
 * check the signature as an app would. The seed is zeroed after use.
 */
export async function signOperationFor(
  accounts: AccountsModule,
  account: WalletAccount,
  preimage: Uint8Array,
): Promise<SignOperationResult> {
  const seed = await accounts.seedFor(account.id);
  let signature: Uint8Array;
  try {
    signature = (await Ed25519Signer.fromSeed(seed).sign(preimage)).ed25519;
  } finally {
    seed.fill(0);
  }
  return verifySignOperationResult(
    { signature: toHex0x(signature) },
    preimage,
    toWire(account),
  );
}
