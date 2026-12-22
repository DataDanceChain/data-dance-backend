import io
import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import host_health as health


class HostHealth(unittest.TestCase):
    def test_snapshot(self):
        ticks = [io.StringIO('cpu 1 0 2 3 0 0 0 0 0 0\n'),
                 io.StringIO('cpu 3 0 3 8 2 0 0 0 2 0\n')]
        files = ['MemTotal: 200 kB\nMemAvailable: 50 kB\n', 'some avg10=1.5 avg60=2 total=1']
        stats = [SimpleNamespace(st_mode=0o100644, st_mtime=1, st_size=10), PermissionError('private'),
                 SimpleNamespace(st_mode=0o100644, st_mtime=3000, st_size=20)]
        with patch.object(health.Path, 'open', side_effect=ticks), \
                patch.object(health.Path, 'read_text', side_effect=files), \
                patch.object(health.Path, 'stat', side_effect=stats), \
                patch.object(health.shutil, 'disk_usage', return_value=SimpleNamespace(free=2, total=10)), \
                patch.object(health.time, 'sleep'), patch.object(health.time, 'time', return_value=2000):
            self.assertEqual(health.snapshot(), {
                'cpuBusyPct': 30, 'memoryAvailablePct': 25, 'memoryPressureSomeAvg10Pct': 1.5,
                'rootFreePct': 20, 'reportAgeSeconds': {'guard': 1999, 'ops': None, 'journey': None}})

    def test_unknown(self):
        with patch.object(health.Path, 'open', side_effect=OSError('private')), \
                patch.object(health.Path, 'stat', side_effect=FileNotFoundError()), \
                patch.object(health.shutil, 'disk_usage', side_effect=PermissionError()):
            result = health.snapshot()
        self.assertNotIn('private', json.dumps(result))
        self.assertTrue(all(value is None for value in result.pop('reportAgeSeconds').values()))
        self.assertTrue(all(value is None for value in result.values()))

    def test_invalid_samples(self):
        self.assertIsNone(health.busy([2]*8, [1]*8))
        self.assertIsNone(health.busy([1]*8, [1]*8))
        with patch.object(health.Path, 'read_text', return_value='some avg10=nan'):
            self.assertIsNone(health.pressure())
