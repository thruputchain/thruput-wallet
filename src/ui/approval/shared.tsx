import { Button } from "../components/Button";
import { useWalletAction } from "../wallet";

export function SiteHeader({ origin }: { origin: string }) {
  return (
    <p className="rounded-lg bg-surface p-3 text-sm/5 text-muted-foreground">
      Request from{" "}
      <span className="font-medium break-all text-foreground">{origin}</span>
    </p>
  );
}

export function RejectButton({ id, label }: { id: string; label: string }) {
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
