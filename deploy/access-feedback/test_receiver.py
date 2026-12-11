import base64
import contextlib
import http.client
import io
import json
import os
from pathlib import Path
import socket
import tempfile
import threading
import unittest
import uuid

from PIL import Image

import receiver as r


def manual(**fields):
    return {"id": str(uuid.uuid4()), "flow": "wallet", "category": "no_return", "reason": "callback", **fields}


def auto(**fields):
    return {"id": str(uuid.uuid4()), "kind": "auto", "flow": "guide", "reason": "slow",
            "browser": "safari", "device": "ios", "host": "wechat", **fields}


def validated(fields):
    return r.validate(r.parse(json.dumps(fields).encode()))


def jpeg():
    out = io.BytesIO()
    image = Image.new("RGB", (32, 32), (80, 90, 100))
    exif = Image.Exif()
    exif[270] = "synthetic-metadata"
    image.save(out, format="JPEG", exif=exif)
    return out.getvalue()


class Tests(unittest.TestCase):
    def setUp(self):
        self.store = r.Storage(":memory:", max_rows=2)
        self.addCleanup(self.store.db.close)

    def reject(self, fields, status=400):
        with self.assertRaises(r.Reject) as raised:
            validated(fields)
        self.assertEqual(raised.exception.status, status)

    def test_persistent_retry_and_conflict(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/"feedback.sqlite"
            a = manual(description="The callback screen stayed blank.", release="e05534b")
            s = r.Storage(path)
            self.assertEqual(s.put(validated(a), 1_800_000_000), 201)
            s.db.close()
            s = r.Storage(path)
            self.addCleanup(s.db.close)
            self.assertEqual(s.put(validated(a), 1_800_000_001), 204)
            with self.assertRaises(r.Reject) as error:
                s.put(validated(dict(a, category="blank")), 1_800_000_001)
            self.assertEqual(error.exception.status, 409)

    def test_clear_credential_and_identity_data(self):
        for desc in ["user@example.test","access_token=example","验证码：123456","0x"+"a"*40,
                     "Bearer xyz", "https://example.test/?code=abc", "1234 5678 1234 5678"]:
            self.reject(manual(description=desc))
        for k in ["email","headers","walletAddress","token","events","screenshotUrl"]:
            self.reject(manual(**{k:"test"}))
        self.reject(manual(description="a"*401))
        self.reject(manual(release="main"))
        self.reject(manual(id=str(uuid.uuid1())))

    def test_jpeg_pixels_only(self):
        data=jpeg()
        assay=manual(screenshot=base64.b64encode(data).decode())
        record=validated(assay)
        self.assertEqual(self.store.put(record, 10),201)
        blob=self.store.db.execute("SELECT image FROM feedback").fetchone()[0]
        self.assertNotIn(b"synthetic-metadata",blob)
        with Image.open(io.BytesIO(blob)) as image:
            image.load()
            self.assertEqual(image.size,(32,32))
            self.assertFalse(image.getexif())
        for val in ["%%%","data:image/jpeg;base64,"+assay["screenshot"],base64.b64encode(b"bad").decode()]:
            self.reject(manual(screenshot=val))
        self.reject(manual(screenshot="A"*(4*((r.MAX_IMAGE+2)//3)+4)),413)

    def test_auto_and_manual_boundaries(self):
        for elapsed in [None, 0, 86400000]:
            vals={} if elapsed is None else {"elapsedMs":elapsed}
            self.assertEqual(self.store.put(validated(auto(**vals)),100),201)
        for opts in [{"elapsedMs":False},{"elapsedMs":-1},{"elapsedMs":86400001},{"description":"x"},
                     {"screenshot":"AA=="},{"device":"iPhone Air"},{"flow":"email", "url":"https://a"},
                     {"reason":"cancelled"},{"release":"x@y.test"}]:
            self.reject(auto(**opts))
        self.assertEqual(self.store.db.execute("SELECT elapsed_ms FROM automatic ORDER BY rowid").fetchall(),[(None,),(0,),(86400000,)])

    def test_connection_reason_is_auto_only(self):
        self.assertEqual(self.store.put(validated(auto(reason="connection")),100),201)
        row=self.store.db.execute("SELECT reason,elapsed_ms FROM automatic").fetchone()
        self.assertEqual(row,("connection",None))
        self.reject(manual(reason="connection"))
        self.reject(auto(reason="connected"))

    def test_separate_caps_and_retention(self):
        for _ in range(2):
            self.store.put(validated(manual()), 100)
        with self.assertRaises(r.Reject) as error:
            self.store.put(validated(manual()),101)
        self.assertEqual(error.exception.status,503)
        self.assertEqual(self.store.put(validated(auto()),101),201)
        self.store.purge(101+86400)
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM automatic").fetchone()[0],0)
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM feedback").fetchone()[0],2)
        self.store.purge(100+r.RETENTION)
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM feedback").fetchone()[0],0)

    def test_rate_limits_separate_windows(self):
        lim=r.RateLimit()
        for _ in range(3):
            lim.check("2001:db8::1",True,12)
        with self.assertRaises(r.Reject) as err: lim.check("2001:db8::2",True,13)
        self.assertEqual(err.exception.status,429)
        lim.check("2001:db8::2",False,13)
        lim.check("2001:db8::2",True,301)

    def test_actual_unix_http(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=str(Path(tmp)/"collector.sock")
            server=r.Server(path,r.Handler)
            server.limiter=r.RateLimit()
            server.next_cleanup=float("inf")
            def run():
                server.storage=r.Storage(str(Path(tmp)/"reports.sqlite"))
                try: server.serve_forever(poll_interval=.01)
                finally: server.storage.db.close()
            worker=threading.Thread(target=run);worker.start()
            try:
                def send(method,payload=b"",origin=r.ORIGIN,mime="application/json",length=None):
                    h=http.client.HTTPConnection("localhost");h.sock=socket.socket(socket.AF_UNIX)
                    h.sock.connect(path)
                    with contextlib.closing(h):
                        h.request(method,r.ROUTE,body=payload,headers={"Origin":origin,"Content-Type":mime,
                                                                       "X-DDC-Feedback-Source":"127.0.0.1",
                                                                       "Content-Length":str(len(payload) if length is None else length)})
                        reply=h.getresponse();reply.read()
                        return reply.status,reply.getheader("Access-Control-Allow-Origin")
                item=json.dumps(manual(screenshot=base64.b64encode(jpeg()).decode())).encode()
                self.assertEqual(send("OPTIONS"),(204,r.ORIGIN));self.assertEqual(send("GET")[0],405)
                self.assertEqual(send("POST",item,"https://example.test"),(403,None))
                self.assertEqual(send("POST",item,mime="text/plain")[0],415)
                self.assertEqual(send("POST",length=r.MAX_BODY+1)[0],413)
                self.assertEqual(send("POST",item)[0],201);self.assertEqual(send("POST",item)[0],204)
                self.assertEqual(send("POST",b'{"id":1,"id":2}')[0],400)
                self.assertEqual(send("POST",json.dumps(auto()).encode())[0],201)
            finally:
                server.shutdown();worker.join();server.server_close()


if __name__ == "__main__":
    unittest.main()
