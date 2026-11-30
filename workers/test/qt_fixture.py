"""Loopback bridge for the actual Qt/Android clients against an isolated Worker.

The test ID is persisted alongside the temporary fixture DB to survive simulated
offline/restart cycles. No route can address the production Durable Object.
"""
import argparse
import json
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import httpx
from server.app import Store
from workers.tools.database_export import export_sqlite

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", required=True)
    parser.add_argument("--port", required=True, type=int)
    args = parser.parse_args()
    secret = (Path.home() / ".laptops/workers-migration-secret").read_text().strip()
    marker = Path(args.db + ".worker-test-id")
    fresh = not marker.exists()
    identifier = uuid.uuid4().hex if fresh else marker.read_text().strip()
    if fresh:
        store = Store(Path(args.db))
        store.create_user("admin", "Test admin", "integration-test-password")
        store.create_user("peer", "Test peer", "integration-test-password", "staff")
    client = httpx.Client(base_url="https://laptop-manager-stage.apkme11e.workers.dev",
        timeout=30, trust_env=False, headers={"X-Laptops-Test-Key": secret,
            "X-Laptops-Test-Id": identifier, "User-Agent": "LaptopManagerWorkerBridge/2"})
    if fresh:
        r = client.post("/__migration/import", json=export_sqlite(Path(args.db)),
                        headers={"Authorization": "Bearer " + secret})
        r.raise_for_status()
        marker.write_text(identifier)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def handle_request(self):
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            headers = {"Content-Type": "application/json"}
            if self.headers.get("Authorization"):
                headers["Authorization"] = self.headers["Authorization"]
            try:
                r = client.request(self.command, self.path, content=body or None, headers=headers)
                self.send_response(r.status_code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(r.content)))
                self.end_headers()
                self.wfile.write(r.content)
            except (httpx.HTTPError, BrokenPipeError):
                self.close_connection = True

        do_GET = handle_request
        do_POST = handle_request
        do_PUT = handle_request

    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()
