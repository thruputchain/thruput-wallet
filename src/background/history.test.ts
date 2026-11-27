import {
  addressFromBase58,
  addressToStrkey,
  hashFromBase58,
  toBase58,
  type CoreThruputClient,
} from "@thruputchain/client";
import { NATIVE_TOKEN_ADDRESS } from "@thruputchain/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionPreview } from "@/shared/messages";
import { createHistory } from "./history";
import type { NetworksModule } from "./networks";
import type { PreviewsModule } from "./previews";
import type { TokensModule } from "./tokens";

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

function setup() {
  return createHistory({
    networks: {
      connect: async () => ({ client: client as unknown as CoreThruputClient }),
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
  it("merges sent transactions and incoming transfers, newest first", async () => {
    events.set(NATIVE, {
      events: [transfer(3, 20n, 15_000_000n)],
      nextCursor: null,
    });
    events.set(TOKEN, {
      events: [transfer(4, 40n, 1_500_000n)],
      nextCursor: "t-1",
    });
    const page = await setup().page(ACCOUNT);
    expect(page.items).toEqual([
      {
        source: TOKEN,
        kind: "received",
        hash: hash(4),
        blockHeight: "40",
        amount: "1.5 tUSDC",
        from: addressToStrkey(addressFromBase58(SENDER)),
        fromAddress: SENDER,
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
    ]);
    expect(page.cursors).toEqual({
      transactions: "tx-2",
      tokens: { [NATIVE]: null, [TOKEN]: "t-1" },
    });
    expect(page).toMatchObject({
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
    expect(page.unavailable.sort()).toEqual(["Sent transactions", "tUSDC"]);
    expect(page.hasMore).toBe(true);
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
});
