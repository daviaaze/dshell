import Adw from 'gi://Adw?version=1';
import type Notifd from 'gi://AstalNotifd';
import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import {IconNames} from '@shade/core/iconNames';
import {relativeTime} from '@shade/core/time';
import {
    type Accessor,
    computed,
    createState,
    effect,
    For,
    type MaybeAccessor,
    onCleanup,
    prop,
} from 'gnim';
import {
    distinctImage,
    parseNotificationBody,
    resolveNotificationImage,
} from './notificationContent';
import {
    actionButtons,
    hasDefaultAction,
    type NotificationActionButton,
    type NotificationVariant,
    notificationTextBounds,
    notificationUrgency,
} from './notificationModel';
import {
    type NotificationSnapshot,
    relativeTimeDelayMs,
    reuseActionButtons,
    sameSnapshot,
} from './notificationSnapshot';
import {watchScaledImage} from './scaledImage';
import {COMPACT_SURFACE_PADDING} from './surface';

/** Progress is a thin bar; 10 Hz is enough and wakes the loop a fifth as often as 50 ms did. */
const PROGRESS_TICK_MS = 100;

/** Update properties in place, including when the daemon replaces an object with the same id. */
function notificationSnapshot(
    source: Accessor<Notifd.Notification>
): Accessor<NotificationSnapshot> {
    const read = (notification: Notifd.Notification): NotificationSnapshot => ({
        summary: notification.summary,
        body: notification.body,
        appName: notification.appName,
        appIcon: notification.appIcon,
        time: notification.time,
        image: notification.image,
        urgency: notification.urgency,
        actions: notification.actions.map(({id, label}) => ({id, label})),
    });
    // Value equality: a `notify` that changed nothing visible must not rerun any effect.
    const [snapshot, setSnapshot] = createState(read(source()), {equals: sameSnapshot});
    effect(() => {
        const notification = source();
        const refresh = () => setSnapshot(read(notification));
        const signal = notification.connect('notify', refresh);
        refresh();
        onCleanup(() => notification.disconnect(signal));
    });
    return snapshot;
}

/**
 * Run `tick` while `widget` is mapped, then again after the delay it returns (null stops until
 * the next map). Unlike a free-running timer, nothing wakes the main loop for a hidden card.
 * The returned function restarts the cycle now, e.g. after the input of `tick` changed.
 */
function tickWhileMapped(widget: Gtk.Widget, tick: () => number | null): () => void {
    let source = 0;
    const stop = () => {
        if (source === 0) return;
        GLib.source_remove(source);
        source = 0;
    };
    const run = () => {
        stop();
        if (!widget.get_mapped()) return;
        const delay = tick();
        if (delay === null) return;
        source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            source = 0;
            run();
            return GLib.SOURCE_REMOVE;
        });
    };
    widget.connect('map', run);
    widget.connect('unmap', stop);
    widget.connect('destroy', stop);
    return run;
}

const hasIcon = (name: string) =>
    Gtk.IconTheme.get_for_display(Gdk.Display.get_default() as Gdk.Display).has_icon(name);

/**
 * Show an `image` or `app_icon` value. An unusable one shows `fallback`, or hides the image when
 * there is none. Must run inside a reactive scope.
 */
export function watchNotificationIcon(
    image: Gtk.Image,
    source: Accessor<string>,
    size: number,
    fallback = ''
): void {
    const target = computed(() => resolveNotificationImage(source(), hasIcon));
    watchScaledImage(
        computed(() => {
            const current = target();
            return current && 'path' in current ? current.path : '';
        }),
        size,
        (texture) => {
            if (texture) {
                image.set_from_paintable(texture);
                image.visible = true;
                return;
            }
            // `apply(null)` runs inside the loader's effect, so this also follows name changes.
            const current = target();
            const name = current && 'iconName' in current ? current.iconName : fallback;
            image.iconName = name;
            image.visible = !!name;
        },
        'notification'
    );
}

