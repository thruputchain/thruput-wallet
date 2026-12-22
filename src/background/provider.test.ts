import { readFileSync } from "node:fs";
import {
  addressFromBase58,
  blockHeight,
  createPubkeyAccount,
  defineSignedOperation,
  hashContract,
  readContractArtifactSpec,
  rv32Contract,
  toBase58,
  defaultWalletAdapter,
  deserializeSignedTransaction,
  Ed25519Signer,
  fromHex0x,
  gasAmount,
  hashFromBase58,
  hashTransaction,
  ThruputError,
  networkHash,
  sha256Hash,
  toHex0x,
  type CoreThruputClient,
  type TransactionFacts,
} from "@thruputchain/client";
import type { describeSignedOperationRequest } from "@thruputchain/client/actions";
import fc from "fast-check";
import { DefaultWalletSpec, ERC20 } from "@thruputchain/client/contracts";
import {
  parseWalletCapabilities,
  parseWalletSession,
  verifySignOperationResult,
  verifySignTransactionResult,
  type SignTransactionResult,
} from "@thruputchain/client/provider";
import {
  createTransaction,
  deserializeTransaction,
  serializeSignedTransaction,
  serializeTransaction,
  signTransaction,
} from "@thruputchain/client/transaction";
import { codec, NATIVE_TOKEN_ADDRESS, serialize } from "@thruputchain/protocol";
import { ContractTypeKind } from "@thruputchain/client/contract";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Browser } from "wxt/browser";
import { fakeBrowser } from "wxt/testing/fake-browser";
import {
  MAX_PENDING_REQUESTS,
  PORT_NAME,
  type ChangeMessage,
  type PortReply,
  type PortRequest,
} from "@/shared/bridge";
import { WalletError } from "@/shared/errors";
import { createAccounts } from "./accounts";
import { createApprovals } from "./approvals";
import { createConnections } from "./connections";
import { deriveSeed } from "./keys";
import { createNetworks } from "./networks";
import { createPreviews } from "./previews";
import {
  createProvider,
  MAX_EXPIRY_BLOCKS,
  submissionError,
  trustedOrigin,
} from "./provider";
import { createSession } from "./session";
import { createSettings } from "./settings";
import { createSignedApprovals } from "./signatures";
import { createStore } from "./store";
import { createTransactions } from "./transactions";
import { nodeRejected } from "./fixtures/sdk-errors";

/**
 * The chain's effective contracts: each root runs the native DefaultWallet,
 * as on a standard node, and other contracts have no spec. Tests replace it.
 */
const actions = vi.hoisted(() => ({ getEffectiveContractSpec: vi.fn() }));
vi.mock("@thruputchain/client/actions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...actions,
}));
const NATIVE_WALLET = {
  selection: { source: "networkDefault", contract: {} },
  artifactSpec: { kind: "native" },
  nativeInterface: { name: "DefaultWallet", spec: DefaultWalletSpec },
};
const NOT_DEPLOYED = {
  selection: null,
  artifactSpec: null,
  nativeInterface: null,
};

const PHRASE =
  "bench hurt jump file august wise shallow faculty impulse spring exact slush thunder author capable act festival slice deposit sauce coconut afford frown better";
const HASH = "DFizVugYrvktaiKivvCx2P1ApArLuyYmH6vN3HN7FcNT";
const ORIGIN = "https://app.example";

beforeEach(() => {
  fakeBrowser.reset();
  actions.getEffectiveContractSpec
    .mockReset()
    .mockImplementation(
      async (_client: unknown, { context }: { context: "root" | "nested" }) =>
        context === "root" ? NATIVE_WALLET : NOT_DEPLOYED,
    );
});

/** A fake RPC client: it reports a balance and accepts every transaction. */
/** A SignedOp wallet's spec, from a real SDK 0.68 build. */
const permitSpec = (() => {
  const contract = rv32Contract(
    readFileSync(new URL("./fixtures/permit_wallet.rv32a", import.meta.url)),
  );
  const result = readContractArtifactSpec(
    serialize(contract, codec.Contract),
    hashContract(contract),
  );
  if (result.kind !== "spec") throw new Error("The fixture has no spec");
  return result.spec;
})();
const permits = defineSignedOperation<unknown>({ spec: permitSpec });
/** A deployed permit wallet: its spec types requests as `WalletRequest`. */
const VERIFIER = addressFromBase58(
  "9vYzBVZxGrDKWjE2CB3dczgkEeQCqHVDUSfGWU6mBQLa",
);

/**
 * Types a request as the SDK does, with the permit wallet's spec for
 * {@link VERIFIER}. The fake node serves no specs, so tests use this in
 * place of the RPC read; the e2e tests use the real one.
 */
const describeFixture: typeof describeSignedOperationRequest = async (
  _client,
  request,
) => {
  const untyped = (reason: "noSpec" | "bodyInvalid", message: string) =>
    new ThruputError("signedOperationUntyped", message, {
      context: { reason },
    });
  if (toBase58(request.verifyingContract) !== toBase58(VERIFIER))
    throw untyped("noSpec", "The verifying contract has no readable spec");
  let value: unknown;
  try {
    value = permits.decodeBody(request.body);
  } catch {
    throw untyped("bodyInvalid", "The body is not one canonical WalletRequest");
  }
  return {
    spec: permitSpec,
    type: permits.type,
    typeDef: permits.typeDef,
    request: value,
    preimage: permits.preimage({
      network: request.network,
      verifyingContract: request.verifyingContract,
      blockExpiryHeight: request.blockExpiryHeight,
      nonce: request.nonce,
      body: value,
    }),
  };
};

const describeOperation = vi.fn(describeFixture);

function fakeClient() {
  return {
    discovery: { network: { networkHash: hashFromBase58(HASH) } },
    getBalance: vi.fn(async () => ({ rawBalance: 10_000_000n })),
    getChainTip: vi.fn(async () => ({
      blockHeight: 10n,
      blockHash: new Uint8Array(32),
    })),
    sendTransaction: vi.fn(
      async ({ signedTransaction }: { signedTransaction: Uint8Array }) => ({
        admission: "accepted",
        transactionHash: hashTransaction(
          deserializeSignedTransaction(signedTransaction).tx,
        ),
      }),
    ),
  };
}

