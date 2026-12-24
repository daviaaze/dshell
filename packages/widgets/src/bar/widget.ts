import {defineWidget} from '@shade/core/define';
import {confirmLogout} from '../common/powerMenu';
import bar from './index';

export default defineWidget({
    name: 'bar',
    mount: bar,
    actions: {onConfirmLogout: confirmLogout},
});
