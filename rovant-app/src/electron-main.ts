/**
 * Rovant — Electron main process
 * Fixes applied:
 *  1. Spawns Theia backend before opening window (was missing entirely)
 *  2. Uses electron-updater (works Linux/Win/Mac — electron built-in crashes on Linux)
 *  3. org placeholder replaced with octaboomai/rovant
 *  4. First-run Python package setup (pymavlink/pyulog/numpy)
 *  5. WSL2 ROS 2 detection on Windows
 *  6. Port conflict auto-resolution
 *  7. Clean process teardown on quit
 */
import {
    app, BrowserWindow, dialog, Menu, nativeTheme,
    shell, Tray, nativeImage, ipcMain
} from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as http from 'http';
import { spawn, ChildProcess } from 'child_process';
import { waitForPort, findFreePort, safeExec } from './utils';

// electron-updater is not an Electron builtin and is not bundled into this file
// — it is vendored under resources/updater (see electron-builder.js). A static
// import made a missing copy fatal: the packaged app died on startup with
// "Cannot find module 'electron-updater'" before the window ever opened.
// Resolve it defensively: prefer the vendored copy, fall back to a normal
// require in development, and disable the updater rather than crash if neither
// is present.
type AutoUpdaterLike = {
    autoDownload: boolean;
    autoInstallOnAppQuit: boolean;
    logger: unknown;
    on(event: string, cb: (...args: any[]) => void): void;
    checkForUpdates(): Promise<unknown>;
    downloadUpdate(): Promise<unknown>;
    quitAndInstall(immediate?: boolean, restart?: boolean): void;
    setFeedURL?(options: { provider: string; url: string }): void;
};

function loadAutoUpdater(): AutoUpdaterLike | undefined {
    const candidates = [
        path.join(process.resourcesPath || '', 'updater', 'node_modules', 'electron-updater'),
        'electron-updater',
    ];
    for (const candidate of candidates) {
        try {
            const mod = require(candidate) as { autoUpdater?: AutoUpdaterLike };
            if (mod?.autoUpdater) {
                return mod.autoUpdater;
            }
        } catch {
            // try the next candidate
        }
    }
    console.warn('[Rovant] electron-updater not found — in-app updates are disabled');
    return undefined;
}


// Resolved lazily in setupAutoUpdater(). Calling it at module scope was a
// temporal-dead-zone bug: TypeScript emits statements in source order, so the
// call ran before `const path = require('path')` was initialised and threw
// "Cannot access 'path' before initialization" at startup.
let autoUpdater: AutoUpdaterLike | undefined;
const isDev  = process.env['NODE_ENV'] === 'development';
const APP_NAME    = 'Rovant';
const APP_VERSION = app.getVersion();
const THEIA_PORT  = 3001;   // internal port — user never sees this
const SETUP_FLAG  = path.join(app.getPath('userData'), 'setup-v1.json');

let mainWindow:   BrowserWindow | null = null;
let splashWindow: BrowserWindow | null = null;
let tray:         Tray | null = null;
let theiaProcess: ChildProcess | null = null;
let isQuitting    = false;

// ── Single instance ───────────────────────────────────────────────────────────
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); process.exit(0); }
app.on('second-instance', () => {
    if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
    }
});

// ── App ready ─────────────────────────────────────────────────────────────────
app.whenReady().then(async () => {
    nativeTheme.themeSource = 'dark';
    showSplash();

    try {
        // FIX #1: Start Theia backend FIRST, then open window
        if (!isDev) {
            await startTheiaBackend();
        }
        await firstRunSetup();   // Python packages, workspace dir
        await createWindow();
    } catch (err: any) {
        dialog.showErrorBox('Rovant failed to start', err.message || String(err));
        app.quit();
        return;
    }

    try {
        setupTray();
        setupMenu();
        setupAutoUpdater();
        setupIPC();
    } catch (error) {
        // A failure in any of these must not strand the splash on top of the UI.
        console.error('[Rovant] post-window setup failed:', error);
    } finally {
        splashWindow?.close();
        splashWindow = null;
    }
});

