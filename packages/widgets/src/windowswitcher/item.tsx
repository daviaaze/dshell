import type AstalHyprland from 'gi://AstalHyprland?version=0.1';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import {workspaceLabel} from '@shade/services/hyprland';
import {getAppIcon} from '@shade/services/state/apps';
import {type Accessor, computed, onCleanup} from 'gnim';

const UNTITLED = 'Janela sem título';

export default ({
    client,
    selected,
}: {
    client: AstalHyprland.Client;
    selected: Accessor<boolean>;
}) => (
    <Gtk.Box
        ref={(self) => {
            // Keep the selected row inside the scroller's viewport.
            onCleanup(
                selected.subscribe(() => {
                    if (!selected()) return;
                    const viewport = self.get_ancestor(Gtk.Viewport.$gtype);
                    if (viewport instanceof Gtk.Viewport) viewport.scroll_to(self, null);
                })
            );
        }}
        spacing={12}
        cssClasses={computed(() => [
            'card',
            selected() ? 'switcher-item-selected' : 'switcher-item',
        ])}
        marginTop={5}
        marginBottom={5}
        marginStart={14}
        marginEnd={14}
        valign={Gtk.Align.CENTER}
    >
        <Gtk.Image iconName={getAppIcon(client)} pixelSize={48} valign={Gtk.Align.CENTER} />
        <Gtk.Box
            orientation={Gtk.Orientation.VERTICAL}
            valign={Gtk.Align.CENTER}
            spacing={2}
            hexpand
        >
            <Gtk.Label
                label={client.title || client.class || UNTITLED}
                maxWidthChars={35}
                wrap
                wrapMode={Pango.WrapMode.WORD_CHAR}
                lines={2}
                tooltipText={client.title || client.class || UNTITLED}
                onQueryTooltip={(_self, _x, _y, _keyboard, tooltip) => {
                    tooltip.set_custom(
                        new Gtk.Label({
                            label: client.title || client.class || UNTITLED,
                            wrap: true,
                            wrapMode: Pango.WrapMode.WORD_CHAR,
                            maxWidthChars: 60,
                            xalign: 0,
                        })
                    );
                    return true;
                }}
                ellipsize={Pango.EllipsizeMode.END}
                xalign={0}
                cssClasses={['title-3']}
            />
            <Gtk.Label
                label={client.class || ''}
                maxWidthChars={35}
                ellipsize={Pango.EllipsizeMode.END}
                xalign={0}
                cssClasses={['caption']}
            />
        </Gtk.Box>
        <Gtk.Label
            label={client.workspace ? workspaceLabel(client.workspace) : '?'}
            cssClasses={['numeric', 'caption']}
            valign={Gtk.Align.CENTER}
            halign={Gtk.Align.END}
        />
    </Gtk.Box>
);
