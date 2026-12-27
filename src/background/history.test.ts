import {
  addressFromBase58,
  hashFromBase58,
  toBase58,
  type CoreThruputClient,
} from "@thruputchain/client";
import { CxsWriter, NATIVE_TOKEN_ADDRESS } from "@thruputchain/protocol";
import {
  thruput_erc20_if,
  thruput_token_if,
} from "@thruputchain/client/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionPreview } from "@/shared/messages";
import { createHistory } from "./history";
import type { NetworksModule } from "./networks";
import type { PreviewsModule } from "./previews";
import type { TokensModule } from "./tokens";
import { historyUnavailable } from "./fixtures/sdk-errors";

const actions = vi.hoisted(() => ({
  getContractEvents: vi.fn(),
  readTransactionInput: vi.fn(),
}));
vi.mock("@thruputchain/client/actions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...actions,
}));

const ACCOUNT = "BHfqrDnWrT259PjciruPMzWQuHRS8c5ebK34PqpAtLig";
const SENDER = "8SWGT4cBqcADCAbjYfV1GLP6EyMEYhevqHax1pyjE1e8";
const TOKEN = "DFizVugYrvktaiKivvCx2P1ApArLuyYmH6vN3HN7FcNT";
const NATIVE = toBase58(NATIVE_TOKEN_ADDRESS);
const hash = (n: number) => toBase58(new Uint8Array(32).fill(n));

