#!/usr/bin/env bash
# Guard: Gnim JSX is a description, not a widget. Casting it to a GTK type and passing it to a
# GTK API (`popover.set_child((<X />) as unknown as Gtk.Widget)`) throws at runtime; attach JSX
# through the renderer instead (`newObject(..., {construct, children})`, `useLazyPopoverContent`).
cd "$(dirname "$0")/.." || exit 1
found=$(find packages apps -name '*.tsx' -not -path '*/node_modules/*' -print0 |
    xargs -0 perl -0ne '
        while (/(?:\/>|<\/[\w.]+>)\s*\)\s*as\s+(?:unknown\s+as\s+)?Gtk\.\w+/g) {
            my $line = 1 + (substr($_, 0, $-[0]) =~ tr/\n//);
            print "$ARGV:$line: JSX cast to a GTK type\n";
        }')
if [ -n "$found" ]; then
    printf '%s\n' "$found" >&2
    echo "check-jsx-widgets: attach JSX through the renderer, not by casting it to a widget" >&2
    exit 1
fi
