import { sha256 } from "@noble/hashes/sha2.js";
import {
  addressFromBase58,
  addressToStrkey,
  bytesEqual,
  createInvocation,
  deriveEntrypointID,
  formatUnits,
  fromHex0x,
  hashContract,
  toBase58,
  toHex0x,
  type ContractAddress,
  type CoreThruputClient,
  type Invocation,
  type Transaction,
} from "@thruputchain/client";
import {
  decodeDefaultWalletRequests,
  getEffectiveContractSpec,
  readViews,
} from "@thruputchain/client/actions";
import {
  createContractCallDecoder,
  type ContractField,
  type ContractSpec,
  type ContractTypeDef,
} from "@thruputchain/client/contract";
import {
  DefaultWallet,
  ERC20Metadata,
  DefaultWalletSpec,
  ERC20Spec,
} from "@thruputchain/client/contracts";
import { MAX_DEFAULT_WALLET_CALLS } from "@thruputchain/client/provider";
import {
  calldata,
  contractEntrypointID,
  gasAmount,
  NATIVE_TOKEN_ADDRESS,
} from "@thruputchain/protocol";
import { NATIVE_DECIMALS } from "@/shared/tokens";
import type {
  CallPreview,
  GrantPreview,
  TransactionPreview,
  TransactionSummary,
} from "@/shared/messages";
import {
  decodeAuthTokenNode,
  MAX_PAYLOAD_BYTES,
  type AuthTokenNode,
} from "./auth-tokens";
import type { AccountsModule } from "./accounts";
import type { NetworksModule } from "./networks";
import {
  MAX_SYMBOL,
  shown,
  visible,
  createLimits,
  definitionsOf,
  formatBytes,
  formatValue,
} from "./preview-format";

/** A slow balance read must not hold up the review. */
const BALANCE_TIMEOUT_MS = 5_000;
/** The whole preview, with every network read, must finish in this time. */
const PREVIEW_TIMEOUT_MS = 5_000;
/** At most this many arguments show for one call. */
const MAX_ARGUMENTS = 32;
/** At most this many grant nodes show, over every tree. */
const MAX_GRANTS = 32;
/** A full grant payload as hex, with its `0x`. */
const PAYLOAD_CHARS = 2 + 2 * MAX_PAYLOAD_BYTES;
/** At most this many attached code hashes show. */
const MAX_ATTACHED = 8;
/** Contracts and tokens that the background remembers, per kind. */
const MAX_CACHED = 128;
const NATIVE_SYMBOL = "native tokens";
const NATIVE_TOKEN = toBase58(NATIVE_TOKEN_ADDRESS);

/** A method's key: its entrypoint selector. */
const selectorKey = (entrypoint: Iterable<number>) => [...entrypoint].join(",");

/**
 * The ERC20 methods that move tokens, by selector, with the arguments that
 * hold a token amount. Matching the selector, not the name, means only the
 * standard interface gets token formatting.
 */
const AMOUNT_ARGUMENTS = new Map<string, Set<string>>();
for (const entry of ERC20Spec.interfaces.filter((i) => i.name === "ERC20"))
  for (const method of entry.methods) {
    const amounts = method.args
      .map((arg) => arg.name)
      .filter((name) => name === "amount" || name === "difference");
    if (amounts.length > 0)
      AMOUNT_ARGUMENTS.set(
        selectorKey(deriveEntrypointID(entry.name, entry.vers, method.name)),
        new Set(amounts),
      );
  }

/** What the wallet knows about a contract's interface. */
interface Contract {
  source: CallPreview["source"];
  /** Whether the contract is a DefaultWallet. */
  wallet: boolean;
  decode: ReturnType<typeof createContractCallDecoder> | null;
  /** Each method's parameters, by selector, over every interface. */
  parameters: ReadonlyMap<string, readonly ContractField[]>;
  definitions: ReadonlyMap<string, ContractTypeDef>;
}

interface Token {
  symbol: string;
  decimals: number;
}

const UNKNOWN: Contract = {
  source: "none",
  wallet: false,
  decode: null,
  parameters: new Map(),
  definitions: new Map(),
};

