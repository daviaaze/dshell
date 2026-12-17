import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import {
    buildDefaultAppFamilyModel,
    type DefaultAppFamilyModel,
    type DefaultAppTypeState,
    type DefaultAppWriteResult,
    type MimeFamily,
    registeredMimeFamilyTypes,
    setDefaultAppForTypes,
} from '@shade/services/desktop/defaultApps';
import {onCleanup} from 'gnim';
import {runInSlices} from '../common/lazyBuilder';

type AppCategory = {label: string; family: MimeFamily} | {label: string; contentType: string};

const CATEGORIES: AppCategory[] = [
    {label: 'Navegador web', contentType: 'x-scheme-handler/http'},
    {label: 'Cliente de e-mail', contentType: 'x-scheme-handler/mailto'},
    {label: 'Reprodutor de música', family: 'audio'},
    {label: 'Reprodutor de vídeo', family: 'video'},
    {label: 'Visualizador de imagens', family: 'image'},
    {label: 'Editor de texto', contentType: 'text/plain'},
    {label: 'Gerenciador de arquivos', contentType: 'inode/directory'},
    {label: 'Terminal', contentType: 'x-scheme-handler/terminal'},
];

function appName(app: Gio.AppInfo | null): string {
    return app
        ? app.get_display_name() || app.get_name() || 'Aplicativo desconhecido'
        : 'Nenhum aplicativo padrão';
}

function readType(contentType: string, mimeType: string): DefaultAppTypeState {
    const errors: string[] = [];
    let candidates: Gio.AppInfo[] = [];
    let current: Gio.AppInfo | null = null;

    try {
        candidates = Gio.AppInfo.get_all_for_type(contentType);
    } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
    }
    try {
        current = Gio.AppInfo.get_default_for_type(contentType, false);
    } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
    }

    return {
        contentType,
        mimeType,
        candidates,
        current,
        readError: errors.length > 0 ? errors.join('; ') : null,
    };
}

interface CategorySnapshot {
    model: DefaultAppFamilyModel;
    discoveryError: string | null;
}

interface DiscoveredTypes {
    types: {contentType: string; mimeType: string}[];
    error: string | null;
}

function discoverTypes(category: AppCategory): DiscoveredTypes {
    if (!('family' in category)) {
        return {
            types: [{contentType: category.contentType, mimeType: category.contentType}],
            error: null,
        };
    }
    try {
        return {
            types: registeredMimeFamilyTypes(
                category.family,
                Gio.content_types_get_registered(),
                (contentType) => Gio.content_type_get_mime_type(contentType)
            ),
            error: null,
        };
    } catch (error) {
        return {types: [], error: error instanceof Error ? error.message : String(error)};
    }
}

/** Longest a single idle callback spends reading registered types: well under a 16 ms frame. */
const LOAD_BUDGET_US = 4000;

interface CategoryLoader {
    /** Load `category` in budgeted steps; returns a canceller. `done` runs once on the main loop. */
    load(category: AppCategory, done: (snapshot: CategorySnapshot) => void): () => void;
    stop(): void;
}

/**
 * Reads categories one budgeted step per low-priority idle callback, one job at a time. Reading a
 * family (audio/video/image) means one MIME-database query per registered type, which as a single
 * callback stalled the shell for 100 ms; separate idle sources per row would all fire in the same
 * dispatch round, so jobs share one source.
 */
function createCategoryLoader(): CategoryLoader {
    const jobs: {step: () => boolean}[] = [];
    let source = 0;
    const tick = () => {
        const job = jobs[0];
        if (job?.step()) jobs.shift();
        if (jobs.length > 0) return GLib.SOURCE_CONTINUE;
        source = 0;
        return GLib.SOURCE_REMOVE;
    };
    return {
        load(category, done) {
            let discovered: DiscoveredTypes | null = null;
            const states: DefaultAppTypeState[] = [];
            const job = {
                step() {
                    if (discovered === null) {
                        discovered = discoverTypes(category);
                        return false;
                    }
                    const {types, error} = discovered;
                    const deadline = GLib.get_monotonic_time() + LOAD_BUDGET_US;
                    while (states.length < types.length && GLib.get_monotonic_time() < deadline) {
                        const type = types[states.length];
                        states.push(readType(type.contentType, type.mimeType));
                    }
                    if (states.length < types.length) return false;
                    done({model: buildDefaultAppFamilyModel(states), discoveryError: error});
                    return true;
                },
            };
            jobs.push(job);
            if (!source) source = GLib.idle_add(GLib.PRIORITY_LOW, tick);
            return () => {
                const at = jobs.indexOf(job);
                if (at >= 0) jobs.splice(at, 1);
            };
        },
        stop() {
            jobs.length = 0;
            if (source) GLib.source_remove(source);
            source = 0;
        },
    };
}

