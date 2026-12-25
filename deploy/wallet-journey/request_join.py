"""Private, read-only aggregation of mixed timestamped collector and API logs."""
from collections import Counter, defaultdict
import json
import statistics
import sys

import summarize as m

ROUTES = {
    'otpSend': ({'otp_send_start'}, {'otp_send_done'}, 'POST', '/api/auth/email-code/send'),
    'otpVerify': ({'otp_verify_start'}, {'otp_verify_done'}, 'POST', '/api/auth/email-code/verify'),
    'account': ({'login_account_request_start'}, {'login_account_response'}, 'POST', '/api/auth/web3auth-login'),
    'session': (m.SESSION_STARTS, m.SESSION_RESULTS, 'GET', '/api/users/me'),
}
STAGES = {stage: (name, side) for name, spec in ROUTES.items()
          for side, stages in enumerate(spec[:2]) for stage in stages}
PATHS = tuple(spec[3] for spec in ROUTES.values())
OTP_PATHS = (ROUTES['otpSend'][3], ROUTES['otpVerify'][3])
PHASES = ('entry', 'sendCheck', 'lookup', 'smtp', 'recordDelivery', 'verifyCode', 'loadAccount', 'createAccount')
SMTP = ('smtpAttemptMs', 'smtpAcceptMs', 'smtpPoolWaitMs', 'smtpConnectionSetupMs',
        'smtpSetupAndQueueMs', 'smtpEnvelopeMs', 'smtpMessageMs')


def uuid(value):
    return isinstance(value, str) and m.FLOW.fullmatch(value)


def once(table, key, value):
    # Even identical replays disqualify this measurement. Never pick the best.
    table[key] = None if key in table else value


def replay_safe(table, key, value):
    # Only for the timeout diagnostic. Conflicts remain ambiguous permanently.
    if table.setdefault(key, value) != value:
        table[key] = None


def rows(lines):
    for line in lines:
        if len(line) > m.MAX_LINE:
            continue
        stamp, _, body = line.partition(b' ')
        try:
            received = m.parse_date(stamp.decode('ascii'))
            row = json.loads(body)
        except (ValueError, RecursionError, OverflowError, OSError):
            continue
        if isinstance(row, dict):
            yield received, row


def medians(groups):
    return {name: {outcome: {key: [len(v), statistics.median(v)] for key, v in group.items()}
                   for outcome, group in buckets.items()} for name, buckets in groups.items()}


def timeout_evidence(timeouts, pairs, ingress, requests, references, mails, omitted):
    # Client flow is only an untrusted hint. Never put it into the exact request
    # distribution, or subtract clocks when a server can outlive client abort.
    result = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
    for key, terminal in timeouts.items():
        pair = pairs.get(key, {})
        a, b = pair.get(0), pair.get(1)
        seen = ingress.get(key)
        if not terminal or not a or not b or not seen:
            omitted['timeoutMissingOrRepeated'] += 1
            continue
        rid, received = seen
        server = requests.get(rid)
        name = key[1]
        if (not server or server[:2] != ROUTES[name][2:] or a[1:3] != b[1:3]
                or not a[0] <= b[0] <= terminal <= a[0]+m.WAIT
                or not a[0]-120000 <= received <= terminal+m.WAIT
                or (b[3] is not None and b[3] != rid)
                or references[rid] != int(b[3] is not None)):
            omitted['timeoutConflictOrMissingServer'] += 1
            continue
        _, _, duration, outcome, phases = server
        if type(duration) is not int or not 0 <= duration <= m.WAIT:
            omitted['timeoutInvalidDuration'] += 1
            continue
        group = result[name][('requestId' if b[3] else 'flowHint') + '.' + outcome]
        group['clientMs'].append(b[0]-a[0])
        group['serverMs'].append(duration)
        for phase in PHASES:
            if type(phases.get(phase)) is int and 0 <= phases[phase] <= duration:
                group[phase].append(phases[phase])
        mail = mails.get(rid)
        if name == 'otpSend' and mail and type(mail.get('smtpAttemptMs')) is int and all(
                type(v) is int and 0 <= v <= mail['smtpAttemptMs'] <= m.WAIT for v in mail.values()
        ) and mail.get('smtpAcceptMs',mail['smtpAttemptMs']) == mail['smtpAttemptMs'] and (
            outcome == 'interrupted' or mail['smtpAttemptMs'] <= duration
        ) and mail.get('smtpEnvelopeMs',0)+mail.get('smtpMessageMs',0) <= mail['smtpAttemptMs']:
            for label, value in mail.items():
                group[label].append(value)
    return medians(result)


NETWORK = ('fetchToHeadersMs', 'headersToDoneMs', 'dnsMs', 'tcpMs', 'tlsMs',
           'requestToFirstByteMs', 'downloadMs')


def network_sample(row, event):
    items = row.get('otpNetworks')
    if not isinstance(items, list) or len(items) > 12 or event.get('channel') != 'email_otp':
        return None
    matches = [x.get('otpNetwork') for x in items if isinstance(x, dict)
               and all(x.get(k) == event[k] for k in ('flow', 'stage', 'at'))]
    if len(matches) != 1 or not isinstance(matches[0], list) or len(matches[0]) != len(NETWORK):
        return None
    if all(type(v) is int and -1 <= v <= 120000 for v in matches[0]):
        return matches[0]


