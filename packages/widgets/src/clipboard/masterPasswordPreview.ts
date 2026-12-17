/** Keeps only the reveal flag; hidden previews receive no password text. */
export function createMasterPasswordPreview(
    read: () => string,
    render: (text: string, revealed: boolean) => void
) {
    let revealed = false;
    render('', false);

    function refresh() {
        const text = revealed ? read() : '';
        revealed = revealed && !!text;
        render(text, revealed);
    }

    return {
        toggle() {
            revealed = !revealed;
            refresh();
        },
        changed() {
            if (revealed) refresh();
        },
        clear() {
            revealed = false;
            render('', false);
        },
    };
}
