"""The picture as a Comet's own sitter makes it: its shrink_yuv420 (every n-th pixel) and its ffmpeg command. Usage: comet.py <in.jpg> <width> <out.jpg>"""
import os, re, subprocess, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "device"))
import sitter
src, width, out = sys.argv[1], int(sys.argv[2]), sys.argv[3]
w, h = sitter.jpeg_size(open(src, "rb").read())
raw = subprocess.run(["ffmpeg", "-loglevel", "error", "-i", src, "-pix_fmt", "yuv420p", "-f", "rawvideo", "-"], capture_output=True, check=True).stdout
yuv, nw, nh = sitter.shrink_yuv420(raw, w, h, width)
jpg = subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", "%dx%d" % (nw, nh), "-i", "-", "-frames:v", "1", "-c:v", "mjpeg", "-strict", "-1", "-q:v", "5", "-f", "image2pipe", "-"], input=yuv, capture_output=True, check=True).stdout
open(out, "wb").write(jpg)
print(src, nw, nh, len(jpg), "base64", len(jpg) * 4 // 3)
