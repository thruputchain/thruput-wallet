import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { ApprovalView, WalletAccount } from "@/shared/messages";
import { callWallet } from "@/shared/wallet";
import { Button } from "../components/Button";
import { Checkbox } from "../components/Field";
import { Notice } from "../components/Notice";
import { Page } from "../components/Page";
import { displayAddress, shorten } from "../format";
import { Unlock } from "../screens/Unlock";
import {
  createQueryClient,
  errorMessage,
  useLoadedState,
  useWalletAction,
  useWalletEvents,
  useWalletState,
} from "../wallet";

/** The approval window. Its URL carries only a random approval ID. */
export function ApprovalApp() {
  const [queryClient] = useState(createQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <main className="isolate grid min-h-dvh content-start gap-4 p-4">
        <Approval id={new URLSearchParams(location.search).get("id") ?? ""} />
      </main>
    </QueryClientProvider>
  );
}

function Approval({ id }: { id: string }) {
  useWalletEvents();
  const state = useWalletState();
  // Polling keeps the background awake while the user reads, and notices
  // when the request ends elsewhere. It does not count as activity.
  const approval = useQuery({
    queryKey: ["wallet", "approval", id],
    queryFn: () => callWallet("getApproval", { id }),
    refetchInterval: 20_000,
  });

  if (state.isPending || approval.isPending)
    return (
      <p className="text-sm/5 text-muted-foreground" role="status">
        Loading…
      </p>
    );
  if (approval.isError || !approval.data)
    return (
      <Page title="Request ended">
        <p className="text-sm/5 text-muted-foreground">
          This request is no longer waiting. You can close this window.
        </p>
        <div>
          <Button onClick={() => window.close()}>Close</Button>
        </div>
      </Page>
    );
  if (!state.data)
    return <Notice tone="error">{errorMessage(state.error)}</Notice>;
  if (!state.data.hasVault)
    return (
      <Page title="No wallet yet">
        <p className="text-sm/5 text-muted-foreground">
          Create or restore a wallet from the Thruput Wallet button in the
          toolbar, then try again.
        </p>
        <RejectButton id={id} label="Close" />
      </Page>
    );
  if (state.data.locked)
    return (
      <>
        <SiteHeader origin={approval.data.origin} />
        <Unlock />
      </>
    );
  return <ConnectRequest approval={approval.data} />;
}

function SiteHeader({ origin }: { origin: string }) {
  return (
    <p className="rounded-lg bg-surface p-3 text-sm/5 text-muted-foreground">
      Request from{" "}
      <span className="font-medium break-all text-foreground">{origin}</span>
    </p>
  );
}

function RejectButton({ id, label }: { id: string; label: string }) {
  const decide = useWalletAction("decideApproval");
  return (
    <Button
      disabled={decide.isPending}
      onClick={() =>
        decide.mutate(
          { id, approve: false },
          { onSettled: () => window.close() },
        )
      }
    >
      {label}
    </Button>
  );
}

function ConnectRequest({ approval }: { approval: ApprovalView }) {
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
                  {shorten(displayAddress(account.address))}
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
