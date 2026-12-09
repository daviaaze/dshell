import Astal from 'gi://Astal?version=4.0';
import type Apps from 'gi://AstalApps?version=0.1';
import Gtk from 'gi://Gtk?version=4.0';
import {getApp} from '@shade/services/appHandle';
import {EncryptedStore} from '@shade/services/clipboard/encryptedStore';
import {
    type ClipboardEntry,
    copyEntryToClipboard,
    deleteEntry,
    getHistory,
    togglePin,
} from '@shade/services/clipboard/history';
import {getHyprland} from '@shade/services/hyprland';
import {barSettings} from '@shade/services/settings/bar.gschema';
import {getAppList, launchApp} from '@shade/services/state/apps';
import ShellState from '@shade/services/state/shellState';
import {monitorIndexFromHyprland} from '@shade/services/utils/monitors';
import {bind, computed, createState, onCleanup} from 'gnim';
import {BAR_EDGE_RESERVE} from '../bar/geometry';
import {IconButton, setAccessibleName} from '../common/iconButton';
import {
    COMPACT_SURFACE_PADDING,
    OPAQUE_SURFACE_CSS,
    SHELL_SURFACE_CLASS,
    SURFACE_EDGE_GAP,
} from '../common/surface';
import {installKeyboard} from './keyboard';
import {createClipboardList} from './list';
import {copyVariant, findNewest, moveSelection, selectEntries} from './model';
import Preview from './preview';
import {createVaultPanel} from './vaultPanel';

