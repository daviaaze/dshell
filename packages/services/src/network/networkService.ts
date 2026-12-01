/**
 * Network service — wraps AstalNetwork D-Bus proxy with reactive properties.
 *
 * Handles the lazy D-Bus initialization of the wifi device proxy
 * so widgets only need to bind to reactive properties.
 */

import Network from 'gi://AstalNetwork';
import {defineService} from '@shade/core/define';
import logger from '@shade/core/logger';
import {Timeout} from '@shade/core/timeout';
import {Object, property, register} from 'gnim/gobject';
import {bus} from '../bus';

/** How long an unconfirmed toggle blocks further toggles. */
const TOGGLE_CONFIRM_MS = 2000;

let _instance: NetworkService | null = null;

@register
export default class NetworkService extends Object {
    #network: Network.Network | null = null;
    #wifi: Network.Wifi | null = null;
    #wifiSignalIds: number[] = [];
    #initialized = false;
    #busInitialized = false;
    /** The `enabled` value last requested and not yet seen from the device. */
    #pendingToggle: boolean | null = null;
    #toggleWatchdog = new Timeout();

    static get_default(): NetworkService {
        if (!_instance) _instance = new NetworkService();
        return _instance;
    }

    @property
    get wifi(): Network.Wifi | null {
        return this.#wifi;
    }

    @property
    get wifiSsid(): string | null {
        return this.#wifi?.ssid ?? null;
    }

    @property
    get wifiEnabled(): boolean {
        return this.#wifi?.enabled ?? false;
    }

    @property
    get wifiStrength(): number {
        return this.#wifi?.strength ?? 0;
    }

    @property
    get wifiState(): number {
        return this.#wifi?.state ?? 0;
    }
    @property
    get wifiAvailable(): boolean {
        return this.#wifi !== null;
    }

    @property
    get wifiReady(): boolean {
        return this.#wifi !== null && this.#initialized;
    }

    /**
     * Toggle wifi on/off. A request stays pending until the device reports it (or
     * the confirmation window passes, e.g. a hardware kill switch ignored it); toggles
     * arriving meanwhile are dropped, so a repeated trigger cannot flip it back.
     */
    toggleWifi(): void {
        if (!this.#wifi) {
            logger.warn('networkService', 'toggleWifi: wifi proxy not ready');
            return;
        }
        if (this.#pendingToggle !== null) return;
        const target = !this.#wifi.enabled;
        this.#pendingToggle = target;
        this.#toggleWatchdog.start(TOGGLE_CONFIRM_MS, () => this.#settleToggle());
        try {
            this.#wifi.enabled = target;
        } catch (e) {
            this.#settleToggle();
            logger.error('networkService', 'toggleWifi failed:', e);
        }
    }

    #settleToggle(): void {
        this.#pendingToggle = null;
        this.#toggleWatchdog.cancel();
    }

    /** Initialize the AstalNetwork D-Bus proxy. Call once during boot. */
    init(): void {
        if (this.#initialized) return;
        this.#initialized = true;
        this.#initBus();
    }

    #initBus(): void {
        if (this.#busInitialized) return;
        this.#busInitialized = true;
        bus.on('network:wifi:toggle', () => this.toggleWifi());

        try {
            this.#network = Network.get_default();
        } catch (e) {
            logger.error('networkService', 'Failed to init AstalNetwork:', e);
            return;
        }

        // Listen for wifi device changes (the proxy may be lazy)
        this.#network.connect('notify::wifi', () => {
            this.#onWifiChanged();
        });
        this.#onWifiChanged();
    }

    #onWifiChanged(): void {
        const newWifi = this.#network?.wifi ?? null;

        // Only rebuild signal handlers if the wifi device reference actually changed
        if (newWifi !== this.#wifi) {
            this.#cleanupWifiSignals();
            this.#settleToggle();
            this.#wifi = newWifi;
            this.notify('wifi');
            this.notify('wifi-available');

            const w = this.#wifi;
            if (w) {
                const onPropChanged = () => {
                    if (this.#pendingToggle !== null && w.enabled === this.#pendingToggle)
                        this.#settleToggle();
                    this.notify('wifi-ssid');
                    this.notify('wifi-enabled');
                    this.notify('wifi-strength');
                    this.notify('wifi-state');
                };

                try {
                    this.#wifiSignalIds.push(w.connect('notify::state', onPropChanged));
                    this.#wifiSignalIds.push(w.connect('notify::strength', onPropChanged));
                    this.#wifiSignalIds.push(w.connect('notify::ssid', onPropChanged));
                    this.#wifiSignalIds.push(w.connect('notify::enabled', onPropChanged));
                } catch (e) {
                    logger.error('networkService', 'Failed to connect wifi signals:', e);
                    this.#wifiSignalIds = [];
                }
            }
        }

        this.notify('wifi-ssid');
        this.notify('wifi-enabled');
        this.notify('wifi-strength');
        this.notify('wifi-state');
        this.notify('wifi-ready');
    }

    #cleanupWifiSignals(): void {
        for (const id of this.#wifiSignalIds) {
            const w = this.#wifi;
            if (!w) break;
            try {
                w.disconnect(id);
            } catch {
                /* already dead */
            }
        }
        this.#wifiSignalIds = [];
    }
}

defineService({name: 'NetworkService', service: NetworkService.get_default()});
