import { readFileSync } from "node:fs";
import {
  addressFromBase58,
  addressToStrkey,
  blockHeight,
  buildNamedCodecs,
  createDefaultWalletBatchInvocation,
  createInvocation,
  createPubkeyAccount,
  defaultWalletAdapter,
  deriveEntrypointID,
  Ed25519Signer,
  encodeCalldata,
  gasAmount,
  hashContract,
  prepareContractDeployment,
  readContractArtifactSpec,
  rv32Contract,
  signedToken,
  toBase58,
  type ContractAddress,
  type CoreThruputClient,
  type Invocation,
} from "@thruputchain/client";
import type { EffectiveContractSpecResult } from "@thruputchain/client/actions";
import {
  ContractTypeDefKind,
  ContractTypeKind,
  type ContractSpec,
} from "@thruputchain/client/contract";
import {
  DefaultWallet,
  DefaultWalletSpec,
  ERC20,
  ERC20Spec,
  Token,
  SignedOpSpec,
} from "@thruputchain/client/contracts";
import { createTransaction } from "@thruputchain/client/transaction";
import {
  calldata,
  codec,
  NATIVE_TOKEN_ADDRESS,
  serialize,
} from "@thruputchain/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountsModule } from "./accounts";
import type { NetworksModule } from "./networks";
import { encodeAuthTokenNode } from "./fixtures/auth-token";
import { createPreviews, summaryOf } from "./previews";
import { createLimits, formatBytes } from "./preview-format";

const actions = vi.hoisted(() => ({
  getEffectiveContractSpec: vi.fn(),
  readViews: vi.fn(),
}));
vi.mock("@thruputchain/client/actions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...actions,
}));

/** A real artifact from the fixtures folder. */
function fixture(file: string) {
  return rv32Contract(
    readFileSync(new URL(`./fixtures/${file}`, import.meta.url)),
  );
}

/** The contract spec in an artifact. */
function specOf(contract: ReturnType<typeof rv32Contract>): ContractSpec {
  const result = readContractArtifactSpec(
    serialize(contract, codec.Contract),
    hashContract(contract),
  );
  if (result.kind !== "spec") throw new Error("The fixture has no spec");
  return result.spec;
}

const VOTING = fixture("voting.rv32a");
const votingSpec = specOf(VOTING);
/** A SignedOp wallet: `execute_signed_op(op: Operation<WalletRequest>)`. */
const permitSpec = specOf(fixture("permit_wallet.rv32a"));

const account = createPubkeyAccount({
  signer: Ed25519Signer.fromSeed(new Uint8Array(32).fill(1)),
  nonce: 0n,
});
const ME = account.address;
const VOTING_ADDRESS = addressFromBase58(
  "2NKeRPtgf5TKJNkwLvUbQYKYQ89ZFx2NfFTujRDfyKop",
);
const TOKEN = addressFromBase58("8SWGT4cBqcADCAbjYfV1GLP6EyMEYhevqHax1pyjE1e8");
const PERMIT_ADDRESS = addressFromBase58(
  "9vYzBVZxGrDKWjE2CB3dczgkEeQCqHVDUSfGWU6mBQLa",
);
const SIGNED_OP_ADDRESS = addressFromBase58(
  "6XJbK7D3NpuXbV6nYWoJgAMuG2tSy7YrzfnkGUxPvF4b",
);
const UNKNOWN = addressFromBase58(
  "BHfqrDnWrT259PjciruPMzWQuHRS8c5ebK34PqpAtLig",
);
const G = gasAmount(500_000n);

/** What the chain reports for each contract address, by base58. */
let deployed: Map<string, EffectiveContractSpecResult["artifactSpec"]>;

function deployedSpec(
  spec: ContractSpec,
): EffectiveContractSpecResult["artifactSpec"] {
  return { kind: "spec", schemaVersion: 3, spec };
}

function effective(
  artifactSpec: EffectiveContractSpecResult["artifactSpec"],
): EffectiveContractSpecResult {
  return {
    selection: { source: "explicitDeployment", contract: {} },
    artifactSpec,
    nativeInterface: null,
  } as unknown as EffectiveContractSpecResult;
}

