import {
  addressFromBase58,
  deriveEntrypointID,
  formatUnits,
  hashContract,
  hashTransaction,
  isThruputError,
  toBase58,
  toHex0x,
  type ContractAddress,
  type CoreThruputClient,
  type Invocation,
  type Transaction,
} from "@thruputchain/client";
import {
  describeDefaultWalletRequests,
  describeSignedOperationRequest,
  getEffectiveContractSpec,
  type SignedOperationDescription,
  type SignedOperationRequestBytes,
  type WalletMint,
  type WalletRequestDescription,
} from "@thruputchain/client/actions";
import {
  createContractCallDecoder,
  ContractTypeKind,
  type ContractField,
  type ContractSpec,
  type ContractTypeDef,
} from "@thruputchain/client/contract";
import {
  DefaultWallet,
  ERC20Spec,
  ERC20PermitSpec,
  InterfaceDiscoverySpec,
  TokenSpec,
  TokenPermitSpec,
} from "@thruputchain/client/contracts";
import { MAX_DEFAULT_WALLET_CALLS } from "@thruputchain/client/provider";
import type { AuthTokenNode } from "@thruputchain/protocol";
import { WalletError } from "@/shared/errors";
import { NATIVE_DECIMALS, NATIVE_SYMBOL, NATIVE_TOKEN } from "@/shared/tokens";
import type {
  CallPreview,
  GrantPreview,
  OperationSummary,
  TransactionPreview,
  TransactionSummary,
  WalletNetwork,
} from "@/shared/messages";
import type { AccountsModule } from "./accounts";
import type { NetworksModule } from "./networks";
import type { TokensModule } from "./tokens";
import {
  createLimits,
  definitionsOf,
  formatBytes,
  formatTypeName,
  formatValue,
} from "./preview-format";

/** A slow balance read must not hold up the review. */
const BALANCE_TIMEOUT_MS = 5_000;
/** The whole preview, with every network read, must finish in this time. */
const PREVIEW_TIMEOUT_MS = 5_000;
/** The longest request type name that an operation's approval shows. */
const MAX_TYPE_NAME_CHARS = 1_024;
/** At most this many arguments show for one call. */
const MAX_ARGUMENTS = 32;
/** At most this many grant nodes show, over every tree. */
const MAX_GRANTS = 32;
/** At most this many attached code hashes show. */
const MAX_ATTACHED = 8;
/** Contracts and tokens that the background remembers, per kind. */
const MAX_CACHED = 128;

/** A method's key: its entrypoint selector. */
const selectorKey = (entrypoint: Iterable<number>) => [...entrypoint].join(",");

/**
 * The standard methods that move tokens, by selector, with the arguments that
 * hold a token amount. Matching the selector, not the name, means only the
 * standard interface gets token formatting.
 */
const AMOUNT_ARGUMENTS = new Map<string, Set<string>>();
const tokenSpecs = [ERC20Spec, ERC20PermitSpec, TokenSpec, TokenPermitSpec];
for (const entry of tokenSpecs.flatMap((spec) => spec.interfaces))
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
  unsupportedSchema?: number;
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

const nativeMethods = new Map<string, Contract>();
const nativeInterfaces = new Set([
  "ERC20",
  "ERC20Permit",
  "ThruputToken",
  "ThruputTokenPermit",
  "ThruputTokenMint",
  "ThruputInterfaceDiscovery",
]);
for (const spec of [...tokenSpecs, InterfaceDiscoverySpec]) {
  const contract = known("builtin", {
    ...spec,
    interfaces: spec.interfaces.filter((entry) =>
      nativeInterfaces.has(entry.name),
    ),
  });
  for (const key of contract.parameters.keys())
    nativeMethods.set(key, contract);
}

/** The preview of a transaction that the wallet cannot read at all. */
const UNREADABLE: TransactionPreview = {
  action: "unknown",
  calls: [],
  omitted: 0,
  incompleteCalls: 0,
  deployment: null,
  attachedCode: [],
  grants: [],
  omittedGrants: 0,
  truncated: false,
};

