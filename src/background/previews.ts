import {
  addressToStrkey,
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
  type ContractSpec,
  type ContractTypeDef,
} from "@thruputchain/client/contract";
import {
  DefaultWalletSpec,
  ERC20Metadata,
  ERC20Spec,
} from "@thruputchain/client/contracts";
import { MAX_DEFAULT_WALLET_CALLS } from "@thruputchain/client/provider";
import { NATIVE_TOKEN_ADDRESS } from "@thruputchain/protocol";
import type { CallPreview, TransactionPreview } from "@/shared/messages";
import type { AccountsModule } from "./accounts";
import type { NetworksModule } from "./networks";
import {
  createBudget,
  definitionsOf,
  formatBytes,
  formatValue,
  type Budget,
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
/** ERC20 arguments that hold a token amount. */
const AMOUNT_ARGUMENTS = new Set(["amount", "difference"]);

/** What the wallet knows about a contract's interface. */
interface Contract {
  source: CallPreview["source"];
  spec: ContractSpec | null;
  /** Whether the contract is a DefaultWallet. */
  wallet: boolean;
  decode: ReturnType<typeof createContractCallDecoder> | null;
  definitions: ReadonlyMap<string, ContractTypeDef>;
}

interface Token {
  symbol: string;
  decimals: number;
}

const UNKNOWN: Contract = {
  source: "none",
  spec: null,
  wallet: false,
  decode: null,
  definitions: new Map(),
};

function known(
  source: CallPreview["source"],
  spec: ContractSpec,
  wallet = false,
): Contract {
  return {
    source,
    spec,
    wallet,
    decode: createContractCallDecoder(spec),
    definitions: definitionsOf(spec),
  };
}

const NATIVE_TOKEN_CONTRACT = known("builtin", ERC20Spec);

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

  /** Remember a read, but forget it if it fails, and keep the cache small. */
  function cached<T>(
    cache: Map<string, Promise<T>>,
    key: string,
    read: () => Promise<T>,
    keep: (value: T) => boolean,
  ): Promise<T> {
    const existing = cache.get(key);
    if (existing) return existing;
    const pending = read();
    cache.set(key, pending);
    if (cache.size > MAX_CACHED)
      cache.delete(cache.keys().next().value as string);
    pending.then(
      (value) => {
        if (!keep(value)) cache.delete(key);
      },
      () => cache.delete(key),
    );
    return pending;
  }

  function contractAt(
    client: CoreThruputClient,
    networkHash: string,
    address: ContractAddress,
    context: "root" | "nested",
    signal: AbortSignal,
  ): Promise<Contract> {
    if (toBase58(address) === NATIVE_TOKEN)
      return Promise.resolve(NATIVE_TOKEN_CONTRACT);
    let deployed = false;
    return cached(
      contracts,
      `${networkHash}:${context}:${toBase58(address)}`,
      async () => {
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
    signal: AbortSignal,
  ): Promise<Token | null> {
    if (toBase58(address) === NATIVE_TOKEN)
      return Promise.resolve({
        symbol: NATIVE_SYMBOL,
        decimals: NATIVE_DECIMALS,
      });
    return cached(
      tokens,
      `${networkHash}:${toBase58(address)}`,
      async () => {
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
        return { symbol: symbol.value.slice(0, 16), decimals: places };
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

  async function describe(
    transaction: Transaction,
  ): Promise<TransactionPreview> {
    const budget = createBudget();
    const signal = AbortSignal.timeout(timeoutMs);
    const networkHash = networks.selected().networkHash ?? "";
    const named = names();
    const label = (address: ContractAddress) => named.get(toBase58(address));
    const client = await withTimeout(networks.client(), signal);

    // Every read ends at the preview's deadline, as not decoded.
    const read = async (address: ContractAddress, context: "root" | "nested") =>
      (client &&
        (await withTimeout(
          contractAt(client, networkHash, address, context, signal),
          signal,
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
      };
      let decoded: ReturnType<NonNullable<Contract["decode"]>> = null;
      try {
        decoded = contract.decode?.(call) ?? null;
      } catch {
        // Calldata that does not match the spec shows as raw data.
      }
      if (!decoded) {
        view.raw = {
          selector: toHex0x(call.entrypoint),
          calldata: formatBytes(call.calldata, budget),
        };
        return view;
      }
      view.source = contract.source;
      view.method = budget.text(
        `${decoded.interfaceName}.${decoded.methodName}`,
      );
      const parameters =
        contract.spec?.interfaces
          .find(
            (entry) =>
              entry.name === decoded.interfaceName &&
              entry.vers === decoded.interfaceVersion,
          )
          ?.methods.find((method) => method.name === decoded.methodName)
          ?.args ?? [];
      const token =
        decoded.interfaceName === "ERC20" && client
          ? await withTimeout(
              tokenAt(client, networkHash, call.invoked_address, signal),
              signal,
            )
          : null;
      const args = decoded.args ?? {};
      view.arguments = parameters.slice(0, MAX_ARGUMENTS).map((parameter) => {
        const value = args[parameter.name];
        return {
          name: budget.text(parameter.name),
          value:
            token &&
            AMOUNT_ARGUMENTS.has(parameter.name) &&
            typeof value === "bigint"
              ? budget.text(
                  `${formatUnits(value, token.decimals)} ${token.symbol}`,
                )
              : formatValue(value, parameter.ty, {
                  budget,
                  definitions: contract.definitions,
                  label,
                }),
        };
      });
      return view;
    };

    const root = transaction.invocation;
    const rootContract = await read(root.invoked_address, "root");
    const unwrapped = rootContract.wallet ? walletRequests(root, budget) : null;
    const calls = unwrapped?.calls ?? [root];
    const shown = calls.slice(0, MAX_DEFAULT_WALLET_CALLS);
    const attached = transaction.contracts_to_deploy;
    const previews = await Promise.all(
      shown.map((call) => describeCall(call, unwrapped ? "nested" : "root")),
    );
    return {
      action: unwrapped?.action ?? "unknown",
      calls: previews,
      omitted: calls.length - shown.length,
      deployment: unwrapped?.deployment ?? null,
      attachedCode: attached
        .slice(0, MAX_ATTACHED)
        .map((contract) => toBase58(hashContract(contract))),
      truncated: budget.truncated || attached.length > MAX_ATTACHED,
    };
  }

  return { describe };
}

export type PreviewsModule = ReturnType<typeof createPreviews>;

const decodeWallet = createContractCallDecoder(DefaultWalletSpec);

/** The calls inside a DefaultWallet root, or null if it is malformed. */
function walletRequests(root: Invocation, budget: Budget) {
  try {
    const requests = decodeDefaultWalletRequests(root);
    if (!requests) return null;
    if (requests.wrapper === "DefaultWallet.execute")
      return {
        action: "execute" as const,
        calls: requests.requestedCalls,
        deployment: null,
      };
    const args = decodeWallet(root)?.args ?? {};
    const { contract_hash: codeHash, amount } = args;
    return {
      action: "deploy" as const,
      calls: requests.requestedCalls,
      deployment:
        codeHash instanceof Uint8Array && typeof amount === "bigint"
          ? {
              codeHash: toBase58(codeHash),
              funding: budget.text(
                `${formatUnits(amount, NATIVE_DECIMALS)} ${NATIVE_SYMBOL}`,
              ),
            }
          : null,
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
