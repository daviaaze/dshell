import Adw from 'gi://Adw?version=1';
import Astal from 'gi://Astal?version=4.0';
import type AstalHyprland from 'gi://AstalHyprland?version=0.1';
import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import {toArray} from '@shade/core/gjsUtils';
import logger from '@shade/core/logger';
import {getApp} from '@shade/services/appHandle';
import {focusHyprlandClient, getHyprland} from '@shade/services/hyprland';
import ShellState from '@shade/services/state/shellState';
import {monitorIndexFromHyprland} from '@shade/services/utils/monitors';
import {type Accessor, bind, computed, createState, For, onCleanup, type Setter} from 'gnim';
import {
    OPAQUE_SURFACE_CSS,
    SURFACE_EDGE_GAP,
    SURFACE_PADDING,
    SURFACE_SPACING,
    TRANSPARENT_SURFACE_CSS,
} from '../common/surface';
import SwitcherItem from './item';

let switcherWindow: Astal.Window | null = null;
let switcher: SwitcherState | null = null;
let reconcileSwitcherMru: (() => void) | null = null;

export const toggleWindowSwitcher = () => {
    if (switcherWindow) {
        const nextVisible = !switcherWindow.visible;
        // The switcher lists window titles; never map it over a locked session.
        if (nextVisible && ShellState.get_default().screenlocked) return;
        logger.debug('wm', `windowSwitcher ${nextVisible ? 'shown' : 'hidden'}`);
        // Read the latest client before mapping the exclusive layer can take focus.
        if (nextVisible) reconcileSwitcherMru?.();
        switcherWindow.visible = nextVisible;
    } else {
        logger.debug('wm', 'windowSwitcher toggled (no window yet)');
    }
};

/** Super+Tab: open on the previous window, then walk the list for as long as Super stays down. */
export const cycleWindowSwitcher = (step: 1 | -1) => {
    if (!switcher) return;
    if (switcherWindow?.visible) {
        moveSelection(switcher, step);
        return;
    }
    switcher.heldStep = step;
    toggleWindowSwitcher();
};

export const hideWindowSwitcher = (): boolean => {
    if (!switcherWindow?.visible) return false;
    switcherWindow.visible = false;
    return true;
};

const getSortedClients = (
    clients: AstalHyprland.Client[],
    mru: string[]
): AstalHyprland.Client[] => {
    const arr = toArray<AstalHyprland.Client>(clients);
    const sorted = mru
        .map((addr) => arr.find((c) => c.address === addr))
        .filter((c): c is AstalHyprland.Client => c !== undefined);
    const newClients = arr.filter((c) => !mru.includes(c.address));
    return [...sorted, ...newClients];
};

/** Mutable switcher state shared by the keyboard handlers. */
interface SwitcherState {
    clientsList: Accessor<AstalHyprland.Client[]>;
    selectedIndex: Accessor<number>;
    setSelectedIndex: Setter<number>;
    /** Direction of the shortcut that opened it with Super held; null when opened without keys. */
    heldStep: 1 | -1 | null;
    superReleased: boolean;
    boxRef: {current: Gtk.Box | null};
}

function moveSelection(state: SwitcherState, step: 1 | -1) {
    const count = state.clientsList()?.length ?? 0;
    if (count > 0) state.setSelectedIndex((i) => (i + step + count) % count);
}

function closeSwitcher(state: SwitcherState) {
    if (switcherWindow) {
        switcherWindow.visible = false;
    }
    state.superReleased = false;
}

function doFocus(state: SwitcherState, client: AstalHyprland.Client) {
    // Release the layer grab before Hyprland processes client-focus IPC.
    closeSwitcher(state);
    switcherWindow?.get_display().flush();
    focusHyprlandClient(client);
}

function pickSelected(state: SwitcherState) {
    const client = state.clientsList()?.[state.selectedIndex()];
    if (client) doFocus(state, client);
    else closeSwitcher(state);
}

