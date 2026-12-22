# End-to-end fixtures

The artifacts are example contracts from
[thruput-examples](https://github.com/thruputchain/thruput-examples) at commit
`fa06c2f9` (SDK 0.68.0-rc.3), built with `thruput build -p <package>` from CLI
0.50.0-rc.2.

- `erc20.rv32a` (`erc20`): the tests deploy it on their own node to add a
  token to the wallet, and the test dapp deploys it through the wallet.
- `permit_wallet.rv32a` (`permit-wallet`): a `SignedOp` wallet. The tests
  deploy it with the wallet's account as its owner, ask the wallet to sign a
  permit, and check that the contract accepts the signature once.

| File                  | SHA-256                                                            |
| --------------------- | ------------------------------------------------------------------ |
| `erc20.rv32a`         | `faa70b13f0f0c4b3045e2af37cc4338e3bc094dc6b9411f5346a75abd4b65c73` |
| `permit_wallet.rv32a` | `ed2448a368876700bbcdaf11717fd34d9c8aaa931970a919fe60bff4a831b653` |

When you replace a file, build it the same way, and update the commit, the
CLI version and the checksum here.
