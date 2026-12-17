"""A held wlr-virtual-pointer client on the private Wayland seat (stdlib only).

`wlrctl pointer` creates a virtual pointer per invocation and destroys it on
exit, so the seat never keeps pointer capability long enough for GTK to bind
`wl_pointer` and deliver a click. This client keeps one `zwlr_virtual_pointer_v1`
alive for the whole session and drives it with absolute motion, so a click lands
exactly where asked.
"""
from pathlib import Path
import socket
import struct
import time

BTN_LEFT, BTN_RIGHT, BTN_MIDDLE = 0x110, 0x111, 0x112
BUTTONS = {"left": BTN_LEFT, "right": BTN_RIGHT, "middle": BTN_MIDDLE}
AXIS_VERTICAL, AXIS_HORIZONTAL = 0, 1

DISPLAY_ID = 1
# wl_display / wl_registry / wl_callback opcodes.
DISPLAY_SYNC, DISPLAY_GET_REGISTRY = 0, 1
REGISTRY_BIND = 0
EVENT_DISPLAY_ERROR, EVENT_REGISTRY_GLOBAL, EVENT_CALLBACK_DONE = 0, 0, 0
# zwlr_virtual_pointer_manager_v1 / zwlr_virtual_pointer_v1 requests.
MANAGER_CREATE_POINTER = 0
POINTER_MOTION_ABSOLUTE, POINTER_BUTTON, POINTER_AXIS, POINTER_FRAME = 1, 2, 3, 4


def pad4(size):
    return (size + 3) & ~3


def encode_string(value):
    data = value.encode() + b"\0"
    return struct.pack("=I", len(data)) + data + b"\0" * (pad4(len(data)) - len(data))


def decode_string(data, offset):
    (length,) = struct.unpack_from("=I", data, offset)
    text = data[offset + 4:offset + 4 + max(length - 1, 0)].decode()
    return text, offset + 4 + pad4(length)


def fixed(value):
    """wl_fixed_t: signed 24.8."""
    return int(round(value * 256))


def message(object_id, opcode, payload=b""):
    size = 8 + len(payload)
    if size % 4 or size > 0xFFFF:
        raise ValueError(f"invalid wayland message size {size}")
    return struct.pack("=II", object_id, (size << 16) | opcode) + payload


def parse_messages(buffer):
    """Split complete messages off `buffer`: ([(object_id, opcode, payload)], remainder)."""
    messages, offset = [], 0
    while len(buffer) - offset >= 8:
        object_id, word = struct.unpack_from("=II", buffer, offset)
        size = word >> 16
        if size < 8:
            raise ValueError(f"malformed wayland message (size {size})")
        if len(buffer) - offset < size:
            break
        messages.append((object_id, word & 0xFFFF, bytes(buffer[offset + 8:offset + size])))
        offset += size
    return messages, bytes(buffer[offset:])


def motion_absolute(pointer_id, time_ms, x, y, x_extent, y_extent):
    """Absolute position as integers within an extent; callers round logical pixels."""
    return message(pointer_id, POINTER_MOTION_ABSOLUTE,
                   struct.pack("=IIIII", time_ms & 0xFFFFFFFF, x, y, x_extent, y_extent))


def button(pointer_id, time_ms, code, pressed):
    return message(pointer_id, POINTER_BUTTON, struct.pack("=III", time_ms & 0xFFFFFFFF, code, 1 if pressed else 0))


def axis(pointer_id, time_ms, which, value):
    return message(pointer_id, POINTER_AXIS, struct.pack("=IIi", time_ms & 0xFFFFFFFF, which, fixed(value)))


def frame(pointer_id):
    return message(pointer_id, POINTER_FRAME)


def bind_request(registry_id, name, interface, version, new_id):
    payload = struct.pack("=I", name) + encode_string(interface) + struct.pack("=II", version, new_id)
    return message(registry_id, REGISTRY_BIND, payload)


