import json
import unittest
import login_report as report
import summarize as m
from test_summarize import event, T, RELEASE

NEXT = 'b' * 40


def record(*events, reasons=None, receipt=T):
    payload = {'event': 'wallet_journey_timing', 'events': events,
               'loginFailures': reasons or [], 'private': 'not-for-report'}
    return (m.date(receipt) + ' ' + json.dumps(payload)).encode()


def rows(lines, filters=(None, None, None), asof=T + m.WAIT):
    state, reasons = report.read(lines, T, asof, [RELEASE, NEXT])
    result = report.reduce(state, reasons, T, asof, asof, report.HOUR, filters)
    dumped = json.dumps(result)
    assert 'not-for-report' not in dumped and 'b7bfeaf4-' not in dumped
    return result['rows']


class ReportTests(unittest.TestCase):

    def test_session_rows_are_private_and_never_create_login_attempts(self):
        request = 'adb90128-3328-4942-aeef-a021c18d22c4'
        def mark(n, stage, delta=0, **meta):
            return event(n, stage, T + delta, platform='android', release=RELEASE,
                         channel='unknown', visibility='visible', **meta)

        lines = [record(mark(1, 'login_action'), mark(1, 'wallet_ready', 30))]
        baseline = rows(lines)
        for n, entry, result in [(2, 'session_start', 'session_verified'),
                                 (3, 'session_retry', 'session_error'),
                                 (4, 'session_reconnect', 'session_denied')]:
            lines.append(record(mark(n, entry), mark(n, 'session_preview', 5),
                                mark(n, result, 20, requestId=request)))
        for n, outcome in enumerate(sorted(m.RESTORE_RESULTS), 5):
            lines.append(record(mark(n, 'session_start'), mark(n, 'session_verified', 30),
                                mark(n, 'session_home', 50), mark(n, 'restore_start', 60),
                                mark(n, outcome, 160)))
        lines.append(record(mark(1, 'session_home', 30), mark(1, 'restore_start', 40),
                            mark(1, 'restore_ready', 55)))
        lines.append(lines[-1])
        state, reasons = report.read(lines, T, T + m.WAIT, [RELEASE])
        out = report.reduce(state, reasons, T, T + m.WAIT, T + m.WAIT, report.HOUR, (None,)*3)
        self.assertEqual(out['invalidEvents'], 0)
        self.assertNotIn(request, str(state.flows) + json.dumps(out))
        self.assertEqual(out['rows'], baseline)
        self.assertEqual(sum(row['started'] for row in state.reduce(T + m.WAIT)[0]), 1)
        by_entry = {row['entry']:row for row in out['sessionRows']}
        self.assertEqual(by_entry['session_home']['phaseMedians']['restore_start→restore_ready'], [1, 15])
        self.assertEqual(by_entry['session_retry']['counts']['session_error'], 1)
        self.assertEqual(by_entry['session_reconnect']['counts']['session_denied'], 1)
        self.assertEqual(by_entry['session_start']['phaseMedians']['session_start→session_preview'], [1, 5])
        for outcome in m.RESTORE_RESULTS:
            self.assertEqual(by_entry['session_start']['phaseMedians']['restore_start→' + outcome], [1, 100])

    def test_first_rejection_is_not_a_terminal(self):
        for platform in ('android', 'ios'):

            def line(i, *stages):
                return record(
                    *(
                        event(i, step, T + j, release=RELEASE, platform=platform)
                        for j, step in enumerate(('login_action', 'provider_start', *stages))
                    ),
                    receipt=T + 100
                )

            ok = line(1, 'native_first_connection', 'native_retry_started', 'wallet_ready')
            items = [
                ok,
                ok,
                line(2, 'native_first_busy', 'login_failed'),
                line(3, 'native_first_timeout', 'native_retry_started', 'login_failed'),
                line(4, 'native_first_cancelled', 'login_cancelled'),
                line(5, 'native_first_other', 'native_retry_started', 'login_backgrounded'),
            ]
            (row,) = rows(items, asof=T + m.WAIT + 100)
            self.assertEqual(row['counts'], {'success': 1, 'failed': 2, 'cancelled': 1, 'noTerminal': 1})
            evidence = row['nativeEvidence']
            self.assertEqual(evidence['first/connection'], 1)
            self.assertEqual(evidence['retry/connection/success'], 1)
            self.assertEqual(evidence['retry/timeout/failed'], 1)
            self.assertEqual(evidence['retry/other/noTerminal'], 1)
            self.assertEqual(evidence['noTerminal/providerOnly/login_backgrounded'], 1)
            self.assertEqual(evidence['failed/providerOnly/lt2s'], 2)
            self.assertFalse(any(k.startswith('retry/busy') for k in evidence))
            state, reasons = report.read(items, T, T + m.WAIT + 100, [RELEASE])
            public = report.PublicDay(T)
            report.reduce(
                state,
                reasons,
                T,
                T + m.WAIT + 100,
                T + m.WAIT + 100,
                report.HOUR,
                (None, None, None),
                public=public,
            )
            self.assertNotIn('nativeEvidence', json.dumps(public.export()))

    def test_ambiguous_first_failure_is_not_attributed(self):
        def attempt(i, *steps):
            return record(
                *(
                    event(i, k, T + j, platform='android', release=RELEASE)
                    for j, k in enumerate(('login_action', *steps, 'wallet_ready'))
                ),
                receipt=T + 100
            )

        (row,) = rows(
            [
                attempt(1, 'native_first_config', 'native_first_other', 'native_retry_started'),
                attempt(2, 'native_retry_started', 'native_first_provider'),
                attempt(3, 'native_retry_started'),
                attempt(4, 'native_first_busy', 'native_first_busy', 'native_retry_started'),
            ]
        )
        self.assertEqual(row['nativeEvidence'], {'ambiguousFirst': 3, 'retry/unknown/success': 1})

    def test_native_profile_and_session(self):
        for platform in ('ios', 'android'):
            line = record(*(event(1, s, T+ms, platform=platform, channel='email_otp', release=RELEASE)
                            for s, ms in [('login_action',0), ('provider_return',100),
                                          ('native_profile_start',125), ('native_profile_done',1125),
                                          ('native_session_start',1200), ('account_ready',1250),
                                          ('wallet_ready',1450)]), receipt=T+1500)
            r, = rows([line, line])
            for key, ms in [('profileFetch', 1000), ('sessionCommit', 50), ('homeRender', 200)]:
                self.assertEqual(r['phaseMedians'][key], [1, ms])

    def test_same_clock_and_no_terminal(self):
        line = record(*(event(1, s) for s in ('native_connect_return', 'native_connect_start',
                      'login_backgrounded', 'provider_start', 'login_action', 'native_sdk_start')))
        r, = rows([line, line])
        self.assertEqual(r['attempts'], 1)
        self.assertEqual(r['details'], [['noTerminal', 'unknown', 'native_connect_return', 'backgroundSeen', 1]])
        self.assertEqual(rows([line], asof=T + m.WAIT - 1)[0]['counts'], {'pending': 1})
        later = record(event(1, 'wallet_ready', T+100), receipt=T+200)
        self.assertEqual(rows([later, line])[0]['counts'], {'success': 1})

    def test_error_categories(self):
        lines = []
        for n, (stage, phase, reason) in enumerate([
                ('login_incomplete', 'return', 'incomplete'), ('login_timeout', 'account', 'timeout'),
                ('login_cancelled', 'provider', 'cancelled'), ('login_failed', 'otp_verify', 'invalidCode'),
                ('login_failed', 'account', 'not-for-report')]):
            last = event(n, stage, T+5)
            lines.append(record(event(n, 'login_action'), last, reasons=[dict(last, reason=reason, phase=phase)]))
        r, = rows(lines)
        self.assertEqual(r['counts'], {'incomplete': 1, 'timedOut': 1, 'cancelled': 1, 'failed': 2})
        self.assertEqual({d[1] for d in r['details']},
                         {'return/incomplete','unknown','account/timeout','provider/cancelled','otp_verify/invalidCode'})

    def test_independent_dimensions_and_exact_wait(self):
        lines = [record(event(1, 'login_action')), record(event(2, 'login_action', release='f'*40))]
        for n, release in enumerate([RELEASE, NEXT], 3):
            lines.append(record(*(event(n, stage, T+dt, release=release, channel='email_otp')
                                  for stage, dt in [('login_action',0), ('otp_send_start',1),
                                  ('otp_send_done',101), ('otp_verify_start',9000), ('wallet_ready',9300)]),
                                receipt=T+9300))
        self.assertEqual(sum(r['attempts'] for r in rows(lines)), 4)
        r, = rows(lines, (['web'], ['email_otp'], [NEXT]))
        self.assertEqual((r['release'],r['p50Ms'],r['p90Ms']), (NEXT,400,None))
        self.assertFalse(rows(lines, (['ios'],None,None)))

    def test_boundaries_and_invalid(self):
        lines = [record(event(1, 'login_action', release=NEXT), event(1,'wallet_ready', release=RELEASE)),
                 record(event(2, 'login_action'), event(2,'login_failed'), event(2,'wallet_ready')),
                 record(event(3, 'login_action', T+report.HOUR), receipt=T+report.HOUR)]
        self.assertEqual([r['counts'] for r in rows(lines, asof=T+report.HOUR)], [{'invalid':1},{'invalid':1}])
        self.assertEqual(rows(lines, asof=T+report.HOUR+10)[-1]['counts'], {'pending':1})

    def test_hidden_overlap_is_separate_from_callback(self):
        line = record(*(event(3, stage, T+ms) for stage, ms in [
            ('login_action', 0), ('provider_return_dispatch_sent', 3),
            ('provider_return_page_hidden', 100), ('provider_return_page_visible', 250),
            ('provider_return_callback_received', 503), ('wallet_ready', 650)]), receipt=T+660)
        r, = rows([line, line])
        self.assertEqual(r['phaseMedians'], {'authReply':[1,500], 'hidden':[1,150]})