/** Flat key → action lookup, built from grouped key bindings. */
function buildKeyActions(state: SwitcherState): Record<number, () => boolean> {
    const keyGroups: [number[], () => boolean][] = [
        [
            [Gdk.KEY_Tab, Gdk.KEY_Right, Gdk.KEY_Down],
            () => {
                moveSelection(state, 1);
                return true;
            },
        ],
        [
            [Gdk.KEY_ISO_Left_Tab, Gdk.KEY_Left, Gdk.KEY_Up],
            () => {
                moveSelection(state, -1);
                return true;
            },
        ],
        [
            [Gdk.KEY_Return, Gdk.KEY_KP_Enter],
            () => {
                pickSelected(state);
                return true;
            },
        ],
        [
            [Gdk.KEY_Escape],
            () => {
                closeSwitcher(state);
                return true;
            },
        ],
        [[Gdk.KEY_Super_L, Gdk.KEY_Super_R, Gdk.KEY_Meta_L, Gdk.KEY_Meta_R], () => false],
    ];

    const keyActions: Record<number, () => boolean> = {};
    for (const [keys, action] of keyGroups) {
        for (const key of keys) keyActions[key] = action;
    }
    return keyActions;
}

function handleKeyPressed(state: SwitcherState, keyval: number): boolean {
    const action = buildKeyActions(state)[keyval];
    return action ? action() : false;
}

function handleKeyReleased(state: SwitcherState, keyval: number): boolean {
    const isSuper =
        keyval === Gdk.KEY_Super_L ||
        keyval === Gdk.KEY_Super_R ||
        keyval === Gdk.KEY_Meta_L ||
        keyval === Gdk.KEY_Meta_R;
    if (isSuper && !state.superReleased) {
        state.superReleased = true;
        pickSelected(state);
        return true;
    }
    return false;
}

function onOpen(state: SwitcherState) {
    const count = state.clientsList()?.length ?? 0;
    state.setSelectedIndex(count > 1 ? ((state.heldStep ?? 1) + count) % count : 0);
    state.superReleased = false;
    switcherWindow?.present();
    state.boxRef.current?.grab_focus();
}

/** A quick tap releases Super before this surface owns the keyboard, so that release never comes. */
function pickIfReleased(state: SwitcherState, window: Gtk.Window) {
    const keyboard = window.get_display().get_default_seat()?.get_keyboard();
    if (!keyboard || state.heldStep === null) return;
    const held = Gdk.ModifierType.SUPER_MASK | Gdk.ModifierType.META_MASK;
    if (!(keyboard.get_modifier_state() & held)) pickSelected(state);
}

