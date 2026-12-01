# Unit-test fixtures

`voting.rv32a` is the Voting example contract from
[thruput-examples](https://github.com/thruputchain/thruput-examples)
`contracts/voting`, built with `thruput build` from CLI 0.48.0 (RV32 artifact
format v7). The source commit was not recorded when the file was added. The
preview tests depend on its contract spec: the `Voting` interface, its methods
and its types. Any format v7 build with the same spec works.

`auth-token.ts` encodes auth token nodes with the protocol codec, for the
grant tests.

| File           | SHA-256                                                            |
| -------------- | ------------------------------------------------------------------ |
| `voting.rv32a` | `118a46012ad62b68280866cb7bbc910cdd6f5b298d1cc6800a70836a115fa607` |

When you replace the file, record the examples commit, the CLI version and
the checksum here.
