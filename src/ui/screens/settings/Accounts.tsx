import { useState } from "react";
import { Address, CopyButton } from "../../components/Address";
import { Button } from "../../components/Button";
import {
  PasswordField,
  TextAreaField,
  TextField,
} from "../../components/Field";
import { Notice } from "../../components/Notice";
import { Page } from "../../components/Page";
import {
  errorMessage,
  splitPasswordError,
  useLoadedState,
  useWalletAction,
} from "../../wallet";
import type { Navigate } from "./Settings";

export function Accounts({ go, onBack }: { go: Navigate; onBack: () => void }) {
  const { accounts } = useLoadedState();
  return (
    <Page title="Accounts" onBack={onBack}>
      <ul role="list" className="divide-y divide-line">
        {accounts.map((account) => (
          <li key={account.id}>
            <button
              type="button"
              onClick={() => go({ name: "account", id: account.id })}
              className="-mx-2 grid w-[calc(100%+--spacing(4))] gap-0.5 rounded-md p-2 text-left hover:bg-surface"
            >
              <span className="flex items-center gap-2 text-sm/5 font-medium text-foreground">
                {account.name}
                {account.hidden && <Tag>Hidden</Tag>}
                {account.kind === "imported" && <Tag>Imported</Tag>}
              </span>
              <span className="text-sm/5 text-muted-foreground">
                {account.kind === "imported"
                  ? "Not in your recovery phrase"
                  : account.index === undefined
                    ? "From your recovery phrase"
                    : `From your recovery phrase, number ${account.index + 1}`}
              </span>
            </button>
          </li>
        ))}
      </ul>
      <div className="flex gap-2">
        <Button onClick={() => go({ name: "addAccount" })}>Add account</Button>
        <Button onClick={() => go({ name: "importAccount" })}>
          Import a key
        </Button>
      </div>
    </Page>
  );
}

function Tag({ children }: { children: string }) {
  return (
    <span className="rounded-sm bg-surface px-1.5 text-xs/5 font-medium text-muted-foreground">
      {children}
    </span>
  );
}

export function AccountDetail({
  id,
  onBack,
}: {
  id: string;
  onBack: () => void;
}) {
  const { accounts } = useLoadedState();
  const account = accounts.find((entry) => entry.id === id);
  const rename = useWalletAction("renameAccount");
  const hide = useWalletAction("setAccountHidden");
  const [name, setName] = useState(account?.name ?? "");
  const [exporting, setExporting] = useState(false);

  if (!account) return null;
  if (exporting)
    return (
      <ExportSecret
        id={account.id}
        name={account.name}
        onBack={() => setExporting(false)}
      />
    );

  return (
    <Page title={account.name} onBack={onBack}>
      <Address address={account.address} />
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          rename.mutate({ id, name });
        }}
      >
        <TextField
          label="Name"
          name="name"
          maxLength={32}
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            rename.reset();
          }}
          error={rename.error ? errorMessage(rename.error) : undefined}
          hint={rename.isSuccess ? "Saved." : undefined}
        />
        <div>
          <Button
            type="submit"
            variant="primary"
            disabled={rename.isPending || name.trim() === account.name}
          >
            Save name
          </Button>
        </div>
      </form>
      <div className="grid gap-3 border-t border-line pt-5">
        <p className="text-sm/5 text-muted-foreground">
          {account.hidden
            ? "This account is hidden. Show it to select it."
            : "Hide an account that you do not use. It keeps its keys and address."}
        </p>
        {hide.error && <Notice tone="error">{errorMessage(hide.error)}</Notice>}
        <div className="flex gap-2">
          <Button
            disabled={hide.isPending}
            onClick={() => hide.mutate({ id, hidden: !account.hidden })}
          >
            {account.hidden ? "Show account" : "Hide account"}
          </Button>
          <Button onClick={() => setExporting(true)}>Export secret key</Button>
        </div>
      </div>
    </Page>
  );
}

function ExportSecret({
  id,
  name,
  onBack,
}: {
  id: string;
  name: string;
  onBack: () => void;
}) {
  const exportSecret = useWalletAction("exportAccountSecret");
  const [password, setPassword] = useState("");
  const secret = exportSecret.data?.secret;
  const error = splitPasswordError(exportSecret.error);

  return (
    <Page
      title="Export secret key"
      description={`The secret key of ${name}. You can import it into the Thruput CLI with thruput keys import.`}
      onBack={onBack}
    >
      <Notice tone="warning">
        Anyone with this key controls the account. Never share it or type it
        into a website.
      </Notice>
      {secret ? (
        <div className="flex items-start gap-1 rounded-lg bg-surface p-3">
          <p className="min-w-0 font-mono text-sm/5 break-all text-foreground">
            {secret}
          </p>
          <CopyButton text={secret} label="Copy secret key" />
        </div>
      ) : (
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            exportSecret.mutate(
              { id, password },
              { onSuccess: () => setPassword("") },
            );
          }}
        >
          <PasswordField
            label="Password"
            name="password"
            autoComplete="current-password"
            autoFocus
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
              exportSecret.reset();
            }}
            error={error.field}
          />
          {error.notice && <Notice tone="error">{error.notice}</Notice>}
          <Button
            type="submit"
            variant="primary"
            disabled={!password || exportSecret.isPending}
          >
            Show secret key
          </Button>
        </form>
      )}
    </Page>
  );
}

export function AddAccount({ onDone }: { onDone: () => void }) {
  const add = useWalletAction("addAccount");
  const [name, setName] = useState("");
  return (
    <Page
      title="Add account"
      description="The next account from your recovery phrase."
      onBack={onDone}
    >
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          add.mutate(name.trim() ? { name } : {}, { onSuccess: onDone });
        }}
      >
        <TextField
          label="Name"
          name="name"
          maxLength={32}
          placeholder="Optional"
          value={name}
          onChange={(event) => setName(event.target.value)}
          error={add.error ? errorMessage(add.error) : undefined}
        />
        <Button type="submit" variant="primary" disabled={add.isPending}>
          Add account
        </Button>
      </form>
    </Page>
  );
}

export function ImportAccount({ onDone }: { onDone: () => void }) {
  const importAccount = useWalletAction("importAccount");
  const [secret, setSecret] = useState("");
  const [name, setName] = useState("");
  return (
    <Page
      title="Import a key"
      description="Add an account from a secret key, for example one exported from the Thruput CLI."
      onBack={onDone}
    >
      <Notice tone="warning">
        An imported key is not in your recovery phrase. Keep your own copy of
        it.
      </Notice>
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          importAccount.mutate(name.trim() ? { secret, name } : { secret }, {
            onSuccess: onDone,
          });
        }}
      >
        {/* Not a password field, so that password managers do not offer to
            save the key. */}
        <TextAreaField
          label="Secret key"
          name="secret"
          rows={2}
          hint="A key that starts with S, or a base58 seed."
          value={secret}
          onChange={(event) => {
            setSecret(event.target.value);
            importAccount.reset();
          }}
          error={
            importAccount.error ? errorMessage(importAccount.error) : undefined
          }
        />
        <TextField
          label="Name"
          name="name"
          maxLength={32}
          placeholder="Optional"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <Button
          type="submit"
          variant="primary"
          disabled={!secret || importAccount.isPending}
        >
          Import key
        </Button>
      </form>
    </Page>
  );
}
