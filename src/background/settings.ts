import type { AutoLockMinutes } from "@/shared/messages";
import type { Store } from "./store";

export interface Settings {
  autoLockMinutes: AutoLockMinutes;
  /** Show addresses as Stellar Z StrKeys instead of base58. */
  stellarMode: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  autoLockMinutes: 15,
  stellarMode: false,
};

/** User settings in `storage.local`. This module owns the `settings` key. */
export function createSettings(store: Store) {
  const item = store.item<Settings>("local", "settings", DEFAULT_SETTINGS);

  return {
    get: (): Settings => ({ ...DEFAULT_SETTINGS, ...item.get() }),
    setAutoLock: (minutes: AutoLockMinutes) =>
      item.update((settings) => ({ ...settings, autoLockMinutes: minutes })),
    setStellarMode: (enabled: boolean) =>
      item.update((settings) => ({ ...settings, stellarMode: enabled })),
  };
}

export type SettingsModule = ReturnType<typeof createSettings>;
