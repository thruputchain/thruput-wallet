# Security policy

Report suspected vulnerabilities through
[GitHub private vulnerability reporting](https://github.com/thruputchain/thruput-wallet/security/advisories/new).
Do not open a public issue for a vulnerability.

Include the wallet version, the browser and its version, the network, the steps to reproduce, and the expected impact. Keep recovery phrases, secret keys, passwords and personal data out of reports.

## Scope

The Thruput Wallet is a beta for Futurenet and local nodes. Its funds are test funds. A recovery phrase can also control Stellar accounts, so keys still matter.

Report these:

- a way for a recovery phrase, a secret key or the vault key to leave the extension's background
- a way to sign or send a transaction that the user did not approve, or to send an approved one more than once
- a site that can act for another origin, see accounts that the user did not give it, or use the wallet while it is locked
- a preview that shows something other than the bytes that the wallet signs, or hides a call or a grant
- a network identity change that the wallet accepts without asking the user
- a web page or another extension that can call the wallet's own operations

These are not vulnerabilities:

- a compromised browser, operating system, or an extension with debugger access
- a user who approves a transaction without reading it
- phishing sites that look like real apps
- Futurenet outages, faucet limits and RPC rate limits

Use [public issues](https://github.com/thruputchain/thruput-wallet/issues) for those and for ordinary bugs.

For vulnerabilities in the Thruput SDK, CLI or node, use that component's security policy.

Fixes target the current default branch.
