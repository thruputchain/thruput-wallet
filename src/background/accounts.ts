import { parseSecretSeed, secretSeedToStrkey } from "@thruputchain/client";
import { fromBase64, toBase64 } from "@/shared/bytes";
import { WalletError } from "@/shared/errors";
import type { WalletAccount } from "@/shared/messages";
import {
  deriveSeed,
  generateMnemonic,
  normalizeMnemonic,
  publicIdentity,
} from "./keys";
import type { SessionModule } from "./session";
import type { Store } from "./store";
import {
  checkNewPassword,
  decryptVault,
  deriveKeyForVault,
  deriveVaultKey,
  encryptVault,
  parseEnvelope,
  VAULT_ITERATIONS,
  type VaultEnvelope,
  type VaultKey,
  type VaultSecrets,
} from "./vault";

/** At most 32 accounts, which is also the provider's session limit. */
export const MAX_ACCOUNTS = 32;
const MAX_NAME_LENGTH = 32;

/** Public account data in `storage.local`. It holds no secrets. */
interface AccountsState {
  accounts: WalletAccount[];
  /** The next derivation index. The wallet never reuses an index. */
  nextIndex: number;
  selectedId: string | null;
}

const EMPTY: AccountsState = { accounts: [], nextIndex: 0, selectedId: null };

export interface AccountsOptions {
  store: Store;
  session: SessionModule;
  /** PBKDF2 iterations for new vaults. Tests pass fewer. */
  iterations?: number;
}

/**
 * The vault and the accounts. This module owns the `vault` and `accounts`
 * keys in `storage.local`, and writes them together.
 *
 * Secrets are decrypted only when an operation needs them, with the vault key
 * that the session keeps while the wallet is unlocked.
 */
