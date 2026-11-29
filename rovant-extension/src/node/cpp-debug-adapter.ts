import { injectable } from '@theia/core/shared/inversify';
import { DebugAdapterContribution, DebugAdapterExecutable } from '@theia/debug/lib/common/debug-model';
import { DebugConfiguration } from '@theia/debug/lib/common/debug-configuration';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/**
 * C/C++ debugging through lldb-dap.
 *
 * Until now there was no C++ debugger at all: `cppdbg` configurations were
 * removed in 0.2.3 because nothing in the build could serve them, and selecting
 * one produced "The debug session type 'cppdbg' is not supported."
 *
 * This registers `cppdbg` for real, backed by lldb-dap (shipped as `lldb-dap`
 * in recent LLVM, and as `lldb-vscode` in older packages). On Windows the
 * toolchain lives inside WSL, so the adapter is launched there.
 *
 * Deliberately *not* a blind registration. The debugpy defect was that the
 * adapter started and immediately died, so a start-check passed on a completely
 * broken build and the user waited out a 45s launcher timeout. Here the adapter
 * is probed first and the launch is rejected with an actionable message if it is
 * missing — a failed launch that says why beats a silent timeout.
 */
@injectable()
export class CppDebugAdapterContribution implements DebugAdapterContribution {

    readonly type = 'cppdbg';
    readonly label = 'C/C++ (lldb-dap)';
    readonly languages = ['cpp', 'c'];

    async provideDebugAdapterExecutable(_config: DebugConfiguration): Promise<DebugAdapterExecutable> {
        const plan = this.plan();

        try {
            await execFileAsync(plan.probeCommand, plan.probeArgs, { timeout: 8000 });
        } catch {
            throw new Error(
                `C/C++ debugging needs ${plan.binary}, which was not found. `
                + (process.platform === 'win32'
                    ? 'Inside WSL run: sudo apt install lldb'
                    : 'Install it with: sudo apt install lldb')
                + ' — then reopen Rovant. The Toolchain panel reports whether it is present.',
            );
        }

        return { command: plan.command, args: plan.args };
    }

    /** Where lldb-dap lives depends on the platform and, on Windows, on WSL. */
    private plan(): { command: string; args: string[]; probeCommand: string; probeArgs: string[]; binary: string } {
        if (process.platform === 'win32') {
            // The ROS toolchain is inside WSL; so is the debugger.
            return {
                command: 'wsl.exe',
                args: ['-e', 'lldb-dap'],
                probeCommand: 'wsl.exe',
                probeArgs: ['-e', 'which', 'lldb-dap'],
                binary: 'lldb-dap inside WSL',
            };
        }
        return {
            command: 'lldb-dap',
            args: [],
            probeCommand: 'which',
            probeArgs: ['lldb-dap'],
            binary: 'lldb-dap',
        };
    }
}