/**
 * Resolve a file that ships inside resources/.
 *
 * Packaged: process.resourcesPath IS resources/ — walking `__dirname/../resources`
 * from inside app.asar lands nowhere, which is why the splash and icon silently
 * failed to load in a release build.
 * Dev:      resources/ sits two levels above lib/backend.
 */
function resourcePath(...parts: string[]): string {
    const packaged = path.join(process.resourcesPath || '', ...parts);
    if (fs.existsSync(packaged)) return packaged;
    return path.join(__dirname, '..', '..', 'resources', ...parts);
}

// ── Splash screen (shown while backend starts) ─────────────────────────────────
function showSplash(): void {
    const splashPath = resourcePath('splash.html');
    if (!fs.existsSync(splashPath)) return;

    splashWindow = new BrowserWindow({
        width: 380, height: 280,
        frame: false, transparent: true,
        resizable: false, alwaysOnTop: true,
        skipTaskbar: true,
        webPreferences: { nodeIntegration: false, contextIsolation: true },
    });
    splashWindow.loadFile(splashPath);
    splashWindow.center();
    // An always-on-top transparent window is invisible but still receives mouse
    // events, so if it ever fails to close it silently eats every click in the
    // centre of the screen — which is where the workspace-trust dialog puts its
    // buttons. Make it click-through so it can never block the app underneath.
    splashWindow.setIgnoreMouseEvents(true);
}

// ── Backend process diagnostics ───────────────────────────────────────────────
const backendLogTail: string[] = [];
const THEIA_BOOT_TIMEOUT_MS = 60_000;

function backendLogPath(): string {
    return path.join(app.getPath('userData'), 'logs', 'backend.log');
}

function openBackendLog(): fs.WriteStream | undefined {
    try {
        const dir = path.join(app.getPath('userData'), 'logs');
        fs.mkdirSync(dir, { recursive: true });
        return fs.createWriteStream(backendLogPath(), { flags: 'a' });
    } catch {
        return undefined;
    }
}

