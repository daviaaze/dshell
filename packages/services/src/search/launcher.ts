import type Apps from 'gi://AstalApps';
import type {ClipboardEntry} from '../clipboard/history';
import {searchHistory} from '../clipboard/history';
import {fuzzyQuery, getAppList} from '../state/apps';
import {FrecencyManager, rerankByBoost} from './frecency';

export type LauncherMode = 'apps' | 'clipboard';
export type ListItem = Apps.Application | ClipboardEntry;
/** Most app rows the launcher shows; typing narrows the list instead of scrolling it. */
export const LAUNCHER_RESULT_LIMIT = 12;

export interface LauncherResult {
    mode: LauncherMode;
    items: ListItem[];
    frecencyHasData: boolean;
}

/**
 * Search across apps and clipboard history based on the query.
 *
 * - `>` prefix → clipboard search (uses history.ts directly)
 * - empty → all apps sorted by frecency
 * - otherwise → fuzzy app search re-ranked by frecency
 */
export function launcherSearch(query: string): LauncherResult {
    if (query.startsWith('>')) {
        const clipQuery = query.slice(1).trim();
        const items = clipQuery ? searchHistory(clipQuery) : searchHistory('');
        return {mode: 'clipboard', items, frecencyHasData: false};
    }

    const fm = FrecencyManager.get_default();
    if (query.trim() === '') {
        const items = fm
            .rankByFrecency(getAppList(), (app) => app.entry ?? app.name ?? '')
            .slice(0, LAUNCHER_RESULT_LIMIT);
        return {mode: 'apps', items, frecencyHasData: fm.hasData};
    }

    const boost = fm.getSearchBoostFn();
    const items = rerankByBoost(fuzzyQuery(query), (app) => boost(app.entry ?? app.name ?? ''));
    return {
        mode: 'apps',
        items: items.slice(0, LAUNCHER_RESULT_LIMIT),
        frecencyHasData: fm.hasData,
    };
}
