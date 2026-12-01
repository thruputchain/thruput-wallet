import { useState } from "react";
import { AUTO_LOCK_MINUTES } from "@/shared/messages";
import { Button } from "../../components/Button";
import { minutesLabel } from "../../format";
import { PasswordField, Select } from "../../components/Field";
import { Notice } from "../../components/Notice";
import { LinkRow, Page, RowList } from "../../components/Page";
import {
  NewPasswordFields,
  newPasswordValid,
} from "../../components/NewPasswordFields";
import { RecoveryPhrase } from "../../components/RecoveryPhrase";
import {
  errorMessage,
  splitPasswordError,
  useLoadedState,
  useWalletAction,
} from "../../wallet";
import type { Navigate } from "./Settings";

export function Security({ go, onBack }: { go: Navigate; onBack: () => void }) {
  const state = useLoadedState();
  const setAutoLock = useWalletAction("setAutoLock");
  return (
    <Page title="Security" onBack={onBack}>
      <Select
        label="Lock the wallet after"
        name="autoLock"
        value={state.autoLockMinutes}
        onChange={(event) =>
          setAutoLock.mutate({
            minutes: Number(
              event.target.value,
            ) as (typeof AUTO_LOCK_MINUTES)[number],
          })
        }
      >
        {AUTO_LOCK_MINUTES.map((minutes) => (
          <option key={minutes} value={minutes}>
            {minutesLabel(minutes)}
          </option>
        ))}
      </Select>
      {setAutoLock.error && (
        <Notice tone="error">{errorMessage(setAutoLock.error)}</Notice>
      )}
      <RowList>
        <LinkRow
          label="Show recovery phrase"
          onClick={() => go({ name: "revealPhrase" })}
        />
        <LinkRow
          label="Change password"
          onClick={() => go({ name: "changePassword" })}
        />
        <LinkRow
          label="Reset the wallet"
          onClick={() => go({ name: "reset" })}
        />
      </RowList>
    </Page>
  );
}

export function RevealPhrase({ onBack }: { onBack: () => void }) {
  const reveal = useWalletAction("exportMnemonic");
  const [password, setPassword] = useState("");
  const words = reveal.data?.mnemonic.split(" ");
  const error = splitPasswordError(reveal.error);

  return (
    <Page
      title="Recovery phrase"
      description="These words restore every account that comes from your phrase."
      onBack={onBack}
    >
      <Notice tone="warning">
        Anyone who sees these words can take your accounts. Never type them into
        a website.
      </Notice>
      {words ? (
        <RecoveryPhrase words={words} />
      ) : (
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            reveal.mutate({ password }, { onSuccess: () => setPassword("") });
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
              reveal.reset();
            }}
            error={error.field}
          />
          {error.notice && <Notice tone="error">{error.notice}</Notice>}
          <Button
            type="submit"
            variant="primary"
            disabled={!password || reveal.isPending}
          >
            Show recovery phrase
          </Button>
        </form>
      )}
    </Page>
  );
}

export function ChangePassword({ onBack }: { onBack: () => void }) {
  const change = useWalletAction("changePassword");
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [touched, setTouched] = useState(false);
  const error = splitPasswordError(change.error);

  if (change.isSuccess)
    return (
      <Page title="Change password" onBack={onBack}>
        <Notice>Your password changed.</Notice>
        <div>
          <Button onClick={onBack}>Done</Button>
        </div>
      </Page>
    );

  return (
    <Page title="Change password" onBack={onBack}>
      <form
        className="grid gap-4"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          setTouched(true);
          if (!newPasswordValid(next, repeat) || !current) return;
          change.mutate({ current, next });
        }}
      >
        <PasswordField
          label="Current password"
          name="current"
          autoComplete="current-password"
          value={current}
          onChange={(event) => {
            setCurrent(event.target.value);
            change.reset();
          }}
          error={error.field}
        />
        <NewPasswordFields
          label="New password"
          password={next}
          repeat={repeat}
          onPassword={setNext}
          onRepeat={setRepeat}
          touched={touched}
        />
        {error.notice && <Notice tone="error">{error.notice}</Notice>}
        <Button type="submit" variant="primary" disabled={change.isPending}>
          {change.isPending ? "Changing password…" : "Change password"}
        </Button>
      </form>
    </Page>
  );
}
