"""Cloudflare deployment helper. Credentials are never passed in command arguments."""
import json,os,urllib.request,urllib.error,uuid
from pathlib import Path
ACCOUNT='3b1377d2c08c08689d77137d56a2f4c7'
ZONE='16dab9dae1d6ef7933e05934818d4fb9'
TOKEN_FILE=Path.home()/'.laptops/cloudflare-workers-token'
def api(method,path,body=None,files=None,raw=False):
    headers={'Authorization':'Bearer '+TOKEN_FILE.read_text().strip(),'User-Agent':'LaptopManagerMigration/4.1.0'}
    if files is not None:
        boundary='----laptops-'+uuid.uuid4().hex;parts=[]
        for name,filename,mime,data in files:
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; filename="{filename}"\r\nContent-Type: {mime}\r\n\r\n'.encode()+data+b'\r\n')
        data=b''.join(parts)+f'--{boundary}--\r\n'.encode();headers['Content-Type']='multipart/form-data; boundary='+boundary
    else:
        data=None if body is None else json.dumps(body).encode();headers['Content-Type']='application/json'
    req=urllib.request.Request('https://api.cloudflare.com/client/v4'+path,data=data,headers=headers,method=method)
    try:
        with urllib.request.urlopen(req,timeout=90) as response:
            data=response.read()
            if raw:return data
            result=json.loads(data)
            if not result.get('success'):raise RuntimeError(str(result.get('errors')))
            return result.get('result')
    except urllib.error.HTTPError as error:
        raise RuntimeError(f'Cloudflare HTTP {error.code}: '+error.read(2500).decode()) from None

def deploy(name,secret=None,migration=False):
    root=Path(__file__).resolve().parents[1]
    bindings=[{'name':'DB','type':'durable_object_namespace','class_name':'LaptopDatabase'},{'name':'BACKUPS','type':'r2_bucket','bucket_name':'laptops-private-backups'}]
    if secret:bindings.append({'name':'MIGRATION_SECRET','type':'secret_text','text':secret})
    if name.endswith('-stage'):bindings.append({'name':'STAGING_TESTS','type':'plain_text','text':'enabled'})
    metadata={'main_module':'worker.mjs','compatibility_date':'2026-10-01','bindings':bindings,
              'placement':{'mode':'smart'},
              'observability':{'enabled':True,'head_sampling_rate':1}}
    if migration:metadata['migrations']={'new_tag':'v1','steps':[{'new_sqlite_classes':['LaptopDatabase']}]}
    files=[('metadata','metadata.json','application/json',json.dumps(metadata).encode()),('worker.mjs','worker.mjs','application/javascript+module',(root/'dist/worker.mjs').read_bytes())]
    for wasm in ['argon2','blake2b']:files.append((wasm+'.wasm',wasm+'.wasm','application/wasm',(root/f'dist/{wasm}.wasm').read_bytes()))
    result=api('PUT',f'/accounts/{ACCOUNT}/workers/scripts/{name}',files=files)
    # Cloudflare preserves secret bindings when omitted from a script upload.
    # Remove temporary migration access explicitly, then verify the binding list.
    if not secret:
        settings=api('GET',f'/accounts/{ACCOUNT}/workers/scripts/{name}/settings')
        if any(b['name']=='MIGRATION_SECRET' for b in settings['bindings']):
            api('DELETE',f'/accounts/{ACCOUNT}/workers/scripts/{name}/secrets/MIGRATION_SECRET')
            settings=api('GET',f'/accounts/{ACCOUNT}/workers/scripts/{name}/settings')
            if any(b['name']=='MIGRATION_SECRET' for b in settings['bindings']):
                raise RuntimeError('Temporary migration binding was not removed')
    return result

if __name__=='__main__':
    import argparse
    parser=argparse.ArgumentParser();parser.add_argument('name');parser.add_argument('--first',action='store_true');parser.add_argument('--migration-secret-file');args=parser.parse_args()
    secret=Path(args.migration_secret_file).read_text().strip() if args.migration_secret_file else None
    result=deploy(args.name,secret,args.first)
    print(json.dumps({k:result.get(k) for k in ['id','deployment_id','handlers']}))
