import {
  addressFromBase58,
  addressToStrkey,
  ThruputError,
  toBase58,
  type CoreThruputClient,
} from "@thruputchain/client";
import { ERC20, Token, TokenMetadata } from "@thruputchain/client/contracts";
import { NATIVE_TOKEN_ADDRESS } from "@thruputchain/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import type { NetworksModule } from "./networks";
import { createStore } from "./store";
import { createTokens, MAX_TOKENS } from "./tokens";

const actions = vi.hoisted(() => ({ readViews: vi.fn() }));
vi.mock("@thruputchain/client/actions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...actions,
}));

const HASH = "DFizVugYrvktaiKivvCx2P1ApArLuyYmH6vN3HN7FcNT";
const TOKEN = "8SWGT4cBqcADCAbjYfV1GLP6EyMEYhevqHax1pyjE1e8";
const ACCOUNT = "BHfqrDnWrT259PjciruPMzWQuHRS8c5ebK34PqpAtLig";

const ok = (value: unknown) => ({ kind: "return", value });
/** The error that the SDK's decoder throws for a balance it cannot read. */
function undecodable(): unknown {
  try {
    ERC20.v0_1.getBalanceOf.decodeReturn(new Uint8Array([1, 2, 3]));
  } catch (error) {
    return error;
  }
  throw new Error("The decoder read malformed bytes");
}

let selected: { id: string; networkHash: string | null };
const client = { getBalance: vi.fn() };

beforeEach(() => {
  fakeBrowser.reset();
  selected = { id: "local", networkHash: HASH };
  client.getBalance.mockReset().mockResolvedValue({ rawBalance: 25_000_000n });
  actions.readViews.mockReset().mockResolvedValue({
    stateBlockHeight: 1n,
    results: [ok("tUSDC"), ok("Test USDC"), ok(6n)],
  });
});

async function start() {
  const store = createStore();
  const tokens = createTokens({
    store,
    networks: {
      selected: () => selected,
      list: () => [selected],
      client: async () => client as unknown as CoreThruputClient,
      connect: async () => ({
        client: client as unknown as CoreThruputClient,
        network: selected,
      }),
    } as unknown as NetworksModule,
  });
  await store.load();
  return tokens;
}

