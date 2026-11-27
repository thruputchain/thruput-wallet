import type { SignApprovalView } from "@/shared/messages";
import { Button } from "../components/Button";
import { Notice } from "../components/Notice";
import { Page } from "../components/Page";
import { TransactionReview } from "../components/TransactionReview";
import { errorMessage, useLoadedState, useWalletAction } from "../wallet";
import { RejectButton, SiteHeader } from "./shared";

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
      <TransactionReview
        transaction={transaction}
        account={{ name: account?.name, address: approval.account }}
      />
      <Notice>
        Signing does not send the transaction. The site gets the signed
        transaction, and can send it once, until it expires.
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
