import Adw from 'gi://Adw?version=1';
import {type Debounced, debounce} from '@shade/core/timer';
import Gtk from 'gi://Gtk?version=4.0';
import logger from '@shade/core/logger';
import Touchpad from '@shade/services/input/touchpad';
import {CompositorPort} from '@shade/services/compositor/port';
import {bind, createState} from 'gnim';
import {errorMessage} from './errorMessage';
import {createEchoGuard} from './echoGuard';

export function normalizeHyprOptionKey(key: string): string {
    return key.replaceAll(':', '.').replaceAll('-', '_');
}

const SLIDER_APPLY_DELAY_MS = 150;

const compositor = new CompositorPort();

function toBoolean(value: string, fallback: boolean): boolean {
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
    return fallback;
}

export default () => {
    const [error, setError] = createState('');
    const guard = createEchoGuard();

    const loadOption = (key: string, fallback: string, apply: (value: string) => void): void => {
        // Current compositor values arrive after the page is built; writing them into a control
        // must not be echoed back to the compositor as if the user had changed it.
        compositor
            .getOption(key, fallback)
            .then((value) => guard.apply(() => apply(value)))
            .catch((cause) => {
                logger.error('settings-mouse', `Failed to read Hyprland option ${key}:`, cause);
            });
    };
    const loadBoolean = (key: string, fallback: boolean, apply: (value: boolean) => void): void =>
        loadOption(key, String(fallback), (value) => apply(toBoolean(value, fallback)));

    const setOption = guard.guarded((key: string, value: string | number | boolean): void => {
        setError('');
        compositor.setConfigOption(normalizeHyprOptionKey(key), value).catch((cause) => {
            logger.error('settings-mouse', `Failed to set Hyprland option ${key}:`, cause);
            setError(`Não foi possível aplicar ${key}: ${errorMessage(cause)}`);
        });
    });

    // A slider emits on every step while dragging; apply only the value it settles on.
    // One debouncer per option, so moving two sliders in quick succession drops neither.
    const sliders = new Map<string, Debounced<[number]>>();
    const setSliderOption = guard.guarded((key: string, value: number): void => {
        let slider = sliders.get(key);
        if (!slider) {
            slider = debounce(SLIDER_APPLY_DELAY_MS, (next: number) => setOption(key, next));
            sliders.set(key, slider);
        }
        slider.call(value);
    });

    return (
        <>
            <Adw.PreferencesGroup
                title="Ponteiro e mouse"
                description="Sensibilidade, aceleração, rolagem e mão principal. As alterações valem para a sessão atual."
            >
                <Adw.ActionRow
                    title="Sensibilidade do ponteiro"
                    subtitle="Velocidade do ponteiro (−1 a 1)."
                >
                    <Gtk.Scale
                        orientation={Gtk.Orientation.HORIZONTAL}
                        adjustment={
                            new Gtk.Adjustment({
                                value: 0,
                                lower: -1,
                                upper: 1,
                                stepIncrement: 0.1,
                            })
                        }
                        widthRequest={200}
                        ref={(scale) =>
                            loadOption('input:sensitivity', '0', (value) =>
                                scale.set_value(parseFloat(value))
                            )
                        }
                        onValueChanged={(scale) =>
                            setSliderOption('input:sensitivity', scale.get_value())
                        }
                    />
                </Adw.ActionRow>
                <Adw.ComboRow
                    title="Perfil de aceleração"
                    subtitle="Opções disponibilizadas pelo compositor."
                    model={new Gtk.StringList({strings: ['Linear', 'Adaptável']})}
                    selected={0}
                    ref={(row) =>
                        loadOption('input:accel_profile', 'flat', (value) => {
                            row.selected = value === 'adaptive' ? 1 : 0;
                        })
                    }
                    onNotifySelected={(row) =>
                        setOption('input:accel_profile', row.selected === 0 ? 'flat' : 'adaptive')
                    }
                />
                <Adw.SwitchRow
                    title="Rolagem natural do mouse"
                    subtitle="A direção da rolagem acompanha o movimento dos dedos."
                    active={false}
                    ref={(row) =>
                        loadBoolean('input:natural_scroll', false, (value) => {
                            row.active = value;
                        })
                    }
                    onNotifyActive={(row) => setOption('input:natural_scroll', row.active)}
                />
                <Adw.SwitchRow
                    title="Mouse para canhotos"
                    subtitle="Troca as funções dos botões principal e secundário."
                    active={false}
                    ref={(row) =>
                        loadBoolean('input:left_handed', false, (value) => {
                            row.active = value;
                        })
                    }
                    onNotifyActive={(row) => setOption('input:left_handed', row.active)}
                />
            </Adw.PreferencesGroup>
            <Adw.PreferencesGroup
                title="Touchpad"
                description="Toque, arraste e rolagem."
                visible={bind(Touchpad.get_default(), 'available')}
            >
                <Adw.SwitchRow
                    title="Tocar para clicar"
                    subtitle="Toque no touchpad para clicar."
                    active
                    ref={(row) =>
                        loadBoolean('input:touchpad:tap-to-click', true, (value) => {
                            row.active = value;
                        })
                    }
                    onNotifyActive={(row) => setOption('input:touchpad:tap-to-click', row.active)}
                />
                <Adw.SwitchRow
                    title="Tocar e arrastar"
                    subtitle="Toque e mantenha para arrastar."
                    active
                    ref={(row) =>
                        loadBoolean('input:touchpad:tap-and-drag', true, (value) => {
                            row.active = value;
                        })
                    }
                    onNotifyActive={(row) => setOption('input:touchpad:tap-and-drag', row.active)}
                />
                <Adw.SwitchRow
                    title="Desativar enquanto digita"
                    subtitle="Desativa o touchpad durante a digitação."
                    active
                    ref={(row) =>
                        loadBoolean('input:touchpad:disable_while_typing', true, (value) => {
                            row.active = value;
                        })
                    }
                    onNotifyActive={(row) =>
                        setOption('input:touchpad:disable_while_typing', row.active)
                    }
                />
                <Adw.SwitchRow
                    title="Rolagem natural do touchpad"
                    subtitle="A direção da rolagem acompanha o movimento dos dedos."
                    active={false}
                    ref={(row) =>
                        loadBoolean('input:touchpad:natural_scroll', false, (value) => {
                            row.active = value;
                        })
                    }
                    onNotifyActive={(row) => setOption('input:touchpad:natural_scroll', row.active)}
                />
                <Adw.ActionRow
                    title="Velocidade de rolagem"
                    subtitle="Sensibilidade da rolagem do touchpad."
                >
                    <Gtk.Scale
                        orientation={Gtk.Orientation.HORIZONTAL}
                        adjustment={
                            new Gtk.Adjustment({
                                value: 1,
                                lower: 0.1,
                                upper: 5,
                                stepIncrement: 0.1,
                            })
                        }
                        widthRequest={200}
                        ref={(scale) =>
                            loadOption('input:touchpad:scroll_factor', '1.0', (value) =>
                                scale.set_value(parseFloat(value))
                            )
                        }
                        onValueChanged={(scale) =>
                            setSliderOption('input:touchpad:scroll_factor', scale.get_value())
                        }
                    />
                </Adw.ActionRow>
            </Adw.PreferencesGroup>
            <Adw.PreferencesGroup>
                <Adw.ActionRow
                    visible={error.as((message) => message.length > 0)}
                    title="Não foi possível aplicar a opção"
                    subtitle={error}
                    cssClasses={['error']}
                />
            </Adw.PreferencesGroup>
        </>
    );
};
