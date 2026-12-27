import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useId } from "react";
import type {
  HistoryCursors,
  HistoryItem,
  TransactionState,
  WalletTransaction,
} from "@/shared/messages";
import { callWallet } from "@/shared/wallet";
import { CopyButton } from "../components/Address";
import { Button } from "../components/Button";
import { ExternalLink } from "../components/ExternalLink";
import { Notice } from "../components/Notice";
import { TransactionPreview } from "../components/TransactionPreview";
import { explorerLink, formatCount, shorten } from "../format";
import { mergeHistory } from "../history";
import {
  errorMessage,
  useLoadedState,
  useSelectedAccount,
  useShowAddress,
  useWalletAction,
} from "../wallet";

/** The look of an explorer link. */
const LINK =
  "text-xs/4 font-medium text-foreground underline underline-offset-2";

const STATES: Record<TransactionState, { label: string; tone: string }> = {
  pending: { label: "Pending", tone: "text-muted-foreground" },
  succeeded: { label: "Succeeded", tone: "text-success" },
  failed: { label: "Failed", tone: "text-destructive" },
  expired: { label: "Expired", tone: "text-destructive" },
  unknown: { label: "Unknown", tone: "text-warning" },
};

/**
 * The account's activity on the selected network: transactions that the
 * wallet is still tracking, then the history from the chain.
 */
export function Activity() {
  const titleId = useId();
  const state = useLoadedState();
  const account = useSelectedAccount();
  const transactions = useQuery({
    queryKey: [
      "wallet",
      "transactions",
      state.network.id,
      state.network.networkHash,
    ],
    queryFn: () => callWallet("listTransactions"),
    // The background tells open pages when records change. Polling is a
    // fallback while something waits.
    refetchInterval: (query) =>
      query.state.data?.some((entry) => entry.state === "pending")
        ? 5_000
        : false,
  });
  const clear = useWalletAction("clearTransactions");
  const history = useHistory(account?.address);
  const items = mergeHistory(history.data?.pages ?? []);
  // This list keeps the account's records that the history does not show:
  // waiting, expired, refused or unknown, or not loaded yet.
  const shown = new Set(items.map((item) => item.hash));
  const list = (transactions.data ?? []).filter(
    (entry) =>
      entry.account === account?.address &&
      entry.networkId === state.network.id &&
      !(
        entry.networkHash === state.network.networkHash &&
        entry.state !== "pending" &&
        shown.has(entry.hash)
      ),
  );
  const finished = list.some((entry) => entry.state !== "pending");

  return (
    <section className="grid gap-4" aria-labelledby={titleId}>
      <h1
        id={titleId}
        tabIndex={-1}
        className="text-lg font-semibold text-balance text-foreground focus-visible:outline-none"
      >
        Activity
      </h1>
      {transactions.isError && (
        <Notice tone="error">{errorMessage(transactions.error)}</Notice>
      )}
      {clear.error && <Notice tone="error">{errorMessage(clear.error)}</Notice>}
      {list.length > 0 && (
        <div className="grid gap-2">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm/5 font-medium text-foreground">
              Not in history yet
            </h2>
            {finished && (
              <Button
                size="sm"
                variant="ghost"
                disabled={clear.isPending}
                onClick={() =>
                  account && clear.mutate({ account: account.address })
                }
              >
                Clear finished
              </Button>
            )}
          </div>
          <ul role="list" className="grid gap-2">
            {list.map((entry) => (
              <TransactionRow
                key={`${entry.networkHash}:${entry.hash}`}
                entry={entry}
              />
            ))}
          </ul>
        </div>
      )}
      {account && (
        <History address={account.address} history={history} items={items} />
      )}
    </section>
  );
}

