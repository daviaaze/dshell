import {describe, expect, it, run} from '../../__tests__/test-runner';
import {createMasterPasswordPreview} from '../masterPasswordPreview';

function fixture() {
    let input = 'synthetic master password';
    let view = {text: '', revealed: false};
    const preview = createMasterPasswordPreview(
        () => input,
        (text, revealed) => {
            view = {text, revealed};
        }
    );
    return {
        preview,
        get view() {
            return view;
        },
        edit(text: string) {
            input = text;
            preview.changed();
        },
    };
}

describe('master password display-only preview', () => {
    it('reveals only on explicit toggle and empties the preview when hidden', () => {
        const f = fixture();
        expect(f.view).toEqual({text: '', revealed: false});
        f.preview.toggle();
        expect(f.view).toEqual({text: 'synthetic master password', revealed: true});
        f.preview.toggle();
        expect(f.view).toEqual({text: '', revealed: false});
        f.edit('different synthetic password');
        expect(f.view).toEqual({text: '', revealed: false});
    });

    it('updates an explicit reveal while typing but returns to hidden when the input is emptied', () => {
        const f = fixture();
        f.preview.toggle();
        f.edit('edited synthetic password');
        expect(f.view).toEqual({text: 'edited synthetic password', revealed: true});
        f.edit('');
        expect(f.view).toEqual({text: '', revealed: false});
        f.edit('new synthetic password');
        expect(f.view).toEqual({text: '', revealed: false});
        f.preview.toggle();
        expect(f.view).toEqual({text: 'new synthetic password', revealed: true});
    });

    it('clears the display and reveal state on vault lifecycle cancellation', () => {
        const f = fixture();
        f.preview.toggle();
        f.preview.clear();
        expect(f.view).toEqual({text: '', revealed: false});
        f.edit('a subsequent synthetic password');
        expect(f.view).toEqual({text: '', revealed: false});
    });

    it('does not activate reveal for an empty field', () => {
        const f = fixture();
        f.edit('');
        f.preview.toggle();
        f.edit('a subsequent synthetic password');
        expect(f.view).toEqual({text: '', revealed: false});
    });
});

run(import.meta.url);