export interface PreviewsOptions {
  networks: NetworksModule;
  accounts: AccountsModule;
  /** The tracked tokens, whose names label their addresses. */
  tracked?: Pick<TokensModule, "list">;
  /** Types a `SignedOp` request from the chain. Tests replace this. */
  describeOperation?: typeof describeSignedOperationRequest;
  /** An address in decoded values, as the user sees it. Base58 by default. */
  showAddress?: (address: ContractAddress) => string;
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
  tracked,
  describeOperation = describeSignedOperationRequest,
  timeoutMs = PREVIEW_TIMEOUT_MS,
  balanceTimeoutMs = BALANCE_TIMEOUT_MS,
  showAddress = toBase58,
}: PreviewsOptions) {
  const contracts = new Map<string, Promise<Contract>>();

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
    network: WalletNetwork,
    address: ContractAddress,
    context: "root" | "nested",
  ): Promise<Contract> {
    let deployed = false;
    return cached(
      contracts,
      `${network.id}:${network.networkHash}:${context}:${toBase58(address)}`,
      async (signal) => {
        const result = await getEffectiveContractSpec(
          client,
          { address, context },
          { signal },
        );
        // A contract that does not exist yet may be deployed later, so only
        // a selected contract is remembered: a deployment, or the network's
        // default wallet for an account root.
        deployed = result.selection !== null && "contract" in result.selection;
        if (result.artifactSpec?.kind === "spec")
          return known("spec", result.artifactSpec.spec);
        if (result.artifactSpec?.kind === "unsupportedSchema")
          return {
            ...UNKNOWN,
            unsupportedSchema: result.artifactSpec.schemaVersion,
          };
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

  /**
   * The symbol and decimals of a token that the wallet knows on a network:
   * the native token, or a token that the user tracks. A contract's own
   * metadata is never used to label an amount: it could claim any symbol,
   * such as "000 000 USDC", so other amounts show as plain numbers.
   */
  function knownToken(
    network: WalletNetwork,
    address: ContractAddress,
  ): Token | null {
    const base58 = toBase58(address);
    if (base58 === NATIVE_TOKEN)
      return { symbol: NATIVE_SYMBOL, decimals: NATIVE_DECIMALS };
    const token = tracked
      ?.list(network)
      .find((entry) => entry.address === base58);
    return token ? { symbol: token.symbol, decimals: token.decimals } : null;
  }

  /**
   * Names that the user knows on a network, by base58 address: the native
   * token, the tracked tokens and the accounts. A tracked token shows as its
   * symbol and "token", such as "tUSDC token". A symbol cannot claim to be
   * native, so a token cannot pose as the native token, nor as an account.
   */
  function names(network: WalletNetwork): Map<string, string> {
    const map = new Map<string, string>([[NATIVE_TOKEN, "Native token"]]);
    for (const token of tracked?.list(network) ?? [])
      map.set(token.address, `${token.symbol} token`);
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
    const named = names(current);
    const label = (address: ContractAddress) => named.get(toBase58(address));
    let incompleteCalls = 0;

    // Every read ends at the preview's deadline, as not decoded.
    const read = async (call: Invocation, context: "root" | "nested") => {
      if (toBase58(call.invoked_address) === NATIVE_TOKEN)
        return nativeMethods.get(selectorKey(call.entrypoint)) ?? UNKNOWN;
      return (
        (client &&
          (await withTimeout(
            contractAt(client, current, call.invoked_address, context),
            deadline,
          ))) ??
        UNKNOWN
      );
    };

    const describeCall = async (
      call: Invocation,
      context: "root" | "nested",
    ): Promise<CallPreview> => {
      const contract = await read(call, context);
      const view: CallPreview = {
        contract: toBase58(call.invoked_address),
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
        if (contract.unsupportedSchema !== undefined)
          view.raw.unsupportedSchema = contract.unsupportedSchema;
        return view;
      }
      view.source = contract.source;
      view.method = `${limits.name(decoded.interfaceName)}.${limits.name(decoded.methodName)}`;
      const amounts = AMOUNT_ARGUMENTS.get(key);
      const token = amounts ? knownToken(current, call.invoked_address) : null;
      // No await from here to the end, so that the cut count belongs to this
      // call alone.
      const cutsBefore = limits.cuts;
      if (parameters.length > MAX_ARGUMENTS) limits.cut();
      const args = decoded.args ?? {};
      view.arguments = parameters.slice(0, MAX_ARGUMENTS).map((parameter) => {
        const value = args[parameter.name];
        return {
          name: limits.name(parameter.name),
          value:
            token &&
            amounts?.has(parameter.name) &&
            parameter.ty.v === ContractTypeKind.I128 &&
            typeof value === "bigint"
              ? `${formatUnits(value, token.decimals)} ${token.symbol}`
              : formatValue(value, parameter.ty, {
                  limits,
                  definitions: contract.definitions,
                  label,
                  address: showAddress,
                }),
        };
      });
      if (limits.cuts > cutsBefore) incompleteCalls++;
      return view;
    };

    const root = transaction.invocation;
    // An account address does not prove which code runs for it: a network
    // can configure another default wallet. Unwrap the root only when the
    // chain reports the native DefaultWallet.
    const rootContract = await read(root, "root");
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
    const node = (grant: AuthTokenNode): GrantPreview | null => {
      if (shownGrants >= MAX_GRANTS) {
        omittedGrants += countNodes(grant);
        return null;
      }
      shownGrants++;
      return {
        consumer: toBase58(grant.consumer_address),
        consumerName: label(grant.consumer_address) ?? null,
        payload: formatBytes(grant.payload, limits),
        children: grant.child_nodes.map(node).filter((child) => child !== null),
      };
    };
    // A grant that the wallet cannot read still shows, with its bytes.
    const grant = (mint: WalletMint): GrantPreview | null => {
      if (mint.kind === "decoded") return node(mint.node);
      if (shownGrants >= MAX_GRANTS) {
        omittedGrants += 1;
        return null;
      }
      shownGrants++;
      return {
        consumer: null,
        consumerName: null,
        payload: formatBytes(mint.bytes, limits),
        children: [],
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
      incompleteCalls,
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
     * A `SignedOp` operation, typed from the verifying contract's on-chain
     * spec, and the preimage to sign. The request's type comes from the
     * chain, never from the site. Throws `invalidInput` when the spec cannot
     * type the request, and `unavailable` when the network does not answer.
     * `truncated` is true when the request did not fit the preview.
     */
    async summarizeOperation(request: SignedOperationRequestBytes): Promise<{
      summary: OperationSummary;
      preimage: Uint8Array;
      truncated: boolean;
    }> {
      const network = networks.selected();
      let described: SignedOperationDescription;
      try {
        described = await describeOperation(await networks.client(), request, {
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        // The request names a contract that no spec types, or whose spec
        // does not verify: it can never succeed, so the site gets -32602.
        if (isThruputError(error, "signedOperationUntyped"))
          throw new WalletError(
            "invalidInput",
            error.context.reason === "noSpec"
              ? "Signing requires a verifying contract with a readable schema 3 spec."
              : error.message,
          );
        if (isThruputError(error, "contractVerificationFailed"))
          throw new WalletError(
            "invalidInput",
            "The verifying contract's spec does not match its code",
          );
        // The node answered in a form this client cannot read. Neither the
        // request nor the connection is at fault.
        if (isThruputError(error, "rpcValueUnsupported"))
          throw new WalletError(
            "internal",
            "The node's answer is not one this wallet reads",
          );
        // Only a failed read is a network failure: 4900 tells the site that
        // the wallet is gone.
        throw new WalletError(
          "unavailable",
          "Could not read the verifying contract",
        );
      }
      const tip = await quickRead(
        async (client, signal) =>
          (await client.getChainTip({}, { signal })).blockHeight,
      );
      const named = names(network);
      const label = (address: ContractAddress) => named.get(toBase58(address));
      // The name has its own, small budget: a request that fits is not
      // refused because its type's name is long, and the name stays short
      // enough for a heading. A cut name is refused, like a cut request.
      const limits = createLimits();
      const nameLimits = createLimits(MAX_TYPE_NAME_CHARS);
      const text = formatValue(described.request, described.type, {
        limits,
        definitions: definitionsOf(described.spec),
        label,
        address: showAddress,
      });
      return {
        summary: {
          verifyingContract: toBase58(request.verifyingContract),
          contractName: label(request.verifyingContract) ?? null,
          requestType: formatTypeName(described.type, nameLimits),
          request: text,
          expiryHeight: request.blockExpiryHeight.toString(),
          blocksLeft:
            tip === null ? null : (request.blockExpiryHeight - tip).toString(),
          nonce: request.nonce.toString(),
        },
        preimage: described.preimage,
        truncated: limits.truncated || nameLimits.truncated,
      };
    },

    /**
     * What the user reviews before they sign a transaction: its hash,
     * compute limit, the account's free balance, expiry and preview. The
     * balance and the chain tip are null when the node is slow.
     */
    async summarize(
      transaction: Transaction,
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
        hash: toBase58(hashTransaction(transaction)),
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
  if (
    call.method !== "ERC20.transfer" &&
    call.method !== "ThruputToken.transfer"
  )
    return call.method ?? "Transaction";
  const amount = call.arguments.find((arg) => arg.name === "amount")?.value;
  // A known token's amount is a number and its symbol, such as "1.5 tUSDC".
  return amount && /^\d+(\.\d+)? \S/.test(amount)
    ? `Send ${amount}`
    : call.method;
}

/** The nodes in a grant tree. */
function countNodes(node: AuthTokenNode): number {
  return (
    1 + node.child_nodes.reduce((sum, child) => sum + countNodes(child), 0)
  );
}

type TokenRef = WalletRequestDescription["calls"][number]["tokens"][number];

/** A token reference in words, such as "Grant 1". */
function tokenLabel(ref: TokenRef): string {
  return ref.case === "Minted"
    ? `Grant ${ref.value[0] + 1n}`
    : `Token ${ref.value.index + 1n} from call ${ref.value.call + 1n}`;
}

/**
 * The calls and grants inside a DefaultWallet root, as the SDK describes
 * them, or null if the wallet cannot read it.
 */
function walletRequests(root: Invocation): {
  action: "execute" | "deploy";
  calls: { invocation: Invocation; tokens: string[] }[];
  deployment: TransactionPreview["deployment"];
  mints: WalletMint[];
} | null {
  try {
    const described = describeDefaultWalletRequests(root);
    if (!described) return null;
    const calls = described.calls.map(({ invocation, tokens }) => ({
      invocation,
      tokens: tokens.map(tokenLabel),
    }));
    if (described.wrapper === "DefaultWallet.execute")
      return {
        action: "execute",
        calls,
        deployment: null,
        mints: described.mints,
      };
    const { contractHash, amount } = DefaultWallet.v0_1.deploy.decodeArgs(
      root.calldata,
    );
    return {
      action: "deploy",
      calls,
      deployment: {
        codeHash: toBase58(contractHash),
        funding: `${formatUnits(amount, NATIVE_DECIMALS)} ${NATIVE_SYMBOL}`,
      },
      mints: described.mints,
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
