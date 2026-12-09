# Thruput Wallet

A browser wallet for [Thruput](https://www.thruput.network/), for Chrome.

> **Beta.** The wallet supports Futurenet and local nodes. Futurenet tokens have no value. Do not use a recovery phrase that holds real funds.

## Install

Download `thruput-wallet-<version>-chrome.zip` from the [releases page](https://github.com/thruputchain/thruput-wallet/releases). Extract it to a folder that you keep, then load it as in [Load the extension](#load-the-extension).

To upgrade, replace the files in the same folder with the next release, then click **Reload** on the extension. Do not remove the extension or load another folder: Chrome would treat it as a new extension, with an empty wallet. Keep your recovery phrase.

Each release lists the SHA-256 checksum of its file.

## Requirements

- Node.js 24 or later (see `.nvmrc`), or Node.js 22.13 or a later 22.x.
- npm
- Chrome 120 or later

## Build

```sh
npm ci
npm run build   # .output/chrome-mv3/
```

## Load the extension

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select `.output/chrome-mv3/`.

CI builds the extension on every pull request. To test a pull request without building, download the `thruput-wallet-chrome-…` artifact from its CI run, unzip it, and load the folder as above.

## Develop

```sh
npm run dev   # with reload on change
```

| Command             | What it does                                                   |
| ------------------- | -------------------------------------------------------------- |
| `npm run typecheck` | Generate WXT types and run TypeScript                          |
| `npm run lint`      | ESLint                                                         |
| `npm test`          | Unit tests (Vitest)                                            |
| `npm run format`    | Prettier; `npm run format:check` checks without writing        |
| `npm run e2e:build` | Build the extension and the test dapp for the end-to-end tests |
| `npm run e2e`       | End-to-end tests in Chromium                                   |
| `npm run zip`       | The release zip                                                |

The end-to-end tests start their own local node. They need the `thruput` CLI on `PATH`; [AGENTS.md](AGENTS.md#end-to-end-tests) gives the version and the details.

The extension icons in `public/icon/` are placeholders, made from `assets/icon.svg`.

## Release

1. Set `version` in `package.json` (the manifest takes it from there), and merge to `main`.
2. Tag that commit on `main`, and push the tag:

   ```sh
   git tag v0.1.0
   git push origin v0.1.0
   ```

The [release workflow](.github/workflows/release.yml) checks that the tag matches `package.json` and is on `main`, runs the checks, and builds the extension. It then publishes a GitHub release with the Chrome zip and its checksum.

CI must have passed on the tagged commit. The release does not run the end-to-end tests again.

Release only a plain version such as `1.2.3`; the workflow refuses others. The manifest's version takes only numbers, so it would drop a suffix such as `-rc.1`. If the `publish` job fails, re-run only that job.

A tag runs the workflow of the commit it names, so the workflow's checks guard only against mistakes. The repository's "protect release tags" ruleset decides who can release: only repository admins can create, move or delete a `v*` tag.

## License

[Apache-2.0](LICENSE)
