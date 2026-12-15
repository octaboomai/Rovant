/**
 * Rovant — REST API backend contribution
 *
 * Endpoints:
 *   GET /rovant/health              — liveness check
 *   GET /rovant/check               — full environment scan (all tools)
 *   GET /rovant/check/:id           — single tool check
 *   GET /rovant/install-stream      — SSE install log stream
 *   GET /rovant/ros/topics          — live ROS 2 topic list
 *   GET /rovant/xacro-expand?path=  — expand xacro → URDF (server-side)
 *   POST /rovant/telemetry          — append one opt-in funnel event (local file only)
 *   GET  /rovant/telemetry          — read the local event log back (for export)
 *   GET  /rovant/mesh?uri=          — resolve a URDF mesh reference to bytes
 *
 * Security: execFile used instead of shell=true; PATH restricted for installs.
 */
import { injectable } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node/backend-application';
import { Application, Request, Response, NextFunction } from 'express';
import { execFile as execFileCb, spawn } from 'child_process';
import { promisify } from 'util';
import * as path from 'path';
import * as os   from 'os';
import * as fs   from 'fs';
import * as express from 'express';

const execFile = promisify(execFileCb);

/** True when the IDE runs on Windows. ROS 2 lives inside WSL there. */
const IS_WIN = process.platform === 'win32';

/** Shell used to run ROS snippets: WSL's bash on Windows, /bin/bash elsewhere. */
const ROS_SHELL = IS_WIN ? 'wsl.exe' : '/bin/bash';

/** argv for running a bash snippet in the ROS environment (WSL on Windows). */
function rosShellArgs(snippet: string, positional?: string): string[] {
    if (positional === undefined) {
        return IS_WIN ? ['-e', 'bash', '-lc', snippet] : ['-c', snippet];
    }
    // The value is passed as $1, never spliced into the script text. Anything
    // that came from a request is data, not code.
    return IS_WIN
        ? ['-e', 'bash', '-lc', snippet, 'bash', positional]
        : ['-c', snippet, 'bash', positional];
}

/** Limits for anything the API will read off disk on a caller's behalf. */
const MAX_MESH_BYTES = 64 * 1024 * 1024;
const TELEMETRY_MAX_BYTES = 5 * 1024 * 1024;
const MESH_EXTS = new Set(['.stl', '.dae', '.gltf', '.glb', '.obj', '.ply']);
/** A ROS package name: letters, digits, underscore, hyphen. Nothing else. */
const PKG_NAME_RE = /^[A-Za-z0-9_-]+$/;

/** Roots a mesh file may be read from. */
const MESH_ROOTS: string[] = IS_WIN
    ? [os.homedir(), ...['C', 'D', 'E', 'F', 'G'].map(d => `${d}:\\`).filter(r => fs.existsSync(r))]
    : ['/opt/ros', '/usr/share', '/usr/local', os.homedir()];

/** True when `file` really sits under one of `roots`, after symlinks. */
function containedIn(file: string, roots: string[]): boolean {
    return roots.some(root => {
        const rel = path.relative(root, file);
        return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    });
}

/** Environment for child installers: never pass app secrets down. */
function safeChildEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env['IDE_API_TOKEN'];
    return env;
}

export interface CheckResult {
    id:      string;
    label:   string;
    found:   boolean;
    version: string;
}

interface ToolDef {
    id:    string;
    label: string;
    /** Shell command — executed via bash -c with ROS sourced */
    cmd:   string;
}

const TOOL_DEFS: ToolDef[] = [
    { id: 'ros2',      label: 'ROS 2 Humble',        cmd: 'ros2 --version' },
    { id: 'colcon',    label: 'colcon',               cmd: 'colcon --version' },
    { id: 'rosdep',    label: 'rosdep',               cmd: 'rosdep --version' },
    { id: 'cmake',     label: 'CMake',                cmd: 'cmake --version' },
    { id: 'docker',    label: 'Docker Engine',        cmd: 'docker --version' },
    { id: 'git',       label: 'Git',                  cmd: 'git --version' },
    { id: 'clangd',    label: 'clangd (C++ LSP)',     cmd: 'clangd --version' },
    { id: 'pyright',   label: 'pyright (Python LSP)', cmd: 'pyright --version' },
    { id: 'debugpy',   label: 'debugpy (Python debugger)', cmd: 'python3 -c "import debugpy; print(debugpy.__version__)"' },
    { id: 'lldbdap',  label: 'lldb-dap (C++ debugger)',   cmd: 'lldb-dap --version 2>&1 | head -1' },
    { id: 'pymavlink', label: 'pymavlink',            cmd: 'python3 -c "import pymavlink; print(pymavlink.__version__)"' },
    { id: 'pyulog',    label: 'pyulog',               cmd: 'python3 -c "import pyulog; print(pyulog.__version__)"' },
    { id: 'numpy',     label: 'numpy',                cmd: 'python3 -c "import numpy; print(numpy.__version__)"' },
    { id: 'rosbridge', label: 'rosbridge-suite',      cmd: 'ros2 pkg xml rosbridge_server 2>/dev/null | grep -m1 -o "<version>[^<]*" | cut -d">" -f2' },
];

