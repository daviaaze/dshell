import Astal from 'gi://Astal?version=4.0';
import type AstalHyprland from 'gi://AstalHyprland?version=0.1';
import type Tray from 'gi://AstalTray';
import type Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';
import {getApp} from '@shade/services/appHandle';
import Screencast from '@shade/services/capture/screencast';
import Screenshot from '@shade/services/capture/screenshot';
import TrayService from '@shade/services/desktop/trayService';
import {hyprMonitorFor} from '@shade/services/hyprland';
import {monitors} from '@shade/services/monitoring/monitors';
import {barSettings} from '@shade/services/settings/bar.gschema';
import WindowManager from '@shade/services/state/windowManager';
import {type Accessor, bind, computed, For, type JSX, onCleanup, With} from 'gnim';
import {isTrayItemHidden, TrayItemButton} from '../common/trayItem';
import Clock from './clock';
import {Deferred} from './deferred';
import {BAR_EDGE_RESERVE} from './geometry';
import {createIdleQueue} from './idleQueue';
import BluetoothAudio from './indicators/bluetoothAudio';
import RecordingIndicator from './indicators/recording';
import ScreencastIndicator from './indicators/screencast';
import Launcher from './launcher';
import SystemIndicators from './systemIndicators';
import SystemUsage from './systemUsage';
import {WeatherButton} from './weather';
import WindowTitle from './windowTitle';
import Workspaces from './workspaces';

const {TOP, BOTTOM, LEFT, RIGHT} = Astal.WindowAnchor;
const BAR_MARGIN = 4;

type Bar = ReturnType<typeof barSettings>;

interface BarClusterProps {
    slot: 'start' | 'center' | 'end';
    vertical: Accessor<boolean>;
    visible: boolean | Accessor<boolean>;
    children: JSX.Element | JSX.Element[];
}

/** A task-related group, using libadwaita's native card surface and flat controls. */
function BarCluster({slot, vertical, visible, children}: BarClusterProps) {
    const orientation = vertical.as((v) =>
        v ? Gtk.Orientation.VERTICAL : Gtk.Orientation.HORIZONTAL
    );

    return (
        <Gtk.Box
            slot={slot}
            visible={visible}
            cssClasses={['card']}
            halign={Gtk.Align.CENTER}
            valign={Gtk.Align.CENTER}
        >
            <Gtk.Box
                orientation={orientation}
                spacing={vertical.as((v) => (v ? 4 : 8))}
                marginTop={4}
                marginBottom={4}
                marginStart={4}
                marginEnd={4}
            >
                {children}
            </Gtk.Box>
        </Gtk.Box>
    );
}

/**
 * Bar contents: start (launcher/usage), center (workspaces/title), end (indicators).
 * Launcher, workspaces, window title and clock mount with the window; every other module
 * follows in its own idle slice.
 */
function BarContent({
    bar,
    vertical,
    hyprMonitor,
}: {
    bar: Bar;
    vertical: Accessor<boolean>;
    hyprMonitor: Accessor<AstalHyprland.Monitor | null>;
}) {
    const recording = bind(Screenshot.get_default(), 'recording');
    const screencast = bind(Screencast.get_default(), 'active');
    const trayItems = bind(TrayService.get_default(), 'items');
    const trayVisible = computed(() =>
        trayItems().some((item) => !isTrayItemHidden(item, bar.hiddenTrayItems()))
    );
    const showStart = computed(() => bar.showLauncher() || bar.showSystemResources());
    const showCenter = computed(
        () => hyprMonitor() !== null && (bar.showWorkspaces() || bar.showWindowTitle())
    );
    const showEnd = computed(
        () =>
            bar.showClock() ||
            bar.showWeather() ||
            bar.showSystemIndicators() ||
            bar.showBluetoothBattery() ||
            recording() ||
            screencast() ||
            trayVisible()
    );
    const showLauncherSeparator = computed(() => bar.showLauncher() && bar.showSystemResources());
    const showClockSeparator = computed(() => bar.showClock() && bar.showWeather());
    const showWeatherSeparator = computed(() => bar.showWeather() && bar.showSystemIndicators());
    const orient = vertical.as((v) => (v ? Gtk.Orientation.VERTICAL : Gtk.Orientation.HORIZONTAL));
    const separatorOrientation = vertical.as((v) =>
        v ? Gtk.Orientation.HORIZONTAL : Gtk.Orientation.VERTICAL
    );
    const idle = createIdleQueue('bar');

    return (
        <Gtk.CenterBox
            marginTop={4}
            marginBottom={4}
            marginStart={vertical.as((v) => (v ? 0 : 4))}
            marginEnd={vertical.as((v) => (v ? 0 : 4))}
            orientation={orient}
        >
            <BarCluster slot="start" vertical={vertical} visible={showStart}>
                <Launcher visible={bar.showLauncher} />
                <Deferred queue={idle}>
                    {() => [
                        <Gtk.Separator
                            orientation={separatorOrientation}
                            visible={showLauncherSeparator}
                        />,
                        <SystemUsage vertical={vertical} visible={bar.showSystemResources} />,
                    ]}
                </Deferred>
            </BarCluster>

            <BarCluster slot="center" vertical={vertical} visible={showCenter}>
                <With value={hyprMonitor}>
                    {(monitor) =>
                        monitor && (
                            <Workspaces
                                vertical={vertical}
                                monitor={monitor}
                                visible={bar.showWorkspaces}
                            />
                        )
                    }
                </With>
                <WindowTitle vertical={vertical} visible={bar.showWindowTitle} />
            </BarCluster>

            <BarCluster slot="end" vertical={vertical} visible={showEnd}>
                <Deferred queue={idle}>
                    {() => [
                        <BluetoothAudio vertical={vertical} />,
                        <ScreencastIndicator vertical={vertical} />,
                        <RecordingIndicator vertical={vertical} />,
                    ]}
                </Deferred>
                <Clock vertical={vertical} visible={bar.showClock} />
                <Deferred queue={idle}>
                    {() => [
                        <Gtk.Separator
                            orientation={separatorOrientation}
                            visible={showClockSeparator}
                        />,
                        <WeatherButton
                            queue={idle}
                            vertical={vertical}
                            visible={bar.showWeather}
                        />,
                        <Gtk.Separator
                            orientation={separatorOrientation}
                            visible={showWeatherSeparator}
                        />,
                    ]}
                </Deferred>
                <Deferred queue={idle}>
                    {() => (
                        <SystemIndicators vertical={vertical} visible={bar.showSystemIndicators} />
                    )}
                </Deferred>
                <Deferred queue={idle}>
                    {() => <TrayItems bar={bar} vertical={vertical} visible={trayVisible} />}
                </Deferred>
            </BarCluster>
        </Gtk.CenterBox>
    );
}

