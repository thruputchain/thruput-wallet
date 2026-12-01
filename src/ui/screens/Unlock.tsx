import { useState } from "react";
import { Button } from "../components/Button";
import { PasswordField } from "../components/Field";
import { Notice } from "../components/Notice";
import {
  errorMessage,
  splitPasswordError,
  useLoadedState,
  useWalletAction,
} from "../wallet";
import { ResetWallet } from "./ResetWallet";

/**
 * Unlock the wallet. `allowReset` offers a reset for a forgotten password; the
 * approval window turns it off, because a site opened that window.
 */
export function Unlock({ allowReset = true }: { allowReset?: boolean }) {
  const unlock = useWalletAction("unlock");
  const [password, setPassword] = useState("");
  const [forgot, setForgot] = useState(false);

  if (forgot) return <ResetWallet onBack={() => setForgot(false)} />;
  const error = splitPasswordError(unlock.error);

  return (
    <section className="grid gap-8 pt-8" aria-labelledby="unlock-title">
      <LockIncomplete />
      <div className="grid gap-2">
        <h1
          id="unlock-title"
          className="text-2xl font-semibold tracking-tight text-balance text-foreground"
        >
          Welcome back
        </h1>
        <p className="text-sm/5 text-pretty text-muted-foreground">
          Enter your password to unlock the wallet.
        </p>
      </div>
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (password) unlock.mutate({ password });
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
            unlock.reset();
          }}
          error={error.field}
        />
        {error.notice && <Notice tone="error">{error.notice}</Notice>}
        <Button
          type="submit"
          variant="primary"
          disabled={!password || unlock.isPending}
        >
          {unlock.isPending ? "Unlocking…" : "Unlock"}
        </Button>
      </form>
      {allowReset && (
        <div>
          <Button
            variant="ghost"
            size="sm"
            className="-ml-2.5"
            onClick={() => setForgot(true)}
          >
            Forgot your password?
          </Button>
        </div>
      )}
    </section>
  );
}

/** Warn when the last lock could not remove the session key, and retry it. */
function LockIncomplete() {
  const { lockIncomplete } = useLoadedState();
  const lock = useWalletAction("lock");
  if (!lockIncomplete) return null;
  return (
    <Notice tone="warning">
      <span className="grid justify-items-start gap-2">
        <span>
          The wallet could not remove its key from browser memory. If the wallet
          restarts now, it can unlock again. Lock it again, or close the
          browser.
        </span>
        {lock.error && <span>{errorMessage(lock.error)}</span>}
        <Button
          size="sm"
          disabled={lock.isPending}
          onClick={() => lock.mutate()}
        >
          Lock again
        </Button>
      </span>
    </Notice>
  );
}
