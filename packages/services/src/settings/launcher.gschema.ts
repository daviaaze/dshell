import {defineSettings, getRegisteredSchema} from '@shade/core/settingsRegistry';
import {defineSchemaList} from 'gnim/schema';

/**
 * App launcher frecency settings (shell-domain).
 *
 * Nothing imports this module: `FrecencyStorage` opens the compiled schema by its id. Without it
 * the ranking of launched apps would be forgotten at every restart.
 */
export const launcherSettings = defineSettings('launcher', (s) =>
    s.key('frecency', 's', {
        default: '{}',
        summary: 'Frecency data for app launcher (JSON)',
    })
);

export default defineSchemaList([getRegisteredSchema('launcher')]);
