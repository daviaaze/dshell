import logger from '@shade/core/logger';
import {Process} from '@shade/core/process';

/** Desktop notification via notify-send; argv form avoids shell quoting issues. */
export function sendNotification(title: string, body: string, icon: string): void {
    Process.execAsyncv(['notify-send', '-a', 'shade-shell', '-i', icon, title, body]).catch((e) =>
        logger.warn('notifications', 'notify-send failed:', e)
    );
}
