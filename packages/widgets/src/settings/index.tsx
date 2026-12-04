import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import {IconNames} from '@shade/core/iconNames';
import {getApp} from '@shade/services/appHandle';
import BluetoothService from '@shade/services/bluetooth/bluetoothService';
import WindowManager from '@shade/services/state/windowManager';
import {type Accessor, bind, effect, type GnimNode, newObject, onCleanup} from 'gnim';
import {createLazyBuilder} from '../common/lazyBuilder';
import About from './about';
import Appearance from './appearance';
import Bar from './bar';
import Bluetooth from './bluetooth';
import Clock from './clock';
import Debug from './debug';
import DefaultApps from './defaultApps';
import Displays from './displays';
import Idle from './idle';
import Mouse from './mouse';
import Network from './network';
import Notifications from './notifications';
import Power from './power';
import ScheduledDND from './scheduledDND';
import ScreenCapture from './screenCapture';
import ScreenShare from './screenShare';
import Shortcuts from './shortcuts';
import Sound from './sound';
import StartupApps from './startupApps';
import Timer from './timer';
import Weather from './weather';

export const settingsDestinationMeta = {
    appearance: {
        title: 'Aparência',
        icon: 'applications-graphics-symbolic',
        summary: 'Tema, papéis de cor, wallpaper e luz noturna',
        group: 'Aparência',
    },
    bar: {
        title: 'Barra e dock',
        icon: IconNames.sidebarShow,
        summary: 'Posição, itens, aplicativos fixados e recursos',
        group: 'Barra e dock',
    },
    displays: {
        title: 'Telas',
        icon: 'video-display-symbolic',
        summary: 'Arranjo, modos, escala e layouts recuperáveis',
        group: 'Telas',
    },
    sound: {
        title: 'Som',
        icon: 'audio-volume-high-symbolic',
        summary: 'Saída, microfone e alertas',
        group: 'Som',
    },
    mouse: {
        title: 'Mouse e touchpad',
        icon: 'input-mouse-symbolic',
        summary: 'Ponteiro, clique e rolagem',
        group: 'Mouse e touchpad',
    },
    network: {
        title: 'Conexões',
        icon: 'network-wireless-symbolic',
        summary: 'Wi-Fi, cabo, hotspot e Bluetooth',
        group: 'Conexões',
    },
    bluetooth: {
        title: 'Bluetooth',
        icon: 'bluetooth-symbolic',
        summary: 'Dispositivos e conexões Bluetooth',
        group: 'Conexões',
    },
    idle: {
        title: 'Bloqueio e energia',
        icon: 'system-lock-screen-symbolic',
        summary: 'Inatividade, botão de energia e tampa',
        group: 'Bloqueio e energia',
    },
    power: {
        title: 'Energia',
        icon: 'battery-symbolic',
        summary: 'Política de energia',
        group: 'Bloqueio e energia',
    },
    notifications: {
        title: 'Notificações',
        icon: 'preferences-system-notifications-symbolic',
        summary: 'Exibição, privacidade e histórico',
        group: 'Notificações',
    },
    'scheduled-dnd': {
        title: 'Não perturbe',
        icon: 'notifications-disabled-symbolic',
        summary: 'Agendamento e estado de não perturbe',
        group: 'Notificações',
    },
    'screen-capture': {
        title: 'Captura de tela',
        icon: 'camera-photo-symbolic',
        summary: 'Imagem, gravação e opções de captura',
        group: 'Captura e compartilhamento',
    },
    'screen-share': {
        title: 'Compartilhamento de tela',
        icon: 'screen-shared-symbolic',
        summary: 'Fontes e opções de compartilhamento',
        group: 'Captura e compartilhamento',
    },
    'default-apps': {
        title: 'Aplicativos padrão',
        icon: 'application-x-executable-symbolic',
        summary: 'Padrões de abertura',
        group: 'Aplicativos',
    },
    'startup-apps': {
        title: 'Aplicativos ao entrar',
        icon: 'system-run-symbolic',
        summary: 'Aplicativos iniciados com a sessão',
        group: 'Aplicativos',
    },
    clock: {
        title: 'Relógio',
        icon: 'preferences-system-time-symbolic',
        summary: 'Relógios e fusos horários',
        group: 'Tempo e concentração',
    },
    weather: {
        title: 'Clima',
        icon: 'weather-clear-symbolic',
        summary: 'Localização e previsão do tempo',
        group: 'Tempo e concentração',
    },
    timer: {
        title: 'Temporizador',
        icon: 'alarm-symbolic',
        summary: 'Pomodoro e contagem regressiva',
        group: 'Tempo e concentração',
    },
    shortcuts: {
        title: 'Atalhos',
        icon: 'input-keyboard-symbolic',
        summary: 'Localizar ações e consultar comandos ativos',
        group: 'Atalhos',
    },
    about: {
        title: 'Sobre o sistema',
        icon: 'help-about-symbolic',
        summary: 'Informações do sistema',
        group: 'Sistema e diagnóstico',
    },
    debug: {
        title: 'Diagnóstico',
        icon: 'utilities-terminal-symbolic',
        summary: 'Categorias de log',
        group: 'Sistema e diagnóstico',
    },
} as const;

