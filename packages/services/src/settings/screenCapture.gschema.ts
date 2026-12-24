import {defineSettings, getRegisteredSchema} from '@shade/core/settingsRegistry';
import {defineSchemaList} from 'gnim/schema';

/**
 * Screen capture / recording settings (shell-domain).
 *
 * Consumed by the capture services (recorder, screenshot) and the capture UI.
 */
export const screenCaptureSettings = defineSettings('screen-capture', (s) =>
    s
        .key('recorder-backend', 'i', {
            default: 2,
            summary: 'Recording backend (0 = wl-screenrec, 1 = wf-recorder, 2 = auto)',
        })
        .key('recording-format', 'i', {
            default: 0,
            summary: 'Recording container format (0 = mp4, 1 = webm)',
        })
        .key('screenshot-format', 'i', {
            default: 0,
            summary: 'Screenshot image format (0 = png, 1 = jpg)',
        })
        .key('record-audio', 'b', {
            default: true,
            summary: 'Enable audio recording by default',
        })
        .key('record-audio-source', 's', {
            default: 'system',
            summary:
                'Audio recorded when enabled (system = default output, microphone = default input)',
        })
        .key('show-recording-boundary', 'b', {
            default: true,
            summary: 'Show red border around recorded/shared area',
        })
        .key('recording-boundary-color', 's', {
            default: '#FF0000',
            summary: 'Color of the recording boundary border',
        })
        .key('virtual-monitor-resolution', 's', {
            default: '1920x1080',
            summary: 'Default resolution for virtual monitors',
        })
        .key('virtual-monitor-fps', 'i', {
            default: 60,
            summary: 'Default refresh rate for virtual monitors',
        })
        .key('overlay-freeze-enabled', 'b', {
            default: true,
            summary: 'Freeze screen when opening the capture overlay',
        })
        .key('recording-quality', 'i', {
            default: 1,
            summary: 'Recording quality preset (0=Low, 1=Medium, 2=High)',
            range: {min: 0, max: 2},
        })
        .key('preview-thumbnails-enabled', 'b', {
            default: true,
            summary: 'Show live preview thumbnails in capture overlay',
        })
        .key('area-selection-engine', 's', {
            default: 'overlay',
            summary: 'Interactive area selection (overlay = in-shell UI, slurp = slurp process)',
        })
);

export default defineSchemaList([getRegisteredSchema('screen-capture')]);