function categoryDetailLines(
    snapshot: CategorySnapshot,
    lastWrite: DefaultAppWriteResult | null
): string[] {
    const lines: string[] = [];
    if (snapshot.discoveryError) {
        lines.push(`Não foi possível listar os formatos registrados: ${snapshot.discoveryError}`);
    }
    for (const type of snapshot.model.types) {
        if (type.readError) lines.push(`${type.mimeType}: ${type.readError}`);
    }
    if (lastWrite) {
        for (const result of lastWrite.results) {
            const type = snapshot.model.types.find(
                (entry) => entry.contentType === result.contentType
            );
            const mimeType = type?.mimeType ?? result.contentType;
            lines.push(
                result.error === null
                    ? `${mimeType}: salvo como ${appName(result.actual)}`
                    : `${mimeType}: ${result.error} Atual: ${appName(result.actual)}.`
            );
        }
    }
    for (const type of snapshot.model.types) {
        if (type.readError === null && type.candidates.length === 0 && type.current === null) {
            lines.push(`${type.mimeType}: nenhum aplicativo compatível; sem alterações.`);
        }
    }
    return lines;
}

function renderCategoryDetails(
    detailBox: Gtk.Box,
    details: Adw.ExpanderRow,
    lines: readonly string[]
): void {
    let child = detailBox.get_first_child();
    while (child) {
        const next = child.get_next_sibling();
        detailBox.remove(child);
        child = next;
    }

    for (const line of lines) {
        detailBox.append(
            new Gtk.Label({
                label: line,
                xalign: 0,
                wrap: true,
                cssClasses: ['caption'],
                marginStart: 12,
                marginEnd: 12,
            })
        );
    }
    details.visible = lines.length > 0;
}

function canChangeAnySupportedType(model: DefaultAppFamilyModel): boolean {
    return model.choices.some((choice) =>
        choice.supportedContentTypes.some((contentType) => {
            const type = model.types.find((entry) => entry.contentType === contentType);
            return (
                type !== undefined &&
                type.readError === null &&
                (type.current === null || !type.current.equal(choice.app))
            );
        })
    );
}

function stateDescription(category: AppCategory, model: DefaultAppFamilyModel): string {
    const formats = (count: number) => `${count} ${count === 1 ? 'formato' : 'formatos'}`;
    let description: string;
    if (model.defaults.kind === 'unread') {
        description = `Não foi possível ler o padrão de ${formats(model.readErrorCount)}; os formatos não lidos não serão alterados.`;
    } else if (model.types.length === 0) {
        description = 'Nenhum tipo de mídia concreto registrado para esta categoria.';
    } else if (model.choices.length === 0) {
        description = 'Nenhum aplicativo compatível com os formatos registrados.';
    } else if (model.defaults.kind === 'uniform') {
        description = `Padrão para todos os ${formats(model.types.length)} registrados.`;
    } else if (model.defaults.kind === 'none') {
        description = `Nenhum aplicativo é o padrão para os ${formats(model.types.length)} registrados.`;
    } else if (model.defaults.kind === 'mixed') {
        description =
            'Os padrões diferem entre os formatos; ao escolher um aplicativo, só mudam os formatos que ele suporta.';
    } else {
        description = `Escolha um aplicativo padrão para ${category.label}.`;
    }

    if (model.unsupportedTypeCount > 0 && model.choices.length > 0) {
        description += ` ${formats(model.unsupportedTypeCount)} sem aplicativo compatível ${model.unsupportedTypeCount === 1 ? 'permanecerá' : 'permanecerão'} inalterado${model.unsupportedTypeCount === 1 ? '' : 's'}.`;
    }
    return description;
}

function resultDescription(result: DefaultAppWriteResult): string {
    const saved = result.results.filter((entry) => entry.error === null).length;
    const failed = result.results.length - saved;
    const formats = (count: number) => `${count} ${count === 1 ? 'formato' : 'formatos'}`;
    if (result.status === 'saved') {
        return `Salvo para ${saved === 1 ? 'o' : 'todos os'} ${formats(saved)} suportado${saved === 1 ? '' : 's'}.`;
    }
    if (result.status === 'partial') {
        return `Salvo para ${saved} de ${formats(result.results.length)} suportados; ${failed} não ${failed === 1 ? 'mudou' : 'mudaram'}.`;
    }
    return `Não foi possível aplicar o aplicativo a nenhum dos ${formats(failed)} suportados.`;
}

function selectableAppLabel(app: Gio.AppInfo): string {
    const name = appName(app);
    const executable = app.get_executable();
    return executable ? `${name} (${executable})` : name;
}