function known(
  source: CallPreview["source"],
  spec: ContractSpec,
  wallet = false,
): Contract {
  return {
    source,
    wallet,
    decode: createContractCallDecoder(spec),
    parameters: new Map(
      spec.interfaces.flatMap((entry) =>
        entry.methods.map((method) => [
          selectorKey(deriveEntrypointID(entry.name, entry.vers, method.name)),
          method.args,
        ]),
      ),
    ),
    definitions: definitionsOf(spec),
  };
}

const NATIVE_TOKEN_CONTRACT = known("builtin", ERC20Spec);
/**
 * The wallet's own accounts are DefaultWallets, so their root calls decode
 * without a read: a slow node cannot hide what a transaction asks for.
 */
const OWN_WALLET_CONTRACT = known("builtin", DefaultWalletSpec, true);

/** The preview of a transaction that the wallet cannot read at all. */
const UNREADABLE: TransactionPreview = {
  action: "unknown",
  calls: [],
  omitted: 0,
  deployment: null,
  attachedCode: [],
  grants: [],
  omittedGrants: 0,
  truncated: false,
};

export interface PreviewsOptions {
  networks: NetworksModule;
  accounts: AccountsModule;
  timeoutMs?: number;
  /** How long to wait for the free balance that a summary shows. */
  balanceTimeoutMs?: number;
}

/**
 * Transaction previews. Each call is decoded with the contract's spec from
 * the chain, or with an interface built into the wallet: the native token and
 * the DefaultWallet. A call that neither covers shows its raw data.
 *
 * Specs are cached for the background's lifetime, per network identity and
 * contract address. A preview never fails: whatever the wallet cannot read
 * shows as not decoded.
 */
