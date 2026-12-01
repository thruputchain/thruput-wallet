import {
  addressFromBase58,
  defaultWalletAdapter,
  formatUnits,
  gasAmount,
  isThruputError,
  parseAddress,
  parseUnits,
  prepareTransaction,
  toBase58,
  toHex0x,
  walletGasLimit,
  type ContractAddress,
  type Transaction,
} from "@thruputchain/client";
import { readViews } from "@thruputchain/client/actions";
import { ERC20 } from "@thruputchain/client/contracts";
import { serializeTransaction } from "@thruputchain/client/transaction";
import { WalletError } from "@/shared/errors";
import type {
  PreparedSend,
  SendRequest,
  SendResult,
  WalletAccount,
} from "@/shared/messages";
import { NATIVE_DECIMALS, NATIVE_SYMBOL, NATIVE_TOKEN } from "@/shared/tokens";
import type { AccountsModule } from "./accounts";
import { accountClaim } from "./keys";
import type { NetworksModule } from "./networks";
import type { PreviewsModule } from "./previews";
import type { SessionModule } from "./session";
import { signFor } from "./signing";
import type { TokensModule } from "./tokens";
import {
  sendFailureMessage,
  sendOutcome,
  TransactionNotSaved,
  type TransactionsModule,
} from "./transactions";

/**
 * The DefaultWallet's own work in a transfer, added to the call's budget.
 * Measured on a local node (hog-devnode 0.1.37): the whole transaction used
 * about 41,000 gas for a native transfer and 44,000 for the example ERC20,
 * for new and existing recipients alike.
 */
const WALLET_OVERHEAD = gasAmount(200_000n);

function limits(call: bigint) {
  const gas = gasAmount(call);
  return {
    call: gas,
    root: walletGasLimit([{ gas_limit: gas }], WALLET_OVERHEAD),
  };
}

/**
 * Compute limits for the wallet's own transfers. Other tokens can do more
 * work than the example ERC20, so the margins are wide. A limit costs
 * nothing: it only reserves free balance while the transaction waits.
 */
export const SEND_LIMITS = {
  native: limits(200_000n),
  token: limits(500_000n),
} as const;
/** A prepared send waits this long for the user to confirm it. */
const PREPARED_TTL_MS = 2 * 60_000;
/** Blocks left before expiry that a send needs to have a fair chance. */
const EXPIRY_MARGIN = 10n;

/** A transfer that the user reviews before the wallet signs it. */
interface Prepared {
  id: string;
  epoch: number;
  networkId: string;
  networkHash: string;
  accountId: string;
  transaction: Transaction;
  hex: string;
  summary: string;
  expiresAt: number;
}

export interface SendsOptions {
  session: SessionModule;
  accounts: AccountsModule;
  networks: NetworksModule;
  tokens: TokensModule;
  previews: PreviewsModule;
  transactions: TransactionsModule;
  now?: () => number;
}

/**
 * Transfers from the wallet: the native token or a tracked token. The wallet
 * prepares the transaction, the user reviews the same preview as an app
 * approval, and only then does the wallet sign, record and send it.
 */
