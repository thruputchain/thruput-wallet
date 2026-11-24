import { useState } from "react";
import { Button } from "../components/Button";
import { PasswordField } from "../components/Field";
import { errorMessage, useWalletAction } from "../wallet";
import { ResetWallet } from "./ResetWallet";

export function Unlock() {
  const unlock = useWalletAction("unlock");
  const [password, setPassword] = useState("");
  const [forgot, setForgot] = useState(false);

  if (forgot) return <ResetWallet onBack={() => setForgot(false)} />;

  return (
    <section className="grid gap-8 pt-8" aria-labelledby="unlock-title">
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
          error={unlock.error ? errorMessage(unlock.error) : undefined}
        />
        <Button
          type="submit"
          variant="primary"
          disabled={!password || unlock.isPending}
        >
          {unlock.isPending ? "Unlocking…" : "Unlock"}
        </Button>
      </form>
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
    </section>
  );
}
