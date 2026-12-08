import type { ReactNode } from "react";
import { formatUnits } from "@thruputchain/client";
import type { TransactionSummary } from "@/shared/messages";
import { NATIVE_DECIMALS, NATIVE_SYMBOL } from "@/shared/tokens";
import { expiresIn, formatCount, shorten } from "../format";
import { useShowAddress } from "../wallet";
import { Notice } from "./Notice";
import { TransactionPreview } from "./TransactionPreview";

/** Whether the network would drop the transaction for lack of free balance. */
function exceedsFreeBalance({
  computeLimit,
  freeBalance,
}: TransactionSummary): boolean {
  return freeBalance !== null && BigInt(computeLimit) > BigInt(freeBalance);
}

/**
 * What the user checks before the wallet signs a transaction: warnings, the
 * account, the compute limit, the free balance, the expiry, what the
 * transaction does, and its hash. App approvals and wallet sends share it.
 */
export function TransactionReview({
  transaction,
  account,
}: {
  transaction: TransactionSummary;
  account: { name: string | undefined; address: string };
}) {
  const show = useShowAddress();
  return (
    <>
      {transaction.freeBalance === null ? (
        <Notice tone="warning">
          The wallet could not read this account's free balance. If it does not
          cover the compute limit, the network will drop this transaction.
        </Notice>
      ) : (
        exceedsFreeBalance(transaction) && (
          <Notice tone="warning">
            The compute limit is larger than this account's free balance, so the
            network will drop this transaction. Add funds to the account first.
          </Notice>
        )
      )}
      <dl className="grid gap-2 text-sm/5">
        <Detail label="Account">
          <span className="font-medium">
            {account.name ?? "Unknown account"}
          </span>{" "}
          <span className="font-mono text-muted-foreground">
            {shorten(show(account.address))}
          </span>
        </Detail>
        <Detail
          label="Compute limit"
          hint="No fee. Your free balance must cover this limit."
        >
          {formatCount(transaction.computeLimit)} (
          {formatUnits(BigInt(transaction.computeLimit), NATIVE_DECIMALS)}{" "}
          {NATIVE_SYMBOL})
        </Detail>
        <Detail label="Free balance">
          {transaction.freeBalance === null
            ? "Unknown"
            : `${formatUnits(BigInt(transaction.freeBalance), NATIVE_DECIMALS)} ${NATIVE_SYMBOL}`}
        </Detail>
        <Detail label="Expires after block">
          {formatCount(transaction.expiryHeight)}
          {transaction.blocksLeft !== null &&
            ` (${expiresIn(BigInt(transaction.blocksLeft))})`}
        </Detail>
      </dl>
      <TransactionPreview preview={transaction.preview} />
      <div className="grid gap-0.5 text-sm/5">
        <p className="text-muted-foreground">Transaction hash</p>
        <p className="font-mono text-xs/4 break-all text-foreground">
          {transaction.hash}
        </p>
      </div>
    </>
  );
}

export function Detail({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-right break-words text-foreground">
        {children}
      </dd>
      {hint && (
        <dd className="col-span-2 text-xs/4 text-muted-foreground">{hint}</dd>
      )}
    </div>
  );
}
