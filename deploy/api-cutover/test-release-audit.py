import runpy
import unittest
from pathlib import Path

audit=runpy.run_path(str(Path(__file__).with_name('release-audit.py')))
class Audit(unittest.TestCase):
    def test_pinned_release(self):
        v=dict(source='a',schema='b',guards='c',shared=True,image='d',revision=True,restarts=0)
        facts={'services':{'api':v}}
        config={'expected':{'api':dict(v)}}
        self.assertEqual(audit['issues'](facts,config),[])
        for key in v:
            bad=dict(v)
            bad[key]=not v[key]
            self.assertTrue(audit['issues']({'services':{'api':bad}},config),key)
        self.assertTrue(audit['issues'](facts,{}))
    def test_cutover_reserves_standby_and_monitor_slots(self):
        for used,errors in [(77,0),(78,1),(100,1)]:
            facts=dict(services={},connections=dict(total=used,capacity=100,reserved=3))
            self.assertEqual(len(audit['issues'](facts,{})),errors)
    def test_connection_totals(self):
        rows=[dict(ip=ip,n=2,idle=1,capacity=9) for ip in ('a','b',None)]
        s=audit['summarize'](rows,{'a':'serving','b':'standby'})
        self.assertEqual((s['total'],s['capacity'],s['standby_idle'],s['other']),(6,9,1,2))

if __name__=='__main__':
    unittest.main()
