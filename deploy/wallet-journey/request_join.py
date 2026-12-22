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
SMTP = ('smtpAttemptMs', 'smtpAcceptMs', 'smtpPoolWaitMs', 'smtpConnectionSetupMs',
        'smtpSetupAndQueueMs', 'smtpEnvelopeMs', 'smtpMessageMs')


def uuid(value):
    return isinstance(value, str) and m.FLOW.fullmatch(value)


def once(table, key, value):
    # Even identical replays disqualify this measurement. Never pick the best.
    table[key] = None if key in table else value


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


def aggregate(lines):
    pairs = defaultdict(dict)
    servers, mails, references = {}, {}, Counter()
    for received, row in rows(lines):
        if len(pairs) + len(servers) + len(mails) + len(references) > m.MAX_EVENTS:
            raise ValueError('capacity')
        kind = row.get('event', row.get('message'))
        rid = row.get('reqId')
        if kind == 'Request completed' and uuid(rid) and row.get('url') in PATHS:
            once(servers, rid, (row.get('method'), row['url'], row.get('status'), row.get('duration')))
        elif kind == 'email_otp_send_latency' and uuid(rid):
            once(mails, rid, {k: row[k] for k in SMTP if k in row})
        elif kind == 'wallet_journey_timing' and isinstance(row.get('events'), list) and len(row['events']) <= 12:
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
                once(pairs[e['flow'], name], side, (at, e['platform'], e.get('release'), rid))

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
    return dict(stages={name: {outcome: {key: [len(v), statistics.median(v)] for key, v in group.items()}
                               for outcome, group in groups.items()} for name, groups in samples.items()},
                omitted=dict(omitted))


if __name__ == '__main__':
    try:
        print(json.dumps(aggregate(sys.stdin.buffer), sort_keys=True))
    except (ValueError, OSError, TypeError):
        sys.exit('Unavailable or excessive input. Use a shorter complete window.')
