import Astal from 'gi://Astal?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';
import {getApp} from '@shade/services/appHandle';
import AudioController from '@shade/services/audio/audioController';
import {getVolumeIcon} from '@shade/services/audio/icons';
import Brightness from '@shade/services/display/brightness';
import {getHyprland} from '@shade/services/hyprland';
import Touchpad from '@shade/services/input/touchpad';
import WindowManager from '@shade/services/state/windowManager';
import {monitorIndexFromHyprland} from '@shade/services/utils/monitors';
import {bind, computed, createState, onCleanup, With} from 'gnim';
import {prewarmSurface} from '../common/prewarmSurface';
import {OPAQUE_SURFACE_CSS} from '../common/surface';
import Popup, {HIDE_DELAY_MS} from './popup';
import Slider from './slider';
import TouchpadOsd from './touchpad';

/** Set while the OSD is mounted; lets bootstrap warm its surface before the first show. */
let warmOsdWindow: ((onSettled: () => void) => () => void) | null = null;

/** Warm the OSD's layer surface and renderer (see `prewarmSurface`); returns a cancel. */
export function prewarmOsd(onSettled: () => void): () => void {
    if (warmOsdWindow) return warmOsdWindow(onSettled);
    onSettled();
    return () => {};
}

export default () => {
    const hyprland = getHyprland();
    if (!hyprland) return null;
    const audio = AudioController.get_default();
    const brightness = Brightness.get_default();
    const touchpad = Touchpad.get_default();
    const speaker = bind(audio, 'defaultSpeaker');
    const microphone = bind(audio, 'defaultMicrophone');
    const speakerReveal = bind(audio, 'speakerOsdVisible');
    const micReveal = bind(audio, 'micOsdVisible');
    const screenReveal = bind(brightness, 'screenOsdVisible');
    const keyboardReveal = bind(brightness, 'kbdOsdVisible');
    const touchpadReveal = bind(touchpad, 'osdVisible');
    const screen = bind(brightness, 'screen');
    const keyboard = bind(brightness, 'kbd');
    const visible = computed(
        () =>
            (speakerReveal() && speaker() !== null) ||
            (micReveal() && microphone() !== null) ||
            (screenReveal() && screen() >= 0) ||
            (keyboardReveal() && keyboard() >= 0) ||
            touchpadReveal()
    );
    // Keep the window mapped until the revealers finish their slide-out animation.
    const [windowVisible, setWindowVisible] = createState(visible());
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    onCleanup(
        visible.subscribe(() => {
            if (hideTimer !== undefined) clearTimeout(hideTimer);
            if (visible()) {
                setWindowVisible(true);
                return;
            }
            hideTimer = setTimeout(() => setWindowVisible(false), HIDE_DELAY_MS + 50);
        })
    );
    onCleanup(() => {
        if (hideTimer !== undefined) clearTimeout(hideTimer);
    });
    return (
        <Astal.Window
            name="osd"
            namespace="shade-osd"
            application={getApp()}
            visible={windowVisible}
            keymode={Astal.Keymode.NONE}
            layer={Astal.Layer.OVERLAY}
            anchor={Astal.WindowAnchor.BOTTOM}
            margin={24}
            widthRequest={250}
            cssClasses={['background']}
            css={OPAQUE_SURFACE_CSS}
            monitor={bind(hyprland, 'focused-monitor').as(monitorIndexFromHyprland)}
            ref={(self) => {
                const manager = WindowManager.get_default();
                manager.setOsd(self);
                warmOsdWindow = (onSettled) =>
                    prewarmSurface(self, {
                        wanted: windowVisible,
                        setPrewarming: () => {},
                        onSettled,
                    });
                onCleanup(() => {
                    warmOsdWindow = null;
                    if (manager.osd === self) manager.setOsd(null);
                });
            }}
        >
            <Gtk.Box
                orientation={Gtk.Orientation.VERTICAL}
                cssClasses={['card', 'background', 'vertical']}
                spacing={8}
                css="padding: 8px;"
            >
                <With value={speaker}>
                    {(device) =>
                        device ? (
                            <Popup
                                widget={Slider({
                                    iconName: getVolumeIcon(device, 'audio-volume-muted-symbolic'),
                                    value: bind(device, 'volume'),
                                })}
                                reveal={speakerReveal}
                            />
                        ) : null
                    }
                </With>
                <Popup
                    widget={Slider({iconName: 'display-brightness-symbolic', value: screen})}
                    reveal={computed(() => screenReveal() && screen() >= 0)}
                />
                <Popup
                    widget={Slider({iconName: 'keyboard-brightness-symbolic', value: keyboard})}
                    reveal={computed(() => keyboardReveal() && keyboard() >= 0)}
                />
                <With value={microphone}>
                    {(device) =>
                        device ? (
                            <Popup
                                widget={Slider({
                                    iconName: getVolumeIcon(
                                        device,
                                        'microphone-sensitivity-muted-symbolic'
                                    ),
                                    value: bind(device, 'volume'),
                                })}
                                reveal={micReveal}
                            />
                        ) : null
                    }
                </With>
                <Popup widget={<TouchpadOsd />} reveal={touchpadReveal} />
            </Gtk.Box>
        </Astal.Window>
    );
};
