import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from summarize import Journeys, Lines, MAX_LINE, WAIT, date, parse_date


T = 1_800_000_000_000
RELEASE = '0123456789abcdef' * 2 + '01234567'
UNKNOWN_RELEASE = 'a' * 40


def flow(n):
    return f'b7bfeaf4-cdf0-4fd7-b627-{n:012x}'


def event(n, stage, at=None, **meta):
    return {'stage': stage, 'flow': flow(n), 'platform': 'web', 'at': T if at is None else at,
            **meta}


def ingest(state, *events, received=None, key='event'):
    received = T if received is None else received
    # A Docker RFC3339 log timestamp precedes Winston or dedicated collector JSON.
    raw = json.dumps({key: 'wallet_journey_timing', 'events': events})
    state.evidence((date(received) + ' ' + raw).encode(), received)


class Tests(unittest.TestCase):
    def test_docker_nanosecond_timestamp(self):
        self.assertEqual(parse_date('1970-01-01T00:00:00.123456789Z'), 123)
        self.assertEqual(parse_date('1970-01-01T08:00:00.001234567+08:00'), 1)

    def test_by_flow_and_dimensions_dedup_reverse_order(self):
        state = Journeys({RELEASE})
        a = event(1, 'wallet_ready', T + 70, channel='google', visibility='visible', release=RELEASE[:12])
        ingest(state, a, event(2, 'wallet_ready', T + 230), received=T + 240)
        ingest(state, event(1, 'login_action', T + 20, channel='google', release=RELEASE),
               event(3, 'login_action', channel='google', release=RELEASE, visibility='visible'),
               key='message')
        ingest(state, a, event(3, 'wallet_ready', T + 150), received=T + 300)
        rows, fresh = state.reduce(T + 300, T + 10)
        row, = rows
        self.assertEqual(row['outcomes']['success'], 2)
        self.assertEqual(row['channel'], 'google')
        self.assertEqual(row['visibility'], 'visible')
        self.assertEqual(row['release'], RELEASE)
        self.assertEqual(row['spans']['login_action→wallet_ready'],
                         {'samples': 2, 'missingEnd': 0, 'invalid': 0, 'p50Ms': 50, 'p90Ms': 150, 'p95Ms': 150, 'maxMs': 150, 'includesInteraction': True})
        self.assertEqual(fresh, 2)
        self.assertEqual(state.reduce(T + 301, T + 300)[1], 0)

    def test_classifies_explicit_outcomes_and_ages_pending(self):
        state = Journeys(set())
        outcomes = ['wallet_ready', 'login_failed', 'login_cancelled', 'login_timeout', 'login_redirect_done',
                    'login_incomplete']
        ingest(state, *(event(i, 'login_action') for i in range(1, 8)))
        ingest(state, *(event(i, stage, T+50) for i, stage in enumerate(outcomes, 1)), received=T+50)
        row, = state.reduce(T + 1_000)[0]
        self.assertEqual(row['outcomes'], dict(success=1, redirectSuccess=1, failed=1, cancelled=1,
                                               timedOut=1, incomplete=1, pending=1, invalid=0))
        self.assertEqual(row['spans']['login_action→wallet_ready']['samples'], 1)
        self.assertEqual(row['spans']['login_action→login_redirect_done']['samples'], 1)
        rows, fresh = state.reduce(T+WAIT, T+WAIT-1)
        self.assertEqual(rows[0]['outcomes']['incomplete'], 2)
        self.assertEqual(rows[0]['outcomes']['pending'], 0)
        self.assertEqual(fresh, 1)

    def test_planet_uses_initiating_platform_and_no_asset_ready_claim(self):
        state = Journeys({RELEASE})
        ingest(state, event(1, 'open_tap', platform='ios', release=RELEASE),
               event(1, 'exchange_done', T+90, release=UNKNOWN_RELEASE))
        row, = state.reduce(T+100)[0]
        self.assertEqual((row['journey'], row['platform'], row['release']), ('planetHandoff', 'ios', RELEASE))
        self.assertEqual(row['spans']['open_tap→exchange_done']['p95Ms'], 90)

    def test_untrustworthy_input_never_leaks(self):
        state = Journeys({RELEASE})
        ingest(state, event(1, 'login_action', release=UNKNOWN_RELEASE),
               event(1, 'wallet_ready', password='fixture-secret'),
               event(2, 'login_action', release='fixture-secret'),
               event(3, 'login_action', platform=['admin']),
               event(4, 'login_action', at=True),
               event(1, 'login_backgrounded', T+10))
        rows, _ = state.reduce(T+15)
        text = json.dumps(rows)
        for value in [flow(1), str(T), UNKNOWN_RELEASE, 'fixture-secret', 'password']:
            self.assertNotIn(value, text)
        self.assertEqual(state.invalid_rows, 4)
        row, = rows
        self.assertEqual(row['release'], 'unrecognized')
        self.assertEqual(row['visibility'], 'hidden')

    def test_conflicting_results_and_bad_time_do_not_count_as_success(self):
        state = Journeys(set())
        ingest(state, event(1, 'login_action'), event(1, 'wallet_ready', T+100),
               event(1, 'wallet_ready', T+110), event(2, 'login_action'),
               event(2, 'login_failed', T+100), event(2, 'wallet_ready', T+110),
               event(3, 'open_tap'), event(3, 'exchange_done', T-1),
               event(4, 'open_tap'), event(4, 'login_action'), event(4, 'wallet_ready'))
        rows, _ = state.reduce(T+150)
        self.assertEqual(sum(r['outcomes']['invalid'] for r in rows), 3)
        self.assertEqual(sum(r['outcomes']['success'] for r in rows), 0)

    def test_provider_batches_and_previous_version(self):
        state = Journeys([RELEASE, UNKNOWN_RELEASE])
        for n, rev, end in [(1, RELEASE, 300), (2, UNKNOWN_RELEASE, 280)]:
            def point(stage, ms):
                return event(n, stage, T + ms, release=rev, channel='google')
            markers = [point('provider_popup_open', 20), point('provider_popup_finished', 210),
                       point('provider_social_resolved', 230)]
            row = {'event': 'wallet_provider_return_timing', 'providerReturns': markers}
            for _ in range(2):
                state.evidence((date(T + end) + ' ' + json.dumps(row)).encode(), T + end)
            ingest(state, point('login_action', 0), point('provider_return', 260), point('wallet_ready', end))
        rows, _ = state.reduce(T + 300)
        self.assertEqual(state.invalid_rows, 0)
        newer = next(r for r in rows if r['release'] == UNKNOWN_RELEASE)
        self.assertEqual(newer['previousObservedRelease'], RELEASE)
        self.assertEqual(newer['deltaMs']['observedWait→wallet_ready'], {'p50Ms': -20, 'p90Ms': -20})
        self.assertEqual(newer['spans']['observedWait→wallet_ready']['p90Ms'], 90)
        self.assertTrue(newer['spans']['provider_popup_open→provider_popup_finished']['includesInteraction'])
        self.assertEqual(newer['spans']['provider_popup_finished→provider_return']['samples'], 1)

    def test_redirect_late_recovery_and_session_intervals(self):
        state = Journeys([RELEASE])
        trace = ['navigation', 'sdk_start', 'session_read_start', 'session_read',
                 'lock_wait', 'lock_acquired', 'session_fetch_start', 'session_fetch_end',
                 'decrypt_start', 'decrypt_end', 'connector_timeout', 'connector_ready']
        def point(stage, ms):
            return event(1, stage, T + ms, channel='web3auth_email', release=RELEASE)
        row = {'event': 'wallet_journey_timing', 'events': [point('login_action', 0), point('provider_start', 12)],
               'providerReturns': [point('provider_return_' + k, 9000 + i * 10) for i, k in enumerate(trace[:10])]}
        state.evidence((date(T + 9200) + ' ' + json.dumps(row)).encode(), T + 9200)
        ingest(state, point('provider_return_connector_timeout', 9100), point('provider_return_connector_ready', 9110),
               point('login_redirect_done', 9300), received=T+9300)
        result, = state.reduce(T + 9400)[0]
        self.assertEqual(result['signals']['recoveredAfterConnectorTimeout'], 1)
        self.assertEqual(result['outcomes']['redirectSuccess'], 1)
        self.assertEqual(result['outcomes']['success'], 0)
        self.assertEqual(result['spans']['observedWait→login_redirect_done']['p90Ms'], 312)
        for a, b in [('lock_wait', 'lock_acquired'), ('session_read_start', 'session_read'),
                     ('decrypt_start', 'decrypt_end')]:
            self.assertEqual(result['spans'][f'provider_return_{a}→provider_return_{b}']['p90Ms'], 10)

    def test_reentry_is_an_ambiguous_navigation_not_a_missing_terminal(self):
        for a, b in ((36669, 70387), (70387, 36669), (36669, 36669)):
            for stage in ('wallet_ready', 'login_redirect_done'):
                with self.subTest(a=a, b=b, stage=stage):
                    state = Journeys([RELEASE])
                    def p(k, ms):
                        return event(1, k, T + ms, channel='web3auth_email', release=RELEASE)
                    ingest(state, p('login_action', 0), p('provider_start', 89),
                           p('provider_return_navigation', a), p('provider_return_navigation', b),
                           p('provider_return', 81751), p(stage, 84387), received=T+84400)
                    row, = state.reduce(T + 84401)[0]
                    self.assertEqual(row['signals']['decidedAttempts'], 1)
                    self.assertEqual(row['signals']['failedOrTimedOut'], 0)
                    self.assertEqual(row['signals'].get('ambiguousReturnNavigation', 0), int(a != b))
                    span = row['spans']['observedWait→' + stage]
                    self.assertEqual(span['missingEnd'], 0)
                    self.assertEqual(span['invalid'], int(a != b))
                    self.assertEqual(span['samples'], int(a == b))

    def test_otp_and_native_have_independent_observable_wait(self):
        state = Journeys([])
        for n, channel, platform, trace in [
            (1, 'email_otp', 'web', [('otp_send_start', 10), ('otp_send_done', 45), ('otp_verify_start', 900)]),
            (2, 'apple', 'ios', [('native_sdk_start', 10), ('native_connect_start', 50),
                                  ('native_connect_return', 960), ('native_identity_ready', 980)]),
            (3, 'other', 'web', [('provider_popup_open', 80), ('provider_popup_finished', 900)])]:
            ingest(state, *(event(n, k, T + ms, channel=channel, platform=platform)
                           for k, ms in [('login_action', 0), *trace, ('wallet_ready', 1000)]))
        waits = {r['channel']: r['spans']['observedWait→wallet_ready']['p90Ms']
                 for r in state.reduce(T + 1100)[0]}
        self.assertEqual(waits, {'email_otp': 135, 'apple': 80, 'other': None})

    def test_unpaired_partner_signal_cannot_claim_success(self):
        state = Journeys([RELEASE])
        ingest(state, event(1, 'open_tap', release=RELEASE), event(1,'planet_assets_ready',T+100))
        row, = state.reduce(T+200)[0]
        self.assertEqual(row['outcomes']['invalid'], 1)

    def test_planet_requires_first_live_endpoint_and_sane_clock(self):
        state = Journeys([RELEASE])
        for n in range(1, 6):
            ingest(state, event(n, 'open_tap', platform='android', release=RELEASE), event(n, 'exchange_done', T+50))
        ingest(state, event(1, 'planet_assets_ready', T+100), event(1, 'planet_invite_ready', T+70),
               event(1, 'planet_invite_ready', T+70), event(2, 'planet_assets_ready', T+85),
               event(3, 'planet_assets_ready', T+49), event(4, 'planet_invite_ready', T+80),
               event(4, 'planet_invite_ready', T+82))
        row, = state.reduce(T + 200)[0]
        self.assertEqual(row['platform'], 'android')
        self.assertEqual(row['release'], RELEASE)
        self.assertEqual(row['outcomes']['pending'], 1)
        self.assertEqual(row['outcomes']['invalid'], 2)
        self.assertEqual(row['signals']['planet_assets_ready'], 1)
        self.assertEqual(row['signals']['planet_invite_ready'], 1)
        self.assertEqual(row['spans']['open_tap→first_ready']['p50Ms'], 70)
        self.assertEqual(row['spans']['open_tap→first_ready']['p90Ms'], 85)

    def test_stdin_no_raw_id_and_no_final_newline(self):
        from summarize import clock
        now = clock()
        rows = [dict(event='wallet_journey_timing', events=[event(1, 'login_action', now-200, release=RELEASE)]),
                dict(event='wallet_journey_timing', events=[event(1, 'wallet_ready', now, release=RELEASE)])]
        result = subprocess.run([sys.executable, str(Path(__file__).with_name('summarize.py')), '--stdin'],
                                input='\n'.join(map(json.dumps, rows)), check=True, text=True, capture_output=True,
                                env={**os.environ, 'DDC_JOURNEY_RELEASES': RELEASE})
        self.assertNotIn(flow(1), result.stdout)
        self.assertEqual(json.loads(result.stdout)['rows'][0]['outcomes']['success'], 1)

    def test_chunking_and_bounded_oversized_line(self):
        lines = Lines()
        self.assertEqual(list(lines.feed(b'par')), [])
        self.assertEqual(list(lines.feed(b'tial\nnext\nstart')), [b'partial', b'next'])
        self.assertEqual(list(lines.feed(b'x'*MAX_LINE)), [])
        self.assertEqual(list(lines.feed(b'end\nvalid\n')), [b'valid'])

    def test_cli_rejects_invalid_source_configuration(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp, 'missing', 'latest.json')
            result = subprocess.run([sys.executable, str(Path(__file__).with_name('summarize.py')),
                                     '--container', 'invalid*fixture', '--output', str(target)],
                                    capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('invalid monitor settings', result.stderr)
            self.assertFalse(target.exists())


if __name__ == '__main__':
    unittest.main()
