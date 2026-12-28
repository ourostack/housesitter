ObjC.import("CoreGraphics"); ObjC.import("ApplicationServices"); ObjC.bindFunction("_AXUIElementGetWindow", ["int", ["id", "uint32*"]]);
const get = (el, k) => { const v = Ref(); return $.AXUIElementCopyAttributeValue(el, $(k), v) === 0 ? ObjC.castRefToObject(v[0]) : null; };
const list = (el, k) => { const a = get(el, k), out = []; for (let i = 0; a && i < a.count; i++) out.push(a.objectAtIndex(i)); return out; };
const texts = (el, depth) => [...(ObjC.unwrap(get(el, "AXRole")) === "AXStaticText" ? [ObjC.unwrap(get(el, "AXValue"))] : []), ...(depth < 8 ? list(el, "AXChildren").flatMap((c) => texts(c, depth + 1)) : [])];
const cg = (which) => ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(which, 0))), shown = cg(17), all = cg(0);
const pids = {}; for (const w of shown) (pids[w.kCGWindowOwnerName] ||= new Set()).add(w.kCGWindowOwnerPID);
const middle = (w) => [w.kCGWindowBounds.X + w.kCGWindowBounds.Width / 2, w.kCGWindowBounds.Y + w.kCGWindowBounds.Height / 2];
const idOf = (el) => {
  const n = Ref(), id = $._AXUIElementGetWindow(el, n) === 0 ? n[0] : 0, w = all.find((x) => x.kCGWindowNumber === id);
  if (!w || shown.some((x) => x.kCGWindowNumber === id)) return id;
  const same = shown.filter((x) => x.kCGWindowOwnerPID === w.kCGWindowOwnerPID && middle(x).every((c, i) => Math.abs(c - middle(w)[i]) < 2));
  return same.length === 1 ? same[0].kCGWindowNumber : 0;
};
function run() {
  const ps = Application.currentApplication(); ps.includeStandardAdditions = true;
  const cgs = all.filter((w) => w.kCGWindowOwnerName === "SecurityAgent").map((w) => ({ n: w.kCGWindowNumber, p: w.kCGWindowOwnerPID, b: w.kCGWindowBounds, on: w.kCGWindowIsOnscreen, l: w.kCGWindowLayer, a: w.kCGWindowAlpha }));
  const agents = [...new Set(cgs.map((c) => c.p))];
  const code = (el, k) => { const v = Ref(); return $.AXUIElementCopyAttributeValue(el, $(k), v); };
  const ax = agents.map((p) => { const app = $.AXUIElementCreateApplication(p); return { p, err: code(app, "AXWindows"), role: code(app, "AXRole"), focused: code(app, "AXFocusedWindow"), kids: list(app, "AXChildren").map((c) => ObjC.unwrap(get(c, "AXRole"))), wins: list(app, "AXWindows").map((w) => { const n = Ref(); return { e: $._AXUIElementGetWindow(w, n), n: n[0], id: idOf(w), t: texts(w, 0) }; }) }; });
  return JSON.stringify({ cgs, shown: shown.filter((w) => w.kCGWindowOwnerName === "SecurityAgent").map((w) => w.kCGWindowNumber), ax, ps: ps.doShellScript("/bin/ps -axo pid=,etime=,comm= | /usr/bin/grep SecurityAgent") });
}
