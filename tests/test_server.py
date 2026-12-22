import errno
import hashlib
import http.client
import importlib.util
import io
import json
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch
from urllib.parse import unquote, urlparse


PROJECT_ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("lan_clipboard_server", PROJECT_ROOT / "server.py")
server_module = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
sys.modules[SPEC.name] = server_module
SPEC.loader.exec_module(server_module)


class QuietHandler(server_module.ClipboardHandler):
    def log_message(self, fmt, *args):
        pass


def multipart_body(contents, complete=True, *, text=None, ttl=1800, mime_type="application/octet-stream"):
    boundary = "regression-boundary"
    chunks = []
    for index, content in enumerate(contents):
        chunks.append((
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="file-{index}.bin"\r\n'
            f"Content-Type: {mime_type}\r\n\r\n"
        ).encode())
        chunks.extend((content, b"\r\n"))
    if text is not None:
        chunks.append((
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="text"\r\n\r\n'
        ).encode())
        chunks.extend((text, b"\r\n"))
    if complete:
        chunks.append((
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="expiresInSeconds"\r\n\r\n'
            f"{ttl}\r\n--{boundary}--\r\n"
        ).encode())
    body = b"".join(chunks)
    return body, {
        "Content-Type": f"multipart/form-data; boundary={boundary}",
        "Content-Length": str(len(body)),
        "X-CSRF-Token": server_module.CSRF_TOKEN,
    }


class MultipartReaderTestCase(unittest.TestCase):
    def read_part(self, content, closing=True, delimiter_ending=b"\r\n"):
        boundary = b"--regression-boundary"
        delimiter = boundary + (b"--" if closing else b"") + delimiter_ending
        body = content + b"\r\n" + delimiter
        handler = object.__new__(server_module.ClipboardHandler)
        handler.rfile = io.BytesIO(body + b"next-part")
        remaining = [len(body)]
        data, is_done = handler.read_part_to_buffer(boundary, boundary + b"--", remaining, len(content))
        self.assertEqual(data, content)
        self.assertEqual(is_done, closing)
        self.assertEqual(remaining, [0])
        self.assertEqual(handler.rfile.read(), b"next-part")

    def test_all_chunk_offsets_preserve_binary_and_trailing_newlines(self):
        with patch.object(server_module, "STREAM_CHUNK_BYTES", 128):
            for offset in range(129):
                for suffix in (b"", b"\r", b"\n", b"\r\n"):
                    with self.subTest(offset=offset, suffix=suffix):
                        self.read_part(b"X" * (129 + offset) + suffix)
            self.read_part(bytes(range(256)) * 3)
            self.read_part(b"", closing=False)

    def test_boundary_prefixes_and_unanchored_delimiters_are_file_content(self):
        boundary = b"--regression-boundary"
        contents = (
            boundary + b"--\r\nstill file content",
            b"prefix\r\n" + boundary + b"-suffix\r\nend",
            b"prefix\r\n" + boundary + b"--suffix\r\nend",
            b"X" * 129 + boundary + b"--\r\nend",
        )
        with patch.object(server_module, "STREAM_CHUNK_BYTES", 128):
            for content in contents:
                with self.subTest(content=content):
                    self.read_part(content)

    def test_truncated_part_stops_at_content_length(self):
        handler = object.__new__(server_module.ClipboardHandler)
        handler.rfile = io.BytesIO(b"partial-bodyNEXT-REQUEST")
        remaining = [len(b"partial-body")]
        with self.assertRaises(ValueError):
            handler.read_part_to_buffer(b"--boundary", b"--boundary--", remaining, 1024)
        self.assertEqual(handler.rfile.read(), b"NEXT-REQUEST")

    def test_closing_delimiter_without_final_crlf(self):
        self.read_part(b"file content", delimiter_ending=b"")