export type SettingsDestination = keyof typeof settingsDestinationMeta;
type Task = {id: SettingsDestination; content: () => GnimNode};

const tasks: Task[] = [
    {id: 'appearance', content: Appearance},
    {id: 'bar', content: Bar},
    {id: 'displays', content: Displays},
    {id: 'sound', content: Sound},
    {id: 'mouse', content: Mouse},
    {id: 'network', content: Network},
    {id: 'bluetooth', content: Bluetooth},
    {id: 'idle', content: Idle},
    {id: 'power', content: Power},
    {id: 'notifications', content: Notifications},
    {id: 'scheduled-dnd', content: ScheduledDND},
    {id: 'screen-capture', content: ScreenCapture},
    {id: 'screen-share', content: ScreenShare},
    {id: 'default-apps', content: DefaultApps},
    {id: 'startup-apps', content: StartupApps},
    {id: 'clock', content: Clock},
    {id: 'weather', content: Weather},
    {id: 'timer', content: Timer},
    {id: 'shortcuts', content: Shortcuts},
    {id: 'about', content: About},
    {id: 'debug', content: Debug},
];

export type SettingsNavigator = {
    navigate: (destination: SettingsDestination) => void;
};

const navigators = new WeakMap<Gtk.Window, SettingsNavigator>();

export function navigateSettings(window: Gtk.Window, destination: SettingsDestination) {
    navigators.get(window)?.navigate(destination);
}

/**
 * Pages are built on first visit, then the rest in idle time: several of them probe hardware, MIME
 * handlers or services at construction, and building all 21 before the window maps stalled the shell.
 * Search builds whatever is still pending, since its index walks each page's widgets, drafts included.
 */
