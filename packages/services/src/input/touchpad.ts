import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import {defineService} from '@shade/core/define';
import {readFileAsync} from '@shade/core/file';
import {writeInPlace} from '@shade/core/gio';
import logger from '@shade/core/logger';
import {Process} from '@shade/core/process';
import {Object, property, register, signal} from 'gnim/gobject';
import {bus} from '../bus';
import OsdTimer from '../utils/osdTimer';

logger.info('touchpad', 'module loaded');

const EC_TOUCHPAD_PATH = '/sys/bus/platform/devices/VPC2004:00/touchpad';

// EVIOCGRAB only: no input events are read or collected by this child.
// Both parent-death signalling and stdin EOF release the grab after a crash.
const GRAB_SCRIPT = `
import ctypes, fcntl, os, signal, sys
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(1, signal.SIGTERM, 0, 0, 0) != 0:
    raise OSError(ctypes.get_errno(), "PR_SET_PDEATHSIG")
if os.getppid() != int(sys.argv[2]):
    sys.exit(0)
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_CLOEXEC)
try:
    fcntl.ioctl(fd, 0x40044590, 1)
    sys.stdin.buffer.read()
finally:
    os.close(fd)
`;

@register
export default class Touchpad extends Object {
    private static instance: Touchpad;
    static get_default() {
        if (!Touchpad.instance) Touchpad.instance = new Touchpad();
        return Touchpad.instance;
    }

    /** sysfs attribute of the ideapad EC toggle; overridable so tests can use a temp file. */
    ecPath = EC_TOUCHPAD_PATH;
    #enabled = true;
    #available = false;
    #useEc = false;
    #eventPath: string | null = null;
    #process: Process | null = null;
    #initialized = false;
    #busSubscriptions: (() => void)[] = [];
    /** Bumped on every user toggle and on dispose, so a late EC state read cannot overwrite either. */
    #epoch = 0;

    // ── OSD state (owned here so osd/bar/quicksettings share one source) ──

    #osd = new OsdTimer(() => this.notify('osd-visible'));

    /** True while the touchpad toggle OSD should be revealed. */
    @property
    get osdVisible(): boolean {
        return this.#osd.visible;
    }

    @property
    get enabled() {
        return this.#enabled;
    }