function CardHeader({
    snapshot,
    closeLabel,
    closeOpacity,
    onClose,
}: {
    snapshot: Accessor<NotificationSnapshot>;
    closeLabel: string;
    closeOpacity: Accessor<number>;
    onClose: () => void;
}) {
    const time = computed(() => snapshot().time);
    return (
        <Gtk.Box spacing={8}>
            <Gtk.Image
                pixelSize={16}
                ref={(self) =>
                    watchNotificationIcon(
                        self,
                        computed(() => snapshot().appIcon),
                        32,
                        IconNames.dialogInformation
                    )
                }
            />
            <Gtk.Label
                cssClasses={['caption', 'dimmed']}
                label={snapshot.as((n) => n.appName || 'Notificação')}
                tooltipText={snapshot.as((n) => n.appName)}
                ellipsize={Pango.EllipsizeMode.END}
                widthChars={1}
                maxWidthChars={24}
                hexpand
                xalign={0}
            />
            <Gtk.Label
                cssClasses={['caption', 'dimmed', 'numeric']}
                label={time.as((t) => relativeTime(t))}
                ref={(self) => {
                    // Seconds while the card is young, then once per minute/hour/day, and
                    // nothing at all while the card is not on screen.
                    const refresh = tickWhileMapped(self, () => {
                        const t = time();
                        self.label = relativeTime(t);
                        return relativeTimeDelayMs(Date.now() / 1000 - t);
                    });
                    effect(() => {
                        time();
                        refresh();
                    });
                }}
            />
            <Gtk.Button
                cssClasses={['flat', 'circular']}
                iconName={IconNames.windowClose}
                tooltipText={closeLabel}
                opacity={closeOpacity}
                onClicked={onClose}
                ref={(self) =>
                    self.update_property(
                        [Gtk.AccessibleProperty.LABEL],
                        [new GObject.Value(GObject.TYPE_STRING, closeLabel)]
                    )
                }
            />
        </Gtk.Box>
    );
}

function CardMessage({
    snapshot,
    variant,
}: {
    snapshot: Accessor<NotificationSnapshot>;
    variant: NotificationVariant;
}) {
    const bounds = notificationTextBounds(variant);
    const image = computed(() => distinctImage(snapshot().image, snapshot().appIcon, hasIcon));
    const content = computed(() => parseNotificationBody(snapshot().body));
    const [imageShown, setImageShown] = createState(false);
    const imageSize = variant === 'popup' ? 48 : 64;
    return (
        <Gtk.Box orientation={Gtk.Orientation.VERTICAL} spacing={8} hexpand>
            <Gtk.Box spacing={8}>
                <Gtk.Image
                    visible={snapshot.as((n) => notificationUrgency(n.urgency).critical)}
                    iconName={IconNames.dialogWarning}
                    pixelSize={16}
                    valign={Gtk.Align.START}
                    cssClasses={['error']}
                    tooltipText="Notificação crítica"
                    ref={(self) =>
                        self.update_property(
                            [Gtk.AccessibleProperty.LABEL],
                            [new GObject.Value(GObject.TYPE_STRING, 'Notificação crítica')]
                        )
                    }
                />
                <Gtk.Label
                    cssClasses={['heading']}
                    label={snapshot.as((n) => n.summary || 'Notificação')}
                    tooltipText={snapshot.as((n) => n.summary)}
                    wrap
                    wrapMode={Pango.WrapMode.WORD_CHAR}
                    lines={bounds.summaryLines}
                    ellipsize={Pango.EllipsizeMode.END}
                    widthChars={1}
                    maxWidthChars={40}
                    hexpand
                    xalign={0}
                />
            </Gtk.Box>
            <Gtk.Box visible={computed(() => imageShown() || !!content().text.trim())} spacing={8}>
                <Gtk.Image
                    visible={false}
                    ref={(self) => {
                        self.connect('notify::visible', () => setImageShown(self.visible));
                        watchNotificationIcon(self, image, imageSize * 2);
                    }}
                    pixelSize={imageSize}
                    valign={Gtk.Align.START}
                />
                <Gtk.Label
                    visible={content.as((c) => !!c.text.trim())}
                    cssClasses={['body']}
                    useMarkup
                    label={content.as((c) => c.markup)}
                    // A link on the lock screen must not open anything behind it.
                    onActivateLink={() => variant === 'lockscreen'}
                    wrap
                    wrapMode={Pango.WrapMode.WORD_CHAR}
                    lines={bounds.bodyLines}
                    ellipsize={
                        bounds.bodyLines > 0 ? Pango.EllipsizeMode.END : Pango.EllipsizeMode.NONE
                    }
                    widthChars={1}
                    maxWidthChars={40}
                    hexpand
                    xalign={0}
                />
            </Gtk.Box>
        </Gtk.Box>
    );
}