export default () => {
    const hyprland = getHyprland();
    if (!hyprland) return null;
    const focusedMonitor = bind(hyprland, 'focused-monitor');
    const panelWidth = computed(() => {
        const monitor = focusedMonitor();
        return monitor
            ? Math.max(1, Math.min(500, monitor.width / (monitor.scale || 1) - 32))
            : 500;
    });
    const keyHint = new Gtk.Label({
        label: 'Tab avança · Shift+Tab volta · Solte o Super para abrir · Esc cancela',
        cssClasses: ['caption', 'dimmed'],
        ellipsize: Pango.EllipsizeMode.END,
    });
    const keyHintHeight = keyHint.measure(Gtk.Orientation.VERTICAL, -1)[1];
    // Output height minus the edge gaps, the card padding and the hint row.
    const panelHeight = computed(() => {
        const monitor = focusedMonitor();
        const logical = monitor ? monitor.height / (monitor.scale || 1) : 600;
        return Math.max(
            1,
            logical - SURFACE_EDGE_GAP * 2 - SURFACE_PADDING * 2 - SURFACE_SPACING - keyHintHeight
        );
    });

    const [selectedIndex, setSelectedIndex] = createState(0);
    const [mru, setMru] = createState<string[]>([]);

    const updateMru = (client: AstalHyprland.Client | null) => {
        if (!client || !client.address || client.address === '0x0') return;
        setMru((current) => {
            const next = current.filter((addr) => addr !== client.address);
            next.unshift(client.address);
            return next;
        });
    };

    const focusedClient = bind(hyprland, 'focused-client');

    const focusedClientUnsubscribe = focusedClient.subscribe(() => {
        updateMru(focusedClient());
    });
    updateMru(focusedClient());

    const clientsBinding = bind(hyprland, 'clients');
    const clientsList = computed(() => getSortedClients(clientsBinding(), mru()));

    const clampUnsubscribe = clientsList.subscribe(() => {
        const len = clientsList()?.length ?? 0;
        if (selectedIndex() >= len) {
            setSelectedIndex(Math.max(0, len - 1));
        }
    });

    const state: SwitcherState = {
        clientsList,
        selectedIndex,
        setSelectedIndex,
        heldStep: null,
        superReleased: false,
        boxRef: {current: null},
    };

    return (
        <Astal.Window
            ref={(self) => {
                reconcileSwitcherMru = () => updateMru(focusedClient());
                switcherWindow = self;
                switcher = state;
                self.connect('notify::is-active', () => {
                    if (!self.isActive) return;
                    // The compositor sends the modifier state right after giving the keyboard.
                    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                        if (self.visible) pickIfReleased(state, self);
                        return GLib.SOURCE_REMOVE;
                    });
                });
                const keys = new Gtk.EventControllerKey({
                    propagationPhase: Gtk.PropagationPhase.CAPTURE,
                });
                keys.connect('key-pressed', (_controller, keyval) =>
                    handleKeyPressed(state, keyval)
                );
                keys.connect('key-released', (_controller, keyval) =>
                    handleKeyReleased(state, keyval)
                );
                self.add_controller(keys);
                // The window covers the whole output: a press outside the card dismisses it.
                const click = new Gtk.GestureClick();
                click.connect('pressed', (_gesture, _presses, x, y) => {
                    const target = self.pick(x, y, Gtk.PickFlags.DEFAULT);
                    if (!target || target === self) closeSwitcher(state);
                });
                self.add_controller(click);
                onCleanup(() => {
                    self.remove_controller(keys);
                    self.remove_controller(click);
                    switcherWindow = null;
                    switcher = null;
                    reconcileSwitcherMru = null;
                    focusedClientUnsubscribe();
                    clampUnsubscribe();
                });
            }}
            name={'windowswitcher'}
            application={getApp()}
            namespace={'shade-switcher'}
            layer={Astal.Layer.OVERLAY}
            keymode={Astal.Keymode.EXCLUSIVE}
            visible={false}
            onMap={() => onOpen(state)}
            onUnmap={() => {
                state.heldStep = null;
            }}
            anchor={
                Astal.WindowAnchor.TOP |
                Astal.WindowAnchor.BOTTOM |
                Astal.WindowAnchor.LEFT |
                Astal.WindowAnchor.RIGHT
            }
            monitor={focusedMonitor.as((m) => monitorIndexFromHyprland(m))}
            // The window is transparent and the card is centered, far from the corners: the
            // window's rounded clip never changes a pixel but costs rounded-clip shaders on first draw.
            overflow={Gtk.Overflow.VISIBLE}
            css={TRANSPARENT_SURFACE_CSS}
        >
            <Gtk.Box
                ref={(self) => {
                    state.boxRef.current = self;
                }}
                focusable
                halign={Gtk.Align.CENTER}
                valign={Gtk.Align.CENTER}
                orientation={Gtk.Orientation.VERTICAL}
                spacing={SURFACE_SPACING}
                widthRequest={panelWidth}
                cssClasses={['card', 'background', 'switcher-panel']}
                css={`${OPAQUE_SURFACE_CSS} padding: ${SURFACE_PADDING}px;`}
            >
                <Gtk.ScrolledWindow
                    propagateNaturalHeight
                    maxContentWidth={panelWidth}
                    maxContentHeight={panelHeight}
                    hscrollbarPolicy={Gtk.PolicyType.NEVER}
                    vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
                    vexpand
                >
                    <Gtk.Box orientation={Gtk.Orientation.VERTICAL} spacing={8}>
                        <For each={clientsList}>
                            {(client: AstalHyprland.Client, index) => (
                                <SwitcherItem
                                    client={client}
                                    selected={computed(() => index() === selectedIndex())}
                                />
                            )}
                        </For>
                        <Adw.StatusPage
                            visible={clientsList.as((l) => l.length === 0)}
                            vexpand
                            cssClasses={['compact']}
                            title="Nenhuma janela aberta"
                            description="Pressione Esc para fechar o seletor."
                            iconName="window-new-symbolic"
                        />
                    </Gtk.Box>
                </Gtk.ScrolledWindow>
                {keyHint}
            </Gtk.Box>
        </Astal.Window>
    );
};
