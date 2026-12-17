import {defineWidget} from '@shade/core/define';
import screenshotUi from './index';

export default defineWidget({
    name: 'screenshot-ui',
    deferred: true,
    mount: screenshotUi,
});
