import { WalletError } from "@/shared/errors";
import type { WalletState } from "@/shared/messages";
import type { AccountsModule } from "./accounts";
import type { AirdropsModule } from "./airdrops";
import type { HistoryModule } from "./history";
import type { ApprovalsModule } from "./approvals";
import type { NetworksModule } from "./networks";
import type { ProviderModule } from "./provider";
import type { Handlers } from "./router";
import type { SessionModule } from "./session";
import type { SendsModule } from "./sends";
import type { SettingsModule } from "./settings";
import type { TokensModule } from "./tokens";
import type { TransactionsModule } from "./transactions";

export interface HandlerDeps {
  accounts: AccountsModule;
  approvals: ApprovalsModule;
  networks: NetworksModule;
  provider: ProviderModule;
  session: SessionModule;
  settings: SettingsModule;
  transactions: TransactionsModule;
  tokens: TokensModule;
  airdrops: AirdropsModule;
  sends: SendsModule;
  history: HistoryModule;
}

/** The background side of every UI operation. */
export function createHandlers({
  accounts,
  approvals,
  networks,
  provider,
  session,
  settings,
  transactions,
  tokens,
  airdrops,
  sends,
  history,
}: HandlerDeps): Handlers {
  const state = (): WalletState => ({
    hasVault: accounts.hasVault(),
    locked: !session.isUnlocked(),
    lockIncomplete: session.lockIncomplete(),
    autoLockMinutes: settings.get().autoLockMinutes,
    stellarMode: settings.get().stellarMode,
    accounts: accounts.list(),
    selectedAccountId: accounts.selectedId(),
    network: networks.selected(),
    networks: networks.list(),
  });

  /** Throw `locked` unless the wallet is unlocked. */
  const requireUnlocked = () => {
    if (!session.isUnlocked())
      throw new WalletError("locked", "Unlock the wallet first");
  };

  /** The selected account's address. Throws while the wallet is locked. */
  const selectedAddress = (): string => {
    const account = accounts
      .list()
      .find((entry) => entry.id === accounts.selectedId());
    if (!account) throw new WalletError("locked", "Unlock the wallet first");
    return account.address;
  };

  /** Run a change, then return the new state. */
  const andState =
    <I>(change: (input: I) => Promise<unknown>) =>
    async (input: I) => {
      await change(input);
      return state();
    };

  return {
    getState: async () => state(),
    lock: andState(() => session.lock()),
    setAutoLock: andState(async ({ minutes }) => {
      await settings.setAutoLock(minutes);
      await session.restartTimer();
    }),
    setStellarMode: andState(({ enabled }) => settings.setStellarMode(enabled)),
    generateMnemonic: async () => ({ mnemonic: accounts.generateMnemonic() }),
    createWallet: andState(({ mnemonic, password }) =>
      accounts.create(mnemonic, password),
    ),
    unlock: andState(({ password }) => accounts.unlock(password)),
    addAccount: andState(({ name }) => accounts.addAccount(name)),
    importAccount: andState(({ secret, name }) =>
      accounts.importAccount(secret, name),
    ),
    renameAccount: andState(({ id, name }) => accounts.renameAccount(id, name)),
    setAccountHidden: andState(({ id, hidden }) =>
      accounts.setHidden(id, hidden),
    ),
    selectAccount: andState(({ id }) => accounts.select(id)),
    exportMnemonic: async ({ password }) => ({
      mnemonic: await accounts.exportMnemonic(password),
    }),
    exportAccountSecret: async ({ id, password }) => ({
      secret: await accounts.exportSecret(id, password),
    }),
    changePassword: andState(({ current, next }) =>
      accounts.changePassword(current, next),
    ),
    resetWallet: andState(() => accounts.reset()),
    getNetworkStatus: ({ id }) => networks.status(id),
    selectNetwork: andState(({ id }) => networks.select(id)),
    previewNetwork: ({ rpcUrl }) => networks.preview(rpcUrl),
    addNetwork: andState((input) => networks.add(input)),
    removeNetwork: andState(({ id }) => networks.remove(id)),
    confirmNetworkReset: andState(({ id, networkHash }) =>
      networks.confirmReset(id, networkHash),
    ),
    getApproval: async ({ id }) => approvals.view(id),
    decideApproval: async ({ id, approve, accountIds }) => {
      if (!approve) approvals.reject(id);
      else {
        requireUnlocked();
        approvals.approve(id, accountIds ?? []);
      }
      return null;
    },
    listConnections: async () => {
      requireUnlocked();
      return provider
        .list()
        .map(({ origin, accounts }) => ({ origin, accounts }));
    },
    revokeConnection: andState(({ origin }) => provider.revoke(origin)),
    getPortfolio: async () => {
      const account = selectedAddress();
      const balances = await tokens.balances(account);
      // The balances carry their network, so the page can tell if the
      // selection changed meanwhile.
      if (selectedAddress() !== account)
        throw new WalletError("stale", "The account changed. Try again.");
      return {
        account,
        ...balances,
        faucet: airdrops.available(),
        airdropUnfinished: airdrops.hasUnfinished(account),
      };
    },
    addToken: async ({ address }) => {
      selectedAddress();
      const started = session.epoch();
      return tokens.add(address, () => session.assertEpoch(started));
    },
    removeToken: async ({ address }) => {
      selectedAddress();
      await tokens.remove(address);
      return null;
    },
    requestAirdrop: async () => {
      const started = session.epoch();
      return airdrops.request(selectedAddress(), () =>
        session.assertEpoch(started),
      );
    },
    abandonAirdrop: async () => {
      await airdrops.abandon(selectedAddress());
      return null;
    },
    prepareSend: (request) => sends.prepare(request),
    confirmSend: ({ id }) => sends.confirm(id),
    getHistory: ({ account, cursors }) => {
      // The page names the account it is for, so a page that a switch
      // overtakes cannot show under another account.
      if (!accounts.list().some((entry) => entry.address === account))
        throw new WalletError("invalidInput", "Unknown account");
      return history.page(account, cursors);
    },
    listTransactions: async () => {
      requireUnlocked();
      return transactions.list(networks.selected().id);
    },
    resendTransaction: async ({ hash }) => {
      // A broadcast needs an unlocked session, as approvals do. A lock while
      // the wallet connects stops it.
      requireUnlocked();
      const started = session.epoch();
      await transactions.resend(hash, () => session.assertEpoch(started));
      return null;
    },
    stopTransaction: async ({ hash }) => {
      requireUnlocked();
      await transactions.stop(hash);
      return null;
    },
    clearTransactions: async ({ account }) => {
      requireUnlocked();
      await transactions.clearFinished(networks.selected().id, account);
      return null;
    },
  };
}
