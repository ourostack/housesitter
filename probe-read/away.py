# Per send, from the app's own notes: when it took the message, and the longest time the list was away from its end in the 45 s after, and the furthest.
import sys,re
d=sys.argv[1]; R=[(float(l.split(' ',1)[0]),l.split(' ',1)[1].strip()) for l in open(d+'/apptrace.log') if re.match(r'\d{9,}\.\d+ ',l)]
res=re.findall(r'^PROBE (\d+) ([A-Z]+)',open(d+'/test.log',errors='replace').read(),re.M)
st=[i for i,(t,s) in enumerate(R) if s=='app sent']+[len(R)]
if len(st)-1!=len(res): print('sends',len(st)-1,'results',len(res),'DO NOT MATCH')
worst=0
for n,(a,b) in enumerate(zip(st,st[1:])):
    t0=R[a][0]; took=None; since=None; runs=[]; far=0; last=0; place=None; attake=None
    for t,s in R[a:b]:
        x=t-t0
        if x>45: break
        if s=='app took' and took is None: took=x; attake=place
        m=re.match(r'at (-?[\d.]+) end (-?[\d.]+)',s)
        if not m: continue
        place=float(m[2])-float(m[1]); last=x
        if place>2:
            far=max(far,place)
            if since is None: since=x
        elif since is not None: runs.append((x-since,since)); since=None
    if since is not None: runs.append((99,since))   # never came back
    w=max(runs,default=(0,0)); worst=max(worst,w[0])
    print(n+1,res[n][1] if n<len(res) else '?','app took',took and round(took,3),'from its end then',attake and round(attake,1),'longest away %.2f s from %.2f s'%w,'furthest %.0f'%far)
print('longest',round(worst,2),'over 0.5 s:',end=' '); print('see above')
