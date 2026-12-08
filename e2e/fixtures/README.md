# End-to-end fixtures

`erc20.rv32a` is the ERC20 example contract from
[thruput-examples](https://github.com/thruputchain/thruput-examples)
`contracts/erc20` at commit `cc222fe3` (SDK 0.67.0), built with
`thruput build -p erc20` from CLI 0.49.1. The tests deploy it on their own
node to add a token to the wallet, and the test dapp deploys it through the
wallet.

| File          | SHA-256                                                            |
| ------------- | ------------------------------------------------------------------ |
| `erc20.rv32a` | `31ff467811f7d58fe2df6c21a0ecbd42382931c3a035719c86b3f73349428f8e` |

When you replace the file, build it the same way, and update the commit, the
CLI version and the checksum here.
