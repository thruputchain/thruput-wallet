# End-to-end fixtures

The artifacts are example contracts from
[thruput-examples](https://github.com/thruputchain/thruput-examples) at commit
`92bdabe28c63f2660cc6ed90f9ee5b5a2ea8f8d7` (SDK 0.67.1), built with `thruput build -p <package>` from CLI
0.49.0.

- `token.rv32a` (`token`): the tests deploy it on their own node to add a
  token to the wallet, and the test dapp deploys it through the wallet.
- `permit_wallet.rv32a` (`permit-wallet`): a `SignedOp` wallet. The tests
  deploy it with the wallet's account as its owner, ask the wallet to sign a
  permit, and check that the contract accepts the signature once.

| File                  | SHA-256                                                            |
| --------------------- | ------------------------------------------------------------------ |
| `token.rv32a`         | `ca1ecf60622dbce1f40c61d393d804608b636f06952a592fafd75f43cf2ff876` |
| `permit_wallet.rv32a` | `c031030c2b2d61ef1536532863f341804d8e8eb937bcb80af28b8f32201d1f0a` |

When you replace a file, build it the same way, and update the commit, the
CLI version and the checksum here.
