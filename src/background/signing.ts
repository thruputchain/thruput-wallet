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
  verifySignTransactionResult,
  type SignTransactionResult,
  type WalletAccount as WireAccount,
} from "@thruputchain/client/provider";
import {
  serializeSignedTransaction,
  signTransaction,
} from "@thruputchain/client/transaction";
import type { WalletAccount } from "@/shared/messages";
import type { AccountsModule } from "./accounts";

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
      [{ signer: Ed25519Signer.fromSeed(seed), publicKeyId: 0n }],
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