export default function ClipboardPanel() {
    const hyprland = getHyprland();
    if (!hyprland) return null;
    const shell = ShellState.get_default();
    const store = EncryptedStore.get_default();
    const monitor = bind(hyprland, 'focused-monitor');
    const bar = barSettings();
    const verticalBar = bar.position.as(
        (position) => position === Astal.WindowAnchor.LEFT || position === Astal.WindowAnchor.RIGHT
    );
    const width = computed(() =>
        Math.max(
            1,
            Math.min(
                448,
                (monitor()?.width ?? 1280) / (monitor()?.scale || 1) -
                    SURFACE_EDGE_GAP * 2 -
                    (verticalBar() ? BAR_EDGE_RESERVE : 0)
            )
        )
    );
    const height = computed(() =>
        Math.max(
            1,
            Math.min(
                336,
                (monitor()?.height ?? 800) / (monitor()?.scale || 1) -
                    SURFACE_EDGE_GAP * 2 -
                    (verticalBar() ? 0 : BAR_EDGE_RESERVE)
            )
        )
    );
    const [selected, setSelected] = createState<ClipboardEntry | null>(null);
    const [resultCount, setResultCount] = createState(0);
    const [loading, setLoading] = createState(!store.ready);
    const [copying, setCopying] = createState(false);
    const [error, setError] = createState('');
    const [query, setQuery] = createState('');
    const [previewRequested, setPreviewRequested] = createState(false);
    const [bitwardenAvailable, setBitwardenAvailable] = createState(false);
    const previewVisible = computed(() => !!selected() && previewRequested());
    const canCopy = computed(() => !!selected() && !copying());
    const canTrim = computed(() => selected()?.type === 'text' && !copying());
    let entries: ClipboardEntry[] = [];
    let opened = false;
    let session = 0;
    let bitwarden: Apps.Application | undefined;
    const search = new Gtk.SearchEntry({placeholderText: 'Buscar no histórico', hexpand: true});
    setAccessibleName('Pesquisar no histórico da área de transferência')(search);

    const close = () => {
        vault.hide();
        shell.clipboardOpen = false;
    };
    const vault = createVaultPanel({
        desktopAvailable: bitwardenAvailable,
        openDesktop: () => {
            if (!bitwarden) return;
            close();
            launchApp(bitwarden);
        },
        back: () => search.grab_focus(),
        close,
    });
    const historyVisible = vault.active.as((active) => !active);
    const copySelected = async (trim = false) => {
        const entry = selected();
        if (!entry || copying() || (trim && entry.type !== 'text')) return;
        const currentSession = session;
        setCopying(true);
        setError('');
        try {
            await copyEntryToClipboard(copyVariant(entry, trim));
            if (currentSession === session) close();
        } catch {
            if (currentSession === session) setError('Não foi possível copiar. Tente novamente.');
        } finally {
            if (currentSession === session) setCopying(false);
        }
    };
    const list = createClipboardList(
        (entry) => setSelected(entry ? {...entry} : null),
        () => {
            void copySelected();
        }
    );
    const refresh = (reset = false) => {
        if (!opened) return;
        const previousId = selected()?.id;
        const previousIndex = list.selectedIndex();
        const snapshot = getHistory();
        entries = selectEntries(snapshot, search.text);
        let index = reset
            ? findNewest(entries)
            : entries.findIndex((entry) => entry.id === previousId);
        if (index < 0 && entries.length > 0)
            index = Math.min(Math.max(0, previousIndex), entries.length - 1);
        setResultCount(entries.length);
        setLoading(!store.ready);
        list.setEntries(entries, index);
    };
    const pinSelected = () => {
        const entry = selected();
        if (entry && !copying()) togglePin(entry.id);
    };
    search.connect('notify::text', () => {
        setQuery(search.text);
        setPreviewRequested(false);
        setError('');
        refresh(true);
    });
    const signals = store as unknown as {
        connect(signal: string, callback: () => void): number;
        disconnect(id: number): void;
    };
    const changed = signals.connect('entries-changed', () => refresh());
    onCleanup(() => {
        signals.disconnect(changed);
        list.dispose();
    });

    return (
        <Astal.Window
            name="clipboard"
            namespace="shade-clipboard"
            title="Área de transferência"
            application={getApp()}
            layer={Astal.Layer.OVERLAY}
            keymode={Astal.Keymode.EXCLUSIVE}
            monitor={monitor.as((value) => monitorIndexFromHyprland(value))}
            anchor={0}
            widthRequest={width}
            heightRequest={height}
            margin={SURFACE_EDGE_GAP}
            visible={bind(shell, 'clipboardOpen')}
            cssClasses={['background', SHELL_SURFACE_CLASS]}
            css={`${OPAQUE_SURFACE_CSS} border-radius: var(--window-radius);`}
            overflow={Gtk.Overflow.VISIBLE}
            onNotifyVisible={(self) => {
                opened = self.visible;
                session++;
                vault.hide();
                setCopying(false);
                setError('');
                setPreviewRequested(false);
                if (self.visible) {
                    search.text = '';
                    setQuery('');
                    bitwarden = getAppList().find(
                        (app) => app.name?.toLocaleLowerCase() === 'bitwarden'
                    );
                    setBitwardenAvailable(!!bitwarden);
                    refresh(true);
                    search.grab_focus();
                } else {
                    entries = [];
                    list.setEntries([], -1);
                    search.text = '';
                    setQuery('');
                    bitwarden = undefined;
                }
            }}
            onMap={() => search.grab_focus()}
            onCloseRequest={() => {
                close();
                return true;
            }}
            ref={(self) =>
                installKeyboard(self, {
                    search,
                    list: list.widget,
                    vault,
                    escape: () => {
                        if (previewVisible()) {
                            setPreviewRequested(false);
                            search.grab_focus();
                        } else close();
                    },
                    preview: () => {
                        if (selected()) setPreviewRequested(!previewRequested());
                    },
                    pin: pinSelected,
                    copy: (trim) => {
                        void copySelected(trim);
                    },
                    move: (delta) =>
                        list.select(moveSelection(list.selectedIndex(), delta, entries.length)),
                })
            }
        >
            <Gtk.Box
                orientation={Gtk.Orientation.VERTICAL}
                spacing={8}
                marginTop={COMPACT_SURFACE_PADDING}
                marginBottom={COMPACT_SURFACE_PADDING}
                marginStart={COMPACT_SURFACE_PADDING}
                marginEnd={COMPACT_SURFACE_PADDING}
            >
                <Gtk.Box
                    visible={historyVisible}
                    orientation={Gtk.Orientation.VERTICAL}
                    spacing={8}
                    hexpand
                    vexpand
                >
                    <Gtk.Box spacing={4}>
                        {search}
                        <Gtk.Button
                            iconName="dialog-password-symbolic"
                            cssClasses={['flat', 'circular']}
                            tooltipText="Senhas do Bitwarden"
                            ref={setAccessibleName('Abrir cofre do Bitwarden')}
                            onClicked={() => {
                                setPreviewRequested(false);
                                vault.open();
                            }}
                        />
                        <IconButton
                            icon="window-close-symbolic"
                            accessibleLabel="Fechar área de transferência"
                            cssClasses={['flat']}
                            onClicked={close}
                        />
                    </Gtk.Box>
                    <Gtk.Box vexpand hexpand>
                        <Gtk.Box
                            visible={previewVisible.as((shown) => !shown)}
                            orientation={Gtk.Orientation.VERTICAL}
                            hexpand
                            vexpand
                        >
                            <Gtk.ScrolledWindow
                                visible={resultCount.as((count) => count > 0)}
                                hscrollbarPolicy={Gtk.PolicyType.NEVER}
                                vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
                                minContentHeight={1}
                                vexpand
                                hexpand
                                cssClasses={['card']}
                            >
                                {list.widget}
                            </Gtk.ScrolledWindow>
                            <Gtk.Box
                                visible={computed(() => resultCount() === 0)}
                                orientation={Gtk.Orientation.VERTICAL}
                                spacing={6}
                                valign={Gtk.Align.CENTER}
                                vexpand
                                marginStart={12}
                                marginEnd={12}
                            >
                                <Gtk.Spinner visible={loading} spinning={loading} />
                                <Gtk.Image
                                    visible={loading.as((value) => !value)}
                                    iconName="edit-paste-symbolic"
                                    pixelSize={32}
                                    cssClasses={['dimmed']}
                                />
                                <Gtk.Label
                                    label={computed(() => {
                                        if (loading()) return 'Carregando histórico…';
                                        if (query())
                                            return 'Nenhum resultado no histórico da área de transferência';
                                        return 'A área de transferência está vazia';
                                    })}
                                    wrap
                                    maxWidthChars={34}
                                    justify={Gtk.Justification.CENTER}
                                    cssClasses={['heading']}
                                />
                                <Gtk.Label
                                    visible={computed(() => !loading())}
                                    label={query.as((text) =>
                                        text
                                            ? 'Tente outro termo de pesquisa.'
                                            : 'Copie um texto ou uma imagem para começar.'
                                    )}
                                    wrap
                                    maxWidthChars={34}
                                    justify={Gtk.Justification.CENTER}
                                    cssClasses={['dimmed']}
                                />
                            </Gtk.Box>
                        </Gtk.Box>
                        <Preview entry={selected} visible={previewVisible} />
                    </Gtk.Box>
                    <Gtk.Label
                        label={error}
                        visible={error.as(Boolean)}
                        wrap
                        xalign={0}
                        cssClasses={['error']}
                    />
                    <Gtk.Box spacing={4}>
                        <Gtk.ToggleButton
                            label="Prévia"
                            active={previewVisible}
                            sensitive={selected.as(Boolean)}
                            cssClasses={['flat']}
                            tooltipText="Mostrar ou ocultar prévia (F4)"
                            onClicked={() => setPreviewRequested(!previewRequested())}
                        />
                        <Gtk.ToggleButton
                            iconName="starred-symbolic"
                            active={selected.as((entry) => entry?.pinned ?? false)}
                            sensitive={canCopy}
                            cssClasses={['flat']}
                            tooltipText="Fixar ou desafixar item (Ctrl+P)"
                            ref={setAccessibleName('Fixar ou desafixar item')}
                            onClicked={pinSelected}
                        />
                        <Gtk.Button
                            iconName="user-trash-symbolic"
                            sensitive={canCopy}
                            cssClasses={['flat', 'destructive-action']}
                            tooltipText="Remover item do histórico"
                            ref={setAccessibleName('Remover item do histórico')}
                            onClicked={() => {
                                const entry = selected();
                                if (entry) deleteEntry(entry.id);
                            }}
                        />
                        <Gtk.Box hexpand />
                        <Gtk.Button
                            label="Aparar"
                            sensitive={canTrim}
                            cssClasses={['flat']}
                            tooltipText="Copiar sem espaços nas bordas (Ctrl+Enter)"
                            ref={setAccessibleName(
                                'Aparar',
                                'Copia sem espaços nas bordas, preservando a indentação interna.'
                            )}
                            onClicked={() => {
                                void copySelected(true);
                            }}
                        />
                        <Gtk.Button
                            label={copying.as((value) => (value ? 'Copiando…' : 'Copiar'))}
                            sensitive={canCopy}
                            cssClasses={['suggested-action']}
                            tooltipText="Copiar original e fechar (Enter)"
                            onClicked={() => {
                                void copySelected();
                            }}
                        />
                    </Gtk.Box>
                </Gtk.Box>
                {vault.widget}
            </Gtk.Box>
        </Astal.Window>
    );
}
