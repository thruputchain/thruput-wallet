import { useEffect, useMemo, useState, type FormEvent } from "react";
import { browser } from "wxt/browser";
import { callWallet } from "@/shared/wallet";
import { Button } from "../../components/Button";
import {
  Checkbox,
  PasswordField,
  TextAreaField,
  TextField,
} from "../../components/Field";
import { Notice } from "../../components/Notice";
import { Page } from "../../components/Page";
import { errorMessage, useWalletAction } from "../../wallet";
import { confirmsPhrase, pickConfirmPositions } from "./confirm";

type Step =
  | { name: "welcome" }
  | { name: "show"; mnemonic: string }
  | { name: "confirm"; mnemonic: string }
  /** `phrase` is what the user typed, kept when they come back to fix it. */
  | { name: "restore"; phrase?: string }
  | { name: "password"; mnemonic: string; back: Step };

type Start = "create" | "restore";

/**
 * Create a new wallet, or restore one from a recovery phrase.
 *
 * A popup closes as soon as it loses focus, for example when the user reaches
 * for paper or a password manager, and the phrase on screen would be lost.
 * So the popup only starts onboarding, and the steps run in a tab.
 */
export function Onboarding({ inTab }: { inTab: boolean }) {
  // A tab opened from the popup starts at the step the user chose there.
  const requested = inTab
    ? new URLSearchParams(location.search).get("start")
    : null;
  const [step, setStep] = useState<Step>(() =>
    requested === "restore" ? { name: "restore" } : { name: "welcome" },
  );

  const [startError, setStartError] = useState<string>();

  function createPhrase(): Promise<void> {
    return callWallet("generateMnemonic").then(({ mnemonic }) =>
      setStep({ name: "show", mnemonic }),
    );
  }

  useEffect(() => {
    if (requested === "create")
      createPhrase().catch((cause: unknown) =>
        setStartError(errorMessage(cause)),
      );
    // Run once, for the URL the tab opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function start(choice: Start) {
    if (!inTab) {
      await browser.tabs.create({
        url: browser.runtime.getURL(`/popup.html?view=tab&start=${choice}`),
      });
      window.close();
    } else if (choice === "restore") setStep({ name: "restore" });
    else await createPhrase();
  }

  switch (step.name) {
    case "welcome":
      return (
        <Welcome
          error={startError}
          onCreate={() => start("create")}
          onRestore={() => start("restore")}
        />
      );
    case "show":
      return (
        <ShowPhrase
          mnemonic={step.mnemonic}
          onBack={() => setStep({ name: "welcome" })}
          onNext={() => setStep({ name: "confirm", mnemonic: step.mnemonic })}
        />
      );
    case "confirm":
      return (
        <ConfirmPhrase
          mnemonic={step.mnemonic}
          onBack={() => setStep({ name: "show", mnemonic: step.mnemonic })}
          onNext={() =>
            setStep({ name: "password", mnemonic: step.mnemonic, back: step })
          }
        />
      );
    case "restore":
      return (
        <RestorePhrase
          initialPhrase={step.phrase ?? ""}
          onBack={() => setStep({ name: "welcome" })}
          onNext={(mnemonic) =>
            setStep({
              name: "password",
              mnemonic,
              back: { name: "restore", phrase: mnemonic },
            })
          }
        />
      );
    case "password":
      return (
        <SetPassword
          mnemonic={step.mnemonic}
          onBack={() => setStep(step.back)}
        />
      );
  }
}

function Welcome({
  error: initialError,
  onCreate,
  onRestore,
}: {
  error: string | undefined;
  onCreate: () => Promise<void>;
  onRestore: () => Promise<void>;
}) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  /** Start a choice, and show its error here if it fails. */
  async function choose(start: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await start();
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  }

  return (
    <section className="grid gap-8 pt-8" aria-labelledby="welcome-title">
      <div className="grid gap-2">
        <h1
          id="welcome-title"
          className="text-2xl font-semibold tracking-tight text-balance text-foreground"
        >
          Thruput Wallet
        </h1>
        <p className="text-sm/5 text-pretty text-muted-foreground">
          Hold your keys, connect to Thruput apps, and approve every
          transaction.
        </p>
      </div>
      <Notice>
        This is a beta for Futurenet and local nodes. Futurenet tokens have no
        value.
      </Notice>
      <div className="grid gap-3">
        <Button
          variant="primary"
          disabled={busy}
          onClick={() => void choose(onCreate)}
        >
          Create a new wallet
        </Button>
        <Button disabled={busy} onClick={() => void choose(onRestore)}>
          Restore from a recovery phrase
        </Button>
      </div>
      {(error ?? initialError) && (
        <Notice tone="error">{error ?? initialError}</Notice>
      )}
    </section>
  );
}

