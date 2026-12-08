import type { OperationApprovalView } from "@/shared/messages";
import { Button } from "../components/Button";
import { Notice } from "../components/Notice";
import { Page } from "../components/Page";
import { Value } from "../components/TransactionPreview";
import { Detail } from "../components/TransactionReview";
import { expiresIn, formatCount, shorten } from "../format";
import {
  errorMessage,
  useLoadedState,
  useShowAddress,
  useWalletAction,
} from "../wallet";
import { RejectButton, SiteHeader } from "./shared";

/** A site asks the user to sign a `SignedOp` operation. */
export function OperationRequest({
  approval,
}: {
  approval: OperationApprovalView;
}) {
  const state = useLoadedState();
  const show = useShowAddress();
  const decide = useWalletAction("decideApproval");
  const { operation } = approval;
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
      description={`On ${network?.name ?? "this network"}. Check the request before you sign it.`}
    >
      <SiteHeader origin={approval.origin} />
      <dl className="grid gap-2 text-sm/5">
        <Detail label="Account">
          <span className="font-medium">
            {account?.name ?? "Unknown account"}
          </span>{" "}
          <span className="font-mono text-muted-foreground">
            {shorten(show(approval.account))}
          </span>
        </Detail>
        <Detail label="Expires after block">
          {formatCount(operation.expiryHeight)}
          {operation.blocksLeft !== null &&
            ` (${expiresIn(BigInt(operation.blocksLeft))})`}
        </Detail>
        <Detail label="Nonce">
          <span className="font-mono">{operation.nonce}</span>
        </Detail>
      </dl>
      <div className="grid gap-0.5 text-sm/5">
        <p className="text-muted-foreground">Contract that acts on it</p>
        {operation.contractName && (
          <p className="font-medium text-foreground">
            {operation.contractName}
          </p>
        )}
        <p
          className="font-mono text-xs/4 break-all text-foreground"
          data-testid="operation-contract"
        >
          {show(operation.verifyingContract)}
        </p>
      </div>
      <section className="grid gap-2 rounded-lg bg-surface p-3 text-sm/5">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="min-w-0 font-medium break-words text-foreground">
            {operation.requestType}
          </h2>
          <p className="shrink-0 text-xs/4 text-muted-foreground">
            On-chain spec
          </p>
        </div>
        <div
          className="font-mono text-xs/4 break-all text-foreground"
          data-testid="operation-request"
        >
          <Value text={operation.request} />
        </div>
      </section>
      <p className="text-xs/4 text-muted-foreground">
        The contract's spec on the chain gives this request's type, not the
        site. Decoding shows what the request asks for. It does not prove what
        the contract does.
      </p>
      <Notice>
        Signing sends nothing. The site gets the signature, and can use it until
        it expires. A contract that follows SignedOp accepts it only once.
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
