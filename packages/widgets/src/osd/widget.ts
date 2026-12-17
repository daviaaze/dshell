import {defineWidget} from '@shade/core/define';
import osd from './index';

export default defineWidget({
    name: 'osd',
    deferred: true,
    mount: osd,
});