def absolute_position(x, y, width, height):
    """Logical-pixel target -> (x, y, x_extent, y_extent) in 1/256-pixel units.

    zwlr_virtual_pointer maps x/x_extent onto the layout, so a finer extent keeps
    fractional-scale logical sizes (853.33 px) precise instead of rounding to a pixel.
    """
    unit = 256
    return round(x * unit), round(y * unit), max(1, round(width * unit)), max(1, round(height * unit))


class VirtualPointer:
    """One live virtual pointer on the seat of `$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY`."""

    def __init__(self, runtime, display, extent):
        self.extent = extent
        self.next_id = 2
        self.buffer = b""
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(5)
        self.sock.connect(str(Path(runtime) / display))
        try:
            self.pointer_id = self.handshake()
        except BaseException:
            self.close()
            raise

    def allocate(self):
        self.next_id += 1
        return self.next_id - 1

    def send(self, *chunks):
        self.sock.sendall(b"".join(chunks))

    def receive(self):
        data = self.sock.recv(65536)
        if not data:
            raise ConnectionError("wayland compositor closed the virtual pointer connection")
        messages, self.buffer = parse_messages(self.buffer + data)
        for object_id, opcode, payload in messages:
            if object_id == DISPLAY_ID and opcode == EVENT_DISPLAY_ERROR:
                target, code = struct.unpack_from("=II", payload)
                raise RuntimeError(f"wayland protocol error on object {target} code {code}: {decode_string(payload, 8)[0]}")
        return messages

    def roundtrip(self):
        callback = self.allocate()
        self.send(message(DISPLAY_ID, DISPLAY_SYNC, struct.pack("=I", callback)))
        collected = []
        while True:
            for object_id, opcode, payload in self.receive():
                if object_id == callback and opcode == EVENT_CALLBACK_DONE:
                    return collected
                collected.append((object_id, opcode, payload))

    def handshake(self):
        registry = self.allocate()
        self.send(message(DISPLAY_ID, DISPLAY_GET_REGISTRY, struct.pack("=I", registry)))
        globals_ = {}
        for object_id, opcode, payload in self.roundtrip():
            if object_id == registry and opcode == EVENT_REGISTRY_GLOBAL:
                (name,) = struct.unpack_from("=I", payload)
                interface, offset = decode_string(payload, 4)
                (version,) = struct.unpack_from("=I", payload, offset)
                globals_.setdefault(interface, (name, version))
        for needed in ("wl_seat", "zwlr_virtual_pointer_manager_v1"):
            if needed not in globals_:
                raise RuntimeError(f"compositor does not offer {needed}")
        seat, manager, pointer = self.allocate(), self.allocate(), self.allocate()
        self.send(bind_request(registry, globals_["wl_seat"][0], "wl_seat", 1, seat),
                  bind_request(registry, globals_["zwlr_virtual_pointer_manager_v1"][0],
                               "zwlr_virtual_pointer_manager_v1", 1, manager),
                  message(manager, MANAGER_CREATE_POINTER, struct.pack("=II", seat, pointer)))
        self.roundtrip()
        return pointer

    def now(self):
        return int(time.monotonic() * 1000)

    def move(self, x, y):
        ax, ay, ex, ey = absolute_position(x, y, *self.extent)
        self.send(motion_absolute(self.pointer_id, self.now(), ax, ay, ex, ey), frame(self.pointer_id))
        self.roundtrip()

    def press(self, which="left", hold=0.05):
        """Press and release at the current position."""
        code = BUTTONS[which]
        self.send(button(self.pointer_id, self.now(), code, True), frame(self.pointer_id))
        self.roundtrip()
        time.sleep(hold)
        self.send(button(self.pointer_id, self.now(), code, False), frame(self.pointer_id))
        self.roundtrip()

    def click(self, x, y, which="left", hold=0.05):
        self.move(x, y)
        self.press(which, hold)

    def scroll(self, vertical=0.0, horizontal=0.0):
        """Axis motion at the current position."""
        if vertical:
            self.send(axis(self.pointer_id, self.now(), AXIS_VERTICAL, vertical))
        if horizontal:
            self.send(axis(self.pointer_id, self.now(), AXIS_HORIZONTAL, horizontal))
        self.send(frame(self.pointer_id))
        self.roundtrip()

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass
