# End-to-end fixtures

`erc20.rv32a` is the ERC20 example contract from
[thruput-examples](https://github.com/thruputchain/thruput-examples)
`contracts/erc20` at commit `35895b21`, built with `thruput build` from CLI
0.48.0 (RV32 artifact format v7). The tests deploy it on their own node to
add a token to the wallet, and the test dapp deploys it through the wallet.

| File          | SHA-256                                                            |
| ------------- | ------------------------------------------------------------------ |
| `erc20.rv32a` | `861e2876bd2393207de0a3b54f1f2cd0663f3587c752948e7b21389a48100a78` |

When you replace the file, build it the same way, and update the commit, the
CLI version and the checksum here.