// ── FIX #1: Spawn Theia backend and wait for it ───────────────────────────────
async function startTheiaBackend(): Promise<void> {
    // This file compiles to rovant-app/lib/electron-main.js, so the Theia backend
    // bundle sits beside it at lib/backend/main.js. The previous '..' assumed the
    // main lived one level deeper, which is why the packaged app never used it.
    const backendMain = path.join(__dirname, 'backend', 'main.js');
    if (!fs.existsSync(backendMain)) {
        throw new Error(`Theia backend not found at ${backendMain}. Run: yarn build:prod`);
    }

    // Find a free port (retry if 3001 is taken)
    const port = await findFreePort(THEIA_PORT);

    const env = {
        ...process.env,
        // CRITICAL: without this, process.execPath (the Electron binary) launches a
        // second GUI window instead of a Node backend, and the app dies silently.
        ELECTRON_RUN_AS_NODE: '1',
        THEIA_ELECTRON_WINDOW_OPTIONS: JSON.stringify({ backgroundColor: '#07090d' }),
        // Point clangd at the bundled binary
        PATH: [
            path.join(process.resourcesPath, 'clangd'),
            path.join(process.resourcesPath, 'pyright', 'node_modules', '.bin'),
            process.env['PATH'] || '',
        ].join(process.platform === 'win32' ? ';' : ':'),
    };

    theiaProcess = spawn(process.execPath, [
        backendMain,
        '--hostname=127.0.0.1',
        `--port=${port}`,
        `--root-dir=${defaultWorkspace()}`,
    ], {
        env,
        // stdout MUST be piped AND drained. With `stdio: 'pipe'` and nothing reading
        // stdout, the backend blocks once the OS pipe buffer fills (~64 KB Linux,
        // ~4 KB Windows) and never reaches the point of listening — which surfaced
        // as "port did not open" after the full timeout.
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Keep the tail of the backend's output so a failed boot can say WHY.
    backendLogTail.length = 0;
    const backendLog = openBackendLog();
    const record = (stream: string, chunk: Buffer): void => {
        const text = chunk.toString();
        for (const line of text.split(/\r?\n/)) {
            const trimmed = line.trimEnd();
            if (!trimmed) continue;
            backendLogTail.push(trimmed);
            if (backendLogTail.length > 40) backendLogTail.shift();
            backendLog?.write(`[${stream}] ${trimmed}\n`);
        }
    };
    theiaProcess.stdout?.on('data', (d: Buffer) => record('out', d));
    theiaProcess.stderr?.on('data', (d: Buffer) => record('err', d));
    backendLog?.write(`\n=== backend start ${new Date().toISOString()} port=${port} ===\n`);

    // A plain `let` assigned only inside a callback is narrowed to `undefined` by TS,
    // so the state lives in an object the compiler cannot narrow away.
    const exitState: { code?: number | null; signal?: NodeJS.Signals | null } = {};
    theiaProcess.on('error', err => console.error('[Rovant backend]', err));
    theiaProcess.on('exit', (code, signal) => { exitState.code = code; exitState.signal = signal; });

    // Wait for the port, but fail fast if the backend dies instead of burning 45 s.
    const deadline = Date.now() + THEIA_BOOT_TIMEOUT_MS;
    while (Date.now() < deadline) {
        if (exitState.code !== undefined) {
            backendLog?.end();
            throw new Error(
                `Theia backend exited (code ${exitState.code}, signal ${exitState.signal}) before opening port ${port}.` +
                (backendLogTail.length ? `\n\nLast output:\n${backendLogTail.slice(-12).join('\n')}` : '')
            );
        }
        try {
            await waitForPort(port, 1_500);
            backendLog?.write(`=== backend ready on ${port} ===\n`);
            backendLog?.end();
            (app as any)._theiaPort = port;   // share port with createWindow
            return;
        } catch {
            /* not up yet — keep waiting until the deadline */
        }
    }

    backendLog?.end();
    throw new Error(
        `Theia backend did not open port ${port} within ${THEIA_BOOT_TIMEOUT_MS / 1000}s.` +
        (backendLogTail.length ? `\n\nLast output:\n${backendLogTail.slice(-12).join('\n')}` : '') +
        `\n\nFull log: ${backendLogPath()}`
    );
}


// ── First-run Python package setup ────────────────────────────────────────────
async function firstRunSetup(): Promise<void> {
    retireBrokenPlugins();

    // Create workspace dir
    const ws = defaultWorkspace();
    if (!fs.existsSync(ws)) fs.mkdirSync(ws, { recursive: true });

    // A package list, not a boolean. The old flag recorded only "done", so any
    // profile that ran a build before debugpy was added would skip this forever
    // and still report "Timed out waiting for launcher to connect".
    const required = 'pymavlink pyulog numpy debugpy';

    try {
        const flag = JSON.parse(fs.readFileSync(SETUP_FLAG, 'utf8'));
        if (flag.pythonPackages && flag.packages === required) return;
    } catch { /* first run */ }

    // Try to install Python packages silently in background
    const pip = process.platform === 'win32' ? 'pip' : 'pip3';
    // debugpy is the Python debug adapter (see python-debug-adapter.ts).
    // Without it `python -m debugpy.adapter` exits immediately and Theia
    // waits out its full timeout before reporting "Timed out waiting for
    // launcher to connect".
    const pkgs = required;
    try {
        await safeExec(`${pip} install ${pkgs} --break-system-packages -q 2>&1`, { timeout: 90_000 });
    } catch {
        try {
            await safeExec(`${pip} install ${pkgs} -q 2>&1`, { timeout: 90_000 });
        } catch {
            console.warn('[Rovant] pip install failed — user will see manual instructions in toolchain tab');
        }
    }

    // Mark done regardless — don't block startup on pip failure
    fs.writeFileSync(SETUP_FLAG, JSON.stringify({ pythonPackages: true, packages: required, ts: Date.now() }));
}

// ── Retire plugins that earlier builds deployed and this build no longer ships ──
/**
 * ms-python.vscode-python-envs arrived via a stale `theiaPlugins` entry in an
 * earlier build. It does not work against Theia 1.76: its `configure` request
 * never resolves, so every startup waited 30s and logged
 *
 *   Request 'configure' timed out after 30000ms
 *
 * and its debug configuration produced "& was unexpected at this time" in cmd.
 * Removing it from the build does not remove the copy already deployed into the
 * profile, so move it out of the scan path once. Moved, not deleted — this is
 * the user's profile and a mistake here should be recoverable.
 */
function retireBrokenPlugins(): void {
    const deployed = path.join(os.homedir(), '.theia', 'deployedPlugins');
    if (!fs.existsSync(deployed)) return;

    const retired = path.join(app.getPath('userData'), 'retired-plugins');
    const stale = ['ms-python.vscode-python-envs'];

    let entries: string[] = [];
    try {
        entries = fs.readdirSync(deployed);
    } catch {
        return;
    }

    for (const entry of entries) {
        if (!stale.some(prefix => entry.startsWith(prefix))) continue;
        try {
            fs.mkdirSync(retired, { recursive: true });
            fs.renameSync(path.join(deployed, entry), path.join(retired, entry));
            console.info(`[Rovant] retired incompatible plugin ${entry}`);
        } catch (err) {
            console.warn(`[Rovant] could not retire ${entry}`, err);
        }
    }
}

// ── Main window ───────────────────────────────────────────────────────────────
async function createWindow(): Promise<void> {
    const iconPath   = getIconPath();
    const savedBounds = loadWindowBounds();
    const theiaPort  = isDev ? 3000 : ((app as any)._theiaPort || THEIA_PORT);

    mainWindow = new BrowserWindow({
        ...savedBounds,
        minWidth: 900, minHeight: 600,
        title: APP_NAME,
        icon:  iconPath,
        backgroundColor: '#07090d',
        titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: false,
            preload:    path.join(__dirname, 'preload.js'),
            webviewTag: true,
            webSecurity: !isDev,
        },
        show: false,
    });

    // Close the splash the moment the workbench is ready — do not wait for the
    // setup calls below.
    mainWindow.once('ready-to-show', () => {
        splashWindow?.close();
        splashWindow = null;
    });
    mainWindow.once('ready-to-show', () => {
        mainWindow!.show();
        if (isDev) mainWindow!.webContents.openDevTools();
    });

    // Load Theia from the running backend
    mainWindow.loadURL(`http://127.0.0.1:${theiaPort}`);

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        // Only the workbench itself may open a window. `file://` was previously
        // allowed, which let renderer content open local files as windows.
        if (url.startsWith(`http://127.0.0.1:${theiaPort}`)) {
            return { action: 'allow' };
        }
        // Anything else goes to the OS browser — but only real web links. A
        // custom scheme (smb://, ms-msdt:, …) is handled by Windows, not by the
        // browser, so forwarding it unchecked is handing the OS an argument.
        if (/^https?:\/\//i.test(url)) {
            void shell.openExternal(url);
        }
        return { action: 'deny' };
    });

    mainWindow.on('resize', saveWindowBounds);
    mainWindow.on('move',   saveWindowBounds);

    mainWindow.on('close', e => {
        if (!isQuitting && process.platform !== 'darwin') {
            e.preventDefault();
            mainWindow!.hide();
        }
    });
    mainWindow.on('closed', () => { mainWindow = null; });
}

