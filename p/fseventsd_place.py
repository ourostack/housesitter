# lldb script for fseventsd-unstick, which says why. Reads how far fseventsd's clean-up of old events has come, and puts it back to 0
# only when it's stuck. Left alone when this macOS has other code there, or when the clean-up didn't run in WAIT seconds.
# It finds the check by itself: "ldr w8,[xN,#off]; cmn w8,#0x201" (skip when place + 512 overflows 32 bits).
import lldb, os, struct, threading

FULL_TABLE, STUCK = 0x3FFFF, 0xFFFFFE00


def look(t, p):
    err = lldb.SBError()
    text = t.GetModuleAtIndex(0).FindSection('__TEXT').FindSubSection('__text')
    base = text.GetLoadAddress(t)
    data = p.ReadMemory(base, text.GetByteSize(), err)
    if not err.Success():
        return 'could not read it: %s' % err
    w = struct.unpack('<%dI' % (len(data) // 4), data[:len(data) // 4 * 4])
    hits = [i for i in range(1, len(w)) if (w[i] & 0xFFFFFC1F) == 0x3108041F and (w[i - 1] & 0xFFC00000) == 0xB9400000]
    if len(hits) != 1:
        return 'not the code we know (%d matches), left alone' % len(hits)
    load = w[hits[0] - 1]
    table_reg, place_reg, off = (load >> 5) & 31, load & 31, ((load >> 10) & 0xFFF) * 4
    bp = t.BreakpointCreateByAddress(base + hits[0] * 4)
    wait = threading.Timer(float(os.environ.get('WAIT', '20')), p.SendAsyncInterrupt)
    wait.start()
    try:
        p.Continue()
        wait.cancel()
        th = next((x for x in p if x.GetStopReason() == lldb.eStopReasonBreakpoint), None)
        if th is None:
            return 'the clean-up did not run while we looked, left alone'
        f = th.GetFrameAtIndex(0)
        table = f.FindRegister('x%d' % table_reg).GetValueAsUnsigned()
        number = lambda at: p.ReadUnsignedFromMemory(at, 4, err)
        mask, filled, place = number(table + 8), number(table + 0x10), number(table + off)
        said = 'place 0x%x, %d of %d slots in use' % (place, filled, mask + 1)
        if not err.Success() or mask != FULL_TABLE or place != STUCK:
            return said + ', not stuck'
        p.WriteMemory(table + off, struct.pack('<I', 0), err)
        ok = err.Success() and f.FindRegister('x%d' % place_reg).SetValueFromCString('0')
        return said + (', STUCK, put back to 0' if ok else ', STUCK, and putting it back failed: %s' % err)
    finally:
        wait.cancel()
        t.BreakpointDelete(bp.GetID())


def __lldb_init_module(dbg, _):
    dbg.SetAsync(False)
    t = dbg.GetSelectedTarget()
    p = t.GetProcess()
    if not p.IsValid() or p.GetState() != lldb.eStateStopped:
        print('SAID could not attach')
        return
    try:
        said = look(t, p)
    finally:
        gone = p.Detach()
    print('SAID', said if gone.Success() else said + ', and letting go of it failed: %s' % gone)
