import { browser } from "wxt/browser";

export function App() {
  const { version } = browser.runtime.getManifest();

  return (
    <main>
      <h1>Thruput Wallet</h1>
      <p>Version {version}</p>
    </main>
  );
}
