import sys
import re,glob,collections
uniq=collections.defaultdict(list)
for l in open(sys.argv[1]):
    t,d=l.rstrip('\n').split('|',1)
    m=re.search(r'USING btree \((.*?)\)(?: WHERE (.*))?$',d)
    cols=m.group(1) if m else d
    uniq[t].append((tuple(x.strip() for x in cols.split(',')),m.group(2) if m else None))
for f in glob.glob('src/**/*.ts',recursive=True):
    s=open(f).read()
    for m in re.finditer(r'ON CONFLICT\s*(\((?:[^()]|\([^()]*\))*\))?',s,re.I):
        start=s.rfind('INSERT INTO',0,m.start())
        tm=re.match(r'INSERT INTO\s+([\w${}.]+)',s[start:])
        tbl=tm.group(1) if tm else '?'
        tgt=m.group(1)
        line=s.count('\n',0,m.start())+1
        if not tgt: print('NOTARGET',f,line,tbl);continue
        cols=tuple(x.strip() for x in tgt[1:-1].split(','))
        ok=any(set(u)==set(cols) for u,_ in uniq.get(tbl,[]))
        if not ok: print('NOMATCH',f,line,tbl,cols,uniq.get(tbl))
