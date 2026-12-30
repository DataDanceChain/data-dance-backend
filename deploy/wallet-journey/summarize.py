#!/usr/bin/env python3
"""Aggregate only the anonymous Wallet journey records from one Docker log stream."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import selectors
import subprocess
import sys
import tempfile
import time


WINDOW = 30 * 60_000
WAIT = 20 * 60_000
MAX_FLOWS = 20_000
MAX_EVENTS = 50_000
MAX_LINE = 16_384
FLOW = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}')
RELEASE = re.compile(r'[0-9a-f]{40}')
RELEASE_LABEL = re.compile(r'[0-9a-f]{7,40}')
PLATFORMS = {'web', 'ios', 'android'}
CHANNELS = {'google', 'apple', 'x', 'email_otp', 'web3auth_email', 'other', 'unknown'}
VISIBILITY = {'visible', 'hidden', 'unknown'}
REQUIRED = {'flow', 'platform', 'stage', 'at'}
OPTIONAL = {'channel', 'visibility', 'release'}
LOGIN = (
    ('login_start', 'login_action'), ('login_action', 'provider_start'),
    ('login_action', 'provider_return'), ('provider_start', 'provider_return'),
    ('otp_send_start', 'otp_send_done'), ('otp_verify_start', 'otp_verify_done'),
    ('provider_return', 'login_account_request_start'),
    ('login_account_request_start', 'login_account_response'),
    ('login_account_response', 'account_ready'),
    ('provider_return', 'account_ready'), ('account_ready', 'wallet_ready'),
    ('login_action', 'wallet_ready'), ('login_start', 'wallet_ready'),
    ('login_action', 'login_redirect_done'), ('login_action', 'login_failed'),
    ('login_action', 'login_cancelled'), ('login_action', 'login_timeout'),
)
# Each span is computed per attempt, never by subtracting population percentiles.
LOGIN += (
    ('login_action', 'native_sdk_start'),
    ('native_sdk_start', 'native_connect_start'),
    ('native_connect_start', 'native_connect_return'),
    ('native_connect_return', 'native_identity_ready'),
    ('native_identity_ready', 'provider_return'),
    ('native_connect_return', 'wallet_ready'),
    ('login_action', 'provider_popup_open'),
    ('provider_start', 'provider_popup_open'),
    ('provider_popup_open', 'provider_popup_finished'),
    ('provider_popup_finished', 'provider_social_resolved'),
    ('provider_social_resolved', 'provider_return'),
    ('provider_popup_finished', 'provider_return'),
    ('provider_popup_finished', 'wallet_ready'),
    ('provider_return', 'wallet_ready'),
    ('provider_return', 'login_redirect_done'),
    ('otp_verify_start', 'wallet_ready'),
    ('login_action', 'provider_return_navigation'),
    ('provider_return_navigation', 'provider_return'),
    ('provider_return_navigation', 'wallet_ready'),
    ('provider_return_navigation', 'login_redirect_done'),
)
RETURN = (
    ('navigation', 'init_start'), ('init_start', 'sdk_start'), ('init_start', 'init_ready'),
    ('sdk_start', 'sdk_ready'), ('sdk_ready', 'connector_ready'),
    ('sdk_start', 'frame_start'), ('frame_start', 'frame_ready'),
    ('frame_ready', 'dispatch_sent'), ('dispatch_sent', 'callback_received'),
    ('callback_received', 'result_received'), ('frame_ready', 'result_received'), ('result_received', 'tokens_stored'),
    ('tokens_stored', 'session_read_start'),
    ('sdk_start', 'session_read_start'), ('session_read_start', 'session_read'), ('session_read', 'lock_wait'),
    ('lock_wait', 'lock_acquired'), ('lock_acquired', 'session_fetch_start'),
    ('lock_acquired', 'session_request_start'), ('sdk_start', 'session_fetch_start'),
    ('sdk_start', 'session_request_start'), ('session_fetch_start', 'session_fetch_end'),
    ('session_request_start', 'session_request_end'), ('session_fetch_end', 'decrypt_start'),
    ('session_request_end', 'decrypt_start'), ('decrypt_start', 'decrypt_end'),
    ('decrypt_end', 'auth_ready'), ('session_fetch_end', 'auth_ready'),
    ('session_request_end', 'auth_ready'), ('auth_ready', 'auth_connecting'),
    ('auth_connecting', 'auth_connected'), ('auth_connected', 'connector_ready'),
    ('connector_timeout', 'connector_ready'), ('ws_resource_start', 'ws_resource_end'),
    ('embed_pending', 'embed_ready'), ('page_hidden', 'page_visible'),
)
LOGIN += tuple(('provider_return_' + a, 'provider_return_' + b) for a, b in RETURN)
EXTRA = {'provider_return_' + s for s in (
    'wait_offline', 'wait_stalled', 'frame_displayed', 'session_request_unknown', 'ws_resource_unknown', 'sdk_failed', 'connector_failed',
    'auth_errored', 'auth_restore_failed', 'embed_failed')}
PLANET = (
    ('open_tap', 'popup_reserved'), ('open_tap', 'ticket_ready'),
    ('ticket_ready', 'launch_requested'), ('launch_requested', 'handoff_navigation'),
    ('handoff_navigation', 'handoff_response'), ('handoff_response', 'handoff_script_fetch'),
    ('handoff_script_fetch', 'handoff_script_loaded'), ('handoff_script_loaded', 'handoff_ready'),
    ('handoff_response', 'handoff_ready'), ('handoff_ready', 'exchange_start'),
    ('open_tap', 'planet_assets_ready'), ('open_tap', 'planet_invite_ready'),
    ('exchange_done', 'planet_assets_ready'), ('exchange_done', 'planet_invite_ready'),
    ('exchange_start', 'exchange_done'), ('open_tap', 'exchange_done'), ('open_tap', 'open_failed'),
)
TERMINALS = {
    'login': {'wallet_ready': 'success', 'login_failed': 'failed',
              'login_cancelled': 'cancelled', 'login_timeout': 'timedOut',
              'login_redirect_done': 'redirectSuccess', 'login_incomplete': 'incomplete'},
    'planetHandoff': {'planet_assets_ready': 'success', 'planet_invite_ready': 'success',
                      'open_failed': 'failed'},
}
NATIVE_FIRST = {'native_first_' + reason for reason in (
    'busy', 'config', 'connection', 'timeout', 'closed', 'cancelled', 'identity', 'provider', 'other')}
NATIVE_RETRY = NATIVE_FIRST | {'native_retry_started'}
LIFECYCLE = NATIVE_RETRY | {'native_tab_created', 'native_callback_received', 'native_foreground', 'native_restart_seen',
             'native_profile_start', 'native_profile_done', 'native_session_start'}
SESSION_STARTS = {'session_start', 'session_retry', 'session_reconnect'}
SESSION_RESULTS = {'session_verified', 'session_denied', 'session_error'}
RESTORE_RESULTS = {'restore_ready', 'restore_timeout', 'restore_mismatch', 'restore_unavailable', 'restore_cancelled'}
RESUME = SESSION_STARTS | SESSION_RESULTS | RESTORE_RESULTS | {'session_preview', 'session_home', 'restore_start'}
REQUEST_RESULTS = SESSION_RESULTS | {'otp_send_done', 'otp_verify_done', 'login_account_response'}
DELIVERY = {'network', 'rejected', 'limited', 'server'}
STAGES = (RESUME | LIFECYCLE | {p for pair in LOGIN + PLANET for p in pair} |
          set(TERMINALS['login']) | set(TERMINALS['planetHandoff']) | {'login_backgrounded'} | EXTRA)
OUTCOMES = ('success', 'redirectSuccess', 'failed', 'cancelled', 'timedOut', 'incomplete', 'pending', 'invalid')


# These intervals include a user's action or provider page where the client
# cannot measure it. No inference from a blur, elapsed threshold or average.
MIXED = {
    'login_start→login_action', 'login_action→provider_return', 'provider_start→provider_return',
    'login_action→wallet_ready', 'login_start→wallet_ready', 'login_action→login_redirect_done',
    'login_action→login_failed', 'login_action→login_cancelled', 'login_action→login_timeout',
    'provider_popup_open→provider_popup_finished', 'native_connect_start→native_connect_return',
    'login_action→provider_return_navigation',
}
WAIT_PAIRS = {
    'email_otp': ('otp_send_start', 'otp_send_done', 'otp_verify_start'),
    'native': ('native_sdk_start', 'native_connect_start', 'native_connect_return'),
    'popup': ('login_action', 'provider_popup_open', 'provider_popup_finished'),
    'redirect': ('login_action', 'provider_start', 'provider_return_navigation'),
}


def observed_wait(events, channel, terminal):
    if 'native_retry_started' in events:
        return None  # An SDK start from attempt one cannot be paired with attempt two.
    # A lower bound for complete flows only. Never add overlapping spans,
    # or pretend the whole interval prior to our first return signal is system time.
    if channel == 'other' or 'native_retry_started' in events:
        return None  # May include user choice in the SDK modal before popup open.
    mode = ('email_otp' if channel == 'email_otp' else
            'native' if 'native_connect_start' in events else
            'popup' if 'provider_popup_open' in events else 'redirect')
    points = [events.get(k) for k in (*WAIT_PAIRS[mode], terminal)]
    if all(item and not item[2] for item in points):
        start, pause, resume, end = (item[0][0] for item in points)
        if start <= pause <= resume <= end and end - start <= WAIT:
            return pause - start + end - resume
    return None


def clock():
    return time.time_ns() // 1_000_000


def date(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat(timespec='milliseconds')


def parse_date(value):
    # Docker uses nanoseconds. Python 3.9/3.10 require a 3- or 6-digit
    # fraction in fromisoformat(), so normalize before parsing.
    value = re.sub(r'\.(\d+)(?=Z|[+-])', lambda m: '.' + m[1].ljust(6, '0')[:6], value)
    parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if parsed.tzinfo is None:
        raise ValueError
    return (parsed - datetime(1970, 1, 1, tzinfo=timezone.utc)) // (datetime.resolution * 1000)


def dist(values, missing, invalid):
    values.sort()
    def percentile(p):
        return values[math.ceil(len(values) * p) - 1] if values else None
    return {'samples': len(values), 'missingEnd': missing, 'invalid': invalid,
            'p50Ms': percentile(.5), 'p90Ms': percentile(.9), 'p95Ms': percentile(.95), 'maxMs': percentile(1)}


INSTALL_FIELDS = ('appVersion', 'appBuild', 'installSource')
INSTALL_KEYS = frozenset(INSTALL_FIELDS)
INSTALL_SOURCES = {'android': ('apk', 'play', 'unknown'), 'ios': ('app_store', 'testflight', 'unknown')}


def valid_install(e):
    return (isinstance(e.get('release'), str) and RELEASE.fullmatch(e['release'])
            and all(isinstance(e[k], str) for k in INSTALL_FIELDS if k in e)
            and e.get('installSource', 'unknown') in INSTALL_SOURCES.get(e['platform'], ())
            and ('appVersion' not in e or re.fullmatch(r'[0-9]{1,9}(?:\.[0-9]{1,9}){0,3}', e['appVersion']))
            and ('appBuild' not in e or re.fullmatch(r'[0-9]{1,10}', e['appBuild'])))


class Journeys:
    def __init__(self, releases):
        self.flows = {}
        self.installs = {}
        self.delivery = {}
        self.retried = set()
        self.releases = list(releases)
        self.first_log = None
        self.invalid_rows = 0
        self.dropped = 0
        self.event_slots = 0

    def evidence(self, line, as_of):
        stamp, _, raw = line.partition(b' ')
        try:
            received = parse_date(stamp.decode('ascii'))
        except (ValueError, OverflowError, OSError):
            return
        if received < as_of - WINDOW or received > as_of + 2_000:
            return
        if self.first_log is None or received < self.first_log:
            self.first_log = received
        if b'wallet_journey_timing' not in raw and b'wallet_provider_return_timing' not in raw:
            return
        try:
            row = json.loads(raw)
            if not isinstance(row, dict) or row.get('event', row.get('message')) not in ('wallet_journey_timing', 'wallet_provider_return_timing'):
                return
            events, returns = row.get('events', []), row.get('providerReturns', [])
            if not isinstance(events, list) or not isinstance(returns, list):
                raise ValueError
            events = events + returns
            if not 1 <= len(events) <= 12:
                raise ValueError
        except (ValueError, RecursionError):
            self.invalid_rows += 1
            return
        for event in events:
            self.event(event, received)

    def event(self, e, received):
        # Optional metadata must not alter a replayed stage or reveal request
        # IDs in derived reports. Unknown or illegal fields still fail validation.
        signal = attempt = None
        if isinstance(e, dict) and isinstance(e.get('stage'), str) and e.keys() & {'requestId','delivery','attempt'}:
            e = e.copy()
            stage = e['stage']
            if stage in REQUEST_RESULTS and isinstance(e.get('requestId'), str) and FLOW.fullmatch(e['requestId']):
                del e['requestId']
            if isinstance(e.get('delivery'), str) and e['delivery'] in DELIVERY:
                signal = e.pop('delivery')
            if (stage.startswith('native_') and e.get('platform') in ('android', 'ios')
                    and type(e.get('attempt')) is int and e['attempt'] in (1, 2)
                    and (stage != 'native_retry_started' or e['attempt'] == 2)
                    and (not stage.startswith('native_first_') or e['attempt'] == 1)):
                attempt = e.pop('attempt')
        if not (isinstance(e, dict) and REQUIRED <= e.keys() <= REQUIRED | OPTIONAL | INSTALL_KEYS and
                isinstance(e['flow'], str) and FLOW.fullmatch(e['flow']) and
                isinstance(e['stage'], str) and e['stage'] in STAGES and
                isinstance(e['platform'], str) and e['platform'] in PLATFORMS and
                (e['stage'] not in RESUME or ('channel' in e and 'visibility' in e and
                 isinstance(e.get('release'), str) and RELEASE.fullmatch(e['release']))) and
                (e['stage'] not in LIFECYCLE or (e['platform'] != 'web' and
                 isinstance(e.get('release'), str) and RELEASE.fullmatch(e['release']))) and
                (not INSTALL_KEYS & e.keys() or valid_install(e)) and
                type(e['at']) is int and received - WAIT <= e['at'] <= received + 120_000 and
                all(isinstance(e[k], str) and e[k] in allowed for k, allowed in
                    [('channel', CHANNELS), ('visibility', VISIBILITY)] if k in e) and
                ('release' not in e or isinstance(e['release'], str) and RELEASE_LABEL.fullmatch(e['release']))):
            self.invalid_rows += 1
            return
        flow = e['flow']
        stage = e['stage']
        if stage not in self.flows.get(flow, {}) and (self.event_slots >= MAX_EVENTS or
                (flow not in self.flows and len(self.flows) >= MAX_FLOWS)):
            self.dropped += 1
            return
        record = self.flows.setdefault(flow, {})
        # Optional metadata can arrive late. Missing metadata is not a conflict,
        # and conflicting labels never change the actual outcome of a login.
        if INSTALL_KEYS & e.keys():
            values = self.installs.setdefault(flow, {})
            for k in INSTALL_FIELDS:
                if k in e and e[k] != 'unknown' and values.setdefault(k, e[k]) != e[k]:
                    values[k] = 'unknown'
        if signal:
            self.delivery.setdefault(flow, {}).setdefault(stage, (received, signal))
        if attempt == 2 or stage == 'native_retry_started':
            self.retried.add(flow)
        raw_release = e.get('release')
        matches = [release for release in self.releases if raw_release and release.startswith(raw_release)]
        release = matches[0] if len(matches) == 1 else 'unrecognized' if raw_release else 'unknown'
        value = (e['at'], e['platform'], e.get('channel', 'unknown'), e.get('visibility', 'unknown'), release)
        previous = record.get(stage)
        if previous is None:
            record[stage] = (value, received, False)
            self.event_slots += 1
        else:
            old, first_received, ambiguous = previous
            # Replay and out-of-order backfill retain the first observation time.
            record[stage] = (old, min(received, first_received), ambiguous or value != old)

    def prune(self, since):
        for flow, events in list(self.flows.items()):
            if all(received < since for _, received, _ in events.values()):
                self.event_slots -= len(events)
                del self.flows[flow]
                self.delivery.pop(flow, None)
                self.installs.pop(flow, None)
                self.retried.discard(flow)

    def reduce(self, now, previous_at=None):
        since = now - WINDOW
        self.prune(since)
        groups = defaultdict(lambda: {'started': 0, 'outcomes': Counter(), 'signals': Counter(), 'spans': defaultdict(
            lambda: {'values': [], 'missing': 0, 'invalid': 0}), 'coldOnly': 0})
        fresh = 0
        for flow, events in self.flows.items():
            # Background events can outlive a successful login. They must not
            # affect its dimensions, classification or measured waiting.
            if RESUME.intersection(events):
                events = {name: data for name, data in events.items() if name not in RESUME}
            if 'open_tap' in events and ('login_start' in events or 'login_action' in events):
                # The browser creates separate anonymous journeys for these intents.
                # Never cross-pair one malformed identifier between them.
                continue
            if 'open_tap' in events:
                kind, started, spans = 'planetHandoff', 'open_tap', PLANET
            elif 'login_action' in events or 'login_start' in events:
                kind, started, spans = 'login', 'login_action' if 'login_action' in events else 'login_start', LOGIN
            else:
                continue
            start, received, ambiguous = events[started]
            if not since <= received <= now:
                continue
            at, platform, channel, visibility, release = start
            if kind == 'login':
                ambiguous |= any(v[0][1] != platform for v in events.values())
            else:
                ambiguous |= any(v[0][1] not in {platform, 'web'} or
                                 v[2] or not at <= v[0][0] <= at + WAIT
                                 for v in events.values())
            # Use the initiating platform even when Android/iOS opens a Web handoff.
            # The first concrete channel on that platform may arrive after login_start.
            related = [x for x, _, duplicate in events.values() if x[1] == platform and not duplicate]
            known_channels = {x[2] for x in related} - {'unknown'}
            known_releases = {x[4] for x in related} - {'unknown'}
            channel = next(iter(known_channels)) if len(known_channels) == 1 else 'unknown'
            release = next(iter(known_releases)) if len(known_releases) == 1 else 'unknown'
            # Default to unknown if no lifecycle observation was made. Treat an
            # observed background even after a visible start as its own cohort.
            visibilities = {x[3] for x, _, duplicate in events.values() if not duplicate}
            visibility = ('hidden' if 'hidden' in visibilities or 'login_backgrounded' in events else
                          'visible' if 'visible' in visibilities else 'unknown')
            g = groups[kind, platform, channel, release, visibility]
            g['started'] += 1
            g['coldOnly'] += started == 'login_start'
            finals = [(stage, events[stage]) for stage in TERMINALS[kind] if stage in events]
            # The first usable destination owns the endpoint, even when invitation
            # setup later leads to assets. Never count an exchange alone as ready.
            if kind == 'planetHandoff' and len(finals) == 2 and 'open_failed' not in events:
                finals = [min(finals, key=lambda item: item[1][0][0])]
            if kind == 'planetHandoff' and finals:
                if 'planet_assets_ready' in events and 'planet_invite_ready' in events:
                    ambiguous |= events['planet_assets_ready'][0][0] == events['planet_invite_ready'][0][0]
                if finals[0][0] != 'open_failed':
                    ambiguous |= 'exchange_done' not in events
                end_at = finals[0][1][0][0]
                ambiguous |= any(v[0][0] > end_at for name, v in events.items()
                                 if name not in ('planet_assets_ready', 'planet_invite_ready'))
            stage = None
            terminal_at = None
            settled = None
            if ambiguous or len(finals) > 1 or len(known_channels) > 1 or len(known_releases) > 1:
                outcome = 'invalid'
            elif finals:
                stage, (end, settled, uncertain) = finals[0]
                terminal_at = end[0]
                outcome = ('invalid' if uncertain or not 0 <= terminal_at - at <= WAIT else
                           TERMINALS[kind][stage])
            elif now >= received + WAIT:
                outcome, settled = 'incomplete', received + WAIT
            else:
                outcome = 'pending'
            g['outcomes'][outcome] += 1
            if settled is not None and previous_at is not None and previous_at < settled <= now and outcome != 'invalid':
                fresh += 1
            if outcome == 'invalid':
                continue
            if started != 'login_start' and outcome in ('success', 'redirectSuccess', 'failed', 'timedOut'):
                g['signals']['decidedAttempts'] += 1
                g['signals']['failedOrTimedOut'] += int(outcome in ('failed', 'timedOut'))
            if kind == 'planetHandoff':
                if 'exchange_done' in events and not events['exchange_done'][2] and events['exchange_done'][0][0] >= at:
                    g['signals']['exchanged'] += 1
                if outcome == 'success':
                    g['signals'][stage] += 1
                    g['spans']['open_tap→first_ready']['values'].append(terminal_at - at)
            else:
                timeout = events.get('provider_return_connector_timeout')
                if timeout and not timeout[2] and outcome in ('success', 'redirectSuccess') and at <= timeout[0][0] <= terminal_at:
                    g['signals']['recoveredAfterConnectorTimeout'] += 1
                if outcome in ('success', 'redirectSuccess'):
                    wait = None if flow in self.retried else observed_wait(events, channel, stage)
                    metric = g['spans']['observedWait→' + stage]
                    navigation = events.get('provider_return_navigation')
                    if wait is None and navigation and navigation[2]:
                        # A terminal exists. Conflicting navigation records prevent
                        # pairing, but do not establish a second provider sign-in.
                        metric['invalid'] += 1
                        g['signals']['ambiguousReturnNavigation'] += 1
                    elif wait is None:
                        metric['missing'] += 1
                    else:
                        metric['values'].append(wait)
            for a, b in spans:
                if flow in self.retried and (a.startswith('native_') or b.startswith('native_')):
                    continue
                if kind == 'planetHandoff' and b in ('planet_assets_ready', 'planet_invite_ready') and finals and b != stage:
                    continue
                if a not in events:
                    continue
                metric = g['spans'][a + '→' + b]
                if b not in events:
                    metric['missing'] += 1
                    continue
                left, _, left_uncertain = events[a]
                right, _, right_uncertain = events[b]
                if (left_uncertain or right_uncertain or not 0 <= right[0] - left[0] <= WAIT
                        or (terminal_at is not None and right[0] > terminal_at)):
                    metric['invalid'] += 1
                    continue
                metric['values'].append(right[0] - left[0])
        rows = []
        for (kind, platform, channel, release, visibility), g in sorted(groups.items()):
            observed = {span: dist(x['values'], x['missing'], x['invalid'])
                        for span, x in sorted(g['spans'].items())}
            for span, stats in observed.items():
                stats['includesInteraction'] = (span in MIXED or
                    (channel == 'other' and span.endswith('→provider_popup_open')))
            decisions = g['signals'].get('decidedAttempts', 0)
            failure_rate = g['signals']['failedOrTimedOut'] / decisions if decisions else None
            rows.append({'journey': kind, 'platform': platform, 'channel': channel, 'release': release,
                         'visibility': visibility, 'started': g['started'], 'coldOnly': g['coldOnly'],
                         'signals': dict(g['signals']), 'failureRate': failure_rate,
                         'outcomes': {state: g['outcomes'][state] for state in OUTCOMES},
                         'spans': observed})
        history = {}
        for row in sorted((r for r in rows if r['release'] in self.releases),
                          key=lambda r: self.releases.index(r['release'])):
            key = tuple(row[k] for k in ('journey', 'platform', 'channel', 'visibility'))
            previous = history.get(key)
            if previous:
                delta = {}
                for span, stats in row['spans'].items():
                    before = previous['spans'].get(span)
                    if stats['samples'] and before and before['samples']:
                        delta[span] = {k: stats[k] - before[k] for k in ('p50Ms', 'p90Ms')}
                row['previousObservedRelease'] = previous['release']
                row['deltaMs'] = delta
                if previous['failureRate'] is not None and row['failureRate'] is not None:
                    row['failureRateDelta'] = row['failureRate'] - previous['failureRate']
            history[key] = row
        return rows, fresh


class Lines:
    def __init__(self):
        self.remainder = b''
        self.discarding = False

    def feed(self, chunk):
        parts = chunk.split(b'\n')
        for part in parts[:-1]:
            if not self.discarding and len(self.remainder) + len(part) <= MAX_LINE:
                yield self.remainder + part
            self.remainder = b''
            self.discarding = False
        tail = parts[-1]
        if not self.discarding and len(self.remainder) + len(tail) <= MAX_LINE:
            self.remainder += tail
        else:
            self.remainder = b''
            self.discarding = True


def publish(path, result):
    payload = json.dumps(result, separators=(',', ':'), allow_nan=False)
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', prefix='.latest-',
                                     dir=path.parent, delete=False) as fp:
        temp = Path(fp.name)
        try:
            fp.write(payload + '\n')
            fp.flush()
            os.fsync(fp.fileno())
            temp.replace(path)
            directory = os.open(path.parent, os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            temp.unlink(missing_ok=True)
    for row in result['rows']:
        print(json.dumps({'event': 'ddc_wallet_journey_cohort', 'asOf': result['asOf'], **row},
                         separators=(',', ':')), flush=True)
    print(json.dumps({'event': 'ddc_wallet_journey_report', 'cohorts': len(result['rows']),
                      **{k: v for k, v in result.items() if k != 'rows'}},
                     separators=(',', ':')), flush=True)


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(3)
        except subprocess.TimeoutExpired:
            process.kill()


def source_info(container):
    info = subprocess.check_output(
        ['docker', 'inspect', '--format', '{{.Id}} {{.Created}} {{.State.Running}}', container],
        stderr=subprocess.DEVNULL, timeout=10, text=True).split()
    if len(info) != 3 or not re.fullmatch('[a-f0-9]{64}', info[0]) or info[2] != 'true':
        raise RuntimeError('collector_not_running')
    return info[0], parse_date(info[1])


def monitor(container, report, threshold, timeout, poll, releases):
    source, created_at = source_info(container)
    previous = json.loads(report.read_text()) if report.exists() else None
    previous_at = parse_date(previous['asOf']) if previous else None
    previous_source = previous['source']['containerId'] if previous else None
    state = Journeys(releases)
    cut = clock()
    requested = cut - WINDOW
    args = ['docker', 'logs', '--timestamps']
    # Bound history to the rolling window. Read once on attach; the second
    # command follows live from the same boundary. Inclusive replay is harmless.
    with subprocess.Popen(args + ['--since', date(requested), '--until', date(cut), source],
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as process:
        try:
            lines = Lines()
            deadline = time.monotonic() + 60
            with selectors.DefaultSelector() as selector:
                selector.register(process.stdout, selectors.EVENT_READ)
                while selector.select(max(0, deadline - time.monotonic())) and time.monotonic() < deadline:
                    chunk = os.read(process.stdout.fileno(), 65_536)
                    if not chunk:
                        break
                    for line in lines.feed(chunk):
                        state.evidence(line, clock())
                else:
                    raise RuntimeError('collector_history_read_timed_out')
            if process.wait(5):
                raise RuntimeError('collector_history_read_failed')
        finally:
            stop(process)
    with subprocess.Popen(args + ['--since', date(cut), '--follow', source],
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as process:
        try:
            lines = Lines()
            next_check = 0
            with selectors.DefaultSelector() as selector:
                selector.register(process.stdout, selectors.EVENT_READ)
                while True:
                    ready = selector.select(max(0, next_check - time.monotonic()))
                    if ready:
                        chunk = os.read(process.stdout.fileno(), 65_536)
                        if not chunk:
                            raise RuntimeError('collector_log_stream_ended')
                        now = clock()
                        for line in lines.feed(chunk):
                            state.evidence(line, now)
                    if (mono := time.monotonic()) < next_check:
                        continue
                    next_check = mono + poll
                    if process.poll() is not None:
                        raise RuntimeError('collector_log_stream_ended')
                    now = clock()
                    rows, fresh = state.reduce(now, previous_at)
                    changed = previous_source is not None and previous_source != source
                    due = ('attach' if previous_at is None or changed else
                           'count' if fresh >= threshold else
                           'interval' if now - previous_at >= timeout * 1000 else None)
                    if not due:
                        continue
                    if source_info(container)[0] != source:
                        raise RuntimeError('collector_replaced')
                    publish(report, {'schemaVersion': 2, 'asOf': date(now), 'windowStart': date(now - WINDOW),
                                     'trigger': due, 'settledSincePrevious': fresh if not changed else None,
                                     'source': {'containerId': source, 'createdAt': date(created_at),
                                                'changedSincePrevious': changed,
                                                'requestedFromOnAttach': date(requested),
                                                'firstLogOnAttachOrLive': date(state.first_log) if state.first_log else None,
                                                'retentionCoverage': 'unverified'},
                                     'input': {'invalidEventsOrRowsSinceAttach': state.invalid_rows,
                                               'droppedAtCapacitySinceAttach': state.dropped},
                                     'rows': rows, 'planetAssetReady': asset_signal(rows)})
                    previous_at, previous_source = now, source
        finally:
            stop(process)


def asset_signal(rows):
    return 'reported' if any(row['signals'].get('planet_assets_ready') for row in rows) else 'not_observed'


def snapshot(releases, now):
    state = Journeys(releases)
    lines = Lines()
    while True:
        chunk = sys.stdin.buffer.read(65536)
        for line in lines.feed(chunk or b'\n'):
            if line.lstrip().startswith(b'{'):
                line = date(now).encode() + b' ' + line
            state.evidence(line, now)
        if not chunk:
            break
    rows, _ = state.reduce(now)
    print(json.dumps({'schemaVersion': 2, 'asOf': date(now), 'windowStart': date(now - WINDOW),
                      'rows': rows, 'planetAssetReady': asset_signal(rows),
                      'invalid': state.invalid_rows, 'dropped': state.dropped}, separators=(',', ':')))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--container', default='ddc-journey-collector-v86')
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--output', type=Path)
    mode.add_argument('--stdin', action='store_true')
    parser.add_argument('--threshold', type=int, default=20)
    parser.add_argument('--timeout-seconds', type=int, default=300)
    parser.add_argument('--poll-seconds', type=int, default=15)
    args = parser.parse_args()
    releases = list(dict.fromkeys(os.getenv('DDC_JOURNEY_RELEASES', '').split()))
    if (not re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9._-]*', args.container) or
            min(args.threshold, args.timeout_seconds, args.poll_seconds) < 1 or
            args.poll_seconds > args.timeout_seconds or
            len(releases) > 32 or any(not RELEASE.fullmatch(s) for s in releases)):
        parser.error('invalid monitor settings')
    try:
        if args.stdin:
            return snapshot(releases, clock())
        monitor(args.container, args.output, args.threshold, args.timeout_seconds, args.poll_seconds, releases)
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError, RuntimeError):
        # A subprocess error can carry its raw output. Do not write it to the
        # report or journal. An unsuccessful service exit is itself monitored.
        raise SystemExit('wallet journey monitor stopped: collector stream or report unavailable')


if __name__ == '__main__':
    main()