def aggregate(lines):
    networks = {}
    pairs = defaultdict(dict)
    timeout_pairs = defaultdict(dict)
    timeouts, ingress, requests, arrivals = {}, {}, {}, Counter()
    servers, mails, references = {}, {}, Counter()
    for received, row in rows(lines):
        if len(timeouts)+len(ingress)+len(requests)+len(arrivals)+len(pairs) + len(servers) + len(mails) + len(references) > m.MAX_EVENTS:
            raise ValueError('capacity')
        kind = row.get('event', row.get('message'))
        rid = row.get('reqId')
        if kind == 'email_otp_received' and uuid(rid) and uuid(row.get('flow')) and row.get('stage') in ('send','verify'):
            arrivals[rid] += 1
            once(ingress, (row['flow'], 'otp'+row['stage'].title()), (rid, received))
        if kind in ('Request completed','Request interrupted') and uuid(rid) and row.get('url') in OTP_PATHS:
            phases = row.get('phases')
            once(requests, rid, (row.get('method'),row['url'],row.get('duration'),
                                 'completed' if kind == 'Request completed' else 'interrupted',
                                 {k:phases[k] for k in PHASES if type(phases.get(k)) is int} if isinstance(phases,dict) else {}))
        if kind == 'Request completed' and uuid(rid) and row.get('url') in PATHS:
            once(servers, rid, (row.get('method'), row['url'], row.get('status'), row.get('duration')))
        elif kind == 'email_otp_send_latency' and uuid(rid):
            once(mails, rid, {k: row[k] for k in SMTP if k in row})
        elif kind == 'wallet_journey_timing' and isinstance(row.get('events'), list) and len(row['events']) <= 12:
            failures = row.get('loginFailures')
            if isinstance(failures,list) and len(failures) <= 12:
                for f in failures:
                    if (isinstance(f,dict) and uuid(f.get('flow')) and f.get('reason') == 'timeout'
                            and f.get('stage') == 'login_timeout' and f.get('phase') in ('otp_send','otp_verify')
                            and type(f.get('at')) is int and received-m.WAIT <= f['at'] <= received+120000
                            and any(isinstance(e,dict) and e.get('flow') == f['flow']
                                    and e.get('at') == f['at'] and e.get('stage') == 'login_timeout'
                                    for e in row['events'])):
                        replay_safe(timeouts, (f['flow'], 'otp'+f['phase'][4:].title()), f['at'])
            for e in row['events']:
                if not isinstance(e, dict) or not uuid(e.get('flow')) or not isinstance(e.get('stage'), str):
                    continue
                if e['stage'] not in STAGES:
                    continue
                name, side = STAGES[e['stage']]
                rid = e.get('requestId')
                if side and uuid(rid):
                    references[rid] += 1
                at = e.get('at')
                if (type(at) is not int or not received - m.WAIT <= at <= received + 120_000
                        or e.get('platform') not in tuple(m.PLATFORMS)):
                    continue
                stamp = (at, e['platform'], e.get('release'), rid)
                once(pairs[e['flow'], name], side, stamp)
                if name in ('otpSend', 'otpVerify'):
                    if side and uuid(rid):
                        once(networks, rid, network_sample(row, e))
                    replay_safe(timeout_pairs[e['flow'], name], side, stamp + (e.get('channel'), e.get('visibility')))

    samples = {name: defaultdict(lambda: defaultdict(list)) for name in ROUTES}
    omitted = Counter()
    for (_, name), pair in pairs.items():
        a, b = pair.get(0), pair.get(1)
        if not a or not b or a[1:3] != b[1:3] or not uuid(b[3]) or references[b[3]] != 1:
            omitted['unpairedOrRepeatedClient'] += 1
            continue
        rid = b[3]
        server = servers.get(rid)
        if not server or server[:2] != ROUTES[name][2:]:
            omitted['missingRepeatedOrWrongServer'] += 1
            continue
        status, ms = server[2:]
        elapsed = b[0] - a[0]
        if not (type(status) is int and 200 <= status < 600 and type(ms) is int and 0 <= ms <= elapsed <= m.WAIT):
            omitted['invalidMeasurement'] += 1
            continue
        group = samples[name]['2xx' if status < 300 else 'non2xx']
        group['clientMs'].append(elapsed)
        group['serverMs'].append(ms)
        group['outsideServerMs'].append(elapsed - ms)
        # Overlapping intervals. Never sum them or infer a phase from missing data.
        if networks.get(rid):
            for label, value in zip(NETWORK, networks[rid]):
                if value >= 0:
                    group[label].append(value)
        if name == 'otpSend' and rid in mails:
            mail = mails[rid]
            if (not mail or type(mail.get('smtpAttemptMs')) is not int
                    or not all(type(v) is int and 0 <= v <= mail['smtpAttemptMs'] <= ms for v in mail.values())
                    or mail.get('smtpAcceptMs', mail['smtpAttemptMs']) != mail['smtpAttemptMs']
                    or sum(mail.get(k, 0) for k in ('smtpEnvelopeMs', 'smtpMessageMs')) > mail['smtpAttemptMs']):
                omitted['unreliableSmtp'] += 1
                continue
            for label, value in mail.items():
                group[label].append(value)
    unique = {k:v for k,v in ingress.items() if v and arrivals[v[0]] == 1}
    evidence = timeout_evidence(timeouts, timeout_pairs, unique, requests, references, mails, omitted)
    return dict(stages=medians(samples), timeoutEvidence=evidence, omitted=dict(omitted))


if __name__ == '__main__':
    try:
        print(json.dumps(aggregate(sys.stdin.buffer), sort_keys=True))
    except (ValueError, OSError, TypeError):
        sys.exit('Unavailable or excessive input. Use a shorter complete window.')