export function createPreviews({
  networks,
  accounts,
  timeoutMs = PREVIEW_TIMEOUT_MS,
  balanceTimeoutMs = BALANCE_TIMEOUT_MS,
}: PreviewsOptions) {
  const contracts = new Map<string, Promise<Contract>>();
  const tokens = new Map<string, Promise<Token | null>>();

  /**
   * Remember a read, but forget it if it fails or `keep` refuses it, and keep
   * the cache small. Each read has its own deadline, because several previews
   * can share it.
   */
  function cached<T>(
    cache: Map<string, Promise<T>>,
    key: string,
    read: (signal: AbortSignal) => Promise<T>,
    keep: (value: T) => boolean,
  ): Promise<T> {
    const existing = cache.get(key);
    if (existing) return existing;
    const pending = read(AbortSignal.timeout(timeoutMs));
    cache.set(key, pending);
    if (cache.size > MAX_CACHED)
      cache.delete(cache.keys().next().value as string);
    const forget = () => {
      if (cache.get(key) === pending) cache.delete(key);
    };
    pending.then((value) => {
      if (!keep(value)) forget();
    }, forget);
    return pending;
  }

  function contractAt(
    client: CoreThruputClient,
    networkHash: string,
    address: ContractAddress,
    context: "root" | "nested",
  ): Promise<Contract> {
    if (toBase58(address) === NATIVE_TOKEN)
      return Promise.resolve(NATIVE_TOKEN_CONTRACT);
    let deployed = false;
    return cached(
      contracts,
      `${networkHash}:${context}:${toBase58(address)}`,
      async (signal) => {
        const result = await getEffectiveContractSpec(
          client,
          { address, context },
          { signal },
        );
        // A contract that does not exist yet may be deployed later, so only
        // deployed contracts are remembered.
        deployed = result.selection !== null && "contract" in result.selection;
        if (result.artifactSpec?.kind === "spec")
          return known("spec", result.artifactSpec.spec);
        if (result.nativeInterface)
          return known(
            "builtin",
            result.nativeInterface.spec,
            result.nativeInterface.name === "DefaultWallet",
          );
        return UNKNOWN;
      },
      () => deployed,
    );
  }

  function tokenAt(
    client: CoreThruputClient,
    networkHash: string,
    address: ContractAddress,
  ): Promise<Token | null> {
    if (toBase58(address) === NATIVE_TOKEN)
      return Promise.resolve({
        symbol: NATIVE_SYMBOL,
        decimals: NATIVE_DECIMALS,
      });
    return cached(
      tokens,
      `${networkHash}:${toBase58(address)}`,
      async (signal) => {
        const {
          results: [symbol, decimals],
        } = await readViews(
          client,
          {
            calls: [
              ERC20Metadata.v0_1.symbol.viewRequest({ address }),
              ERC20Metadata.v0_1.decimals.viewRequest({ address }),
            ],
          },
          { signal },
        );
        if (symbol.kind !== "return" || decimals.kind !== "return") return null;
        const places = Number(decimals.value);
        if (typeof symbol.value !== "string" || !(places >= 0 && places <= 30))
          return null;
        const text = shown(symbol.value, MAX_SYMBOL);
        // A token must not pass for the native token, or show no unit.
        if (!visible(text) || text.toLowerCase().includes("native"))
          return null;
        return { symbol: text, decimals: places };
      },
      (token) => token !== null,
    );
  }

  /** Names that the user knows, by base58 address. */
  function names(): Map<string, string> {
    const map = new Map<string, string>([[NATIVE_TOKEN, "Native token"]]);
    for (const account of accounts.list())
      map.set(account.address, account.name);
    return map;
  }

  async function build(transaction: Transaction): Promise<TransactionPreview> {
    const limits = createLimits();
    const deadline = AbortSignal.timeout(timeoutMs);
    const network = networks.selected();
    const connected = await withTimeout(networks.client(), deadline);
    // A client from before a network change must not fill the cache under
    // the new network's hash. Read nothing in that case.
    const current = networks.selected();
    const client =
      current.id === network.id && current.networkHash === network.networkHash
        ? connected
        : null;
    const networkHash = current.networkHash ?? "";
    const named = names();
    const label = (address: ContractAddress) => named.get(toBase58(address));

    // Every read ends at the preview's deadline, as not decoded.
    const read = async (address: ContractAddress, context: "root" | "nested") =>
      (client &&
        (await withTimeout(
          contractAt(client, networkHash, address, context),
          deadline,
        ))) ??
      UNKNOWN;

    const describeCall = async (
      call: Invocation,
      context: "root" | "nested",
    ): Promise<CallPreview> => {
      const contract = await read(call.invoked_address, context);
      const view: CallPreview = {
        contract: addressToStrkey(call.invoked_address),
        contractName: label(call.invoked_address) ?? null,
        source: "none",
        method: null,
        arguments: [],
        raw: null,
        computeLimit: call.gas_limit.toString(),
        tokens: [],
      };
      let decoded: ReturnType<NonNullable<Contract["decode"]>> = null;
      try {
        decoded = contract.decode?.(call) ?? null;
      } catch {
        // Calldata that does not match the spec shows as raw data.
      }
      const key = selectorKey(call.entrypoint);
      const parameters = contract.parameters.get(key);
      if (!decoded || !parameters) {
        view.raw = {
          selector: toHex0x(call.entrypoint),
          calldata: formatBytes(call.calldata, limits),
        };
        return view;
      }
      view.source = contract.source;
      view.method = `${limits.name(decoded.interfaceName)}.${limits.name(decoded.methodName)}`;
      const amounts = AMOUNT_ARGUMENTS.get(key);
      const token =
        amounts && client
          ? await withTimeout(
              tokenAt(client, networkHash, call.invoked_address),
              deadline,
            )
          : null;
      if (parameters.length > MAX_ARGUMENTS) limits.cut();
      const args = decoded.args ?? {};
      view.arguments = parameters.slice(0, MAX_ARGUMENTS).map((parameter) => {
        const value = args[parameter.name];
        return {
          name: limits.name(parameter.name),
          value:
            token && amounts?.has(parameter.name) && typeof value === "bigint"
              ? `${formatUnits(value, token.decimals)} ${token.symbol}`
              : formatValue(value, parameter.ty, {
                  limits,
                  definitions: contract.definitions,
                  label,
                }),
        };
      });
      return view;
    };

    const root = transaction.invocation;
    const rootContract = accounts
      .list()
      .some((account) => account.address === toBase58(root.invoked_address))
      ? OWN_WALLET_CONTRACT
      : await read(root.invoked_address, "root");
    const unwrapped = rootContract.wallet ? walletRequests(root) : null;
    const calls = unwrapped?.calls ?? [{ invocation: root, tokens: [] }];
    const shown = calls.slice(0, MAX_DEFAULT_WALLET_CALLS);
    const attached = transaction.contracts_to_deploy;
    if (attached.length > MAX_ATTACHED) limits.cut();
    const previews = await Promise.all(
      shown.map(async ({ invocation, tokens }) => ({
        ...(await describeCall(invocation, unwrapped ? "nested" : "root")),
        tokens,
      })),
    );
    // At most MAX_GRANTS grant nodes show, counted over every tree, so a
    // large transaction cannot freeze the window.
    let shownGrants = 0;
    let omittedGrants = 0;
    const grant = (mint: Mint): GrantPreview | null => {
      if (shownGrants >= MAX_GRANTS) {
        omittedGrants += mint instanceof Uint8Array ? 1 : countNodes(mint);
        return null;
      }
      shownGrants++;
      if (mint instanceof Uint8Array)
        return {
          consumer: null,
          consumerName: null,
          payload: formatBytes(mint, limits),
          children: [],
        };
      return {
        consumer: addressToStrkey(mint.consumer as ContractAddress),
        consumerName: label(mint.consumer as ContractAddress) ?? null,
        payload: formatBytes(mint.payload, limits, PAYLOAD_CHARS),
        children: mint.children.map(grant).filter((child) => child !== null),
      };
    };
    const grants = (unwrapped?.mints ?? [])
      .map(grant)
      .filter((entry) => entry !== null);
    if (omittedGrants > 0) limits.cut();
    return {
      grants,
      omittedGrants,
      action: unwrapped?.action ?? "unknown",
      calls: previews,
      omitted: calls.length - shown.length,
      deployment: unwrapped?.deployment ?? null,
      attachedCode: attached
        .slice(0, MAX_ATTACHED)
        .map((contract) => toBase58(hashContract(contract))),
      truncated: limits.truncated,
    };
  }

  /** What a transaction asks for. Never fails. */
  const describe = (transaction: Transaction): Promise<TransactionPreview> =>
    build(transaction).catch((error: unknown) => {
      console.error("Could not preview a transaction", error);
      return UNREADABLE;
    });

  /**
   * A quick read for the review, or null when it fails or is slow. The time
   * limit covers the whole read, including the network connection.
   */
  async function quickRead<T>(
    read: (client: CoreThruputClient, signal: AbortSignal) => Promise<T>,
  ): Promise<T | null> {
    const signal = AbortSignal.timeout(balanceTimeoutMs);
    const timeout = new Promise<null>((resolve) =>
      signal.addEventListener("abort", () => resolve(null), { once: true }),
    );
    return Promise.race([
      networks
        .client()
        .then((client) => read(client, signal))
        .catch(() => null),
      timeout,
    ]);
  }

  return {
    describe,

    /**
     * What the user reviews before they sign a transaction: its hash,
     * compute limit, the account's free balance, expiry and preview. The
     * balance and the chain tip are null when the node is slow.
     * `hex` is the unsigned transaction as hex.
     */
    async summarize(
      transaction: Transaction,
      hex: string,
      account: string,
    ): Promise<TransactionSummary> {
      const [balance, tip, preview] = await Promise.all([
        quickRead(async (client, signal) =>
          (
            await client.getBalance(
              { address: addressFromBase58(account) },
              { signal },
            )
          ).rawBalance.toString(),
        ),
        quickRead(
          async (client, signal) =>
            (await client.getChainTip({}, { signal })).blockHeight,
        ),
        describe(transaction),
      ]);
      const expiry = transaction.uniquifier.block_expiry_height;
      return {
        // The transaction hash is the SHA-256 of its unsigned bytes.
        hash: toBase58(sha256(fromHex0x(hex))),
        computeLimit: transaction.invocation.gas_limit.toString(),
        freeBalance: balance,
        expiryHeight: expiry.toString(),
        blocksLeft: tip === null ? null : (expiry - tip).toString(),
        preview,
      };
    },
  };
}

