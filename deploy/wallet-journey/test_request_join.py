import json
import unittest

from request_join import aggregate, ROUTES
from test_summarize import event, flow, T, RELEASE
from test_login_report import record
import summarize as m


def log(message, rid, **fields):
    return (m.date(T+400)+' '+json.dumps(dict(message=message, reqId=rid,
            email='secret@example.invalid', **fields))).encode()


def fixture(name='otpSend', index=1, duration=200):
    rid = flow(index+10)
    start, finish, method, url = ROUTES[name]
    meta = dict(release=RELEASE,channel='email_otp',visibility='visible')
    return [record(event(index,sorted(start)[0],T,**meta),
                   event(index,sorted(finish)[0],T+300,requestId=rid,**meta),receipt=T+400),
            log('Request completed',rid,method=method,url=url,status=200,duration=duration)]


class JoinTests(unittest.TestCase):
    def test_network_requires_matching_event_and_server(self):
        for name in ('otpSend', 'otpVerify'):
            line, server = fixture(name)
            stamp, body = line.split(b' ', 1)
            row = json.loads(body)
            entry = {k:row['events'][1][k] for k in ('flow','stage','at')}
            entry['otpNetwork'] = [245, 50, 0, 10, -1, 210, 40]
            def sample(*entries):
                row['otpNetworks'] = entries
                timed = stamp + b' ' + json.dumps(row).encode()
                return aggregate([timed, server])['stages'][name]['2xx']
            result = sample(entry)
            self.assertEqual(result['dnsMs'], [1, 0])
            self.assertNotIn('tlsMs', result)
            self.assertEqual(result['requestToFirstByteMs'], [1, 210])
            for args in [(entry,entry), (dict(entry,at=T),), (dict(entry,otpNetwork=['private']*7),)]:
                self.assertNotIn('dnsMs', sample(*args))

    def test_four_exact_pairs_and_private_smtp(self):
        lines = [log('email_otp_send_latency',flow(11),smtpAttemptMs=100,smtpConnectionSetupMs=0)]
        for i, name in enumerate(ROUTES,1):
            lines.extend(fixture(name,i))
        report = aggregate(reversed(lines))
        for name in ROUTES:
            self.assertEqual(report['stages'][name]['2xx']['outsideServerMs'],[1,100])
        self.assertEqual(report['stages']['otpSend']['2xx']['smtpConnectionSetupMs'],[1,0])
        self.assertNotIn('smtpAttemptMs', report['stages']['session']['2xx'])
        for item in ('secret', 'b7bfeaf4-', RELEASE, '/api/'):
            self.assertNotIn(item,json.dumps(report))

    def test_missing_duplicate_mismatched_or_negative(self):
        a,b = fixture()
        x,y = fixture('session')
        for lines in ([a], [a,b,b], [a,b,a], [a,b,x,y], [a,y], fixture(duration=-1),
                      fixture(duration=301), fixture(duration=True), [b,b'bad']):
            self.assertFalse(any(aggregate(lines)['stages'].values()))

    def test_smtp_never_borrowed_or_inferred(self):
        timing = log('email_otp_send_latency',flow(11),smtpAttemptMs=100)
        for extra in ([], [timing,timing], [log('email_otp_send_latency',flow(10),smtpAttemptMs=50)],
                      [log('email_otp_send_latency',flow(11),smtpAttemptMs=201)]):
            group = aggregate(fixture()+extra)['stages']['otpSend']['2xx']
            self.assertNotIn('smtpAttemptMs',group)
            self.assertEqual(group['serverMs'],[1,200])

    def test_residual_median_is_paired(self):
        lines = []
        for i, (duration, elapsed) in enumerate([(100,600),(400,450),(500,900)],1):
            a,b = fixture(index=i,duration=duration)
            lines.extend([a.replace(str(T+300).encode(),str(T+elapsed).encode()),b])
        group = aggregate(lines)['stages']['otpSend']['2xx']
        self.assertEqual(group['outsideServerMs'],[3,400])

class TimeoutTests(unittest.TestCase):
    def scenario(self, action='send', duration=1000, rid=None, interrupted=False):
        name = 'otp'+action.title()
        phase = 'otp_'+action
        terminal = event(1,'login_timeout',T+20001)
        final = event(1,phase+'_done',T+20000)
        if rid:
            final['requestId'] = rid
        return [record(event(1,phase+'_start'),final,terminal,
                       reasons=[dict(terminal,phase=phase,reason='timeout')],receipt=T+20100),
                log('email_otp_received',flow(11),flow=flow(1),stage=action),
                log('Request interrupted' if interrupted else 'Request completed',flow(11),
                    method='POST',url=ROUTES[name][3],status=None if interrupted else 200,
                    duration=duration,phases={'entry':100,'smtp':duration-100})]

    def test_timeout_before_headers_and_slow_smtp_are_separate(self):
        for duration in (1000,21000):
            lines=self.scenario(duration=duration)+[log('email_otp_send_latency',flow(11),
                smtpAttemptMs=duration-100,smtpAcceptMs=duration-100,smtpConnectionSetupMs=250)]
            result=aggregate(lines[::-1])
            self.assertFalse(result['stages']['otpSend'])
            group=result['timeoutEvidence']['otpSend']['flowHint.completed']
            self.assertEqual(group['serverMs'],[1,duration])
            self.assertEqual(group['clientMs'],[1,20000])
            self.assertEqual(group['smtpAcceptMs'],[1,duration-100])
            self.assertNotIn('outsideServerMs',group)
            for s in (flow(1),flow(11),'secret@example.invalid'):
                self.assertNotIn(s,json.dumps(result))

    def test_interrupted_and_after_headers(self):
        for rid, label in [(None,'flowHint'),(flow(11),'requestId')]:
            g=aggregate(self.scenario('verify',19000,rid,True))['timeoutEvidence']['otpVerify']
            self.assertEqual(g[label+'.interrupted']['entry'],[1,100])

    def test_missing_conflicting_and_replayed_are_not_matches(self):
        a,b,c=self.scenario()
        for lines in ([a,c],[a,b,b,c],[a,b,c,c],[a,a.replace(str(T+20000).encode(),str(T+19999).encode()),b,c],self.scenario(rid=flow(4)),
                      [a,b,self.scenario('verify')[2]]):
            self.assertFalse(aggregate(lines)['timeoutEvidence'])

    def test_smtp_after_disconnect_and_no_inferred_timeouts(self):
        lines = self.scenario(interrupted=True)
        mail = log('email_otp_send_latency',flow(11),smtpAttemptMs=22000,smtpAcceptMs=22000)
        report = aggregate(lines+[mail])
        self.assertEqual(report['timeoutEvidence']['otpSend']['flowHint.interrupted']['smtpAcceptMs'],[1,22000])
        self.assertFalse(aggregate([lines[0].replace(b'"timeout"',b'"other"'),*lines[1:]])['timeoutEvidence'])
        self.assertFalse(aggregate(lines+[log('email_otp_received',flow(11),flow=flow(2),stage='send')])['timeoutEvidence'])

    def test_identical_client_redelivery_only_recovers_timeout_evidence(self):
        a,b,c=self.scenario()
        r=aggregate([a,b,c,a])
        self.assertEqual(r['timeoutEvidence']['otpSend']['flowHint.completed']['clientMs'],[1,20000])
        self.assertFalse(r['stages']['otpSend'])
        self.assertFalse(aggregate([a,b,c,a,b])['timeoutEvidence'])
        self.assertFalse(aggregate([a,b,c,a.replace(b'web',b'android')])['timeoutEvidence'])
