import {
  addressToStrkey,
  createInvocation,
  deriveEntrypointID,
  formatUnits,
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
  DefaultWalletSpec,
  ERC20Metadata,
  ERC20Spec,
} from "@thruputchain/client/contracts";
import { MAX_DEFAULT_WALLET_CALLS } from "@thruputchain/client/provider";
import {
  calldata,
  contractEntrypointID,
  gasAmount,
  NATIVE_TOKEN_ADDRESS,
} from "@thruputchain/protocol";
import type {
  CallPreview,
  GrantPreview,
  TransactionPreview,
} from "@/shared/messages";
import { decodeAuthTokenNode, type AuthTokenNode } from "./auth-tokens";
import type { AccountsModule } from "./accounts";
import type { NetworksModule } from "./networks";
import {
  clean,
  createLimits,
  definitionsOf,
  formatBytes,
  formatValue,
} from "./preview-format";

/** The whole preview, with every network read, must finish in this time. */
const PREVIEW_TIMEOUT_MS = 5_000;
/** At most this many arguments show for one call. */
const MAX_ARGUMENTS = 32;
/** At most this many attached code hashes show. */
const MAX_ATTACHED = 8;
/** Contracts and tokens that the background remembers, per kind. */
const MAX_CACHED = 128;
/** The native token's decimal places. */
const NATIVE_DECIMALS = 7;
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

/** The preview of a transaction that the wallet cannot read at all. */
const UNREADABLE: TransactionPreview = {
  action: "unknown",
  calls: [],
  omitted: 0,
  deployment: null,
  attachedCode: [],
  grants: [],
  truncated: false,
};

export interface PreviewsOptions {
  networks: NetworksModule;
  accounts: AccountsModule;
  timeoutMs?: number;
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
        const text = clean(symbol.value.slice(0, 16)).trim();
        // A token must not pass for the native token.
        if (text === "" || text.toLowerCase().includes("native")) return null;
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
    const rootContract = await read(root.invoked_address, "root");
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
    const grant = (node: AuthTokenNode): GrantPreview => ({
      consumer: addressToStrkey(node.consumer as ContractAddress),
      consumerName: label(node.consumer as ContractAddress) ?? null,
      payload: formatBytes(node.payload, limits),
      children: node.children.map(grant),
    });
    return {
      grants: (unwrapped?.mints ?? []).map(grant),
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

  return {
    /** What a transaction asks for. Never fails. */
    describe: (transaction: Transaction): Promise<TransactionPreview> =>
      build(transaction).catch((error: unknown) => {
        console.error("Could not preview a transaction", error);
        return UNREADABLE;
      }),
  };
}

export type PreviewsModule = ReturnType<typeof createPreviews>;

/** A short description of a transaction, for the activity list. */
export function summaryOf(preview: TransactionPreview): string {
  if (preview.action === "deploy") return "Deploy a contract";
  const total = preview.calls.length + preview.omitted;
  if (total > 1) return `${total} calls`;
  return preview.calls[0]?.method ?? "Transaction";
}

const decodeWallet = createContractCallDecoder(DefaultWalletSpec);

/** A call inside a DefaultWallet root, and the auth tokens it gets. */
interface WalletCall {
  invocation: Invocation;
  tokens: string[];
}

/** A token reference in a wallet call, as the SDK's spec decoder gives it. */
type TokenRef =
  | { case: "Minted"; value: readonly [bigint] }
  | { case: "Returned"; value: { call: bigint; index: bigint } };

/** A token reference in words, such as "Grant 1". */
function tokenLabel(ref: TokenRef): string {
  return ref.case === "Minted"
    ? `Grant ${ref.value[0] + 1n}`
    : `Token ${ref.value.index + 1n} from call ${ref.value.call + 1n}`;
}

/**
 * The calls inside a DefaultWallet root, or null if the wallet cannot read
 * it. `execute` is decoded with the wallet's spec, so the preview also sees
 * the auth tokens that it mints and forwards.
 */
function walletRequests(root: Invocation): {
  action: "execute" | "deploy";
  calls: WalletCall[];
  deployment: TransactionPreview["deployment"];
  mints: AuthTokenNode[];
} | null {
  try {
    const decoded = decodeWallet(root);
    if (decoded?.methodName === "execute") {
      const { mints, calls } = decoded.args as {
        mints: Uint8Array[];
        calls: {
          target: ContractAddress;
          entrypoint: Uint8Array;
          gas_limit: bigint;
          calldata: Uint8Array;
          tokens: TokenRef[];
        }[];
      };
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
        mints: mints.map(decodeAuthTokenNode),
      };
    }
    const requests = decodeDefaultWalletRequests(root);
    if (requests?.wrapper !== "DefaultWallet.deploy") return null;
    const { contract_hash: codeHash, amount } = decoded?.args ?? {};
    if (!(codeHash instanceof Uint8Array) || typeof amount !== "bigint")
      return null;
    return {
      action: "deploy",
      calls: requests.requestedCalls.map((invocation) => ({
        invocation,
        tokens: [],
      })),
      deployment: {
        codeHash: toBase58(codeHash),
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
