import type Notifd from 'gi://AstalNotifd';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import {cleanupNode, connectFor} from '@shade/core/connectFor';
import logger from '@shade/core/logger';
import {generalSettings} from '@shade/core/settings/general.gschema';
import {useNotifd} from '@shade/services/notifications/useNotifd';
import {createState, effect, For, onCleanup} from 'gnim';
import Notification from '../common/notification';

/**
 * LockscreenNotifications displays active notifications without revealing
 * content unless the user explicitly allows it in notification settings.
 * Redacted cards retain a generic presence label and dismissal control.
 */

const MAX_NOTIFICATIONS = 20;

const LockscreenContent = ({notifd}: {notifd: Notifd.Notifd}) => {
    const settings = generalSettings();
    const [showContent, setShowContent] = createState(settings.notificationLockscreenContent());
    const [notifications, setNotifications] = createState<Notifd.Notification[]>([]);

    const addNotification = (id: number) => {
        const n = notifd.get_notification(id);
        if (!n) return;

        setNotifications((prev) => {
            // De-duplicate by id (notified can fire for updates to existing notifs)
            const filtered = prev.filter((x) => x.id !== id);
            const next = [n, ...filtered];
            // Cap to prevent unbounded growth on the lockscreen
            return next.slice(0, MAX_NOTIFICATIONS);
        });
    };

    const removeNotification = (id: number) =>
        setNotifications((prev) => prev.filter((x) => x.id !== id));

    const closeAction = (notif: Notifd.Notification) => {
        try {
            notif.dismiss();
        } catch (e) {
            logger.warn('lockscreen', 'failed to dismiss notification:', e);
        }
        removeNotification(notif.id);
    };

    return (
        <Gtk.ScrolledWindow
            visible={notifications.as((n) => n.length > 0)}
            propagateNaturalHeight
            maxContentHeight={300}
            hscrollbarPolicy={Gtk.PolicyType.NEVER}
            vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
            ref={(_self) => {
                // Seed with currently-active notifications (some may have
                // arrived before the screen locked)
                try {
                    const active = notifd.get_notifications();
                    if (active && active.length > 0) {
                        setNotifications(active.slice(0, MAX_NOTIFICATIONS).reverse());
                    }
                } catch (e) {
                    logger.warn('lockscreen', 'failed to seed notifications:', e);
                }

                const node = {};
                connectFor(node, settings.raw, 'changed', (_, key) => {
                    if (key === 'notification-lockscreen-content') {
                        setShowContent(settings.notificationLockscreenContent());
                    }
                });
                connectFor(node, notifd, 'notified', (_, id) => addNotification(id as number));
                connectFor(node, notifd, 'resolved', (_, id) => removeNotification(id as number));
                onCleanup(() => cleanupNode(node));
            }}
        >
            <Gtk.Box orientation={Gtk.Orientation.VERTICAL} spacing={8}>
                <For each={notifications}>
                    {(n: Notifd.Notification) =>
                        showContent() ? (
                            <Notification
                                notification={n}
                                variant="lockscreen"
                                closeAction={closeAction}
                                showProgress={false}
                                showActions={false}
                            />
                        ) : (
                            <Gtk.Box cssClasses={['card']} spacing={8} halign={Gtk.Align.FILL}>
                                <Gtk.Box
                                    orientation={Gtk.Orientation.VERTICAL}
                                    spacing={4}
                                    marginTop={12}
                                    marginBottom={12}
                                    marginStart={12}
                                    hexpand
                                >
                                    <Gtk.Label
                                        label="Nova notificação"
                                        cssClasses={['heading']}
                                        xalign={0}
                                    />
                                    <Gtk.Label
                                        label="Conteúdo oculto até desbloquear."
                                        cssClasses={['caption', 'dimmed']}
                                        wrap
                                        xalign={0}
                                    />
                                </Gtk.Box>
                                <Gtk.Button
                                    iconName="window-close-symbolic"
                                    cssClasses={['flat', 'circular']}
                                    valign={Gtk.Align.CENTER}
                                    tooltipText="Dispensar notificação"
                                    marginEnd={8}
                                    onClicked={() => closeAction(n)}
                                    ref={(self) =>
                                        self.update_property(
                                            [Gtk.AccessibleProperty.LABEL],
                                            [
                                                new GObject.Value(
                                                    GObject.TYPE_STRING,
                                                    'Dispensar notificação'
                                                ),
                                            ]
                                        )
                                    }
                                />
                            </Gtk.Box>
                        )
                    }
                </For>
            </Gtk.Box>
        </Gtk.ScrolledWindow>
    );
};

export const LockscreenNotifications = () => {
    const {value: notifd, resolved} = useNotifd();

    effect(() => {
        if (resolved() && notifd() === null) {
            logger.warn('lockscreen', 'Notifd unavailable — no notifications on lockscreen');
        }
    });

    return (
        <For each={notifd.as((n) => (n ? [n] : []))}>
            {(n: Notifd.Notifd) => <LockscreenContent notifd={n} />}
        </For>
    );
};
