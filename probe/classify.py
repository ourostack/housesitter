"""Run the sitter's own picture check on saved pictures. Nothing here re-implements it."""
import importlib.util, json, os, subprocess, sys
s = importlib.util.spec_from_file_location("sitter", os.path.join(os.path.dirname(__file__), "..", "device", "sitter.py"))
W = importlib.util.module_from_spec(s); s.loader.exec_module(W)
for p in sys.argv[1:]:
    if p.endswith(".png"):
        jpg = subprocess.run(["ffmpeg", "-loglevel", "error", "-i", p, "-pix_fmt", "yuvj420p", "-q:v", "2", "-f", "image2pipe", "-c:v", "mjpeg", "-"], capture_output=True, check=True).stdout
    else:
        jpg = open(p, "rb").read()
    for route, pic in (("full", jpg), ("shrunk to 1280", W.shrink_jpeg(jpg, 1280))):
        g = W.frame_grid(pic)
        c, d = g[:W.FRAME_CELLS], g[W.FRAME_CELLS:]
        m = sum(c) / len(c)
        print(json.dumps({"picture": os.path.basename(p), "route": route, "size": W.jpeg_size(pic), "mean": round(m, 2), "spread": round((sum((x - m) ** 2 for x in c) / len(c)) ** .5, 2),
                          "flat": W.grid_flat(c), "detail": bool(d), "types": W.picture_refusal("live", c, d, "it") is None}))
