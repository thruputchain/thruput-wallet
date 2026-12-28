import {
  addressFromBase58,
  formatUnits,
  isThruputError,
  toBase58,
  type CoreThruputClient,
  type TransactionReceipt,
} from "@thruputchain/client";
import {
  getContractEvents,
  readTransactionInput,
} from "@thruputchain/client/actions";
import {
  thruput_erc20_if,
  thruput_token_if,
} from "@thruputchain/client/contracts";
import {
  SENT_SOURCE,
  type HistoryCursors,
  type HistoryItem,
  type HistoryPage,
} from "@/shared/messages";
import { WalletError } from "@/shared/errors";
import { NATIVE_DECIMALS, NATIVE_SYMBOL, NATIVE_TOKEN } from "@/shared/tokens";
import type { NetworksModule } from "./networks";
import { summaryOf, type PreviewsModule } from "./previews";
import type { TokensModule } from "./tokens";
import { outcomeOf } from "./transactions";

/** Entries that each source reads for one page. */
const PAGE_SIZE = 10;
const erc20 = thruput_erc20_if.v0_1.events.TransferEvent;
const tokenTransfer = thruput_token_if.v0_1.events.TransferEvent;
// One server-side union keeps both signatures on the same cursor.
const receivedTransfer: typeof erc20 = {
  ...erc20,
  filter(input) {
    const filter = erc20.filter(input);
    return {
      ...filter,
      topics: {
        ...filter.topics,
        topic0: [erc20.signature, tokenTransfer.signature],
      },
    };
  },
  decode(event) {
    const decoded = erc20.decode(event) ?? tokenTransfer.decode(event);
    return decoded && decoded.fields.amount >= 0n ? decoded : null;
  },
};
/**
 * Reads of one source for one page. An empty page with a cursor is not the
 * end, so a source reads on until it finds entries, up to this limit.
 */
const MAX_READS = 4;
const START = {
  start: { anchor: { kind: "atEnd" }, order: "descending" },
} as const;

export interface HistoryOptions {
  networks: NetworksModule;
  tokens: TokensModule;
  previews: PreviewsModule;
}

/** One read of a source: its entries and where it continues. */
interface SourceRead {
  items: HistoryItem[];
  nextCursor: string | null;
  oldestIndexedBlockHeight: bigint;
}

/**
 * The account's history from the chain: the transactions that it sent, and
 * incoming transfers of the native token and the tracked tokens. There is no
 * API that lists every token an account received, so other tokens do not
 * show.
 *
 * Each source pages on its own, newest first. A page reads at most
 * {@link PAGE_SIZE} entries from each source that has more.
 */
