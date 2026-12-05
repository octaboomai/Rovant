import { contextBridge, ipcRenderer } from 'electron';

// Theia's own preload must run as well.
//
// Electron allows a single preload per window, so pointing `preload` at this
// file replaced Theia's — and Theia's is what creates the `electronTheiaCore`
// and `electronTheiaFilesystem` bridges its frontend depends on. Without them
// the workbench loads its HTML and then sits on the loading spinner forever,
// which is exactly what happened on first launch of 0.2.6.
//
// Delegating keeps both: Theia's bridges for the framework, `Rovant` for the
// IPC this app adds.
try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('./frontend/preload.js');
} catch (error) {
    console.error('[Rovant] could not load the Theia preload — the workbench will not start:', error);
}

/**
 * Secure IPC bridge — exposes only specific channels to the renderer.
 * The frontend can call window.Rovant.detectToolchain() etc.
 */
contextBridge.exposeInMainWorld('Rovant', {
    detectToolchain: () => ipcRenderer.invoke('Rovant:detect-toolchain'),
    openFolder:      () => ipcRenderer.invoke('Rovant:open-folder'),
    getPlatform:     () => ipcRenderer.invoke('Rovant:get-platform'),

    // Listen for commands from main process
    onCommand: (cb: (cmd: string) => void) =>
        ipcRenderer.on('theia:command', (_e, cmd) => cb(cmd)),
    onOpenFolder: (cb: (folder: string) => void) =>
        ipcRenderer.on('theia:open-folder', (_e, folder) => cb(folder)),

    // ── Self-update ───────────────────────────────────────────────────────────
    // The renderer only ever reads state and asks for an action; all download and
    // install work happens in the main process.
    updateGetState: (): Promise<unknown> => ipcRenderer.invoke('rovant:update:get-state'),
    updateCheck:    (): Promise<unknown> => ipcRenderer.invoke('rovant:update:check'),
    updateInstall:  (): Promise<boolean> => ipcRenderer.invoke('rovant:update:install'),
    updateDismiss:  (): Promise<unknown> => ipcRenderer.invoke('rovant:update:dismiss'),
    onUpdateStatus: (cb: (state: unknown) => void) => {
        const listener = (_e: unknown, state: unknown) => cb(state);
        ipcRenderer.on('rovant:update:status', listener);
        // Return an unsubscribe so the UI can detach cleanly if it is torn down.
        return () => ipcRenderer.removeListener('rovant:update:status', listener);
    },
});
