import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import Screenshot from '@shade/services/capture/screenshot';
import {type Accessor, bind} from 'gnim';
import {fmtDuration} from '@shade/core/time';

export default ({vertical}: {vertical: Accessor<boolean>}) => {
    const screenshot = Screenshot.get_default();
    const duration = bind(screenshot, 'recordingElapsed').as((sec) =>
        fmtDuration((sec ?? 0) * 1000)
    );

    return (
        <Gtk.Button
            visible={bind(screenshot, 'recording')}
            onClicked={() => screenshot.stopRecording()}
            cssClasses={vertical.as((v) =>
                v ? ['flat', 'bar-vertical-content-button'] : ['flat']
            )}
            tooltipText={duration.as((value) => `Clique para parar a gravação (${value})`)}
        >
            <Gtk.Box
                spacing={4}
                orientation={vertical.as((v) =>
                    v ? Gtk.Orientation.VERTICAL : Gtk.Orientation.HORIZONTAL
                )}
            >
                <Gtk.Image iconName="media-record-symbolic" cssClasses={['error']} />
                <Gtk.Label
                    label={duration}
                    maxWidthChars={vertical.as((v) => (v ? 4 : 10))}
                    ellipsize={Pango.EllipsizeMode.END}
                    tooltipText={duration}
                />
            </Gtk.Box>
        </Gtk.Button>
    );
};