class PublicReport(unittest.TestCase):
    def test_public_stages_are_sparse_and_scoped(self):
        def flow(n, platform, channel, steps):
            return record(*(event(n, stage, T+ms, platform=platform, channel=channel,
                                  release=RELEASE) for stage, ms in steps), receipt=T+10000)
        web = flow(1, 'web', 'google', [
            ('login_action',0), ('provider_return_auth_connecting',7000),
            ('provider_return_auth_connected',7500), ('provider_return_connector_ready',7800),
            ('account_ready',8000), ('wallet_ready',8100)])
        otp = flow(2, 'ios', 'email_otp', [
            ('login_action',0), ('otp_send_start',10), ('otp_send_done',100),
            ('otp_verify_start',9000), ('otp_verify_done',9200), ('native_profile_start',9250),
            ('native_profile_done',9450), ('native_session_start',9500),
            ('account_ready',9650), ('wallet_ready',9900)])
        incomplete = flow(3, 'android', 'google', [
            ('login_action',0), ('native_profile_start',100), ('native_profile_done',120)])
        state, reasons = report.read([otp, web, web, incomplete], T, T+m.WAIT, [RELEASE])
        public = report.PublicDay(T)
        report.reduce(state, reasons, T, T+m.WAIT, T+m.WAIT, report.HOUR,
                      (None,None,None), public)
        groups = {(r['platform'],r['channel']): r for r in public.export()['groups']}
        for device, method, expected in [
            ('web', 'google', {'authConnect':500, 'connectorFinish':300}),
            ('ios', 'email_otp', {'otpToAccount':450, 'profileFetch':200,
                                  'sessionCommit':150, 'homeRender':250}),
        ]:
            group = groups[device, method]
            for name, ms in expected.items():
                single = dict(n=1, p50Ms=ms, minMs=ms, maxMs=ms)
                self.assertEqual(group['timings'][name], single)
                self.assertEqual(groups['all','all']['hours'][0]['timings'][name], single)
            self.assertEqual(group['hours'][1]['timings'], {})
        self.assertNotIn('homeRender', groups['web','all']['timings'])
        self.assertEqual(groups['android','google']['timings'], {})

    def test_rollups(self):
        day = report.PublicDay(T)
        for i in range(20):
            day.add(T + (i>0)*report.HOUR, 'web', 'google', 'success',
                    {'authReply': i*10, 'hidden': 20, 'secret': 1})
        for key in ('cancelled','pending','noTerminal','incomplete','timedOut','failed'):
            day.add(T, 'android', 'email_otp', key, {})
        result = day.export()
        self.assertNotIn('hidden',str(result))
        self.assertNotIn('secret',str(result))
        groups = {(r['platform'],r['channel']): r for r in result['groups']}
        allrow = groups['all','all']
        self.assertEqual(allrow['funnel']['attempts'],26)
        self.assertEqual(allrow['funnel']['incomplete'],2)
        self.assertEqual(allrow['timings']['authReply']['p50Ms'],95)
        self.assertEqual(allrow['timings']['authReply']['p90Ms'],170)
        self.assertNotIn('p90Ms',allrow['hours'][1]['timings']['authReply'])
        self.assertEqual(allrow['hours'][2]['funnel'],{})
        self.assertEqual(groups['android','all']['funnel']['attempts'],6)
        self.assertEqual(groups['all','google']['funnel']['attempts'],20)

