import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import {BitwardenVault, bitwardenLoginCommand} from '@shade/services/bitwarden/vault';
import {copySensitiveClipboard} from '@shade/services/clipboard/sensitive';
import SessionLockService from '@shade/services/session/sessionLockService';
import ShellState from '@shade/services/state/shellState';
import {type Accessor, computed, createState, onCleanup} from 'gnim';
import {IconButton, setAccessibleName} from '../common/iconButton';
import {createMasterPasswordPreview} from './masterPasswordPreview';
import {createVaultList} from './vaultList';
import {VaultPicker, type VaultPickerState} from './vaultPicker';

interface VaultPanelActions {
    desktopAvailable: Accessor<boolean>;
    openDesktop(): void;
    back(): void;
    close(): void;
}

export function createVaultPanel(actions: VaultPanelActions) {
    const shell = ShellState.get_default();
    const sessionLock = SessionLockService.get_default();
    const password = new Gtk.PasswordEntry({
        placeholderText: 'Senha mestra',
        showPeekIcon: false,
        hexpand: true,
    });
    setAccessibleName('Senha mestra do Bitwarden')(password);
    const passwordText = password.get_delegate() as Gtk.Text;
    // GtkPasswordEntry also adds a context-menu reveal action, independently of its peek icon.
    passwordText.action_set_enabled('misc.toggle-visibility', false);
    passwordText.set_extra_menu(null);
    const revealPassword = new Gtk.Button({
        iconName: 'view-reveal-symbolic',
        cssClasses: ['flat'],
        sensitive: false,
    });
    const passwordPreview = new Gtk.Label({
        selectable: false,
        focusable: false,
        visible: false,
        xalign: 0,
        widthChars: 1,
        maxWidthChars: 38,
        ellipsize: Pango.EllipsizeMode.END,
        cssClasses: ['monospace', 'caption'],
    });
    const masterPreview = createMasterPasswordPreview(
        () => password.get_text(),
        (text, revealed) => {
            passwordPreview.label = text;
            passwordPreview.visible = revealed;
            revealPassword.iconName = revealed ? 'view-conceal-symbolic' : 'view-reveal-symbolic';
            setAccessibleName(revealed ? 'Ocultar senha mestra' : 'Mostrar senha mestra')(
                revealPassword
            );
        }
    );
    const search = new Gtk.SearchEntry({
        placeholderText: 'Buscar contas no Bitwarden',
        searchDelay: 180,
        hexpand: true,
    });
    setAccessibleName('Pesquisar contas no Bitwarden')(search);
    const [hasPassword, setHasPassword] = createState(false);
    const picker = new VaultPicker(new BitwardenVault(), {
        now: () => GLib.get_monotonic_time() / 1000,
        blocked: () => shell.screenlocked || sessionLock.holdsLock,
        copy: copySensitiveClipboard,
        changed: applyState,
    });
    const [state, setState] = createState(picker.state);
    const active = computed(() => state().active);
    const unlocked = computed(() => state().status === 'unlocked');
    const busy = computed(() => !!state().busy);
    const list = createVaultList((index) => picker.select(index));
    let renderedItems = picker.state.items;
    let expiryTimer = 0;
    let syncingSearch = false;

    function clearPassword() {
        masterPreview.clear();
        password.set_text('');
        passwordText.set_visibility(false);
        setHasPassword(false);
    }

    function applyState(next: VaultPickerState) {
        const previous = state();
        setState(next);
        clearPassword();
        password.sensitive = next.active && next.status === 'locked' && !next.busy;
        if (next.items !== renderedItems) {
            renderedItems = next.items;
            list.setItems(next.items);
        }
        list.select(next.selected);
        list.widget.sensitive = !next.busy;
        if (next.query !== search.text) {
            syncingSearch = true;
            search.text = next.query;
            syncingSearch = false;
        }
        if (next.active && !expiryTimer) {
            expiryTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                picker.expire();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!next.active && expiryTimer) {
            GLib.source_remove(expiryTimer);
            expiryTimer = 0;
        }
        if (
            next.active &&
            !next.busy &&
            (previous.status !== next.status || previous.busy === 'unlock')
        ) {
            if (next.status === 'locked') password.grab_focus();
            else if (next.status === 'unlocked') search.grab_focus();
        }
    }

    const back = () => {
        picker.close();
        actions.back();
    };
    const close = () => {
        picker.close();
        actions.close();
    };
    const unlock = () => {
        const pending = picker.unlock(password.get_text());
        clearPassword();
        void pending;
    };
    const copy = async () => {
        if (await picker.copySelected()) actions.close();
    };
    password.connect('changed', () => {
        const hasText = !!password.get_text();
        setHasPassword(hasText);
        revealPassword.sensitive = hasText && password.sensitive;
        masterPreview.changed();
        if (hasText) picker.touch();
    });
    revealPassword.connect('clicked', () => {
        if (picker.touch()) masterPreview.toggle();
    });
    password.connect('activate', unlock);
    password.connect('map', () => password.grab_focus());
    search.connect('notify::text', () => {
        if (!syncingSearch && active()) picker.setQuery(search.text);
    });
    search.connect('search-changed', () => {
        if (active() && unlocked()) void picker.search(search.text);
    });
    search.connect('map', () => search.grab_focus());
    const screenLocked = shell.connect('notify', (state, pspec) => {
        if (pspec.name === 'screenlocked' && state.screenlocked && active()) close();
    });
    const nativeLocked = sessionLock.connect('locked', () => {
        if (active()) close();
    });
    onCleanup(() => {
        shell.disconnect(screenLocked);
        sessionLock.disconnect(nativeLocked);
        picker.close();
        list.dispose();
    });

    const widget = (
        <Gtk.Box
            ref={(self) => {
                const clicks = new Gtk.GestureClick({
                    propagationPhase: Gtk.PropagationPhase.CAPTURE,
                });
                clicks.connect('pressed', () => {
                    picker.touch();
                });
                self.add_controller(clicks);
                const scroll = new Gtk.EventControllerScroll({
                    flags: Gtk.EventControllerScrollFlags.BOTH_AXES,
                    propagationPhase: Gtk.PropagationPhase.CAPTURE,
                });
                scroll.connect('scroll', () => {
                    picker.touch();
                    return false;
                });
                self.add_controller(scroll);
                onCleanup(() => {
                    self.remove_controller(clicks);
                    self.remove_controller(scroll);
                });
            }}
            visible={active}
            orientation={Gtk.Orientation.VERTICAL}
            spacing={8}
            hexpand
            vexpand
        >
            <Gtk.Box spacing={4}>
                <IconButton
                    icon="go-previous-symbolic"
                    accessibleLabel="Voltar ao histórico"
                    cssClasses={['flat']}
                    onClicked={back}
                />
                <Gtk.Label
                    visible={unlocked.as((value) => !value)}
                    label="Bitwarden"
                    xalign={0}
                    hexpand
                    cssClasses={['heading']}
                />
                <Gtk.Box visible={unlocked} hexpand>
                    {search}
                </Gtk.Box>
                <Gtk.Button
                    iconName="external-link-symbolic"
                    visible={actions.desktopAvailable}
                    cssClasses={['flat', 'circular']}
                    tooltipText="Abrir aplicativo Bitwarden"
                    ref={setAccessibleName('Abrir aplicativo Bitwarden')}
                    onClicked={() => {
                        picker.close();
                        actions.openDesktop();
                    }}
                />
                <IconButton
                    icon="window-close-symbolic"
                    accessibleLabel="Fechar cofre do Bitwarden"
                    cssClasses={['flat']}
                    onClicked={close}
                />
            </Gtk.Box>
            <Gtk.ScrolledWindow
                visible={computed(() => !unlocked())}
                hscrollbarPolicy={Gtk.PolicyType.NEVER}
                vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
                minContentHeight={1}
                hexpand
                vexpand
            >
                <Gtk.Box
                    orientation={Gtk.Orientation.VERTICAL}
                    spacing={8}
                    valign={Gtk.Align.CENTER}
                    marginStart={12}
                    marginEnd={12}
                >
                    <Gtk.Spinner
                        visible={computed(() => state().status === null)}
                        spinning={busy}
                    />
                    <Gtk.Image
                        visible={computed(() => state().status !== null)}
                        iconName="dialog-password-symbolic"
                        pixelSize={32}
                        cssClasses={['dimmed']}
                    />
                    <Gtk.Label
                        label={computed(() => {
                            switch (state().status) {
                                case 'unavailable':
                                    return 'Bitwarden CLI indisponível';
                                case 'unauthenticated':
                                    return 'Conecte sua conta';
                                case 'locked':
                                    return 'Cofre bloqueado';
                                default:
                                    return 'Verificando cofre…';
                            }
                        })}
                        cssClasses={['heading']}
                        wrap
                        justify={Gtk.Justification.CENTER}
                    />
                    <Gtk.Label
                        visible={computed(
                            () =>
                                state().status === 'unavailable' ||
                                state().status === 'unauthenticated'
                        )}
                        label={computed(() =>
                            state().status === 'unavailable'
                                ? 'Instale o Bitwarden CLI (bw) para buscar suas contas aqui.'
                                : 'Execute este comando no terminal. O login deste cofre é separado do aplicativo.'
                        )}
                        wrap
                        maxWidthChars={38}
                        justify={Gtk.Justification.CENTER}
                        cssClasses={['dimmed']}
                    />
                    <Gtk.Label
                        visible={computed(() => state().status === 'unauthenticated')}
                        label={bitwardenLoginCommand()}
                        selectable
                        wrap
                        wrapMode={2}
                        maxWidthChars={38}
                        cssClasses={['monospace', 'caption']}
                    />
                    <Gtk.Box
                        visible={computed(() => state().status === 'locked')}
                        orientation={Gtk.Orientation.VERTICAL}
                        spacing={8}
                    >
                        <Gtk.Box spacing={4}>
                            {password}
                            {revealPassword}
                        </Gtk.Box>
                        {passwordPreview}
                        <Gtk.Label
                            label="Desbloqueio independente do aplicativo Bitwarden."
                            wrap
                            maxWidthChars={38}
                            justify={Gtk.Justification.CENTER}
                            cssClasses={['caption', 'dimmed']}
                        />
                        <Gtk.Button
                            label={computed(() =>
                                state().busy === 'unlock' ? 'Desbloqueando…' : 'Desbloquear'
                            )}
                            sensitive={computed(() => hasPassword() && !busy())}
                            cssClasses={['suggested-action']}
                            onClicked={unlock}
                        />
                    </Gtk.Box>
                    <Gtk.Button
                        visible={computed(
                            () =>
                                state().status === 'unavailable' ||
                                state().status === 'unauthenticated'
                        )}
                        label="Atualizar"
                        sensitive={busy.as((value) => !value)}
                        onClicked={() => {
                            void picker.refresh();
                        }}
                    />
                </Gtk.Box>
            </Gtk.ScrolledWindow>
            <Gtk.Box visible={unlocked} orientation={Gtk.Orientation.VERTICAL} hexpand vexpand>
                <Gtk.ScrolledWindow
                    visible={computed(() => state().items.length > 0)}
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
                    visible={computed(() => state().items.length === 0)}
                    orientation={Gtk.Orientation.VERTICAL}
                    spacing={6}
                    valign={Gtk.Align.CENTER}
                    hexpand
                    vexpand
                >
                    <Gtk.Spinner visible={busy} spinning={busy} />
                    <Gtk.Label
                        label={computed(() => {
                            if (state().busy === 'search') return 'Buscando contas…';
                            return state().query.trim()
                                ? 'Nenhuma conta encontrada'
                                : 'Busque pelo nome ou usuário';
                        })}
                        wrap
                        justify={Gtk.Justification.CENTER}
                        cssClasses={['heading']}
                    />
                    <Gtk.Label
                        label="Somente nome e usuário aparecem aqui."
                        wrap
                        justify={Gtk.Justification.CENTER}
                        cssClasses={['dimmed']}
                    />
                </Gtk.Box>
            </Gtk.Box>
            <Gtk.Label
                label={computed(() => state().error)}
                visible={computed(() => !!state().error)}
                wrap
                xalign={0}
                cssClasses={['error']}
            />
            <Gtk.Box visible={unlocked} spacing={4}>
                <Gtk.Button
                    label="Bloquear"
                    cssClasses={['flat']}
                    onClicked={() => picker.lock()}
                />
                <Gtk.Label
                    label="↑↓ selecionar · Enter copiar"
                    hexpand
                    xalign={0.5}
                    cssClasses={['caption', 'dimmed']}
                />
                <Gtk.Button
                    label={computed(() => (state().busy === 'copy' ? 'Copiando…' : 'Copiar senha'))}
                    sensitive={computed(() => state().selected >= 0 && !busy())}
                    cssClasses={['suggested-action']}
                    onClicked={() => {
                        void copy();
                    }}
                />
            </Gtk.Box>
        </Gtk.Box>
    );

    return {
        widget,
        active,
        open: () => {
            void picker.open();
        },
        hide: () => {
            if (active()) picker.close();
        },
        keyPressed(key: number, modifiers: Gdk.ModifierType, focus: Gtk.Widget | null): boolean {
            if (key === Gdk.KEY_Escape) {
                back();
                return true;
            }
            picker.touch();
            const ctrl = (modifiers & Gdk.ModifierType.CONTROL_MASK) !== 0;
            if (ctrl && (key === Gdk.KEY_f || key === Gdk.KEY_F) && unlocked()) {
                search.grab_focus();
                return true;
            }
            const inSearch = focus === search || !!focus?.is_ancestor(search);
            const inList = focus === list.widget || !!focus?.is_ancestor(list.widget);
            if (!unlocked() || (!inSearch && !inList)) return false;
            if (key === Gdk.KEY_Return || key === Gdk.KEY_KP_Enter) {
                void copy();
                return true;
            }
            if (key === Gdk.KEY_Up || key === Gdk.KEY_Down) {
                picker.move(key === Gdk.KEY_Up ? -1 : 1);
                return true;
            }
            return false;
        },
    };
}
