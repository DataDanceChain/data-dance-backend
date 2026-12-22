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
