import Gtk from 'gi://Gtk?version=4.0';
import {cleanupNode, connectFor} from '@shade/core/connectFor';
import {bus} from '@shade/services/bus';
import PowerProfiles, {nextProfile} from '@shade/services/power/powerProfiles';
import {createState, effect, onCleanup} from 'gnim';
import {LinkedBox} from '../../common/linkedBox';
import {QuickControlButton} from '../../common/quickControlButton';
import type {QuickDetailButton} from './quickButton';

export default (onOpen: (self: Gtk.Button) => void): QuickDetailButton => {
    const [iconName, setIconName] = createState('power-profile-balanced-symbolic');
    const [label, setLabel] = createState('');
    const [available, setAvailable] = createState(false);
    const [activeProfile, setActiveProfile] = createState<
        'power-saver' | 'balanced' | 'performance'
    >('balanced');
    const pp = PowerProfiles.get_default();
    const group = new Gtk.CheckButton();
    const choices = [
        {profile: 'power-saver' as const, label: 'Economia de energia'},
        {profile: 'balanced' as const, label: 'Equilibrado'},
        {profile: 'performance' as const, label: 'Desempenho'},
    ].map(({profile, label}) => ({
        profile,
        label,
        button: new Gtk.CheckButton({group, label}),
    }));
    let syncing = false;
    const syncChoices = () => {
        syncing = true;
        try {
            for (const {profile, button} of choices) {
                button.active = activeProfile() === profile;
            }
        } finally {
            syncing = false;
        }
    };
    for (const {profile, button} of choices) {
        button.connect('toggled', () => {
            if (syncing || !button.active || activeProfile() === profile) return;
            try {
                setProfile(profile);
            } finally {
                syncChoices();
            }
        });
    }

    effect(() => {
        const _hn = {};
        const update = () => {
            setAvailable(pp.available);
            const p = pp.activeProfile;
            setActiveProfile(p);
            setIconName(pp.iconName);
            setLabel(choices.find((choice) => choice.profile === p)?.label ?? p);
        };
        connectFor(_hn, pp, 'notify::activeProfile', update);
        update();
        onCleanup(() => cleanupNode(_hn));
    });
    effect(() => {
        activeProfile();
        syncChoices();
    });

    const setProfile = (p: 'power-saver' | 'balanced' | 'performance') => {
        bus.emit('power:profile:set', p);
    };

    const detail = <LinkedBox>{choices.map(({button}) => button)}</LinkedBox>;

    return {
        detail,
        widget: (
            <QuickControlButton
                visible={available}
                intent="action"
                domain="Perfil de energia"
                icon={iconName}
                value={label}
                actionLabel="Alternar perfil de energia"
                onClick={() => setProfile(nextProfile(activeProfile()))}
                detail={{label: 'Opções do perfil de energia', onOpen}}
            />
        ),
    };
};
