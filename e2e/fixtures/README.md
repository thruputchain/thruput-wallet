# End-to-end fixtures

The artifacts are example contracts from
[thruput-examples](https://github.com/thruputchain/thruput-examples) at commit
`cc222fe3` (SDK 0.67.0), built with `thruput build -p <package>` from CLI
0.49.1.

- `erc20.rv32a` (`erc20`): the tests deploy it on their own node to add a
  token to the wallet, and the test dapp deploys it through the wallet.
- `permit_wallet.rv32a` (`permit-wallet`): a `SignedOp` wallet. The tests
  deploy it with the wallet's account as its owner, ask the wallet to sign a
  permit, and spend the grant that the contract mints for the signature.

| File                  | SHA-256                                                            |
| --------------------- | ------------------------------------------------------------------ |
| `erc20.rv32a`         | `31ff467811f7d58fe2df6c21a0ecbd42382931c3a035719c86b3f73349428f8e` |
| `permit_wallet.rv32a` | `95f0146c4c841dca8211aa957730e7848dad01b90ed1e61e7692d77e163742fe` |

When you replace a file, build it the same way, and update the commit, the
CLI version and the checksum here.