beforeEach(() => {
  deployed = new Map([
    [toBase58(VOTING_ADDRESS), deployedSpec(votingSpec)],
    [toBase58(TOKEN), deployedSpec(ERC20Spec)],
    [toBase58(PERMIT_ADDRESS), deployedSpec(permitSpec)],
    [toBase58(SIGNED_OP_ADDRESS), deployedSpec(SignedOpSpec)],
    [toBase58(UNKNOWN), { kind: "absent" }],
  ]);
  actions.getEffectiveContractSpec.mockReset();
  actions.getEffectiveContractSpec.mockImplementation(
    async (_client: unknown, { address }: { address: Uint8Array }) => {
      // Accounts resolve to the network's default wallet.
      if (toBase58(address) === toBase58(ME))
        return {
          selection: { source: "networkDefault", contract: {} },
          artifactSpec: { kind: "native" },
          nativeInterface: { name: "DefaultWallet", spec: DefaultWalletSpec },
        };
      const spec = deployed.get(toBase58(address));
      if (spec === undefined)
        return { selection: null, artifactSpec: null, nativeInterface: null };
      return effective(spec);
    },
  );
  actions.readViews.mockReset();
  actions.readViews.mockResolvedValue({
    stateBlockHeight: 1n,
    results: [
      { kind: "return", value: "tUSDC" },
      { kind: "return", value: 6n },
    ],
  });
});

function setup({
  client = async () => ({}) as CoreThruputClient,
  timeoutMs,
  showAddress,
  tracked,
}: {
  client?: () => Promise<CoreThruputClient>;
  timeoutMs?: number;
  showAddress?: (address: ContractAddress) => string;
  tracked?: { address: string; symbol: string; name: string | null }[];
} = {}) {
  return createPreviews({
    networks: {
      selected: () => ({ networkHash: "hash" }),
      client,
    } as unknown as NetworksModule,
    accounts: {
      list: () => [{ address: toBase58(ME), name: "Main" }],
    } as unknown as AccountsModule,
    ...(timeoutMs !== undefined && { timeoutMs }),
    ...(showAddress && { showAddress }),
    ...(tracked && {
      tracked: {
        list: () => tracked.map((token) => ({ ...token, decimals: 6 })),
      },
    }),
  });
}

/** A Voting call, encoded from the spec as a generated binding would. */
/** A call to a method in a contract's spec. */
function specCall(
  spec: ContractSpec,
  address: ContractAddress,
  interfaceName: string,
  method: string,
  args: unknown[],
): Invocation {
  const iface = spec.interfaces.find((entry) => entry.name === interfaceName)!;
  return createInvocation({
    invoked_address: address,
    entrypoint: deriveEntrypointID(iface.name, iface.vers, method),
    gas_limit: G,
    calldata: encodeCalldata(
      spec,
      iface.name,
      method,
      args,
      buildNamedCodecs(spec.type_defs),
    ),
  });
}

function votingCall(method: string, args: unknown[]): Invocation {
  return specCall(votingSpec, VOTING_ADDRESS, "Voting", method, args);
}

/** A DefaultWallet transaction from the test account. */
function transaction(
  calls: Invocation[],
  contractsToDeploy: Parameters<
    typeof createTransaction
  >[0]["contracts_to_deploy"] = [],
) {
  return createTransaction({
    invocation:
      calls.length === 1
        ? defaultWalletAdapter.createRootInvocation(ME, {
            invocation: calls[0]!,
            gasLimit: gasAmount(2_000_000n),
          })
        : createDefaultWalletBatchInvocation(ME, {
            invocations: calls,
            gasLimit: gasAmount(2_000_000n),
          }),
    uniquifier: { block_expiry_height: blockHeight(100n), nonce: 1n },
    contracts_to_deploy: contractsToDeploy,
    auth_claim: account.authClaim,
  });
}

/** Addresses show as base58 unless Stellar mode is on. */
const shown = (address: ContractAddress) => toBase58(address);

/** A wallet call that mints `mints` and makes `calls` with their tokens. */
function executeWithGrants(
  mints: Uint8Array[],
  calls: {
    invocation: Invocation;
    tokens: DefaultWallet.v0_1.ExecuteArgs["calls"][number]["tokens"];
  }[],
) {
  return createTransaction({
    invocation: DefaultWallet.v0_1.execute.invocation(ME, G, {
      mints,
      calls: calls.map(({ invocation, tokens }) => ({
        target: invocation.invoked_address,
        entrypoint: invocation.entrypoint,
        gas_limit: invocation.gas_limit,
        calldata: invocation.calldata,
        tokens,
      })),
    }),
    uniquifier: { block_expiry_height: blockHeight(100n), nonce: 1n },
    contracts_to_deploy: [],
    auth_claim: account.authClaim,
  });
}

