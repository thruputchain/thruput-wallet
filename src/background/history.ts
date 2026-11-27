import {
  addressFromBase58,
  addressToStrkey,
  formatUnits,
  toBase58,
  type CoreThruputClient,
  type TransactionReceipt,
} from "@thruputchain/client";
import {
  getContractEvents,
  readTransactionInput,
} from "@thruputchain/client/actions";
import { thruput_erc20_if } from "@thruputchain/client/contracts";
import { NATIVE_TOKEN_ADDRESS } from "@thruputchain/protocol";
import {
  SENT_SOURCE,
  type HistoryCursors,
  type HistoryItem,
  type HistoryPage,
} from "@/shared/messages";
import { NATIVE_DECIMALS } from "@/shared/tokens";
import type { NetworksModule } from "./networks";
import { summaryOf, type PreviewsModule } from "./previews";
import type { TokensModule } from "./tokens";
import { outcomeOf } from "./transactions";

/** Entries that each source reads for one page. */
const PAGE_SIZE = 10;
const NATIVE = toBase58(NATIVE_TOKEN_ADDRESS);
const START = {
  start: { anchor: { kind: "atEnd" }, order: "descending" },
} as const;

export interface HistoryOptions {
  networks: NetworksModule;
  tokens: TokensModule;
  previews: PreviewsModule;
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
  /** A sent transaction, decoded as previews decode it, with its outcome. */
  async function describeSent(
    client: CoreThruputClient,
    hash: Uint8Array,
    blockHeight: bigint,
  ): Promise<HistoryItem> {
    const [input, receipt] = await Promise.all([
      readTransactionInput(client, { transactionHash: hash }).catch(() => null),
      client.getTransactionReceipt({ transactionHash: hash }).catch(() => null),
    ]);
    const transaction =
      input && "status" in input && input.status === "available"
        ? input.transaction
        : null;
    const preview = transaction ? await previews.describe(transaction) : null;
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
      const sources = [
        { address: NATIVE, symbol: "native tokens", decimals: NATIVE_DECIMALS },
        ...tokens.list(network),
      ];
      const page: HistoryPage = {
        items: [],
        cursors: {
          transactions: input.transactions,
          tokens: Object.fromEntries(
            sources.map((token) => [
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

      const sent = async () => {
        const cursor = input.transactions;
        if (cursor === null) return;
        try {
          const result = await client.getTransactionsByRootAddress({
            address: owner,
            limit: PAGE_SIZE,
            ...(cursor ? { cursor } : START),
          });
          // A cursor that does not move would page forever.
          if (cursor && result.nextCursor === cursor)
            throw new Error("The history cursor did not move");
          page.items.push(
            ...(await Promise.all(
              result.transactions.map((ref) =>
                describeSent(client, ref.transactionHash, ref.blockHeight),
              ),
            )),
          );
          page.cursors.transactions = result.nextCursor;
          covered.push(result.oldestIndexedBlockHeight);
        } catch {
          page.unavailable.push("Sent transactions");
        }
      };

      const received = sources.map(async (token) => {
        const cursor = input.tokens[token.address];
        if (cursor === null) return;
        try {
          const result = await getContractEvents(client, {
            event: thruput_erc20_if.v0_1.events.TransferEvent,
            addresses: [addressFromBase58(token.address)],
            topics: { to: owner },
            limit: PAGE_SIZE,
            ...(cursor ? { cursor } : START),
          });
          if (cursor && result.nextCursor === cursor)
            throw new Error("The event cursor did not move");
          page.items.push(
            ...result.events.map((entry): HistoryItem => ({
              source: token.address,
              kind: "received",
              hash: toBase58(entry.transactionHash),
              blockHeight: entry.blockHeight.toString(),
              amount: `${formatUnits(entry.fields.amount, token.decimals)} ${token.symbol}`,
              from: addressToStrkey(entry.topics.from),
              fromAddress: toBase58(entry.topics.from),
            })),
          );
          page.cursors.tokens[token.address] = result.nextCursor;
          covered.push(result.oldestIndexedBlockHeight);
        } catch {
          page.unavailable.push(token.symbol);
        }
      });

      await Promise.all([sent(), ...received]);
      page.items.sort((a, b) =>
        BigInt(b.blockHeight) > BigInt(a.blockHeight)
          ? 1
          : BigInt(b.blockHeight) < BigInt(a.blockHeight)
            ? -1
            : 0,
      );
      page.hasMore =
        page.unavailable.length > 0 ||
        page.cursors.transactions !== null ||
        sources.some((token) => page.cursors.tokens[token.address] !== null);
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
