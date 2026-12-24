// Stand-in for logind on a flow's private system bus. It hands out inhibitors and announces sleep when
// the flow writes `true` or `false` to <dir>/sleep; <dir>/login1.log records both, in milliseconds.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

const [dir] = ARGV;
const XML = `<node><interface name="org.freedesktop.login1.Manager">
<method name="Inhibit">
  <arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="s" direction="in"/>
  <arg type="s" direction="in"/><arg type="h" direction="out"/>
</method>
<method name="Suspend"><arg type="b" direction="in"/></method>
<signal name="PrepareForSleep"><arg type="b"/></signal>
</interface></node>`;

const logFile = Gio.File.new_for_path(`${dir}/login1.log`);
function log(line) {
    const stream = logFile.append_to(Gio.FileCreateFlags.NONE, null);
    const now = Math.round(GLib.get_real_time() / 1000);
    stream.write_all(new TextEncoder().encode(`${now} ${line}\n`), null);
    stream.close(null);
}

const manager = Gio.DBusExportedObject.wrapJSObject(XML, {
    // The caller gets the write end of a pipe; `cat` ends, and the inhibitor with it, once it closes.
    InhibitAsync([_what, _who, why, mode], invocation) {
        const {STDIN_PIPE, STDOUT_SILENCE} = Gio.SubprocessFlags;
        const holder = Gio.Subprocess.new(['cat'], STDIN_PIPE | STDOUT_SILENCE);
        const pipe = holder.get_stdin_pipe();
        const descriptors = new Gio.UnixFDList();
        const index = descriptors.append(pipe.get_fd());
        invocation.return_value_with_unix_fd_list(new GLib.Variant('(h)', [index]), descriptors);
        pipe.close(null);
        // Our copy of the descriptor would keep the pipe open; collecting the list closes it.
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            System.gc();
            return GLib.SOURCE_REMOVE;
        });
        log(`inhibit "${why}" ${mode}`);
        holder.wait_async(null, () => log(`released "${why}"`));
    },
    Suspend() {
        log('suspend requested');
    },
});

const bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, null);
manager.export(bus, '/org/freedesktop/login1');
Gio.bus_own_name_on_connection(
    bus,
    'org.freedesktop.login1',
    Gio.BusNameOwnerFlags.NONE,
    () => log('ready'),
    null
);

let announced = '';
GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
    const path = `${dir}/sleep`;
    if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
        const wanted = new TextDecoder().decode(GLib.file_get_contents(path)[1]).trim();
        if (wanted && wanted !== announced) {
            announced = wanted;
            manager.emit_signal('PrepareForSleep', new GLib.Variant('(b)', [wanted === 'true']));
            log(`sleep ${wanted}`);
        }
    }
    return GLib.SOURCE_CONTINUE;
});
new GLib.MainLoop(null, false).run();
