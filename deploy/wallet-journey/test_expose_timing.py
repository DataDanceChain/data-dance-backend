import unittest
import expose_timing as e


class TimingHeaders(unittest.TestCase):
    def test_only_intended_blocks(self):
        src = ''.join(x + '\n' + (e.OLD + '\n') * 5 + '}\n'
                      for x in (*e.BLOCKS, 'location /other {'))
        out = e.render_ids(src)
        self.assertEqual(e.render_ids(out), out)
        self.assertEqual(out.count(e.OLD), 5)
        self.assertEqual(out.count(e.NEW), 20)
        self.assertEqual(out.count('X-Request-Id'), 4)
        self.assertEqual(out.split('}\n', 2)[2].replace(e.NEW, e.OLD), src)
        with self.assertRaises(ValueError):
            e.render_ids(src.replace(e.OLD, '', 1))

    def test_otp_timing_only_on_two_posts(self):
        src = ''.join(x + "\n        if ($request_method = 'POST') {\n" + e.OLD
                      + '\n        }\n' + (e.OLD + '\n') * 4 + '    }\n' for x in e.BLOCKS)
        out = e.render(src)
        self.assertEqual(e.render(out), out)
        self.assertEqual(e.render(e.render_ids(src)), out)
        self.assertEqual(out.count('add_header Timing-Allow-Origin'), 2)
        self.assertEqual(out.count('$http_origin;'), 2)
        with self.assertRaises(ValueError):
            e.render(out.replace('            add_header Timing-Allow-Origin $ddc_otp_tao always;\n', '', 1))