/** The background modules, with a fake RPC and a fake approval window. */
async function start({ ready }: { ready?: () => Promise<void> } = {}) {
  const rpc = fakeClient();
  const store = createStore();
  const settings = createSettings(store);
  const session = createSession({ store, settings });
  const accounts = createAccounts({ store, session, iterations: 1_000 });
  const networks = createNetworks({
    store,
    session,
    connect: async () => ({
      client: rpc as unknown as CoreThruputClient,
      networkHash: HASH,
      faucet: true,
      refresh: async () => {},
    }),
  });
  const connections = createConnections({ store });
  const signatures = createSignedApprovals({ store });
  // Checks run only when a test calls `track`.
  const transactions = createTransactions({
    store,
    networks,
    schedule: () => {},
  });
  const opened: string[] = [];
  const approvals = createApprovals({
    openWindow: async (url) => {
      opened.push(new URL(url).searchParams.get("id")!);
      return opened.length;
    },
    closeWindow: async () => {},
  });
  const previews = createPreviews({
    networks,
    accounts,
    balanceTimeoutMs: 50,
    describeOperation,
  });
  const events: string[] = [];
  const sendChange = vi.fn(async (_tabId: number, message: ChangeMessage) => {
    events.push(`change:${message.session.accounts.length}`);
    return true;
  });
  const provider = createProvider({
    store,
    session,
    accounts,
    networks,
    connections,
    approvals,
    signatures,
    previews,
    transactions,
    sendChange,
    changeTimeoutMs: 50,
    ...(ready && { ready }),
  });
  await store.load();
  await accounts.create(PHRASE, "correct horse");
  await accounts.addAccount();
  return {
    session,
    accounts,
    networks,
    connections,
    approvals,
    signatures,
    transactions,
    provider,
    previews,
    rpc,
    opened,
    events,
    sendChange,
  };
}

type Setup = Awaited<ReturnType<typeof start>>;

/** A fake runtime port from a page's content script. */
function openPort(
  provider: Setup["provider"],
  events: string[],
  sender: Partial<Browser.runtime.MessageSender> = {},
  hello: { documentId?: string; restored?: boolean } = {},
) {
  const onMessage: ((message: PortRequest) => void)[] = [];
  const onDisconnect: (() => void)[] = [];
  const replies: PortReply[] = [];
  const port = {
    name: PORT_NAME,
    sender: {
      frameId: 0,
      url: `${ORIGIN}/page`,
      origin: ORIGIN,
      tab: { id: 7 },
      ...sender,
    },
    postMessage: (reply: PortReply) => {
      replies.push(reply);
      events.push(`reply:${reply.id.slice(0, 1)}`);
    },
    disconnect: vi.fn(),
    onMessage: {
      addListener: (fn: (m: PortRequest) => void) => onMessage.push(fn),
    },
    onDisconnect: { addListener: (fn: () => void) => onDisconnect.push(fn) },
  } as unknown as Browser.runtime.Port;
  provider.onConnect(port);
  const send = (message: PortRequest) => onMessage.forEach((fn) => fn(message));
  send({
    type: "hello",
    documentId: hello.documentId ?? crypto.randomUUID(),
    restored: hello.restored ?? false,
  });
  let counter = 0;
  return {
    port,
    close: () => onDisconnect.forEach((fn) => fn()),
    /** Send a request without waiting. */
    send,
    replies,
    /** Send a request and wait for its reply. */
    async request(request: unknown): Promise<PortReply> {
      // The first digit orders events in tests; the ID stays a UUID.
      const id = `${++counter % 10}${crypto.randomUUID().slice(1)}`;
      send({ type: "request", id, request });
      await vi.waitFor(() => {
        if (!replies.some((reply) => reply.id === id)) throw new Error("wait");
        // A busy machine can be slow to sign; the default 1 s is too short.
      }, 5_000);
      return replies.find((reply) => reply.id === id)!;
    },
  };
}

describe("trustedOrigin", () => {
  it.each([
    [{ frameId: 0, url: "https://a.example/x" }, "https://a.example"],
    [
      {
        frameId: 0,
        url: "http://localhost:3000/",
        origin: "http://localhost:3000",
      },
      "http://localhost:3000",
    ],
    [{ frameId: 1, url: "https://a.example/" }, null],
    [{ frameId: 0, url: "file:///etc/passwd" }, null],
    [{ frameId: 0, url: "chrome-extension://abc/popup.html" }, null],
    [
      { frameId: 0, url: "https://a.example/", origin: "https://b.example" },
      null,
    ],
    [{ frameId: 0 }, null],
    [undefined, null],
  ])("reads %j as %s", (sender, origin) => {
    expect(trustedOrigin(sender as Browser.runtime.MessageSender)).toBe(origin);
  });
});

describe("submissionError", () => {
  const facts = (
    outcome: TransactionFacts["outcome"],
    reason: TransactionFacts["reason"],
  ) => ({
    transaction: {
      hash: sha256Hash(new Uint8Array(32)),
      outcome,
      reason,
    } satisfies TransactionFacts,
  });

  it.each([
    [
      new ThruputError(
        "transactionNotSubmitted",
        "x",
        facts("notSubmitted", "requestInvalid"),
      ),
      "The wallet did not send the transaction",
    ],
    [
      nodeRejected("rejected", facts("unknown", "nodeRejected").transaction),
      "The network refused the transaction: rejected",
    ],
    [
      new ThruputError("httpRequestFailed", "x", {
        context: { endpoint: "e", method: "m" },
        ...facts("unknown", "disconnected"),
      }),
      "The wallet could not confirm the submission. Check the transaction hash before you try again.",
    ],
  ])("explains %s", (error, message) => {
    expect(submissionError(error)).toMatchObject({ code: -32603, message });
  });

  it("keeps the RPC URL from the site when the network is unreachable", () => {
    const error = new WalletError(
      "unavailable",
      "Cannot reach Mine at https://rpc.example/v1/secret-key",
    );
    expect(submissionError(error)).toMatchObject({
      code: 4900,
      message: "The wallet could not reach the network",
    });
  });
});

