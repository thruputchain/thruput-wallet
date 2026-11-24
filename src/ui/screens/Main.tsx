import {
  ArrowsPointingOutIcon,
  ClockIcon,
  Cog6ToothIcon,
  HomeIcon,
  LockClosedIcon,
} from "@heroicons/react/16/solid";
import { useQuery } from "@tanstack/react-query";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentType,
  type SVGProps,
} from "react";
import { browser } from "wxt/browser";
import type { WalletNetwork } from "@/shared/messages";
import { callWallet } from "@/shared/wallet";
import { Address } from "../components/Address";
import { Button, IconButton } from "../components/Button";
import { Select } from "../components/Field";
import { Notice } from "../components/Notice";
import { errorMessage, useLoadedState, useWalletAction } from "../wallet";
import { Settings } from "./settings/Settings";

type Tab = "home" | "activity" | "settings";

const TABS: {
  id: Tab;
  label: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
}[] = [
  { id: "home", label: "Home", icon: HomeIcon },
  { id: "activity", label: "Activity", icon: ClockIcon },
  { id: "settings", label: "Settings", icon: Cog6ToothIcon },
];

/** The unlocked wallet: header, the current tab, and the tab bar. */
export function Main({ inTab }: { inTab: boolean }) {
  const [tab, setTab] = useState<Tab>("home");
  const content = useRef<HTMLElement>(null);
  const tabChanged = useRef(false);

  // After the user picks a tab, move focus to the new screen's title, as a
  // page change in Settings does.
  useEffect(() => {
    if (!tabChanged.current) return;
    content.current?.querySelector<HTMLElement>("h1")?.focus();
  }, [tab]);

  return (
    <div className="flex flex-1 flex-col">
      <Header inTab={inTab} />
      <main ref={content} className="grid flex-1 content-start gap-5 p-4">
        <NetworkStatusNotice />
        {tab === "home" && <Home />}
        {tab === "activity" && <Activity />}
        {tab === "settings" && <Settings />}
      </main>
      <nav
        aria-label="Wallet"
        className="sticky bottom-0 border-t border-line bg-background"
      >
        <ul role="list" className="grid grid-cols-3 p-1.5">
          {TABS.map(({ id, label, icon: Icon }) => (
            <li key={id}>
              <button
                type="button"
                aria-current={tab === id ? "page" : undefined}
                onClick={() => {
                  tabChanged.current = true;
                  setTab(id);
                }}
                className="flex w-full flex-col items-center gap-0.5 rounded-md py-1.5 text-xs/4 font-medium text-muted-foreground hover:text-foreground aria-[current=page]:bg-surface aria-[current=page]:text-foreground"
              >
                <Icon aria-hidden="true" className="size-4 fill-current" />
                {label}
              </button>
            </li>
          ))}
        </ul>
      </nav>
    </div>
  );
}

function Header({ inTab }: { inTab: boolean }) {
  const state = useLoadedState();
  const selectAccount = useWalletAction("selectAccount");
  const selectNetwork = useWalletAction("selectNetwork");
  const lock = useWalletAction("lock");
  const visible = state.accounts.filter((account) => !account.hidden);
  const error = selectAccount.error ?? selectNetwork.error ?? lock.error;
  const busy = selectAccount.isPending || selectNetwork.isPending;

  return (
    <header className="sticky top-0 z-10 grid gap-2 border-b border-line bg-background p-3">
      <div className="flex items-center gap-2">
        <Select
          label="Account"
          name="account"
          hideLabel
          className="flex-1"
          disabled={busy}
          value={state.selectedAccountId ?? ""}
          onChange={(event) => selectAccount.mutate({ id: event.target.value })}
        >
          {visible.map((account) => (
            <option key={account.id} value={account.id}>
              {account.name}
            </option>
          ))}
        </Select>
        <Select
          label="Network"
          name="network"
          hideLabel
          className="w-32 shrink-0"
          disabled={busy}
          value={state.network.id}
          onChange={(event) => selectNetwork.mutate({ id: event.target.value })}
        >
          {state.networks.map((network) => (
            <option key={network.id} value={network.id}>
              {network.name}
            </option>
          ))}
        </Select>
        {!inTab && (
          <IconButton
            label="Open in a tab"
            onClick={async () => {
              await browser.tabs.create({
                url: browser.runtime.getURL("/popup.html?view=tab"),
              });
              window.close();
            }}
          >
            <ArrowsPointingOutIcon className="size-4 fill-current" />
          </IconButton>
        )}
        <IconButton
          label="Lock the wallet"
          disabled={lock.isPending}
          onClick={() => lock.mutate()}
        >
          <LockClosedIcon className="size-4 fill-current" />
        </IconButton>
      </div>
      {error && <Notice tone="error">{errorMessage(error)}</Notice>}
    </header>
  );
}

/** Warn when the selected network cannot be reached, or has reset. */
function NetworkStatusNotice() {
  const { network } = useLoadedState();
  const status = useQuery({
    queryKey: ["wallet", "networkStatus", network.id, network.networkHash],
    queryFn: () => callWallet("getNetworkStatus", { id: network.id }),
    refetchInterval: 30_000,
  });
  const confirm = useWalletAction("confirmNetworkReset");

  if (status.isError)
    return (
      <Notice tone="warning">
        Could not check {network.name}: {errorMessage(status.error)}
      </Notice>
    );
  if (status.data?.status === "unreachable")
    return <Notice tone="warning">{status.data.message}</Notice>;
  if (status.data?.status !== "changed") return null;
  const networkHash = status.data.networkHash;
  if (network.kind === "local")
    return (
      <Notice tone="warning">
        <p>
          The node at {network.rpcUrl} is not a standard local Thruput node.
          Check that the right node runs at this address, or add it as a custom
          network.
        </p>
        <NetworkHash network={network} next={networkHash} />
      </Notice>
    );
  return (
    <Notice tone="warning">
      <p>
        {network.name} has a new network identity, usually after a reset.
        Connections to apps end when you use the new network.
      </p>
      <NetworkHash network={network} next={networkHash} />
      {confirm.error && <p>{errorMessage(confirm.error)}</p>}
      <div>
        <Button
          size="sm"
          disabled={confirm.isPending}
          onClick={() => confirm.mutate({ id: network.id, networkHash })}
        >
          Use the new network
        </Button>
      </div>
    </Notice>
  );
}

function NetworkHash({
  network,
  next,
}: {
  network: WalletNetwork;
  next: string;
}) {
  return (
    <dl className="grid gap-1 font-mono text-xs/4 break-all">
      <div>
        <dt className="font-sans text-muted-foreground">Saved identity</dt>
        <dd>{network.networkHash}</dd>
      </div>
      <div>
        <dt className="font-sans text-muted-foreground">New identity</dt>
        <dd>{next}</dd>
      </div>
    </dl>
  );
}

function Home() {
  const titleId = useId();
  const state = useLoadedState();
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
      <div className="rounded-lg bg-surface p-4 text-sm/5 text-muted-foreground">
        Your tokens appear here.
      </div>
    </section>
  );
}

function Activity() {
  const titleId = useId();
  return (
    <section className="grid gap-4" aria-labelledby={titleId}>
      <h1
        id={titleId}
        tabIndex={-1}
        className="text-lg font-semibold text-balance text-foreground focus-visible:outline-none"
      >
        Activity
      </h1>
      <p className="text-sm/5 text-muted-foreground">No activity yet.</p>
    </section>
  );
}
