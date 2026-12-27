import * as v from "valibot";
import type { SerializedError } from "./errors";

/** Auto-lock choices offered in settings, in minutes. */
export const AUTO_LOCK_MINUTES = [5, 15, 60, 240] as const;
export type AutoLockMinutes = (typeof AUTO_LOCK_MINUTES)[number];

/** Public data about one account. It holds no secrets. */
export interface WalletAccount {
  id: string;
  name: string;
  /** `derived` accounts come from the recovery phrase; `imported` ones do not. */
  kind: "derived" | "imported";
  /** The SEP-0005 index of a derived account. */
  index?: number;
  /** Thruput account address, base58. */
  address: string;
  /** Ed25519 public key, base58. */
  publicKey: string;
  hidden: boolean;
}

export type WalletNetworkKind = "futurenet" | "local" | "custom";

/** A network the wallet can use. */
export interface WalletNetwork {
  id: string;
  name: string;
  kind: WalletNetworkKind;
  rpcUrl: string;
  /** Explorer base URL, with `/tx/<hash>` and `/address/<address>` pages. */
  explorerUrl: string | null;
  /** The pinned network hash, base58. Null until Futurenet is first used. */
  networkHash: string | null;
  /** Optional RPC features, such as the `airdrop` faucet. */
  capabilities: "airdrop"[];
}

/** The result of checking a network's RPC endpoint now. */
export type NetworkStatus =
  | { status: "ok"; networkHash: string }
  /** The endpoint has a new identity, usually after a reset. */
  | { status: "changed"; networkHash: string }
  | { status: "unreachable"; message: string };

/** What a UI page needs to know about the wallet to choose a screen. */
export interface WalletState {
  /** Whether a wallet exists. If not, the UI shows onboarding. */
  hasVault: boolean;
  locked: boolean;
  /**
   * The wallet is locked, but could not remove the session key from browser
   * memory. A background restart could unlock it again until a lock succeeds.
   */
  lockIncomplete: boolean;
  autoLockMinutes: AutoLockMinutes;
  /** Whether addresses show as Stellar Z StrKeys instead of base58. */
  stellarMode: boolean;
  /** All accounts, including hidden ones. Empty while locked. */
  accounts: WalletAccount[];
  selectedAccountId: string | null;
  /** The selected network. */
  network: WalletNetwork;
  networks: WalletNetwork[];
}

/** The result of each operation. */
export interface OperationOutputs {
  getState: WalletState;
  lock: WalletState;
  setAutoLock: WalletState;
  setStellarMode: WalletState;
  generateMnemonic: { mnemonic: string };
  createWallet: WalletState;
  unlock: WalletState;
  addAccount: WalletState;
  importAccount: WalletState;
  renameAccount: WalletState;
  setAccountHidden: WalletState;
  selectAccount: WalletState;
  exportMnemonic: { mnemonic: string };
  exportAccountSecret: { secret: string };
  changePassword: WalletState;
  resetWallet: WalletState;
  getNetworkStatus: NetworkStatus;
  selectNetwork: WalletState;
  previewNetwork: {
    rpcUrl: string;
    networkHash: string;
    capabilities: "airdrop"[];
  };
  addNetwork: WalletState;
  removeNetwork: WalletState;
  confirmNetworkReset: WalletState;
  getApproval: ApprovalView;
  decideApproval: null;
  listConnections: SiteConnection[];
  revokeConnection: WalletState;
  getPortfolio: Portfolio;
  addToken: WalletToken;
  removeToken: null;
  requestAirdrop: AirdropResult;
  abandonAirdrop: null;
  prepareSend: PreparedSend;
  confirmSend: SendResult;
  getHistory: HistoryPage;
  listTransactions: WalletTransaction[];
  resendTransaction: null;
  stopTransaction: null;
  clearTransactions: null;
}

/** A token that the user tracks on a network. Its metadata is not verified. */
export interface WalletToken {
  /** Contract address, base58. */
  address: string;
  symbol: string;
  name: string | null;
  decimals: number;
}

