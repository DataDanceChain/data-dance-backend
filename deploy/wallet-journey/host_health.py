"""Read-only Linux host snapshot. Unknown observations are null, not zero."""
import json
import math
from pathlib import Path
import shutil
import stat
import time

JOBS = {
    'guard': Path('/run/ddc-login-guard/current.json'),
    'ops': Path('/run/ddc-experience/ops-report.json'),
    'journey': Path('/var/lib/ddc-wallet-journey-monitor/latest.json'),
}


def measure(fn, *args):
    try:
        return fn(*args)
    except (OSError, ValueError, IndexError, KeyError, ZeroDivisionError):
        return None


def percentage(part, total):
    if 0 <= part <= total and total > 0:
        return round(part * 100 / total, 2)


def cpu():
    with Path('/proc/stat').open(encoding='ascii') as stream:
        fields = stream.readline().split()
    if not fields or fields[0] != 'cpu' or len(fields) < 9:
        raise ValueError()
    # Guest counters are already included in user/nice. Exclude idle and IO wait.
    ticks = list(map(int, fields[1:9]))
    if min(ticks) < 0:
        raise ValueError()
    return ticks


def busy(before, after):
    delta = [b - a for a, b in zip(before, after)]
    if min(delta) >= 0:
        return percentage(sum(delta) - delta[3] - delta[4], sum(delta))


def memory():
    values = {}
    for line in Path('/proc/meminfo').read_text().splitlines():
        key, _, value = line.partition(':')
        if key in ('MemAvailable', 'MemTotal') and value.endswith(' kB'):
            values[key] = int(value.split()[0])
    return percentage(values['MemAvailable'], values['MemTotal'])


def pressure():
    for line in Path('/proc/pressure/memory').read_text().splitlines():
        if line.startswith('some '):
            value = float(dict(pair.split('=') for pair in line.split()[1:])['avg10'])
            if 0 <= value <= 100:
                return value


def disk_free():
    usage = shutil.disk_usage('/')
    return percentage(usage.free, usage.total)


def age(path, now):
    # Only mtime is needed. No report payloads or identifiers are read.
    info = path.stat()
    seconds = now - info.st_mtime
    if stat.S_ISREG(info.st_mode) and info.st_size > 0 and math.isfinite(seconds) and seconds >= 0:
        return int(seconds)


def snapshot():
    before = measure(cpu)
    usage = None
    if before is not None:
        time.sleep(0.25)
        usage = measure(lambda: busy(before, cpu()))
    now = time.time()
    return {
        'cpuBusyPct': usage,
        'memoryAvailablePct': measure(memory),
        'memoryPressureSomeAvg10Pct': measure(pressure),
        'rootFreePct': measure(disk_free),
        'reportAgeSeconds': {name: measure(age, path, now) for name, path in JOBS.items()},
    }


if __name__ == '__main__':
    print(json.dumps(snapshot(), allow_nan=False, separators=(',', ':')))
