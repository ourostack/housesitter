# Traced sends: looks by kind, and every line of the first second for sends away over 0.3 s (the first two only)
import sys,re
R=[(float(l.split(' ',1)[0]),l.split(' ',1)[1].strip()) for l in open(sys.argv[1]+'/listtrace.log') if re.match(r'\d{9,}\.\d+ ',l)]
st=[i for i,(t,s) in enumerate(R) if s=='sent id']+[len(R)]; shown=0; tot={}
for n,(a,b) in enumerate(zip(st,st[1:]),1):
    t0=R[a][0]; k={}; since=None; w=0
    for t,s in R[a:b]:
        x=t-t0
        if x>10: break
        if s.startswith('look '): q=s.split()[1]; k[q]=k.get(q,0)+1; tot[q]=tot.get(q,0)+1
        if s.startswith('geo'):
            if 'nowAtEnd=0' in s: since=x if since is None else since
            elif since is not None: w=max(w,x-since); since=None
    if k.get('again') or w>0.3: print(n,'away %.2f s'%w,k)
    if w>0.3 and shown<2:
        shown+=1
        for t,s in R[a:b]:
            if t-t0<0.75: print('      %.3f %s'%(t-t0,s))
print('looks in all',tot)
