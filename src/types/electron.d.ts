import type {IpcChannels} from '../../electron/ipc/channels.ts';

export interface WindowControls {
  minimize: () => Promise<void>;
  maximize: () => Promise<void>;
  unmaximize: () => Promise<void>;
  close: () => Promise<void>;
  isMaximized: () => Promise<boolean>;
  platform: () => Promise<string>;
  onMaximizedChange: (callback: (isMaximized: boolean) => void) => (() => void);
}

declare global {
  interface Window {
    // Optional: only present in the real Electron runtime (exposed by
    // electron/preload.ts). In dev:web (browser-only, no main process) this is
    // `undefined`, so consumers must guard before use. src/lib/electron-api.ts
    // centralizes that guard for IPC.
    electron?: {
      invoke: <T extends keyof IpcChannels>(
        channel: T,
        ...args: Parameters<IpcChannels[T]>
      ) => Promise<ReturnType<IpcChannels[T]>>;
      on: (channel: string, callback: (...args: unknown[]) => void) => () => void;
      windowControls: WindowControls;
    };
  }
}

export {};