    set enabled(v: boolean) {
        if (!this.#available) {
            logger.warn('touchpad', 'ignoring toggle: no touchpad available');
            return;
        }
        if (this.#enabled === v) return;
        this.#epoch++;
        const previous = this.#enabled;
        this.#enabled = v;
        try {
            this.#apply();
        } catch (error) {
            this.#enabled = previous;
            logger.error('touchpad', 'apply failed:', error);
        }
        if (this.#enabled === previous) return;
        this.notify('enabled');
        this.toggled(this.#enabled);
        this.#osd.trigger();
    }

    @property
    get available() {
        return this.#available;
    }

    @signal
    toggled(_enabled: boolean): void {}

    toggle() {
        logger.info('touchpad', `toggle() called, current enabled=${this.#enabled}`);
        this.enabled = !this.#enabled;
        logger.info('touchpad', `toggle() done, new enabled=${this.#enabled}`);
    }

    init() {
        if (this.#initialized) {
            logger.warn('touchpad', 'init() called but already initialized — skipping');
            return;
        }
        this.#initialized = true;
        logger.info('touchpad', 'init() called');
        this.#detectDevice();
        logger.info(
            'touchpad',
            `detectDevice done: available=${this.#available}, useEc=${this.#useEc}, eventPath=${this.#eventPath}`
        );
        this.notify('available');
        if (!this.#available) {
            logger.info('touchpad', 'no touchpad detected, skipping init');
            return;
        }
        // The grabber starts released; only the EC keeps state across runs, so only it needs reading.
        if (this.#useEc) void this.#adoptEcState();
        const mode = this.#useEc ? 'EC hardware toggle' : 'EVIOCGRAB fallback';
        logger.info('touchpad', `initialized, mode=${mode}`);

        // Listen for toggle commands from widgets via the bus
        this.#busSubscriptions.push(bus.on('input:touchpad:toggle', () => this.toggle()));
    }

    #detectDevice() {
        this.#available = false;
        this.#useEc = false;
        this.#eventPath = null;
        // Prefer EC hardware toggle (ideapad_laptop touchpad_ctrl_via_ec=1)
        if (this.hasEcToggle()) {
            logger.info('touchpad', 'EC touchpad file found');
            this.#useEc = true;
            this.#available = true;
            return;
        }
        logger.info('touchpad', 'no EC touchpad file');

        // Fall back to EVIOCGRAB via /proc/bus/input/devices
        try {
            const out = this.readDevices();
            if (!out) return;

            const blocks = out.split('\n\n');
            for (const block of blocks) {
                if (!block.toLowerCase().includes('touchpad')) continue;
                const match = block.match(/H:\s*Handlers=.*?(event\d+)/);
                if (match) {
                    this.#eventPath = `/dev/input/${match[1]}`;
                    this.#available = true;
                    return;
                }
            }
        } catch (e) {
            logger.warn('touchpad', 'device detection failed:', e);
        }
    }

    /** Probe for the ideapad EC toggle. Overridable so tests do not depend on the host. */
    hasEcToggle(): boolean {
        return GLib.file_test(this.ecPath, GLib.FileTest.EXISTS);
    }

    /** Contents of /proc/bus/input/devices (a procfs read, no subprocess). */
    readDevices(): string {
        const [, bytes] = GLib.file_get_contents('/proc/bus/input/devices');
        return new TextDecoder().decode(bytes);
    }

    #apply() {
        if (this.#useEc) {
            this.#applyEc();
        } else if (this.#eventPath) {
            this.#applyGrab();
        }
    }

    #applyEc() {
        logger.info('touchpad', `applyEc: writing ${this.#enabled ? 1 : 0} to ${this.ecPath}`);
        this.writeEcState(this.#enabled);
    }

    /** Write the EC toggle. Overridable so tests never touch the host's sysfs. */
    writeEcState(enabled: boolean): void {
        // sysfs rejects GLib's atomic replace (temp file + rename); write the attribute in place.
        writeInPlace(this.ecPath, enabled ? '1\n' : '0\n');
    }

    /** Raw contents of the EC toggle. Overridable so tests do not depend on the host. */
    readEcState(): Promise<string> {
        return readFileAsync(this.ecPath);
    }

    /** Adopt the toggle's real state (a previous run may have left it off) without writing it back. */
    async #adoptEcState() {
        const epoch = this.#epoch;
        try {
            const raw = (await this.readEcState()).trim();
            if (epoch !== this.#epoch) return;
            if (raw !== '0' && raw !== '1')
                throw new Error(`unexpected value ${JSON.stringify(raw)}`);
            const enabled = raw === '1';
            if (enabled === this.#enabled) return;
            this.#enabled = enabled;
            this.notify('enabled');
        } catch (error) {
            logger.warn('touchpad', 'could not read EC touchpad state, assuming enabled:', error);
        }
    }

    #applyGrab() {
        if (!this.#eventPath) return;
        if (!this.#enabled) {
            // Disable: spawn grabber subprocess
            this.#stopProcess();
            const process = Process.subprocessv([
                'python3',
                '-c',
                GRAB_SCRIPT,
                this.#eventPath,
                String(new Gio.Credentials().get_unix_pid()),
            ]);
            this.#process = process;
            process.connect('exit', (_process, code, signaled) => {
                if (this.#process !== process) return;
                this.#process = null;
                logger.warn(
                    'touchpad',
                    `grabber exited (${signaled ? 'signal' : 'status'} ${code}); touchpad enabled`
                );
                if (this.#enabled) return;
                this.#enabled = true;
                this.notify('enabled');
                this.toggled(true);
                this.#osd.trigger();
            });
        } else {
            // Enable: kill grabber subprocess
            this.#stopProcess();
        }
    }

    #stopProcess() {
        const process = this.#process;
        this.#process = null;
        if (process) {
            try {
                process.kill();
            } catch {
                /* already dead */
            }
        }
    }

    /** Register GAction command for touchpad toggle. */
    registerCommands(app: Gio.Application) {
        const action = Gio.SimpleAction.new('toggle-touchpad', null);
        action.connect('activate', () => this.toggle());
        app.add_action(action);
    }

    dispose() {
        for (const unsubscribe of this.#busSubscriptions) unsubscribe();
        this.#busSubscriptions = [];
        this.#initialized = false;
        this.#epoch++;
        this.#stopProcess();
        // Never leave the hardware toggle off once nothing is left to turn it back on (this also
        // covers a toggle that was off before init's state read finished).
        if (this.#useEc) {
            try {
                this.writeEcState(true);
            } catch (error) {
                logger.error('touchpad', 'could not re-enable the EC touchpad:', error);
            }
        }
        if (!this.#enabled) {
            this.#enabled = true;
            this.notify('enabled');
        }
        this.#osd.dispose();
    }
}

defineService({name: 'Touchpad', service: Touchpad.get_default()});