function TrayItems({
    bar,
    vertical,
    visible,
}: {
    bar: Bar;
    vertical: Accessor<boolean>;
    visible: Accessor<boolean>;
}) {
    const tray = TrayService.get_default();
    const hidden = bar.hiddenTrayItems;
    const orientation = vertical.as((v) =>
        v ? Gtk.Orientation.VERTICAL : Gtk.Orientation.HORIZONTAL
    );
    return (
        <Gtk.Box slot="end" spacing={4} orientation={orientation} visible={visible}>
            <For each={bind(tray, 'items')}>
                {(item: Tray.TrayItem) => (
                    <TrayItemButton
                        item={item}
                        visible={hidden.as((ids) => !isTrayItemHidden(item, ids))}
                    />
                )}
            </For>
        </Gtk.Box>
    );
}

/** One bar window for a single GDK monitor. */
function BarWindow({
    bar,
    monitor,
    vertical,
}: {
    bar: Bar;
    monitor: Gdk.Monitor;
    vertical: Accessor<boolean>;
}) {
    const {position} = bar;
    const hyprMonitor = hyprMonitorFor(monitor);

    return (
        <Astal.Window
            ref={(self) => {
                WindowManager.get_default().registerBar(self);
                onCleanup(() => {
                    WindowManager.get_default().unregisterBar(self);
                    self.close();
                });
            }}
            visible
            cssClasses={['bar-window']}
            marginTop={position.as((p) => (p === BOTTOM ? 0 : BAR_MARGIN))}
            marginLeft={position.as((p) => (p === RIGHT ? 0 : BAR_MARGIN))}
            marginBottom={position.as((p) => (p === TOP ? 0 : BAR_MARGIN))}
            marginRight={position.as((p) => (p === LEFT ? 0 : BAR_MARGIN))}
            application={getApp()}
            namespace={'shade-bar'}
            gdkmonitor={monitor}
            name={`bar-${monitor.get_description()}`}
            exclusivity={Astal.Exclusivity.EXCLUSIVE}
            anchor={position.as((p) => {
                if (p === TOP) return TOP | LEFT | RIGHT;
                if (p === LEFT) return TOP | LEFT | BOTTOM;
                if (p === BOTTOM) return RIGHT | LEFT | BOTTOM;
                return TOP | RIGHT | BOTTOM;
            })}
        >
            <For each={vertical.as((v) => [v])}>
                {(isVertical: boolean) => {
                    const content = (
                        <BarContent bar={bar} vertical={vertical} hyprMonitor={hyprMonitor} />
                    );
                    // A NEVER policy propagates the child's minimum along that
                    // axis, allowing a layer surface to grow beyond its monitor.
                    // Scroll only along the anchored axis: the compositor supplies
                    // its available size, including updates when the monitor resizes.
                    return isVertical ? (
                        <Gtk.ScrolledWindow
                            widthRequest={BAR_EDGE_RESERVE}
                            minContentWidth={BAR_EDGE_RESERVE}
                            maxContentWidth={BAR_EDGE_RESERVE}
                            propagateNaturalWidth
                            propagateNaturalHeight={false}
                            overlayScrolling
                            hscrollbarPolicy={Gtk.PolicyType.EXTERNAL}
                            vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
                        >
                            {content}
                        </Gtk.ScrolledWindow>
                    ) : (
                        <Gtk.ScrolledWindow
                            propagateNaturalWidth={false}
                            overlayScrolling
                            hscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
                            vscrollbarPolicy={Gtk.PolicyType.NEVER}
                        >
                            {content}
                        </Gtk.ScrolledWindow>
                    );
                }}
            </For>
        </Astal.Window>
    );
}

export default () => {
    const bar = barSettings();
    const {position} = bar;
    const vertical = position.as((p) => p === LEFT || p === RIGHT);

    return (
        <For each={monitors}>
            {(monitor: Gdk.Monitor) => (
                <BarWindow bar={bar} monitor={monitor} vertical={vertical} />
            )}
        </For>
    );
};