export type PreviewsModule = ReturnType<typeof createPreviews>;

/** A short description of a transaction, for the activity list. */
export function summaryOf(preview: TransactionPreview): string {
  if (preview.action === "deploy") return "Deploy a contract";
  const total = preview.calls.length + preview.omitted;
  const text =
    total > 1
      ? `${total} calls`
      : preview.calls[0]
        ? describeCall(preview.calls[0])
        : "Transaction";
  return preview.grants.length > 0 ? `${text} · grants authority` : text;
}

/**
 * A call in a few words. A token transfer names its amount when the wallet
 * knows the token, such as "Send 1.5 tUSDC"; other calls name the method.
 */
function describeCall(call: CallPreview): string {
  if (call.method !== "ERC20.transfer") return call.method ?? "Transaction";
  const amount = call.arguments.find((arg) => arg.name === "amount")?.value;
  // A known token's amount is a number and its symbol, such as "1.5 tUSDC".
  return amount && /^\d+(\.\d+)? \S/.test(amount)
    ? `Send ${amount}`
    : call.method;
}

/** The nodes in a grant tree. */
function countNodes(node: AuthTokenNode): number {
  return 1 + node.children.reduce((sum, child) => sum + countNodes(child), 0);
}

/** A call inside a DefaultWallet root, and the auth tokens it gets. */
interface WalletCall {
  invocation: Invocation;
  tokens: string[];
}

