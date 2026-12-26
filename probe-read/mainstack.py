# The heaviest path of the main thread in a sample
import sys,re
for f in sys.argv[1:]:
    L=open(f,errors='replace').read().split('\n'); i=next((k for k,l in enumerate(L) if 'com.apple.main-thread' in l),None) or next((k for k,l in enumerate(L) if re.match(r'    \d+ Thread_',l)),None)
    if i is None: print('###',f.split('/')[-1],'no threads',L[-3:]); continue
    tot=int(re.search(r'\d+',L[i])[0]); path=[];depth=-1
    j=i+1
    while j<len(L) and not re.match(r'    \d+ Thread_',L[j]) and L[j].strip():
        m=re.match(r'^([ +!:|]*)(\d+) (.*)',L[j]); j+=1
        if not m: continue
        d=len(m[1])
        if path and d<=path[-1][0]: break
        path.append((d,int(m[2]),re.sub(r'  \[0x.*','',m[3])))
    print('###',f.split('/')[-1],'main thread',tot,'samples'); 
    for d,n,s in path[-14:]: print('  ',n,s[:150])
