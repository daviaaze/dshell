import {property} from '@shade/core/decorators';
import {Object, register} from 'gnim/gobject';
import {getScreenCaptureSettings} from '../settings/screenCapture';
import type {AudioSource} from './types';
import {audioDeviceName} from './utils';

/**
 * Recording preferences — quality, thumbnails and the audio device.
 * Backed by the `screen-capture` GSettings schema so the Settings page,
 * the capture overlay and the recorder pipeline all share one source of
 * truth.
 */
@register
export default class RecordingPrefs extends Object {
    /** GSettings group (lazy: resolved on first use, after boot). */
    #settings() {
        return getScreenCaptureSettings();
    }

    @property
    get recordingQuality() {
        return this.#settings().recordingQuality();
    }

    set recordingQuality(value: number) {
        if (this.recordingQuality === value) return;
        this.#settings().setRecordingQuality(value);
        this.notify('recording-quality');
    }

    @property
    get previewThumbnails() {
        return this.#settings().previewThumbnailsEnabled();
    }

    set previewThumbnails(value: boolean) {
        if (this.previewThumbnails === value) return;
        this.#settings().setPreviewThumbnailsEnabled(value);
        this.notify('preview-thumbnails');
    }

    /** Snapshot for the recorder pipeline. */
    snapshot() {
        const audio = this.#settings().recordAudio();
        const source = this.#settings().recordAudioSource() as AudioSource;
        return {
            audio,
            device: audio ? audioDeviceName(source) : null,
            quality: this.recordingQuality,
        };
    }
}
