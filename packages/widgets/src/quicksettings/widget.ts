import {defineWidget} from '@shade/core/define';
import quicksettings from './index';

export default defineWidget({
    name: 'quicksettings',
    deferred: true,
    mount: quicksettings,
});