export function createHistory({ networks, tokens, previews }: HistoryOptions) {
  /**
   * A sent transaction, decoded as previews decode it, with its outcome. A
   * receipt that the node cannot serve now fails the read, so it is tried
   * again; one that it does not have shows as unknown.
   */
  async function describeSent(
    client: CoreThruputClient,
    hash: Uint8Array,
    blockHeight: bigint,
  ): Promise<HistoryItem> {
    const [preview, receipt] = await Promise.all([
      readTransactionInput(client, { transactionHash: hash })
        .then((input) =>
          "status" in input && input.status === "available"
            ? previews.describe(input.transaction)
            : null,
        )
        .catch(() => null),
      client.getTransactionReceipt({ transactionHash: hash }),
    ]);
    return {
      source: SENT_SOURCE,
      kind: "sent",
      hash: toBase58(hash),
      blockHeight: blockHeight.toString(),
      summary: preview ? summaryOf(preview) : "Transaction",
      preview,
      outcome: receipt ? finalOutcome(receipt) : "unknown",
    };
  }

  return {
    /** One page of history for an account on the selected network. */
    async page(
      account: string,
      input: HistoryCursors = { tokens: {} },
    ): Promise<HistoryPage> {
      const { client, network } = await networks.connect();
      const owner = addressFromBase58(account);
      const tracked = [
        {
          address: NATIVE_TOKEN,
          symbol: NATIVE_SYMBOL,
          decimals: NATIVE_DECIMALS,
        },
        ...tokens.list(network),
      ];
      const page: HistoryPage = {
        networkId: network.id,
        networkHash: network.networkHash,
        items: [],
        cursors: {
          transactions: input.transactions,
          tokens: Object.fromEntries(
            tracked.map((token) => [
              token.address,
              input.tokens[token.address],
            ]),
          ),
        },
        hasMore: false,
        unavailable: [],
        oldestBlock: null,
      };
      const covered: bigint[] = [];

      /** Read one source, and record its entries and cursor in the page. */
      const walk = async (
        source: {
          id: string;
          label: string;
          cursor: string | null | undefined;
        },
        read: (cursor: string | undefined) => Promise<SourceRead>,
        setCursor: (cursor: string | null) => void,
      ) => {
        let cursor = source.cursor;
        if (cursor === null) return;
        try {
          for (let reads = 0; reads < MAX_READS; reads++) {
            const result = await read(cursor);
            // A cursor that does not move would page forever.
            if (cursor !== undefined && result.nextCursor === cursor)
              throw new Error("The history cursor did not move");
            page.items.push(...result.items);
            covered.push(result.oldestIndexedBlockHeight);
            cursor = result.nextCursor;
            setCursor(cursor);
            if (cursor === null || result.items.length > 0) return;
          }
        } catch (error) {
          // The node no longer keeps older history: this source ends here.
          if (
            isThruputError(error, "nativeRpcError") &&
            error.context.kind === "historyUnavailable"
          ) {
            setCursor(null);
            const oldest = error.context.data.oldestIndexedBlockHeight;
            if (oldest !== undefined) covered.push(oldest);
            return;
          }
          page.unavailable.push({ source: source.id, label: source.label });
        }
      };

      const sent = walk(
        {
          id: SENT_SOURCE,
          label: "sent transactions",
          cursor: input.transactions,
        },
        async (cursor) => {
          const result = await client.getTransactionsByRootAddress({
            address: owner,
            limit: PAGE_SIZE,
            ...(cursor !== undefined ? { cursor } : START),
          });
          return {
            items: await Promise.all(
              result.transactions.map((ref) =>
                describeSent(client, ref.transactionHash, ref.blockHeight),
              ),
            ),
            nextCursor: result.nextCursor,
            oldestIndexedBlockHeight: result.oldestIndexedBlockHeight,
          };
        },
        (cursor) => (page.cursors.transactions = cursor),
      );

      const received = tracked.map((token) =>
        walk(
          {
            id: token.address,
            label: token.symbol,
            cursor: input.tokens[token.address],
          },
          async (cursor) => {
            const result = await getContractEvents(client, {
              event: receivedTransfer,
              addresses: [addressFromBase58(token.address)],
              topics: { to: owner },
              limit: PAGE_SIZE,
              ...(cursor !== undefined ? { cursor } : START),
            });
            return {
              items: result.events.map((entry): HistoryItem => ({
                source: token.address,
                kind: "received",
                hash: toBase58(entry.transactionHash),
                blockHeight: entry.blockHeight.toString(),
                sequence: entry.sequenceNumber,
                amount: `${formatUnits(entry.fields.amount, token.decimals)} ${token.symbol}`,
                from: toBase58(entry.topics.from),
              })),
              nextCursor: result.nextCursor,
              oldestIndexedBlockHeight: result.oldestIndexedBlockHeight,
            };
          },
          (cursor) => (page.cursors.tokens[token.address] = cursor),
        ),
      );

      await Promise.all([sent, ...received]);
      // The page belongs to the network that it read.
      const current = networks.selected();
      if (
        current.id !== network.id ||
        current.networkHash !== network.networkHash
      )
        throw new WalletError("networkChanged", "The network changed");
      // A failed source keeps its cursor, so a reload tries it again, but
      // it does not count as more: it could fail every time.
      const failed = new Set(page.unavailable.map((entry) => entry.source));
      page.hasMore =
        (page.cursors.transactions !== null && !failed.has(SENT_SOURCE)) ||
        tracked.some(
          (token) =>
            page.cursors.tokens[token.address] !== null &&
            !failed.has(token.address),
        );
      if (covered.length > 0)
        page.oldestBlock = covered
          .reduce((max, height) => (height > max ? height : max))
          .toString();
      return page;
    },
  };
}

export type HistoryModule = ReturnType<typeof createHistory>;

/** A receipt's outcome, for history. */
function finalOutcome(
  receipt: TransactionReceipt,
): "succeeded" | "failed" | "unknown" {
  const state = outcomeOf(receipt);
  return state === "succeeded" || state === "failed" ? state : "unknown";
}
