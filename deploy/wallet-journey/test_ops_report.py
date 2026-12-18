from unittest.mock import patch
from unittest import TestCase
import base64
import json
import ops_report as ops


def token(role):
    payload = dict(type='ops_admin',role=role,sub='synthetic',exp=4000000000)
    return 'Bearer a.'+base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip('=')+'.z'


class Ops(TestCase):
    @patch.object(ops.http.client, 'HTTPConnection')
    def test_only_verified_admin(self, client):
        response = client.return_value.getresponse.return_value
        response.status = 200
        response.getheader.return_value = 'application/json; charset=utf-8'
        self.assertEqual(ops.check(''),401)
        self.assertEqual(ops.check(token('demo')),403)
        self.assertEqual(ops.check(token(None)),403)
        self.assertEqual(ops.check(token('admin')),200)
        response.getheader.return_value = 'text/html'
        self.assertEqual(ops.check(token('admin')),503)
        for status in (401,403,302,500):
            response.status = status
            self.assertNotEqual(ops.check(token('admin')),200)
        client.return_value.request.side_effect=TimeoutError
        self.assertEqual(ops.check(token('admin')),503)
