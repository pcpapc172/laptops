"""Convert a private SQLite snapshot to/from a complete Worker backup export."""
import argparse,json,sqlite3,os,gzip,sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[2]))
TABLES=['meta','users','sessions','entities','receipts','changes','audit','login_failures']
def export_sqlite(path):
 with sqlite3.connect('file:'+str(Path(path).resolve())+'?mode=ro',uri=True) as db:
  db.row_factory=sqlite3.Row
  if db.execute('PRAGMA integrity_check').fetchone()[0]!='ok':raise ValueError('SQLite integrity check failed')
  return {'format':'laptops-server-export-v1','tables':{t:[dict(r) for r in db.execute('SELECT * FROM '+t)] for t in TABLES}}
def restore(data,path):
 if data['format']!='laptops-server-export-v1':raise ValueError('Unsupported backup')
 if Path(path).exists():raise ValueError('Restore target exists')
 from server.app import Store
 store=Store(path)
 with store.transaction() as db:
  for t in TABLES:
   db.execute('DELETE FROM '+t)
   allowed={r[1] for r in db.execute('PRAGMA table_info('+t+')')}
   for row in data['tables'][t]:
    cols=list(row)
    if any(c not in allowed for c in cols):raise ValueError('Invalid column')
    db.execute('INSERT INTO '+t+' ('+','.join(cols)+') VALUES ('+','.join('?' for _ in cols)+')',tuple(row[c] for c in cols))
  if db.execute('PRAGMA integrity_check').fetchone()[0]!='ok':raise ValueError('Restored SQLite integrity check failed')
 os.chmod(path,0o600)
if __name__=='__main__':
 p=argparse.ArgumentParser();p.add_argument('operation',choices=['export','restore']);p.add_argument('source');p.add_argument('destination');a=p.parse_args()
 if a.operation=='export':
  dest=Path(a.destination)
  if dest.exists():raise ValueError('Destination exists')
  fd=os.open(dest,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
  with os.fdopen(fd,'w') as out:json.dump(export_sqlite(a.source),out,ensure_ascii=False)
 else:
  raw=Path(a.source).read_bytes()
  if raw[:2]==b'\x1f\x8b':raw=gzip.decompress(raw)
  restore(json.loads(raw),a.destination)
 print('Private database '+a.operation+' completed')
