# Thruput Wallet

A browser wallet for [Thruput](https://www.thruput.network/), for Chrome and Firefox.

> **Beta.** The wallet supports Futurenet and local nodes. Futurenet tokens have no value. Do not use a recovery phrase that holds real funds.

## Install

Download the latest release from the [releases page](https://github.com/thruputchain/thruput-wallet/releases).

- **Firefox:** open `thruput-wallet-<version>-firefox.xpi` in Firefox. Mozilla signed it.
- **Chrome:** extract `thruput-wallet-<version>-chrome.zip`, then load the folder as in [Load the extension](#load-the-extension). Chrome does not update an extension that you load this way.

Each release lists the SHA-256 checksum of each file.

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

## Release

1. Set `version` in `package.json` (the manifest takes it from there), and merge to `main`.
2. Tag that commit on `main`, and push the tag:

   ```sh
   git tag v0.1.0
   git push origin v0.1.0
   ```

The [release workflow](.github/workflows/release.yml) checks that the tag matches `package.json` and is on `main`, runs the checks, and builds both browsers. Mozilla signs the Firefox add-on as unlisted, with the sources zip. The workflow then publishes a GitHub release with the Chrome zip, the signed Firefox `.xpi`, the sources zip and their checksums.

The workflow needs the `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` repository secrets: API credentials from the [Firefox Add-ons Developer Hub](https://addons.mozilla.org/developers/addon/api/key/).

Mozilla signs each version once. If the `publish` job fails after signing, re-run only that job. If the `package` job fails after signing, release a new version.

The sources zip rebuilds the same extension: `npm ci`, then `npm run build:firefox`.

## License

[Apache-2.0](LICENSE)
