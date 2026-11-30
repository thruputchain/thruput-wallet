import { useState } from "react";
import { browser } from "wxt/browser";
import { LinkRow, Page, RowList } from "../../components/Page";
import { Switch } from "../../components/Field";
import { Notice } from "../../components/Notice";
import { errorMessage, useLoadedState, useWalletAction } from "../../wallet";
import { ResetWallet } from "../ResetWallet";
import { AccountDetail, Accounts, AddAccount, ImportAccount } from "./Accounts";
import { ConnectedSites } from "./ConnectedSites";
import { AddNetwork, Networks } from "./Networks";
import { ChangePassword, RevealPhrase, Security } from "./Security";

export type SettingsPage =
  | { name: "menu" }
  | { name: "accounts" }
  | { name: "account"; id: string }
  | { name: "addAccount" }
  | { name: "importAccount" }
  | { name: "networks" }
  | { name: "addNetwork" }
  | { name: "security" }
  | { name: "revealPhrase" }
  | { name: "changePassword" }
  | { name: "reset" }
  | { name: "sites" }
  | { name: "about" };

export type Navigate = (page: SettingsPage) => void;

export function Settings() {
  const [page, setPage] = useState<SettingsPage>({ name: "menu" });
  const go: Navigate = setPage;
  const menu = () => go({ name: "menu" });

  switch (page.name) {
    case "menu":
      return <Menu go={go} />;
    case "accounts":
      return <Accounts go={go} onBack={menu} />;
    case "account":
      return (
        <AccountDetail id={page.id} onBack={() => go({ name: "accounts" })} />
      );
    case "addAccount":
      return <AddAccount onDone={() => go({ name: "accounts" })} />;
    case "importAccount":
      return <ImportAccount onDone={() => go({ name: "accounts" })} />;
    case "networks":
      return <Networks go={go} onBack={menu} />;
    case "addNetwork":
      return <AddNetwork onDone={() => go({ name: "networks" })} />;
    case "security":
      return <Security go={go} onBack={menu} />;
    case "revealPhrase":
      return <RevealPhrase onBack={() => go({ name: "security" })} />;
    case "changePassword":
      return <ChangePassword onBack={() => go({ name: "security" })} />;
    case "reset":
      return <ResetWallet onBack={() => go({ name: "security" })} />;
    case "sites":
      return <ConnectedSites onBack={menu} />;
    case "about":
      return <About onBack={menu} />;
  }
}

function Menu({ go }: { go: Navigate }) {
  const state = useLoadedState();
  const setStellarMode = useWalletAction("setStellarMode");
  const visible = state.accounts.filter((account) => !account.hidden).length;
  return (
    <Page title="Settings">
      <RowList>
        <LinkRow
          label="Accounts"
          detail={`${visible} shown`}
          onClick={() => go({ name: "accounts" })}
        />
        <LinkRow
          label="Networks"
          detail={state.network.name}
          onClick={() => go({ name: "networks" })}
        />
        <LinkRow
          label="Connected sites"
          onClick={() => go({ name: "sites" })}
        />
        <LinkRow label="Security" onClick={() => go({ name: "security" })} />
        <LinkRow label="About" onClick={() => go({ name: "about" })} />
      </RowList>
      <Switch
        label="Stellar mode"
        description="Show addresses as Stellar addresses that start with Z, instead of base58. You can enter either form in both modes."
        checked={state.stellarMode}
        disabled={setStellarMode.isPending}
        onChange={(enabled) => setStellarMode.mutate({ enabled })}
      />
      {setStellarMode.error && (
        <Notice tone="error">{errorMessage(setStellarMode.error)}</Notice>
      )}
    </Page>
  );
}

const LINKS = [
  { label: "Documentation", href: "https://docs.thruput.network/" },
  { label: "Explorer", href: "https://explorer.thruput.network/" },
  {
    label: "Source code",
    href: "https://github.com/thruputchain/thruput-wallet",
  },
];

function About({ onBack }: { onBack: () => void }) {
  const { version } = browser.runtime.getManifest();
  return (
    <Page title="About" onBack={onBack}>
      <dl className="grid gap-1 text-sm/5">
        <dt className="font-medium text-foreground">Version</dt>
        <dd className="text-muted-foreground tabular-nums">{version}</dd>
      </dl>
      <ul role="list" className="grid gap-2 text-sm/5">
        {LINKS.map(({ label, href }) => (
          <li key={href}>
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="font-medium text-foreground underline decoration-line underline-offset-4 hover:decoration-current"
            >
              {label}
            </a>
          </li>
        ))}
      </ul>
    </Page>
  );
}
