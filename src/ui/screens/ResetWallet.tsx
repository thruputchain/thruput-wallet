import { useState } from "react";
import { Button } from "../components/Button";
import { Checkbox } from "../components/Field";
import { Notice } from "../components/Notice";
import { Page } from "../components/Page";
import { errorMessage, useWalletAction } from "../wallet";

/** Remove the wallet from this browser, so the user can restore it. */
export function ResetWallet({ onBack }: { onBack: () => void }) {
  const reset = useWalletAction("resetWallet");
  const [understood, setUnderstood] = useState(false);
  return (
    <Page
      title="Reset the wallet"
      description="This removes your accounts and imported keys from this browser. You can restore derived accounts with your recovery phrase."
      onBack={onBack}
    >
      <Notice tone="warning">
        Imported keys are not in your recovery phrase. Export them first, or you
        lose them.
      </Notice>
      <Checkbox
        name="understood"
        label="I have my recovery phrase, and I want to reset this wallet."
        checked={understood}
        onChange={(event) => setUnderstood(event.target.checked)}
      />
      {reset.error && <Notice tone="error">{errorMessage(reset.error)}</Notice>}
      <Button
        variant="danger"
        disabled={!understood || reset.isPending}
        onClick={() => reset.mutate({ confirm: true })}
      >
        Reset the wallet
      </Button>
    </Page>
  );
}