function CardActions({
    notification,
    actions,
    onActionInvoked,
}: {
    notification: Accessor<Notifd.Notification>;
    actions: Accessor<NotificationActionButton[]>;
    onActionInvoked?: () => void;
}) {
    return (
        <Gtk.Box
            visible={actions.as((items) => items.length > 0)}
            orientation={Gtk.Orientation.VERTICAL}
            spacing={8}
            marginTop={4}
        >
            <Gtk.Separator />
            <Gtk.FlowBox
                selectionMode={Gtk.SelectionMode.NONE}
                minChildrenPerLine={1}
                maxChildrenPerLine={10}
                columnSpacing={8}
                rowSpacing={8}
                homogeneous
            >
                <For each={actions}>
                    {(action) => (
                        <Gtk.Button
                            cssClasses={action.suggested ? ['suggested-action'] : ['flat']}
                            tooltipText={action.label}
                            onClicked={() => {
                                notification().invoke(action.id);
                                onActionInvoked?.();
                            }}
                        >
                            <Gtk.Label
                                label={action.label}
                                wrap
                                wrapMode={Pango.WrapMode.WORD_CHAR}
                                widthChars={1}
                                maxWidthChars={18}
                            />
                        </Gtk.Button>
                    )}
                </For>
            </Gtk.FlowBox>
        </Gtk.Box>
    );
}

/**
 * One stable card for toasts, the center and allowed lock-screen content.
 * Toast countdown/progress share their owner's clock; the center never expires cards.
 */