// ── System tray ───────────────────────────────────────────────────────────────
function setupTray(): void {
    const iconPath = getIconPath();
    if (!iconPath) return;
    const img = nativeImage.createFromPath(iconPath);
    tray = new Tray(img.resize({ width: 16, height: 16 }));
    tray.setToolTip(APP_NAME);
    const menu = Menu.buildFromTemplate([
        { label: `Rovant  v${APP_VERSION}`, enabled: false },
        { type: 'separator' },
        { label: 'Open IDE',    click: () => { mainWindow?.show(); mainWindow?.focus(); } },
        { label: 'New Window',  click: createWindow },
        { type: 'separator' },
        { label: 'Quit',        click: () => { isQuitting = true; app.quit(); } },
    ]);
    tray.setContextMenu(menu);
    tray.on('double-click', () => { mainWindow?.show(); mainWindow?.focus(); });
}

// ── Menu ──────────────────────────────────────────────────────────────────────
function setupMenu(): void {
    const template: Electron.MenuItemConstructorOptions[] = [
        {
            label: APP_NAME,
            submenu: [
                { label: 'About Rovant',          click: showAbout },
                { label: 'Check for Updates…',    click: () => { void autoUpdater?.checkForUpdates(); } },
                { type: 'separator' },
                { label: 'Preferences',           accelerator: 'CmdOrCtrl+,', click: openPreferences },
                { type: 'separator' },
                { label: 'Quit Rovant',           accelerator: 'CmdOrCtrl+Q', click: () => { isQuitting = true; app.quit(); } },
            ],
        },
        {
            label: 'File',
            submenu: [
                { label: 'Open Folder…', accelerator: 'CmdOrCtrl+K CmdOrCtrl+O', click: openFolder },
                { label: 'New Window',   accelerator: 'CmdOrCtrl+Shift+N',        click: createWindow },
                { type: 'separator' },
                { label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W', role: 'close' },
            ],
        },
        { label: 'Edit',  submenu: [{ role:'undo' },{ role:'redo' },{ type:'separator' },{ role:'cut' },{ role:'copy' },{ role:'paste' },{ role:'selectAll' }] },
        { label: 'View',  submenu: [{ role:'reload' },{ role:'forceReload' },{ type:'separator' },{ role:'toggleDevTools' },{ type:'separator' },{ role:'resetZoom' },{ role:'zoomIn' },{ role:'zoomOut' },{ type:'separator' },{ role:'togglefullscreen' }] },
        {
            label: 'Help',
            submenu: [
                { label: 'Rovant Website',  click: () => shell.openExternal('https://rovant.dev') },
                { label: 'Documentation',   click: () => shell.openExternal('https://rovant.dev/docs') },
                { label: 'ROS Discourse',   click: () => shell.openExternal('https://discourse.ros.org') },
                { type: 'separator' },
                { label: 'Terms of Service', click: () => shell.openExternal('https://rovant.dev/terms') },
                { label: 'Privacy Policy',   click: () => shell.openExternal('https://rovant.dev/privacy') },
                { type: 'separator' },
                { label: 'Report Issue',    click: () => shell.openExternal('https://github.com/octaboomai/rovant/issues') },
                { label: 'About Rovant',    click: showAbout },
            ],
        },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ── IPC ───────────────────────────────────────────────────────────────────────
function setupIPC(): void {
    ipcMain.handle('Rovant:detect-toolchain', async () => detectToolchain());
    ipcMain.handle('Rovant:open-folder', async () => {
        const r = await dialog.showOpenDialog(mainWindow!, { properties: ['openDirectory'], title: 'Open ROS 2 workspace' });
        return r.canceled ? null : r.filePaths[0];
    });
    ipcMain.handle('Rovant:get-platform', () => ({
        os: process.platform, arch: process.arch, version: APP_VERSION, home: os.homedir(),
        // The renderer's document base can resolve to file://, which turns a relative
        // fetch into a filesystem lookup (ERR_FILE_NOT_FOUND). Hand it the real origin.
        backendUrl: isDev ? 'http://127.0.0.1:3000'
                          : `http://127.0.0.1:${(app as any)._theiaPort || THEIA_PORT}`,
    }));
}

// ── Auto-updater (electron-updater over GitHub Releases) ──────────────────────
/**
 * Update state lives in the main process and is pushed to every renderer.
 *
 * The renderer never talks to electron-updater directly — it only reads this
 * state object and calls three IPC methods. That keeps the download/verify/
 * install lifecycle in one place and means the UI can be rebuilt or reloaded
 * without losing track of an in-flight download.
 */
export interface RovantUpdateState {
    status: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'up-to-date' | 'error' | 'unsupported';
    currentVersion: string;
    latestVersion?: string;
    releaseNotes?: string[];
    percent?: number;
    error?: string;
}

let updateState: RovantUpdateState = { status: 'idle', currentVersion: APP_VERSION };

function broadcastUpdateState(): void {
    for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('rovant:update:status', updateState);
    }
}

function setUpdateState(patch: Partial<RovantUpdateState>): void {
    updateState = { ...updateState, ...patch };
    broadcastUpdateState();
}

/** electron-updater gives release notes as a string, or an array of per-version blocks. */
function normaliseReleaseNotes(info: { releaseNotes?: any; version?: string }): string[] {
    const notes = info?.releaseNotes;
    if (Array.isArray(notes)) {
        return notes
            .map((n: any) => String(n?.note ?? ''))
            .join('\n')
            .split('\n')
            .map(l => l.replace(/^[-*]\s*/, '').trim())
            .filter(Boolean)
            .slice(0, 12);
    }
    if (typeof notes === 'string' && notes.trim()) {
        return notes
            .split('\n')
            .map(l => l.replace(/^[-*]\s*/, '').trim())
            .filter(Boolean)
            .slice(0, 12);
    }
    return [];
}

function setupAutoUpdater(): void {
    // First use: safe here, every import is initialised by now.
    autoUpdater = loadAutoUpdater();

    // Linux AppImage and Windows NSIS both support electron-updater. A .deb install
    // is managed by apt, so in-place self-update is not possible there — say so
    // plainly rather than showing a button that cannot work.
    const isAppImage  = !!process.env['APPIMAGE'];
    const isSnap      = !!process.env['SNAP'];
    const isDebInstall = process.platform === 'linux' && !isAppImage && !isSnap;

    if (isDev) {
        setUpdateState({ status: 'unsupported', error: 'Updates are disabled in development builds.' });
    }

    try {
        if (!autoUpdater) {
            // Already logged by loadAutoUpdater. Report it through the same state
            // machine so the UI can say why updates are unavailable.
            setUpdateState({ status: 'unsupported', error: 'Updater component is missing from this build.' });
            return;
        }

        autoUpdater.setFeedURL({
            provider: 'github',
            owner:    'octaboomai',
            repo:     'Rovant',
        } as any);

        // Download automatically; the renderer shows progress and installs on click.
        autoUpdater.autoDownload = true;
        autoUpdater.autoInstallOnAppQuit = true;
        autoUpdater.logger = null;

        autoUpdater.on('checking-for-update', () => setUpdateState({ status: 'checking', error: undefined }));
        autoUpdater.on('update-available', (info: any) => setUpdateState({
            status: 'available',
            latestVersion: info?.version,
            releaseNotes: normaliseReleaseNotes(info),
            percent: 0,
            error: undefined,
        }));
        autoUpdater.on('update-not-available', () => setUpdateState({ status: 'up-to-date', percent: 0 }));
        autoUpdater.on('download-progress', (p: any) => setUpdateState({
            status: 'downloading',
            percent: Math.max(0, Math.min(100, Math.round(p?.percent ?? 0))),
        }));
        autoUpdater.on('update-downloaded', (info: any) => setUpdateState({
            status: 'downloaded',
            latestVersion: info?.version ?? updateState.latestVersion,
            releaseNotes: normaliseReleaseNotes(info).length ? normaliseReleaseNotes(info) : updateState.releaseNotes,
            percent: 100,
        }));

        // An unhandled 'error' on an EventEmitter throws and kills the main process.
        // Offline / rate-limited / missing asset must degrade quietly.
        autoUpdater.on('error', (err: any) => {
            const message = String(err?.message ?? err);
            console.warn('[Rovant updater]', message);
            setUpdateState({ status: 'error', error: message });
        });

        // ── IPC surface used by the in-app "Update" pill ──────────────────────
        ipcMain.handle('rovant:update:get-state', () => updateState);

        ipcMain.handle('rovant:update:check', async () => {
            if (isDev) return updateState;
            try { await autoUpdater?.checkForUpdates(); }
            catch (err) { setUpdateState({ status: 'error', error: String((err as Error)?.message ?? err) }); }
            return updateState;
        });

        ipcMain.handle('rovant:update:install', () => {
            if (updateState.status !== 'downloaded') return false;
            isQuitting = true;
            // (isSilent = false, isForceRunAfter = true) — install, then relaunch.
            setImmediate(() => autoUpdater?.quitAndInstall(false, true));
            return true;
        });

        ipcMain.handle('rovant:update:dismiss', () => {
            // Hide the pill without forgetting a downloaded update.
            if (updateState.status === 'available' || updateState.status === 'error') {
                setUpdateState({ status: 'idle' });
            }
            return updateState;
        });

        if (!isDev) {
            if (isDebInstall) {
                setUpdateState({
                    status: 'unsupported',
                    error: 'This .deb install is updated through apt, not in-app.',
                });
            } else {
                autoUpdater?.checkForUpdates().catch(() => { /* handled by the error listener */ });
                setInterval(
                    () => autoUpdater?.checkForUpdates().catch(() => { /* handled by the error listener */ }),
                    4 * 60 * 60 * 1000,
                );
            }
        }
    } catch (err) {
        console.warn('[Rovant] Auto-updater unavailable:', (err as Error).message);
        setUpdateState({ status: 'unsupported', error: (err as Error).message });
    }
}

// ── Toolchain detection ───────────────────────────────────────────────────────
async function detectToolchain(): Promise<Record<string, { found: boolean; version: string }>> {
    const bundledClangd  = path.join(process.resourcesPath || '', 'clangd', 'clangd');
    const bundledPyright = path.join(process.resourcesPath || '', 'pyright', 'node_modules', '.bin', 'pyright');

    const checks: Record<string, string> = {
        python3:    'python3 --version',
        pymavlink:  'python3 -c "import pymavlink; print(pymavlink.__version__)"',
        pyulog:     'python3 -c "import pyulog; print(pyulog.__version__)"',
        numpy:      'python3 -c "import numpy; print(numpy.__version__)"',
        clangd:     fs.existsSync(bundledClangd)  ? `"${bundledClangd}" --version` : 'clangd --version',
        pyright:    fs.existsSync(bundledPyright) ? `node "${bundledPyright}" --version` : 'pyright --version',
        git:        'git --version',
        cmake:      'cmake --version',
        ros2:       detectRosCmd(),
        colcon:     'colcon --version',
    };

    const results: Record<string, { found: boolean; version: string }> = {};
    for (const [id, cmd] of Object.entries(checks)) {
        try {
            const { stdout } = await safeExec(cmd, { timeout: 6000, shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/bash' });
            results[id] = { found: true, version: stdout.trim().split('\n')[0].substring(0, 70) };
        } catch {
            results[id] = { found: false, version: 'not found' };
        }
    }
    return results;
}

function detectRosCmd(): string {
    if (process.platform === 'win32') {
        // FIX: WSL2 ROS detection on Windows
        return 'wsl -- bash -c "source /opt/ros/humble/setup.bash 2>/dev/null && ros2 --version"';
    }
    return 'bash -c "source /opt/ros/humble/setup.bash 2>/dev/null; ros2 --version"';
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function defaultWorkspace(): string {
    return path.join(os.homedir(), 'rovant-workspace');
}

function getIconPath(): string {
    const ext  = process.platform === 'win32' ? 'ico' : 'png';
    const file = resourcePath(`icon.${ext}`);
    return fs.existsSync(file) ? file : '';
}

function loadWindowBounds(): Partial<Electron.Rectangle> {
    try { return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'window-bounds.json'), 'utf8')); }
    catch { return { width: 1400, height: 900 }; }
}

function saveWindowBounds(): void {
    if (!mainWindow) return;
    fs.writeFileSync(path.join(app.getPath('userData'), 'window-bounds.json'), JSON.stringify(mainWindow.getBounds()));
}

function showAbout(): void {
    dialog.showMessageBox(mainWindow!, {
        type: 'none', title: `About ${APP_NAME}`,
        message: `Rovant  v${APP_VERSION}`,
        detail:  "The IDE that reads your drone's mind.\n\nBuilt on Eclipse Theia.\nLicensed under Apache 2.0.\n\nhttps://rovant.dev",
        buttons: ['OK'],
    });
}

function openPreferences(): void { mainWindow?.webContents.send('theia:command', 'preferences:open'); }

async function openFolder(): Promise<void> {
    const r = await dialog.showOpenDialog(mainWindow!, { properties: ['openDirectory'], title: 'Open workspace' });
    if (!r.canceled && r.filePaths[0]) mainWindow?.webContents.send('theia:open-folder', r.filePaths[0]);
}

// ── Lifecycle ─────────────────────────────────────────────────────────────────
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { BrowserWindow.getAllWindows().length === 0 ? createWindow() : mainWindow?.show(); });
app.on('before-quit', () => { isQuitting = true; });
app.on('will-quit', () => {
    // FIX: Clean up Theia backend process on quit
    if (theiaProcess && !theiaProcess.killed) {
        theiaProcess.kill('SIGTERM');
    }
});
