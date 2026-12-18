import re,glob
for f in glob.glob('src/**/*.ts',recursive=True):
    s=open(f).read()
    for m in re.finditer(r'(["`])\s*(SELECT[^"`]*?FROM\s+(\w+)[^"`]*?)\1',s,re.S|re.I):
        sql=' '.join(m.group(2).split())
        tail=s[m.end():m.end()+250]
        if re.search(r'\[0\]|rows\.find|\.find\(',tail) and not re.search(r'LIMIT 1|count\(|max\(|min\(|sum\(|exists',sql,re.I):
            w=re.search(r'WHERE (.*?)(ORDER|GROUP|LIMIT|FOR UPDATE|$)',sql,re.I)
            print(f"{f}:{s.count(chr(10),0,m.start())+1} [{m.group(3)}] {w.group(1)[:140] if w else sql[:140]}")
