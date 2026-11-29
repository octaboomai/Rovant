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
import * as fs   from 'fs';

const execFile = promisify(execFileCb);

/** True when the IDE runs on Windows. ROS 2 lives inside WSL there. */
const IS_WIN = process.platform === 'win32';

/** Shell used to run ROS snippets: WSL's bash on Windows, /bin/bash elsewhere. */
const ROS_SHELL = IS_WIN ? 'wsl.exe' : '/bin/bash';

/** argv for running a bash snippet in the ROS environment (WSL on Windows). */
function rosShellArgs(snippet: string): string[] {
    return IS_WIN ? ['-e', 'bash', '-lc', snippet] : ['-c', snippet];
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

    configure(app: Application): void {

        // ── Optional API token middleware ────────────────────────────────────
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
            const uri = String(req.query['uri'] ?? '');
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
                const data = fs.readFileSync(resolved.path);
                const ext = path.extname(resolved.path).toLowerCase();
                const type = ext === '.stl' ? 'model/stl'
                    : ext === '.dae' ? 'model/vnd.collada+xml'
                    : ext === '.gltf' ? 'model/gltf+json'
                    : ext === '.glb' ? 'model/gltf-binary'
                    : 'application/octet-stream';
                res.type(type).send(data);
            } catch (err) {
                res.status(404).json({ error: `could not read ${resolved.path}`, detail: String(err) });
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

        app.post('/rovant/telemetry', (req: Request, res: Response) => {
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
                fs.mkdirSync(dir, { recursive: true });
                fs.appendFileSync(path.join(dir, 'telemetry.jsonl'), line + '\n');
                res.json({ ok: true });
            } catch (err) {
                res.status(500).json({ error: String(err) });
            }
        });

        app.get('/rovant/telemetry', (_req: Request, res: Response) => {
            try {
                const file = path.join(os.homedir(), '.rovant', 'telemetry.jsonl');
                const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
                res.type('text/plain').send(text);
            } catch (err) {
                res.status(500).json({ error: String(err) });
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
                ? spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
                    shell: false,
                    env: process.env,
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
            const rawPath = String(req.query['path'] ?? '').trim();
            if (!rawPath) {
                res.status(400).json({ error: 'Missing ?path= parameter' });
                return;
            }

            // Resolve and validate: must be under an allowed workspace root
            const resolved = path.resolve(rawPath);
            const allowed  = WORKSPACE_ROOTS.some(r => resolved.startsWith(r));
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
            try {
                const { stdout } = await execFile(
                    ROS_SHELL,
                    rosShellArgs(`source /opt/ros/humble/setup.bash 2>/dev/null; ros2 pkg prefix ${pkg} 2>/dev/null`),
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
            return { path: decodeURIComponent(raw.slice('file://'.length)) };
        }

        if (path.isAbsolute(raw)) {
            return { path: raw };
        }

        return { error: `unsupported mesh URI: ${raw}`, hint: 'Use package://, file:// or an absolute path.' };
    }

    private async runCheck(tool: ToolDef): Promise<CheckResult> {
        const { id, label, cmd } = tool;
        try {
            const { stdout } = await execFile(
                ROS_SHELL,
                rosShellArgs(`source /opt/ros/humble/setup.bash 2>/dev/null; ${cmd} 2>&1`),
                { timeout: 8000 }
            );
            const version = stdout.trim().split('\n')[0]?.substring(0, 80) ?? 'installed';
            return { id, label, found: true, version: version || 'installed' };
        } catch {
            return { id, label, found: false, version: 'not found' };
        }
    }
}