function categoryRow(group: Adw.PreferencesGroup, category: AppCategory, loader: CategoryLoader) {
    const row = new Adw.ComboRow({title: category.label, subtitleLines: 0});
    const details = new Adw.ExpanderRow({
        title: 'Detalhes dos formatos',
        subtitle: 'Resultados de leitura e gravação por formato',
        marginStart: 16,
        marginEnd: 16,
    });
    const detailBox = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 4});
    details.add_row(detailBox as unknown as Gtk.Widget);
    group.add(row as unknown as Gtk.Widget);
    group.add(details as unknown as Gtk.Widget);

    // Reading every registered audio/video/image type is slow; rows appear first, data follows in idle time.
    let snapshot: CategorySnapshot = {model: buildDefaultAppFamilyModel([]), discoveryError: null};
    let loaded = false;
    let lastWrite: DefaultAppWriteResult | null = null;
    let reconciling = true;
    let selectionOffset = 0;
    let pendingWrite = 0;
    let cancelLoad: (() => void) | null = null;
    row.connect('destroy', () => {
        if (pendingWrite) GLib.Source.remove(pendingWrite);
        pendingWrite = 0;
        cancelLoad?.();
        cancelLoad = null;
    });

    const refreshDetailRows = () =>
        renderCategoryDetails(detailBox, details, categoryDetailLines(snapshot, lastWrite));

    const describe = () => {
        if (!loaded) {
            row.subtitle = 'Carregando…';
            return;
        }
        const description = snapshot.discoveryError
            ? `Não foi possível ler os formatos registrados: ${snapshot.discoveryError}`
            : stateDescription(category, snapshot.model);
        // O estado curto fica no valor à direita (placeholder do ComboRow); o
        // subtítulo traz só o detalhe, para não disputar largura com o valor.
        row.subtitle = `${lastWrite ? `${resultDescription(lastWrite)} ` : ''}${description}`;
    };

    const reconcileSelection = () => {
        reconciling = true;
        const uniformApp =
            snapshot.model.defaults.kind === 'uniform' ? snapshot.model.defaults.app : null;
        const selectedIndex = uniformApp
            ? snapshot.model.choices.findIndex((choice) => choice.app.equal(uniformApp))
            : -1;
        const model = new Gtk.StringList();
        selectionOffset = selectedIndex < 0 ? 1 : 0;
        if (selectionOffset) {
            // Native ComboRow auto-selects index zero and rejects an invalid
            // selection on a populated model. This row never represents an app.
            let placeholder: string;
            if (!loaded) {
                placeholder = 'Carregando…';
            } else if (snapshot.discoveryError || snapshot.model.defaults.kind === 'unread') {
                placeholder = 'Indisponíveis';
            } else if (snapshot.model.defaults.kind === 'mixed') {
                placeholder = 'Variados';
            } else {
                placeholder = 'Nenhum';
            }
            model.append(placeholder);
        }
        snapshot.model.choices.forEach((choice) => model.append(selectableAppLabel(choice.app)));
        row.model = model;
        row.selected = selectedIndex < 0 ? 0 : selectedIndex;
        row.sensitive = loaded && canChangeAnySupportedType(snapshot.model);
        reconciling = false;
        describe();
        refreshDetailRows();
    };

    row.connect('notify::selected', () => {
        if (reconciling || pendingWrite) return;
        const choice = snapshot.model.choices[row.selected - selectionOffset];
        if (
            !choice ||
            choice.supportedContentTypes.every((contentType) => {
                const current = snapshot.model.types.find(
                    (type) => type.contentType === contentType
                )?.current;
                return current !== null && current !== undefined && current.equal(choice.app);
            })
        )
            return;

        row.sensitive = false;
        // Replacing a native selection model during its notify signal can
        // re-enter GTK selection dispatch. Apply and reconcile after it unwinds.
        pendingWrite = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            pendingWrite = 0;
            lastWrite = setDefaultAppForTypes(choice.app, choice.supportedContentTypes, {
                setDefault: (app, type) => app.set_as_default_for_type(type),
                getDefault: (type) => Gio.AppInfo.get_default_for_type(type, false),
            });
            reload();
            return GLib.SOURCE_REMOVE;
        });
    });

    // Install the model before its confirmed app index or explicit non-app status.
    reconcileSelection();
    const reload = () => {
        cancelLoad?.();
        cancelLoad = loader.load(category, (loadedSnapshot) => {
            cancelLoad = null;
            snapshot = loadedSnapshot;
            loaded = true;
            reconcileSelection();
        });
    };
    reload();
}

export default () => {
    const group = new Adw.PreferencesGroup({
        title: 'Aplicativos padrão',
        description: 'Escolha os padrões para formatos de mídia registrados e ações comuns',
    });
    const loader = createCategoryLoader();
    onCleanup(loader.stop);

    // One row per slice: each builds a ComboRow, a details expander and its first model.
    runInSlices(
        CATEGORIES.map((category) => () => categoryRow(group, category, loader)),
        'default-apps'
    );

    return group;
};
