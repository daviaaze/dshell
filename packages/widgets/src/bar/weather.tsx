import Pango from 'gi://Pango?version=1.0';
import Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';
import Weather from '@shade/services/location/weather';
import {type Accessor, bind} from 'gnim';
import {setAccessibleName} from '../common/iconButton';
import {usePopoverCleanup} from '../common/popoverCleanup';
import {WeatherWidget} from '../common/weatherWidget';
import {Deferred} from './deferred';
import type {IdleQueue} from './idleQueue';

export const WeatherButton = ({
    queue,
    vertical,
    visible = true,
}: {
    /** The forecast popover builds in its own slice of this queue, long before it is opened. */
    queue: IdleQueue;
    vertical: Accessor<boolean>;
    visible?: boolean | Accessor<boolean>;
}) => {
    const svc = Weather.get_default();
    const iconName = bind(svc, 'weatherIcon');
    const tempLabel = bind(svc, 'tempSummary');

    return (
        <Gtk.MenuButton
            direction={vertical.as((v) => (v ? Gtk.ArrowType.RIGHT : Gtk.ArrowType.UP))}
            cursor={Gdk.Cursor.new_from_name('pointer', null)}
            visible={visible}
            cssClasses={vertical.as((v) =>
                v ? ['flat', 'bar-vertical-content-button'] : ['flat']
            )}
            tooltipText="Previsão do tempo"
            ref={(self) => {
                setAccessibleName('Previsão do tempo', 'Abre a previsão do tempo.')(self);
                usePopoverCleanup(self);
            }}
        >
            <Gtk.Popover slot="popover" widthRequest={320}>
                <Deferred queue={queue}>{() => <WeatherWidget />}</Deferred>
            </Gtk.Popover>
            <Gtk.Box
                orientation={vertical.as((v) =>
                    v ? Gtk.Orientation.VERTICAL : Gtk.Orientation.HORIZONTAL
                )}
                spacing={4}
            >
                <Gtk.Image pixelSize={22} iconName={iconName} />
                <Gtk.Label
                    cssClasses={['heading']}
                    label={tempLabel}
                    maxWidthChars={vertical.as((v) => (v ? 4 : 12))}
                    ellipsize={Pango.EllipsizeMode.END}
                    tooltipText={tempLabel}
                />
            </Gtk.Box>
        </Gtk.MenuButton>
    );
};
