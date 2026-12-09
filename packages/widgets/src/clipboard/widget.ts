import {defineWidget} from '@shade/core/define';
import clipboard from './index';

export default defineWidget({
    name: 'clipboard',
    deferred: true,
    mount: clipboard,
});
