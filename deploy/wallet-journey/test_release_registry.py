import json
import tempfile
import unittest
from pathlib import Path
from release_registry import registry
from test_summarize import T, RELEASE, event
from test_login_report import record, NEXT
import login_report as l


class Reports(unittest.TestCase):
    def test_registry_only_activated_receipts(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            native = root/'wallet-journey/native-releases'
            native.mkdir(parents=True)
            (native.parent/'releases.txt').write_text(RELEASE)
            folder = root/'web-releases/wallet-qa'
            folder.mkdir(parents=True)
            (folder/'plan.json').write_text(json.dumps(dict(source=NEXT)))
            self.assertEqual(registry(root), ([RELEASE], {}))
            (folder/'active').touch()
            (folder/'cutover.code').write_text('1')
            self.assertEqual(registry(root), ([RELEASE], {}))
            (folder/'cutover.code').write_text('0')
            self.assertEqual(registry(root), ([RELEASE,NEXT], {}))
            (native/'release.json').write_text(json.dumps(dict(release=NEXT,platform='ios',version='2.0.25',build='40')))
            self.assertEqual(registry(root)[1],{('ios',NEXT):{('2.0.25','40')}})

    def test_sparse_groups_and_late_metadata_are_deduplicated(self):
        lines=[]
        for n,src,sha in [(1,'app_store',NEXT),(2,'testflight',NEXT),(3,'unknown','f'*40)]:
            def step(stage,**kw):
                return event(n,stage,T,platform='ios',channel='google',release=sha,**kw)
            lines.append(record(step('login_action'),step('login_action',appVersion='2.0.25',appBuild='40',installSource=src),
                                step('wallet_ready')))
        state,reasons=l.read(lines,T,T+l.HOUR,[NEXT])
        public=l.PublicDay(T,[NEXT],{('ios',NEXT):{('2.0.25','40')}})
        rows=l.reduce(state,reasons,T,T+l.HOUR,T+l.HOUR,l.HOUR,(None,None,None),public,True)['rows']
        self.assertEqual({r['installSource'] for r in rows},{'app_store','testflight','unknown'})
        self.assertEqual(sum(r['counts']['success'] for r in rows),3)
        data=public.export()
        self.assertEqual(public.summary('all','all',-1)['funnel']['attempts'],3)
        self.assertEqual([v['id'] for v in data['versions']],['bbbbbbbb@2.0.25+40','unrecognized'])
        self.assertNotIn('testflight',json.dumps(data))
        self.assertNotIn(NEXT,json.dumps(data))
        self.assertEqual(len(data['versions'][0]['groups'][0]['hours']),1)
        self.assertEqual(len(l.reduce(state,reasons,T,T+l.HOUR,T+l.HOUR,l.HOUR,(None,None,None))['rows']),2)

    def test_malformed_or_conflicting_source(self):
        state=l.m.Journeys([NEXT])
        for src in ['play','apk','app_store']:
            state.event(event(1,'login_action',platform='android',release=NEXT,installSource=src), T)
        self.assertEqual(state.invalid_rows,1)
        self.assertEqual(next(iter(state.installs.values()))['installSource'],'unknown')
        state.prune(T+1)
        self.assertFalse(state.installs)

    def test_native_distribution(self):
        import hashlib
        import zipfile
        from release_registry import from_archive
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root/'wallet-journey').mkdir()
            (root/'wallet-journey/releases.txt').write_text(RELEASE)
            downloads = root/'downloads'
            downloads.mkdir()
            apk = downloads/'datadance-wallet-2.0.25-40.apk'
            (downloads/'latest.apk').symlink_to(apk)
            for env in ['test', 'production']:
                marker = dict(apiEnv=env, nativeJourney=dict(v2=True, diagnostics=True, release=NEXT))
                with zipfile.ZipFile(apk,'w') as z:
                    z.writestr('assets/public/ddc-build.json', json.dumps(marker))
                digest = hashlib.sha256(apk.read_bytes()).hexdigest()
                receipt = dict(versionName='2.0.25', versionCode=40, sha256=digest)
                (downloads/'android-latest.json').write_text(json.dumps(receipt))
                self.assertEqual(NEXT in registry(root)[0],env=='production')
            self.assertEqual(registry(root)[1],{('android', NEXT):{('2.0.25','40')}})
            (downloads/'android-latest.json').write_text(json.dumps(dict(receipt,sha256='0'*64)))
            self.assertEqual(registry(root),([RELEASE],{}))
            ipa = root/'a.ipa'
            with zipfile.ZipFile(ipa,'w') as z:
                z.writestr('Payload/App.app/public/ddc-build.json',json.dumps(marker))
            self.assertEqual(from_archive(ipa,'ios','2.0.25','40',
                             hashlib.sha256(ipa.read_bytes()).hexdigest())['release'], NEXT)
