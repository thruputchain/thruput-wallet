# Thruput Wallet

A browser wallet for [Thruput](https://www.thruput.network/), for Chrome and Firefox.

> **Beta.** The wallet supports Futurenet and local nodes. Futurenet tokens have no value. Do not use a recovery phrase that holds real funds.

## Install

Download the latest release from the [releases page](https://github.com/thruputchain/thruput-wallet/releases).

- **Firefox:** download `thruput-wallet-<version>-firefox.xpi`, open it from your downloads, and click **Add**. Mozilla signed it. To upgrade, install the next release the same way. Your wallet stays.
- **Chrome:** extract `thruput-wallet-<version>-chrome.zip` to a folder that you keep, then load it as in [Load the extension](#load-the-extension). To upgrade, replace the files in the same folder with the next release, then click **Reload** on the extension. Do not remove the extension or load another folder: Chrome would treat it as a new extension, with an empty wallet. Keep your recovery phrase.

Each release lists the SHA-256 checksum of each file.

## Requirements

- Node.js 24 or later (see `.nvmrc`), or Node.js 22.13 or a later 22.x.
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

CI must have passed on the tagged commit. The release does not run the end-to-end tests again.

The signing job runs in the `release` environment. Its secrets `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` are API credentials from the [Firefox Add-ons Developer Hub](https://addons.mozilla.org/developers/addon/api/key/), for an account that has accepted Mozilla's developer agreement. A tag runs the workflow of the commit it names, so the workflow's own checks, such as the check that the commit is on `main`, guard only against mistakes. The repository settings protect the secrets:

- The `release` environment holds the secrets, and its deployment rule lets only `v*` tags use it. Without that rule, a workflow on any branch could read them.
- A tag ruleset limits who can create `v*` tags.
- Required reviewers on the environment approve each release, after they check that the tagged commit is on `main`. On a private repository this needs GitHub Enterprise, so add it when the repository is public.

Release only a plain version such as `1.2.3`; the workflow refuses others. Mozilla signs each version once, and the manifest drops a suffix such as `-rc.1`, so a pre-release would use up its version. If the `publish` job fails, re-run only that job. If the `package` job fails after Mozilla signed the add-on, download the signed file from the Developer Hub, or release a new version.

The sources zip rebuilds the same extension: `npm ci`, then `npm run build:firefox`. The release makes it from a clean checkout. A local `npm run zip:firefox` also takes files that git does not track or ignore, so run it on a clean tree.

## License

[Apache-2.0](LICENSE)
