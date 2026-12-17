import Astal from 'gi://Astal?version=4.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import {writeFileAsync} from './file';
import logger from './logger';

/** Debug-only layout/style dump of every toplevel (`SHADE_PROFILE`, action `debug-style-dump`). */

export type Edges = [number, number, number, number];

export interface WidgetRecord {
    path: string;
    type: string;
    css_name: string;
    css_classes: string[];
    x: number;
    y: number;
    w: number;
    h: number;
    min_w: number;
    min_h: number;
    nat_w: number;
    nat_h: number;
    margin: Edges;
    layout_margin: Edges;
    spacing: number | null;
    padding: Edges;
    border: Edges;
    visible: boolean;
    mapped: boolean;
    opacity: number;
}

export interface WindowRecord {
    window: {
        namespace: string | null;
        title: string | null;
        css_classes: string[];
        width: number;
        height: number;
        scale: number;
        layer_shell: boolean;
    };
    widgets: WidgetRecord[];
    render_nodes: string | null;
}

/** One path segment: `Type[index among siblings]`, root is bare. */
export function pathSegment(type: string, index: number | null): string {
    return index === null ? type : `${type}[${index}]`;
}

export function joinPath(parent: string, type: string, index: number): string {
    return `${parent}>${pathSegment(type, index)}`;
}

/** Gtk.Border has top/right/bottom/left; output order is CSS order t,r,b,l. */
export function edges(border: {top: number; right: number; bottom: number; left: number}): Edges {
    return [border.top, border.right, border.bottom, border.left];
}

/** A file stem unique among `taken`, safe as a single path component. */
export function uniqueFileStem(raw: string, taken: Set<string>): string {
    const base = raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_') || 'window';
    let stem = base;
    for (let n = 2; taken.has(stem); n++) stem = `${base}-${n}`;
    taken.add(stem);
    return stem;
}

function typeName(widget: Gtk.Widget): string {
    // The GI types omit TypeInstance from Gtk.Widget's hierarchy.
    return GObject.type_name_from_instance(widget as unknown as GObject.TypeInstance);
}

function round(n: number): number {
    return Math.round(n * 1000) / 1000;
}

function describe(widget: Gtk.Widget, path: string, root: Gtk.Widget): WidgetRecord {
    const context = widget.get_style_context();
    const [, bounds] = widget.compute_bounds(root);
    const [minW, natW] = widget.measure(Gtk.Orientation.HORIZONTAL, -1);
    const [minH, natH] = widget.measure(Gtk.Orientation.VERTICAL, -1);
    const rtl = widget.get_direction() === Gtk.TextDirection.RTL;
    const start = widget.get_margin_start();
    const end = widget.get_margin_end();
    return {
        path,
        type: typeName(widget),
        css_name: widget.get_css_name(),
        css_classes: widget.get_css_classes(),
        x: bounds ? Math.round(bounds.get_x()) : 0,
        y: bounds ? Math.round(bounds.get_y()) : 0,
        w: widget.get_width(),
        h: widget.get_height(),
        min_w: minW,
        min_h: minH,
        nat_w: natW,
        nat_h: natH,
        margin: edges(context.get_margin()),
        layout_margin: [
            widget.get_margin_top(),
            rtl ? start : end,
            widget.get_margin_bottom(),
            rtl ? end : start,
        ],
        spacing: widget instanceof Gtk.Box ? widget.get_spacing() : null,
        padding: edges(context.get_padding()),
        border: edges(context.get_border()),
        visible: widget.get_visible(),
        mapped: widget.get_mapped(),
        opacity: round(widget.get_opacity()),
    };
}

function walk(root: Gtk.Widget): WidgetRecord[] {
    const out: WidgetRecord[] = [];
    const visit = (widget: Gtk.Widget, path: string) => {
        out.push(describe(widget, path, root));
        let index = 0;
        for (let c = widget.get_first_child(); c; c = c.get_next_sibling()) {
            visit(c, joinPath(path, typeName(c), index++));
        }
    };
    visit(root, pathSegment(typeName(root), null));
    return out;
}

function renderNodes(window: Gtk.Window): string | null {
    const w = window.get_width();
    const h = window.get_height();
    if (w <= 0 || h <= 0) return null;
    try {
        const paintable = Gtk.WidgetPaintable.new(window);
        const snapshot = new Gtk.Snapshot();
        paintable.snapshot(snapshot, w, h);
        const node = snapshot.to_node();
        if (!node) return null;
        return new TextDecoder().decode(node.serialize().toArray());
    } catch (e) {
        logger.warn('styleDump', 'render node serialization failed', e);
        return null;
    }
}

function describeWindow(window: Gtk.Window): WindowRecord {
    const layerShell = window instanceof Astal.Window;
    const namespace = window instanceof Astal.Window ? window.namespace : null;
    return {
        window: {
            namespace: namespace || null,
            title: window.get_title() ?? null,
            css_classes: window.get_css_classes(),
            width: window.get_width(),
            height: window.get_height(),
            scale: window.get_scale_factor(),
            layer_shell: layerShell,
        },
        widgets: walk(window),
        render_nodes: renderNodes(window),
    };
}

/** Writes `<outDir>/<namespace-or-title>.json` per toplevel; returns the files written. */
export async function dumpWindows(app: Gtk.Application, outDir: string): Promise<string[]> {
    const taken = new Set<string>();
    const writes: Promise<unknown>[] = [];
    const files: string[] = [];
    for (const window of app.get_windows()) {
        const record = describeWindow(window);
        const stem = uniqueFileStem(
            record.window.namespace ?? record.window.title ?? typeName(window),
            taken
        );
        const file = `${outDir}/${stem}.json`;
        files.push(file);
        writes.push(writeFileAsync(file, JSON.stringify(record)));
    }
    await Promise.all(writes);
    logger.info('styleDump', `wrote ${files.length} window dumps to ${outDir}`);
    return files;
}
