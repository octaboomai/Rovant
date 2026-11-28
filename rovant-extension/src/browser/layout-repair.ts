import { injectable, inject } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';

/**
 * Repairs a workbench layout left behind by builds before 0.2.3.
 *
 * Those builds opened a terminal on every launch. Theia persists the layout, so
 * each start appended another terminal widget, and once the backend processes
 * behind them were gone the saved entries kept the sentinel id -1. On startup
 * that produced, every single launch:
 *
 *   terminal:TerminalWidgetImpl WARN Failed attaching to terminal id -1 (x2)
 *   Uncaught (in promise) Error: Failed to start terminal for id: -1. (x2)
 *   Uncaught (in promise) Error: Another channel with the id
 *     '/services/terminals/-1' is already open.
 *
 * Accumulation is fixed, but existing profiles still carry the dead entries.
 * This resets the layout once, through Theia's own `reset.layout` command, and
 * only when the symptom is actually present — profiles that are fine keep the
 * arrangement their owner built.
 */
@injectable()
export class LayoutRepairContribution implements FrontendApplicationContribution {

    private static readonly MARKER = 'rovant:layout-repaired-v1';

    @inject(CommandRegistry)    protected readonly commands: CommandRegistry;
    @inject(ApplicationShell)   protected readonly shell: ApplicationShell;

    onStart(): void {
        // After the layout has restored and the terminals have tried to attach.
        setTimeout(() => { void this.repair(); }, 5000);
    }

    private async repair(): Promise<void> {
        let alreadyDone = false;
        try {
            alreadyDone = !!window.localStorage.getItem(LayoutRepairContribution.MARKER);
        } catch {
            // No storage access: leave the layout alone rather than reset it on
            // every launch.
            return;
        }
        if (alreadyDone) {
            return;
        }

        const broken = this.countDeadTerminals();
        if (broken > 0) {
            console.warn(`[Rovant] resetting a layout holding ${broken} dead terminal widget(s)`);
            try {
                await this.commands.executeCommand('reset.layout');
            } catch (err) {
                console.warn('[Rovant] could not reset the layout', err);
            }
        }

        try {
            window.localStorage.setItem(LayoutRepairContribution.MARKER, '1');
        } catch {
            /* best effort */
        }
    }

    /**
     * A terminal widget is dead if it never acquired a real backend id. Duck
     * typed on purpose: `terminalId` lives on TerminalWidget, and importing that
     * class here would couple this repair to one Theia module layout.
     */
    private countDeadTerminals(): number {
        let dead = 0;
        try {
            for (const widget of this.shell.widgets) {
                const candidate = widget as unknown as { terminalId?: number | string };
                if (!('terminalId' in candidate)) {
                    continue;
                }
                const id = candidate.terminalId;
                if (id === undefined || id === null || id === -1 || id === '-1') {
                    dead++;
                }
            }
        } catch {
            return 0;
        }
        return dead;
    }
}