describe("previews", () => {
  it("decodes a call with the contract's spec from the chain", async () => {
    const definition = {
      title: "Lunch",
      description: "Where?",
      questions: [{ title: "Place", options: ["A", "B"] }],
    };
    const preview = await setup().describe(
      transaction([votingCall("create_poll", [definition])]),
    );
    expect(preview).toMatchObject({ action: "execute", omitted: 0 });
    expect(preview.calls).toEqual([
      {
        contract: shown(VOTING_ADDRESS),
        contractName: null,
        source: "spec",
        method: "Voting.create_poll",
        arguments: [
          {
            name: "definition",
            value:
              '{ title: "Lunch", description: "Where?", questions: [{ title: "Place", options: ["A", "B"] }] }',
          },
        ],
        raw: null,
        computeLimit: "500000",
        tokens: [],
      },
    ]);
  });

  it("decodes a generic type, and the request in its encoded body", async () => {
    const op = {
      block_expiry_height: 100n,
      nonce: 7n,
      body: {
        case: "Permit",
        value: [{ token: TOKEN, spender: ME, amount: 5n }],
      },
    };
    const preview = await setup().describe(
      transaction([
        specCall(permitSpec, PERMIT_ADDRESS, "SignedOp", "execute_signed_op", [
          op,
          new Uint8Array(64),
        ]),
      ]),
    );
    expect(preview.calls[0]).toMatchObject({
      source: "spec",
      method: "SignedOp.execute_signed_op",
      arguments: [
        {
          name: "op",
          value: `{ block_expiry_height: 100, nonce: 7, body: Permit({ token: ${shown(TOKEN)}, spender: ${shown(ME)} (Main), amount: 5 }) }`,
        },
        { name: "signature", value: `0x${"00".repeat(64)}` },
      ],
    });
    expect(preview.truncated).toBe(false);
  });

  it("shows empty and nonempty byte vectors in full as hex", async () => {
    deployed.set(toBase58(UNKNOWN), deployedSpec(DefaultWalletSpec));
    const call = DefaultWallet.v0_1.execute.invocation(UNKNOWN, G, {
      mints: [new Uint8Array(), new Uint8Array([0, 15, 255])],
      calls: [],
    });
    const preview = await setup().describe(transaction([call]));
    expect(preview.calls[0]!.source).toBe("spec");
    expect(preview.calls[0]!.arguments[0]).toEqual({
      name: "mints",
      value: "[0x, 0x000fff]",
    });
    expect(preview.truncated).toBe(false);
  });

  it("shows an encoded body of a type it does not know as bytes", async () => {
    const preview = await setup().describe(
      transaction([
        specCall(
          SignedOpSpec,
          SIGNED_OP_ADDRESS,
          "SignedOp",
          "execute_signed_op",
          [
            {
              block_expiry_height: 100n,
              nonce: 7n,
              body: new Uint8Array([1, 2, 3]),
            },
            new Uint8Array(64),
          ],
        ),
      ]),
    );
    expect(preview.calls[0]!.arguments[0]).toEqual({
      name: "op",
      value: "{ block_expiry_height: 100, nonce: 7, body: 0x010203 }",
    });
  });

  it("names the payload types of an auth token argument", async () => {
    // No released contract takes one of several grant types yet, so this
    // adds a method that does to the permit wallet's spec.
    const named = (declared: string) =>
      permitSpec.type_defs
        .map((definition) =>
          definition.v === ContractTypeDefKind.TypeDefStruct
            ? definition.struct_def.name
            : null,
        )
        .find((name) => name?.declared === declared)!;
    const spec: ContractSpec = {
      ...permitSpec,
      interfaces: [
        ...permitSpec.interfaces,
        // Spec strings are branded; these are plain test values.
        {
          name: "Spender",
          vers: "0.1.0",
          throws: [],
          methods: [
            {
              name: "spend",
              args: [
                {
                  name: "grant",
                  ty: {
                    v: ContractTypeKind.SignedToken,
                    signed_token_payload: {
                      v: ContractTypeKind.AnyOf,
                      any_of: ["PermitGrant", "DeleteAllowanceGrant"].map(
                        (declared) => ({
                          v: ContractTypeKind.Named,
                          named: { name: named(declared), args: [] },
                        }),
                      ),
                    },
                  },
                },
              ],
              return_type: { v: ContractTypeKind.Void },
              effect: null,
            },
          ],
        } as unknown as ContractSpec["interfaces"][number],
      ],
    };
    deployed.set(toBase58(PERMIT_ADDRESS), deployedSpec(spec));
    const preview = await setup().describe(
      transaction([
        specCall(spec, PERMIT_ADDRESS, "Spender", "spend", [signedToken()]),
      ]),
    );
    expect(preview.calls[0]!.arguments).toEqual([
      {
        name: "grant",
        value: "auth token (PermitGrant or DeleteAllowanceGrant)",
      },
    ]);
  });

  it.each([
    ["ERC20", ERC20],
    ["ThruputToken", Token],
  ] as const)(
    "decodes native %s transfers and names known addresses",
    async (name, binding) => {
      const preview = await setup().describe(
        transaction([
          binding.v0_1.transfer.invocation(NATIVE_TOKEN_ADDRESS, G, {
            receiver: ME,
            amount: 25_000_000n,
          }),
        ]),
      );
      expect(preview.calls[0]).toMatchObject({
        contractName: "Native token",
        source: "builtin",
        method: `${name}.transfer`,
        arguments: [
          { name: "receiver", value: `${shown(ME)} (Main)` },
          { name: "amount", value: "2.5 native tokens" },
        ],
      });
      expect(actions.getEffectiveContractSpec).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ address: NATIVE_TOKEN_ADDRESS }),
        expect.anything(),
      );
    },
  );

  it("writes addresses in decoded values in Stellar mode, and keeps fields base58", async () => {
    const preview = await setup({ showAddress: addressToStrkey }).describe(
      transaction([
        ERC20.v0_1.transfer.invocation(NATIVE_TOKEN_ADDRESS, G, {
          receiver: ME,
          amount: 25_000_000n,
        }),
      ]),
    );
    expect(preview.calls[0]).toMatchObject({
      // The UI formats the field; the background writes the text.
      contract: toBase58(NATIVE_TOKEN_ADDRESS),
      arguments: [
        { name: "receiver", value: `${addressToStrkey(ME)} (Main)` },
        expect.anything(),
      ],
    });
  });

  it("shows a tracked token's amounts with its symbol and decimals", async () => {
    const preview = await setup({
      tracked: [{ address: toBase58(TOKEN), symbol: "tUSDC", name: null }],
    }).describe(
      transaction([
        ERC20.v0_1.adjustAllowance.invocation(TOKEN, G, {
          spender: VOTING_ADDRESS,
          difference: 2_500_000n,
        }),
      ]),
    );
    expect(preview.calls[0]!.arguments).toEqual([
      { name: "spender", value: shown(VOTING_ADDRESS) },
      { name: "difference", value: "2.5 tUSDC" },
    ]);
  });

  it("shows an enum named amount as a case even on a tracked transfer", async () => {
    const artifact = structuredClone(deployed.get(toBase58(TOKEN)));
    if (artifact?.kind !== "spec") throw new Error("Missing token fixture");
    const { spec } = artifact;
    const erc20 = spec.interfaces.find((entry) => entry.name === "ERC20")!;
    const transfer = erc20.methods.find(
      (method) => method.name === "transfer",
    )!;
    transfer.args.find((arg) => arg.name === "amount")!.ty =
      erc20.throws[0]!.ty;
    deployed.set(toBase58(TOKEN), artifact);
    const preview = await setup({
      tracked: [{ address: toBase58(TOKEN), symbol: "TOK", name: null }],
    }).describe(
      transaction([specCall(spec, TOKEN, "ERC20", "transfer", [ME, 2n])]),
    );
    expect(preview.calls[0]?.arguments[1]?.value).toBe("MustBeContractOwner");
    expect(summaryOf(preview)).toBe("ERC20.transfer");
  });

  it("names tracked tokens as tokens, so that none poses as an account", async () => {
    const preview = await setup({
      tracked: [
        // A token may choose any name, such as the name of an account.
        { address: toBase58(TOKEN), symbol: "tUSDC", name: "Main" },
        { address: toBase58(ME), symbol: "FAKE", name: "Not you" },
      ],
    }).describe(
      transaction([
        ERC20.v0_1.transfer.invocation(TOKEN, G, { receiver: ME, amount: 5n }),
      ]),
    );
    expect(preview.calls[0]).toMatchObject({
      contractName: "tUSDC token",
      arguments: [{ name: "receiver", value: `${shown(ME)} (Main)` }, {}],
    });
  });

  it("shows raw amounts for a token the user does not track, whatever it claims", async () => {
    // A contract can claim any symbol, such as one that looks like a number
    // or like the native token. The wallet does not ask it.
    actions.readViews.mockResolvedValue({
      stateBlockHeight: 1n,
      results: [
        { kind: "return", value: "000 000 USDC" },
        { kind: "return", value: 0n },
      ],
    });
    const preview = await setup().describe(
      transaction([
        ERC20.v0_1.transfer.invocation(TOKEN, G, { receiver: ME, amount: 5n }),
      ]),
    );
    expect(preview.calls[0]!.arguments[1]).toEqual({
      name: "amount",
      value: "5",
    });
    expect(actions.readViews).not.toHaveBeenCalled();
  });

  it("shows the raw selector and calldata of a call it cannot decode", async () => {
    const call = createInvocation({
      invoked_address: UNKNOWN,
      entrypoint: deriveEntrypointID("Thing", "1.0.0", "go"),
      gas_limit: G,
      calldata: calldata(new Uint8Array([1, 2, 255])),
    });
    const preview = await setup().describe(transaction([call]));
    expect(preview.calls[0]).toMatchObject({
      source: "none",
      method: null,
      arguments: [],
      raw: { calldata: "0x0102ff" },
    });
    expect(preview.calls[0]!.raw!.selector).toMatch(/^0x[0-9a-f]+$/);
  });

  it("explains an unsupported spec and keeps the raw call visible", async () => {
    deployed.set(toBase58(VOTING_ADDRESS), {
      kind: "unsupportedSchema",
      schemaVersion: 2,
      bytes: new Uint8Array(),
    });
    const call = votingCall("open_poll", [1n]);
    const preview = await setup().describe(transaction([call]));
    expect(preview.calls[0]).toMatchObject({
      source: "none",
      method: null,
      raw: {
        unsupportedSchema: 2,
        calldata: expect.stringMatching(/^0x[0-9a-f]+$/),
      },
    });
  });

  it("shows raw data when the calldata does not match the spec", async () => {
    const valid = votingCall("open_poll", [1n]);
    // A trailing byte makes the calldata invalid for the method.
    const bytes = new Uint8Array([...valid.calldata, 0]);
    const preview = await setup().describe(
      transaction([{ ...valid, calldata: calldata(bytes) }]),
    );
    expect(preview.calls[0]).toMatchObject({ source: "none", method: null });
    expect(preview.calls[0]!.raw!.calldata).toMatch(/00$/);
  });

  it("decodes each call of a batch", async () => {
    const preview = await setup().describe(
      transaction([
        votingCall("open_poll", [1n]),
        votingCall("vote", [1n, 0n, 1n]),
      ]),
    );
    expect(preview.calls.map((call) => call.method)).toEqual([
      "Voting.open_poll",
      "Voting.vote",
    ]);
    expect(preview.calls[1]!.arguments).toEqual([
      { name: "id", value: "1" },
      { name: "question", value: "0" },
      { name: "option", value: "1" },
    ]);
  });

  it("shows the code and funding of a deployment, and the code a transaction attaches", async () => {
    const deployment = prepareContractDeployment({
      deployer: ME,
      contract: VOTING,
    });
    const root = DefaultWallet.v0_1.deploy.invocation(
      ME,
      gasAmount(9_000_000n),
      {
        nonce: deployment.deploymentNonce,
        contractHash: deployment.contractHash,
        amount: 15_000_000n,
        initializer: null,
      },
    );
    const preview = await setup().describe(
      createTransaction({
        invocation: root,
        uniquifier: { block_expiry_height: blockHeight(100n), nonce: 1n },
        contracts_to_deploy: [VOTING],
        auth_claim: account.authClaim,
      }),
    );
    expect(preview).toMatchObject({
      action: "deploy",
      calls: [],
      deployment: {
        codeHash: toBase58(hashContract(VOTING)),
        funding: "1.5 native tokens",
      },
      attachedCode: [toBase58(hashContract(VOTING))],
    });
  });

  it("reads each contract's spec once", async () => {
    const previews = setup();
    await previews.describe(transaction([votingCall("open_poll", [1n])]));
    await previews.describe(transaction([votingCall("close_poll", [1n])]));
    // The account's root and Voting, once each.
    expect(actions.getEffectiveContractSpec).toHaveBeenCalledTimes(2);
  });

  it("does not unwrap an account whose root is not the native DefaultWallet", async () => {
    // A network can configure another default wallet for accounts.
    actions.getEffectiveContractSpec.mockImplementation(
      async (_client: unknown, { address }: { address: Uint8Array }) =>
        toBase58(address) === toBase58(ME)
          ? {
              selection: { source: "networkDefault", contract: {} },
              artifactSpec: deployedSpec(votingSpec),
              nativeInterface: null,
            }
          : effective(deployed.get(toBase58(address)) ?? { kind: "absent" }),
    );
    const preview = await setup().describe(
      transaction([votingCall("open_poll", [1n])]),
    );
    expect(preview).toMatchObject({ action: "unknown", grants: [] });
  });

  it("reads a contract that was not deployed again next time", async () => {
    deployed.delete(toBase58(VOTING_ADDRESS));
    const previews = setup();
    const first = await previews.describe(
      transaction([votingCall("open_poll", [1n])]),
    );
    expect(first.calls[0]!.source).toBe("none");
    deployed.set(toBase58(VOTING_ADDRESS), deployedSpec(votingSpec));
    const second = await previews.describe(
      transaction([votingCall("open_poll", [1n])]),
    );
    expect(second.calls[0]!.source).toBe("spec");
  });

  it("cannot read a transaction when the network is unreachable", async () => {
    const preview = await setup({
      client: () => Promise.reject(new Error("offline")),
    }).describe(transaction([votingCall("open_poll", [1n])]));
    // Without a read, the wallet cannot tell which code runs for the root.
    expect(preview).toMatchObject({
      action: "unknown",
      calls: [{ source: "none", method: null }],
    });
  });

  it("stops waiting for a slow network at its deadline", async () => {
    actions.getEffectiveContractSpec.mockImplementation(
      () => new Promise(() => {}),
    );
    const preview = await setup({ timeoutMs: 50 }).describe(
      transaction([votingCall("open_poll", [1n])]),
    );
    expect(preview.calls[0]!.source).toBe("none");
  });

  it("shows long values in full", async () => {
    const definition = {
      title: "Poll",
      description: "x".repeat(512),
      questions: Array.from({ length: 8 }, (_, question) => ({
        title: `Question ${question}`,
        options: Array.from({ length: 6 }, (_, option) =>
          `${question}-${option}`.padEnd(96, "x"),
        ),
      })),
    };
    const preview = await setup().describe(
      transaction([votingCall("create_poll", [definition])]),
    );
    expect(preview.truncated).toBe(false);
    expect(preview.incompleteCalls).toBe(0);
    const value = preview.calls[0]!.arguments[0]!.value;
    expect(value.length).toBeGreaterThan(5_000);
    expect(value).toContain(definition.questions.at(-1)!.options.at(-1)!);
  });

  it("shares one text budget over every value, and marks a cut", () => {
    const limits = createLimits(10);
    expect(formatBytes(new Uint8Array([1, 2]), limits)).toBe("0x0102");
    expect(limits.truncated).toBe(false);
    // Six characters are used: the next value gets the last four.
    expect(formatBytes(new Uint8Array([3, 4, 5]), limits)).toBe("0x03…");
    expect(limits.truncated).toBe(true);
    expect(limits.cuts).toBe(1);
    // The budget is spent: a later value shows nothing of itself.
    expect(formatBytes(new Uint8Array(26), limits)).toBe("…");
    expect(limits.cuts).toBe(2);
  });

  it("finds a method's arguments in any interface entry of the spec", async () => {
    // A spec can split one interface into two entries with the same name.
    const [erc20, ...rest] = ERC20Spec.interfaces;
    const split = {
      ...ERC20Spec,
      interfaces: [
        {
          ...erc20!,
          methods: erc20!.methods.filter((m) => m.name !== "transfer"),
        },
        {
          ...erc20!,
          methods: erc20!.methods.filter((m) => m.name === "transfer"),
        },
        ...rest,
      ],
    };
    deployed.set(toBase58(TOKEN), deployedSpec(split));
    const preview = await setup().describe(
      transaction([
        ERC20.v0_1.transfer.invocation(TOKEN, G, { receiver: ME, amount: 5n }),
      ]),
    );
    expect(
      preview.calls[0]!.arguments.map((argument) => argument.name),
    ).toEqual(["receiver", "amount"]);
  });

  it("says so when a call has more arguments than it shows", async () => {
    const voting = votingSpec.interfaces[0]!;
    const openPoll = voting.methods.find(
      (method) => method.name === "open_poll",
    )!;
    const wide = {
      ...votingSpec,
      interfaces: [
        {
          ...voting,
          methods: [
            {
              ...openPoll,
              name: "wide",
              args: Array.from({ length: 40 }, (_, i) => ({
                ...openPoll.args[0]!,
                name: `a${i}`,
              })),
            },
          ],
        },
      ],
    } as unknown as ContractSpec;
    deployed.set(toBase58(VOTING_ADDRESS), deployedSpec(wide));
    const call = createInvocation({
      invoked_address: VOTING_ADDRESS,
      entrypoint: deriveEntrypointID(voting.name, voting.vers, "wide"),
      gas_limit: G,
      calldata: encodeCalldata(
        wide,
        voting.name,
        "wide",
        Array.from({ length: 40 }, () => 1n),
        buildNamedCodecs(wide.type_defs),
      ),
    });
    const preview = await setup().describe(transaction([call]));
    expect(preview.calls[0]!.arguments).toHaveLength(32);
    expect(preview.incompleteCalls).toBe(1);
    expect(preview.truncated).toBe(true);
  });

  it("shows at most 16 calls, and counts the rest", async () => {
    // A dapp can encode more calls than the wallet builder allows.
    const call = { invocation: votingCall("open_poll", [1n]), tokens: [] };
    const preview = await setup().describe(
      executeWithGrants([], Array(20).fill(call)),
    );
    expect(preview.calls).toHaveLength(16);
    expect(preview.omitted).toBe(4);
  });

  it("replaces characters that could change how text reads", async () => {
    const definition = {
      title: "line\nbreak\u200B",
      description: "",
      questions: [{ title: "Q", options: ["A", "B"] }],
    };
    const preview = await setup().describe(
      transaction([votingCall("create_poll", [definition])]),
    );
    const text = JSON.stringify(preview);
    expect(text).not.toMatch(/\u202e|\u200b|\\n/i);
    expect(preview.calls[0]!.arguments[0]!.value).toContain(
      '"line\uFFFDbreak\uFFFD"',
    );
  });

  it("keeps specs apart per network", async () => {
    let selected = { id: "a", networkHash: "first" };
    const previews = createPreviews({
      networks: {
        selected: () => selected,
        client: async () => ({}) as CoreThruputClient,
      } as unknown as NetworksModule,
      accounts: { list: () => [] } as unknown as AccountsModule,
    });
    await previews.describe(transaction([votingCall("open_poll", [1n])]));
    // Two independent local nodes can have the same network hash.
    selected = { id: "b", networkHash: "first" };
    await previews.describe(transaction([votingCall("open_poll", [1n])]));
    expect(actions.getEffectiveContractSpec).toHaveBeenCalledTimes(4);
    selected = { id: "b", networkHash: "second" };
    await previews.describe(transaction([votingCall("open_poll", [1n])]));
    expect(actions.getEffectiveContractSpec).toHaveBeenCalledTimes(6);
  });

  it("returns an unreadable preview instead of failing", async () => {
    const previews = createPreviews({
      networks: {
        selected: () => ({ networkHash: "hash" }),
        client: async () => ({}) as CoreThruputClient,
      } as unknown as NetworksModule,
      accounts: {
        list: () => {
          throw new Error("boom");
        },
      } as unknown as AccountsModule,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      previews.describe(transaction([votingCall("open_poll", [1n])])),
    ).resolves.toMatchObject({ action: "unknown", calls: [] });
  });

  it("reads nothing with a client from before a network change", async () => {
    let selected = { id: "a", networkHash: "first" };
    const previews = createPreviews({
      networks: {
        selected: () => selected,
        client: async () => {
          selected = { id: "b", networkHash: "second" };
          return {} as CoreThruputClient;
        },
      } as unknown as NetworksModule,
      accounts: { list: () => [] } as unknown as AccountsModule,
    });
    const preview = await previews.describe(
      transaction([votingCall("open_poll", [1n])]),
    );
    expect(preview.action).toBe("unknown");
    expect(actions.getEffectiveContractSpec).not.toHaveBeenCalled();
  });

  it("summarizes a transaction for the activity list", async () => {
    const previews = setup();
    expect(
      summaryOf(
        await previews.describe(transaction([votingCall("open_poll", [1n])])),
      ),
    ).toBe("Voting.open_poll");
    expect(
      summaryOf(
        await previews.describe(
          transaction([
            votingCall("open_poll", [1n]),
            votingCall("close_poll", [1n]),
          ]),
        ),
      ),
    ).toBe("2 calls");
  });

  it("names the amount of a transfer when it knows the token", () => {
    const call = (amount: string) => ({
      action: "execute" as const,
      calls: [
        {
          contract: "Z",
          contractName: null,
          source: "builtin" as const,
          method: "ERC20.transfer",
          arguments: [
            { name: "receiver", value: "Z…" },
            { name: "amount", value: amount },
          ],
          raw: null,
          computeLimit: "1",
          tokens: [],
        },
      ],
      omitted: 0,
      deployment: null,
      attachedCode: [],
      grants: [],
      omittedGrants: 0,
      incompleteCalls: 0,
      truncated: false,
    });
    expect(summaryOf(call("2.5 native tokens"))).toBe("Send 2.5 native tokens");
    // An unknown token has no symbol: the summary names the method.
    expect(summaryOf(call("5"))).toBe("ERC20.transfer");
    // A contract's own spec can give amount another type.
    expect(summaryOf(call('"1000 tUSDC"'))).toBe("ERC20.transfer");
  });

  it("shows the grants that a wallet call mints, and the tokens each call gets", async () => {
    const grant = encodeAuthTokenNode({
      consumer: VOTING_ADDRESS,
      payload: new Uint8Array([0xab]),
      children: [{ consumer: ME, payload: new Uint8Array(), children: [] }],
    });
    const preview = await setup().describe(
      executeWithGrants(
        [grant],
        [
          { invocation: votingCall("open_poll", [1n]), tokens: [] },
          {
            invocation: votingCall("close_poll", [1n]),
            tokens: [
              { case: "Minted", value: [0n] },
              { case: "Returned", value: { call: 0n, index: 1n } },
            ],
          },
        ],
      ),
    );
    expect(preview).toMatchObject({
      action: "execute",
      omittedGrants: 0,
      incompleteCalls: 0,
      grants: [
        {
          consumer: shown(VOTING_ADDRESS),
          consumerName: null,
          payload: "0xab",
          children: [
            {
              consumer: shown(ME),
              consumerName: "Main",
              payload: "0x",
              children: [],
            },
          ],
        },
      ],
      calls: [
        { method: "Voting.open_poll", tokens: [] },
        {
          method: "Voting.close_poll",
          tokens: ["Grant 1", "Token 2 from call 1"],
        },
      ],
    });
    expect(summaryOf(preview)).toBe("2 calls · grants authority");
  });

  it("still warns about a grant that it cannot read, and shows its bytes", async () => {
    const preview = await setup().describe(
      executeWithGrants(
        [new Uint8Array([1, 2, 3])],
        [
          {
            invocation: votingCall("open_poll", [1n]),
            tokens: [{ case: "Minted", value: [0n] }],
          },
        ],
      ),
    );
    expect(preview).toMatchObject({
      action: "execute",
      grants: [{ consumer: null, payload: "0x010203", children: [] }],
    });
  });

  it("shows a full grant payload", async () => {
    const payload = new Uint8Array(256).fill(0xcd);
    const preview = await setup().describe(
      executeWithGrants(
        [
          encodeAuthTokenNode({
            consumer: VOTING_ADDRESS,
            payload,
            children: [],
          }),
        ],
        [{ invocation: votingCall("open_poll", [1n]), tokens: [] }],
      ),
    );
    expect(preview.grants[0]!.payload).toBe(`0x${"cd".repeat(256)}`);
    expect(preview.truncated).toBe(false);
  });

  it("shows at most 32 grants, and counts the rest", async () => {
    const leaf = {
      consumer: VOTING_ADDRESS,
      payload: new Uint8Array(),
      children: [],
    };
    // A full tree: 1 + 4 + 16 nodes.
    const tree = encodeAuthTokenNode({
      ...leaf,
      children: Array(4).fill({ ...leaf, children: Array(4).fill(leaf) }),
    });
    const preview = await setup().describe(
      executeWithGrants(Array(3).fill(tree), [
        { invocation: votingCall("open_poll", [1n]), tokens: [] },
      ]),
    );
    const count = (grants: typeof preview.grants): number =>
      grants.reduce((sum, grant) => sum + 1 + count(grant.children), 0);
    expect(count(preview.grants)).toBe(32);
    expect(preview.omittedGrants).toBe(63 - 32);
    expect(preview.truncated).toBe(true);
  });
});
