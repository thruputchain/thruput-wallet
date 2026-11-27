import { ArrowPathIcon, TrashIcon } from "@heroicons/react/16/solid";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { formatUnits } from "@thruputchain/client";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import type { Portfolio } from "@/shared/messages";
import { NATIVE_DECIMALS } from "@/shared/tokens";
import { callWallet } from "@/shared/wallet";
import { Address, CopyButton } from "../components/Address";
import { Button, IconButton } from "../components/Button";
import { TextField } from "../components/Field";
import { Notice } from "../components/Notice";
import { Page } from "../components/Page";
import { QrCode } from "../components/QrCode";
import { displayAddress, shorten } from "../format";
import { errorMessage, useLoadedState, useWalletAction } from "../wallet";

type View = "portfolio" | "receive" | "addToken";

/** The selected account: what it holds, and ways to get more. */
export function Home() {
  const [view, setView] = useState<View>("portfolio");
  // After a sub-page, focus moves back to the account's title.
  const [returned, setReturned] = useState(false);
  const back = () => {
    setReturned(true);
    setView("portfolio");
  };
  if (view === "receive") return <Receive onBack={back} />;
  if (view === "addToken") return <AddToken onBack={back} />;
  return <Holdings go={setView} focusTitle={returned} />;
}

function usePortfolio() {
  const state = useLoadedState();
  const account = state.accounts.find(
    (entry) => entry.id === state.selectedAccountId,
  );
  const query = useQuery({
    queryKey: [
      "wallet",
      "portfolio",
      state.network.id,
      state.network.networkHash,
      account?.address,
    ],
    queryFn: () => callWallet("getPortfolio"),
    refetchInterval: 15_000,
  });
  // Show balances only for the network and account that the page shows.
  const matches =
    query.data?.account === account?.address &&
    query.data?.networkId === state.network.id &&
    query.data?.networkHash === state.network.networkHash;
  return { ...query, data: matches ? query.data : undefined };
}

function Holdings({
  go,
  focusTitle,
}: {
  go: (view: View) => void;
  focusTitle: boolean;
}) {
  const titleId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusTitle) title.current?.focus();
  }, [focusTitle]);
  const state = useLoadedState();
  const portfolio = usePortfolio();
  const account = state.accounts.find(
    (entry) => entry.id === state.selectedAccountId,
  );
  if (!account) return null;
  return (
    <section className="grid gap-4" aria-labelledby={titleId}>
      <div className="grid gap-1">
        <h1
          ref={title}
          id={titleId}
          tabIndex={-1}
          className="text-lg font-semibold text-balance text-foreground focus-visible:outline-none"
        >
          {account.name}
        </h1>
        <Address address={account.address} />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => go("receive")}>Receive</Button>
        {portfolio.data?.faucet && (
          // A new account or network starts with no request result.
          <Faucet
            key={`${portfolio.data.networkHash}:${portfolio.data.account}`}
            unfinished={portfolio.data.airdropUnfinished}
          />
        )}
      </div>
      {portfolio.isError && (
        <Notice tone="error">{errorMessage(portfolio.error)}</Notice>
      )}
      {portfolio.isPending && (
        <p className="text-sm/5 text-muted-foreground" role="status">
          Loading balances…
        </p>
      )}
      {portfolio.data && (
        <Balances
          portfolio={portfolio.data}
          refreshing={portfolio.isFetching}
          onRefresh={() => void portfolio.refetch()}
          onAdd={() => go("addToken")}
          onRemoved={() => title.current?.focus()}
        />
      )}
    </section>
  );
}

function Balances({
  portfolio,
  refreshing,
  onRefresh,
  onAdd,
  onRemoved,
}: {
  portfolio: Portfolio;
  refreshing: boolean;
  onRefresh: () => void;
  onAdd: () => void;
  onRemoved: () => void;
}) {
  const remove = useWalletAction("removeToken");
  return (
    <div className="grid gap-2">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm/5 font-medium text-foreground">Balances</h2>
        <IconButton
          label="Refresh balances"
          disabled={refreshing}
          onClick={onRefresh}
        >
          <ArrowPathIcon className="size-4 fill-current" />
        </IconButton>
      </div>
      <ul role="list" className="divide-y divide-line rounded-lg bg-surface">
        <BalanceRow
          symbol="Native token"
          amount={amount(portfolio.native, NATIVE_DECIMALS)}
          testId="balance-native"
        />
        {portfolio.tokens.map((token) => (
          <BalanceRow
            key={token.address}
            symbol={token.symbol}
            detail={`${token.name ?? shorten(displayAddress(token.address))} · Unverified`}
            amount={amount(token.balance, token.decimals)}
            testId={`balance-${token.address}`}
            action={
              <IconButton
                label={`Remove ${token.symbol}`}
                disabled={remove.isPending}
                onClick={() =>
                  remove.mutate(
                    { address: token.address },
                    { onSuccess: onRemoved },
                  )
                }
              >
                <TrashIcon className="size-4 fill-current" />
              </IconButton>
            }
          />
        ))}
      </ul>
      {remove.error && (
        <Notice tone="error">{errorMessage(remove.error)}</Notice>
      )}
      <div>
        <Button variant="ghost" size="sm" className="-ml-2.5" onClick={onAdd}>
          Add token
        </Button>
      </div>
    </div>
  );
}

