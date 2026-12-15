import json, re, statistics, subprocess, sys, time, hashlib, os
from collections import defaultdict
old,new,*modes=sys.argv[1:]
if not modes:modes=['encode-catalog-series','encode-catalog-series']
n=100_000
def mix(x):
 x=((x^(x>>16))*0x7feb352d)&0xffffffff
 x=((x^(x>>15))*0x846ca68b)&0xffffffff
 return x^(x>>16)
def record(case,i):
 h=mix(i)
 if case in ('clean','exceptions','noise'):
  v=10+3*i+i*(i-1) if case=='clean' or case=='exceptions' and h%17 else h
 else:
  suffix=f' / build {h:08x} / verified ✅'
  v=f'company/infra/production/region/ap-southeast-1/record-{i:06x} / verified ✅'
  if case=='text-noise' or h%17==0:v=f'🚲 event {h:08x} {mix(h):08x}'
  if case=='mixed':return {'id':i,'value':10+3*i+i*(i-1) if h%17 else h,'event':v+suffix}
 return {'id':i,'value':v}
env=dict(os.environ,GOMAXPROCS='2')
def cmd(binary,args,stdin):
 started=time.perf_counter_ns()
 r=subprocess.run([binary,args],input=stdin,check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE,env=env)
 return r.stdout,(time.perf_counter_ns()-started)/1e6
for case in ('clean','exceptions','noise','text','text-noise','mixed'):
 rows=[record(case,i) for i in range(n)]
 m={'collection':'Stress','idField':'id','records':rows}
 payload=json.dumps([m],separators=(',',':'),ensure_ascii=False).encode()
 stats=defaultdict(list)
 for attempt in range(3):
  for name,binary,mode in ([('old',old,modes[0]),('new',new,modes[1])] if attempt%2==0 else [('new',new,modes[1]),('old',old,modes[0])]):
   vdon,enc=cmd(binary,mode,payload)
   decoded,dec=cmd(binary,'decode-catalog',vdon)
   normalized=[{{'Collection':'collection','IDField':'idField','Records':'records'}.get(k,k):v for k,v in root.items()} for root in json.loads(decoded)]
   assert normalized==[m], (case,name)
   stats[name].append((len(vdon),len(re.findall(rb'(?m)^  @series\(',vdon)),len(re.findall(rb'(?m)^  @text\(',vdon)),enc,dec,hashlib.sha256(vdon).hexdigest()))
 assert all(len({x[-1] for x in trials})==1 for trials in stats.values())
 print(json.dumps({'dataset':case,'rows':n,'jsonBytes':len(payload),'verified':True,**{name:{'bytes':trials[0][0],'series':trials[0][1],'text':trials[0][2],'encodeMs':round(statistics.median(x[3] for x in trials),2),'decodeMs':round(statistics.median(x[4] for x in trials),2),'sha256':trials[0][-1]} for name,trials in stats.items()}}),flush=True)
