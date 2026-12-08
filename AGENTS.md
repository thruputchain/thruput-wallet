# AGENTS.md

## Project

- The Thruput Wallet is a browser extension for Chrome and Firefox. It is the main Thruput wallet.
- The accepted design is the Linear document "Thruput Wallet design", attached to GH-714. Read it before you change architecture, storage, the provider or approvals. Do not add design or plan documents to this repo.
- This is a beta MVP for Futurenet and local nodes, with no real funds. Keep the code simple; the design lists what waits until mainnet.

## Setup

- Use npm and the checked-in `package-lock.json`. Develop with Node 24 (`.nvmrc`). The floor is Node 22.13, because ESLint requires it.
- `.npmrc` sets `ignore-scripts=true` and `save-exact=true`. Pin every dependency to an exact version.
- All dependencies, including `@thruputchain/*`, install from the public npm registry.
- `@thruputchain/react` 0.14.0 (the e2e dapp) and `@thruputchain/testkit` 0.4.0 (the e2e harness) declare a peer of client `^0.31.0`. `overrides` in `package.json` gives them the wallet's client. Remove each override when a release accepts the wallet's client version.
- WXT generates types in `.wxt/`. `npm run typecheck` runs `wxt prepare` first. Run `npm run prepare:types` after a fresh install if your editor shows missing types.

## Verify

- Before a pull request, run `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run build` and `npm run build:firefox`.
- `npm run lint:firefox` runs `web-ext lint` on the Firefox build. Run `npm run build:firefox` first. The warnings about `data_collection_permissions` and React's `innerHTML` are expected.
- CI runs the same checks and uploads both builds as artifacts.
- Releases: push a tag `vX.Y.Z` on a commit on `main` that matches `package.json`'s version. `.github/workflows/release.yml` checks, builds, has Mozilla sign the Firefox add-on (unlisted, with the sources zip), and publishes a GitHub release. The README's Release section has the steps. Keep the sources zip able to rebuild the same extension: `wxt.config.ts` `zip` decides what it holds.

## Architecture

