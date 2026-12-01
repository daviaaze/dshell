import {bus} from '@shade/services/bus';
import {
    conservationEnabled,
    conservationSupported,
    startConservationMonitor,
} from '@shade/services/power/batteryConservation';
import {onCleanup} from 'gnim';
import {QuickControlButton} from '../../common/quickControlButton';
import type {QuickButton} from './quickButton';

export default (): QuickButton => {
    if (conservationSupported()) onCleanup(startConservationMonitor());

    return {
        widget: (
            <QuickControlButton
                visible={conservationSupported}
                intent="toggle"
                active={conservationEnabled}
                icon={conservationEnabled.as((enabled) =>
                    enabled ? 'battery-caution-symbolic' : 'battery-good-symbolic'
                )}
                domain="Saúde da bateria"
                value={conservationEnabled.as((enabled) => (enabled ? 'Ativado' : 'Desativado'))}
                actionLabel={conservationEnabled.as((enabled) =>
                    enabled
                        ? 'Desativar modo de saúde da bateria'
                        : 'Ativar modo de saúde da bateria'
                )}
                onClick={() => bus.emit('power:conservation:toggle')}
            />
        ),
    };
};
