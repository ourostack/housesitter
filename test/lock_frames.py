"""Synthetic lock widgets, never recordings or evidence of a real unlock."""
import functools
import math


FONT = {
    " ": ["00000"] * 7,
    "A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
    "D": ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
    "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
    "I": ["111", "010", "010", "010", "010", "010", "111"],
    "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
    "T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
    "a": ["00000", "00000", "01110", "00001", "01111", "10001", "01111"],
    "c": ["00000", "00000", "01111", "10000", "10000", "10000", "01111"],
    "d": ["00001", "00001", "01111", "10001", "10001", "10001", "01111"],
    "e": ["00000", "00000", "01110", "10001", "11111", "10000", "01111"],
    "h": ["10000", "10000", "10110", "11001", "10001", "10001", "10001"],
    "n": ["00000", "00000", "11110", "10001", "10001", "10001", "10001"],
    "o": ["00000", "00000", "01110", "10001", "10001", "10001", "01110"],
    "r": ["00000", "00000", "10111", "11000", "10000", "10000", "10000"],
    "s": ["00000", "00000", "01111", "10000", "01110", "00001", "11110"],
    "t": ["01000", "01000", "11110", "01000", "01000", "01001", "00110"],
    "u": ["00000", "00000", "10001", "10001", "10001", "10011", "01101"],
    "w": ["00000", "00000", "10001", "10001", "10101", "10101", "01010"],
}


W, H = 1000, 600


@functools.lru_cache(maxsize=None)
def backdrop(wallpaper):
    """A wallpaper's pixels. Drawing one takes most of a picture's time, so each is drawn once (#2119)."""
    y = bytearray(W * H)
    for row in range(H):
        for col in range(W):
            # Two unrelated, textured wallpapers. Their absolute luminances differ too.
            v = 65 + 50 * math.sin(col * 2.1) * math.cos(row * 1.7) if wallpaper == "grass" else (65 + 25 * math.sin(col / 55) + 15 * math.cos(row / 19)) if wallpaper == 0 else (
                175 + 30 * math.sin((col + row) / 37) + 12 * math.cos(col / 9))
            y[row * W + col] = int(v)
    return bytes(y)


def picture(wallpaper=0, dx=0, dy=0, field=True, hint=True, hint_dy=0, desktop=False, scale=1, placeholder=True, field_width=140,
            hint_text="Touch ID or Enter Password", name=True, who="Aunt Pat", bar=None, bar_dx=0, bar_luma=240, other=None):
    """`bar` is the user menu's name in a desktop's menu bar, and `other` the other person in that menu, open."""
    w, h = W, H
    y = bytearray(backdrop(wallpaper))

    def rect(x0, y0, x1, y1, value):
        for row in range(y0, y1):
            y[row * w + x0:row * w + x1] = bytes([value]) * (x1 - x0)

    def text(words, cx, top, luma=240):
        width = sum(len(FONT[c][0]) + 1 for c in words) - 1
        x = cx - width // 2
        for c in words:
            for row, bits in enumerate(FONT[c]):
                for col, bit in enumerate(bits):
                    if bit == "1":
                        y[(top + row) * w + x + col] = luma
            x += len(FONT[c][0]) + 1

    if field:
        left, right = 500 - field_width // 2 + dx, 500 + field_width // 2 + dx
        # As macOS 27 draws it (2026-12-23): a flat, translucent slab with a dim placeholder at its left.
        rect(left, 510 + dy, right, 536 + dy, 75)
        if placeholder:
            text("Enter Password", 480 + dx, 519 + dy, 130)
    if name:
        text(who, 500 + dx, 494 + dy)
    if hint:
        text(hint_text, 500 + dx, 546 + dy + hint_dy)
    if desktop:
        for row in range(2, 38, 2):
            for col in range(0, 350, 4):
                y[row * w + col] = 250 if col % 8 else 0
    if bar:
        text(bar, 850 + bar_dx, 14, bar_luma)
    if other:
        rect(780 + bar_dx, 44, 930 + bar_dx, 90, 205)
        text(other, 850 + bar_dx, 62, 30)
    if scale == 1:
        return bytes(y), w, h
    out = bytearray()
    for row in range(h):
        line = bytes(v for v in y[row * w:(row + 1) * w] for _ in range(scale))
        out.extend(line * scale)
    return bytes(out), w * scale, h * scale


def hdmi_picture(width, height, dx=0, dy=0, **changes):
    raw, w, h = picture(**changes)
    xs = [int(x * w / width) for x in range(width)]
    scaled = bytes(raw[int(y * h / height) * w + x] for y in range(height) for x in xs)
    if not dx and not dy:
        return scaled, width, height
    shifted = bytearray([80]) * (width * height)
    x0, x1 = max(0, dx), min(width, width + dx)
    for row in range(max(0, dy), min(height, height + dy)):
        start = (row - dy) * width + x0 - dx
        shifted[row * width + x0:row * width + x1] = scaled[start:start + x1 - x0]
    return bytes(shifted), width, height


def old_lesson(W, frames, why, kind="lock"):
    """A password lesson as sitters before 0.3.32 kept it, the steady bright pixels. KVMs still hold these, so they are still read."""
    refs = W.lessons() + [{"points": W.prompt_points(frames), "frames": len(frames), "why": why, "kind": kind}]
    W.save("prompt_refs.json", refs)
    return len(refs)
