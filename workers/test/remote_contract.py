"""Execute existing API regression cases against isolated staging Durable Objects."""
import importlib.util,json,os,sys,uuid
from pathlib import Path
import httpx
ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT))
from server import test_server as contract
from server.app import Store
from workers.tools.database_export import export_sqlite
import pytest
SECRET=(Path.home()/'.laptops/workers-migration-secret').read_text().strip()
URL=os.environ.get('LAPTOPS_STAGE_URL','https://laptop-manager-stage.apkme11e.workers.dev')
class NetworkClient(httpx.Client):
    def post(self,url,**kwargs):
        # In-process TestClient accepts a false length; real HTTP requires matching bytes.
        declared=kwargs.get('headers',{}).get('Content-Length')
        if declared and 'content' in kwargs and int(declared)!=len(kwargs['content']):
            kwargs['content']=b' ' * int(declared)
        return super().post(url,**kwargs)
class ProxyStore:
    def __init__(self,client,auth):self.client=client;self.auth=auth
    def create_user(self,username,display_name,password,role='admin'):
        response=self.client.post('/v1/users',json=dict(username=username,display_name=display_name,password=password,role=role),headers=self.auth)
        assert response.status_code==200,response.text
class App:pass

def setup(tmp_path):
    db=tmp_path/'isolated.db';store=Store(db);store.create_user('admin','Admin','correct horse battery staple')
    c=NetworkClient(base_url=URL,timeout=40,trust_env=False,headers={'X-Laptops-Test-Key':SECRET,'X-Laptops-Test-Id':uuid.uuid4().hex,'User-Agent':'LaptopManagerContract/4.1.0'})
    response=c.post('/__migration/import',json=export_sqlite(db),headers={'Authorization':'Bearer '+SECRET});assert response.status_code==200,response.text
    device=uuid.uuid4().hex;response=c.post('/v1/login',json={'username':'admin','password':'correct horse battery staple','device_id':device});assert response.status_code==200,response.text;auth=response.json();headers={'Authorization':'Bearer '+auth['token']}
    app=App();app.state=App();app.state.store=ProxyStore(c,headers);return app,c,auth,device,headers
contract.setup=setup
# These unchanged desktop API cases use only HTTP plus the user-creation facade.
test_concurrent_last_unit=contract.test_concurrent_last_unit
test_counter_merge_over_return_and_atomic_batch=contract.test_counter_merge_over_return_and_atomic_batch
test_roles_revocation_and_dependencies=contract.test_roles_revocation_and_dependencies
test_tombstones_feed_and_invalid_requests=contract.test_tombstones_feed_and_invalid_requests
test_two_users_laptop_lending_edits_and_returns=contract.test_two_users_laptop_lending_edits_and_returns
test_change_feed_identifies_lost_acknowledgements=contract.test_change_feed_identifies_lost_acknowledgements
test_force_edits_merge_only_changed_fields_and_protect_quantities=contract.test_force_edits_merge_only_changed_fields_and_protect_quantities
