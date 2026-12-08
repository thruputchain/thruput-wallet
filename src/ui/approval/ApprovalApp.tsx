import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { callWallet } from "@/shared/wallet";
import { Button } from "../components/Button";
import { Notice } from "../components/Notice";
import { Page } from "../components/Page";
import { Unlock } from "../screens/Unlock";
import {
  createQueryClient,
  errorMessage,
  useWalletEvents,
  useWalletState,
} from "../wallet";
import { ConnectRequest } from "./ConnectRequest";
import { OperationRequest } from "./OperationRequest";
import { RejectButton, SiteHeader } from "./shared";
import { SignRequest } from "./SignRequest";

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
  // when the request ends elsewhere. It does not count as activity. It runs
  // while the window is hidden too: a minimized window still waits.
  const approval = useQuery({
    queryKey: ["wallet", "approval", id],
    queryFn: () => callWallet("getApproval", { id }),
    refetchInterval: 20_000,
    refetchIntervalInBackground: true,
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
        <Unlock allowReset={false} />
      </>
    );
  switch (approval.data.kind) {
    case "sign":
      return <SignRequest approval={approval.data} />;
    case "operation":
      return <OperationRequest approval={approval.data} />;
    case "connect":
      return <ConnectRequest approval={approval.data} />;
  }
}
