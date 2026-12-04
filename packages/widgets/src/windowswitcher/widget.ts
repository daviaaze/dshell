import {defineWidget} from '@shade/core/define';
import windowswitcher, {hideWindowSwitcher, toggleWindowSwitcher} from './index';

export default defineWidget({
    name: 'windowswitcher',
    deferred: true,
    mount: windowswitcher,
    actions: {
        onToggleWindowSwitcher: () => toggleWindowSwitcher(),
        onHideWindowSwitcher: () => hideWindowSwitcher(),
    },
});
