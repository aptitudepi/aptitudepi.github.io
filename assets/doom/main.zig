//! SPDX-License-Identifier: GPL-2-0 or MIT
const std = @import("std");
const vaxis = @import("vaxis");
const zigimg = vaxis.zigimg;
const Key = vaxis.Key;

/// The events we want vaxis to deliver
const Event = union(enum) {
    key_press: vaxis.Key,
    key_release: vaxis.Key,
    winsize: vaxis.Winsize,
    mouse: vaxis.Mouse,
};

/// Game state
const State = struct {
    // For each key in the queue, Doom expects a word. The upper byte
    // contains the pressed-flag, the lower byte the Doom-specific keycode.
    key_queue: [32]u16,
    key_queue_write_idx: u5,
    key_queue_read_idx: u5,
    startup: i64,
    loop: vaxis.Loop(Event),
    exit_flag: std.atomic.Value(bool),
    mouse_enabled: bool = true,
    last_mouse_x: f32 = std.math.floatMax(f32),
    last_mouse_y: f32 = std.math.floatMax(f32),
    mouse_dir: u21 = 0,
    scale: bool = true,
};

// We feed mouse events directly to Doom:
//
//    data1: Bitfield of buttons currently held down.
//           (bit 0 = left; bit 1 = right; bit 2 = middle).
//    data2: X axis mouse movement (turn).
//    data3: Y axis mouse movement (forward/backward).
//    data4: Not used
const evtype_t = enum(c_int) { ev_keydown, ev_keyup, ev_mouse, ev_joystick, ev_quit };
const event_t = extern struct {
    t: evtype_t,
    data1: c_int,
    data2: c_int,
    data3: c_int,
    data4: c_int,
};

// We use global state as the Doom callbacks don't allow for userdata to be passed.
var state: State = undefined;

const doom_rgb_width: usize = 320;
const doom_rgb_height: usize = 200;
const png_row_bytes: usize = 1 + doom_rgb_width;
var png_rows: [doom_rgb_height * png_row_bytes]u8 = undefined;
var palette_rgb: [256 * 3]u8 = @splat(0);
var compress_buf: [384 * 1024]u8 = undefined;
var base64_buf: [512 * 1024]u8 = undefined;
var flate_window: [std.compress.flate.max_window_len]u8 = undefined;
var png_buf: [256 * 1024]u8 = undefined;
var png_len: usize = 0;
var crc_table: [256]u32 = undefined;
var crc_ready: bool = false;
var frame_id: u32 = 0;
var frame_channel: ?std.Io.File = null;
var frame_io: std.Io = undefined;
var frame_out_buf: [360 * 1024]u8 = undefined;

fn sendFrameBytes(bytes: []const u8) void {
    if (frame_channel) |file| {
        file.writeStreamingAll(frame_io, bytes) catch return;
    } else {
        state.loop.tty.writer().writeAll(bytes) catch return;
        state.loop.tty.writer().flush() catch return;
    }
}

fn ensureCrcTable() void {
    if (crc_ready) return;
    var i: usize = 0;
    while (i < 256) : (i += 1) {
        var c: u32 = @intCast(i);
        var k: u8 = 0;
        while (k < 8) : (k += 1) {
            c = if ((c & 1) != 0) 0xEDB88320 ^ (c >> 1) else c >> 1;
        }
        crc_table[i] = c;
    }
    crc_ready = true;
}

fn crc32(data: []const u8) u32 {
    ensureCrcTable();
    var c: u32 = 0xFFFFFFFF;
    for (data) |b| {
        c = crc_table[@intCast((c ^ b) & 0xFF)] ^ (c >> 8);
    }
    return c ^ 0xFFFFFFFF;
}

fn pngPutByte(b: u8) void {
    if (png_len >= png_buf.len) return;
    png_buf[png_len] = b;
    png_len += 1;
}

fn pngWrite(data: []const u8) void {
    if (png_len + data.len > png_buf.len) {
        png_len = png_buf.len;
        return;
    }
    @memcpy(png_buf[png_len..][0..data.len], data);
    png_len += data.len;
}

fn pngPutU32(v: u32) void {
    pngPutByte(@intCast((v >> 24) & 0xFF));
    pngPutByte(@intCast((v >> 16) & 0xFF));
    pngPutByte(@intCast((v >> 8) & 0xFF));
    pngPutByte(@intCast(v & 0xFF));
}