const preview: TransactionPreview = {
  action: "execute",
  calls: [
    {
      contract: "Z",
      contractName: null,
      source: "spec",
      method: "Counter.increment",
      arguments: [],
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
};

/** Events by token address, as pages. */
let events: Map<string, { events: unknown[]; nextCursor: string | null }>;
const client = {
  getTransactionsByRootAddress: vi.fn(),
  getTransactionReceipt: vi.fn(),
};

beforeEach(() => {
  events = new Map();
  client.getTransactionsByRootAddress.mockReset().mockResolvedValue({
    transactions: [
      { transactionHash: hashFromBase58(hash(1)), blockHeight: 30n },
      { transactionHash: hashFromBase58(hash(2)), blockHeight: 10n },
    ],
    nextCursor: "tx-2",
    oldestIndexedBlockHeight: 1n,
    latestIndexedBlockHeight: 40n,
  });
  client.getTransactionReceipt
    .mockReset()
    .mockImplementation(async ({ transactionHash }) =>
      toBase58(transactionHash) === hash(1)
        ? {
            transactionHash,
            blockHeight: 30n,
            events: [],
            gasUsed: "1",
            execution: { result: "return", returnData: new Uint8Array() },
          }
        : null,
    );
  actions.readTransactionInput.mockReset().mockResolvedValue({
    status: "available",
    transaction: {},
  });
  actions.getContractEvents
    .mockReset()
    .mockImplementation(async (_client, { addresses: [address] }) => ({
      oldestIndexedBlockHeight: 5n,
      latestIndexedBlockHeight: 40n,
      ...(events.get(toBase58(address)) ?? { events: [], nextCursor: null }),
    }));
});

const NETWORK = { id: "local", networkHash: "hash" };
let selected: { id: string; networkHash: string };

function setup() {
  selected = NETWORK;
  return createHistory({
    networks: {
      connect: async () => ({
        client: client as unknown as CoreThruputClient,
        network: NETWORK,
      }),
      selected: () => selected,
    } as unknown as NetworksModule,
    tokens: {
      list: () => [
        { address: TOKEN, symbol: "tUSDC", name: null, decimals: 6 },
      ],
    } as unknown as TokensModule,
    previews: {
      describe: async () => preview,
    } as unknown as PreviewsModule,
  });
}

const transfer = (n: number, height: bigint, amount: bigint) => ({
  transactionHash: hashFromBase58(hash(n)),
  blockHeight: height,
  sequenceNumber: 0,
  topics: { from: addressFromBase58(SENDER), to: addressFromBase58(ACCOUNT) },
  fields: { amount },
});

describe("history", () => {
  it("warns about malformed transfers without stopping the token cursor", async () => {
    actions.getContractEvents.mockImplementationOnce(async (_, query) => {
      query.onDecodeError();
      return {
        events: [transfer(3, 20n, 1n)],
        nextCursor: "older",
        oldestIndexedBlockHeight: 5n,
      };
    });
    const history = setup();
    const page = await history.page(ACCOUNT, {
      transactions: null,
      tokens: { [NATIVE]: null },
    });
    expect(page.items).toHaveLength(1);
    expect(page).toMatchObject({
      skippedTransfers: true,
      hasMore: true,
      unavailable: [],
    });
    const last = await history.page(ACCOUNT, page.cursors);
    expect(actions.getContractEvents).toHaveBeenLastCalledWith(
      client,
      expect.objectContaining({ cursor: "older" }),
    );
    expect(last.hasMore).toBe(false);
  });

  it("reads sent transactions and incoming transfers", async () => {
    events.set(NATIVE, {
      events: [transfer(3, 20n, 15_000_000n)],
      nextCursor: null,
    });
    events.set(TOKEN, {
      events: [transfer(4, 40n, 1_500_000n)],
      nextCursor: "t-1",
    });
    const page = await setup().page(ACCOUNT);
    // The UI merges and orders pages, so a page has no set order.
    expect(page.items).toHaveLength(4);
    expect(page.items).toEqual(
      expect.arrayContaining([
        {
          source: TOKEN,
          kind: "received",
          hash: hash(4),
          blockHeight: "40",
          sequence: 0,
          amount: "1.5 tUSDC",
          from: SENDER,
        },
        {
          source: "sent",
          kind: "sent",
          hash: hash(1),
          blockHeight: "30",
          summary: "Counter.increment",
          preview,
          outcome: "succeeded",
        },
        expect.objectContaining({
          kind: "received",
          amount: "1.5 native tokens",
        }),
        expect.objectContaining({
          kind: "sent",
          hash: hash(2),
          outcome: "unknown",
        }),
      ]),
    );
    expect(page.cursors).toEqual({
      transactions: "tx-2",
      tokens: { [NATIVE]: null, [TOKEN]: "t-1" },
    });
    expect(page).toMatchObject({
      networkId: "local",
      networkHash: "hash",
      hasMore: true,
      unavailable: [],
      oldestBlock: "5",
    });
  });

  it("continues each source from its cursor, and skips finished ones", async () => {
    await setup().page(ACCOUNT, {
      transactions: "tx-2",
      tokens: { [NATIVE]: null, [TOKEN]: "t-1" },
    });
    expect(client.getTransactionsByRootAddress).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: "tx-2" }),
    );
    expect(actions.getContractEvents).toHaveBeenCalledOnce();
    const { event, addresses, topics } =
      actions.getContractEvents.mock.calls[0]![1];
    const signatures = event.filter({ addresses, topics }).topics.topic0;
    expect(signatures).toEqual([
      thruput_erc20_if.v0_1.events.TransferEvent.signature,
      thruput_token_if.v0_1.events.TransferEvent.signature,
    ]);
    const writer = new CxsWriter();
    writer.writeInt128(42n);
    const data = writer.finish();
    for (const signature of signatures) {
      const topics = [signature, NATIVE_TOKEN_ADDRESS, NATIVE_TOKEN_ADDRESS];
      expect(event.decode({ topics, data }).fields.amount).toBe(42n);
    }
    expect(actions.getContractEvents).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ cursor: "t-1" }),
    );
  });

  it("ends when every source is done", async () => {
    client.getTransactionsByRootAddress.mockResolvedValue({
      transactions: [],
      nextCursor: null,
      oldestIndexedBlockHeight: 1n,
      latestIndexedBlockHeight: 40n,
    });
    const page = await setup().page(ACCOUNT);
    expect(page).toMatchObject({ items: [], hasMore: false });
  });

  it("reports a source that fails, or whose cursor does not move", async () => {
    actions.getContractEvents.mockImplementation(
      async (_client, { addresses: [address] }) => {
        if (toBase58(address) === TOKEN) throw new Error("offline");
        return {
          events: [],
          nextCursor: null,
          oldestIndexedBlockHeight: 1n,
          latestIndexedBlockHeight: 2n,
        };
      },
    );
    client.getTransactionsByRootAddress.mockResolvedValue({
      transactions: [],
      nextCursor: "same",
      oldestIndexedBlockHeight: 1n,
      latestIndexedBlockHeight: 40n,
    });
    const page = await setup().page(ACCOUNT, {
      transactions: "same",
      tokens: {},
    });
    expect(page.unavailable.map((entry) => entry.label).sort()).toEqual([
      "sent transactions",
      "tUSDC",
    ]);
    // A failed source keeps its cursor for a reload, but is not "more".
    expect(page.cursors.transactions).toBe("same");
    expect(page.hasMore).toBe(false);
  });

  it("shows a sent transaction whose input the node does not keep", async () => {
    actions.readTransactionInput.mockResolvedValue({ status: "unavailable" });
    const page = await setup().page(ACCOUNT);
    expect(page.items[0]).toMatchObject({
      kind: "sent",
      summary: "Transaction",
      preview: null,
    });
  });

  it("reads on past empty pages, up to a limit", async () => {
    let reads = 0;
    actions.getContractEvents.mockImplementation(
      async (_client, { addresses: [address] }) => {
        if (toBase58(address) !== NATIVE)
          return { events: [], nextCursor: null, oldestIndexedBlockHeight: 1n };
        reads++;
        return {
          events: reads === 3 ? [transfer(5, 25n, 1n)] : [],
          nextCursor: `n-${reads}`,
          oldestIndexedBlockHeight: 1n,
        };
      },
    );
    const page = await setup().page(ACCOUNT);
    expect(reads).toBe(3);
    expect(page.cursors.tokens[NATIVE]).toBe("n-3");
    expect(page.items.some((item) => item.hash === hash(5))).toBe(true);
  });

  it("ends a source where the node no longer keeps history", async () => {
    client.getTransactionsByRootAddress.mockRejectedValue(
      historyUnavailable("getTransactionsByRootAddress", 7n),
    );
    const page = await setup().page(ACCOUNT, {
      transactions: "tx-2",
      tokens: { [NATIVE]: null, [TOKEN]: null },
    });
    expect(page).toMatchObject({
      cursors: { transactions: null },
      hasMore: false,
      unavailable: [],
      oldestBlock: "7",
    });
  });

  it("fails the sent source when a receipt cannot be read, so it is read again", async () => {
    client.getTransactionReceipt.mockRejectedValue(new Error("offline"));
    const page = await setup().page(ACCOUNT);
    expect(page.unavailable).toEqual([
      { source: "sent", label: "sent transactions" },
    ]);
    expect(page.cursors.transactions).toBeUndefined();
    expect(page.items.some((item) => item.kind === "sent")).toBe(false);
  });

  it("shows a sent transaction that previews cannot describe", async () => {
    const history = createHistory({
      networks: {
        connect: async () => ({
          client: client as unknown as CoreThruputClient,
          network: NETWORK,
        }),
        selected: () => NETWORK,
      } as unknown as NetworksModule,
      tokens: { list: () => [] } as unknown as TokensModule,
      previews: {
        describe: async () => {
          throw new Error("bad spec");
        },
      } as unknown as PreviewsModule,
    });
    const page = await history.page(ACCOUNT);
    expect(page.items[0]).toMatchObject({
      kind: "sent",
      summary: "Transaction",
    });
  });

  it("refuses a page when the network changes while it reads", async () => {
    const history = setup();
    client.getTransactionsByRootAddress.mockImplementation(async () => {
      selected = { id: "futurenet", networkHash: "other" };
      return {
        transactions: [],
        nextCursor: null,
        oldestIndexedBlockHeight: 1n,
      };
    });
    await expect(history.page(ACCOUNT)).rejects.toMatchObject({
      code: "networkChanged",
    });
  });
});
