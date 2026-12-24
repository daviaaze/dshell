# Working on Shade

## Check it in a live session

Types, lint and unit tests do not show what a person sees. After changing shortcuts, panels, bars, displays, the window switcher, the lock or recording, and after updating nixpkgs, Astal or Hyprland, also use the packaged shell in disposable sessions:

```sh
python3 scripts/ui-headless/flows.py            # every flow, about 3 minutes
python3 scripts/ui-headless/flows.py desk edges # only the ones your change touches
python3 scripts/ui-headless/flows.py --list     # what each one does
```

- CI cannot run them: they need a NixOS desktop. Say which ones you ran after your last edit, and the result.
- A failure is yours until the same flow fails with `--package` on a build from before your change.
- Changed on purpose something a flow checks? Update the flow in the same commit.
- A panel must open and stay open with the pointer over a window. Focus follows the pointer, so a surface with on-demand keyboard focus must not close when it loses focus.

How the sessions are isolated and what they do not cover: [`scripts/ui-headless/README.md`](scripts/ui-headless/README.md).
