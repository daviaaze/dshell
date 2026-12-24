import {defineWidget} from '@shade/core/define';
import windowswitcher, {
    cycleWindowSwitcher,
    hideWindowSwitcher,
    toggleWindowSwitcher,
} from './index';

export default defineWidget({
    name: 'windowswitcher',
    deferred: true,
    mount: windowswitcher,
    actions: {
        onToggleWindowSwitcher: () => toggleWindowSwitcher(),
        onCycleWindowSwitcher: (step) => cycleWindowSwitcher(step),
        onHideWindowSwitcher: () => hideWindowSwitcher(),
    },
});