function ShowPhrase({
  mnemonic,
  onBack,
  onNext,
}: {
  mnemonic: string;
  onBack: () => void;
  onNext: () => void;
}) {
  const [saved, setSaved] = useState(false);
  const words = mnemonic.split(" ");
  return (
    <Page
      title="Your recovery phrase"
      description="Write these 24 words down in order, and keep them offline. They are the only way to restore your accounts."
      onBack={onBack}
    >
      <Notice tone="warning">
        Anyone who sees these words can take your accounts. Never type them into
        a website.
      </Notice>
      <ol
        className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-lg bg-surface p-3 font-mono text-sm/5"
        aria-label="Recovery phrase"
      >
        {words.map((word, i) => (
          <li key={i} className="flex gap-2">
            <span className="w-5 text-right text-muted-foreground tabular-nums">
              {i + 1}
            </span>
            <span className="text-foreground">{word}</span>
          </li>
        ))}
      </ol>
      <Checkbox
        name="saved"
        label="I wrote down my recovery phrase."
        checked={saved}
        onChange={(event) => setSaved(event.target.checked)}
      />
      <Button variant="primary" disabled={!saved} onClick={onNext}>
        Continue
      </Button>
    </Page>
  );
}

function ConfirmPhrase({
  mnemonic,
  onBack,
  onNext,
}: {
  mnemonic: string;
  onBack: () => void;
  onNext: () => void;
}) {
  const words = useMemo(() => mnemonic.split(" "), [mnemonic]);
  const positions = useMemo(
    () => pickConfirmPositions(words.length),
    [words.length],
  );
  const [answers, setAnswers] = useState(() => positions.map(() => ""));
  const [error, setError] = useState<string>();

  function submit(event: FormEvent) {
    event.preventDefault();
    if (confirmsPhrase(words, positions, answers)) onNext();
    else setError("These words do not match your phrase. Check and try again.");
  }

  return (
    <Page
      title="Check your phrase"
      description="Type the words at these positions, to check that you wrote the phrase down."
      onBack={onBack}
    >
      <form className="grid gap-4" onSubmit={submit} noValidate>
        {positions.map((position, i) => (
          <TextField
            key={position}
            label={`Word ${position + 1}`}
            name={`word-${position + 1}`}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
            value={answers[i]}
            onChange={(event) => {
              const next = [...answers];
              next[i] = event.target.value;
              setAnswers(next);
              setError(undefined);
            }}
          />
        ))}
        {error && <Notice tone="error">{error}</Notice>}
        <Button type="submit" variant="primary">
          Continue
        </Button>
      </form>
    </Page>
  );
}

function RestorePhrase({
  initialPhrase,
  onBack,
  onNext,
}: {
  initialPhrase: string;
  onBack: () => void;
  onNext: (mnemonic: string) => void;
}) {
  const [phrase, setPhrase] = useState(initialPhrase);
  const wordCount =
    phrase.trim() === "" ? 0 : phrase.trim().split(/\s+/).length;
  return (
    <Page
      title="Restore a wallet"
      description="Enter your 12- or 24-word recovery phrase."
      onBack={onBack}
    >
      <Notice tone="warning">
        Do not use a recovery phrase that holds Stellar mainnet funds. The same
        phrase controls your Stellar accounts.
      </Notice>
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          onNext(phrase);
        }}
      >
        <TextAreaField
          label="Recovery phrase"
          name="phrase"
          rows={5}
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="none"
          value={phrase}
          onChange={(event) => setPhrase(event.target.value)}
          hint={`${wordCount} words`}
        />
        <Button
          type="submit"
          variant="primary"
          disabled={wordCount !== 12 && wordCount !== 24}
        >
          Continue
        </Button>
      </form>
    </Page>
  );
}

function SetPassword({
  mnemonic,
  onBack,
}: {
  mnemonic: string;
  onBack: () => void;
}) {
  const create = useWalletAction("createWallet");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [touched, setTouched] = useState(false);

  const tooShort = password.length < 8;
  const mismatch = repeat !== password;

  return (
    <Page
      title="Set a password"
      description="The password unlocks this wallet on this computer. Your recovery phrase restores it anywhere."
      onBack={onBack}
    >
      <form
        className="grid gap-4"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          setTouched(true);
          if (tooShort || mismatch) return;
          create.mutate({ mnemonic, password });
        }}
      >
        <PasswordField
          label="Password"
          name="password"
          autoComplete="new-password"
          autoFocus
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          hint="Use at least 8 characters. A longer password is stronger."
          error={touched && tooShort ? "Use at least 8 characters." : undefined}
        />
        <PasswordField
          label="Repeat the password"
          name="repeat"
          autoComplete="new-password"
          value={repeat}
          onChange={(event) => setRepeat(event.target.value)}
          error={
            touched && mismatch ? "The passwords do not match." : undefined
          }
        />
        {create.error && (
          <Notice tone="error">{errorMessage(create.error)}</Notice>
        )}
        <Button type="submit" variant="primary" disabled={create.isPending}>
          {create.isPending ? "Creating wallet…" : "Create wallet"}
        </Button>
      </form>
    </Page>
  );
}
