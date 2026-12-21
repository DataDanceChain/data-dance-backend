import unittest,guard
from unittest.mock import patch
import ops_report

class Guard(unittest.TestCase):
    def test_summary(self):
        line = b'POST /api/auth/web3auth-login '
        sample = guard.api_summary([line+b'201 810.3 ms - x']*10+[line+b'200 21 ms - x', line+b'503 2 ms - x', b'POST /secret 501 23 ms - x'],0)
        self.assertEqual(sample['errors'],1)
        self.assertEqual(sample['returning'],{'n':1,'p50Ms':21})
        self.assertEqual(guard.api_warnings(sample),['new_account_slow'])
        self.assertNotIn('secret',str(sample))
    def test_missing(self):
        self.assertEqual(guard.signals(dict(database={'status':'error'},login=None,api=None)),
                         ['api_unavailable','database_unavailable','login_unavailable'])
    def test_unauthorized_worker(self):
        with self.assertRaises(ValueError): guard.collect('other',0)
    @patch.object(ops_report,'GUARD')
    def test_stale(self,p):
        p.stat.return_value.st_mtime=0
        self.assertIsNone(ops_report.guard_summary())
        p.read_text.assert_not_called()
        p.stat.return_value.st_mtime=ops_report.time.time()-1
        p.read_text.return_value='{"at":"now","warnings":["test"],"login":{"comparisons":{}}, "database":{"plans":{}}}'
        self.assertEqual(ops_report.guard_summary(),{'at':'now','warnings':['test'],'comparable':False})
