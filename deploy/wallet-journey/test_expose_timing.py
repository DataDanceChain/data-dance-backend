import unittest
import expose_timing as e


class TimingHeaders(unittest.TestCase):
    def test_only_intended_blocks(self):
        src = ''.join(x + '\n' + (e.OLD + '\n') * 5 + '}\n'
                      for x in (*e.BLOCKS, 'location /other {'))
        out = e.render(src)
        self.assertEqual(e.render(out), out)
        self.assertEqual(out.count(e.OLD), 5)
        self.assertEqual(out.count(e.NEW), 20)
        self.assertEqual(out.count('X-Request-Id'), 4)
        self.assertEqual(out.split('}\n', 2)[2].replace(e.NEW, e.OLD), src)
        with self.assertRaises(ValueError):
            e.render(src.replace(e.OLD, '', 1))
