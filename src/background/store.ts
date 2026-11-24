import { browser } from "wxt/browser";
import { WalletError } from "@/shared/errors";

export type StorageAreaName = "local" | "session";

/** One storage key, owned by one background module. */
export interface StoreItem<T> {
  /** The current value. It is frozen; use {@link update} to change it. */
  get(): T;
  set(value: T): Promise<void>;
  /** Change the value. `change` gets a copy that it may edit or replace. */
  update(change: (draft: T) => T | void): Promise<void>;
}

/** Changes `storage.local` from one schema version to the next. */
export type Migration = (
  data: Record<string, unknown>,
) => Record<string, unknown>;

export interface StoreOptions {
  /** `migrations[i]` changes schema version `i + 1` to `i + 2`. */
  migrations?: readonly Migration[];
}

export interface Store {
  /** Register a key. Call this for every key before {@link Store.load}. */
  item<T>(area: StorageAreaName, key: string, fallback: T): StoreItem<T>;
  /** Run migrations, then read every registered key into memory. */
  load(): Promise<void>;
  readonly schemaVersion: number;
}

const SCHEMA_VERSION_KEY = "schemaVersion";
/** Keys that a migration dropped, saved until their removal succeeds. */
const PENDING_REMOVAL_KEY = "pendingRemoval";

/**
 * Storage with an in-memory copy, so that reads are synchronous.
 *
 * Writes go through one queue, so they never interleave. A write saves the new
 * value first and changes memory only after the save succeeds, so a failed
 * write changes nothing.
 */
export function createStore({ migrations = [] }: StoreOptions = {}): Store {
  const schemaVersion = migrations.length + 1;
  const items = new Map<
    string,
    { area: StorageAreaName; key: string; fallback: unknown }
  >();
  const cache = new Map<string, unknown>();
  let loaded = false;
  let queue: Promise<unknown> = Promise.resolve();

  const id = (area: StorageAreaName, key: string) => `${area}:${key}`;

  function enqueue<R>(task: () => Promise<R>): Promise<R> {
    const run = queue.then(task);
    queue = run.catch(() => undefined);
    return run;
  }

  function item<T>(
    area: StorageAreaName,
    key: string,
    fallback: T,
  ): StoreItem<T> {
    const itemId = id(area, key);
    if (loaded) throw new Error(`Register ${itemId} before the store loads`);
    if (items.has(itemId)) throw new Error(`${itemId} is already registered`);
    items.set(itemId, {
      area,
      key,
      fallback: deepFreeze(structuredClone(fallback)),
    });

    const get = (): T => {
      if (!loaded) throw new Error(`Read ${itemId} after the store loads`);
      return cache.get(itemId) as T;
    };

    const update = (change: (draft: T) => T | void) =>
      enqueue(async () => {
        const draft = structuredClone(get());
        const result = change(draft);
        const value = deepFreeze(
          structuredClone(result === undefined ? draft : result),
        );
        await browser.storage[area].set({ [key]: value });
        cache.set(itemId, value);
      });

    return { get, update, set: (value) => update(() => value) };
  }

  async function load() {
    await migrate();
    for (const area of ["local", "session"] as const) {
      const registered = [...items.values()].filter(
        (entry) => entry.area === area,
      );
      const values = await browser.storage[area].get(
        registered.map((entry) => entry.key),
      );
      for (const entry of registered) {
        const value = values[entry.key];
        cache.set(
          id(area, entry.key),
          value === undefined ? entry.fallback : deepFreeze(value),
        );
      }
    }
    loaded = true;
  }

  async function migrate() {
    const pending = (await browser.storage.local.get(PENDING_REMOVAL_KEY))[
      PENDING_REMOVAL_KEY
    ];
    if (Array.isArray(pending))
      await removeDropped(pending.filter((key) => typeof key === "string"));
    const data = await browser.storage.local.get(null);
    // Migrations never see the removal list. If removal failed again, the
    // list stays and the next start retries it.
    delete data[PENDING_REMOVAL_KEY];
    const stored = data[SCHEMA_VERSION_KEY];
    if (stored === undefined) {
      // A new install, or data from before versions existed, which is version 1.
      const version = Object.keys(data).length === 0 ? schemaVersion : 1;
      return runMigrations(data, version);
    }
    if (typeof stored !== "number" || !Number.isInteger(stored) || stored < 1)
      throw new WalletError(
        "internal",
        "Wallet storage has an invalid schema version",
      );
    if (stored > schemaVersion)
      throw new WalletError(
        "internal",
        "Wallet storage is from a newer version of the wallet. Update the wallet.",
      );
    return runMigrations(data, stored);
  }

  async function runMigrations(data: Record<string, unknown>, from: number) {
    let next = data;
    for (let version = from; version < schemaVersion; version++)
      next = migrations[version - 1]!(structuredClone(next));
    if (from === schemaVersion && data[SCHEMA_VERSION_KEY] === schemaVersion)
      return;
    const removed = Object.keys(data).filter((key) => !(key in next));
    // One write saves the new data, the version and the keys to remove, so a
    // failed removal can finish on the next start.
    await browser.storage.local.set({
      ...next,
      [SCHEMA_VERSION_KEY]: schemaVersion,
      ...(removed.length > 0 && { [PENDING_REMOVAL_KEY]: removed }),
    });
    if (removed.length > 0) await removeDropped(removed);
  }

  /** Remove keys that a migration dropped. A failure only delays removal. */
  async function removeDropped(keys: string[]) {
    try {
      await browser.storage.local.remove([...keys, PENDING_REMOVAL_KEY]);
    } catch (error) {
      console.warn("Could not remove old wallet data; will retry", error);
    }
  }

  return { item, load, schemaVersion };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