/** What the selected account holds on the selected network. */
export interface Portfolio {
  /** The account address, base58. */
  account: string;
  /** The network that the balances are from. */
  networkId: string;
  networkHash: string | null;
  /** The native balance in base units, a decimal string. Null if unknown. */
  native: string | null;
  tokens: (WalletToken & {
    /** The balance in base units, a decimal string. Null if unknown. */
    balance: string | null;
  })[];
  /** Whether the network has a test-token faucet. */
  faucet: boolean;
  /**
   * Whether a faucet request for this account has no known outcome yet. The
   * next request finishes it, and cannot fund twice.
   */
  airdropUnfinished: boolean;
}

/** A transfer from the wallet, as the user enters it. */
export interface SendRequest {
  /** The token's contract address, base58, or null for the native token. */
  token: string | null;
  /** A Z StrKey or base58 address. */
  recipient: string;
  /** A decimal amount, such as "1.5". */
  amount: string;
}

/** A transfer that waits for the user to confirm it. */
export interface PreparedSend {
  id: string;
  /** The recipient, base58. */
  recipient: string;
  /** The amount with its symbol, such as "1.5 tUSDC". */
  amount: string;
  /** The token's contract address, base58, or null for the native token. */
  token: string | null;
  /** The sending account address, base58. */
  account: string;
  /** What the user should know, such as a storage deposit. */
  notes: string[];
  transaction: TransactionSummary;
}

/** A transfer that the wallet sent. */
export interface SendResult {
  /** Transaction hash, base58. */
  hash: string;
  /**
   * False when the wallet cannot tell whether the transfer reached the
   * network. Activity tracks it; check it before you send again.
   */
  confirmed: boolean;
}

/** The outcome of a faucet request. */
export interface AirdropResult {
  /** The amount received, in native base units, a decimal string. */
  amount: string;
}

/** Where each history source continues. Null means the source is done. */
export interface HistoryCursors {
  /** Transactions that the account sent. */
  transactions?: string | null | undefined;
  /** Incoming transfers, by token address (base58). */
  tokens: Record<string, string | null | undefined>;
}

/** The history source of sent transactions, in `HistoryItem.source`. */
export const SENT_SOURCE = "sent";

/** One entry in the account's history, from the chain. */
export type HistoryItem = {
  /**
   * The source that listed it: {@link SENT_SOURCE}, or the address of the
   * token that it received.
   */
  source: string;
} & (
  | {
      kind: "sent";
      /** Transaction hash, base58. */
      hash: string;
      blockHeight: string;
      /** What the transaction asked for, decoded as in previews. */
      summary: string;
      preview: TransactionPreview | null;
      outcome: "succeeded" | "failed" | "unknown";
    }
  | {
      kind: "received";
      hash: string;
      blockHeight: string;
      /** The event's position in its block, so each entry has a key. */
      sequence: number;
      /** The amount with its symbol, such as "1.5 tUSDC". */
      amount: string;
      /** The sender, base58. */
      from: string;
    }
);

/** One page of history, newest first. */
export interface HistoryPage {
  skippedTransfers?: boolean;
  /** The network that the page was read from. */
  networkId: string;
  networkHash: string;
  items: HistoryItem[];
  cursors: HistoryCursors;
  /** Whether a source that did not fail has more. */
  hasMore: boolean;
  /**
   * Sources that the node could not read. Each keeps its cursor, so a
   * reload of the history tries it again.
   */
  unavailable: { source: string; label: string }[];
  /** The oldest block that every source has indexed, a decimal string. */
  oldestBlock: string | null;
}

/** Where a transaction is. Only `pending` can still change. */
export type TransactionState =
  "pending" | "succeeded" | "failed" | "expired" | "unknown";

