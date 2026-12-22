# Unit-test fixtures

The two artifacts are example contracts from
[thruput-examples](https://github.com/thruputchain/thruput-examples) at commit
`fa06c2f9` (SDK 0.68.0-rc.3), built with `thruput build -p <package>` from CLI
0.50.0-rc.2. The preview tests read the contract spec that each one embeds.

- `voting.rv32a` (`voting`): the `Voting` interface, its methods and its
  types.
- `permit_wallet.rv32a` (`permit-wallet`): a `SignedOp` wallet. Its
  `execute_signed_op` takes `op: Operation<WalletRequest>`, a generic type
  whose body is `Encoded<T>`, and returns a token of one of several grant
  types (`AnyOf`).

`auth-token.ts` encodes auth token nodes with the protocol codec, for the
grant tests.

| File                  | SHA-256                                                            |
| --------------------- | ------------------------------------------------------------------ |
| `voting.rv32a`        | `5b88761f1d2c41b97ce5a10ee105905c96c6f4e7e975181650a64c0c16d13402` |
| `permit_wallet.rv32a` | `ed2448a368876700bbcdaf11717fd34d9c8aaa931970a919fe60bff4a831b653` |

When you replace a file, record the examples commit, the CLI version and the
checksum here.