describe("tokens", () => {
  it("retries null metadata and accepts zero decimals", async () => {
    const tokens = await start();
    actions.readViews
      .mockResolvedValueOnce({ results: [ok(null), ok("Name"), ok(null)] })
      .mockResolvedValueOnce({ results: [ok("NEW"), ok("Name"), ok(0n)] });
    expect(await tokens.add(TOKEN)).toMatchObject({
      symbol: "NEW",
      decimals: 0,
    });
  });

  it("keeps ERC20 precision when Token supplies the symbol", async () => {
    const tokens = await start();
    actions.readViews
      .mockResolvedValueOnce({ results: [ok(null), ok(null), ok(6n)] })
      .mockResolvedValueOnce({ results: [ok("TOK"), ok(null), ok(9n)] });
    expect(await tokens.add(TOKEN)).toMatchObject({
      symbol: "TOK",
      decimals: 6,
    });
  });

  it("does not retry unsupported metadata or balances", async () => {
    const tokens = await start();
    const unsupported = { kind: "unsupported" };
    actions.readViews.mockResolvedValueOnce({
      results: [unsupported, ok(null), ok(null)],
    });
    await expect(tokens.add(TOKEN)).rejects.toThrow("Could not read");
    actions.readViews
      .mockResolvedValueOnce({ results: [ok(null), ok(null), ok(null)] })
      .mockResolvedValueOnce({ results: [ok("TOK"), ok(null), unsupported] });
    await expect(tokens.add(TOKEN)).rejects.toMatchObject({
      code: "unavailable",
    });
    await tokens.add(TOKEN);
    actions.readViews.mockResolvedValueOnce({ results: [unsupported] });
    expect((await tokens.balances(ACCOUNT)).tokens[0]?.balance).toBeNull();
    expect(actions.readViews).toHaveBeenCalledTimes(5);
  });

  it("reads Token metadata and balances when ERC20 methods are absent", async () => {
    const tokens = await start();
    const fault = { kind: "fault" };
    actions.readViews.mockResolvedValueOnce({
      results: [{ kind: "abort" }, ok("Name"), fault],
    });
    expect(await tokens.add(TOKEN)).toMatchObject({
      symbol: "tUSDC",
      decimals: 6,
    });
    await tokens.add(HASH);
    actions.readViews
      .mockResolvedValueOnce({ results: [fault, ok(7n)] })
      .mockResolvedValueOnce({ results: [ok(42n)] });
    const { tokens: balances } = await tokens.balances(ACCOUNT);
    expect(balances.map((token) => token.balance)).toEqual(["42", "7"]);
    const selectors = actions.readViews.mock.calls.map(
      ([, input]) => input.calls[0].request.entrypoint,
    );
    expect(selectors[1]).toEqual(TokenMetadata.v0_1.symbol.entrypoint);
    expect(selectors[4]).toEqual(Token.v0_1.getBalanceOf.entrypoint);
    expect(actions.readViews.mock.calls[4]![1].calls).toHaveLength(1);
  });

  it("adds a token by Z StrKey or base58, with the metadata its contract reports", async () => {
    const tokens = await start();
    const added = await tokens.add(addressToStrkey(addressFromBase58(TOKEN)));
    expect(added).toEqual({
      address: TOKEN,
      symbol: "tUSDC",
      name: "Test USDC",
      decimals: 6,
    });
    expect(tokens.list()).toEqual([added]);
    await expect(tokens.add(TOKEN)).rejects.toThrow("already added");
  });

  it.each([
    [
      "an address that does not parse",
      "not-an-address",
      "Enter a base58 contract address",
    ],
    ["the native token", toBase58(NATIVE_TOKEN_ADDRESS), "always shown"],
  ])("refuses %s", async (_, input, message) => {
    const tokens = await start();
    await expect(tokens.add(input)).rejects.toThrow(message);
  });

  it.each([
    ["no symbol", [{ kind: "abort" }, ok("x"), ok(6n)]],
    ["an empty symbol", [ok(" ​ "), ok("x"), ok(6n)]],
    ["a symbol that draws as blank", [ok("\u2800\u3164"), ok("x"), ok(6n)]],
    ["too many decimals", [ok("X"), ok("x"), ok(31n)]],
  ])("refuses a contract with %s", async (_, results) => {
    actions.readViews.mockResolvedValue({ stateBlockHeight: 1n, results });
    const tokens = await start();
    await expect(tokens.add(TOKEN)).rejects.toThrow("symbol and decimals");
    expect(tokens.list()).toEqual([]);
  });

  it("refuses a symbol that claims to be the native token", async () => {
    actions.readViews.mockResolvedValue({
      stateBlockHeight: 1n,
      results: [ok("Native Token"), ok("x"), ok(7n)],
    });
    const tokens = await start();
    await expect(tokens.add(TOKEN)).rejects.toThrow("native token");
  });

  it("cuts metadata at whole characters", async () => {
    actions.readViews.mockResolvedValue({
      stateBlockHeight: 1n,
      results: [ok("😀".repeat(20)), ok("x"), ok(2n)],
    });
    const tokens = await start();
    expect((await tokens.add(TOKEN)).symbol).toBe("😀".repeat(16));
  });

  it("does not save a token after the session ends", async () => {
    const tokens = await start();
    await expect(
      tokens.add(TOKEN, () => {
        throw new Error("locked");
      }),
    ).rejects.toThrow("locked");
    expect(tokens.list()).toEqual([]);
  });

  it("cleans and shortens the metadata it shows", async () => {
    actions.readViews.mockResolvedValue({
      stateBlockHeight: 1n,
      results: [ok("A‮BCDEFGHIJKLMNOPQRS"), ok("N\nX"), ok(2n)],
    });
    const tokens = await start();
    const added = await tokens.add(TOKEN);
    expect(added.symbol).toBe("A�BCDEFGHIJKLMNO");
    expect(added.name).toBe("N�X");
  });

  it("limits the tokens on a network", async () => {
    const tokens = await start();
    for (let i = 0; i < MAX_TOKENS; i++) {
      const address = new Uint8Array(32).fill(i + 10);
      await tokens.add(toBase58(address));
    }
    await expect(tokens.add(TOKEN)).rejects.toThrow(`at most ${MAX_TOKENS}`);
  });

  it("keeps tokens per network identity, and forgets them after a reset", async () => {
    const tokens = await start();
    await tokens.add(TOKEN);
    selected = { id: "other", networkHash: HASH };
    expect(tokens.list()).toEqual([]);

    selected = { id: "local", networkHash: "11111111111111111111111111111111" };
    expect(tokens.list()).toEqual([]);
    await tokens.endNetwork("local");
    selected = { id: "local", networkHash: HASH };
    expect(tokens.list()).toEqual([]);
  });

  it("removes a token", async () => {
    const tokens = await start();
    await tokens.add(TOKEN);
    await tokens.remove(TOKEN);
    expect(tokens.list()).toEqual([]);
  });

  it("reads the native and token balances, and reports unreadable ones as null", async () => {
    const tokens = await start();
    await tokens.add(TOKEN);
    actions.readViews.mockResolvedValue({
      stateBlockHeight: 1n,
      results: [ok(1_234_567n)],
    });
    expect(await tokens.balances(ACCOUNT)).toEqual({
      networkId: "local",
      networkHash: HASH,
      native: "25000000",
      tokens: [expect.objectContaining({ address: TOKEN, balance: "1234567" })],
    });

    client.getBalance.mockRejectedValue(new Error("offline"));
    actions.readViews.mockRejectedValue(new Error("offline"));
    expect(await tokens.balances(ACCOUNT)).toMatchObject({
      native: null,
      tokens: [expect.objectContaining({ balance: null })],
    });
  });

  it("reads each token alone when one token fails the batch", async () => {
    const tokens = await start();
    const OTHER = "3zzuGnogcQY5C9QCmGiFSJXU2iX9iaJqLjYGRmSLPvQ5";
    await tokens.add(TOKEN);
    await tokens.add(OTHER);
    // The other token answers with bytes the client cannot decode, which
    // fails any read that includes it.
    actions.readViews.mockImplementation(
      async (
        _client: unknown,
        { calls }: { calls: { request: { address: Uint8Array } }[] },
      ) => {
        if (calls.some((call) => toBase58(call.request.address) === OTHER))
          throw undecodable();
        return { stateBlockHeight: 1n, results: calls.map(() => ok(5n)) };
      },
    );
    const { tokens: balances } = await tokens.balances(ACCOUNT);
    expect(balances.map((token) => [token.address, token.balance])).toEqual([
      [TOKEN, "5"],
      [OTHER, null],
    ]);
  });

  it("makes no read per token when the node is down", async () => {
    const tokens = await start();
    await tokens.add(TOKEN);
    await tokens.add("3zzuGnogcQY5C9QCmGiFSJXU2iX9iaJqLjYGRmSLPvQ5");
    actions.readViews.mockClear();
    actions.readViews.mockRejectedValue(
      new ThruputError("httpRequestFailed", "connection refused", {
        context: {},
      } as never),
    );
    const { tokens: balances } = await tokens.balances(ACCOUNT);
    expect(balances.map((token) => token.balance)).toEqual([null, null]);
    expect(actions.readViews).toHaveBeenCalledOnce();
  });

  it("never mixes two networks in one portfolio", async () => {
    const tokens = await start();
    client.getBalance.mockImplementation(async () => {
      selected = { id: "other", networkHash: HASH };
      return { rawBalance: 1n };
    });
    await expect(tokens.balances(ACCOUNT)).rejects.toThrow("network changed");
  });

  it("forgets every token after a wallet reset", async () => {
    const tokens = await start();
    await tokens.add(TOKEN);
    await tokens.clear();
    expect(tokens.list()).toEqual([]);
  });

  it("keeps the limit when two pages add tokens at once", async () => {
    const tokens = await start();
    for (let i = 0; i < MAX_TOKENS - 1; i++)
      await tokens.add(toBase58(new Uint8Array(32).fill(i + 10)));
    const results = await Promise.allSettled([
      tokens.add(toBase58(new Uint8Array(32).fill(200))),
      tokens.add(toBase58(new Uint8Array(32).fill(201))),
    ]);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    expect(tokens.list()).toHaveLength(MAX_TOKENS);
  });
});