fn pngChunk(kind: *const [4]u8, data: []const u8) void {
    if (png_len + 12 + data.len > png_buf.len) {
        png_len = png_buf.len;
        return;
    }
    pngPutU32(@intCast(data.len));
    const crc_start = png_len;
    pngWrite(kind);
    pngWrite(data);
    if (png_len != png_buf.len) {
        pngPutU32(crc32(png_buf[crc_start..png_len]));
    }
}

fn writeFrame(cols: u16, rows: u16) void {
    var y: usize = 0;
    while (y < doom_rgb_height) : (y += 1) {
        const row_off = y * png_row_bytes;
        png_rows[row_off] = 0; // PNG filter: None
        var x: usize = 0;
        while (x < doom_rgb_width) : (x += 1) {
            const idx = I_VideoBuffer[y * doom_rgb_width + x];
            png_rows[row_off + 1 + x] = idx;
            const pix = DG_ScreenBuffer[(y * 2) * 640 + x * 2];
            palette_rgb[(@as(usize, idx) * 3)] = @intCast((pix >> 16) & 0xFF);
            palette_rgb[(@as(usize, idx) * 3) + 1] = @intCast((pix >> 8) & 0xFF);
            palette_rgb[(@as(usize, idx) * 3) + 2] = @intCast(pix & 0xFF);
        }
    }
    var zout = std.Io.Writer.fixed(&compress_buf);
    var comp = std.compress.flate.Compress.init(&zout, &flate_window, .zlib, .level_3) catch return;
    comp.writer.writeAll(&png_rows) catch return;
    comp.finish() catch return;
    const idat = compress_buf[0..zout.end];

    png_len = 0;
    pngWrite("\x89PNG\r\n\x1a\n");
    const ihdr = [_]u8{ 0, 0, 1, 64, 0, 0, 0, 200, 8, 3, 0, 0, 0 };
    pngChunk("IHDR", &ihdr);
    pngChunk("PLTE", &palette_rgb);
    pngChunk("IDAT", idat);
    pngChunk("IEND", "");
    if (png_len >= png_buf.len) return;

    const b64_len = std.base64.standard.Encoder.calcSize(png_len);
    if (b64_len > base64_buf.len) return;
    _ = std.base64.standard.Encoder.encode(&base64_buf, png_buf[0..png_len]);
    const b64 = base64_buf[0..b64_len];

    frame_id +%= 1;
    const id = if (frame_id == 0) 1 else frame_id;
    var out = std.Io.Writer.fixed(&frame_out_buf);
    out.writeAll("\x1b[?2026h\x1b[?25l\x1b[H\x1b[m") catch return;
    var off: usize = 0;
    const chunk_len: usize = 4096;
    while (off < b64.len) : (off += chunk_len) {
        const end = @min(off + chunk_len, b64.len);
        const more: u8 = if (end < b64.len) 1 else 0;
        if (off == 0) {
            out.print("\x1b_Gf=100,s=320,v=200,i={d},m={d};{s}\x1b\\", .{ id, more, b64[off..end] }) catch return;
        } else {
            out.print("\x1b_Gm={d};{s}\x1b\\", .{ more, b64[off..end] }) catch return;
        }
    }
    const place_cols: u16 = if (state.scale) cols else 0;
    const place_rows: u16 = if (state.scale) rows else 0;
    out.print("\x1b_Ga=p,i={d},r={d},c={d},C=1\x1b\\", .{ id, place_rows, place_cols }) catch return;
    out.writeAll(" ") catch return;
    if (id > 2) {
        out.print("\x1b_Ga=d,d=i,i={d}\x1b\\", .{id - 2}) catch return;
    }
    out.writeAll("\x1b[?2026l") catch return;
    sendFrameBytes(frame_out_buf[0..out.end]);
}

// Called by Doom on startup; not needed in our case
pub export fn DG_Init() callconv(.c) void {}