class LoginBreakdown(unittest.TestCase):
    def test_outcomes_are_subsets_and_legacy_is_not_inferred(self):
        events = []
        for i, (end, phase) in enumerate([
            ('login_timeout','otp_send'), ('login_timeout','otp_verify'),
            ('login_timeout',None), ('native_connect_start',None),
            ('native_connect_return',None), ('provider_start',None),
            ('login_failed',None), ('wallet_ready',None)]):
            kw = dict(platform='ios' if i == 6 else 'android',
                      channel='email_otp' if i < 3 else 'unknown')
            last = event(i,end,T+1,**kw)
            line = record(event(i,'login_action',T,**kw),last,
                          reasons=[dict(last,phase=phase,reason='timeout')] if phase else [])
            events.extend([line,line])
        state,reasons = report.read(events,T,T+m.WAIT,[RELEASE])
        public = report.PublicDay(T)
        private = report.reduce(state,reasons,T,T+m.WAIT,T+m.WAIT,report.HOUR,
                                (None,None,None),public)
        counts = public.summary('all','all',-1)['funnel']
        self.assertEqual(counts['attempts'],8)
        self.assertEqual(counts['timedOut'],3)
        self.assertEqual(counts['noTerminal'],3)
        for key in report.BREAKDOWN:
            self.assertEqual(counts[key],1,key)
            self.assertEqual(sum(row['breakdown'][key] for row in private['rows']),1)
        self.assertEqual(public.summary('ios','unknown',0)['funnel']['unknownChannelFailure'],1)
        self.assertNotIn('otp_send/timeout',str(public.export()))