class ServerTestCase(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.originals = {
            "ACCESS_CODE": server_module.ACCESS_CODE,
            "CORS_ALLOWED_ORIGINS": server_module.CORS_ALLOWED_ORIGINS,
            "CSRF_TOKEN": server_module.CSRF_TOKEN,
            "DATA_DIR": server_module.DATA_DIR,
            "UPLOAD_DIR": server_module.UPLOAD_DIR,
            "DB_PATH": server_module.DB_PATH,
            "DOWNLOAD_TOKEN_SECRET": server_module.DOWNLOAD_TOKEN_SECRET,
            "CLEANUP_INTERVAL_SECONDS": server_module.CLEANUP_INTERVAL_SECONDS,
            "MEMORY_STORE_ENABLED": server_module.MEMORY_STORE_ENABLED,
            "MEMORY_RESERVE_BYTES": server_module.MEMORY_RESERVE_BYTES,
            "MEMORY_SAFETY_MULTIPLIER": server_module.MEMORY_SAFETY_MULTIPLIER,
            "MEMORY_STORE_MAX_BYTES": server_module.MEMORY_STORE_MAX_BYTES,
            "ORPHAN_GRACE_SECONDS": server_module.ORPHAN_GRACE_SECONDS,
            "available_memory_bytes": server_module.available_memory_bytes,
            "disk_usage_info": server_module.disk_usage_info,
        }
        root = Path(self.temp_dir.name)
        server_module.DATA_DIR = root / "data"
        server_module.UPLOAD_DIR = server_module.DATA_DIR / "uploads"
        server_module.DB_PATH = server_module.DATA_DIR / "clipboard.sqlite"
        server_module.ACCESS_CODE = ""
        server_module.CORS_ALLOWED_ORIGINS = set()
        server_module.CSRF_TOKEN = "test-csrf-token"
        server_module.DOWNLOAD_TOKEN_SECRET = b"test-download-key"
        server_module.MEMORY_FILES.clear()
        server_module.IN_FLIGHT_UPLOAD_NAMES.clear()
        server_module.MEMORY_RESERVED_BYTES = 0
        server_module.DISK_RESERVED_BYTES = 0
        server_module.ensure_storage()

        self.http_server = server_module.ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
        self.http_thread = threading.Thread(target=self.http_server.serve_forever, daemon=True)
        self.http_thread.start()

    def tearDown(self):
        self.http_server.shutdown()
        self.http_server.server_close()
        self.http_thread.join(timeout=2)
        server_module.MEMORY_FILES.clear()
        server_module.IN_FLIGHT_UPLOAD_NAMES.clear()
        server_module.MEMORY_RESERVED_BYTES = 0
        server_module.DISK_RESERVED_BYTES = 0
        for name, value in self.originals.items():
            setattr(server_module, name, value)
        self.temp_dir.cleanup()

    def request(self, method, path, body=None, headers=None):
        host, port = self.http_server.server_address
        connection = http.client.HTTPConnection(host, port, timeout=3)
        try:
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            payload = response.read()
            return response.status, {key.lower(): value for key, value in response.getheaders()}, payload
        finally:
            connection.close()

    def upload_files(self, contents, **options):
        body, headers = multipart_body(contents, **options)
        return self.request("POST", "/api/upload", body, headers)

    def post_json(self, path, data):
        return self.request("POST", path, json.dumps(data).encode(), {
            "X-CSRF-Token": server_module.CSRF_TOKEN, "Content-Type": "application/json",
        })

    def assert_no_upload_leftovers(self):
        self.assertEqual(list(server_module.UPLOAD_DIR.iterdir()), [])
        self.assertEqual(server_module.MEMORY_FILES, {})
        self.assertEqual(server_module.IN_FLIGHT_UPLOAD_NAMES, set())
        self.assertEqual(server_module.storage_reservation_info(), (0, 0))
        with server_module.db() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM items").fetchone()[0], 0)

    def insert_disk_file(self, item_id="disk-file", content=b"0123456789", expires_at=None):
        stored_name = f"{item_id}.bin"
        (server_module.UPLOAD_DIR / stored_name).write_bytes(content)
        now = int(time.time())
        with server_module.db() as conn:
            conn.execute(
                """
                INSERT INTO items (
                    id, kind, filename, stored_name, storage_backend, mime_type, size, created_at, expires_at
                ) VALUES (?, 'file', ?, ?, 'disk', 'application/octet-stream', ?, ?, ?)
                """,
                (item_id, stored_name, stored_name, len(content), now, expires_at),
            )
        return stored_name

    def test_write_requests_require_csrf_token(self):
        with server_module.db() as conn:
            conn.execute(
                "INSERT INTO items (id, kind, text, size, created_at) VALUES ('text-item', 'text', 'hello', 5, ?)",
                (int(time.time()),),
            )

        status, headers, _ = self.request(
            "POST",
            "/api/clear",
            body=b"",
            headers={"Origin": "https://evil.example", "Content-Length": "0"},
        )
        with server_module.db() as conn:
            remaining = conn.execute("SELECT COUNT(*) FROM items").fetchone()[0]
        self.assertEqual(status, 403)
        self.assertNotIn("access-control-allow-origin", headers)
        self.assertEqual(remaining, 1)

        status, _, _ = self.request(
            "POST",
            "/api/clear",
            body=b"",
            headers={"X-CSRF-Token": server_module.CSRF_TOKEN, "Content-Length": "0"},
        )
        self.assertEqual(status, 200)

    def test_second_process_cannot_purge_live_memory_even_on_another_port(self):
        app = server_module
        app.available_memory_bytes = lambda: 64 * 1024 ** 3
        app.MEMORY_STORE_ENABLED = True
        # Import in a second interpreter but point all storage at this test's sandbox.
        script = """
import sys
from pathlib import Path
import server
server.DATA_DIR = Path(sys.argv.pop(1))
server.UPLOAD_DIR = server.DATA_DIR / 'uploads'
server.DB_PATH = server.DATA_DIR / 'clipboard.sqlite'
server.run_server = lambda instance: None
server.main()
"""
        with app.storage_owner():
            body = b"original"
            item = json.loads(self.upload_files([body])[2])["items"][0]
            self.assertEqual(item["storageBackend"], "memory")
            for port in (self.http_server.server_port, 0):
                proc = subprocess.run(
                    [sys.executable, "-B", "-c", script, str(app.DATA_DIR), "--host", "127.0.0.1", "--port", str(port)],
                    cwd=PROJECT_ROOT, capture_output=True, text=True, timeout=5,
                )
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn("数据目录", proc.stderr)
                self.assertEqual(self.request("GET", item["downloadUrl"])[2], body)
        with app.storage_owner():
            app.MEMORY_FILES.clear()
            app.ensure_storage()
        self.assertEqual(self.request("GET", item["downloadUrl"])[0], 404)

    def test_rollback_preserves_old_payloads_for_trim_delete_clear_and_expiry(self):
        app = server_module
        app.available_memory_bytes = lambda: 64 * 1024 ** 3
        headers = {"X-CSRF-Token": app.CSRF_TOKEN}
        connect = sqlite3.connect
        for memory in (False, True):
            app.MEMORY_STORE_ENABLED = memory
            item = json.loads(self.upload_files([b"original"])[2])["items"][0]
            with connect(app.DB_PATH) as reader:
                reader.execute("BEGIN")
                reader.execute("SELECT * FROM items").fetchall()
                # A real read transaction prevents the writer's COMMIT.
                with patch.object(sqlite3, "connect", side_effect=lambda path, **kw: connect(path, timeout=0.05)), \
                     patch.object(app, "MAX_ITEMS", 1):
                    self.assertEqual(self.upload_files([b"replacement"])[0], 500)
                    self.assertEqual(self.request("DELETE", "/api/items/" + item["id"], b"", headers)[0], 500)
                    self.assertEqual(self.request("POST", "/api/clear", b"", headers)[0], 500)
                    with patch.object(app.time, "time", return_value=item["expiresAt"] + 1):
                        self.assertEqual(self.request("GET", "/api/items")[0], 500)
            reader.close()
            self.assertEqual(self.request("GET", item["downloadUrl"])[2], b"original")
            self.assertEqual(len(app.MEMORY_FILES), int(memory))
            self.assertEqual(len(list(app.UPLOAD_DIR.iterdir())), int(not memory))
            self.assertEqual(self.request("POST", "/api/clear", b"", headers)[0], 200)
            self.assert_no_upload_leftovers()

    def test_unlink_failure_after_commit_is_retried_by_orphan_sweep(self):
        app = server_module
        app.MEMORY_STORE_ENABLED = False
        old = self.insert_disk_file()
        with patch.object(app, "MAX_ITEMS", 1), patch.object(app, "remove_upload", side_effect=OSError("busy")):
            status, _, body = self.upload_files([b"keep new"])
        self.assertEqual(status, 201)
        self.assertTrue((app.UPLOAD_DIR / old).exists())
        with patch.object(app, "ORPHAN_GRACE_SECONDS", 0):
            app.cleanup_storage_once()
        self.assertFalse((app.UPLOAD_DIR / old).exists())
        self.assertEqual(self.request("GET", json.loads(body)["items"][0]["downloadUrl"])[2], b"keep new")

    def test_full_batch_wins_after_delayed_lock_and_clock_rollback(self):
        app = server_module
        app.MEMORY_STORE_ENABLED = False
        clock = [int(time.time())]
        original = app.begin_storage_transaction
        waiting, resume = threading.Event(), threading.Event()

        def delay_first(conn):
            if not waiting.is_set():
                waiting.set()
                if not resume.wait(3):
                    raise RuntimeError("timed out")
            original(conn)

        with patch.object(app, "begin_storage_transaction", delay_first), \
             patch.object(app.time, "time", side_effect=lambda: clock[0]), \
             patch.object(app, "MAX_ITEMS", 200), ThreadPoolExecutor(1) as pool:
            files = [f"file {index}".encode() for index in range(200)]
            future = pool.submit(self.upload_files, files)
            try:
                self.assertTrue(waiting.wait(2))
                clock[0] += 2
                self.assertEqual(self.request("POST", "/api/text", b'{"content":"other"}',
                                              {"X-CSRF-Token": app.CSRF_TOKEN})[0], 201)
                clock[0] -= 1
            finally:
                resume.set()
            status, _, response = future.result(timeout=5)
            self.assertEqual(status, 201)
            items = json.loads(response)["items"]
            self.assertEqual(len(items), 200)
            for item, expected in zip(items, files):
                self.assertEqual(item["createdAt"], clock[0])
                self.assertEqual(self.request("GET", item["downloadUrl"])[2], expected)

    def test_text_limit_uses_decoded_utf8_bytes_not_json_escapes(self):
        app = server_module
        def submit(text):
            return self.request("POST", "/api/text", json.dumps({"content": text}).encode(),
                                {"X-CSRF-Token": app.CSRF_TOKEN})
        for text in ("中" * 5000 + "end", '\n"\\' * 5000 + "end", "\x01" * 5000 + "end"):
            with patch.object(app, "MAX_TEXT_BYTES", len(text.encode())):
                status, _, body = submit(text)
                self.assertEqual(status, 201)
                self.assertEqual(json.loads(body)["item"]["content"], text)
                self.assertEqual(submit(text + "!")[0], 413)

    def test_disk_reservation_only_counts_outstanding_writes(self):
        app = server_module
        app.MEMORY_STORE_ENABLED = False
        mib = 1024 ** 2
        reader = app.ClipboardHandler.read_part_to_file
        paused, resume = threading.Event(), threading.Event()

        def usage():
            used = sum(path.stat().st_size for path in app.UPLOAD_DIR.iterdir())
            return {"total": 12*mib, "reserve": mib, "free": 12*mib-used, "usable": 11*mib-used, "used": used}

        def pause(handler, *args):
            result = reader(handler, *args)
            if not paused.is_set():
                paused.set()
                if not resume.wait(3):
                    raise RuntimeError("timed out")
            return result

        app.disk_usage_info = usage
        with patch.object(app.ClipboardHandler, "read_part_to_file", pause), ThreadPoolExecutor(1) as pool:
            future = pool.submit(self.upload_files, [b"x"*(8*mib), b"y"*(2*mib)])
            try:
                self.assertTrue(paused.wait(2))
                config = json.loads(self.request("GET", "/api/config")[2])
                self.assertLess(abs(config["diskUsableBytes"] - mib), 1024)
                self.assertIsNone(app.reserve_upload_storage(2*mib))
                self.assertEqual(self.upload_files([b"x"*1024])[0], 201)
            finally:
                resume.set()
            self.assertEqual(future.result(timeout=4)[0], 201)
        self.assertEqual(app.storage_reservation_info(), (0, 0))

    def test_partial_file_reservation_tracks_blocks_on_both_backends(self):
        app = server_module
        app.available_memory_bytes = lambda: 64 * 1024 ** 3
        block_size = 1024 * 1024
        data = b"x" * (5 * block_size)
        wire_size = len(multipart_body([data])[0])
        original = app.StorageReservation.write_block
        for memory in (True, False):
            app.MEMORY_STORE_ENABLED = memory
            written = 0
            snapshots = []

            def observe(reservation, write, block):
                nonlocal written
                original(reservation, write, block)
                written += len(block)
                snapshots.append((written, app.storage_reservation_info()))

            with patch.object(app.StorageReservation, "write_block", observe):
                self.assertEqual(self.upload_files([data])[0], 201)
            self.assertGreater(len(snapshots), 1)
            self.assertEqual(written, len(data))
            reserved = int(wire_size * app.MEMORY_SAFETY_MULTIPLIER) if memory else wire_size
            for count, snapshot in snapshots:
                self.assertEqual(snapshot, (reserved-count, 0) if memory else (0, reserved-count))
            self.assertEqual(app.storage_reservation_info(), (0, 0))

    def test_memory_available_already_reflects_resident_files(self):
        app = server_module
        app.MEMORY_STORE_ENABLED = True
        app.MEMORY_STORE_MAX_BYTES = 0
        app.available_memory_bytes = lambda: 800
        app.MEMORY_RESERVE_BYTES = 100
        app.MEMORY_SAFETY_MULTIPLIER = 1.25
        app.MEMORY_FILES["old"] = {"size": 400}
        self.assertTrue(app.should_store_in_memory(300))
        self.assertFalse(app.should_store_in_memory(300, 400))

    def test_batch_payload_budget_is_shared_by_memory_and_disk(self):
        app = server_module
        app.available_memory_bytes = lambda: 64 * 1024 ** 3
        with patch.object(app, "MAX_UPLOAD_BYTES", 1024):
            for memory in (False, True):
                app.MEMORY_STORE_ENABLED = memory
                self.assertEqual(self.upload_files([b"a"*800, b"b"*800])[0], 413)
                self.assert_no_upload_leftovers()
                self.assertEqual(self.upload_files([b"a"*800, b"b"*224])[0], 201)
                self.request("POST", "/api/clear", b"", {"X-CSRF-Token": app.CSRF_TOKEN})

    def test_second_buffer_memory_error_cleans_whole_batch(self):
        app = server_module
        app.MEMORY_STORE_ENABLED = True
        app.available_memory_bytes = lambda: 64 * 1024 ** 3
        reader = app.ClipboardHandler.read_part_to_buffer

        def fail_second(handler, *args):
            if app.MEMORY_FILES:
                raise MemoryError()
            return reader(handler, *args)

        with patch.object(app.ClipboardHandler, "read_part_to_buffer", fail_second):
            self.assertEqual(self.upload_files([b"first", b"second"])[0], 503)
        self.assert_no_upload_leftovers()

    def test_unchanged_poll_omits_text_and_updates_tokens_until_list_changes(self):
        app = server_module
        app.ACCESS_CODE = "test"
        headers = {"X-Access-Code": "test", "X-CSRF-Token": app.CSRF_TOKEN}
        now = int(time.time())
        self.insert_disk_file("test", expires_at=now + 600)
        text = "a" * (1024 * 1024)
        self.assertEqual(self.request("POST", "/api/text", json.dumps({"content": text}).encode(), headers)[0], 201)

        def poll(version=""):
            return json.loads(self.request("GET", "/api/items?version=" + version, headers=headers)[2])

        initial = poll()
        self.assertEqual(initial["items"][0]["content"], text)
        with patch.object(app.time, "time", return_value=now + 5):
            small = poll(initial["version"])
            self.assertTrue(small["unchanged"])
            self.assertNotIn("items", small)
            self.assertLess(len(json.dumps(small)), 1024)
            self.assertEqual(small["serverTime"], now + 5)
            url = small["downloads"][0]["downloadUrl"]
            self.assertNotEqual(url, initial["items"][1]["downloadUrl"])
            self.assertEqual(self.request("GET", url)[0], 200)
        self.request("POST", "/api/items/test/extend", b'{"seconds":1800}', headers)
        changed = poll(initial["version"])
        self.assertEqual(changed["items"][1]["expiresAt"], now + 2400)
        self.request("DELETE", "/api/items/" + changed["items"][0]["id"], b"", headers)
        deleted = poll(changed["version"])
        self.assertEqual(len(deleted["items"]), 1)
        with patch.object(app.time, "time", return_value=now + 2401):
            self.assertEqual(poll(deleted["version"])["items"], [])

    def test_sqlite_full_and_other_commit_errors_clean_new_batch(self):
        app = server_module
        app.available_memory_bytes = lambda: 64 * 1024 ** 3
        original = app.db

        @contextmanager
        def failed_commit():
            with original() as conn:
                yield conn
                raise failure

        full = sqlite3.OperationalError("full")
        full.sqlite_errorcode = 13
        for memory in (True, False):
            app.MEMORY_STORE_ENABLED = memory
            for failure, status in ((full, 507), (sqlite3.OperationalError("database or disk is full"), 507),
                                    (sqlite3.OperationalError("locked"), 500)):
                with patch.object(app, "db", failed_commit):
                    self.assertEqual(self.upload_files([b"test"])[0], status)
                self.assert_no_upload_leftovers()

    def test_response_disconnect_after_commit_keeps_uploaded_file(self):
        app = server_module
        app.available_memory_bytes = lambda: 64 * 1024 ** 3
        with patch.object(app.ClipboardHandler, "send_json", side_effect=BrokenPipeError()), \
             patch.object(self.http_server, "handle_error"):
            with self.assertRaises(http.client.RemoteDisconnected):
                self.upload_files([b"still here"])
        items = json.loads(self.request("GET", "/api/items")[2])["items"]
        self.assertEqual(self.request("GET", items[0]["downloadUrl"])[2], b"still here")
        self.assertEqual(app.storage_reservation_info(), (0, 0))

    def test_post_commit_cleanup_error_cannot_discard_new_file(self):
        app = server_module
        app.MEMORY_STORE_ENABLED = False
        self.insert_disk_file()
        with patch.object(app, "MAX_ITEMS", 1), patch.object(app, "remove_item_storage", side_effect=MemoryError()):
            self.assertEqual(self.upload_files([b"committed"])[0], 201)
        rows = json.loads(self.request("GET", "/api/items")[2])["items"]
        self.assertEqual(len(rows), 1)
        self.assertEqual(self.request("GET", rows[0]["downloadUrl"])[2], b"committed")

    def test_item_list_includes_server_time_for_countdowns(self):
        before = time.time()
        status, _, payload = self.request("GET", "/api/items")
        after = time.time()

        self.assertEqual(status, 200)
        data = json.loads(payload)
        self.assertEqual(data["items"], [])
        self.assertGreaterEqual(data["serverTime"], before)
        self.assertLessEqual(data["serverTime"], after)

    def test_text_extension_updates_polling_without_changing_content(self):
        content = "第一行\nsecond line"
        status, _, data = self.post_json("/api/text", {"content": content, "expiresInSeconds": 1800})
        self.assertEqual(status, 201)
        text = json.loads(data)["item"]
        expiry = text["expiresAt"]
        path = f"/api/items/{text['id']}/extend"
        self.assertEqual(self.request("POST", path, b'{"seconds":1800}')[0], 403)
        self.assertEqual(self.post_json(path, {"seconds": 60})[0], 400)
        self.assertEqual(self.post_json(path, [1800])[0], 400)
        previous = json.loads(self.request("GET", "/api/items")[2])
        for seconds in (1800, 7200, 28800, 86400):
            status, _, data = self.post_json(path, {"seconds": seconds})
            self.assertEqual(status, 200)
            expiry += seconds
            item = json.loads(data)["item"]
            self.assertEqual(item, {**text, "expiresAt": expiry})
            poll = json.loads(self.request("GET", "/api/items?version=" + previous["version"])[2])
            self.assertEqual(poll["items"], [item])
            previous = poll
        self.assertEqual(self.request("GET", "/download/" + text["id"])[0], 404)

    def test_permanent_expired_and_capped_text_cannot_be_extended(self):
        app = server_module
        now = int(time.time())
        for ttl, expected in ((0, 409), (1, 404), (app.MAX_RETENTION_SECONDS, 409)):
            with patch.object(app.time, "time", return_value=now):
                _, _, body = self.post_json("/api/text", {"content": "TTL", "expiresInSeconds": ttl})
            item_id = json.loads(body)["item"]["id"]
            with patch.object(app.time, "time", return_value=now + int(ttl == 1)):
                self.assertEqual(self.post_json(f"/api/items/{item_id}/extend", {"seconds": 1800})[0], expected)

    def test_mixed_text_and_images_share_initial_expiry_then_extend_independently(self):
        app = server_module
        app.available_memory_bytes = lambda: 64 * 1024 ** 3
        images = [b"\x89PNG\r\n\x1a\nfirst\r", b"\x89PNG\r\n\x1a\nsecond\n"]
        text = ("中\n" * 18000) + "last"
        for memory in (True, False):
            app.MEMORY_STORE_ENABLED = memory
            with patch.object(app, "MAX_TEXT_BYTES", len(text.encode())):
                status, _, body = self.upload_files(
                    images, text=text.replace("\n", "\r\n").encode(), ttl=7200, mime_type="image/png",
                )
            self.assertEqual(status, 201, body[:150])
            items = json.loads(body)["items"]
            self.assertEqual([item["kind"] for item in items], ["file", "file", "text"])
            self.assertEqual(items[-1]["content"], text)
            self.assertEqual(items[-1]["size"], len(text.encode()))
            for image, item in zip(images, items):
                self.assertEqual(item["mimeType"], "image/png")
                self.assertEqual(item["storageBackend"], "memory" if memory else "disk")
                self.assertEqual(item["expiresAt"], items[-1]["expiresAt"])
                self.assertEqual(item["expiresAt"] - item["createdAt"], 7200)
                status, headers, payload = self.request("GET", item["downloadUrl"])
                self.assertEqual((status, headers["content-type"], payload), (200, "image/png", image))
            self.assertEqual(self.post_json(f"/api/items/{items[-1]['id']}/extend", {"seconds": 1800})[0], 200)
            with patch.object(app.time, "time", return_value=items[0]["expiresAt"]):
                remaining = json.loads(self.request("GET", "/api/items")[2])["items"]
                self.assertEqual([item["id"] for item in remaining], [items[-1]["id"]])
                self.assertEqual(self.request("GET", items[0]["downloadUrl"])[0], 404)
                self.assertEqual(self.post_json("/api/clear", {})[0], 200)
            self.assert_no_upload_leftovers()

    def test_invalid_or_over_limit_mixed_batch_is_fully_rolled_back(self):
        app = server_module
        app.available_memory_bytes = lambda: 64 * 1024 ** 3
        for memory in (True, False):
            app.MEMORY_STORE_ENABLED = memory
            with patch.object(app, "MAX_TEXT_BYTES", 5):
                self.assertEqual(self.upload_files([b"png"], text="中文".encode())[0], 413)
                self.assertEqual(self.upload_files([b"png"], text=b"\xff")[0], 400)
            with patch.object(app, "MAX_ITEMS", 1):
                self.assertEqual(self.upload_files([b"png"], text=b"caption")[0], 413)
            with patch.object(app, "insert_text", side_effect=sqlite3.OperationalError("busy")):
                self.assertEqual(self.upload_files([b"png"], text=b"caption")[0], 500)
            self.assert_no_upload_leftovers()

    def test_file_retention_can_be_extended(self):
        original_expiry = int(time.time()) + 600
        self.insert_disk_file("extend-file", expires_at=original_expiry)
        body = json.dumps({"seconds": 1800}).encode()

        status, _, payload = self.request(
            "POST",
            "/api/items/extend-file/extend",
            body=body,
            headers={
                "Content-Type": "application/json",
                "Content-Length": str(len(body)),
                "X-CSRF-Token": server_module.CSRF_TOKEN,
            },
        )

        self.assertEqual(status, 200, payload)
        data = json.loads(payload)
        self.assertEqual(data["item"]["expiresAt"], original_expiry + 1800)
        self.assertIn("serverTime", data)

    def test_permanent_file_cannot_be_extended(self):
        self.insert_disk_file("permanent-file", expires_at=None)
        body = json.dumps({"seconds": 1800}).encode()

        status, _, payload = self.request(
            "POST",
            "/api/items/permanent-file/extend",
            body=body,
            headers={
                "Content-Type": "application/json",
                "Content-Length": str(len(body)),
                "X-CSRF-Token": server_module.CSRF_TOKEN,
            },
        )

        self.assertEqual(status, 409, payload)

    def test_file_extension_rejects_unsupported_duration(self):
        self.insert_disk_file("invalid-extension", expires_at=int(time.time()) + 600)
        body = json.dumps({"seconds": 60}).encode()

        status, _, payload = self.request(
            "POST",
            "/api/items/invalid-extension/extend",
            body=body,
            headers={
                "Content-Type": "application/json",
                "Content-Length": str(len(body)),
                "X-CSRF-Token": server_module.CSRF_TOKEN,
            },
        )

        self.assertEqual(status, 400, payload)

    def test_in_flight_memory_is_reserved_atomically(self):
        server_module.MEMORY_STORE_ENABLED = True
        server_module.MEMORY_STORE_MAX_BYTES = 0
        server_module.MEMORY_RESERVE_BYTES = 100
        server_module.MEMORY_SAFETY_MULTIPLIER = 1.0
        server_module.available_memory_bytes = lambda: 1000
        server_module.disk_usage_info = lambda: {
            "total": 1000,
            "used": 1000,
            "free": 0,
            "reserve": 0,
            "usable": 0,
        }

        first = server_module.reserve_upload_storage(600)
        second = server_module.reserve_upload_storage(600)
        self.assertIsNotNone(first)
        self.assertEqual(first.backend, "memory")
        self.assertIsNone(second)

        first.release()
        third = server_module.reserve_upload_storage(600)
        self.assertIsNotNone(third)
        self.assertEqual(third.backend, "memory")
        third.release()

    def test_in_flight_disk_is_reserved_atomically(self):
        server_module.MEMORY_STORE_ENABLED = False
        server_module.disk_usage_info = lambda: {
            "total": 1000,
            "used": 0,
            "free": 1000,
            "reserve": 0,
            "usable": 1000,
        }

        first = server_module.reserve_upload_storage(600)
        second = server_module.reserve_upload_storage(600)
        self.assertIsNotNone(first)
        self.assertEqual(first.backend, "disk")
        self.assertIsNone(second)

        first.release()
        third = server_module.reserve_upload_storage(600)
        self.assertIsNotNone(third)
        self.assertEqual(third.backend, "disk")
        third.release()

    def test_cleanup_removes_expired_and_orphan_files(self):
        expired_name = self.insert_disk_file("expired", b"expired", int(time.time()) - 1)
        orphan = server_module.UPLOAD_DIR / "orphan.bin"
        orphan.write_bytes(b"orphan")
        old_time = time.time() - 10
        orphan.touch()
        server_module.os.utime(orphan, (old_time, old_time))
        server_module.ORPHAN_GRACE_SECONDS = 1

        server_module.cleanup_storage_once()

        self.assertFalse((server_module.UPLOAD_DIR / expired_name).exists())
        self.assertFalse(orphan.exists())
        with server_module.db() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM items").fetchone()[0], 0)

    def test_cleanup_preserves_in_flight_upload_files(self):
        active_upload = server_module.UPLOAD_DIR / "active-upload.bin"
        active_upload.write_bytes(b"still uploading")
        old_time = time.time() - 10
        server_module.os.utime(active_upload, (old_time, old_time))
        server_module.ORPHAN_GRACE_SECONDS = 1
        server_module.protect_in_flight_upload(active_upload.name)

        server_module.cleanup_storage_once()
        self.assertTrue(active_upload.exists())

        server_module.release_in_flight_uploads({active_upload.name})
        server_module.cleanup_storage_once()
        self.assertFalse(active_upload.exists())

    def test_cleanup_worker_removes_expired_without_api_request(self):
        expired_name = self.insert_disk_file("worker-expired", b"expired", int(time.time()) - 1)
        server_module.CLEANUP_INTERVAL_SECONDS = 0.05
        stop_event = threading.Event()
        worker = threading.Thread(target=server_module.cleanup_worker, args=(stop_event,), daemon=True)
        worker.start()
        deadline = time.time() + 1
        target = server_module.UPLOAD_DIR / expired_name
        while target.exists() and time.time() < deadline:
            time.sleep(0.02)
        stop_event.set()
        worker.join(timeout=1)
        self.assertFalse(target.exists())

    def test_access_code_uses_short_lived_download_token(self):
        server_module.ACCESS_CODE = "sample-access-code"
        self.insert_disk_file("signed-file")
        with server_module.db() as conn:
            row = conn.execute("SELECT * FROM items WHERE id = 'signed-file'").fetchone()
        download_url = server_module.item_to_dict(row)["downloadUrl"]

        self.assertNotIn(server_module.ACCESS_CODE, download_url)
        self.assertNotIn("code=", download_url)
        self.assertIn("token=", download_url)
        bare_path = urlparse(download_url).path
        self.assertEqual(self.request("GET", bare_path)[0], 401)
        self.assertEqual(self.request("GET", download_url)[0], 200)

    def test_download_supports_single_byte_ranges(self):
        self.insert_disk_file()
        status, headers, payload = self.request(
            "GET",
            "/download/disk-file",
            headers={"Range": "bytes=2-5"},
        )
        self.assertEqual(status, 206)
        self.assertEqual(payload, b"2345")
        self.assertEqual(headers["accept-ranges"], "bytes")
        self.assertEqual(headers["content-range"], "bytes 2-5/10")

        status, headers, payload = self.request(
            "GET",
            "/download/disk-file",
            headers={"Range": "bytes=99-100"},
        )
        self.assertEqual(status, 416)
        self.assertEqual(headers["content-range"], "bytes */10")
        self.assertEqual(payload, b"")

    def test_file_upload_uses_csrf_and_releases_disk_reservation(self):
        server_module.MEMORY_STORE_ENABLED = False
        boundary = "test-boundary"
        file_content = b"uploaded-content"
        body = (
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="file"; filename="upload.txt"\r\n'
            "Content-Type: text/plain\r\n\r\n"
        ).encode() + file_content + (
            f"\r\n--{boundary}\r\n"
            'Content-Disposition: form-data; name="expiresInSeconds"\r\n\r\n'
            f"1800\r\n--{boundary}--\r\n"
        ).encode()

        status, _, payload = self.request(
            "POST",
            "/api/upload",
            body=body,
            headers={
                "Content-Type": f"multipart/form-data; boundary={boundary}",
                "Content-Length": str(len(body)),
                "X-CSRF-Token": server_module.CSRF_TOKEN,
            },
        )
        self.assertEqual(status, 201, payload)
        self.assertEqual(server_module.storage_reservation_info(), (0, 0))
        self.assertEqual(server_module.IN_FLIGHT_UPLOAD_NAMES, set())
        with server_module.db() as conn:
            row = conn.execute("SELECT * FROM items WHERE filename = 'upload.txt'").fetchone()
        self.assertIsNotNone(row)
        self.assertEqual((server_module.UPLOAD_DIR / row["stored_name"]).read_bytes(), file_content)

    def test_upload_download_hashes_match_at_stream_boundaries(self):
        server_module.available_memory_bytes = lambda: 100 * 1024 ** 3
        chunk_size = server_module.STREAM_CHUNK_BYTES
        for use_memory in (False, True):
            server_module.MEMORY_STORE_ENABLED = use_memory
            for size in (chunk_size - 1, chunk_size, chunk_size + 1, 2 * chunk_size + 1):
                with self.subTest(memory=use_memory, size=size):
                    content = b"X" * size
                    status, _, payload = self.upload_files([content])
                    self.assertEqual(status, 201, payload)
                    item = json.loads(payload)["items"][0]
                    self.assertEqual(item["storageBackend"], "memory" if use_memory else "disk")
                    status, _, downloaded = self.request("GET", item["downloadUrl"])
                    self.assertEqual(status, 200)
                    self.assertEqual(item["size"], size)
                    self.assertEqual(len(downloaded), size)
                    self.assertEqual(hashlib.sha256(downloaded).digest(), hashlib.sha256(content).digest())

    def test_interrupted_upload_removes_current_partial_file(self):
        server_module.MEMORY_STORE_ENABLED = False
        body, headers = multipart_body([b"X" * (2 * server_module.STREAM_CHUNK_BYTES)], complete=False)
        connection = http.client.HTTPConnection(*self.http_server.server_address, timeout=3)
        try:
            connection.request("POST", "/api/upload", body, headers)
            connection.sock.shutdown(socket.SHUT_WR)
            response = connection.getresponse()
            response.read()
            self.assertEqual(response.status, 413)
        finally:
            connection.close()
        self.assert_no_upload_leftovers()

    def test_disk_full_cleans_current_and_previous_files(self):
        server_module.MEMORY_STORE_ENABLED = False
        original_reader = server_module.ClipboardHandler.read_part_to_file
        calls = []

        def disk_full(handler, target, *args):
            calls.append(target)
            if len(calls) == 2:
                target.write_bytes(b"partial write")
                raise OSError(errno.ENOSPC, "injected disk full")
            return original_reader(handler, target, *args)

        with patch.object(server_module.ClipboardHandler, "read_part_to_file", disk_full):
            status, _, payload = self.upload_files([b"first file", b"second file"])
        self.assertEqual(status, 507, payload)
        self.assertEqual(len(calls), 2)
        self.assert_no_upload_leftovers()

    def test_failed_upload_releases_storage_before_sending_response(self):
        app = server_module
        app.available_memory_bytes = lambda: 64 * 1024 ** 3
        send_error = app.ClipboardHandler.send_error_json
        snapshots = []

        def observe(handler, status, message):
            snapshots.append((status, set(app.IN_FLIGHT_UPLOAD_NAMES), app.storage_reservation_info()))
            return send_error(handler, status, message)

        with patch.object(app.ClipboardHandler, "send_error_json", observe):
            for memory in (False, True):
                app.MEMORY_STORE_ENABLED = memory
                with patch.object(app, "MAX_UPLOAD_BYTES", 1024):
                    self.assertEqual(self.upload_files([b"x" * 1025])[0], 413)
            app.MEMORY_STORE_ENABLED = False
            for error, expected in ((OSError(errno.ENOSPC, "full"), 507), (OSError("write"), 500)):
                with patch.object(app.ClipboardHandler, "read_part_to_file", side_effect=error):
                    self.assertEqual(self.upload_files([b"disk"])[0], expected)
            app.MEMORY_STORE_ENABLED = True
            with patch.object(app.ClipboardHandler, "read_part_to_buffer", side_effect=MemoryError()):
                self.assertEqual(self.upload_files([b"memory"])[0], 503)
        self.assertEqual(snapshots, [(code, set(), (0, 0)) for code in (413, 413, 507, 500, 503)])
        self.assert_no_upload_leftovers()

    def test_long_names_keep_extension_in_list_and_download(self):
        app = server_module
        app.available_memory_bytes = lambda: 64 * 1024 ** 3
        for memory in (False, True):
            app.MEMORY_STORE_ENABLED = memory
            for stem, suffix in (("a" * 160, ".xlsx"), ("资料" * 95, ".PDF"), ("b" * 200, ".tar.gz")):
                with self.subTest(memory=memory, suffix=suffix):
                    body, headers = multipart_body([b"data"])
                    body = body.replace(b"file-0.bin", (stem + suffix).encode())
                    headers["Content-Length"] = str(len(body))
                    status, _, response = self.request("POST", "/api/upload", body, headers)
                    self.assertEqual(status, 201)
                    item = json.loads(response)["items"][0]
                    name = item["filename"]
                    self.assertLessEqual(len(name), 160)
                    self.assertLessEqual(len(name.encode()), 255)
                    self.assertTrue(name.endswith(suffix))
                    self.assertTrue(name.startswith(stem[0]))
                    listed = json.loads(self.request("GET", "/api/items")[2])["items"][0]
                    self.assertEqual(listed["filename"], name)
                    status, headers, data = self.request("GET", item["downloadUrl"])
                    self.assertEqual((status, data), (200, b"data"))
                    encoded = headers["content-disposition"].split("filename*=UTF-8''")[1]
                    self.assertEqual(unquote(encoded), name)

    def test_filename_limit_keeps_short_and_extensionless_names_safe(self):
        safe = server_module.safe_filename
        self.assertEqual(safe("report.v1.xlsx"), "report.v1.xlsx")
        self.assertEqual(safe("x" * 156 + ".pdf"), "x" * 156 + ".pdf")
        self.assertEqual(safe("a" * 180), "a" * 160)
        self.assertEqual(safe("../file.\r\nzip"), "file.zip")
        self.assertEqual(safe(" . "), "download")
        self.assertLessEqual(len(safe("a." + "x" * 200)), 160)

    def test_over_size_upload_removes_partial_file(self):
        server_module.MEMORY_STORE_ENABLED = False
        with patch.object(server_module, "MAX_UPLOAD_BYTES", 1024):
            status, _, payload = self.upload_files([(b"X" * 511 + b"\n") * 4])
        self.assertEqual(status, 413, payload)
        self.assert_no_upload_leftovers()

    def test_same_second_items_keep_the_newest_insert(self):
        now = int(time.time())
        with server_module.db() as conn:
            conn.executemany(
                "INSERT INTO items (id, kind, text, size, created_at) VALUES (?, 'text', 'old', 3, ?)",
                [(f"old-{index}", now) for index in range(server_module.MAX_ITEMS)],
            )
        with patch.object(server_module.time, "time", return_value=now):
            status, _, payload = self.request("POST", "/api/text", json.dumps({"content": "new text"}).encode(), {
                "Content-Type": "application/json", "X-CSRF-Token": server_module.CSRF_TOKEN,
            })
        self.assertEqual(status, 201, payload)
        new_id = json.loads(payload)["item"]["id"]
        status, _, payload = self.request("GET", "/api/items")
        self.assertEqual(status, 200)
        items = json.loads(payload)["items"]
        self.assertEqual(len(items), server_module.MAX_ITEMS)
        self.assertEqual(items[0]["id"], new_id)
        self.assertNotIn("old-0", {item["id"] for item in items})

    def test_batch_at_retention_limit_keeps_every_new_file(self):
        server_module.MEMORY_STORE_ENABLED = False
        with patch.object(server_module, "MAX_ITEMS", 3), \
             patch.object(server_module.time, "time", return_value=int(time.time())):
            old_name = self.insert_disk_file("old-file")
            contents = [b"first", b"second", b"third"]
            status, _, payload = self.upload_files(contents)
            self.assertEqual(status, 201, payload)
            items = json.loads(payload)["items"]
            self.assertEqual(len(items), 3)
            for item, content in zip(items, contents):
                status, _, downloaded = self.request("GET", item["downloadUrl"])
                self.assertEqual(status, 200)
                self.assertEqual(downloaded, content)
            status, _, payload = self.request("GET", "/api/items")
            self.assertEqual(status, 200)
            self.assertEqual([item["id"] for item in json.loads(payload)["items"]],
                             [item["id"] for item in reversed(items)])
            self.assertFalse((server_module.UPLOAD_DIR / old_name).exists())

    def test_over_limit_batch_is_rejected_without_evicting_existing_data(self):
        old_name = self.insert_disk_file("existing-file")
        server_module.available_memory_bytes = lambda: 100 * 1024 ** 3
        with patch.object(server_module, "MAX_ITEMS", 2):
            for use_memory in (False, True):
                with self.subTest(memory=use_memory):
                    server_module.MEMORY_STORE_ENABLED = use_memory
                    status, _, payload = self.upload_files([b"first", b"second", b"third"])
                    self.assertEqual(status, 413, payload)
                    self.assertEqual([path.name for path in server_module.UPLOAD_DIR.iterdir()], [old_name])
                    self.assertEqual(server_module.MEMORY_FILES, {})
                    self.assertEqual(server_module.IN_FLIGHT_UPLOAD_NAMES, set())
                    self.assertEqual(server_module.storage_reservation_info(), (0, 0))
                    with server_module.db() as conn:
                        self.assertEqual([row[0] for row in conn.execute("SELECT id FROM items")], ["existing-file"])

    def test_zero_retention_limit_lists_all_items(self):
        self.insert_disk_file()
        with patch.object(server_module, "MAX_ITEMS", 0):
            status, _, payload = self.request("GET", "/api/items")
        self.assertEqual(status, 200)
        self.assertEqual(len(json.loads(payload)["items"]), 1)

    def test_slow_list_response_does_not_block_another_client(self):
        send_started = threading.Event()
        release_send = threading.Event()
        original_send = server_module.ClipboardHandler.send_json

        def slow_send(handler, payload, *args):
            if handler.path == "/api/items":
                send_started.set()
                if not release_send.wait(5):
                    raise RuntimeError("response gate timed out")
            return original_send(handler, payload, *args)

        with patch.object(server_module.ClipboardHandler, "send_json", slow_send), \
             ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(self.request, "GET", "/api/items")
            try:
                self.assertTrue(send_started.wait(2))
                status, _, payload = self.request("POST", "/api/text", json.dumps({"content": "not blocked"}).encode(), {
                    "Content-Type": "application/json", "X-CSRF-Token": server_module.CSRF_TOKEN,
                })
                self.assertEqual(status, 201, payload)
            finally:
                release_send.set()
            self.assertEqual(future.result(timeout=3)[0], 200)

    def test_success_and_error_responses_release_write_transactions(self):
        self.insert_disk_file("permanent-file")
        original_send = server_module.ClipboardHandler.send_json
        lock_errors = []

        def check_lock(handler, payload, *args):
            probe = sqlite3.connect(server_module.DB_PATH, timeout=0)
            try:
                probe.execute("BEGIN IMMEDIATE")
                probe.rollback()
            except sqlite3.Error as exc:
                lock_errors.append((handler.path, str(exc)))
            finally:
                probe.close()
            return original_send(handler, payload, *args)

        cases = (
            ("GET", "/api/items", None, 200),
            ("POST", "/api/text", {"content": "test"}, 201),
            ("POST", "/api/items/missing/extend", {"seconds": 1800}, 404),
            ("POST", "/api/items/permanent-file/extend", {"seconds": 1800}, 409),
            ("DELETE", "/api/items/missing", None, 404),
            ("DELETE", "/api/items/permanent-file", None, 200),
            ("POST", "/api/clear", None, 200),
        )
        with patch.object(server_module.ClipboardHandler, "send_json", check_lock):
            for method, path, data, expected_status in cases:
                status, _, payload = self.request(method, path, json.dumps(data).encode() if data else b"", {
                    "Content-Type": "application/json", "X-CSRF-Token": server_module.CSRF_TOKEN,
                })
                self.assertEqual(status, expected_status, payload)
        self.assertEqual(lock_errors, [])

    def test_expiry_cleanup_waits_for_extension_to_commit(self):
        for backend in ("disk", "memory"):
            with self.subTest(backend=backend):
                self.check_extension_cleanup_race(backend)

    def check_extension_cleanup_race(self, backend):
        item_id = f"race-{backend}"
        expiry = int(time.time()) + 100
        content = b"keep this file"
        stored_name = self.insert_disk_file(item_id, content, expiry)
        if backend == "memory":
            server_module.MEMORY_FILES[item_id] = {"data": bytearray(content), "size": len(content)}
            with server_module.db() as conn:
                conn.execute("UPDATE items SET storage_backend='memory', stored_name=NULL WHERE id=?", (item_id,))
            (server_module.UPLOAD_DIR / stored_name).unlink()

        clock = [expiry - 1]
        update_ready = threading.Event()
        release_update = threading.Event()
        cleanup_started = threading.Event()
        cleanup_queries = []
        original_db = server_module.db

        class ObservedConnection:
            def __init__(self, conn):
                self.conn = conn

            def __getattr__(self, name):
                return getattr(self.conn, name)

            def execute(self, sql, parameters=()):
                if threading.current_thread().name.startswith("cleanup-regression"):
                    cleanup_queries.append(sql)
                    cleanup_started.set()
                cursor = self.conn.execute(sql, parameters)
                if sql.startswith("UPDATE items SET expires_at"):
                    update_ready.set()
                    if not release_update.wait(5):
                        raise RuntimeError("extension gate timed out")
                return cursor

        @contextmanager
        def observed_db():
            with original_db() as conn:
                yield ObservedConnection(conn)

        with patch.object(server_module, "db", observed_db), \
             patch.object(server_module.time, "time", side_effect=lambda: clock[0]), \
             ThreadPoolExecutor(max_workers=1) as requests, \
             ThreadPoolExecutor(max_workers=1, thread_name_prefix="cleanup-regression") as cleaners:
            extension = requests.submit(self.request, "POST", f"/api/items/{item_id}/extend",
                                        json.dumps({"seconds": 1800}).encode(), {
                                            "Content-Type": "application/json",
                                            "X-CSRF-Token": server_module.CSRF_TOKEN,
                                        })
            cleanup = None
            try:
                self.assertTrue(update_ready.wait(2))
                clock[0] = expiry
                cleanup = cleaners.submit(server_module.cleanup_storage_once)
                self.assertTrue(cleanup_started.wait(2))
                self.assertEqual(cleanup_queries[0], "BEGIN IMMEDIATE")
                if backend == "disk":
                    self.assertTrue((server_module.UPLOAD_DIR / stored_name).exists())
                else:
                    self.assertIn(item_id, server_module.MEMORY_FILES)
            finally:
                release_update.set()
            status, _, payload = extension.result(timeout=3)
            self.assertEqual(status, 200, payload)
            self.assertEqual(json.loads(payload)["item"]["expiresAt"], expiry + 1800)
            cleanup.result(timeout=3)
            with server_module.db() as conn:
                self.assertEqual(conn.execute("SELECT expires_at FROM items WHERE id=?", (item_id,)).fetchone()[0],
                                 expiry + 1800)
            status, _, downloaded = self.request("GET", f"/download/{item_id}")
            self.assertEqual(status, 200)
            self.assertEqual(downloaded, content)


if __name__ == "__main__":
    unittest.main()
