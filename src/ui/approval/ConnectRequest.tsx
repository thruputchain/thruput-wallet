import { useState } from "react";
import type { ConnectApprovalView, WalletAccount } from "@/shared/messages";
import { Button } from "../components/Button";
import { Checkbox } from "../components/Field";
import { Notice } from "../components/Notice";
import { Page } from "../components/Page";
import { shorten } from "../format";
import {
  errorMessage,
  useLoadedState,
  useShowAddress,
  useWalletAction,
} from "../wallet";
import { RejectButton, SiteHeader } from "./shared";

export function ConnectRequest({
  approval,
}: {
  approval: ConnectApprovalView;
}) {
  const show = useShowAddress();
  const state = useLoadedState();
  const decide = useWalletAction("decideApproval");
  const visible = state.accounts.filter((account) => !account.hidden);
  const [chosen, setChosen] = useState<string[]>(() =>
    state.selectedAccountId ? [state.selectedAccountId] : [],
  );
  const network = state.networks.find(
    (entry) => entry.id === approval.networkId,
  );
  const host = new URL(approval.origin).host;

  function toggle(account: WalletAccount, on: boolean) {
    setChosen((current) =>
      on
        ? [...current.filter((id) => id !== account.id), account.id]
        : current.filter((id) => id !== account.id),
    );
  }

  return (
    <Page
      title={`Connect to ${host}`}
      description={`On ${network?.name ?? "this network"}. Choose the accounts that this site can see.`}
    >
      <SiteHeader origin={approval.origin} />
      <fieldset className="grid gap-3">
        <legend className="sr-only">Accounts</legend>
        {visible.map((account) => (
          <Checkbox
            key={account.id}
            name={`account-${account.id}`}
            checked={chosen.includes(account.id)}
            onChange={(event) => toggle(account, event.target.checked)}
            label={
              <span className="grid">
                <span className="font-medium">{account.name}</span>
                <span className="font-mono text-muted-foreground">
                  {shorten(show(account.address))}
                </span>
              </span>
            }
          />
        ))}
      </fieldset>
      <Notice>
        The site will see these addresses, and can ask you to approve
        transactions. It cannot sign anything without your approval.
      </Notice>
      {decide.error && (
        <Notice tone="error">{errorMessage(decide.error)}</Notice>
      )}
      <div className="grid grid-cols-2 gap-3">
        <RejectButton id={approval.id} label="Reject" />
        <Button
          variant="primary"
          disabled={chosen.length === 0 || decide.isPending}
          onClick={() =>
            decide.mutate(
              { id: approval.id, approve: true, accountIds: chosen },
              { onSuccess: () => window.close() },
            )
          }
        >
          Connect
        </Button>
      </div>
    </Page>
  );
}