/** A transaction that the wallet broadcast, for the activity list. */
export interface WalletTransaction {
  networkHash: string;
  /** Transaction hash, base58. */
  hash: string;
  networkId: string;
  /** The signing account address, base58. */
  account: string;
  /** The site that asked for it, or `wallet`. */
  origin: string;
  /**
   * A short description, such as a method name. It can come from a
   * contract's spec, so it is untrusted text.
   */
  summary: string;
  state: TransactionState;
  /** Why the transaction is in its state, when the wallet knows. */
  note: string | null;
  /** Whether the user can send the same bytes again now. */
  resendable: boolean;
  /** Milliseconds since the epoch. */
  createdAt: number;
}

/** A request that waits for the user in the approval window. */
export type ApprovalView =
  ConnectApprovalView | SignApprovalView | OperationApprovalView;

interface ApprovalBase {
  id: string;
  /** The site that asks, from the browser, not from the page. */
  origin: string;
  networkId: string;
}

export interface ConnectApprovalView extends ApprovalBase {
  kind: "connect";
}

/** A site asks the user to sign one transaction. */
export interface SignApprovalView extends ApprovalBase {
  kind: "sign";
  /** The signing account address, base58. */
  account: string;
  transaction: TransactionSummary;
}

/** A site asks the user to sign one `SignedOp` operation. */
export interface OperationApprovalView extends ApprovalBase {
  kind: "operation";
  /** The signing account address, base58. */
  account: string;
  operation: OperationSummary;
}

/**
 * A `SignedOp` operation, typed from the verifying contract's on-chain spec.
 * The site sends only the request's bytes; the type comes from the chain.
 */
export interface OperationSummary {
  /** The contract that verifies the signature and acts on it, base58. */
  verifyingContract: string;
  /** A known name for the verifying contract. */
  contractName: string | null;
  /** The request's type, as the contract's spec names it. */
  requestType: string;
  /** The decoded request. */
  request: string;
  /** The last block at which the operation can execute, a decimal string. */
  expiryHeight: string;
  /**
   * Blocks from the chain tip to the expiry when the wallet read it, a
   * decimal string, or null if unknown.
   */
  blocksLeft: string | null;
  /** The signer's replay guard, a decimal string. */
  nonce: string;
}

/** What the wallet knows about a transaction before it signs it. */
export interface TransactionSummary {
  /** Transaction hash, base58. */
  hash: string;
  /** The root gas limit, a decimal string. It reserves free balance; it is not a fee. */
  computeLimit: string;
  /** The account's free native balance in base units, or null if unknown. */
  freeBalance: string | null;
  /** The last block that can include the transaction, a decimal string. */
  expiryHeight: string;
  /**
   * Blocks from the chain tip to the expiry when the wallet read it, a
   * decimal string, or null if unknown.
   */
  blocksLeft: string | null;
  preview: TransactionPreview;
}

/**
 * What a transaction asks for, in words. Decoding shows the request; it does
 * not prove what a contract does.
 */
export interface TransactionPreview {
  /**
   * `execute` makes calls from the wallet, `deploy` deploys a contract, and
   * `unknown` means the wallet could not read the root call.
   */
  action: "execute" | "deploy" | "unknown";
  calls: CallPreview[];
  /** Calls over the preview's limit, which it does not show. */
  omitted: number;
  /**
   * Decoded calls whose arguments the preview does not show in full: over
   * the argument limit, or with a value cut short.
   */
  incompleteCalls: number;
  /** For `deploy`: the code to deploy, and the native tokens it gets. */
  deployment: { codeHash: string; funding: string } | null;
  /** Hashes of contract code that the transaction attaches, base58. */
  attachedCode: string[];
  /**
   * Authority that the wallet grants in the account's name, as auth tokens
   * that it mints for the calls. Each consumer can use its grant once, in
   * this transaction.
   */
  grants: GrantPreview[];
  /** Grants over the preview's limit, which it does not show. */
  omittedGrants: number;
  /** Some values were cut to fit the preview's size limit. */
  truncated: boolean;
}