class NativeLifecycle(unittest.TestCase):
    def test_private_replay_and_late_callback(self):
        for platform in ('android', 'ios'):
            meta = dict(platform=platform, channel='web3auth_email', release=RELEASE)
            steps = [('login_action',0), ('native_sdk_start',10), ('native_connect_start',20),
                     ('native_tab_created',60), ('native_callback_received',8000),
                     ('native_foreground',8010), ('native_connect_return',8200),
                     ('native_identity_ready',8300), ('wallet_ready',8400)]
            entries = [event(0,s,T+ms,**meta) for s,ms in steps]
            first = record(*entries[:4], receipt=T+100)
            last = record(*entries[4:], receipt=T+8500)
            replay = record(*entries,receipt=T+9500)
            state,reasons = report.read([last,replay,first,last],T,T+m.WAIT,[RELEASE])
            public = report.PublicDay(T)
            result = report.reduce(state,reasons,T,T+m.WAIT,T+m.WAIT,report.HOUR,
                                   (None,None,None),public)
            row, = result['rows']
            self.assertEqual(row['counts'],{'success':1})
            self.assertEqual(row['p50Ms'],210)
            self.assertEqual(row['stageStats'],{k:[1,v] for k,v in steps})
            self.assertEqual(row['traces'][0]['steps'],steps)
            self.assertEqual(row['phaseMedians']['callbackToSdk'],[1,200])
            self.assertEqual(row['phaseMedians']['identity'],[1,100])
            self.assertEqual(row['phaseMedians']['tabCreation'],[1,40])
            timings = public.summary(platform,'web3auth_email',0)['timings']
            for name, ms in [('tabCreation',40), ('callbackToSdk',200), ('identity',100)]:
                self.assertEqual(timings[name], dict(n=1, p50Ms=ms, minMs=ms, maxMs=ms))
            self.assertNotIn('b7bfeaf4-',json.dumps(result))
            for private in ('traces','stageStats','native_callback_received','b7bfeaf4-',RELEASE):
                self.assertNotIn(private,json.dumps(public.export()))

    def test_restart_never_implies_failure_or_completion(self):
        kw = dict(platform='android',channel='google',release=RELEASE)
        items = [record(event(i,'login_action',**kw),event(i,'native_connect_start',T+1,**kw),
                        event(i,'native_callback_received' if i%2 else 'native_tab_created',T+2,**kw),
                        event(i,'native_restart_seen',T+1000+i,**kw),receipt=T+1000+i)
                 for i in range(8)]
        row, = rows(items, asof=T+m.WAIT+2000)
        self.assertEqual(row['counts'],{'noTerminal':8})
        self.assertEqual(row['breakdown'],{'nativeAfterReturn':4,'nativeAwaitReturn':4})
        self.assertEqual([t['steps'][-1][1] for t in row['traces']],[1007,1006,1005])

    def test_private_reply_evidence_has_separate_failure_and_timeout_denominators(self):
        sent = 'provider_return_dispatch_sent'
        callback = 'provider_return_callback_received'
        timer = 'provider_return_connector_timeout'
        def make(n, *names):
            return record(*(event(n, k, T+i*100, release=RELEASE, channel='web3auth_email')
                            for i, k in enumerate(('login_action', sent, *names))))
        lines = [make(0, timer, callback, 'wallet_ready'), make(1, timer, callback, 'login_failed'),
                 make(2, 'login_timeout', callback), make(3, 'login_failed'),
                 make(4), make(5, callback, callback, 'login_failed')]
        state, reasons = report.read(lines, T, T+m.WAIT, [RELEASE])
        public = report.PublicDay(T)
        row, = report.reduce(state,reasons,T,T+m.WAIT,T+m.WAIT,report.HOUR,(None,)*3,public)['rows']
        self.assertEqual(row['counts'], {'success':1,'failed':3,'timedOut':1,'noTerminal':1})
        self.assertEqual(row['callbackEvidence'], {'dispatch':5,'received':3,'timeout':3,
            'lateSuccess':1,'lateFailure':1,'afterTerminal':1,'noCallback':2,'ambiguous':1})
        self.assertEqual(row['phaseMedians']['authReply'], [1,200])
        self.assertEqual(row['phaseMedians']['authReplyFailed'], [1,200])
        self.assertEqual(row['phaseMedians']['authReplyTimedOut'], [1,200])
        self.assertNotIn('authReplyFailed', json.dumps(public.export()))
        values = public.summary('web','web3auth_email',-1)['timings']
        self.assertEqual(values['authReplyUnsuccessful'],dict(n=1,p50Ms=200,minMs=200,maxMs=200))
        self.assertEqual(values['authReply']['n'],1)
        self.assertEqual(rows([make(4)],asof=T+500)[0]['callbackEvidence'], {'dispatch':1,'pending':1})

    def test_attempt_two_prevents_cross_pairing_even_if_retry_mark_lost(self):
        for platform in ('android', 'ios'):
            meta = dict(platform=platform, release=RELEASE, channel='google')
            def mark(name, offset, **kwargs):
                return event(1,name,T+offset,**meta,**kwargs)
            line = record(mark('login_action',0), mark('native_sdk_start',10,attempt=1),
                          mark('native_connect_start',20,attempt=1),
                          mark('native_callback_received',200,attempt=1),
                          mark('native_connect_return',400,attempt=2),mark('wallet_ready',450))
            state,reasons = report.read([line],T,T+m.WAIT,[RELEASE])
            row, = report.reduce(state,reasons,T,T+m.WAIT,T+m.WAIT,report.HOUR,(None,)*3)['rows']
            self.assertEqual(row['counts'], {'success': 1})
            self.assertEqual(row['samples'], 0)
            self.assertNotIn('callbackToSdk',row['phaseMedians'])
            self.assertNotIn('native_connect_start→native_connect_return',state.reduce(T+m.WAIT)[0][0]['spans'])

    def test_otp_and_account_request_hints_stay_private_and_delivery_is_replay_safe(self):
        request = 'adb90128-3328-4942-aeef-a021c18d22c4'
        before = [event(1,k,T+i,channel='email_otp',release=RELEASE)
                  for i,k in enumerate(['login_action','otp_send_done','otp_verify_done',
                                        'login_account_response','wallet_ready'])]
        retry = [dict(x,requestId=request) for x in before[1:4]]
        retry[0]['delivery'] = 'limited'
        state,reasons = report.read([record(*before),record(*retry),record(*retry)],T,T+m.WAIT,[RELEASE])
        out = report.reduce(state,reasons,T,T+m.WAIT,T+m.WAIT,report.HOUR,(None,)*3)
        self.assertEqual(out['invalidEvents'],0)
        self.assertEqual(out['rows'],rows([record(*before)]))
        self.assertEqual(out['deliveryRows'][0]['counts'], {'limited':1})
        self.assertNotIn(request, str(vars(state))+json.dumps(out))
        state.prune(T+1)
        self.assertFalse(state.delivery)

    def test_frame_display_is_optional_private_and_split_by_outcome(self):
        def flow(n, terminal, *displays, reply=500):
            stages = [('login_action', 0), ('provider_return_dispatch_sent', 10),
                      *(('provider_return_frame_displayed', offset) for offset in displays),
                      (terminal, 550)]
            if reply is not None:
                stages.append(('provider_return_callback_received', reply))
            return record(*(event(n, k, T+ms, release=RELEASE, channel='web3auth_email') for k, ms in stages))
        lines = [flow(1, 'wallet_ready', 80, 80), flow(2, 'login_failed', 120),
                 flow(3, 'wallet_ready'), flow(4, 'wallet_ready', 9),
                 flow(5, 'wallet_ready', 501), flow(6, 'wallet_ready', 50, 80),
                 flow(7, 'login_timeout', 200, reply=600), flow(8, 'login_failed', 90, reply=None),
                 flow(9, 'login_timeout', 100)]
        state, reasons = report.read(lines, T, T+m.WAIT, [RELEASE])
        public = report.PublicDay(T)
        row, = report.reduce(state, reasons, T, T+m.WAIT, T+m.WAIT, report.HOUR, (None,)*3, public)['rows']
        self.assertEqual(row['callbackEvidence']['frameDisplayed'], 5)
        self.assertEqual(row['phaseMedians']['authReply'], [5, 490])
        for suffix, before, after in [('', 70, 420), ('Failed', 110, 380), ('TimedOut', 90, 400)]:
            self.assertEqual(row['phaseMedians']['dispatchToDisplay'+suffix], [1, before])
            self.assertEqual(row['phaseMedians']['displayToCallback'+suffix], [1, after])
        self.assertNotIn('display', json.dumps(public.export()).lower())

    def test_wait_signals_only_within_dispatch_and_reply(self):
        def sample(n, offset):
            return record(*(event(n,k,T+delta,release=RELEASE) for k,delta in [
                ('login_action',0), ('provider_return_dispatch_sent',5),
                ('provider_return_wait_offline', offset), ('provider_return_wait_stalled',offset),
                ('provider_return_callback_received',500), ('wallet_ready',550)]))
        row, = rows([sample(1,1),sample(2,350),sample(3,520)])
        self.assertEqual(row['callbackEvidence'],{'dispatch':3, 'received':3, 'offlineSeen':1, 'longTaskSeen':1})
        self.assertEqual(row['phaseMedians']['authReply'],[3,495])
