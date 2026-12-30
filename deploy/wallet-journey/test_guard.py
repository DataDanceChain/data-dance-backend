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
                         ['api_unavailable','database_unavailable','login_unavailable','web/24h/lcp_missing'])

    def test_lcp_coverage_is_separate_from_latency(self):
        snapshot = dict(database={'status':'ok'}, api=guard.api_summary([],0), login={'alerts':[]})
        for pages, expected in [
            ({'platforms':{}}, ['web/24h/lcp_missing']),
            ({'platforms':{'web':{'n':19,'p75Ms':None}}}, ['web/24h/lcp_insufficient']),
            ({'platforms':{'web':{'n':20,'p75Ms':2500}}}, []),
            ({'partial':True}, ['lcp_partial_window']),
            ({'overflow':True,'partial':True}, ['lcp_overflow']),
        ]:
            with self.subTest(pages=pages):
                self.assertEqual(guard.signals(dict(snapshot,lcp24h=pages)), expected)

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

class CurrentChecks(unittest.TestCase):
    def check_rows(self, *rows):
        from test_login_alerts import T, SPAN
        return guard.current_checks(rows,T+2*SPAN,6)

    def test_unpaired_slow_and_sparse(self):
        from test_login_alerts import row
        slow = dict(samples=50, p50Ms=8000, p90Ms=20000,
                    phaseMedians={'authReply':[20,8000],'otpSend':[19,5000]})
        out = self.check_rows(row(1, **slow))
        self.assertEqual(len(out),3)
        self.assertNotIn('private',str(out))
        self.assertEqual(out,self.check_rows(row(0,**slow), row(1,**slow)))
        self.assertFalse(self.check_rows(row(1,samples=19,p50Ms=11000,p90Ms=23000)))

    def test_classification_and_missing_are_distinct(self):
        from test_login_alerts import row
        out = self.check_rows(row(1,channel='unknown', release='unrecognized',
                                  counts=dict(failed=53,noTerminal=47)))
        self.assertEqual(out['android/all/6h/unclassifiedFailures'],dict(hits=53,total=53))
        self.assertEqual(out['android/all/6h/missing'],dict(hits=47,total=100))
        self.assertEqual(out['android/all/6h/unclassifiedRelease']['hits'],100)
        self.assertFalse(self.check_rows(row(1,counts=dict(cancelled=100))))
        self.assertFalse(self.check_rows(row(1,attempts=29,counts=dict(noTerminal=29))))
        self.assertNotIn('sensitive',str(self.check_rows(row(1,release='sensitive'))))

    def test_recent_receipts_only(self):
        from types import SimpleNamespace
        state = SimpleNamespace(flows={})
        now = 3*guard.HOUR
        self.assertTrue(guard.stale_actions(state,now))
        state.flows['private']={'login_action':(None,guard.HOUR,False)}
        self.assertFalse(guard.stale_actions(state,now))
        self.assertTrue(guard.stale_actions(state,now+1))
        snap = dict(database={'status':'ok'},api=guard.api_summary([],0),
                    lcp24h={'platforms':{'web':{'n':20,'p75Ms':1000}}},
                    login=dict(alerts=[], staleActions=True,currentChecks={'slow':{}}))
        self.assertEqual(guard.signals(snap),['login_actions_stale_or_quiet','slow'])


class ContainerChecks(unittest.TestCase):
    @patch.object(guard.subprocess, 'check_output')
    def test_recovered_container_and_replacement(self, inspect):
        inspect.return_value = '2026-12-30T08:49:51.805081293Z true 5 false'
        now = guard.api_container('ddc-pool-145e40a-api')
        self.assertNotIn('.Config', str(inspect.call_args))
        self.assertEqual(guard.lifecycle_warnings(now, None), ['api_container_restarted'])
        self.assertEqual(guard.lifecycle_warnings(now, now), [])
        old = dict(now, created='earlier', restarts=8)
        self.assertEqual(guard.lifecycle_warnings(now, old), ['api_container_restarted'])
        self.assertEqual(guard.lifecycle_warnings(dict(now, restarts=6), now), ['api_container_restarted'])
        self.assertEqual(guard.lifecycle_warnings(dict(now, running=False, oom=True), now),
                         ['api_container_stopped','api_container_oom'])

    @patch.object(guard.subprocess, 'check_output')
    def test_missing_is_not_healthy(self, inspect):
        with self.assertRaises(ValueError):
            guard.api_container('--help')
        inspect.assert_not_called()
        inspect.return_value = 'invalid'
        self.assertIsNone(guard.api_container('ddc-pool-145e40a-api'))
        inspect.side_effect = guard.subprocess.TimeoutExpired('docker', 4)
        self.assertIsNone(guard.api_container('ddc-pool-145e40a-api'))
        self.assertEqual(guard.lifecycle_warnings(None, None), ['api_container_unavailable'])
