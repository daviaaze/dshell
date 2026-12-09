import type Apps from 'gi://AstalApps';
import {fuzzyQuery, getAppList} from '../state/apps';
import {FrecencyManager, rerankByBoost} from './frecency';

/** Most app rows the launcher shows; typing narrows the list instead of scrolling it. */
export const LAUNCHER_RESULT_LIMIT = 12;

export interface LauncherResult {
    items: Apps.Application[];
    frecencyHasData: boolean;
}

/** Search installed apps, ranking matches by frecency. */
export function launcherSearch(query: string): LauncherResult {
    const fm = FrecencyManager.get_default();
    if (query.trim() === '') {
        const items = fm
            .rankByFrecency(getAppList(), (app) => app.entry ?? app.name ?? '')
            .slice(0, LAUNCHER_RESULT_LIMIT);
        return {items, frecencyHasData: fm.hasData};
    }

    const boost = fm.getSearchBoostFn();
    const items = rerankByBoost(fuzzyQuery(query), (app) => boost(app.entry ?? app.name ?? ''));
    return {
        items: items.slice(0, LAUNCHER_RESULT_LIMIT),
        frecencyHasData: fm.hasData,
    };
}
