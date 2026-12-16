import { injectable, inject } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import URI from '@theia/core/lib/common/uri';
import { backendRoute } from './backend-url';

/**
 * FEATURE 2: Attach-to-node debugging
 * Writes a .vscode/launch.json with pre-built ROS 2 debug configurations
 * into every workspace that doesn't already have one.
 */
@injectable()
export class RosDebugConfigContribution implements FrontendApplicationContribution {
    @inject(FileService)       protected readonly fileService: FileService;
    @inject(WorkspaceService)  protected readonly workspaceService: WorkspaceService;

    async onStart(): Promise<void> {
        // Wait for workspace to be ready
        await this.workspaceService.ready;

        // This generator used to be switched off entirely, because a launch
        // configuration whose adapter is missing produced "Timed out waiting for
        // launcher to connect" and read as the IDE being broken. That was the
        // right call while no adapters shipped — it is no longer true: debugpy
        // installs on first run, and lldb-dap may be present.
        //
        // So probe rather than assume, and write only the configurations this
        // machine can actually launch. If neither adapter exists, write nothing.
        const available = await this.probeAdapters();

        const roots = this.workspaceService.tryGetRoots();
        if (!roots.length) return;

        for (const root of roots) {
            await this.ensureLaunchJson(root.resource, available);
        }
    }

    /** Which debug adapters can this machine actually run right now? */
    private async probeAdapters(): Promise<{ python: boolean; cpp: boolean }> {
        const probe = async (id: string): Promise<boolean> => {
            try {
                const res = await fetch(await backendRoute(`/rovant/check/${id}`));
                if (!res.ok) {
                    return false;
                }
                const body = await res.json() as { found?: boolean };
                return body.found === true;
            } catch {
                return false;
            }
        };
        const [python, cpp] = await Promise.all([probe('debugpy'), probe('lldbdap')]);
        return { python, cpp };
    }

    private async ensureLaunchJson(
        rootUri: URI,
        available: { python: boolean; cpp: boolean },
    ): Promise<void> {
        const launchUri = rootUri.resolve('.vscode/launch.json');
        const exists = await this.fileService.exists(launchUri);
        if (exists) return;           // Don't overwrite existing configs

        // Keep only the entries whose adapter exists on this machine.
        const configurations = ROS_LAUNCH_JSON.configurations.filter((c: { type?: string }) => {
            if (c.type === 'python') return available.python;
            if (c.type === 'cppdbg') return available.cpp;
            return true;
        });
        if (!configurations.length) {
            return;                   // nothing launchable — write nothing
        }

        const content = JSON.stringify({ ...ROS_LAUNCH_JSON, configurations }, null, 2);
        try {
            await this.fileService.create(launchUri, content, { fromUserGesture: false });
        } catch { /* ignore if .vscode dir not writable */ }
    }
}

/** Default ROS 2 debug configurations written to every new workspace */
const IS_WIN_UI = (typeof process !== 'undefined' && (process as any)?.platform === 'win32')
    || (typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent));

/** On Windows ROS 2 lives inside WSL, so /opt/ros paths do not exist on the
 *  Windows filesystem and must not be injected into a Windows debug session. */
const ROS_ENV_FULL = IS_WIN_UI
    ? { ROS_DOMAIN_ID: '0' }
    : {
        ROS_DOMAIN_ID: '0',
        AMENT_PREFIX_PATH: '/opt/ros/humble',
        PYTHONPATH: '/opt/ros/humble/lib/python3.10/site-packages',
    };
const ROS_ENV_MIN = IS_WIN_UI
    ? { ROS_DOMAIN_ID: '0' }
    : { ROS_DOMAIN_ID: '0', AMENT_PREFIX_PATH: '/opt/ros/humble' };

const ROS_LAUNCH_JSON = {
    version: '0.2.0',
    configurations: [
        {
            // NOTE: F5 / Run uses the FIRST configuration. Keep a *launch* config
            // first so "Run" executes the current file instead of attaching to a
            // node that isn't there (which produced no output).
            name:        'Rovant: Run current file (Python)',
            type:        'python',
            request:     'launch',
            program:     '${file}',
            cwd:         '${workspaceFolder}',
            justMyCode:  false,
            env: {
                ROS_DOMAIN_ID: '0',
            },
        },
        {
            name:        'Rovant: Attach to Python node (debugpy)',
            type:        'python',
            request:     'attach',
            connect:     { host: 'localhost', port: 5678 },
            justMyCode:  false,
            pathMappings: [{ localRoot: '${workspaceFolder}', remoteRoot: '${workspaceFolder}' }],
            // Launch node with: python -m debugpy --listen 5678 --wait-for-client your_node.py
        },
        {
            // Served by CppDebugAdapterContribution (lldb-dap). Build first with the
            // Colcon/CMake task, then run this against the produced binary.
            name:       'Rovant: Debug C/C++ binary (lldb-dap)',
            type:       'cppdbg',
            request:    'launch',
            program:    '${workspaceFolder}/build/${workspaceFolderBasename}/${workspaceFolderBasename}',
            args:       [],
            cwd:        '${workspaceFolder}',
            stopOnEntry: false,
        },
        {
            name:    'Rovant: Launch and debug Python node',
            type:    'python',
            request: 'launch',
            program: '${file}',
            justMyCode: false,
            env: ROS_ENV_FULL,
        },
        {
            name:           'ROS 2: Build then debug',
            type:           'python',
            request:        'launch',
            preLaunchTask:  'ros2: colcon build (this package)',
            program:        '${file}',
            justMyCode:     false,
            env: ROS_ENV_MIN,
        },
    ]
};