/** An amount in base units for display, exactly, or "Unknown". */
function amount(raw: string | null, decimals: number): string {
  return raw === null ? "Unknown" : formatUnits(BigInt(raw), decimals);
}

function BalanceRow({
  symbol,
  detail,
  amount: value,
  testId,
  action,
}: {
  symbol: string;
  detail?: string;
  amount: string;
  testId: string;
  action?: ReactNode;
}) {
  return (
    <li className="flex items-center gap-3 p-3 text-sm/5">
      <div className="grid min-w-0 flex-1">
        <span className="truncate font-medium text-foreground">{symbol}</span>
        {detail && (
          <span className="truncate text-xs/4 text-muted-foreground">
            {detail}
          </span>
        )}
      </div>
      <span
        className="font-mono break-all text-foreground tabular-nums"
        data-testid={testId}
      >
        {value}
      </span>
      {action}
    </li>
  );
}

function Faucet({ unfinished }: { unfinished: boolean }) {
  const queryClient = useQueryClient();
  const request = useWalletAction("requestAirdrop");
  const abandon = useWalletAction("abandonAirdrop");
  const refresh = () =>
    void queryClient.invalidateQueries({ queryKey: ["wallet", "portfolio"] });
  const error = request.error ?? abandon.error;
  return (
    <>
      <Button
        disabled={request.isPending || abandon.isPending}
        onClick={() => {
          abandon.reset();
          request.mutate(undefined, { onSettled: refresh });
        }}
      >
        {request.isPending
          ? "Requesting…"
          : unfinished
            ? "Finish test token request"
            : "Get test tokens"}
      </Button>
      <div className="grid basis-full gap-2" aria-live="polite">
        {request.isSuccess && (
          <Notice>
            You received{" "}
            {formatUnits(BigInt(request.data.amount), NATIVE_DECIMALS)} test
            tokens.
          </Notice>
        )}
        {error && <Notice tone="error">{errorMessage(error)}</Notice>}
        {unfinished && !request.isPending && (
          <Notice>
            An earlier request has no known outcome. Finishing it cannot fund
            twice.{" "}
            <button
              type="button"
              className="font-medium underline"
              disabled={abandon.isPending}
              onClick={() => {
                request.reset();
                abandon.mutate(undefined, { onSettled: refresh });
              }}
            >
              Start a new request
            </button>{" "}
            instead, if the faucet keeps refusing it. The old one may still
            arrive.
          </Notice>
        )}
      </div>
    </>
  );
}

function Receive({ onBack }: { onBack: () => void }) {
  const state = useLoadedState();
  const account = state.accounts.find(
    (entry) => entry.id === state.selectedAccountId,
  );
  if (!account) return null;
  return (
    <Page
      title="Receive"
      description={`Send tokens to this address on ${state.network.name}.`}
      onBack={onBack}
    >
      <div className="grid justify-items-center gap-4">
        <QrCode text={displayAddress(account.address)} />
      </div>
      <p
        className="font-mono text-sm/5 break-all text-foreground"
        data-testid="receive-address"
      >
        {displayAddress(account.address)}
      </p>
      <div>
        <CopyButton
          text={displayAddress(account.address)}
          label="Copy address"
        />
      </div>
      <Notice>
        Use this address only on Thruput networks. The same Z address works on
        every Thruput network.
      </Notice>
    </Page>
  );
}

function AddToken({ onBack }: { onBack: () => void }) {
  const add = useWalletAction("addToken");
  const [address, setAddress] = useState("");
  function submit(event: FormEvent) {
    event.preventDefault();
    add.mutate({ address }, { onSuccess: onBack });
  }
  return (
    <Page
      title="Add token"
      description="Track a token by its contract address. The wallet reads its symbol and decimals from the contract."
      onBack={onBack}
    >
      <form className="grid gap-4" onSubmit={submit}>
        <TextField
          label="Contract address"
          name="address"
          spellCheck={false}
          autoCapitalize="none"
          placeholder="Z…"
          value={address}
          error={add.error ? errorMessage(add.error) : undefined}
          onChange={(event) => {
            add.reset();
            setAddress(event.target.value);
          }}
        />
        <Notice tone="warning">
          Anyone can create a token with any name or symbol. The wallet does not
          verify them.
        </Notice>
        <div>
          <Button
            type="submit"
            variant="primary"
            disabled={address.trim() === "" || add.isPending}
          >
            {add.isPending ? "Adding…" : "Add token"}
          </Button>
        </div>
      </form>
    </Page>
  );
}