// Called by doomgeneric to draw a single frame
pub export fn DG_DrawFrame() callconv(.c) void {
    // We need to have a window size before continuing
    const win = state.loop.vaxis.window();
    if (win.screen.width == 0) {
        while (state.loop.tryEvent() catch null) |event| {
            switch (event) {
                .winsize => |ws| state.loop.vaxis.resize(std.heap.c_allocator, state.loop.tty.writer(), ws) catch unreachable,
                else => {},
            }
        }
        return;
    }
    const cols: u16 = if (win.screen.width > 0) win.screen.width else 80;
    const rows: u16 = if (win.screen.height > 0) win.screen.height else 24;
    writeFrame(cols, rows);


    while (state.loop.tryEvent() catch null) |event| {
        switch (event) {
            .key_press, .key_release => |key| {
                if (key.matches('c', .{ .ctrl = true })) {
                    state.exit_flag.store(true, .seq_cst);
                } else if (key.codepoint == 'm' and event == .key_release) {
                    state.mouse_enabled = !state.mouse_enabled;
                    state.last_mouse_x = std.math.floatMax(f32);
                    state.last_mouse_y = std.math.floatMax(f32);
                } else if (key.codepoint == 'u' and event == .key_release) {
                    state.scale = !state.scale;
                } else {
                    enqueueKey(event == .key_press, key);
                }
            },
            .mouse => |mouse| {
                if (state.mouse_enabled) {
                    const mouse_col: f32 = @floatFromInt(mouse.col);
                    const mouse_row: f32 = @floatFromInt(mouse.row);
                    var rel_x: c_int = 0;
                    var rel_y: c_int = 0;
                    if (state.last_mouse_x != std.math.floatMax(f32)) {
                        rel_x = @intFromFloat(mouse_col - state.last_mouse_x);
                    }
                    state.last_mouse_x = mouse_col;
                    if (state.last_mouse_y != std.math.floatMax(f32)) {
                        rel_y = @intFromFloat(mouse_row - state.last_mouse_y);
                    }
                    state.last_mouse_y = mouse_row;

                    var button_state: c_int = 0;
                    if (mouse.button == .left) button_state |= 1;
                    if (mouse.button == .right) button_state |= 2;
                    if (mouse.button == .middle) button_state |= 4;

                    var doom_event: event_t = .{
                        .t = .ev_mouse,
                        .data1 = button_state,
                        // xterm mouse cells are ~8px wide; 6 cell-units keeps a
                        // normal swipe a sane turn without the old pixel-mode blowup.
                        .data2 = accelerateMouse(rel_x * 6, 16),
                        .data3 = -rel_y,
                        .data4 = 0,
                    };

                    D_PostEvent(&doom_event);
                }
            },
            .winsize => |ws| state.loop.vaxis.resize(std.heap.c_allocator, state.loop.tty.writer(), ws) catch unreachable,
        }
    }

}

fn accelerateMouse(delta: c_int, clamp: f32) c_int {
    const dx: f32 = @floatFromInt(delta);
    return @intFromFloat(dx * @min(clamp, 8 * @exp(@abs(dx))));
}

/// Called by Doom when it needs to sleep
pub export fn DG_SleepMs(ms: c_uint) callconv(.c) void {
    const io = std.Io.Threaded.global_single_threaded.io();
    io.sleep(.fromMilliseconds(ms), .awake) catch {};
}

/// Called by Doom to get milliseconds passed since startup
pub export fn DG_GetTicksMs() callconv(.c) u32 {
    const io = std.Io.Threaded.global_single_threaded.io();
    const now = std.Io.Timestamp.now(io, .awake);
    return @intCast(now.toMilliseconds() - state.startup);
}

/// Called by Doom to pull a keypress from the queue. Returns 0 if the queue is empty.
pub export fn DG_GetKey(pressed: [*c]c_int, doom_key: [*c]u8) callconv(.c) c_int {
    if (state.key_queue_read_idx != state.key_queue_write_idx) {
        const key_data = state.key_queue[state.key_queue_read_idx];
        state.key_queue_read_idx +%= 1;
        pressed.* = key_data >> 8;
        doom_key.* = @intCast(key_data & 0xff);
        return 1;
    }
    return 0;
}

/// Called by Doom to set window title. Not used.
pub export fn DG_SetWindowTitle(title: [*c]const u8) callconv(.c) void {
    _ = title;
}