describe("provider", () => {
  it("refuses ports from frames and other schemes", async () => {
    const { provider, events } = await start();
    const { port } = openPort(provider, events, { frameId: 2 });
    expect(port.disconnect).toHaveBeenCalled();
  });

  it("returns an empty session to a site that is not connected", async () => {
    const { provider, events } = await start();
    const page = openPort(provider, events);
    const { result } = await page.request({ method: "getSession" });
    expect(parseWalletSession(result)).toEqual({
      networkHash: HASH,
      accounts: [],
    });
  });

  it("connects the accounts the user picks, and sends the change before the reply", async () => {
    const setup = await start();
    const { provider, approvals, accounts, opened, events } = setup;
    const page = openPort(provider, events);
    await page.request({ method: "getSession" });
    events.length = 0;

    const replying = page.request({ method: "connect" });
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    const second = accounts.list()[1]!;
    approvals.approve(opened[0]!, [second.id]);
    const { result } = await replying;

    const session = parseWalletSession(result);
    expect(session.accounts).toEqual([
      { address: second.address, publicKey: second.publicKey, nonce: "0" },
    ]);
    expect(events.map((event) => event.split(":")[0])).toEqual([
      "change",
      "reply",
    ]);
  });

  it("returns no accounts while locked, and keeps the connection", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    const connecting = page.request({ method: "connect" });
    await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
    setup.approvals.approve(setup.opened[0]!, [setup.accounts.list()[0]!.id]);
    await connecting;

    await setup.session.lock();
    expect((await page.request({ method: "getSession" })).result).toMatchObject(
      {
        accounts: [],
      },
    );
    await setup.accounts.unlock("correct horse");
    expect(
      parseWalletSession((await page.request({ method: "getSession" })).result)
        .accounts,
    ).toHaveLength(1);
  });

  it("hides hidden accounts from sites", async () => {
    const setup = await start();
    const [first, second] = setup.accounts.list();
    await setup.connections.grant("futurenet", ORIGIN, [
      first!.address,
      second!.address,
    ]);
    await setup.accounts.setHidden(second!.id, true);
    const page = openPort(setup.provider, setup.events);
    const session = parseWalletSession(
      (await page.request({ method: "getSession" })).result,
    );
    expect(session.accounts.map((account) => account.address)).toEqual([
      first!.address,
    ]);
  });

  it("disconnects a site, sends the change first, and ends its waiting request", async () => {
    const setup = await start();
    const [first] = setup.accounts.list();
    await setup.connections.grant("futurenet", ORIGIN, [first!.address]);
    await setup.connections.grant("local", ORIGIN, [first!.address]);
    const page = openPort(setup.provider, setup.events);
    await page.request({ method: "getSession" });
    const waiting = page.request({ method: "connect" });
    await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
    setup.events.length = 0;

    const { result } = await page.request({ method: "disconnect" });
    expect(result).toBeNull();
    expect((await waiting).error).toMatchObject({ code: 4001 });
    expect(setup.events.filter((e) => e.startsWith("change"))).toEqual([
      "change:0",
    ]);
    expect(setup.connections.list("futurenet")).toEqual([]);
    expect(setup.connections.list("local")).toEqual([]);
  });

  it("reports capabilities only for a connected account on the current network", async () => {
    const setup = await start();
    const [first, second] = setup.accounts.list();
    await setup.connections.grant("futurenet", ORIGIN, [first!.address]);
    const page = openPort(setup.provider, setup.events);

    const ok = await page.request({
      method: "getCapabilities",
      params: { account: first!.address, networkHash: HASH },
    });
    expect(parseWalletCapabilities(ok.result)).toEqual({
      account: first!.address,
      networkHash: HASH,
      atomicBatch: { maxCalls: 16 },
    });
    const notConnected = await page.request({
      method: "getCapabilities",
      params: { account: second!.address, networkHash: HASH },
    });
    expect(notConnected.error).toMatchObject({ code: 4100 });
    const wrongNetwork = await page.request({
      method: "getCapabilities",
      params: {
        account: first!.address,
        networkHash: "11111111111111111111111111111111",
      },
    });
    expect(wrongNetwork.error).toMatchObject({ code: 4901 });
  });

  it.each([
    [{ method: "nope" }, 4200],
    [{ method: "getSession", params: {} }, -32602],
    [
      {
        method: "signTransaction",
        params: { account: "x", networkHash: "y", transaction: "0x00" },
      },
      -32602,
    ],
  ])("answers %j with error %i", async (request, code) => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    expect((await page.request(request)).error).toMatchObject({ code });
  });

  it("ends a document's request when its port closes", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    const waiting = page.request({ method: "connect" });
    await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
    page.close();
    expect(() => setup.approvals.view(setup.opened[0]!)).toThrow();
    void waiting;
  });

  it("sends changes only when a session changes, and forgets pages that are gone", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    await page.request({ method: "getSession" });

    await setup.provider.publish();
    expect(setup.sendChange).not.toHaveBeenCalled();

    setup.sendChange.mockResolvedValueOnce(false);
    await setup.session.lock();
    await setup.accounts.unlock("correct horse");
    await setup.connections.grant("futurenet", ORIGIN, [
      setup.accounts.list()[0]!.address,
    ]);
    await setup.provider.publish();
    await setup.provider.publish();
    expect(setup.sendChange).toHaveBeenCalledOnce();
  });

  it("fails a connect when the wallet locks between approval and reply", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    const grant = setup.connections.grant;
    vi.spyOn(setup.connections, "grant").mockImplementation(async (...args) => {
      await grant(...args);
      await setup.session.lock();
    });
    const replying = page.request({ method: "connect" });
    await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
    setup.approvals.approve(setup.opened[0]!, [setup.accounts.list()[0]!.id]);
    expect((await replying).error).toMatchObject({ code: 4100 });
  });

  it("connects each chosen account once", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    const replying = page.request({ method: "connect" });
    await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
    const { id } = setup.accounts.list()[0]!;
    setup.approvals.approve(setup.opened[0]!, [id, id]);
    expect(parseWalletSession((await replying).result).accounts).toHaveLength(
      1,
    );
  });

  it("refuses unknown and hidden accounts in an approval", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    const replying = page.request({ method: "connect" });
    await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
    setup.approvals.approve(setup.opened[0]!, ["not-an-account"]);
    expect((await replying).error).toMatchObject({ code: 4100 });
    expect(setup.connections.list("futurenet")).toEqual([]);
  });

  it("keeps a page that is slow to take a change, and sends it again later", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    await page.request({ method: "getSession" });
    setup.sendChange.mockImplementationOnce(() => new Promise(() => {}));

    await setup.connections.grant("futurenet", ORIGIN, [
      setup.accounts.list()[0]!.address,
    ]);
    await setup.provider.publish();
    await setup.provider.publish();
    expect(setup.sendChange).toHaveBeenCalledTimes(2);
  });

  it("sends a page back from the back-forward cache the session it missed", async () => {
    const setup = await start();
    const documentId = crypto.randomUUID();
    const page = openPort(setup.provider, setup.events, {}, { documentId });
    await page.request({ method: "getSession" });
    page.close();

    await setup.connections.grant("futurenet", ORIGIN, [
      setup.accounts.list()[0]!.address,
    ]);
    setup.sendChange.mockResolvedValueOnce(false); // The cached page cannot answer.
    await setup.provider.publish();
    setup.sendChange.mockClear();

    openPort(setup.provider, setup.events, {}, { documentId, restored: true });
    await vi.waitFor(() => expect(setup.sendChange).toHaveBeenCalledOnce());
    expect(setup.sendChange.mock.calls[0]![1].session.accounts).toHaveLength(1);
  });

  it("does not open an approval for a page that closed before its request ran", async () => {
    const store = createStore();
    const settings = createSettings(store);
    const session = createSession({ store, settings });
    const accounts = createAccounts({ store, session, iterations: 1_000 });
    const networks = createNetworks({
      store,
      session,
      connect: async () => ({
        client: {} as CoreThruputClient,
        networkHash: HASH,
        faucet: true,
        refresh: async () => {},
      }),
    });
    const connections = createConnections({ store });
    const openWindow = vi.fn(async () => 1);
    const approvals = createApprovals({
      openWindow,
      closeWindow: async () => {},
    });
    let load!: () => void;
    const loaded = new Promise<void>((resolve) => (load = resolve));
    const provider = createProvider({
      store,
      session,
      accounts,
      networks,
      connections,
      approvals,
      signatures: createSignedApprovals({ store }),
      previews: createPreviews({ networks, accounts }),
      transactions: createTransactions({ store, networks, schedule: () => {} }),
      ready: () => loaded,
      sendChange: async () => true,
    });
    await store.load();

    const page = openPort(provider, []);
    page.send({
      type: "request",
      id: crypto.randomUUID(),
      request: { method: "connect" },
    });
    page.close();
    load();
    await vi.waitFor(() => expect(page.replies).toHaveLength(1));
    expect(page.replies[0]!.error).toMatchObject({ code: 4900 });
    expect(openWindow).not.toHaveBeenCalled();
  });
});

/** The signer of a derived account, from the test phrase. */
function signerFor(index: number) {
  return Ed25519Signer.fromSeed(deriveSeed(PHRASE, index));
}

/** An unsigned DefaultWallet transaction from a derived account, as hex. */
function unsignedTransaction(
  index: number,
  computeLimit = 1_000_000n,
  expiry = 100n,
) {
  const account = createPubkeyAccount({ signer: signerFor(index), nonce: 0n });
  const transfer = ERC20.v0_1.transfer.call({
    address: NATIVE_TOKEN_ADDRESS,
    gasLimit: gasAmount(500_000n),
    args: { receiver: account.address, amount: 1n },
  });
  const transaction = createTransaction({
    invocation: defaultWalletAdapter.createRootInvocation(account.address, {
      invocation: transfer.invocation,
      gasLimit: gasAmount(computeLimit),
    }),
    uniquifier: {
      block_expiry_height: blockHeight(expiry),
      nonce: BigInt(Math.floor(Math.random() * 1e9)),
    },
    contracts_to_deploy: [],
    auth_claim: account.authClaim,
  });
  return toHex0x(serializeTransaction(transaction));
}

describe("signing", () => {
  /** A site connected to both accounts, with a page open. */
  async function connected() {
    const setup = await start();
    const accounts = setup.accounts.list();
    await setup.connections.grant(
      "futurenet",
      ORIGIN,
      accounts.map((account) => account.address),
    );
    const page = openPort(setup.provider, setup.events);
    return { ...setup, page, list: accounts };
  }

  type Connected = Awaited<ReturnType<typeof connected>>;

  /** Ask to sign, and wait for the approval window. */
  async function askToSign(
    setup: Connected,
    transaction = unsignedTransaction(0),
    account = setup.list[0]!.address,
  ) {
    const opened = setup.opened.length;
    const reply = setup.page.request({
      method: "signTransaction",
      params: { account, networkHash: HASH, transaction },
    });
    await vi.waitFor(() => expect(setup.opened).toHaveLength(opened + 1));
    return { reply, id: setup.opened.at(-1)! };
  }

  it.each([
    [
      "an expiry too far away",
      10n + MAX_EXPIRY_BLOCKS + 1n,
      "within 1800 blocks",
    ],
    ["an expired transaction", 10n, "has expired"],
  ])("refuses %s before it opens a window", async (_name, expiry, message) => {
    const setup = await connected();
    const { error } = await setup.page.request({
      method: "signTransaction",
      params: {
        account: setup.list[0]!.address,
        networkHash: HASH,
        transaction: unsignedTransaction(0, 1_000_000n, expiry),
      },
    });
    expect(error).toMatchObject({ code: -32602 });
    expect(error!.message).toContain(message);
    expect(setup.opened).toEqual([]);
  });

  it("signs nothing when the transaction expires while the user reviews it", async () => {
    const setup = await connected();
    const { reply, id } = await askToSign(setup);
    setup.rpc.getChainTip.mockResolvedValue({
      blockHeight: 100n,
      blockHash: new Uint8Array(32),
    });
    setup.approvals.approve(id, []);
    const { result, error } = await reply;
    expect(result).toBeUndefined();
    expect(error!.message).toContain("expired while it waited");
  });

  it("refuses when it cannot read the chain tip", async () => {
    const setup = await connected();
    setup.rpc.getChainTip.mockRejectedValue(new Error("offline"));
    const { error } = await setup.page.request({
      method: "signTransaction",
      params: {
        account: setup.list[0]!.address,
        networkHash: HASH,
        transaction: unsignedTransaction(0),
      },
    });
    expect(error).toMatchObject({ code: -32603 });
    expect(setup.opened).toEqual([]);
  });

  it("refuses an account whose root does not run the native DefaultWallet", async () => {
    const setup = await connected();
    // A network that configures another default wallet for accounts.
    actions.getEffectiveContractSpec.mockResolvedValue(NOT_DEPLOYED);
    const { error } = await setup.page.request({
      method: "signTransaction",
      params: {
        account: setup.list[0]!.address,
        networkHash: HASH,
        transaction: unsignedTransaction(0),
      },
    });
    expect(error!.message).toContain("could not read this transaction");
    expect(setup.opened).toEqual([]);
  });

  it("refuses a transaction, calls, grants, arguments or text that the preview cannot show", async () => {
    const setup = await connected();
    const summarize = setup.previews.summarize.bind(setup.previews);
    for (const hidden of [
      { omitted: 1 },
      { omittedGrants: 1 },
      { incompleteCalls: 1 },
      { truncated: true },
      { action: "unknown" as const, calls: [] },
    ]) {
      vi.spyOn(setup.previews, "summarize").mockImplementationOnce(
        async (...args) => {
          const summary = await summarize(...args);
          return { ...summary, preview: { ...summary.preview, ...hidden } };
        },
      );
      const { error } = await setup.page.request({
        method: "signTransaction",
        params: {
          account: setup.list[0]!.address,
          networkHash: HASH,
          transaction: unsignedTransaction(0),
        },
      });
      expect(error!.code).toBeLessThan(-32000);
    }
    expect(setup.opened).toEqual([]);
  });

  /** Ask to sign, approve, and return the result. */
  async function signed(
    setup: Connected,
    transaction = unsignedTransaction(0),
  ) {
    const { reply, id } = await askToSign(setup, transaction);
    setup.approvals.approve(id, []);
    const { result, error } = await reply;
    expect(error).toBeUndefined();
    return result as SignTransactionResult;
  }

  const submit = (
    setup: Connected,
    signedTransaction: string,
    page = setup.page,
  ) =>
    page.request({
      method: "submitTransaction",
      params: {
        account: setup.list[0]!.address,
        networkHash: HASH,
        signedTransaction,
      },
    });

  const wire = (setup: Connected, index = 0) => ({
    address: setup.list[index]!.address,
    publicKey: setup.list[index]!.publicKey,
    nonce: "0",
  });

  it("shows the transaction, and returns a signature that apps can verify", async () => {
    const setup = await connected();
    const transaction = unsignedTransaction(0);
    const { reply, id } = await askToSign(setup, transaction);
    const view = setup.approvals.view(id);
    expect(view).toMatchObject({
      kind: "sign",
      origin: ORIGIN,
      networkId: "futurenet",
      account: setup.list[0]!.address,
      transaction: {
        computeLimit: "1000000",
        freeBalance: "10000000",
        expiryHeight: "100",
        blocksLeft: "90",
      },
    });
    setup.approvals.approve(id, []);
    const { result } = await reply;
    const verified = await verifySignTransactionResult(
      result,
      transaction,
      wire(setup),
      HASH,
    );
    // The window showed the hash of the transaction that the wallet signed.
    expect(view.kind === "sign" && view.transaction.hash).toBe(verified.hash);
    // Signing never broadcasts.
    expect(setup.rpc.sendTransaction).not.toHaveBeenCalled();
  });

  it("signs batches with the same flow", async () => {
    const setup = await connected();
    const account = createPubkeyAccount({ signer: signerFor(0), nonce: 0n });
    const calls = Array.from(
      { length: 16 },
      () =>
        ERC20.v0_1.transfer.call({
          address: NATIVE_TOKEN_ADDRESS,
          gasLimit: gasAmount(100_000n),
          args: { receiver: account.address, amount: 1n },
        }).invocation,
    );
    const transaction = toHex0x(
      serializeTransaction(
        createTransaction({
          invocation: defaultWalletAdapter.createBatchRootInvocation!(
            account.address,
            { invocations: calls, gasLimit: gasAmount(2_000_000n) },
          ),
          uniquifier: { block_expiry_height: blockHeight(100n), nonce: 1n },
          contracts_to_deploy: [],
          auth_claim: account.authClaim,
        }),
      ),
    );
    const result = await signed(setup, transaction);
    await expect(
      verifySignTransactionResult(result, transaction, wire(setup), HASH),
    ).resolves.toBeDefined();
  });

  it("broadcasts approved bytes once, and refuses a second submission", async () => {
    const setup = await connected();
    const result = await signed(setup);

    const first = await submit(setup, result.signedTransaction);
    expect(first.result).toEqual({ hash: result.hash });
    expect(setup.rpc.sendTransaction).toHaveBeenCalledOnce();

    const second = await submit(setup, result.signedTransaction);
    expect(second.error).toMatchObject({ code: 4100 });
    expect(setup.rpc.sendTransaction).toHaveBeenCalledOnce();
  });

  it("saves a record before it broadcasts", async () => {
    const setup = await connected();
    const result = await signed(setup);
    let saved: unknown[] = [];
    setup.rpc.sendTransaction.mockImplementationOnce(async (request) => {
      saved = setup.transactions.list("futurenet");
      return fakeClient().sendTransaction(request);
    });
    await submit(setup, result.signedTransaction);
    expect(saved).toEqual([
      expect.objectContaining({
        hash: result.hash,
        state: "pending",
        origin: ORIGIN,
        // The fake node serves no specs, so the preview cannot read it.
        summary: "Send 0.0000001 native tokens",
      }),
    ]);
  });

  function lockDuringSave(setup: Connected) {
    // The store uses the Promise overload of chrome.storage.set.
    const local: { set(items: Record<string, unknown>): Promise<void> } =
      fakeBrowser.storage.local;
    const write = local.set.bind(local);
    vi.spyOn(local, "set").mockImplementationOnce((items) => {
      expect(items).toHaveProperty("transactions");
      // Lock takes effect immediately. Its storage write queues behind this one.
      void setup.session.lock();
      return write(items);
    });
  }

  it("keeps an earlier submission's record when a later one of the same bytes is cancelled", async () => {
    const setup = await connected();
    const result = await signed(setup);
    // An earlier submission of these bytes already saved and sent them.
    await setup.transactions.add({
      networkId: "futurenet",
      networkHash: HASH,
      account: setup.list[0]!.address,
      origin: ORIGIN,
      summary: "Transaction",
      signedTransaction: result.signedTransaction,
    });
    lockDuringSave(setup);
    expect((await submit(setup, result.signedTransaction)).error).toMatchObject(
      {
        code: 4100,
      },
    );
    expect(setup.transactions.list("futurenet")).toHaveLength(1);
  });

  it("keeps the approval when the wallet has no room for another record", async () => {
    const setup = await connected();
    const result = await signed(setup);
    const room = vi
      .spyOn(setup.transactions, "assertRoom")
      .mockImplementationOnce(() => {
        throw new Error("Too many transactions wait");
      });
    expect((await submit(setup, result.signedTransaction)).error).toMatchObject(
      {
        code: -32002,
      },
    );
    room.mockRestore();
    expect((await submit(setup, result.signedTransaction)).result).toEqual({
      hash: result.hash,
    });
  });

  it("removes the record and sends nothing when the wallet locks while it saves", async () => {
    const setup = await connected();
    const result = await signed(setup);
    lockDuringSave(setup);
    expect((await submit(setup, result.signedTransaction)).error).toMatchObject(
      {
        code: 4100,
      },
    );
    expect(setup.rpc.sendTransaction).not.toHaveBeenCalled();
    expect(setup.transactions.list("futurenet")).toEqual([]);
  });

  it("lets only one of two concurrent submissions through", async () => {
    const setup = await connected();
    const result = await signed(setup);
    const replies = await Promise.all([
      submit(setup, result.signedTransaction),
      submit(setup, result.signedTransaction),
    ]);
    expect(replies.filter((reply) => reply.error)).toHaveLength(1);
    expect(setup.rpc.sendTransaction).toHaveBeenCalledOnce();
  });

  it("refuses signed bytes that the user did not approve", async () => {
    const setup = await connected();
    await signed(setup);
    // Valid bytes with a valid signature, but not the approved transaction.
    const other = await signTransaction(
      deserializeTransaction(fromHex0x(unsignedTransaction(0))),
      [{ signer: signerFor(0), publicKeyId: 0n }],
      networkHash(hashFromBase58(HASH)),
    );
    const reply = await submit(
      setup,
      toHex0x(serializeSignedTransaction(other)),
    );
    expect(reply.error).toMatchObject({ code: 4100 });
    expect(setup.rpc.sendTransaction).not.toHaveBeenCalled();
  });

  it("refuses another site's approval", async () => {
    const setup = await connected();
    const result = await signed(setup);
    const otherOrigin = "https://other.example";
    await setup.connections.grant("futurenet", otherOrigin, [
      setup.list[0]!.address,
    ]);
    const other = openPort(setup.provider, setup.events, {
      url: `${otherOrigin}/`,
      origin: otherOrigin,
    });
    const reply = await submit(setup, result.signedTransaction, other);
    expect(reply.error).toMatchObject({ code: 4100 });
    // The approval still works for the site that got it.
    expect((await submit(setup, result.signedTransaction)).result).toEqual({
      hash: result.hash,
    });
  });

  it("refuses a transaction for another account, or an account the site cannot use", async () => {
    const setup = await connected();
    const mismatch = await setup.page.request({
      method: "signTransaction",
      params: {
        account: setup.list[0]!.address,
        networkHash: HASH,
        transaction: unsignedTransaction(1),
      },
    });
    expect(mismatch.error).toMatchObject({ code: 4100 });

    await setup.connections.grant("futurenet", ORIGIN, [
      setup.list[0]!.address,
    ]);
    const notConnected = await setup.page.request({
      method: "signTransaction",
      params: {
        account: setup.list[1]!.address,
        networkHash: HASH,
        transaction: unsignedTransaction(1),
      },
    });
    expect(notConnected.error).toMatchObject({ code: 4100 });
    expect(setup.opened).toHaveLength(0);
  });

  it("refuses a request for another network", async () => {
    const setup = await connected();
    const reply = await setup.page.request({
      method: "signTransaction",
      params: {
        account: setup.list[0]!.address,
        networkHash: "11111111111111111111111111111111",
        transaction: unsignedTransaction(0),
      },
    });
    expect(reply.error).toMatchObject({ code: 4901 });
  });

  it("returns 4001 when the user rejects, and signs nothing", async () => {
    const setup = await connected();
    const { reply, id } = await askToSign(setup);
    setup.approvals.reject(id);
    expect((await reply).error).toMatchObject({ code: 4001 });
  });

  it("shows an unknown balance when the balance read fails", async () => {
    const setup = await connected();
    setup.rpc.getBalance.mockRejectedValueOnce(new Error("offline"));
    const { reply, id } = await askToSign(setup);
    expect(setup.approvals.view(id)).toMatchObject({
      transaction: { freeBalance: null },
    });
    setup.approvals.reject(id);
    await reply;
  });

  it.each([
    ["the page closes", (setup: Connected) => setup.page.close(), 4900],
    ["the wallet locks", (setup: Connected) => setup.session.lock(), 4100],
  ])(
    "opens no window when %s during the balance read",
    async (_, change, code) => {
      const setup = await connected();
      let answer!: (value: { rawBalance: bigint }) => void;
      setup.rpc.getBalance.mockImplementationOnce(
        () => new Promise((resolve) => (answer = resolve)),
      );
      const reply = setup.page.request({
        method: "signTransaction",
        params: {
          account: setup.list[0]!.address,
          networkHash: HASH,
          transaction: unsignedTransaction(0),
        },
      });
      await vi.waitFor(() => expect(setup.rpc.getBalance).toHaveBeenCalled());
      await change(setup);
      answer({ rawBalance: 0n });
      expect((await reply).error).toMatchObject({ code });
      expect(setup.opened).toHaveLength(0);
    },
  );

  it("builds one preview at a time for each site", async () => {
    const setup = await connected();
    let answer!: (value: { rawBalance: bigint }) => void;
    setup.rpc.getBalance.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve)),
    );
    const params = {
      account: setup.list[0]!.address,
      networkHash: HASH,
      transaction: unsignedTransaction(0),
    };
    const first = setup.page.request({ method: "signTransaction", params });
    await vi.waitFor(() => expect(setup.rpc.getBalance).toHaveBeenCalled());
    const second = await setup.page.request({
      method: "signTransaction",
      params,
    });
    expect(second.error).toMatchObject({ code: -32002 });
    expect(setup.rpc.getBalance).toHaveBeenCalledOnce();
    answer({ rawBalance: 0n });
    await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
    setup.approvals.reject(setup.opened[0]!);
    await first;
  });

  it("does not broadcast when the wallet locks while it takes the approval", async () => {
    const setup = await connected();
    const result = await signed(setup);
    const take = setup.signatures.take;
    vi.spyOn(setup.signatures, "take").mockImplementation(async (...args) => {
      const approval = await take(...args);
      await setup.session.lock();
      return approval;
    });
    const reply = await submit(setup, result.signedTransaction);
    expect(reply.error).toMatchObject({ code: 4100 });
    expect(setup.rpc.sendTransaction).not.toHaveBeenCalled();
  });

  it.each([
    ["the wallet locks", (setup: Connected) => setup.session.lock()],
    [
      "the site disconnects",
      (setup: Connected) => setup.connections.revoke(ORIGIN),
    ],
  ])(
    "returns no signature, and keeps no approval, when %s while the wallet signs",
    async (_, change) => {
      const setup = await connected();
      const seedFor = setup.accounts.seedFor;
      vi.spyOn(setup.accounts, "seedFor").mockImplementation(async (id) => {
        const seed = await seedFor(id);
        await change(setup);
        return seed;
      });
      const { reply, id } = await askToSign(setup);
      setup.approvals.approve(id, []);
      expect((await reply).error).toMatchObject({ code: 4100 });
      const stored = await fakeBrowser.storage.session.get("approvals");
      expect(stored.approvals ?? []).toEqual([]);
    },
  );

  it("fails when the session changes while the window is open", async () => {
    const setup = await connected();
    const { reply, id } = await askToSign(setup);
    // A network change starts a new epoch, as a lock does.
    setup.session.advanceEpoch();
    setup.approvals.approve(id, []);
    expect((await reply).error).toMatchObject({ code: 4100 });
  });

  it("rejects when the page closes or navigates", async () => {
    const setup = await connected();
    const { reply } = await askToSign(setup);
    setup.page.close();
    expect((await reply).error).toMatchObject({ code: 4001 });
  });

  it("shows an unknown balance when the balance read is slow", async () => {
    const setup = await connected();
    setup.rpc.getBalance.mockImplementationOnce(() => new Promise(() => {}));
    const { reply, id } = await askToSign(setup);
    expect(setup.approvals.view(id)).toMatchObject({
      transaction: { freeBalance: null },
    });
    setup.approvals.reject(id);
    await reply;
  });

  it("does not broadcast when the page closes while it takes the approval", async () => {
    const setup = await connected();
    const result = await signed(setup);
    const take = setup.signatures.take;
    vi.spyOn(setup.signatures, "take").mockImplementation(async (...args) => {
      const approval = await take(...args);
      setup.page.close();
      return approval;
    });
    const reply = await submit(setup, result.signedTransaction);
    expect(reply.error).toMatchObject({ code: 4900 });
    expect(setup.rpc.sendTransaction).not.toHaveBeenCalled();
  });

  it("retires unused signatures after a lock", async () => {
    const setup = await connected();
    const result = await signed(setup);
    await setup.session.lock();
    await setup.provider.publish();
    await setup.accounts.unlock("correct horse");
    expect((await submit(setup, result.signedTransaction)).error).toMatchObject(
      { code: 4100 },
    );
  });

  it("ends a waiting request and retires signatures when the account leaves the site", async () => {
    const setup = await connected();
    const result = await signed(setup);
    const { reply } = await askToSign(setup);

    await setup.accounts.setHidden(setup.list[0]!.id, true);
    await setup.provider.publish();
    expect((await reply).error).toMatchObject({ code: 4001 });

    await setup.accounts.setHidden(setup.list[0]!.id, false);
    await setup.provider.publish();
    expect((await submit(setup, result.signedTransaction)).error).toMatchObject(
      { code: 4100 },
    );
  });

  it("ends a waiting request and retires signatures when the site's session changes, though it keeps the account", async () => {
    const setup = await connected();
    const result = await signed(setup);
    const { reply } = await askToSign(setup);

    // The site gains a second account: it can still use the first one.
    await setup.accounts.addAccount("Second");
    await setup.connections.grant(
      "futurenet",
      ORIGIN,
      setup.accounts.list().map((account) => account.address),
    );
    await setup.provider.publish();
    expect((await reply).error).toMatchObject({ code: 4001 });
    expect((await submit(setup, result.signedTransaction)).error).toMatchObject(
      { code: 4100 },
    );
  });

  it("retires signatures when a change is undone while a slow tab holds the change events", async () => {
    const setup = await connected();
    await setup.accounts.addAccount("Second");
    const result = await signed(setup);
    // Another site's page never answers a change event, so a publication
    // waits out its timeout before the next one runs.
    openPort(setup.provider, setup.events, {
      url: "https://other.example/page",
      origin: "https://other.example",
      tab: { id: 8 } as Browser.tabs.Tab,
    });
    setup.sendChange.mockImplementation(async (tabId) =>
      tabId === 8 ? new Promise<boolean>(() => {}) : true,
    );
    await vi.waitFor(() =>
      expect(
        fakeBrowser.storage.session
          .get("documents")
          .then(
            ({ documents }) => (documents as unknown[] | undefined)?.length,
          ),
      ).resolves.toBe(2),
    );
    const slow = setup.provider.publish();

    // The account leaves the site and comes back while that one waits.
    await setup.accounts.setHidden(setup.list[0]!.id, true);
    const hidden = setup.provider.publish();
    await setup.accounts.setHidden(setup.list[0]!.id, false);
    const shown = setup.provider.publish();
    expect((await submit(setup, result.signedTransaction)).error).toMatchObject(
      { code: 4100 },
    );
    await Promise.all([slow, hidden, shown]);
  });

  it("retires signatures when the site disconnects", async () => {
    const setup = await connected();
    const result = await signed(setup);
    await setup.page.request({ method: "disconnect" });
    await setup.connections.grant("futurenet", ORIGIN, [
      setup.list[0]!.address,
    ]);
    expect((await submit(setup, result.signedTransaction)).error).toMatchObject(
      { code: 4100 },
    );
  });

  it("reports a failure that may have reached the network, and uses its approval anyway", async () => {
    const setup = await connected();
    const result = await signed(setup);
    setup.rpc.sendTransaction.mockRejectedValueOnce(
      new Error("socket hang up"),
    );
    const failed = await submit(setup, result.signedTransaction);
    expect(failed.error).toMatchObject({
      code: -32603,
      message: expect.stringContaining("Check the transaction hash"),
    });
    // The bytes may be on the network, so the wallet keeps tracking them.
    expect(setup.transactions.list("futurenet")[0]).toMatchObject({
      state: "pending",
    });
    expect((await submit(setup, result.signedTransaction)).error).toMatchObject(
      { code: 4100 },
    );
  });

  it("reports a refused transaction, and uses its approval anyway", async () => {
    const setup = await connected();
    const result = await signed(setup);
    setup.rpc.sendTransaction.mockRejectedValueOnce(nodeRejected());
    const failed = await submit(setup, result.signedTransaction);
    expect(failed.error).toMatchObject({
      code: -32603,
      message: expect.stringContaining("refused"),
    });
    // The site holds the bytes and may send them, so the wallet keeps
    // tracking them.
    expect(setup.transactions.list("futurenet")[0]).toMatchObject({
      state: "pending",
      note: expect.stringContaining("refused"),
    });
    expect((await submit(setup, result.signedTransaction)).error).toMatchObject(
      { code: 4100 },
    );
  });

  describe("operations", () => {
    const permit = {
      case: "Permit",
      value: [{ token: NATIVE_TOKEN_ADDRESS, spender: VERIFIER, amount: 5n }],
    };
    const params = (
      setup: Connected,
      overrides: Record<string, string> = {},
    ) => ({
      account: setup.list[0]!.address,
      networkHash: HASH,
      verifyingContract: toBase58(VERIFIER),
      blockExpiryHeight: "110",
      nonce: "7",
      body: toHex0x(permits.encodeBody(permit)),
      ...overrides,
    });
    const ask = (setup: Connected, overrides?: Record<string, string>) =>
      setup.page.request({
        method: "signOperation",
        params: params(setup, overrides),
      });

    it("shows a request typed from the chain, and signs its preimage", async () => {
      const setup = await connected();
      const reply = ask(setup);
      await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
      const id = setup.opened[0]!;
      expect(setup.approvals.view(id)).toMatchObject({
        kind: "operation",
        origin: ORIGIN,
        account: setup.list[0]!.address,
        operation: {
          verifyingContract: toBase58(VERIFIER),
          contractName: null,
          requestType: "WalletRequest",
          request: `Permit({ token: ${toBase58(NATIVE_TOKEN_ADDRESS)} (Native token), spender: ${toBase58(VERIFIER)}, amount: 5 })`,
          expiryHeight: "110",
          blocksLeft: "100",
          nonce: "7",
        },
      });
      setup.approvals.approve(id, []);
      const { result, error } = await reply;
      expect(error).toBeUndefined();
      const preimage = permits.preimage({
        network: networkHash(hashFromBase58(HASH)),
        verifyingContract: VERIFIER,
        blockExpiryHeight: 110n,
        nonce: 7n,
        body: permit,
      });
      const account = setup.list[0]!;
      await expect(
        verifySignOperationResult(result, preimage, {
          address: account.address,
          publicKey: account.publicKey,
          nonce: "0",
        }),
      ).resolves.toBeDefined();
    });

    it.each([
      [
        "a contract without a readable spec",
        { verifyingContract: toBase58(NATIVE_TOKEN_ADDRESS) },
        "schema 3",
      ],
      [
        "a body with bytes after the request",
        { body: `${toHex0x(permits.encodeBody(permit))}00` },
        "not one canonical",
      ],
      ["an expired operation", { blockExpiryHeight: "10" }, "has expired"],
      [
        "an expiry too far ahead",
        { blockExpiryHeight: String(10n + MAX_EXPIRY_BLOCKS + 1n) },
        "within 1800 blocks",
      ],
    ])(
      "refuses %s before it opens a window",
      async (_name, overrides, message) => {
        const setup = await connected();
        const { error } = await ask(setup, overrides);
        expect(error).toMatchObject({ code: -32602 });
        expect(error!.message).toContain(message);
        expect(setup.opened).toEqual([]);
      },
    );

    it("refuses an account that the site does not see", async () => {
      const setup = await connected();
      await setup.connections.grant("futurenet", ORIGIN, [
        setup.list[1]!.address,
      ]);
      const { error } = await ask(setup);
      expect(error).toMatchObject({ code: 4100 });
      expect(setup.opened).toEqual([]);
    });

    it("signs nothing when the operation expires while the user reviews it", async () => {
      const setup = await connected();
      const reply = ask(setup);
      await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
      setup.rpc.getChainTip.mockResolvedValue({
        blockHeight: 110n,
        blockHash: new Uint8Array(32),
      });
      setup.approvals.approve(setup.opened[0]!, []);
      const { result, error } = await reply;
      expect(result).toBeUndefined();
      expect(error!.message).toContain("expired while it waited");
    });

    it("refuses a request that it cannot show in full", async () => {
      const setup = await connected();
      describeOperation.mockImplementationOnce(async (client, request) => ({
        ...(await describeFixture(client, request)),
        // More entries than the preview's budget can show.
        request: {
          case: "Permit",
          value: Array(200_000).fill(permit.value[0]),
        },
      }));
      const { error } = await ask(setup);
      expect(error).toMatchObject({ code: -32602 });
      expect(error!.message).toContain("cannot show this request in full");
      expect(setup.opened).toEqual([]);
    });

    it("refuses a request for another network", async () => {
      const setup = await connected();
      const { error } = await ask(setup, {
        networkHash: "11111111111111111111111111111111",
      });
      expect(error).toMatchObject({ code: 4901 });
      expect(setup.opened).toEqual([]);
    });

    it("says only that the network failed when the spec read fails", async () => {
      const setup = await connected();
      describeOperation.mockRejectedValueOnce(
        new Error("fetch failed: https://user:secret@rpc.example"),
      );
      const { error } = await ask(setup);
      expect(error).toEqual({
        code: 4900,
        message: "The wallet could not reach the network",
      });
    });

    it("refuses a contract whose spec does not verify, and keeps the site's client usable", async () => {
      const setup = await connected();
      describeOperation.mockRejectedValueOnce(
        new ThruputError("contractVerificationFailed", "bad artifact", {
          context: {},
        } as never),
      );
      const { error } = await ask(setup);
      // Not 4900, which would tell the site's client the wallet is gone.
      expect(error).toEqual({
        code: -32602,
        message: "The verifying contract's spec does not match its code",
      });
      expect(setup.opened).toEqual([]);
    });

    it("reports an answer from the node that it cannot read as its own failure", async () => {
      const setup = await connected();
      describeOperation.mockRejectedValueOnce(
        new ThruputError("rpcValueUnsupported", "unknown selection", {
          context: {},
        } as never),
      );
      const { error } = await ask(setup);
      expect(error).toMatchObject({ code: -32603 });
      expect(setup.opened).toEqual([]);
    });

    it("refuses a request type whose name is too long to show", async () => {
      const setup = await connected();
      // A type with many arguments: each name is short, the whole is not.
      const id =
        permits.type.v === ContractTypeKind.Named
          ? permits.type.named.name
          : null;
      describeOperation.mockImplementationOnce(async (client, request) => ({
        ...(await describeFixture(client, request)),
        type: {
          v: ContractTypeKind.Named,
          named: {
            name: id!,
            // About 2,000 characters, over the 1,024 that a name can use.
            args: Array(400).fill({ v: ContractTypeKind.U64 }),
          },
        },
      }));
      const { error } = await ask(setup);
      expect(error).toMatchObject({ code: -32602 });
      expect(error!.message).toContain("cannot show this request in full");
      expect(setup.opened).toEqual([]);
    });

    it("refuses when it cannot read the chain tip", async () => {
      const setup = await connected();
      setup.rpc.getChainTip.mockRejectedValue(new Error("offline"));
      const { error } = await ask(setup);
      expect(error).toMatchObject({ code: -32603 });
      expect(setup.opened).toEqual([]);
    });

    it("ends the request when the site's session changes", async () => {
      const setup = await connected();
      const reply = ask(setup);
      await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
      await setup.accounts.setHidden(setup.list[0]!.id, true);
      await setup.provider.publish();
      expect((await reply).error).toMatchObject({ code: 4001 });
    });

    it("ends the request when the page closes", async () => {
      const setup = await connected();
      const reply = ask(setup);
      await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
      setup.page.close();
      expect((await reply).error).toMatchObject({ code: 4001 });
    });

    it("signs nothing when the session changes while the window is open", async () => {
      const setup = await connected();
      const reply = ask(setup);
      await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
      // A lock or a network change starts a new epoch.
      setup.session.advanceEpoch();
      setup.approvals.approve(setup.opened[0]!, []);
      const { result, error } = await reply;
      expect(result).toBeUndefined();
      expect(error).toMatchObject({ code: 4100 });
    });
  });
});

describe("provider limits", () => {
  it("limits the requests that wait on one port", async () => {
    let release!: () => void;
    const loaded = new Promise<void>((resolve) => (release = resolve));
    const setup = await start({ ready: () => loaded });
    const page = openPort(setup.provider, setup.events);
    for (let i = 0; i < MAX_PENDING_REQUESTS + 1; i++)
      page.send({
        type: "request",
        id: crypto.randomUUID(),
        request: { method: "getSession" },
      });
    await vi.waitFor(() => expect(page.replies).toHaveLength(1));
    expect(page.replies[0]!.error).toMatchObject({ code: -32002 });
    release();
    await vi.waitFor(() =>
      expect(page.replies).toHaveLength(MAX_PENDING_REQUESTS + 1),
    );
  });

  it("keeps one document per tab, so a reload loop pushes out no other site", async () => {
    const setup = await start();
    const older = crypto.randomUUID();
    const newer = crypto.randomUUID();
    const first = openPort(
      setup.provider,
      setup.events,
      {},
      { documentId: older },
    );
    const connecting = first.request({ method: "connect" });
    await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
    setup.approvals.approve(setup.opened[0]!, [setup.accounts.list()[0]!.id]);
    await connecting;
    const second = openPort(
      setup.provider,
      setup.events,
      {},
      { documentId: newer },
    );
    await second.request({ method: "getSession" });
    setup.sendChange.mockClear();
    await setup.session.lock();
    await setup.provider.publish();
    const sentTo = setup.sendChange.mock.calls.map(
      ([, message]) => message.documentId,
    );
    expect(sentTo).toContain(newer);
    expect(sentTo).not.toContain(older);
  });
});

describe("provider, on any port message", () => {
  it("ignores malformed port messages, and keeps serving the page", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    fc.assert(
      fc.property(fc.anything(), (message) => {
        page.send(message as PortRequest);
      }),
      { numRuns: 500 },
    );
    expect(setup.opened).toEqual([]);
    const { result } = await page.request({ method: "getSession" });
    expect(result).toMatchObject({ accounts: [] });
  });

  it("answers any request with a result or an error, and opens no approval", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    const request = fc.record(
      {
        // Not connect: a valid connect rightly waits for the user.
        method: fc.oneof(
          fc.constantFrom(
            "getSession",
            "disconnect",
            "signTransaction",
            "submitTransaction",
            "__proto__",
          ),
          fc.string(),
        ),
        params: fc.anything(),
      },
      { requiredKeys: ["method"] },
    );
    await fc.assert(
      fc.asyncProperty(fc.oneof(fc.anything(), request), async (value) => {
        const reply = await page.request(value);
        expect("result" in reply || "error" in reply).toBe(true);
        if (reply.error) expect(typeof reply.error.code).toBe("number");
      }),
      { numRuns: 100 },
    );
    expect(setup.opened).toEqual([]);
  }, 60_000);
});
