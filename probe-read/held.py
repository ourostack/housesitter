# Per send: a hold, the list then at the old end, the time the app took it, the asks held, and the result. Counts only sends with both.
import sys,re,bisect
d=sys.argv[1]
def rows(f): return [(float(l.split(' ',1)[0]),l.split(' ',1)[1].strip()) for l in open(f,errors='replace') if re.match(r'\d{9,}\.\d+ ',l)]
R=rows(d+'/listtrace.log'); A=[t for t,s in rows(d+'/apptrace.log') if s=='app took']
res=re.findall(r'^PROBE (\d+) ([A-Z]+)',open(d+'/test.log',errors='replace').read(),re.M)
st=[i for i,(t,s) in enumerate(R) if s=='sent id']+[len(R)]
print('sends traced',len(st)-1,'results',len(res), '' if len(st)-1==len(res) else 'DO NOT MATCH: tie by hand')
tot={}
for n,(a,b) in enumerate(zip(st,st[1:])):
    t0=R[a][0]; hs=he=None;at=False;held=0;asks=0
    for t,s in R[a:b]:
        x=t-t0
        if x>10: break
        if s.startswith('hold starts'): hs=x
        elif s=='held': held+=1
        elif s.startswith('hold ends'): he=x; old=float(s.split()[-1])
        elif s.startswith('look again'): asks+=1
        m=re.match(r'geo top \S+?>([\d.]+)',s)
        if he is not None and x-he<0.6 and m and abs(float(m[1])-old)<2: at=True
    k=next((t-t0 for t in A if 0<=t-t0<10),None); r=res[n][1] if n<len(res) else '?'
    c=hs is not None and he is not None and at
    if c: tot[r]=tot.get(r,0)+1
    f=lambda v:'-' if v is None else f'{v:.3f}'
    print(n+1,r,'COUNTS' if c else 'no','hold',f(hs),'app took',f(k),'released',f(he),'old end' if at else '-','held asks',held,'again',asks)
print('counted',sum(tot.values()),tot)