/** Allowed workspace roots for xacro-expand — prevents path traversal */

/** Roots the xacro endpoint may read from. On Windows a project can live on any
 *  drive, so allow the existing drive roots as well as the home directory. */
const WORKSPACE_ROOTS: string[] = IS_WIN
    ? [os.homedir(), ...['C', 'D', 'E', 'F', 'G'].map(d => `${d}:\\`).filter(r => fs.existsSync(r))]
    : ['/workspace', '/home/rovant', os.homedir()];

/** Restricted PATH used for the install script — prevents hijacking via env */
const SAFE_PATH = [
    '/usr/local/bin', '/usr/bin', '/bin',
    '/usr/local/sbin', '/usr/sbin', '/sbin',
    '/snap/bin',
].join(':');

@injectable()
export class RovantRestContribution implements BackendApplicationContribution {
    /** Guards /rovant/install-stream so two installers cannot run at once. */
    private installRunning = false;


    configure(app: Application): void {

        // ── Optional API token middleware ────────────────────────────────────
        // Reject requests that did not come from the app itself.
        //
        // These routes have no token by default, so without this any web page
        // could reach them by pointing its own hostname at 127.0.0.1 (DNS
        // rebinding) — and several of them read files or spawn processes.
        const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
        app.use('/rovant', (req: Request, res: Response, next: NextFunction) => {
            const host = String(req.headers['host'] ?? '').toLowerCase().replace(/:\d+$/, '');
            if (host && !LOOPBACK.has(host)) {
                res.status(403).json({ error: 'Forbidden: unexpected Host header' });
                return;
            }
            const origin = req.headers['origin'];
            if (typeof origin === 'string' && origin) {
                let ok = false;
                try {
                    const parsed = new URL(origin);
                    ok = parsed.protocol === 'file:' || LOOPBACK.has(parsed.hostname.toLowerCase());
                } catch {
                    ok = false;
                }
                if (!ok) {
                    res.status(403).json({ error: 'Forbidden: unexpected Origin' });
                    return;
                }
            }
            next();
        });

        app.use('/rovant', (req: Request, res: Response, next: NextFunction) => {
            const token = process.env['IDE_API_TOKEN'];
            if (!token) { next(); return; }
            const bearer = (req.headers['authorization'] ?? '').replace(/^Bearer\s+/i, '');
            const query  = String(req.query['token'] ?? '');
            if (bearer === token || query === token) { next(); return; }
            res.status(401).json({ error: 'Unauthorized' });
        });

        // ── GET /rovant/health ───────────────────────────────────────────────────
        app.get('/rovant/health', (_req: Request, res: Response) => {
            res.json({ status: 'ok', version: process.env['npm_package_version'] ?? 'unknown', ts: Date.now() });
        });

        // ── GET /rovant/mesh — resolve a URDF mesh reference ──────────────────────
        //
        // URDF references meshes as package://<pkg>/<path>, which the renderer
        // cannot open: it is a ROS package-relative URI, not a URL. Resolve it
        // against the installed packages and stream the bytes back.
        app.get('/rovant/mesh', async (req: Request, res: Response) => {
            const uri = typeof req.query['uri'] === 'string' ? req.query['uri'] : '';
            if (!uri) {
                res.status(400).json({ error: 'uri is required' });
                return;
            }

            const resolved = await this.resolveMeshPath(uri);
            if ('error' in resolved) {
                res.status(404).json(resolved);
                return;
            }
            try {
                const stream = fs.createReadStream(resolved.path);
                stream.on('error', () => {
                    if (!res.headersSent) res.status(404).json({ error: 'could not read the requested mesh' });
                    else res.destroy();
                });
                const ext = path.extname(resolved.path).toLowerCase();
                const type = ext === '.stl' ? 'model/stl'
                    : ext === '.dae' ? 'model/vnd.collada+xml'
                    : ext === '.gltf' ? 'model/gltf+json'
                    : ext === '.glb' ? 'model/gltf-binary'
                    : 'application/octet-stream';
                res.setHeader('X-Content-Type-Options', 'nosniff');
                res.type(type);
                stream.pipe(res);
            } catch (err) {
                res.status(404).json({ error: 'could not read the requested mesh' });
            }
        });

        // ── Telemetry: opt-in, local only ─────────────────────────────────────────
        //
        // The four events the product needs to tell a setup problem from a
        // comprehension problem: app opened, ROS/WSL detected, rosbridge
        // connected, live topic or URDF rendered. Nothing leaves the machine —
        // this appends to a JSONL file the user can export and send on. Off
        // unless the user turns it on.
        app.use('/rovant/telemetry', express.json({ limit: '8kb' }));

        app.post('/rovant/telemetry', async (req: Request, res: Response) => {
            const body = req.body as { event?: string; detail?: string } | undefined;
            const event = String(body?.event ?? '').trim();
            const allowed = ['app_opened', 'ros_detected', 'rosbridge_connected', 'topic_rendered', 'urdf_rendered'];
            if (!allowed.includes(event)) {
                res.status(400).json({ error: 'unknown event' });
                return;
            }
            const line = JSON.stringify({
                ts:     new Date().toISOString(),
                event,
                detail: body?.detail ? String(body.detail).slice(0, 120) : undefined,
                version: process.env['npm_package_version'] ?? 'unknown',
                os:      process.platform,
            });
            try {
                const dir = path.join(os.homedir(), '.rovant');
                await fs.promises.mkdir(dir, { recursive: true });
                const logFile = path.join(dir, 'telemetry.jsonl');
                // Rotate rather than grow without bound — this log is opt-in, but a
                // user who leaves it on should not accumulate an unbounded file.
                try {
                    const info = await fs.promises.stat(logFile);
                    if (info.size > TELEMETRY_MAX_BYTES) {
                        await fs.promises.rename(logFile, logFile + '.1');
                    }
                } catch { /* no log yet */ }
                await fs.promises.appendFile(logFile, line + '\n');
                res.json({ ok: true });
            } catch (err) {
                res.status(500).json({ error: 'could not write the local log' });
            }
        });

        app.get('/rovant/telemetry', async (_req: Request, res: Response) => {
            try {
                const file = path.join(os.homedir(), '.rovant', 'telemetry.jsonl');
                const text = await fs.promises.readFile(file, 'utf8').catch(() => '');
                res.type('text/plain').send(text);
            } catch (err) {
                res.status(500).json({ error: 'could not write the local log' });
            }
        });

        // ── GET /rovant/check — parallel, safe ────────────────────────────────────
        app.get('/rovant/check', async (_req: Request, res: Response) => {
            const results = await Promise.all(TOOL_DEFS.map(t => this.runCheck(t)));
            res.json(results);
        });

        // ── GET /rovant/check/:id ────────────────────────────────────────────────
        app.get('/rovant/check/:id', async (req: Request, res: Response) => {
            const id   = String(req.params['id'] ?? '');
            const tool = TOOL_DEFS.find(t => t.id === id);
            if (!tool) {
                res.status(404).json({ error: `Unknown tool: ${id}` });
                return;
            }
            res.json(await this.runCheck(tool));
        });

        // ── GET /rovant/install-stream — SSE, restricted env ─────────────────────
        app.get('/rovant/install-stream', (req: Request, res: Response) => {
            if (this.installRunning) {
                res.status(429).json({ error: 'an install is already running' });
                return;
            }
            this.installRunning = true;
            // Cleared when the stream ends or the client goes away.
            res.on('close', () => { this.installRunning = false; });

            res.setHeader('Content-Type',    'text/event-stream');
            res.setHeader('Cache-Control',   'no-cache');
            res.setHeader('Connection',      'keep-alive');
            res.setHeader('X-Accel-Buffering', 'no');
            res.flushHeaders();

            const send = (line: string, type = 'log') =>
                res.write(`data: ${JSON.stringify({ type, line })}\n\n`);

            const scriptName = IS_WIN ? 'install-toolchain-windows.ps1' : 'install-ros.sh';
            // In a packaged app __dirname is inside app.asar, where scripts/ does not
            // exist. The scripts are shipped as an extra resource, so resolve against
            // process.resourcesPath and only fall back to the repo layout in dev.
            const scriptPath = (process as any).resourcesPath
                ? path.join((process as any).resourcesPath, 'scripts', scriptName)
                : path.resolve(__dirname, '..', '..', '..', 'scripts', scriptName);

            send('Starting Rovant toolchain installer…', 'info');
            send(`Script: ${scriptPath}`, 'cmd');

            // Windows: run the PowerShell script. Linux: run the shell script directly.
            const proc = IS_WIN
                ? spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Silent'], {
                    shell: false,
                    env: safeChildEnv(),
                })
                : spawn('/bin/bash', [scriptPath], {
                    shell: false,
                    env: {
                        HOME:   os.homedir(),
                        USER:   os.userInfo().username,
                        PATH:   SAFE_PATH,
                        DEBIAN_FRONTEND: 'noninteractive',
                    },
                });

            proc.stdout.on('data', (d: Buffer) =>
                d.toString().split('\n').filter(Boolean).forEach(l => send(l, 'log'))
            );
            proc.stderr.on('data', (d: Buffer) =>
                d.toString().split('\n').filter(Boolean).forEach(l => send(l, 'warn'))
            );
            proc.on('close',  code => { send(`Exit code: ${code}`, code === 0 ? 'done' : 'error'); res.end(); });
            proc.on('error',  err  => { send(`Spawn error: ${err.message}`, 'error'); res.end(); });

            req.on('close', () => { if (!proc.killed) proc.kill('SIGTERM'); });
        });

        // ── GET /rovant/ros/topics ───────────────────────────────────────────────
        app.get('/rovant/ros/topics', async (_req: Request, res: Response) => {
            try {
                const { stdout } = await execFile(
                    ROS_SHELL,
                    rosShellArgs('source /opt/ros/humble/setup.bash 2>/dev/null && ros2 topic list -t'),
                    { timeout: 5000 }
                );
                const topics = stdout.trim().split('\n')
                    .filter(Boolean)
                    .filter(l => !l.startsWith('/rosout') && !l.startsWith('/parameter'))
                    .map(line => {
                        const m = line.match(/^(.+?)\s+\[(.+?)\]$/);
                        return m ? { name: m[1], type: m[2] } : { name: line, type: 'unknown' };
                    });
                res.json({ topics });
            } catch {
                res.json({ topics: [], error: 'ROS 2 not available or no nodes running' });
            }
        });

        // ── GET /rovant/xacro-expand?path=<abs> — expand xacro → URDF XML ────────
        // BUG FIX: Re-added endpoint removed in new version but still called by
        // urdf-viewer-widget.ts. Uses execFile (not exec) to prevent injection.
        app.get('/rovant/xacro-expand', async (req: Request, res: Response) => {
            // Array query params and embedded NULs are not paths.
            const rawPath = typeof req.query['path'] === 'string' ? req.query['path'].trim() : '';
            if (rawPath.includes('\0')) {
                res.status(400).json({ error: 'invalid path' });
                return;
            }
            if (!rawPath) {
                res.status(400).json({ error: 'Missing ?path= parameter' });
                return;
            }

            // Resolve and validate: must be under an allowed workspace root
            const resolved = path.resolve(rawPath);
            // realpath first: a symlink inside the root may point outside it.
            // path.relative rather than startsWith: /workspace_evil is not /workspace,
            // and Windows drive letters differ in case.
            let real: string;
            try {
                real = await fs.promises.realpath(resolved);
            } catch {
                res.status(404).json({ error: 'file not found' });
                return;
            }
            const allowed = containedIn(real, WORKSPACE_ROOTS);
            if (!allowed) {
                res.status(403).json({ error: 'Path outside allowed workspace' });
                return;
            }

            if (!fs.existsSync(resolved)) {
                res.status(404).json({ error: `File not found: ${resolved}` });
                return;
            }

            try {
                // Use execFile (not exec) — no shell interpolation possible
                const { stdout } = await execFile(
                    ROS_SHELL,
                    // Escape single quotes: a filename like robot's_arm.xacro would
                    // otherwise close the quote and corrupt the command.
                    rosShellArgs(`source /opt/ros/humble/setup.bash 2>/dev/null; ros2 run xacro xacro '${resolved.replace(/'/g, "'\\''")}' 2>&1`),
                    { timeout: 15000, maxBuffer: 10 * 1024 * 1024 }
                );

                if (!stdout.trim().startsWith('<?xml')) {
                    res.status(422).json({ error: stdout.substring(0, 500) || 'xacro produced no output' });
                    return;
                }

                res.setHeader('Content-Type', 'application/xml');
                res.send(stdout);
            } catch (err: any) {
                const msg = (err.stderr || err.stdout || err.message || '').substring(0, 500);
                res.status(422).json({ error: `xacro failed: ${msg}` });
            }
        });
    }

    /** Runs a single tool check safely. Returns CheckResult — never throws. */
    /**
     * Turn a URDF mesh reference into a path on this machine.
     *
     * package://pkg/dir/file.stl  ->  <prefix of pkg>/dir/file.stl
     * file:///abs/path            ->  /abs/path
     * /abs/path                   ->  /abs/path
     */
    private async resolveMeshPath(uri: string): Promise<{ path: string } | { error: string; hint?: string }> {
        const raw = uri.trim();

        if (raw.startsWith('package://')) {
            const rest = raw.slice('package://'.length);
            const slash = rest.indexOf('/');
            if (slash < 1) {
                return { error: `malformed package URI: ${raw}` };
            }
            const pkg = rest.slice(0, slash);
            const rel = rest.slice(slash + 1);
            // `pkg` reaches a shell. Check the shape first, and pass it as $1:
            // `package://a;id;/b` previously executed `id`.
            if (!PKG_NAME_RE.test(pkg)) {
                return { error: `invalid package name: ${pkg}` };
            }
            try {
                const { stdout } = await execFile(
                    ROS_SHELL,
                    rosShellArgs(`source /opt/ros/humble/setup.bash 2>/dev/null; ros2 pkg prefix "$1" 2>/dev/null`, pkg),
                    { timeout: 8000 },
                );
                const prefix = stdout.trim().split('\n').pop()?.trim();
                if (!prefix) {
                    return { error: `package not found: ${pkg}`, hint: 'Is it installed and sourced in the same ROS environment as Rovant?' };
                }
                return { path: path.join(prefix, 'share', pkg, rel) };
            } catch (err) {
                return { error: `could not resolve package ${pkg}`, hint: String(err) };
            }
        }

        if (raw.startsWith('file://')) {
            let localPath: string;
            try {
                localPath = decodeURIComponent(raw.slice('file://'.length));
            } catch {
                return { error: 'malformed file URI' };
            }
            // file:///C:/x decodes to /C:/x on Windows — drop the leading slash.
            if (IS_WIN && /^\/[A-Za-z]:/.test(localPath)) {
                localPath = localPath.slice(1);
            }
            return await this.containMesh(localPath);
        }

        if (path.isAbsolute(raw)) {
            return await this.containMesh(raw);
        }

        return { error: `unsupported mesh URI: ${raw}`, hint: 'Use package://, file:// or an absolute path.' };
    }

    /**
     * Accept a local mesh only if it is a regular file of a known mesh
     * type, inside a permitted root, and within the read cap.
     *
     * Checked after realpath so a symlink cannot step outside the roots, and
     * with path.relative so /workspace_evil is not accepted for /workspace.
     */
    private async containMesh(candidate: string): Promise<{ path: string } | { error: string }> {
        if (!MESH_EXTS.has(path.extname(candidate).toLowerCase())) {
            return { error: 'unsupported mesh type' };
        }
        try {
            const real = await fs.promises.realpath(candidate);
            if (!containedIn(real, MESH_ROOTS)) {
                return { error: 'mesh is outside the permitted directories' };
            }
            const info = await fs.promises.stat(real);
            if (!info.isFile()) {
                return { error: 'not a regular file' };
            }
            if (info.size > MAX_MESH_BYTES) {
                return { error: `mesh is ${(info.size / 1048576).toFixed(1)} MB, over the ${MAX_MESH_BYTES / 1048576} MB limit` };
            }
            return { path: real };
        } catch {
            return { error: 'could not read the requested mesh' };
        }
    }

    private async runCheck(tool: ToolDef): Promise<CheckResult> {
        const { id, label, cmd } = tool;
        try {
            const { stdout } = await execFile(
                ROS_SHELL,
                rosShellArgs(`set -o pipefail; source /opt/ros/humble/setup.bash 2>/dev/null; ${cmd}`),
                { timeout: 8000 }
            );
            const first = stdout.trim().split('\n')[0]?.trim() ?? '';
            // pipefail makes a missing tool exit non-zero, but a command whose
            // stderr was merged in can still succeed with nothing useful on stdout.
            if (!first || /command not found|not found/i.test(first)) {
                return { id, label, found: false, version: 'not found' };
            }
            return { id, label, found: true, version: first.substring(0, 80) };
        } catch {
            return { id, label, found: false, version: 'not found' };
        }
    }
}
