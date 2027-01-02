# lldb script for a throwaway CI Mac. Reads, or with FSEV_SET sets, the cleaner's place counter in fseventsd.
# It finds the check itself: "ldr w8,[xN,#off]; cmn w8,#0x201" (skip when counter + 512 overflows 32 bits).
import lldb, os, struct
def __lldb_init_module(dbg, _):
    dbg.SetAsync(False)
    t = dbg.GetSelectedTarget(); p = t.GetProcess(); err = lldb.SBError()
    m = t.module[t.GetExecutable().basename] if t.GetExecutable().basename else t.GetModuleAtIndex(0)
    s = m.FindSection('__TEXT').FindSubSection('__text')
    base = s.GetLoadAddress(t); data = p.ReadMemory(base, s.GetByteSize(), err)
    if not err.Success(): print('PROOF read failed', err); return
    w = struct.unpack('<%dI' % (len(data)//4), data[:len(data)//4*4])
    hits = [i for i in range(1, len(w)) if (w[i] & 0xFFFFFC1F) == 0x3108041F and (w[i-1] & 0xFFC00000) == 0xB9400000]
    print('PROOF triple', m.GetTriple(), 'check found at', [hex(i*4 + base) for i in hits])
    if len(hits) != 1: return
    i = hits[0]; reg = (w[i-1] >> 5) & 31; off = ((w[i-1] >> 10) & 0xFFF) * 4; rt = w[i-1] & 31
    bp = t.BreakpointCreateByAddress(base + i*4)
    p.Continue()
    th = next((x for x in p if x.GetStopReason() == lldb.eStopReasonBreakpoint), None)
    if th is None: print('PROOF never reached the cleaner'); return
    f = th.GetFrameAtIndex(0); tab = f.FindRegister('x%d' % reg).GetValueAsUnsigned()
    mask = p.ReadUnsignedFromMemory(tab + 8, 4, err); filled = p.ReadUnsignedFromMemory(tab + 0x10, 4, err)
    cur = p.ReadUnsignedFromMemory(tab + off, 4, err)
    print('PROOF counter=%d (0x%x) table_mask=0x%x filled=%d' % (cur, cur, mask, filled))
    v = os.environ.get('FSEV_SET')
    if v:
        v = int(v, 0); p.WriteMemory(tab + off, struct.pack('<I', v), err)
        ok = f.FindRegister('x%d' % rt).SetValueFromCString(str(v))
        print('PROOF counter set to 0x%x' % v, err.Success(), ok)
    t.BreakpointDelete(bp.GetID()); p.Detach()
