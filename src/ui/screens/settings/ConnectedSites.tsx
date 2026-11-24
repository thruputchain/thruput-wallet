import { useQuery } from "@tanstack/react-query";
import { callWallet } from "@/shared/wallet";
import { Button } from "../../components/Button";
import { Notice } from "../../components/Notice";
import { Page } from "../../components/Page";
import { errorMessage, useLoadedState, useWalletAction } from "../../wallet";

export function ConnectedSites({ onBack }: { onBack: () => void }) {
  const state = useLoadedState();
  const sites = useQuery({
    queryKey: ["wallet", "connections", state.network.id],
    queryFn: () => callWallet("listConnections"),
  });
  const revoke = useWalletAction("revokeConnection");
  const names = new Map(
    state.accounts.map((account) => [account.address, account.name]),
  );

  return (
    <Page
      title="Connected sites"
      description={`Sites that can see your accounts on ${state.network.name}. Disconnecting a site ends its access on every network.`}
      onBack={onBack}
    >
      {sites.isError && (
        <Notice tone="error">{errorMessage(sites.error)}</Notice>
      )}
      {revoke.error && (
        <Notice tone="error">{errorMessage(revoke.error)}</Notice>
      )}
      {sites.data?.length === 0 && (
        <p className="text-sm/5 text-muted-foreground">
          No sites are connected.
        </p>
      )}
      {sites.data && sites.data.length > 0 && (
        <ul role="list" className="divide-y divide-line">
          {sites.data.map((site) => (
            <li key={site.origin} className="grid gap-2 py-3">
              <p className="text-sm/5 font-medium break-all text-foreground">
                {site.origin}
              </p>
              <p className="text-sm/5 text-muted-foreground">
                {site.accounts
                  .map((address) => names.get(address) ?? "Unknown account")
                  .join(", ")}
              </p>
              <div>
                <Button
                  size="sm"
                  disabled={revoke.isPending}
                  onClick={() =>
                    revoke.mutate(
                      { origin: site.origin },
                      { onSuccess: () => void sites.refetch() },
                    )
                  }
                >
                  Disconnect
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Page>
  );
}
