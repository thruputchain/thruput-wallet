import type { ReactNode } from "react";
import type { SignApprovalView } from "@/shared/messages";
import { Button } from "../components/Button";
import { Notice } from "../components/Notice";
import { Page } from "../components/Page";
import { TransactionPreview } from "../components/TransactionPreview";
import { displayAddress, formatCount, shorten } from "../format";
import { errorMessage, useLoadedState, useWalletAction } from "../wallet";
import { RejectButton, SiteHeader } from "./shared";

/** Whether the network would drop the transaction for lack of free balance. */
function exceedsFreeBalance({
  computeLimit,
  freeBalance,
}: SignApprovalView["transaction"]): boolean {
  return freeBalance !== null && BigInt(computeLimit) > BigInt(freeBalance);
}

export function SignRequest({ approval }: { approval: SignApprovalView }) {
  const state = useLoadedState();
  const decide = useWalletAction("decideApproval");
  const { transaction } = approval;
  const account = state.accounts.find(
    (entry) => entry.address === approval.account,
  );
  const network = state.networks.find(
    (entry) => entry.id === approval.networkId,
  );
  const host = new URL(approval.origin).host;

  return (
    <Page
      title={`Sign for ${host}`}
      description={`On ${network?.name ?? "this network"}. Check the transaction before you sign it.`}
    >
      <SiteHeader origin={approval.origin} />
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
            {account?.name ?? "Unknown account"}
          </span>{" "}
          <span className="font-mono text-muted-foreground">
            {shorten(displayAddress(approval.account))}
          </span>
        </Detail>
        <Detail
          label="Compute limit"
          hint="No fee. Your free balance must cover this limit."
        >
          {formatCount(transaction.computeLimit)}
        </Detail>
        <Detail label="Free balance">
          {transaction.freeBalance === null
            ? "Unknown"
            : formatCount(transaction.freeBalance)}
        </Detail>
        <Detail label="Expires after block">
          {formatCount(transaction.expiryHeight)}
        </Detail>
      </dl>
      <TransactionPreview preview={transaction.preview} />
      <div className="grid gap-0.5 text-sm/5">
        <p className="text-muted-foreground">Transaction hash</p>
        <p className="font-mono text-xs/4 break-all text-foreground">
          {transaction.hash}
        </p>
      </div>
      <Notice>
        Signing does not send the transaction. The site can send it once, within
        10 minutes.
      </Notice>
      {decide.error && (
        <Notice tone="error">{errorMessage(decide.error)}</Notice>
      )}
      <div className="sticky bottom-0 -mx-4 grid grid-cols-2 gap-3 border-t border-line bg-background p-4">
        <RejectButton id={approval.id} label="Reject" />
        <Button
          variant="primary"
          disabled={decide.isPending}
          onClick={() =>
            decide.mutate(
              { id: approval.id, approve: true },
              { onSuccess: () => window.close() },
            )
          }
        >
          Sign
        </Button>
      </div>
    </Page>
  );
}

function Detail({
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
