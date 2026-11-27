import { ArrowPathIcon, TrashIcon } from "@heroicons/react/16/solid";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { formatUnits } from "@thruputchain/client";
import { useId, useState, type FormEvent, type ReactNode } from "react";
import type { Portfolio } from "@/shared/messages";
import { callWallet } from "@/shared/wallet";
import { Address } from "../components/Address";
import { Button, IconButton } from "../components/Button";
import { TextField } from "../components/Field";
import { Notice } from "../components/Notice";
import { Page } from "../components/Page";
import { QrCode } from "../components/QrCode";
import { displayAddress, shorten } from "../format";
import { errorMessage, useLoadedState, useWalletAction } from "../wallet";

/** The native token's decimal places. */
const NATIVE_DECIMALS = 7;

type View = "portfolio" | "receive" | "addToken";

/** The selected account: what it holds, and ways to get more. */
export function Home() {
  const [view, setView] = useState<View>("portfolio");
  const back = () => setView("portfolio");
  if (view === "receive") return <Receive onBack={back} />;
  if (view === "addToken") return <AddToken onBack={back} />;
  return <Holdings go={setView} />;
}

function usePortfolio() {
  const state = useLoadedState();
  return useQuery({
    queryKey: [
      "wallet",
      "portfolio",
      state.network.id,
      state.selectedAccountId,
    ],
    queryFn: () => callWallet("getPortfolio"),
    refetchInterval: 15_000,
  });
}

function Holdings({ go }: { go: (view: View) => void }) {
  const titleId = useId();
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
          <Faucet unfinished={portfolio.data.airdropUnfinished} />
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
}: {
  portfolio: Portfolio;
  refreshing: boolean;
  onRefresh: () => void;
  onAdd: () => void;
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
            testId={`balance-${token.symbol}`}
            action={
              <IconButton
                label={`Remove ${token.symbol}`}
                disabled={remove.isPending}
                onClick={() => remove.mutate({ address: token.address })}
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
  return (
    <>
      <Button
        disabled={request.isPending}
        onClick={() =>
          request.mutate(undefined, {
            onSettled: () =>
              void queryClient.invalidateQueries({
                queryKey: ["wallet", "portfolio"],
              }),
          })
        }
      >
        {request.isPending
          ? "Requesting…"
          : unfinished
            ? "Finish test token request"
            : "Get test tokens"}
      </Button>
      <div className="basis-full" aria-live="polite">
        {request.isSuccess && (
          <Notice>
            You received{" "}
            {formatUnits(BigInt(request.data.amount), NATIVE_DECIMALS)} test
            tokens.
          </Notice>
        )}
        {request.error && (
          <Notice tone="error">{errorMessage(request.error)}</Notice>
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
      <Address address={account.address} />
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