export default ({
    notification,
    closeAction,
    pauseDismiss,
    resumeDismiss,
    showProgress = false,
    progress,
    showActions = true,
    variant = 'popup',
    maxHeight,
    onDefaultAction,
    onActionInvoked,
}: {
    notification: MaybeAccessor<Notifd.Notification>;
    closeAction: (notif: Notifd.Notification, self: Gtk.Widget) => void;
    pauseDismiss?: () => void;
    resumeDismiss?: () => void;
    showProgress?: boolean;
    progress?: () => number;
    showActions?: boolean;
    variant?: NotificationVariant;
    maxHeight?: Accessor<number>;
    onDefaultAction?: () => void;
    onActionInvoked?: () => void;
}) => {
    const current = prop(notification);
    const snapshot = notificationSnapshot(current);
    const critical = computed(() => notificationUrgency(snapshot().urgency).critical);
    let lastButtons: NotificationActionButton[] = [];
    const actions = computed(() => {
        lastButtons = reuseActionButtons(lastButtons, actionButtons(snapshot().actions));
        return lastButtons;
    });
    const defaultEnabled = computed(
        () => showActions && !!onDefaultAction && hasDefaultAction(snapshot().actions)
    );
    const [hovered, setHovered] = createState(false);
    const [focused, setFocused] = createState(false);
    const closeOpacity = computed(() => (variant !== 'popup' || hovered() || focused() ? 1 : 0));
    const closeLabel =
        variant === 'popup' ? 'Fechar aviso de notificação' : 'Dispensar notificação';
    let card: Gtk.Box;

    const content = (
        <Gtk.Box orientation={Gtk.Orientation.VERTICAL} spacing={8} hexpand>
            <CardHeader
                snapshot={snapshot}
                closeLabel={closeLabel}
                closeOpacity={closeOpacity}
                onClose={() => closeAction(current(), card)}
            />
            <For each={defaultEnabled.as((enabled) => [enabled])}>
                {(enabled: boolean) =>
                    enabled ? (
                        <Gtk.Button
                            cssClasses={['flat']}
                            css="padding: 0;"
                            tooltipText="Abrir notificação"
                            onClicked={() => onDefaultAction?.()}
                            ref={(self) => self.set_cursor_from_name('pointer')}
                        >
                            <CardMessage snapshot={snapshot} variant={variant} />
                        </Gtk.Button>
                    ) : (
                        <CardMessage snapshot={snapshot} variant={variant} />
                    )
                }
            </For>
            {showProgress && progress ? (
                <Gtk.ProgressBar
                    visible={critical.as((value) => !value)}
                    fraction={progress()}
                    ref={(self) =>
                        tickWhileMapped(self, () => {
                            const fraction = progress();
                            if (fraction !== self.fraction) self.fraction = fraction;
                            return fraction > 0 ? PROGRESS_TICK_MS : null;
                        })
                    }
                />
            ) : null}
            {showActions ? (
                <CardActions
                    notification={current}
                    actions={actions}
                    onActionInvoked={onActionInvoked}
                />
            ) : null}
        </Gtk.Box>
    );

    return (
        <Adw.Clamp
            widthRequest={variant === 'popup' ? 360 : -1}
            maximumSize={variant === 'popup' ? 360 : 10000}
            tighteningThreshold={variant === 'popup' ? 360 : 10000}
            hexpand
        >
            <Gtk.Box
                name={current().id.toString()}
                cssClasses={['card', 'vertical']}
                css={variant === 'popup' ? 'background-color: var(--window-bg-color);' : ''}
                orientation={Gtk.Orientation.VERTICAL}
                ref={(self) => {
                    card = self;
                    const motion = Gtk.EventControllerMotion.new();
                    motion.connect('enter', () => {
                        setHovered(true);
                        pauseDismiss?.();
                    });
                    motion.connect('leave', () => {
                        setHovered(false);
                        resumeDismiss?.();
                    });
                    self.add_controller(motion);
                    const focus = Gtk.EventControllerFocus.new();
                    focus.connect('enter', () => setFocused(true));
                    focus.connect('leave', () => setFocused(false));
                    self.add_controller(focus);
                }}
            >
                <Gtk.Box
                    spacing={8}
                    marginTop={COMPACT_SURFACE_PADDING}
                    marginBottom={COMPACT_SURFACE_PADDING}
                    marginStart={COMPACT_SURFACE_PADDING}
                    marginEnd={COMPACT_SURFACE_PADDING}
                >
                    <Gtk.Box
                        visible={critical}
                        cssClasses={['error', 'vertical']}
                        css="background-color: var(--error-color);"
                        orientation={Gtk.Orientation.VERTICAL}
                        widthRequest={3}
                    />
                    {maxHeight ? (
                        <Gtk.ScrolledWindow
                            propagateNaturalHeight
                            maxContentHeight={maxHeight.as((height) =>
                                Math.max(1, height - COMPACT_SURFACE_PADDING * 2)
                            )}
                            hscrollbarPolicy={Gtk.PolicyType.NEVER}
                            vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
                            hexpand
                        >
                            {content}
                        </Gtk.ScrolledWindow>
                    ) : (
                        content
                    )}
                </Gtk.Box>
            </Gtk.Box>
        </Adw.Clamp>
    );
};
