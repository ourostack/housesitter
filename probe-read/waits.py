# waits.py <dir>: every wait over 2 s outside the first moment of launch, the test step it began in, the samples taken inside it, and the main thread's stack
import sys,re,os,glob,datetime,subprocess
d=sys.argv[1]; steps=[];st=None
for l in open(d+'/test.log',errors='replace'):
    m=re.search(r'Start Test at (\S+ \S+)',l)
    if m: st=datetime.datetime.strptime(m[1],'%Y-%m-%d %H:%M:%S.%f').replace(tzinfo=datetime.timezone.utc).timestamp()
    m=re.search(r't = +([\d.]+)s +(.*)',l)
    if m and st: steps.append((st+float(m[1]),m[2].strip()))
sam=[]
for f in glob.glob(d+'/samples/*-app.txt'):
    m=re.search(r'Date/Time: +(\S+ \S+) ',open(f,errors='replace').read(4000))
    if m: sam.append((datetime.datetime.strptime(m[1],'%Y-%m-%d %H:%M:%S.%f').replace(tzinfo=datetime.timezone.utc).timestamp(),f))
app=0
for l in open(d+'/beat.log'):
    t,s=l.split(' ',1); t=float(t)
    if s.startswith('APP'): app=t
    if not s.startswith('WAIT') or float(s.split()[1])<=2: continue
    w=float(s.split()[1]); a=t-w
    if a-app<0.2: continue
    before=[x for x in steps if x[0]<=a][-3:]
    print(f'\n== {w} s, began {a-app:.1f} s after the app started, {a:.2f}'); [print(f'   test {x-a:+.2f} s: {y[:110]}') for x,y in before]
    ins=[f for x,f in sam if a<=x<=t]
    print('   samples inside:',len(ins))
    for f in ins: print(subprocess.run(['python3','-I',os.path.dirname(os.path.abspath(__file__))+'/mainstack.py',f],capture_output=True,text=True).stdout[:2600])
