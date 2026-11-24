import { useEffect, useState } from "react";
import { browser } from "wxt/browser";
import type { WalletState } from "@/shared/messages";
import { callWallet } from "@/shared/wallet";

// A placeholder that shows the background connection works. GH-720 builds the UI.
export function App() {
  const { version } = browser.runtime.getManifest();
  const [state, setState] = useState<WalletState>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    callWallet("getState").then(setState, (cause: unknown) =>
      setError(
        cause instanceof Error ? cause.message : "The wallet did not answer",
      ),
    );
  }, []);

  return (
    <main>
      <h1>Thruput Wallet</h1>
      <p>Version {version}</p>
      {state && <p>{state.locked ? "Locked" : "Unlocked"}</p>}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}
