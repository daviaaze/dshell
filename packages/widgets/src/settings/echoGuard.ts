/**
 * Guard for controls whose value is loaded asynchronously: `apply` writes loaded state into a
 * control; handlers wrapped in `guarded` ignore the change notifications that write causes.
 */
export function createEchoGuard(): {
    apply: (fn: () => void) => void;
    guarded: <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => void;
} {
    let applying = false;
    return {
        apply: (fn) => {
            applying = true;
            try {
                fn();
            } finally {
                applying = false;
            }
        },
        guarded:
            (fn) =>
            (...args) => {
                if (!applying) fn(...args);
            },
    };
}
