import {defineWidget} from '@shade/core/define';
import applauncher from './index';

export default defineWidget({
    name: 'applauncher',
    deferred: true,
    mount: applauncher,
});