function TransactionRow({ entry }: { entry: WalletTransaction }) {
  const { networkId, networkHash, hash } = entry;
  const id = { networkId, networkHash, hash };
  const resend = useWalletAction("resendTransaction");
  const stop = useWalletAction("stopTransaction");
  const { label, tone } = STATES[entry.state];
  const error = resend.error ?? stop.error;
  return (
    <li className="grid gap-1 rounded-lg bg-surface p-3 text-sm/5">
      <div className="flex items-baseline justify-between gap-3">
        <p className="min-w-0 font-medium break-words text-foreground">
          {entry.summary}
        </p>
        <p className={`shrink-0 text-xs/4 font-medium ${tone}`}>{label}</p>
      </div>
      <p className="text-xs/4 text-muted-foreground">
        {siteName(entry.origin)}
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
      {error && <Notice tone="error">{errorMessage(error)}</Notice>}
      {entry.state === "pending" && (
        <div className="flex gap-2">
          {entry.resendable && (
            <Button
              size="sm"
              disabled={resend.isPending}
              aria-label={`Send again: ${entry.summary}`}
              onClick={() => resend.mutate(id)}
            >
              Send again
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={stop.isPending}
            aria-label={`Stop tracking ${entry.summary}`}
            onClick={() => stop.mutate(id)}
          >
            Stop tracking
          </Button>
        </div>
      )}
    </li>
  );
}

/** The site's host, or "Wallet" for the wallet's own transactions. */
function siteName(origin: string): string {
  if (origin === "wallet") return "Wallet";
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

const OUTCOMES: Record<
  Extract<HistoryItem, { kind: "sent" }>["outcome"],
  { label: string; tone: string }
> = {
  succeeded: STATES.succeeded,
  failed: STATES.failed,
  unknown: STATES.unknown,
};

const historyKey = (
  network: { id: string; networkHash: string | null },
  address: string | undefined,
) => ["wallet", "history", network.id, network.networkHash, address];

/** The account's history from the chain, a page at a time. */
function useHistory(address: string | undefined) {
  const { network } = useLoadedState();
  return useInfiniteQuery({
    queryKey: historyKey(network, address),
    enabled: address !== undefined,
    queryFn: async ({ pageParam }) => {
      const page = await callWallet("getHistory", {
        account: address ?? "",
        ...(pageParam && { cursors: pageParam }),
      });
      // A switch can overtake a read: its page must not show here.
      if (
        page.networkId !== network.id ||
        (network.networkHash !== null &&
          page.networkHash !== network.networkHash)
      )
        throw new Error("The network changed. Try again.");
      return page;
    },
    initialPageParam: undefined as HistoryCursors | undefined,
    getNextPageParam: (page) => (page.hasMore ? page.cursors : undefined),
    // Each page costs many reads: do not reload every page on focus.
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

/** The account's history, newest first. */
function History({
  address,
  history,
  items,
}: {
  address: string;
  history: ReturnType<typeof useHistory>;
  items: HistoryItem[];
}) {
  const state = useLoadedState();
  const queryClient = useQueryClient();
  const pages = history.data?.pages ?? [];
  const last = pages.at(-1);
  const explorer = state.network.explorerUrl;

  return (
    <div className="grid gap-2">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm/5 font-medium text-foreground">History</h2>
        <div className="flex items-center gap-3">
          {explorer && (
            <ExternalLink
              className={LINK}
              href={explorerLink(explorer, `/address/${address}`)}
            >
              Account in explorer
            </ExternalLink>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={history.isFetching}
            // Back to the newest page: one read, not a reload of every page.
            onClick={() =>
              void queryClient.resetQueries({
                queryKey: historyKey(state.network, address),
                exact: true,
              })
            }
          >
            Refresh
          </Button>
        </div>
      </div>
      <p className="text-xs/4 text-muted-foreground">
        Transactions that this account sent, and incoming transfers of the
        native token and the tokens you track. Other tokens do not show.
        {last?.oldestBlock &&
          last.oldestBlock !== "0" &&
          ` The node keeps history from block ${formatCount(last.oldestBlock)}.`}
      </p>
      {history.isPending && (
        <p className="text-sm/5 text-muted-foreground" role="status">
          Loading history…
        </p>
      )}
      {history.isError && (
        <Notice tone="error">{errorMessage(history.error)}</Notice>
      )}
      {pages.some((page) => page.skippedTransfers) && (
        <Notice tone="warning">
          Some transfer records could not be decoded.
        </Notice>
      )}
      {last && last.unavailable.length > 0 && (
        <Notice tone="warning">
          <span className="grid justify-items-start gap-2">
            <span>
              Could not read{" "}
              {last.unavailable.map((entry) => entry.label).join(", ")}.
            </span>
            <Button
              size="sm"
              disabled={history.isFetching}
              onClick={() => void history.refetch()}
            >
              Try again
            </Button>
          </span>
        </Notice>
      )}
      {history.isSuccess && items.length === 0 && !history.hasNextPage && (
        <p className="text-sm/5 text-muted-foreground">No history yet.</p>
      )}
      {items.length > 0 && (
        <ul role="list" className="grid gap-2" data-testid="history">
          {items.map((item) => (
            <HistoryRow
              key={`${item.source}:${item.hash}:${item.kind === "received" ? item.sequence : ""}`}
              item={item}
            />
          ))}
        </ul>
      )}
      <p className="sr-only" role="status">
        {history.isSuccess && `${items.length} entries shown`}
      </p>
      {history.hasNextPage && (
        <div>
          <Button
            size="sm"
            disabled={history.isFetchingNextPage}
            onClick={() => void history.fetchNextPage()}
          >
            {history.isFetchingNextPage ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}
    </div>
  );
}

function HistoryRow({ item }: { item: HistoryItem }) {
  const show = useShowAddress();
  const state = useLoadedState();
  const explorer = state.network.explorerUrl;
  const title = item.kind === "sent" ? item.summary : `Received ${item.amount}`;
  const { label, tone } =
    item.kind === "sent"
      ? OUTCOMES[item.outcome]
      : { label: "Received", tone: "text-success" };
  return (
    <li className="grid gap-1 rounded-lg bg-surface p-3 text-sm/5">
      <div className="flex items-baseline justify-between gap-3">
        <p className="min-w-0 font-medium break-words text-foreground">
          {title}
        </p>
        <p className={`shrink-0 text-xs/4 font-medium ${tone}`}>{label}</p>
      </div>
      {item.kind === "received" && (
        <p className="text-xs/4 text-muted-foreground">
          From{" "}
          {explorer ? (
            <ExternalLink
              className={LINK}
              href={explorerLink(explorer, `/address/${item.from}`)}
              label={`The sender, ${show(item.from)}, in the explorer`}
            >
              <span className="font-mono">{shorten(show(item.from))}</span>
            </ExternalLink>
          ) : (
            <span className="font-mono text-foreground">
              {shorten(show(item.from))}
            </span>
          )}
        </p>
      )}
      <div className="flex items-center gap-1">
        <p className="min-w-0 truncate font-mono text-xs/4 text-muted-foreground">
          Block {formatCount(item.blockHeight)} · {shorten(item.hash)}
        </p>
        <CopyButton text={item.hash} label="Copy transaction hash" />
      </div>
      {explorer && (
        <div>
          <ExternalLink
            className={LINK}
            href={explorerLink(explorer, `/tx/${item.hash}`)}
            label={`View ${title} in explorer`}
          >
            View in explorer
          </ExternalLink>
        </div>
      )}
      {item.kind === "sent" && item.preview && (
        <details className="group">
          <summary className="cursor-pointer text-xs/4 text-muted-foreground">
            Details<span className="sr-only">: {title}</span>
          </summary>
          <div className="mt-2">
            <TransactionPreview preview={item.preview} />
          </div>
        </details>
      )}
    </li>
  );
}