- `src/entrypoints/` holds the WXT entrypoints, `src/background/` the background modules (one file per module), `src/shared/` code that several contexts use, and `src/ui/` the React screens and shared components.
- WXT auto-imports are off (`imports: false`). Import `browser` from `wxt/browser` and helpers from `wxt/utils/*`.
- Both browsers build MV3. Chrome runs the background as a service worker; Firefox runs it as an event page. Do not depend on either one.
- Keys, RPC and storage live only in the background. ESLint refuses background imports from the UI, the page entrypoints and shared code. UI pages talk to it through one typed message API: add an operation to `src/shared/messages.ts` (input schema and output type), add its handler in `src/background/handlers.ts`, and call it with `callWallet` from `src/shared/wallet.ts`.
- Background modules are factories (`createStore`, `createSession`, ...) wired in `src/background/index.ts`. Each storage key has one owner module, registered with `store.item`. A change to a stored shape needs a migration in `createStore`.
- Async work that has an effect reads `session.epoch()` before it starts and calls `session.assertEpoch` before the effect.
- UI lives in `src/ui/`: `App.tsx` picks onboarding, unlock or the main screens from `getState`. Read state with `useWalletState`/`useLoadedState` and change it with `useWalletAction(op)` (`src/ui/wallet.ts`). Never call RPC from the UI. Mutations use `gcTime: 0` because some results are secrets.
- Styling is Tailwind v4 with the Stellar Thruput tokens in `src/ui/styles.css` (dark by default, light from the system setting). Use the shared components in `src/ui/components/` and Heroicons micro (16px) icons. Fonts are bundled from `@fontsource-variable`.
- Addresses show as base58 by default, and as Z StrKeys when the user turns on Stellar mode in Settings. Inputs accept both forms. The background returns address fields as base58, and the UI shows them with `useShowAddress`. Text that the background writes, such as decoded preview values, uses `formatAddress` with the setting. Explorer links always use base58.
- The background broadcasts a `WalletEvent` when the wallet locks or unlocks, so open pages refresh.
- The dapp provider has three hops (`src/shared/bridge.ts`): `inpage.content.ts` (MAIN world, the `WalletProvider`), `bridge.content.ts` (isolated world, checks page messages, one lazy runtime port per document), and `src/background/provider.ts`. The origin always comes from the port sender. Only the top frame of a secure context (HTTPS, or a local address such as `localhost`) gets the provider. A page back from the back-forward cache drops its old port and connects again. Session changes go to tabs with `tabs.sendMessage` and wait for an ack, so they reach the page before a connect or disconnect reply.
- Approvals (`src/background/approvals.ts`) open `approval.html?id=<uuid>`. They end on decision, window close, page navigation, timeout, lock or network change.
- The wallet signs only what the user can review in full: it refuses a transaction whose preview omits calls or grants, and one that expires more than `MAX_EXPIRY_BLOCKS` (about an hour) after the tip, because the site keeps the signed bytes. A spec that repeats a field or case name counts as cut, because the decoder keeps one value per name. An amount shows with a symbol only for the native token and tracked tokens; a contract's own metadata never labels it.
- The provider announces `"tokenAuthorization"` in `supportedMethods`, so the SDK sends it transactions that mint or forward auth tokens. This promises that the preview shows every grant that the root mints and every token that each call gets. Keep that true, or remove the announcement.
- The provider announces `"signOperation"`: it types a `SignedOp` request from the verifying contract's on-chain spec (`previews.summarizeOperation`, through the SDK's `describeSignedOperationRequest`), never from the site. It refuses a request that it cannot type or show in full, and the same expiries as a transaction. It keeps no approval and broadcasts nothing.
- A signed transaction gets a signed approval (`src/background/signatures.ts`) in `storage.session`: a digest of the exact signed bytes, bound to origin, account and network. `submitTransaction` uses it once. Lock, unlock, network change and any change to the site's session retire it.
- Every broadcast saves a record first (`src/background/transactions.ts`, `storage.local`). The module tracks pending records on the selected network to a final state. It resends the same signed bytes only on `retry`, never makes a first broadcast, and never signs a replacement.
- Input schemas use Valibot. Do not use Zod: its bundle contains `new Function`, which the CSP rule below forbids and Firefox's linter flags.
- The extension CSP allows only bundled scripts. Never add `eval`, `new Function`, inline scripts, or remote code or fonts.
- Use `@thruputchain/client` for validation, encoding, decoding, signing and outcomes. Do not copy SDK logic.

## End-to-end tests

- `npm run e2e:build`, then `npm run e2e` (Chromium) or `npm run e2e:firefox`. They need the `thruput` CLI 0.49.1 on PATH with its devnode installed (`thruput toolchain install`). Set `CHROMIUM_PATH` to use a system Chromium instead of Playwright's.
- `e2e/harness.ts` starts the node with `@thruputchain/testkit` (`createLocalScenario`): its own folders and a free port, so it never collides with a default `thruput node` on 9545. It sets `ramDatabaseBytes` to 1 GiB, because the devnode reserves 15 GiB by default and CI runners have 7 GiB. Accounts outside the wallet are named testkit actors, funded at genesis: use `setup.scenario.actor(name)` and `setup.scenario.view`.
- `startEnvironment` starts the node, the dapp server and a browser with a new, empty wallet; the onboarding tests use it. `startWallet` calls `startEnvironment`, then creates a wallet with wallet operations; the other test files use it. Each test file starts its own environment once.
- `callWallet` takes its types from the message API. `a11y.e2e.ts` runs axe (WCAG 2.1 A and AA) on each main screen and approval window, in both color schemes in Chromium.
- `e2e/browsers.ts` drives Chromium with Playwright and Firefox with Selenium (temporary add-on, fixed extension UUID). Write flows against its `WalletBrowser` interface, so they run in both.
- The test dapp in `e2e/dapp/` uses `@thruputchain/react`. Tests read elements by `data-testid`.
- Never stop a `thruput node` that you did not start.