export function createSends({
  session,
  accounts,
  networks,
  tokens,
  previews,
  transactions,
  now = Date.now,
}: SendsOptions) {
  /** The one transfer that waits for review. Lives in memory only. */
  let prepared: Prepared | null = null;

  function selectedAccount(): WalletAccount {
    const account = accounts
      .list()
      .find((entry) => entry.id === accounts.selectedId());
    if (!account) throw new WalletError("locked", "Unlock the wallet first");
    return account;
  }

  return {
    /** Check a transfer and prepare it for review. Nothing is signed. */
    async prepare(request: SendRequest): Promise<PreparedSend> {
      const started = session.epoch();
      const account = selectedAccount();
      let recipient: ContractAddress;
      try {
        recipient = parseAddress(request.recipient.trim());
      } catch {
        throw new WalletError(
          "invalidInput",
          "Enter a base58 address, or a Stellar address that starts with Z",
        );
      }
      const { client, network } = await networks.connect();
      // A full queue must fail before the review, not after it.
      transactions.assertRoom(network.id, 0);
      const native = request.token === null;
      const token = native
        ? {
            address: NATIVE_TOKEN,
            symbol: NATIVE_SYMBOL,
            decimals: NATIVE_DECIMALS,
          }
        : tokens.list(network).find((entry) => entry.address === request.token);
      if (!token)
        throw new WalletError(
          "invalidInput",
          "Add this token to the wallet first",
        );
      let amount: bigint;
      try {
        amount = parseUnits(request.amount.trim(), token.decimals);
      } catch {
        throw new WalletError(
          "invalidInput",
          `Enter a decimal amount, such as 1.5, with at most ${token.decimals} decimal places`,
        );
      }
      if (amount <= 0n)
        throw new WalletError("invalidInput", "Enter an amount above zero");
      const show = (value: bigint) =>
        `${formatUnits(value, token.decimals)} ${token.symbol}`;
      const showNative = (value: bigint) =>
        `${formatUnits(value, NATIVE_DECIMALS)} ${NATIVE_SYMBOL}`;

      const budget = native ? SEND_LIMITS.native : SEND_LIMITS.token;
      const tokenAddress = addressFromBase58(token.address);
      const balanceOf = async (owner: ContractAddress) =>
        native
          ? (await client.getBalance({ address: owner })).rawBalance
          : await readViews(client, {
              calls: [
                ERC20.v0_1.getBalanceOf.viewRequest({
                  address: tokenAddress,
                  args: { addr: owner },
                }),
              ],
            }).then(({ results: [result] }) => {
              if (result.kind !== "return")
                throw new WalletError(
                  "invalidInput",
                  `The ${token.symbol} contract did not report a balance`,
                );
              return result.value;
            });
      let held: bigint;
      let free: bigint;
      let received: bigint;
      try {
        const sender = addressFromBase58(account.address);
        [held, free, received] = await Promise.all([
          balanceOf(sender),
          native
            ? Promise.resolve(-1n)
            : client.getBalance({ address: sender }).then((r) => r.rawBalance),
          balanceOf(recipient),
        ]);
        if (native) free = held;
      } catch (error) {
        if (error instanceof WalletError) throw error;
        throw unreachable();
      }
      if (amount > held)
        throw new WalletError(
          "invalidInput",
          `Not enough ${token.symbol}. The account holds ${show(held)}.`,
        );
      if (budget.root > free)
        throw new WalletError(
          "invalidInput",
          `The account's free balance must cover the compute limit of ${showNative(budget.root)}. It holds ${showNative(free)}.`,
        );

      // A new recipient's first balance needs a storage deposit.
      const notes: string[] = [];
      if (received === 0n) {
        if (native) {
          const costs = await client
            .getChainConfig()
            .then((config) => config.execution?.storageCosts)
            .catch(() => {
              throw unreachable();
            });
          if (costs === undefined)
            notes.push(
              "This address holds no native tokens yet. A small part of this first transfer stays locked as its storage deposit.",
            );
          else {
            const deposit = BigInt(costs.balanceCost);
            if (amount <= deposit)
              throw new WalletError(
                "invalidInput",
                `This address holds no native tokens yet. ${showNative(deposit)} of its first transfer stays locked as a storage deposit, so send more than that.`,
              );
            notes.push(
              `This address holds no native tokens yet. ${showNative(deposit)} of this first transfer stays locked as its storage deposit, so ${showNative(amount - deposit)} is free to use.`,
            );
          }
        } else
          notes.push(
            `This address holds no ${token.symbol} yet. The token contract pays a storage deposit for its new balance. If the contract lacks native tokens, the network excludes the transfer, and Activity shows why.`,
          );
      }

      const transfer = ERC20.v0_1.transfer.invocation(
        tokenAddress,
        budget.call,
        { receiver: recipient, amount },
      );
      // The review needs no seed: the wallet decrypts it only to sign.
      const owner = accountClaim(account.publicKey);
      const transaction = await prepareTransaction(client, owner, {
        invocation: defaultWalletAdapter.createRootInvocation(
          addressFromBase58(account.address),
          { invocation: transfer, gasLimit: budget.root },
        ),
      }).catch((error: unknown) => {
        // Only the chain tip read can fail; a local check is a wallet bug.
        if (isThruputError(error)) throw unreachable();
        throw error;
      });
      const hex = toHex0x(serializeTransaction(transaction));
      const summary = await previews.summarize(
        transaction,
        hex,
        account.address,
      );
      // The review belongs to this session, network and account.
      session.assertEpoch(started);
      const current = networks.selected();
      if (
        current.id !== network.id ||
        current.networkHash !== network.networkHash ||
        selectedAccount().id !== account.id
      )
        throw new WalletError("stale", "The wallet changed. Try again.");
      prepared = {
        id: crypto.randomUUID(),
        epoch: started,
        networkId: network.id,
        networkHash: network.networkHash,
        accountId: account.id,
        transaction,
        hex,
        summary: `Send ${show(amount)}`,
        expiresAt: now() + PREPARED_TTL_MS,
      };
      return {
        id: prepared.id,
        recipient: toBase58(recipient),
        amount: show(amount),
        token: native ? null : token.address,
        account: account.address,
        notes,
        transaction: summary,
      };
    },

    /**
     * Sign, record and send the transfer that the user reviewed. When the
     * wallet cannot tell whether the send reached the network, it returns
     * the hash with `confirmed: false`: the record tracks it, and the user
     * must check it before sending again.
     */
    async confirm(id: string): Promise<SendResult> {
      const send = prepared;
      // Another page's review stays ready.
      if (!send || send.id !== id || send.expiresAt <= now())
        throw new WalletError(
          "invalidInput",
          "This transfer is no longer ready. Prepare it again.",
        );
      // A review works once.
      prepared = null;
      const assertCurrent = () => {
        session.assertEpoch(send.epoch);
        const network = networks.selected();
        if (
          network.id !== send.networkId ||
          network.networkHash !== send.networkHash ||
          accounts.selectedId() !== send.accountId
        )
          throw new WalletError("stale", "The wallet changed. Try again.");
      };
      assertCurrent();
      const client = await networks.client();
      // A transaction that expires soon could not commit in time.
      let tip: bigint;
      try {
        tip = (await client.getChainTip()).blockHeight;
      } catch {
        throw new WalletError(
          "unavailable",
          "Could not reach the network. Prepare the transfer again.",
        );
      }
      if (
        tip + EXPIRY_MARGIN >=
        send.transaction.uniquifier.block_expiry_height
      )
        throw new WalletError(
          "invalidInput",
          "This transfer expired while it waited. Prepare it again.",
        );
      assertCurrent();
      const account = selectedAccount();
      const signed = await signFor(
        accounts,
        account,
        send.transaction,
        send.hex,
        send.networkHash,
      );
      assertCurrent();
      try {
        const hash = await transactions.broadcast(
          client,
          {
            networkId: send.networkId,
            networkHash: send.networkHash,
            account: account.address,
            origin: "wallet",
            summary: send.summary,
            signedTransaction: signed.signedTransaction,
          },
          assertCurrent,
        );
        return { hash, confirmed: true };
      } catch (error) {
        if (error instanceof WalletError) throw error;
        if (error instanceof TransactionNotSaved)
          throw new WalletError("internal", error.message);
        // The bytes may be on the network. Do not invite a second transfer.
        if (sendOutcome(error) === "unknown")
          return { hash: signed.hash, confirmed: false };
        throw new WalletError("unavailable", sendFailureMessage(error));
      }
    },

    /** Forget a prepared transfer, after a lock or a network change. */
    clear() {
      prepared = null;
    },
  };
}

export type SendsModule = ReturnType<typeof createSends>;

const unreachable = () =>
  new WalletError(
    "unavailable",
    "Could not reach the network. Check it and try again.",
  );