export function createAccounts({
  store,
  session,
  iterations = VAULT_ITERATIONS,
}: AccountsOptions) {
  const vault = store.item<VaultEnvelope | null>("local", "vault", null);
  const resetListeners = new Set<() => void>();
  const state = store.item<AccountsState>("local", "accounts", EMPTY);

  // Operations that change the vault run one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  function exclusive<R>(task: () => Promise<R>): Promise<R> {
    const run = queue.then(task);
    queue = run.catch(() => undefined);
    return run;
  }

  function envelope(): VaultEnvelope {
    const stored = vault.get();
    if (stored === null)
      throw new WalletError("forbidden", "Create a wallet first");
    return parseEnvelope(stored);
  }

  /** The current vault key, with the salt and iterations of the stored vault. */
  function currentKey(): VaultKey {
    const { kdf } = envelope();
    return {
      raw: session.vaultKey(),
      salt: fromBase64(kdf.salt),
      iterations: kdf.iterations,
    };
  }

  async function secrets(): Promise<VaultSecrets> {
    return decryptVault(envelope(), session.vaultKey());
  }

  function requireUnlocked() {
    if (!session.isUnlocked())
      throw new WalletError("locked", "Unlock the wallet first");
  }

  function find(id: string): WalletAccount {
    const account = state.get().accounts.find((entry) => entry.id === id);
    if (!account) throw new WalletError("invalidInput", "Unknown account");
    return account;
  }

  function checkName(name: string): string {
    const trimmed = name.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_NAME_LENGTH)
      throw new WalletError(
        "invalidInput",
        `Use an account name of 1 to ${MAX_NAME_LENGTH} characters`,
      );
    return trimmed;
  }

  function checkCapacity() {
    if (state.get().accounts.length >= MAX_ACCOUNTS)
      throw new WalletError(
        "invalidInput",
        `A wallet can have at most ${MAX_ACCOUNTS} accounts`,
      );
  }

  /** Throws unless `password` derives the current vault key. */
  async function verifyPassword(password: string) {
    const key = await deriveKeyForVault(password, envelope());
    if (!equalBytes(key.raw, session.vaultKey()))
      throw new WalletError("wrongPassword", "Wrong password");
  }

  function derivedAccount(
    mnemonic: string,
    index: number,
    name: string,
  ): WalletAccount {
    const seed = deriveSeed(mnemonic, index);
    try {
      return {
        id: crypto.randomUUID(),
        name,
        kind: "derived",
        index,
        hidden: false,
        ...publicIdentity(seed),
      };
    } finally {
      seed.fill(0);
    }
  }

  /** The Ed25519 seed of an account, for signing. The caller must zero it. */
  async function seedFor(id: string): Promise<Uint8Array> {
    const account = find(id);
    const current = await secrets();
    if (account.kind === "derived")
      return deriveSeed(current.mnemonic, account.index!);
    const entry = current.imported.find((secret) => secret.id === id);
    if (!entry)
      throw new WalletError(
        "internal",
        "The vault has no key for this account",
      );
    return fromBase64(entry.seed);
  }

  return {
    hasVault: () => vault.get() !== null,

    /** All accounts, including hidden ones. Empty while locked. */
    list(): WalletAccount[] {
      return session.isUnlocked() ? state.get().accounts : [];
    },

    selectedId(): string | null {
      return session.isUnlocked() ? state.get().selectedId : null;
    },

    generateMnemonic,

    /** Create a wallet from a new or restored phrase, then unlock it. */
    create: (phrase: string, password: string) =>
      exclusive(async () => {
        if (vault.get() !== null)
          throw new WalletError("forbidden", "A wallet already exists");
        const started = session.epoch();
        const mnemonic = normalizeMnemonic(phrase);
        checkNewPassword(password);
        const key = await deriveVaultKey(password, undefined, iterations);
        const first = derivedAccount(mnemonic, 0, "Account 1");
        await store.commit(
          vault.write(await encryptVault({ mnemonic, imported: [] }, key)),
          state.write({
            accounts: [first],
            nextIndex: 1,
            selectedId: first.id,
          }),
        );
        // A lock during creation wins: the wallet exists, but stays locked.
        session.assertEpoch(started);
        await session.unlock(key.raw);
      }),

    async unlock(password: string) {
      const started = session.epoch();
      const key = await deriveKeyForVault(password, envelope());
      await decryptVault(envelope(), key.raw);
      // A lock while the password was being checked wins.
      session.assertEpoch(started);
      await session.unlock(key.raw);
    },

    /** Add the next derived account. */
    addAccount: (name?: string) =>
      exclusive(async () => {
        requireUnlocked();
        const started = session.epoch();
        checkCapacity();
        const checkedName = name === undefined ? undefined : checkName(name);
        const { mnemonic } = await secrets();
        const taken = new Set(
          state.get().accounts.map((entry) => entry.address),
        );
        // Skip an index whose key the user already imported, so that no two
        // accounts share an address.
        let index = state.get().nextIndex;
        let account = derivedAccount(mnemonic, index, "");
        while (taken.has(account.address))
          account = derivedAccount(mnemonic, ++index, "");
        account.name = checkedName ?? `Account ${index + 1}`;
        session.assertEpoch(started);
        await state.update((draft) => {
          draft.accounts.push(account);
          draft.nextIndex = index + 1;
          draft.selectedId = account.id;
        });
      }),

    /** Import a single key: an S seed or a base58 seed. */
    importAccount: (secret: string, name?: string) =>
      exclusive(async () => {
        requireUnlocked();
        const started = session.epoch();
        checkCapacity();
        let seed: Uint8Array;
        try {
          seed = parseSecretSeed(secret.trim());
        } catch {
          throw new WalletError(
            "invalidInput",
            "Enter a secret key that starts with S, or a base58 seed",
          );
        }
        try {
          const identity = publicIdentity(seed);
          if (
            state
              .get()
              .accounts.some((entry) => entry.address === identity.address)
          )
            throw new WalletError(
              "invalidInput",
              "This account is already in the wallet",
            );
          const current = await secrets();
          const id = crypto.randomUUID();
          const next = await encryptVault(
            {
              ...current,
              imported: [
                ...current.imported,
                { id, scheme: "ed25519", seed: toBase64(seed) },
              ],
            },
            currentKey(),
          );
          const imported = state
            .get()
            .accounts.filter((entry) => entry.kind === "imported");
          const account: WalletAccount = {
            id,
            name:
              name === undefined
                ? `Imported ${imported.length + 1}`
                : checkName(name),
            kind: "imported",
            hidden: false,
            ...identity,
          };
          session.assertEpoch(started);
          await store.commit(
            vault.write(next),
            state.write({
              ...state.get(),
              accounts: [...state.get().accounts, account],
              selectedId: account.id,
            }),
          );
        } finally {
          seed.fill(0);
        }
      }),

    renameAccount: (id: string, name: string) =>
      exclusive(async () => {
        requireUnlocked();
        find(id);
        const checked = checkName(name);
        await state.update((draft) => {
          draft.accounts.find((entry) => entry.id === id)!.name = checked;
        });
      }),

    /** Hide or show an account. A hidden account keeps its index and key. */
    setHidden: (id: string, hidden: boolean) =>
      exclusive(async () => {
        requireUnlocked();
        find(id);
        const visible = state
          .get()
          .accounts.filter((entry) => !entry.hidden && entry.id !== id);
        if (hidden && visible.length === 0)
          throw new WalletError(
            "invalidInput",
            "Keep at least one account visible",
          );
        await state.update((draft) => {
          draft.accounts.find((entry) => entry.id === id)!.hidden = hidden;
          if (hidden && draft.selectedId === id)
            draft.selectedId = visible[0]!.id;
        });
      }),

    select: (id: string) =>
      exclusive(async () => {
        requireUnlocked();
        if (find(id).hidden)
          throw new WalletError(
            "invalidInput",
            "Show the account before you select it",
          );
        await state.update((draft) => {
          draft.selectedId = id;
        });
      }),

    seedFor,

    async exportMnemonic(password: string): Promise<string> {
      const started = session.epoch();
      await verifyPassword(password);
      const { mnemonic } = await secrets();
      // Never return a secret after a lock.
      session.assertEpoch(started);
      return mnemonic;
    },

    async exportSecret(id: string, password: string): Promise<string> {
      const started = session.epoch();
      await verifyPassword(password);
      const seed = await seedFor(id);
      try {
        session.assertEpoch(started);
        return secretSeedToStrkey(seed);
      } finally {
        seed.fill(0);
      }
    },

    changePassword: (current: string, next: string) =>
      exclusive(async () => {
        requireUnlocked();
        const started = session.epoch();
        checkNewPassword(next);
        await verifyPassword(current);
        const contents = await secrets();
        const key = await deriveVaultKey(next, undefined, iterations);
        const envelope = await encryptVault(contents, key);
        session.assertEpoch(started);
        await vault.set(envelope);
        try {
          await session.replaceKey(key.raw);
        } catch {
          // The new password is saved, but the session still has the old
          // key. Lock, and say that the change took effect.
          await session.lock().catch(() => undefined);
          throw new WalletError(
            "locked",
            "Your password changed. Unlock with the new password.",
          );
        }
      }),

    /** Remove the vault and all accounts. The user can then create or restore. */
    reset: () =>
      exclusive(async () => {
        await session.lock();
        await store.commit(vault.write(null), state.write(EMPTY));
        for (const listener of resetListeners) {
          try {
            listener();
          } catch (error) {
            console.error("A reset listener failed", error);
          }
        }
      }),

    /** Called after the wallet resets, so that site connections end. */
    onReset(listener: () => void) {
      resetListeners.add(listener);
      return () => resetListeners.delete(listener);
    },
  };
}

export type AccountsModule = ReturnType<typeof createAccounts>;

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left[i]! ^ right[i]!;
  return difference === 0;
}
