import {defineWidget} from '@shade/core/define';
import recordingBar from './index';

export default defineWidget({
    name: 'recording-bar',
    deferred: true,
    mount: recordingBar,
});