fn translateDoomBufferToRGB() void {
    var rgb_index: usize = 0;
    for (0..doom_frame_buffer_size / 3) |i| {
        const pixel: u32 = DG_ScreenBuffer[i];
        DG_ScreenBuffer_Converted[rgb_index] = @intCast((pixel >> 16) & @as(u32, 0xFF));
        rgb_index += 1;
        DG_ScreenBuffer_Converted[rgb_index] = @intCast((pixel >> 8) & @as(u32, 0xFF));
        rgb_index += 1;
        DG_ScreenBuffer_Converted[rgb_index] = @intCast((pixel >> 0) & @as(u32, 0xFF));
        rgb_index += 1;
    }
}

/// Sets up libvaxis for terminal- and keyboard handling. Finally it
/// enters the Doom game-loop.
pub fn main(init: std.process.Init) !void {
    const io = init.io;
    frame_io = io;
    frame_channel = std.Io.Dir.openFileAbsolute(io, "/dev/hvc1", .{ .mode = .write_only }) catch null;
    defer if (frame_channel) |file| file.close(io);

    // Use the C allocator for speed
    const alloc = std.heap.c_allocator;
    if (init.environ_map.get("TMUX") != null) {
        std.debug.print("Terminal Doom can not run under tmux\n", .{});
        std.process.exit(1);
    }

    var tty_buffer: [1024]u8 = undefined;
    var tty = try vaxis.Tty.init(io, &tty_buffer);
    defer tty.deinit();

    var vx = try vaxis.init(io, alloc, init.environ_map, .{ .kitty_keyboard_flags = .{ .report_events = true } });
    defer vx.deinit(alloc, tty.writer());

    const now = std.Io.Timestamp.now(io, .awake);
    state = .{
        .key_queue = [_]u16{0} ** 32,
        .key_queue_write_idx = 0,
        .key_queue_read_idx = 0,
        .startup = now.toMilliseconds(),
        .exit_flag = std.atomic.Value(bool).init(false),
        .loop = .init(io, &tty, &vx),
    };

    try state.loop.start();
    defer state.loop.stop();

    try vx.enterAltScreen(tty.writer());
    try vx.queryTerminal(tty.writer(), .fromSeconds(1));
    // xterm reports SGR_PIXELS in screen pixels while ttyS0 has zero pixel
    // winsize, so vaxis cannot translate them to cell+offset. Stay on cell
    // coordinates (DECSET 1006) and scale cells in the mouse handler.
    vx.caps.sgr_pixels = false;
    try vx.setMouseMode(tty.writer(), true);

    // Pass args to allow switching wad files, e.g. `terminal-doom -iwad PLUTONIA.WAD`
    const args = init.minimal.args.vector;
    const args_c: [*c][*c]u8 = @ptrCast(@constCast(args));

    // Initialize Doom-generic and enter the game loop
    doomgeneric_Create(@intCast(args.len), args_c);
    while (state.exit_flag.load(.seq_cst) == false) {
        doomgeneric_Tick();
    }
    sendFrameBytes("\x1b_Ga=d\x1b\\");
}

// Doomgeneric provides the screen buffer which we render when `DG_DrawFrame` is called.
pub extern var DG_ScreenBuffer: [*c]u32;
pub extern var I_VideoBuffer: [*]u8;
var DG_ScreenBuffer_Converted: [doom_frame_buffer_size]u8 = undefined;
pub extern fn doomgeneric_Create(argc: c_int, argv: [*c][*c]u8) void;
pub extern fn doomgeneric_Tick() void;
pub extern fn D_PostEvent(ev: *event_t) void;

const doom_width: usize = 640;
const doom_height: usize = 400;
const doom_frame_buffer_size: usize = doom_width * doom_height * 3;

