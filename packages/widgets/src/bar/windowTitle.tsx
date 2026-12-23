import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import {getHyprland} from '@shade/services/hyprland';
import {getAppIcon} from '@shade/services/state/apps';
import {type Accessor, bind, computed, With} from 'gnim';

export default ({
    visible: settingsVisible,
    vertical,
}: {
    visible: Accessor<boolean>;
    vertical: Accessor<boolean>;
}) => {
    const hyprland = getHyprland();
    if (!hyprland) return null;
    const client = bind(hyprland, 'focused-client');
    const orientation = vertical.as((v) =>
        v ? Gtk.Orientation.VERTICAL : Gtk.Orientation.HORIZONTAL
    );
    const cssClasses = vertical.as((v) => ['linked', v ? 'vertical' : 'horizontal']);
    const horizontal = vertical.as((v) => !v);

    return (
        <With value={client}>
            {(focused) => {
                if (!focused || focused.address === '0x0') return null;
                const clientTitle = bind(focused, 'title');
                const clientClass = bind(focused, 'class');
                const title = computed(() => clientTitle() || clientClass() || '');
                const appIcon = computed(() => {
                    clientClass();
                    return getAppIcon(focused);
                });
                return (
                    <Gtk.Box
                        visible={settingsVisible}
                        spacing={8}
                        orientation={orientation}
                        valign={Gtk.Align.CENTER}
                        halign={Gtk.Align.CENTER}
                        cssClasses={cssClasses}
                        tooltipText={title}
                    >
                        <Gtk.Image iconName={appIcon} pixelSize={16} />
                        <Gtk.Label
                            visible={horizontal}
                            label={title}
                            maxWidthChars={40}
                            ellipsize={Pango.EllipsizeMode.END}
                        />
                    </Gtk.Box>
                );
            }}
        </With>
    );
};
