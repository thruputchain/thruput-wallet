import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import type { TransactionState, WalletTransaction } from "@/shared/messages";
import { callWallet } from "@/shared/wallet";
import { CopyButton } from "../components/Address";
import { Button } from "../components/Button";
import { Notice } from "../components/Notice";
import { shorten } from "../format";
import { errorMessage, useLoadedState, useWalletAction } from "../wallet";

const STATES: Record<TransactionState, { label: string; tone: string }> = {
  pending: { label: "Pending", tone: "text-muted-foreground" },
  succeeded: { label: "Succeeded", tone: "text-success" },
  failed: { label: "Failed", tone: "text-destructive" },
  expired: { label: "Did not commit", tone: "text-destructive" },
  unknown: { label: "Unknown", tone: "text-warning" },
};

/** Transactions on the selected network, newest first. */
export function Activity() {
  const titleId = useId();
  const state = useLoadedState();
  const transactions = useQuery({
    queryKey: ["wallet", "transactions", state.network.id],
    queryFn: () => callWallet("listTransactions"),
    // The background tells open pages when records change. Polling is a
    // fallback while something waits.
    refetchInterval: (query) =>
      query.state.data?.some((entry) => entry.state === "pending")
        ? 5_000
        : false,
  });
  const clear = useWalletAction("clearTransactions");
  const list = transactions.data ?? [];
  const finished = list.some((entry) => entry.state !== "pending");

  return (
    <section className="grid gap-4" aria-labelledby={titleId}>
      <div className="flex items-center justify-between gap-3">
        <h1
          id={titleId}
          tabIndex={-1}
          className="text-lg font-semibold text-balance text-foreground focus-visible:outline-none"
        >
          Activity
        </h1>
        {finished && (
          <Button
            size="sm"
            variant="ghost"
            disabled={clear.isPending}
            onClick={() => clear.mutate(undefined)}
          >
            Clear finished
          </Button>
        )}
      </div>
      {transactions.isError && (
        <Notice tone="error">{errorMessage(transactions.error)}</Notice>
      )}
      {clear.error && <Notice tone="error">{errorMessage(clear.error)}</Notice>}
      {transactions.isSuccess && list.length === 0 && (
        <p className="text-sm/5 text-muted-foreground">No activity yet.</p>
      )}
      {list.length > 0 && (
        <ul role="list" className="grid gap-2">
          {list.map((entry) => (
            <TransactionRow key={entry.hash} entry={entry} />
          ))}
        </ul>
      )}
    </section>
  );
}

function TransactionRow({ entry }: { entry: WalletTransaction }) {
  const resend = useWalletAction("resendTransaction");
  const { label, tone } = STATES[entry.state];
  return (
    <li className="grid gap-1 rounded-lg bg-surface p-3 text-sm/5">
      <div className="flex items-baseline justify-between gap-3">
        <p className="min-w-0 font-medium break-words text-foreground">
          {entry.summary}
        </p>
        <p className={`shrink-0 text-xs/4 font-medium ${tone}`}>{label}</p>
      </div>
      <p className="text-xs/4 text-muted-foreground">
        {entry.origin === "wallet" ? "Wallet" : new URL(entry.origin).host}
        {" · "}
        {new Date(entry.createdAt).toLocaleString()}
      </p>
      <div className="flex items-center gap-1">
        <p className="min-w-0 truncate font-mono text-xs/4 text-muted-foreground">
          {shorten(entry.hash)}
        </p>
        <CopyButton text={entry.hash} label="Copy transaction hash" />
      </div>
      {entry.note && <p className="text-xs/4 text-foreground">{entry.note}</p>}
      {resend.error && (
        <Notice tone="error">{errorMessage(resend.error)}</Notice>
      )}
      {entry.resendable && (
        <div>
          <Button
            size="sm"
            disabled={resend.isPending}
            onClick={() => resend.mutate({ hash: entry.hash })}
          >
            Send again
          </Button>
        </div>
      )}
    </li>
  );
}
