import type { WalletState } from "@/shared/messages";
import type { Handlers } from "./router";
import type { SessionModule } from "./session";
import type { SettingsModule } from "./settings";

export interface HandlerDeps {
  session: SessionModule;
  settings: SettingsModule;
}

/** The background side of every UI operation. */
export function createHandlers({ session, settings }: HandlerDeps): Handlers {
  const state = (): WalletState => ({
    locked: !session.isUnlocked(),
    autoLockMinutes: settings.get().autoLockMinutes,
  });

  return {
    getState: async () => state(),
    lock: async () => {
      await session.lock();
      return state();
    },
    setAutoLock: async ({ minutes }) => {
      await settings.setAutoLock(minutes);
      await session.restartTimer();
      return state();
    },
  };
}