export const createSettingsWindow = (initialDestination?: SettingsDestination): Gtk.Window => {
    const meta = (id: SettingsDestination) => settingsDestinationMeta[id];
    const normalize = (text: string) =>
        text
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLocaleLowerCase();
    const stack = new Gtk.Stack({vexpand: true, hhomogeneous: false, vhomogeneous: false});
    const pages = new Map<SettingsDestination, Gtk.Widget>();
    const mounts: [SettingsDestination, () => void][] = [];
    const sections = new Map<string, SettingsDestination[]>();
    for (const {id, content: Content} of tasks) {
        const page = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 18,
            marginTop: 24,
            marginBottom: 32,
            marginStart: 18,
            marginEnd: 18,
        });
        pages.set(id, page);
        mounts.push([id, () => newObject(Gtk.Box, {construct: () => page, children: <Content />})]);
        stack.add_named(
            new Gtk.ScrolledWindow({
                hscrollbarPolicy: Gtk.PolicyType.NEVER,
                child: new Adw.Clamp({maximumSize: 760, tighteningThreshold: 560, child: page}),
            }),
            `module:${id}`
        );
        const section = meta(id).group;
        let members = sections.get(section);
        if (!members) {
            members = [];
            sections.set(section, members);
        }
        members.push(id);
    }
    const lazy = createLazyBuilder(mounts);
    // Every handler closes over this window's scope; drop them all so the window can be collected.
    const links: [GObject.Object, number][] = [];
    const link = (object: GObject.Object, id: number) => {
        links.push([object, id]);
    };
    onCleanup(() => {
        for (const [object, id] of links.splice(0)) object.disconnect(id);
    });
    const sidebar = new Gtk.ListBox({
        selectionMode: Gtk.SelectionMode.SINGLE,
        cssClasses: ['navigation-sidebar'],
    });
    const sidebarRows = new Map<string, Gtk.ListBoxRow>();
    const results = new Gtk.ListBox({
        selectionMode: Gtk.SelectionMode.NONE,
        cssClasses: ['boxed-list'],
    });
    results.update_property(
        [Gtk.AccessibleProperty.LABEL],
        [new GObject.Value(GObject.TYPE_STRING, 'Resultados de busca')]
    );
    const empty = new Adw.StatusPage({iconName: 'system-search-symbolic'});
    const searchBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 18,
        marginTop: 24,
        marginBottom: 24,
        marginStart: 18,
        marginEnd: 18,
    });
    searchBox.append(results);
    searchBox.append(empty);
    const clearSearch = new Gtk.Button({label: 'Limpar busca', halign: Gtk.Align.START});
    searchBox.append(clearSearch);
    stack.add_named(
        new Gtk.ScrolledWindow({
            hscrollbarPolicy: Gtk.PolicyType.NEVER,
            child: new Adw.Clamp({maximumSize: 760, child: searchBox}),
        }),
        'search'
    );
    const sidebarBox = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 12});
    sidebarBox.append(
        new Gtk.Label({
            label: 'Preferências',
            xalign: 0,
            marginTop: 16,
            marginStart: 16,
            cssClasses: ['heading'],
        })
    );
    sidebarBox.append(
        new Gtk.ScrolledWindow({
            vexpand: true,
            hscrollbarPolicy: Gtk.PolicyType.NEVER,
            child: sidebar,
        })
    );
    const contentPage = new Adw.NavigationPage({title: 'Configurações', child: stack});
    const split = new Adw.NavigationSplitView({
        sidebar: new Adw.NavigationPage({title: 'Preferências', child: sidebarBox}),
        content: contentPage,
        minSidebarWidth: 220,
        maxSidebarWidth: 280,
    });
    const title = new Adw.WindowTitle({title: 'Configurações'});
    const titleBinding = title.bind_property(
        'title',
        contentPage,
        'title',
        GObject.BindingFlags.SYNC_CREATE
    );
    onCleanup(() => titleBinding.unbind());
    const back = new Gtk.Button({iconName: 'go-previous-symbolic', tooltipText: 'Voltar'});
    const header = new Adw.HeaderBar({titleWidget: title});
    header.pack_start(back);
    const searchEntry = new Gtk.SearchEntry({
        placeholderText: 'Buscar nas configurações',
        hexpand: true,
    });
    searchEntry.update_property(
        [Gtk.AccessibleProperty.LABEL],
        [new GObject.Value(GObject.TYPE_STRING, 'Buscar nas configurações')]
    );
    const searchRow = new Gtk.Box({marginTop: 8, marginBottom: 8, marginStart: 12, marginEnd: 12});
    searchRow.append(searchEntry);
    const toolbar = new Adw.ToolbarView({content: split});
    toolbar.add_top_bar(header);
    toolbar.add_top_bar(searchRow);
    const window = new Adw.ApplicationWindow({
        application: getApp(),
        name: 'settings',
        title: 'Configurações',
        defaultWidth: 1040,
        defaultHeight: 760,
        hideOnClose: false,
        content: toolbar,
    });
    WindowManager.get_default().setSettings(window);
    const breakpoint = new Adw.Breakpoint({
        condition: Adw.BreakpointCondition.parse('max-width: 760sp'),
    });
    breakpoint.add_setter(split, 'collapsed', new GObject.Value(GObject.TYPE_BOOLEAN, true));
    window.add_breakpoint(breakpoint);
    type View =
        | {
              kind: 'module';
              id: SettingsDestination;
              from: 'sidebar' | 'section' | 'search';
              origin?: Gtk.Widget;
          }
        | {kind: 'section'; title: string}
        | {kind: 'search'};
    let view: View = {kind: 'module', id: 'appearance', from: 'sidebar'};
    let lastSection: string = meta('appearance').group;
    let updatingSelection = false;
    let focusSource = 0;
    const focus = (widget: Gtk.Widget | undefined) => {
        if (!widget) return;
        if (focusSource) GLib.source_remove(focusSource);
        focusSource = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            focusSource = 0;
            if (widget.get_mapped() && !widget.grab_focus())
                widget.child_focus(Gtk.DirectionType.TAB_FORWARD);
            return GLib.SOURCE_REMOVE;
        });
    };
    onCleanup(() => {
        if (focusSource) GLib.source_remove(focusSource);
    });
    const updateBack = () => {
        if (split.get_collapsed() && !split.get_show_content()) {
            back.set_visible(false);
            return;
        }
        back.set_visible(
            view.kind === 'search' ||
                split.get_collapsed() ||
                (view.kind === 'module' && view.from !== 'sidebar')
        );
    };
    const selectSection = (section: string) => {
        updatingSelection = true;
        sidebar.select_row(sidebarRows.get(section) ?? null);
        updatingSelection = false;
    };
    const navigate = (
        id: SettingsDestination,
        from: 'sidebar' | 'section' | 'search',
        origin?: Gtk.Widget
    ) => {
        view = {kind: 'module', id, from, origin};
        lastSection = meta(id).group;
        lazy.build(id);
        stack.set_visible_child_name(`module:${id}`);
        title.set_title(meta(id).title);
        selectSection(lastSection);
        split.set_show_content(true);
        updateBack();
    };
    const showSection = (section: string) => {
        const members = sections.get(section);
        if (!members) return;
        lastSection = section;
        if (members.length === 1) {
            navigate(members[0], 'sidebar');
            return;
        }
        view = {kind: 'section', title: section};
        stack.set_visible_child_name(`section:${section}`);
        title.set_title(section);
        selectSection(section);
        split.set_show_content(true);
        updateBack();
    };
    const destinationGates: Partial<Record<string, Accessor<boolean>>> = {
        bluetooth: bind(BluetoothService.get_default(), 'adapterAvailable'),
    };
    for (const [section, members] of sections) {
        const row = new Adw.ActionRow({title: section, activatable: true, useMarkup: false});
        row.add_prefix(new Gtk.Image({iconName: meta(members[0]).icon}));
        // Adw's GIR overrides activate(); this is a native Gtk.ListBoxRow boundary.
        const nativeRow = row as unknown as Gtk.ListBoxRow;
        sidebar.append(nativeRow);
        sidebarRows.set(section, nativeRow);
        effect(() =>
            nativeRow.set_visible(members.some((id) => (destinationGates[id] ?? (() => true))()))
        );
        if (members.length > 1) {
            const list = new Gtk.ListBox({
                selectionMode: Gtk.SelectionMode.NONE,
                cssClasses: ['boxed-list'],
            });
            for (const id of members) {
                const item = new Adw.ActionRow({
                    title: meta(id).title,
                    subtitle: meta(id).summary,
                    activatable: true,
                    useMarkup: false,
                });
                item.add_prefix(new Gtk.Image({iconName: meta(id).icon}));
                item.add_suffix(new Gtk.Image({iconName: 'go-next-symbolic'}));
                const nativeItem = item as unknown as Gtk.ListBoxRow;
                link(
                    item,
                    item.connect('activated', () => navigate(id, 'section', nativeItem))
                );
                list.append(nativeItem);
                effect(() => nativeItem.set_visible((destinationGates[id] ?? (() => true))()));
            }
            const body = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 18,
                marginTop: 24,
                marginBottom: 24,
                marginStart: 18,
                marginEnd: 18,
            });
            body.append(list);
            stack.add_named(
                new Gtk.ScrolledWindow({
                    hscrollbarPolicy: Gtk.PolicyType.NEVER,
                    child: new Adw.Clamp({maximumSize: 760, tighteningThreshold: 560, child: body}),
                }),
                `section:${section}`
            );
        }
    }
    const activateSection = (row: Gtk.ListBoxRow | null) => {
        if (updatingSelection || !row) return;
        for (const [section, candidate] of sidebarRows) {
            if (row === candidate) {
                showSection(section);
                break;
            }
        }
    };
    // A signal for the row that is already current must not override the page just chosen.
    link(
        sidebar,
        sidebar.connect('row-selected', (_list, row) => {
            if (row !== sidebarRows.get(lastSection)) activateSection(row);
        })
    );
    link(
        sidebar,
        sidebar.connect('row-activated', (_list, row) => activateSection(row))
    );
    const showSearch = () => {
        view = {kind: 'search'};
        stack.set_visible_child_name('search');
        title.set_title('Buscar configurações');
        split.set_show_content(true);
        updateBack();
    };
    const goBack = () => {
        const previous = view;
        if (previous.kind === 'module' && previous.from === 'search') {
            showSearch();
            focus(searchEntry);
        } else if (previous.kind === 'module' && previous.from === 'section') {
            showSection(meta(previous.id).group);
            focus(previous.origin);
        } else if (split.get_collapsed()) {
            split.set_show_content(false);
            updateBack();
            focus(sidebarRows.get(lastSection));
        } else if (previous.kind === 'search') {
            showSection(lastSection);
        }
    };
    type Entry = {
        id: SettingsDestination;
        label: string;
        subtitle: string;
        text: string;
        target?: Gtk.Widget;
    };
    const MAX_RESULTS = 30;
    // Label index per page, built once per search session (cleared when a new query starts so
    // hardware rows that appeared meanwhile are seen). Keystrokes only filter these strings.
    const index = new Map<SettingsDestination, Entry[]>();
    const titleEntries = new Map<SettingsDestination, Entry>();
    for (const {id} of tasks) {
        const label = meta(id).title;
        titleEntries.set(id, {
            id,
            label,
            subtitle: meta(id).summary,
            text: normalize(`${label} ${meta(id).summary} ${id}`),
        });
    }
    let appliedQuery: string | null = null;
    let query = '';
    let shownSignature = '';
    let indexSource = 0;
    onCleanup(() => {
        if (indexSource) GLib.source_remove(indexSource);
        indexSource = 0;
        index.clear();
        titleEntries.clear();
        pages.clear();
        sidebarRows.clear();
        sections.clear();
    });
    const indexPage = (id: SettingsDestination) => {
        lazy.build(id);
        const out: Entry[] = [];
        const push = (label: string, subtitle: string, target: Gtk.Widget) =>
            out.push({id, label, subtitle, text: normalize(`${label} ${subtitle} ${id}`), target});
        const visit = (widget: Gtk.Widget, group: string) => {
            if (!widget.get_visible()) return;
            if (widget instanceof Adw.PreferencesGroup) group = widget.get_title() || group;
            if (widget instanceof Adw.PreferencesRow) {
                const label = widget.get_title();
                const subtitle = widget instanceof Adw.ActionRow ? widget.get_subtitle() : '';
                if (label) push(label, `${group} / ${subtitle}`, widget);
            } else if (widget instanceof Gtk.Label) push(widget.get_text(), group, widget);
            else if (widget instanceof Gtk.Button) {
                const label = widget.get_label();
                if (label) push(label, group, widget);
            }
            const tooltip = widget.get_tooltip_text();
            if (tooltip) push(tooltip, group, widget);
            for (let child = widget.get_first_child(); child; child = child.get_next_sibling())
                visit(child, group);
        };
        const page = pages.get(id);
        if (page) visit(page, meta(id).title);
        index.set(id, out);
    };
    const renderResults = () => {
        const hits: Entry[] = [];
        const unindexed = tasks.some(({id}) => !index.has(id));
        if (query) {
            // Only exact module titles jump ahead; incidental matches retain registry order.
            const ordered = [...tasks].sort(
                (a, b) =>
                    Number(normalize(meta(b.id).title) === query) -
                    Number(normalize(meta(a.id).title) === query)
            );
            for (const {id} of ordered) {
                if (hits.length >= MAX_RESULTS) break;
                const seen = new Set<string>();
                const title = titleEntries.get(id);
                const candidates = title ? [title, ...(index.get(id) ?? [])] : [];
                for (const entry of candidates) {
                    if (hits.length >= MAX_RESULTS) break;
                    if (seen.has(entry.label) || !entry.text.includes(query)) continue;
                    seen.add(entry.label);
                    hits.push(entry);
                }
            }
        }
        const searching = Boolean(query) && unindexed && hits.length === 0;
        const signature = hits.map((e) => `${e.id}\0${e.label}\0${e.subtitle}`).join('\n');
        if (signature !== shownSignature) {
            shownSignature = signature;
            for (let child = results.get_first_child(); child; child = results.get_first_child())
                results.remove(child);
            for (const entry of hits) {
                const row = new Adw.ActionRow({
                    title: entry.label,
                    subtitle: `${meta(entry.id).title} › ${entry.subtitle}`,
                    activatable: true,
                    useMarkup: false,
                });
                row.add_suffix(new Gtk.Image({iconName: 'go-next-symbolic'}));
                row.connect('activated', () => {
                    navigate(entry.id, 'search');
                    focus(entry.target);
                });
                results.append(row as unknown as Gtk.ListBoxRow);
            }
        }
        results.set_visible(hits.length > 0);
        empty.set_visible(hits.length === 0);
        let emptyTitle = 'Nenhuma preferência encontrada';
        let emptyBody = 'Tente outro nome ou uma ação semelhante.';
        if (!query) {
            emptyTitle = 'Encontre uma preferência';
            emptyBody = 'Busque pelo nome de uma preferência ou pelo que você quer fazer.';
        } else if (searching) {
            emptyTitle = 'Buscando…';
            emptyBody = 'Preparando as páginas para a busca.';
        }
        empty.title = emptyTitle;
        empty.description = emptyBody;
        clearSearch.set_visible(Boolean(query));
    };
    // Pages not yet indexed are built/walked one step per idle callback so no frame stalls.
    const scheduleIndex = () => {
        if (indexSource) return;
        indexSource = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            const next = tasks.find(({id}) => !index.has(id));
            if (!next || !query) {
                indexSource = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (lazy.pending().includes(next.id)) {
                lazy.build(next.id);
                return GLib.SOURCE_CONTINUE;
            }
            indexPage(next.id);
            renderResults();
            if (tasks.some(({id}) => !index.has(id))) return GLib.SOURCE_CONTINUE;
            indexSource = 0;
            return GLib.SOURCE_REMOVE;
        });
    };
    const updateSearch = (showResults = true) => {
        const next = normalize(searchEntry.get_text().trim());
        if (next && !query) index.clear();
        query = next;
        appliedQuery = next;
        renderResults();
        if (query) scheduleIndex();
        if (showResults) showSearch();
    };
    link(
        searchEntry,
        searchEntry.connect('search-changed', () => {
            // Enter can render and open a result before GTK's debounce fires.
            // Do not let that late signal recreate rows or replace the destination.
            const next = normalize(searchEntry.get_text().trim());
            if (next === appliedQuery) return;
            if (searchEntry.get_text().trim()) updateSearch();
            else {
                updateSearch(false);
                if (view.kind === 'search') showSection(lastSection);
            }
        })
    );
    link(
        searchEntry,
        searchEntry.connect('activate', () => {
            if (!searchEntry.get_text().trim()) return;
            // Enter must use the current query and the complete index.
            updateSearch();
            for (const {id} of tasks) if (!index.has(id)) indexPage(id);
            renderResults();
            const first = results.get_row_at_index(0);
            if (first) first.activate();
        })
    );
    link(
        searchEntry,
        searchEntry.connect('stop-search', () => {
            if (view.kind === 'module' && view.from === 'search') goBack();
            else if (searchEntry.get_text()) searchEntry.set_text('');
            else goBack();
        })
    );
    link(
        clearSearch,
        clearSearch.connect('clicked', () => {
            searchEntry.set_text('');
            showSection(lastSection);
        })
    );
    link(back, back.connect('clicked', goBack));
    link(split, split.connect('notify::collapsed', updateBack));
    link(split, split.connect('notify::show-content', updateBack));
    const controller = new Gtk.EventControllerKey();
    onCleanup(() => window.remove_controller(controller));
    link(
        controller,
        controller.connect('key-pressed', (_controller, key, _keycode, modifiers) => {
            if (modifiers & Gdk.ModifierType.CONTROL_MASK) {
                if (key === Gdk.KEY_f || key === Gdk.KEY_F) {
                    showSearch();
                    focus(searchEntry);
                    return true;
                }
                if (key === Gdk.KEY_w || key === Gdk.KEY_W) {
                    window.close();
                    return true;
                }
            }
            if (key === Gdk.KEY_Escape && back.visible) {
                goBack();
                return true;
            }
            return false;
        })
    );
    window.add_controller(controller);
    navigators.set(window, {
        navigate: (id) =>
            navigate(id, sections.get(meta(id).group)?.length === 1 ? 'sidebar' : 'section'),
    });
    if (initialDestination)
        navigate(
            initialDestination,
            sections.get(meta(initialDestination).group)?.length === 1 ? 'sidebar' : 'section'
        );
    else showSection(meta('appearance').group);
    renderResults();
    lazy.prebuild(2000);
    return window;
};
