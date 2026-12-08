# Unit-test fixtures

The two artifacts are example contracts from
[thruput-examples](https://github.com/thruputchain/thruput-examples) at commit
`cc222fe3` (SDK 0.67.0), built with `thruput build -p <package>` from CLI
0.49.1. The preview tests read the contract spec that each one embeds.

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
| `voting.rv32a`        | `ed0783b9b508f7b64e637a3b99946b890709c750f31c440a8c4de2feb264ba66` |
| `permit_wallet.rv32a` | `95f0146c4c841dca8211aa957730e7848dad01b90ed1e61e7692d77e163742fe` |

When you replace a file, record the examples commit, the CLI version and the
checksum here.
