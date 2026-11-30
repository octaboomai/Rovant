import { injectable, inject } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';

import { backendRoute } from './backend-url';

/**
 * Four-event funnel telemetry. Off by default, local only.
 *
 * Four independent reviewers all landed on the same question: do users fail at
 * setup, or do they get through setup and fail to understand what they are
 * looking at? Nobody could answer it, because nothing was measured. These four
 * events separate the two:
 *
 *   app_opened          — reached the product at all
 *   ros_detected        — a ROS or WSL install was found
 *   rosbridge_connected — the bridge accepted a connection
 *   topic_rendered      — live data actually appeared (or urdf_rendered)
 *
 * If most sessions stop before rosbridge_connected the problem is setup. If
 * they reach topic_rendered and do not return, the problem is comprehension.
 *
 * Privacy: nothing is transmitted. Events append to
 * <home>/.rovant/telemetry.jsonl on the user's own machine, which they can read
 * or delete, and which they choose to send on. No identifiers, no message
 * contents, no file paths — an event name, a coarse detail tag, the app version
 * and the platform. Disabled unless the user turns it on, and the toggle is a
 * command rather than a buried preference.
 */

export type RovantTelemetryEvent =
    | 'app_opened'
    | 'ros_detected'
    | 'rosbridge_connected'
    | 'topic_rendered'
    | 'urdf_rendered';

export const TELEMETRY_TOGGLE_COMMAND = {
    id: 'rovant.telemetry.toggle',
    label: 'Rovant: Toggle Anonymous Usage Logging',
};

const STORAGE_KEY = 'rovant:telemetry';
const DISPATCH_EVENT = 'rovant:telemetry';

/** Called by any widget that reaches a funnel milestone. */
export function reportTelemetry(event: RovantTelemetryEvent, detail?: string): void {
    try {
        window.dispatchEvent(new CustomEvent(DISPATCH_EVENT, { detail: { event, detail } }));
    } catch {
        /* no window, or no listeners — nothing to do */
    }
}

@injectable()
export class TelemetryContribution implements FrontendApplicationContribution {

    @inject(CommandRegistry)  protected readonly commands: CommandRegistry;
    @inject(MessageService)   protected readonly messages: MessageService;

    /** Events already sent this session — a funnel step is recorded once. */
    private readonly seen = new Set<string>();
    private enabled = false;

    onStart(): void {
        this.enabled = this.isEnabled();

        this.commands.registerCommand(TELEMETRY_TOGGLE_COMMAND, {
            execute: async () => {
                this.enabled = !this.enabled;
                try {
                    window.localStorage.setItem(STORAGE_KEY, this.enabled ? 'on' : 'off');
                } catch { /* storage unavailable */ }

                if (this.enabled) {
                    this.messages.info(
                        'Usage logging is on. Four coarse events — app opened, ROS detected, '
                        + 'rosbridge connected, data rendered — are written to ~/.rovant/telemetry.jsonl '
                        + 'on this machine only. Nothing is sent anywhere.',
                    );
                    void this.send('app_opened');
                } else {
                    this.messages.info('Usage logging is off.');
                }
            },
        });

        window.addEventListener(DISPATCH_EVENT, (e: Event) => {
            const detail = (e as CustomEvent<{ event?: RovantTelemetryEvent; detail?: string }>).detail;
            if (detail?.event) {
                void this.send(detail.event, detail.detail);
            }
        });

        if (this.enabled) {
            // Give the backend a moment to finish binding its routes.
            setTimeout(() => void this.send('app_opened'), 4000);
            setTimeout(() => void this.probeRos(), 6000);
        }
    }

    private isEnabled(): boolean {
        try {
            return window.localStorage.getItem(STORAGE_KEY) === 'on';
        } catch {
            return false;
        }
    }

    private async send(event: RovantTelemetryEvent, detail?: string): Promise<void> {
        if (!this.enabled || this.seen.has(event)) {
            return;
        }
        this.seen.add(event);
        try {
            await fetch(await backendRoute('/rovant/telemetry'), {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ event, detail }),
            });
        } catch {
            // Telemetry must never surface as an error to the user.
        }
    }

    /**
     * Records whether this machine has a ROS install at all — the setup gate.
     *
     * Retried, not fired once. A single attempt on a timer lost this event
     * whenever the backend took longer than the timer to bind its routes, which
     * on a cold first run it does. That silently dropped the one event that
     * separates "no ROS installed" from "ROS installed but the bridge failed".
     * A negative answer is final; only a failure to reach the backend retries.
     */
    private async probeRos(attempt = 0): Promise<void> {
        try {
            const res = await fetch(await backendRoute('/rovant/check/ros2'));
            if (!res.ok) {
                throw new Error(`HTTP ${res.status}`);
            }
            const body = await res.json() as { found?: boolean; version?: string };
            if (body.found) {
                await this.send('ros_detected', body.version ? String(body.version).slice(0, 40) : undefined);
            }
            // found === false is a real answer: this machine has no ROS. Stop.
        } catch {
            if (attempt < 5) {
                setTimeout(() => void this.probeRos(attempt + 1), 2000 * (attempt + 1));
            }
        }
    }
}
