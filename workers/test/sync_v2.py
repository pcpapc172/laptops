"""Mixed-version protocol checks on isolated staging objects, never production."""
import concurrent.futures
import uuid
from workers.test.remote_contract import setup, SECRET


def loan(number="V2-1"):
    return dict(bell_period=1, grade_level="Grade", teacher_name="Teacher",
                recipient_name="Person", laptop_number=number, initial_condition="Healthy",
                return_condition=None, returner_name=None, lend_time="2026-11-30T10:00:00",
                return_time=None, status="ACTIVE", notes="")


def batch(auth, device, entity, before, after, revision=0, parent=None):
    entry = dict(table="loans", entity_id=entity, before=before, after=after, revision=revision)
    if parent:
        entry["after_batch"] = parent
    return dict(id=uuid.uuid4().hex, user_id=auth["user"]["id"], device_id=device,
                protocol=1, operation="v2-test", entries=[entry])


def exchange(client, auth, headers, batches=None, after=0, instance=None):
    return client.post("/v2/sync", headers=headers, json=dict(protocol=2,
        instance_id=auth["instance_id"] if instance is None else instance,
        after=after, batches=batches or []))


def test_mixed_versions_dependencies_and_lost_ack(tmp_path):
    _, client, auth, device, headers = setup(tmp_path)
    try:
        assert 2 in auth["sync_protocols"]
        initial = exchange(client, auth, headers, instance="").json()
        assert initial["snapshot"]["protocol"] == 1
        entity = uuid.uuid4().hex
        original = loan()
        create = batch(auth, device, entity, None, original)
        edited = {**original, "notes": "offline dependent edit"}
        edit = batch(auth, device, entity, original, edited, parent=create["id"])
        first = exchange(client, auth, headers, [create, edit])
        assert first.status_code == 200, first.text
        result = first.json()
        assert [r["status"] for r in result["results"]] == ["accepted", "accepted"]
        replay = exchange(client, auth, headers, [create, edit]).json()
        assert replay["results"] == result["results"]
        assert replay["feed"]["cursor"] == result["feed"]["cursor"] == 2
        # The legacy API sees the same rows immediately, and can still edit them.
        row = client.get("/v1/snapshot", headers=headers).json()["entities"][0]
        assert row["data"] == edited
        peer = {**edited, "teacher_name": "Legacy teacher"}
        legacy = client.post("/v1/batches", headers=headers,
            json=batch(auth, device, entity, edited, peer, revision=2))
        assert legacy.json()["status"] == "accepted"
        feed = exchange(client, auth, headers, after=2).json()["feed"]
        assert feed["transactions"][0]["updates"][0]["data"]["teacher_name"] == "Legacy teacher"
    finally:
        client.close()


def test_epoch_safety_conflict_isolation_and_bounds(tmp_path):
    _, client, auth, device, headers = setup(tmp_path)
    try:
        first = batch(auth, device, uuid.uuid4().hex, None, loan())
        reset = exchange(client, auth, headers, [first], instance="different-epoch").json()
        assert reset["results"] == [] and "snapshot" in reset
        assert client.get("/v1/snapshot", headers=headers).json()["entities"] == []
        assert exchange(client, auth, headers, [first]).json()["results"][0]["status"] == "accepted"
        busy = batch(auth, device, uuid.uuid4().hex, None, loan())
        unrelated = batch(auth, device, uuid.uuid4().hex, None, loan("V2-2"))
        result = exchange(client, auth, headers, [busy, unrelated], after=1).json()
        assert [r["status"] for r in result["results"]] == ["conflict", "accepted"]
        assert result["results"][0]["code"] == "LAPTOP_BUSY"
        assert exchange(client, auth, headers, [unrelated] * 21).status_code == 422
        assert exchange(client, auth, headers, after=-1).status_code == 422
        assert exchange(client, auth, headers, after=True).status_code == 422
    finally:
        client.close()


def test_concurrent_replays_and_v1_session_revocation(tmp_path):
    _, client, auth, device, headers = setup(tmp_path)
    try:
        change = batch(auth, device, uuid.uuid4().hex, None, loan())
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            jobs = [pool.submit(exchange, client, auth, headers, [change]) for _ in range(2)]
            responses = [job.result().json() for job in jobs]
        assert responses[0]["results"] == responses[1]["results"]
        assert client.get("/v1/snapshot", headers=headers).json()["cursor"] == 1
        assert client.post("/v1/logout", headers=headers, json={}).status_code == 200
        assert exchange(client, auth, headers).status_code == 401
    finally:
        client.close()


def test_feed_pagination_does_not_skip_receipts(tmp_path):
    _, client, auth, device, headers = setup(tmp_path)
    try:
        creates = [batch(auth, device, uuid.uuid4().hex, None, loan(f"PAGE-{i}")) for i in range(205)]
        for offset in range(0, 205, 20):
            response = exchange(client, auth, headers, creates[offset:offset + 20])
            assert response.status_code == 200, response.text
            assert all(r["status"] == "accepted" for r in response.json()["results"])
        page = exchange(client, auth, headers).json()["feed"]
        assert page["has_more"] and page["cursor"] == 200
        tail = exchange(client, auth, headers, after=page["cursor"]).json()["feed"]
        assert not tail["has_more"] and tail["cursor"] == 205
        assert len(tail["transactions"]) == 5
    finally:
        client.close()


def test_concurrent_logins_and_sync_remain_available(tmp_path):
    _, client, auth, device, headers = setup(tmp_path)
    try:
        def login():
            return client.post("/v1/login", json=dict(username="admin",
                password="correct horse battery staple", device_id=uuid.uuid4().hex))
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
            jobs = [pool.submit(login) for _ in range(4)]
            sync = pool.submit(exchange, client, auth, headers)
            for job in jobs:
                r = job.result()
                assert r.status_code == 200, r.text
            assert sync.result().status_code == 200
    finally:
        client.close()


def test_private_operator_sync_preserves_owner_and_revokes_ephemeral_session(tmp_path):
    _, client, auth, device, headers = setup(tmp_path)
    try:
        operator = {"Authorization": "Bearer " + SECRET}
        before = client.get("/__migration/export", headers=operator).json()
        change = batch(auth, device, uuid.uuid4().hex, None, loan("REPAIR"))
        body = dict(protocol=2, instance_id=auth["instance_id"], after=0,
                    batches=[change], user_id=auth["user"]["id"], device_id=device)
        assert client.post("/__migration/sync", json=body, headers=headers).status_code == 404
        response = client.post("/__migration/sync", json=body, headers=operator)
        assert response.status_code == 200, response.text
        assert response.json()["results"][0]["status"] == "accepted"
        after = client.get("/__migration/export", headers=operator).json()
        assert len(after["tables"]["sessions"]) == len(before["tables"]["sessions"])
        assert after["tables"]["receipts"][0]["user_id"] == auth["user"]["id"]
        bad = {**body, "device_id": uuid.uuid4().hex}
        assert client.post("/__migration/sync", json=bad, headers=operator).status_code == 403
        final = client.get("/__migration/export", headers=operator).json()
        assert len(final["tables"]["sessions"]) == len(before["tables"]["sessions"])
    finally:
        client.close()
