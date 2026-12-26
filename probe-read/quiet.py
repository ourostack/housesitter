import sys,re,bisect
for d in sys.argv[1:]:
    L=[(int(l.split()[0]),float(l.split()[2])) for l in open(d+'/load.log')]
    P={};phase='start';hist=[];launch=1;big=[];q={};app=None;rnd=0;starts=[]
    rows=[(float(l.split(' ',1)[0]),l.split(' ',1)[1].strip()) for l in open(d+'/beat.log')]
    marks=[(t,s) for t,s in rows if re.match(r'TEST|QUIET|READING|ROUND|APP',s)]
    for t,s in marks:
        if s.startswith('QUIET'): starts.append(t)
    qs=[]
    for i,(t,s) in enumerate(marks):
        if s.startswith('QUIET'):
            e=marks[i+1][0]; ld=[v for x,v in L if t<=x<=e]; qs.append((s[6:],t,e,ld))
    out={}
    for name,a,b,ld in qs:
        o=out.setdefault(name,[0,0,0,[],0]); o[0]+=1; o[3]+=ld
        for t,s in rows:
            if s.startswith('WAIT'):
                w=float(s.split()[1]); st=t-w
                if a<=st<b: o[1]=max(o[1],w); o[2]+=1
                elif st<a<t: o[4]=max(o[4],round(t-a,2))
    print('##',d.split('/')[-1])
    for n,o in out.items(): print(f'  quiet {n}: {o[0]} spells, waits begun inside {o[2]}, longest {o[1]} s, tail from before {o[4]} s; load {min(o[3])}-{max(o[3])}, median {sorted(o[3])[len(o[3])//2]}')
    print('  waits over 2 s:')
    for t,s in rows:
        if s.startswith('WAIT') and float(s.split()[1])>2:
            w=float(s.split()[1]); st=t-w; m=[(x,y) for x,y in marks if x<=st][-1]; ap=[x for x,y in marks if y.startswith('APP') and x<=st]; r=[y for x,y in marks if y.startswith('ROUND') and x<=st][-1]
            ld=[v for x,v in L if x<=st+5][-1]
            print(f'   {w} s, {r.split(" load")[0]}, began {st-m[0]:.1f} s after "{m[1][:42]}", {st-ap[-1]:.1f} s after the app started, load {ld}' if ap else (w,m))
