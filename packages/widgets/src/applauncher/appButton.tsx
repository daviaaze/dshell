import type Apps from 'gi://AstalApps';
import Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import {generalSettings} from '@shade/core/settings/general.gschema';
import {bus} from '@shade/services/bus';
import CompositorSettings from '@shade/services/compositor/store';
import {launchApp} from '@shade/services/state/apps';
import WindowManager from '@shade/services/state/windowManager';
import {type Accessor, computed} from 'gnim';

/** Close the launcher, record the launch for frecency ranking and start the app. */
export function launchFromLauncher(application: Apps.Application) {
    const desktopId = application.entry ?? application.name;
    if (desktopId) {
        bus.emit('search:frecency:record', desktopId);
    }
    const launcher = WindowManager.get_default().applauncher;
    if (launcher) launcher.visible = false;
    application.frequency += 1;
    launchApp(application);
}

/**
 * One reusable result row. The row is built once and rebinds to whichever app
 * occupies its slot, so a new query updates labels instead of rebuilding widgets.
 * Hidden while its slot holds no app.
 */
export default ({
    application,
    highlighted,
}: {
    application: Accessor<Apps.Application | undefined>;
    /** True for the row that Enter will launch. */
    highlighted: Accessor<boolean>;
}) => {
    const shortcutEnabled = generalSettings().launcherShortcutBadges();
    const shortcut = computed(() => {
        const app = application();
        if (!app || !shortcutEnabled) return undefined;
        return CompositorSettings.get_default().getLaunchShortcut(app.entry ?? app.name)?.keys;
    });
    return (
        <Gtk.Button
            visible={application.as((a) => a !== undefined)}
            cursor={Gdk.Cursor.new_from_name('pointer', null)}
            cssClasses={computed(() =>
                highlighted()
                    ? ['app-button', 'flat', 'app-button-primary']
                    : ['app-button', 'flat']
            )}
            onClicked={() => {
                const app = application();
                if (app) launchFromLauncher(app);
            }}
        >
            <Gtk.Box spacing={8}>
                <Gtk.Image iconName={application.as((a) => a?.iconName || '')} pixelSize={48} />
                <Gtk.Box orientation={Gtk.Orientation.VERTICAL}>
                    <Gtk.Label
                        wrap
                        cssClasses={['title-2']}
                        label={application.as((a) => a?.name ?? '')}
                        xalign={0}
                    />
                    <Gtk.Label
                        cssClasses={['body']}
                        label={application.as((a) => a?.description ?? '')}
                        tooltipText={application.as((a) => a?.description ?? '')}
                        xalign={0}
                        maxWidthChars={40}
                        ellipsize={Pango.EllipsizeMode.END}
                    />
                    <Gtk.Label
                        visible={shortcut.as((s) => !!s)}
                        cssClasses={['caption', 'dimmed']}
                        label={shortcut.as((s) => (s ? `Atalho: ${s}` : ''))}
                        xalign={0}
                    />
                </Gtk.Box>
            </Gtk.Box>
        </Gtk.Button>
    );
};
