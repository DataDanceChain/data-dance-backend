import json
import subprocess
import sys
import unittest
from pathlib import Path

import login_alerts
import login_report
import summarize as m
from test_login_report import record
from test_summarize import event, T, RELEASE

SPAN = 6 * login_report.HOUR


def row(i, **overrides):
    return dict(dict(start=m.date(T + i * SPAN), end=m.date(T + (i + 1) * SPAN),
                     platform='android', channel='web3auth_email', release=RELEASE,
                     attempts=100, counts={'success': 100}, traces=['private']),
                **overrides)


def data(*rows):
    return dict(start=m.date(T), end=m.date(T + 2 * SPAN), firstLog=m.date(T),
                asOf=m.date(T + 2 * SPAN + m.WAIT), rows=list(rows),
                partial=False, invalidEvents=0)


def alerts(*rows):
    return [v['metric'] for v in login_alerts.evaluate(data(*rows), 6)['alerts']]


class AlertTests(unittest.TestCase):
    def test_actual_report_and_cli(self):
        lines = [m.date(T).encode() + b' collector']
        for i, delay in enumerate((1000, 3000)):
            t = T + i * SPAN
            for j in range(50):
                lines.append(record(*(event(100*i+j, stage, t+ms, platform='ios',
                                            channel='web3auth_email', release=RELEASE)
                                      for stage, ms in [('login_action', 0), ('native_sdk_start', 0),
                                         ('native_connect_start', 50), ('native_connect_return', 500),
                                         ('login_account_request_start', 600),
                                         ('login_account_response', 600+delay),
                                         ('wallet_ready', 700+delay)]), receipt=t+700+delay))
        end = T + 2*SPAN
        asof = end + m.WAIT
        state, reasons = login_report.read(lines, T, asof, [RELEASE])
        report = login_report.reduce(state, reasons, T, end, asof, SPAN, (None, None, None))
        output = subprocess.check_output([sys.executable, '-IB', str(Path(login_alerts.__file__)),
                                         '--hours', '6'], input=json.dumps(report), text=True)
        report['rows'].reverse()
        self.assertEqual(json.loads(output), login_alerts.evaluate(report, 6))
        self.assertEqual(alerts(*report['rows']), ['accountP50Ms', 'accountP90Ms', 'p50Ms', 'p90Ms'])
        for key in ('traces', 'details', 'private', 'b7bfeaf4', 'steps', 'stageStats'):
            self.assertNotIn(key, output)

    def test_tail_only_and_sparse(self):
        for stage in ('authReply', 'authConnect', 'connectorFinish', 'otpToAccount'):
            def window(i, n):
                return row(i, phaseMedians={stage: [n, 200]}, phaseP90={stage: [n, 1000+700*i]})
            self.assertEqual(alerts(window(0,50),window(1,50)),[stage+'P90Ms'])
            self.assertEqual(alerts(window(0,49),window(1,50)),[])

    def test_rates(self):
        current = row(1, counts=dict(failed=11, timedOut=10, incomplete=11, noTerminal=9,
                                     cancelled=49, invalid=10))
        result = login_alerts.evaluate(data(row(0), current), 6)
        self.assertEqual([(a['metric'], a['currentN'], a['current']) for a in result['alerts']],
                         [('errorRate', 90, .233333), ('incompleteRate', 90, .222222)])
        self.assertNotIn('private', json.dumps(result))

    def test_low_volume_and_noise(self):
        self.assertFalse(alerts(row(0, attempts=19, counts=dict(success=19), samples=19, p50Ms=50),
                                row(1, counts=dict(failed=50, success=50), samples=50, p50Ms=5000)))
        self.assertFalse(alerts(row(0, counts=dict(success=60, failed=40), samples=30, p90Ms=500),
                                row(1, counts=dict(success=49, failed=51), samples=30, p90Ms=5000)))

    def test_no_cross_cohort(self):
        for change in (dict(platform='ios'), dict(channel='google'), dict(release='b'*40),
                       dict(release='mixed'), dict(channel='unknown')):
            self.assertFalse(alerts(row(0), row(1, counts={'failed': 100}, **change)))

    def test_finer_buckets_rates_only(self):
        old = row(0, samples=100, p50Ms=20)
        first = row(1, end=m.date(T+SPAN+1000), samples=100, p50Ms=5000)
        second = row(1, start=first['end'], counts={'failed': 100})
        self.assertEqual(alerts(old, first, second), ['errorRate'])

    def test_refuse_uncertain_reports(self):
        for report in [data(row(0), row(0)), data(row(0, end=m.date(T+SPAN+1))),
                       data(row(1, counts={'failed': 2})), data(row(0, counts={'pending': 100})),
                       dict(data(), partial=True), dict(data(), firstLog=m.date(T+1)),
                       dict(data(), invalidEvents=1), dict(data(), asOf=m.date(T+2*SPAN+m.WAIT-1))]:
            with self.assertRaises(ValueError):
                login_alerts.evaluate(report, 6)

    def test_separate_session_alerts_and_version_boundaries(self):
        current = data()
        current['sessionRows'] = [
            row(i, channel='unknown', entry='session_start',
                counts={'session_start':100,'session_error':30*i,'restore_start':50,'restore_timeout':20*i},
                phaseMedians={'session_start→session_verified':[40,1000+1000*i],
                              'restore_start→restore_ready':[19,1000+2000*i]})
            for i in (0,1)]
        out = login_alerts.evaluate(current,6)
        self.assertEqual({a['metric'] for a in out['alerts']},
                         {'session_start_verifyP50Ms','session_start_session_errorRate',
                          'session_start_restore_timeoutRate'})
        for field, changed in [('entry','session_retry'), ('release','b'*40), ('platform','ios')]:
            changed_data = dict(current,sessionRows=[current['sessionRows'][0],
                                dict(current['sessionRows'][1],**{field:changed})])
            self.assertFalse(login_alerts.evaluate(changed_data,6)['alerts'])
