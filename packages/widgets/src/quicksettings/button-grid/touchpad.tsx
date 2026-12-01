import {bus} from '@shade/services/bus';
import Touchpad from '@shade/services/input/touchpad';
import {bind} from 'gnim';
import {QuickControlButton} from '../../common/quickControlButton';
import type {QuickButton} from './quickButton';

export default (): QuickButton => {
    const touchpad = Touchpad.get_default();

    return {
        widget: (
            <QuickControlButton
                visible={bind(touchpad, 'available')}
                intent="toggle"
                active={bind(touchpad, 'enabled')}
                icon={bind(touchpad, 'enabled').as((enabled) =>
                    enabled ? 'input-touchpad-symbolic' : 'touchpad-disabled-symbolic'
                )}
                domain="Touchpad"
                value={bind(touchpad, 'enabled').as((enabled) =>
                    enabled ? 'Ativado' : 'Desativado'
                )}
                actionLabel={bind(touchpad, 'enabled').as((enabled) =>
                    enabled ? 'Desativar touchpad' : 'Ativar touchpad'
                )}
                onClick={() => bus.emit('input:touchpad:toggle')}
            />
        ),
    };
};