type TokenRef =
  DefaultWallet.v0_1.ExecuteArgs["calls"][number]["tokens"][number];

/** A token reference in words, such as "Grant 1". */
function tokenLabel(ref: TokenRef): string {
  return ref.case === "Minted"
    ? `Grant ${ref.value[0] + 1n}`
    : `Token ${ref.value.index + 1n} from call ${ref.value.call + 1n}`;
}

/** A mint: its decoded node, or its raw bytes if the wallet cannot read it. */
export type Mint = AuthTokenNode | Uint8Array;

/**
 * The calls inside a DefaultWallet root, or null if the wallet cannot read
 * it. The SDK's `decodeDefaultWalletRequests` refuses an `execute` that
 * mints or forwards auth tokens, so `execute` is decoded with the wallet's
 * binding here, to show those tokens too. GH-758 asks the SDK to describe
 * them, so that this mapping can go.
 */
function walletRequests(root: Invocation): {
  action: "execute" | "deploy";
  calls: WalletCall[];
  deployment: TransactionPreview["deployment"];
  mints: Mint[];
} | null {
  try {
    const execute = DefaultWallet.v0_1.execute;
    if (bytesEqual(root.entrypoint, execute.entrypoint)) {
      const { mints, calls } = execute.decodeArgs(root.calldata);
      return {
        action: "execute",
        calls: calls.map((call) => ({
          invocation: createInvocation({
            invoked_address: call.target,
            entrypoint: contractEntrypointID(call.entrypoint),
            gas_limit: gasAmount(call.gas_limit),
            calldata: calldata(call.calldata),
          }),
          tokens: call.tokens.map(tokenLabel),
        })),
        deployment: null,
        // A grant that the wallet cannot read still shows, with its bytes.
        mints: mints.map((bytes) => {
          try {
            return decodeAuthTokenNode(bytes);
          } catch {
            return bytes;
          }
        }),
      };
    }
    const requests = decodeDefaultWalletRequests(root);
    if (requests?.wrapper !== "DefaultWallet.deploy") return null;
    const { contractHash, amount } = DefaultWallet.v0_1.deploy.decodeArgs(
      root.calldata,
    );
    return {
      action: "deploy",
      calls: requests.requestedCalls.map((invocation) => ({
        invocation,
        tokens: [],
      })),
      deployment: {
        codeHash: toBase58(contractHash),
        funding: `${formatUnits(amount, NATIVE_DECIMALS)} ${NATIVE_SYMBOL}`,
      },
      mints: [],
    };
  } catch {
    return null;
  }
}

/** The value, or null if the signal ends first or the promise fails. */
async function withTimeout<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T | null> {
  const ended = new Promise<null>((resolve) => {
    if (signal.aborted) resolve(null);
    signal.addEventListener("abort", () => resolve(null), { once: true });
  });
  return Promise.race([promise.catch(() => null), ended]);
}