/** One call, decoded when the wallet knows the contract's interface. */
export interface CallPreview {
  /** The contract address, base58. */
  contract: string;
  /** A known name for the contract, such as "Native token". */
  contractName: string | null;
  /**
   * `spec` is decoded from the contract's spec on the chain, `builtin` from
   * an interface built into the wallet, and `none` is not decoded.
   */
  source: "spec" | "builtin" | "none";
  /** `Interface.method`, or null when the call is not decoded. */
  method: string | null;
  arguments: { name: string; value: string }[];
  /** The selector and calldata as hex, when the call is not decoded. */
  raw: {
    selector: string;
    calldata: string;
    unsupportedSchema?: number;
  } | null;
  /** The call's gas limit, a decimal string. */
  computeLimit: string;
  /** The auth tokens that the wallet passes to this call, such as "Grant 1". */
  tokens: string[];
}

/** An auth token that the wallet mints in the account's name. */
export interface GrantPreview {
  /**
   * The contract that may use the grant, base58. Null when the wallet
   * cannot read the grant; `payload` then holds its raw bytes.
   */
  consumer: string | null;
  /** A known name for the consumer. */
  consumerName: string | null;
  /** What the grant allows, as the consumer reads it: raw data, as hex. */
  payload: string;
  /** Grants that the consumer passes on when it uses this one. */
  children: GrantPreview[];
}

/** A site connected on the selected network. */
export interface SiteConnection {
  origin: string;
  /** Connected account addresses, base58. */
  accounts: string[];
}

/** A bounded string, so that a page cannot make the background parse huge input. */
const text = (max: number) => v.pipe(v.string(), v.maxLength(max));
const password = text(1024);
const accountId = text(64);
const accountName = text(64);
const networkId = text(64);
const url = text(2048);
const hash = text(64);
const transactionId = v.strictObject({ networkId, networkHash: hash, hash });

/**
 * Every operation that UI pages can ask the background to do, with the schema
 * that the background uses to check its input at run time. Each key must have
 * an entry in {@link OperationOutputs}, and each output must have a key here.
 */
export const operations = {
  getState: v.undefined(),
  lock: v.undefined(),
  setAutoLock: v.strictObject({
    minutes: v.picklist(AUTO_LOCK_MINUTES),
  }),
  setStellarMode: v.strictObject({ enabled: v.boolean() }),
  generateMnemonic: v.undefined(),
  createWallet: v.strictObject({ mnemonic: text(1024), password }),
  unlock: v.strictObject({ password }),
  addAccount: v.strictObject({ name: v.optional(accountName) }),
  importAccount: v.strictObject({
    secret: text(256),
    name: v.optional(accountName),
  }),
  renameAccount: v.strictObject({ id: accountId, name: accountName }),
  setAccountHidden: v.strictObject({ id: accountId, hidden: v.boolean() }),
  selectAccount: v.strictObject({ id: accountId }),
  exportMnemonic: v.strictObject({ password }),
  exportAccountSecret: v.strictObject({ id: accountId, password }),
  changePassword: v.strictObject({ current: password, next: password }),
  resetWallet: v.strictObject({ confirm: v.literal(true) }),
  getNetworkStatus: v.strictObject({ id: v.optional(networkId) }),
  selectNetwork: v.strictObject({ id: networkId }),
  previewNetwork: v.strictObject({ rpcUrl: url }),
  addNetwork: v.strictObject({
    name: text(64),
    rpcUrl: url,
    explorerUrl: v.optional(url),
    networkHash: hash,
  }),
  removeNetwork: v.strictObject({ id: networkId }),
  confirmNetworkReset: v.strictObject({ id: networkId, networkHash: hash }),
  getApproval: v.strictObject({ id: text(64) }),
  decideApproval: v.strictObject({
    id: text(64),
    approve: v.boolean(),
    accountIds: v.optional(v.pipe(v.array(accountId), v.maxLength(32))),
  }),
  listConnections: v.undefined(),
  revokeConnection: v.strictObject({ origin: text(2048) }),
  getPortfolio: v.undefined(),
  addToken: v.strictObject({ address: text(128) }),
  removeToken: v.strictObject({ address: text(64) }),
  requestAirdrop: v.undefined(),
  abandonAirdrop: v.undefined(),
  prepareSend: v.strictObject({
    token: v.nullable(text(64)),
    recipient: text(128),
    amount: text(64),
  }),
  confirmSend: v.strictObject({ id: text(64) }),
  getHistory: v.strictObject({
    /** The account, base58. It must be one of the wallet's accounts. */
    account: text(64),
    cursors: v.optional(
      v.strictObject({
        transactions: v.optional(v.nullable(text(32_768))),
        tokens: v.pipe(
          v.record(text(64), v.optional(v.nullable(text(32_768)))),
          v.check(
            (tokens) => Object.keys(tokens).length <= 64,
            "Too many token cursors",
          ),
        ),
      }),
    ),
  }),
  listTransactions: v.undefined(),
  resendTransaction: transactionId,
  stopTransaction: transactionId,
  clearTransactions: v.strictObject({ account: text(64) }),
} satisfies Record<keyof OperationOutputs, v.GenericSchema>;

