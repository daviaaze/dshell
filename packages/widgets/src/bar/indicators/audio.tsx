import Gtk from 'gi://Gtk?version=4.0';
import AudioController from '@shade/services/audio/audioController';
import AppMixer from '@shade/services/audio/mixer';
import {bind, computed, effect} from 'gnim';
import {setAccessibleName} from '../../common/iconButton';

const MUTED_SPEAKER_ICON = 'audio-volume-muted-symbolic';
const MUTED_MIC_ICON = 'microphone-sensitivity-muted-symbolic';

/** `vol` and `mute` are null while there is no default device. */
function volumeTooltip(name: string, vol: number | null, mute: boolean | null): string {
    if (vol === null) return name;
    return mute ? `${name}: silenciado` : `${name}: ${Math.round(vol * 100)}%`;
}

/**
 * Speaker icon — real-time volume/mute state from AstalWp (WirePlumber).
 * Uses bind(audioCtrl, 'defaultSpeaker', 'volume') / bind(endpoint, 'mute')
 * so the icon updates on every endpoint change, not just when the default
 * speaker changes.
 */
export const SpeakerIndicator = () => {
    const audioCtrl = AudioController.get_default();

    // Real-time volume and mute from the endpoint itself.
    // bind() with chained props uses computed({equals:()=>false}) internally,
    // so it re-evaluates on every notify: re-renders on every volume/mute change.
    const speakerVol = bind(audioCtrl, 'defaultSpeaker', 'volume');
    const speakerMute = bind(audioCtrl, 'defaultSpeaker', 'mute');
    const speakerIcon = bind(audioCtrl, 'defaultSpeaker', 'volume-icon');

    const iconName = computed(() => {
        const vol = speakerVol();
        const mute = speakerMute();
        if (vol !== null && (mute || vol === 0)) return MUTED_SPEAKER_ICON;
        return speakerIcon() ?? MUTED_SPEAKER_ICON;
    });

    const speakerLabel = computed(() => volumeTooltip('Volume', speakerVol(), speakerMute()));

    return (
        <Gtk.Image
            visible={bind(audioCtrl, 'speakers').as((s) => s.length > 0)}
            iconName={iconName}
            tooltipText={speakerLabel}
            accessibleRole={Gtk.AccessibleRole.IMG}
            ref={(self) => effect(() => setAccessibleName(speakerLabel())(self))}
            pixelSize={18}
        />
    );
};

/**
 * Microphone icon — real-time volume/mute state from AstalWp.
 */
export const MicrophoneIndicator = () => {
    const audioCtrl = AudioController.get_default();
    const mixer = AppMixer.get_default();

    const micVol = bind(audioCtrl, 'defaultMicrophone', 'volume');
    const micMute = bind(audioCtrl, 'defaultMicrophone', 'mute');
    const micIcon = bind(audioCtrl, 'defaultMicrophone', 'volume-icon');

    const iconName = computed(() => {
        const vol = micVol();
        const mute = micMute();
        if (vol !== null && (mute || vol === 0)) return MUTED_MIC_ICON;
        return micIcon() ?? MUTED_MIC_ICON;
    });

    const micLabel = computed(() => volumeTooltip('Microfone em uso', micVol(), micMute()));

    return (
        <Gtk.Image
            visible={bind(mixer, 'microphoneInUse')}
            iconName={iconName}
            tooltipText={micLabel}
            accessibleRole={Gtk.AccessibleRole.IMG}
            ref={(self) => effect(() => setAccessibleName(micLabel())(self))}
            pixelSize={18}
        />
    );
};