/// Map from codepoints to Doom keys
fn enqueueKey(pressed: bool, key: vaxis.Key) void {
    const doom_key: u8 = switch (key.codepoint) {
        Key.enter => KEY_ENTER,
        Key.escape => KEY_ESCAPE,
        Key.left, 'j' => KEY_LEFTARROW,
        Key.right, 'l' => KEY_RIGHTARROW,
        Key.up, 'w' => KEY_UPARROW,
        Key.down, 'k', 's' => KEY_DOWNARROW,
        Key.left_control, Key.right_control, 'f', 'i' => KEY_FIRE,
        Key.space => KEY_USE,
        Key.left_alt, Key.right_alt => KEY_LALT,
        Key.left_shift, Key.right_shift => KEY_RSHIFT,
        Key.f2 => KEY_F2,
        Key.f3 => KEY_F3,
        Key.f4 => KEY_F4,
        Key.f5 => KEY_F5,
        Key.f6 => KEY_F6,
        Key.f7 => KEY_F7,
        Key.f8 => KEY_F8,
        Key.f9 => KEY_F9,
        Key.f10 => KEY_F10,
        Key.f11 => KEY_F11,
        Key.kp_equal, '=', '+' => KEY_EQUALS,
        '-' => KEY_MINUS,
        'a' => KEY_STRAFE_L,
        'd' => KEY_STRAFE_R,
        else => std.ascii.toLower(@intCast(key.codepoint)),
    };

    const key_data: u16 = (@as(u16, @intCast(@intFromBool(pressed))) << 8) | doom_key;
    state.key_queue[state.key_queue_write_idx] = key_data;
    state.key_queue_write_idx +%= 1;
}

// Doom key definitions
const KEY_RIGHTARROW: u8 = 0xae;
const KEY_LEFTARROW: u8 = 0xac;
const KEY_UPARROW: u8 = 0xad;
const KEY_DOWNARROW: u8 = 0xaf;
const KEY_STRAFE_L: u8 = 0xa0;
const KEY_STRAFE_R: u8 = 0xa1;
const KEY_USE: u8 = 0xa2;
const KEY_FIRE: u8 = 0xa3;
const KEY_ESCAPE: u8 = 27;
const KEY_ENTER: u8 = 13;
const KEY_TAB: u8 = 9;
const KEY_F1: u8 = (0x80 + 0x3b);
const KEY_F2: u8 = (0x80 + 0x3c);
const KEY_F3: u8 = (0x80 + 0x3d);
const KEY_F4: u8 = (0x80 + 0x3e);
const KEY_F5: u8 = (0x80 + 0x3f);
const KEY_F6: u8 = (0x80 + 0x40);
const KEY_F7: u8 = (0x80 + 0x41);
const KEY_F8: u8 = (0x80 + 0x42);
const KEY_F9: u8 = (0x80 + 0x43);
const KEY_F10: u8 = (0x80 + 0x44);
const KEY_F11: u8 = (0x80 + 0x57);
const KEY_F12: u8 = (0x80 + 0x58);
const KEY_BACKSPACE: u8 = 0x7f;
const KEY_PAUSE: u8 = 0xff;
const KEY_EQUALS: u8 = 0x3d;
const KEY_MINUS: u8 = 0x2d;
const KEY_RSHIFT: u8 = (0x80 + 0x36);
const KEY_RCTRL: u8 = (0x80 + 0x1d);
const KEY_RALT: u8 = (0x80 + 0x38);
const KEY_LALT: u8 = KEY_RALT;
const KEY_CAPSLOCK: u8 = (0x80 + 0x3a);
const KEY_NUMLOCK: u8 = (0x80 + 0x45);
const KEY_SCRLCK: u8 = (0x80 + 0x46);
const KEY_PRTSCR: u8 = (0x80 + 0x59);
const KEY_HOME: u8 = (0x80 + 0x47);
const KEY_END: u8 = (0x80 + 0x4f);
const KEY_PGUP: u8 = (0x80 + 0x49);
const KEY_PGDN: u8 = (0x80 + 0x51);
const KEY_INS: u8 = (0x80 + 0x52);
const KEY_DEL: u8 = (0x80 + 0x53);
const KEYP_0: u8 = 0;
const KEYP_1: u8 = KEY_END;
const KEYP_2: u8 = KEY_DOWNARROW;
const KEYP_3: u8 = KEY_PGDN;
const KEYP_4: u8 = KEY_LEFTARROW;
const KEYP_5: u8 = '5';
const KEYP_6: u8 = KEY_RIGHTARROW;
const KEYP_7: u8 = KEY_HOME;
const KEYP_8: u8 = KEY_UPARROW;
const KEYP_9: u8 = KEY_PGUP;
const KEYP_DIVIDE: u8 = '/';
const KEYP_PLUS: u8 = '+';
const KEYP_MINUS: u8 = '-';
const KEYP_MULTIPLY: u8 = '*';
const KEYP_PERIOD: u8 = 0;
const KEYP_EQUALS: u8 = KEY_EQUALS;
const KEYP_ENTER: u8 = KEY_ENTER;