export type Operation = keyof typeof operations;

/** Operations that change nothing. Every other operation can change the state. */
export const READ_OPERATIONS: ReadonlySet<Operation> = new Set<Operation>([
  "getState",
  "getNetworkStatus",
  "generateMnemonic",
  "previewNetwork",
  "exportMnemonic",
  "exportAccountSecret",
  "getApproval",
  "listConnections",
  "getPortfolio",
  "getHistory",
  "listTransactions",
]);

/**
 * Operations that do not count as user activity, because pages call them on
 * their own: on a timer, on open, or on focus. They never delay auto-lock.
 */
export const PASSIVE_OPERATIONS: ReadonlySet<Operation> = new Set<Operation>([
  // Pages read the state when they open or get focus, including approval
  // windows that a site opens. Only user actions delay auto-lock.
  "getState",
  "getNetworkStatus",
  "getApproval",
  "getPortfolio",
  "getHistory",
  "listTransactions",
]);

/** The input that a UI page sends for an operation. */
export type OperationInput<O extends Operation> = v.InferInput<
  (typeof operations)[O]
>;

/** The input that a handler receives after the background checks it. */
export type CheckedInput<O extends Operation> = v.InferOutput<
  (typeof operations)[O]
>;

const REQUEST_TYPE = "thruput-wallet/request";

export interface UiRequest<O extends Operation = Operation> {
  type: typeof REQUEST_TYPE;
  op: O;
  input: OperationInput<O>;
}

export type UiResponse<T = unknown> =
  { ok: true; value: T } | { ok: false; error: SerializedError };

export function createUiRequest<O extends Operation>(
  op: O,
  input: OperationInput<O>,
): UiRequest<O> {
  return { type: REQUEST_TYPE, op, input };
}

/** Whether a runtime message is a wallet UI request. It does not check the input. */
export function isUiRequest(message: unknown): message is UiRequest {
  return (
    typeof message === "object" &&
    message !== null &&
    (message as { type?: unknown }).type === REQUEST_TYPE
  );
}

const EVENT_TYPE = "thruput-wallet/event";

/**
 * A notice from the background to open wallet pages. It carries no data:
 * pages read the new state with `getState`.
 */
export interface WalletEvent {
  type: typeof EVENT_TYPE;
  event: "stateChanged";
}

export function createWalletEvent(): WalletEvent {
  return { type: EVENT_TYPE, event: "stateChanged" };
}

export function isWalletEvent(message: unknown): message is WalletEvent {
  return (
    typeof message === "object" &&
    message !== null &&
    (message as { type?: unknown }).type === EVENT_TYPE
  );
}
