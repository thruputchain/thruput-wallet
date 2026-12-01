# Thruput Wallet

A browser wallet for [Thruput](https://www.thruput.network/), for Chrome and Firefox.

> **Beta.** The wallet supports Futurenet and local nodes. Futurenet tokens have no value. Do not use a recovery phrase that holds real funds.

## Requirements

- Node.js 24 (see `.nvmrc`). Node.js 22.13 or later also works.
- npm
- Chrome 120 or later, or Firefox 128 or later

## Build

```sh
npm ci
npm run build           # Chrome: .output/chrome-mv3/
npm run build:firefox   # Firefox: .output/firefox-mv3/
```

## Load the extension

**Chrome**

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select `.output/chrome-mv3/`.

**Firefox**

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and select `.output/firefox-mv3/manifest.json`.

Firefox removes a temporary add-on when it closes.

CI builds both browsers on every pull request. To test a pull request without building, download the `thruput-wallet-chrome-…` or `thruput-wallet-firefox-…` artifact from its CI run, unzip it, and load the folder as above.

## Develop

```sh
npm run dev             # Chrome, with reload on change
npm run dev:firefox     # Firefox
```

| Command                | What it does                                                    |
| ---------------------- | --------------------------------------------------------------- |
| `npm run typecheck`    | Generate WXT types and run TypeScript                           |
| `npm run lint`         | ESLint                                                          |
| `npm run lint:firefox` | `web-ext lint` on the Firefox build                             |
| `npm test`             | Unit tests (Vitest)                                             |
| `npm run format`       | Prettier; `npm run format:check` checks without writing         |
| `npm run e2e:build`    | Build both browsers and the test dapp for the end-to-end tests  |
| `npm run e2e`          | End-to-end tests in Chromium; `npm run e2e:firefox` for Firefox |
| `npm run zip`          | Store packages; `npm run zip:firefox` for Firefox               |

The end-to-end tests start their own local node. They need the `thruput` CLI on `PATH`; [AGENTS.md](AGENTS.md#end-to-end-tests) gives the version and the details.

The extension icons in `public/icon/` are placeholders, made from `assets/icon.svg`.

## License

[Apache-2.0](LICENSE)
