"""Compare two adjacent mature login_report windows. No state, clock or network.

Supply a private login_report spanning exactly twice --hours and ending >=20 min
before asOf. Use one row per window for timings. Finer bins allow rates only.
Alerts are operational signals, not causal estimates or unique-user counts.
"""
import argparse
from collections import Counter, defaultdict
import json
import math
from pathlib import Path
import sys

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))
import login_report as report
import summarize as m

OUTCOMES = set(m.TERMINALS['login'].values()) | {'invalid', 'pending', 'noTerminal'}
PHASES = {'otpSend', 'otpVerify'} | {key for key, _, _ in report.PAIRS if key != 'hidden'}


def require(condition):
    if not condition:
        raise ValueError('Invalid or incomplete login evidence')


def timings(row):
    for key in ('p50Ms', 'p90Ms'):
        if row.get(key) is not None:
            yield key, row['samples'], row[key]
    for key in sorted(PHASES.intersection(row.get('phaseMedians', {}))):
        n, value = row['phaseMedians'][key]
        yield key + 'P50Ms', n, value
    for key in sorted(PHASES.intersection(row.get('phaseP90', {}))):
        n, value = row['phaseP90'][key]
        yield key + 'P90Ms', n, value


def evaluate(report_data, hours=24):
    end, asof, start = (m.parse_date(report_data[key]) for key in ('end', 'asOf', 'start'))
    require(type(hours) is int and hours > 0 and end - start == 2 * hours * report.HOUR)
    require(report_data['partial'] is False and report_data['invalidEvents'] == 0
            and asof >= end + m.WAIT and m.parse_date(report_data['firstLog']) <= start)
    mid = start + hours * report.HOUR
    groups = defaultdict(lambda: [[], []])
    skipped = Counter()
    alerts = []
    comparisons = Counter()
    for row in report_data['rows']:
        key = row['platform'], row['channel'], row['release']
        if (key[0] not in m.PLATFORMS or key[1] not in m.CHANNELS - {'unknown', 'other'}
                or not m.RELEASE.fullmatch(key[2])):
            skipped['unclassifiedRows'] += 1
            continue
        a, b = m.parse_date(row['start']), m.parse_date(row['end'])
        require(start <= a < b <= end and not a < mid < b)
        counts = row['counts']
        require(set(counts) <= OUTCOMES and all(type(v) is int and v >= 0 for v in counts.values())
                and sum(counts.values()) == row['attempts'] and not counts.get('pending'))
        groups[key][int(a >= mid)].append((a, b, row))

    for (platform, channel, release), windows in sorted(groups.items()):
        rates, delays = [], []
        for idx, rows in enumerate(windows):
            counts = Counter()
            last = start + idx * hours * report.HOUR
            for a, b, row in sorted(rows, key=lambda item: item[0]):
                require(a >= last)
                last = b
                counts.update(row['counts'])
            total = sum(counts.values()) - counts['invalid']
            rates.append((total, counts['failed'] + counts['timedOut'],
                          counts['incomplete'] + counts['noTerminal']))
            # Never pool or average percentiles, even when a single small bin
            # is the only nonempty bin within the requested window.
            if len(rows) == 1 and rows[0][1] - rows[0][0] == hours * report.HOUR:
                delays.append({k: (n, v) for k, n, v in timings(rows[0][2])})
            else:
                delays.append({})

        def alert(metric, n0, n1, old, new):
            alerts.append(dict(platform=platform, channel=channel, release=release, metric=metric,
                               previousN=n0, currentN=n1, previous=old, current=new))

        n0, n1 = rates[0][0], rates[1][0]
        if min(n0, n1) == 0:
            skipped['unpairedCohorts'] += 1
            continue
        if min(n0, n1) < 30:
            skipped['smallRateCohorts'] += 1
        else:
            for index, name in enumerate(('errorRate', 'incompleteRate'), 1):
                x0, x1 = rates[0][index], rates[1][index]
                old, new = x0 / n0, x1 / n1
                comparisons['rates'] += 1
                pooled = (x0 + x1) / (n0 + n1)
                noise = math.sqrt(pooled * (1 - pooled) * (1 / n0 + 1 / n1))
                if new - old >= max(0.10, 3 * noise):
                    alert(name, n0, n1, round(old, 6), round(new, 6))
        common = delays[0].keys() & delays[1].keys()
        if not common:
            skipped['noComparableTimingCohorts'] += 1
        for metric in sorted(common):
            (a, old), (b, new) = delays[0][metric], delays[1][metric]
            require(type(a) is int and type(b) is int and 0 <= a <= n0 and 0 <= b <= n1
                    and all(type(t) in (int, float) and 0 <= t <= m.WAIT for t in (old, new)))
            if min(a, b) < (50 if metric.lower().endswith('p90ms') else 20):
                skipped['smallTimingPairs'] += 1
                continue
            comparisons['timings'] += 1
            if new >= 1.25 * old and new - old >= (1000 if metric in ('p50Ms', 'p90Ms') else 500):
                alert(metric, a, b, old, new)
    return dict(start=m.date(mid), end=m.date(end), previousStart=m.date(start), asOf=m.date(asof),
                comparisons=dict(comparisons), skipped=dict(skipped), alerts=alerts)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', nargs='?', type=argparse.FileType('r'), default=sys.stdin)
    parser.add_argument('--hours', type=int, default=24)
    args = parser.parse_args()
    try:
        print(json.dumps(evaluate(json.load(args.report), args.hours), sort_keys=True))
    except (ValueError, TypeError, KeyError, OverflowError, AttributeError, OSError):
        sys.exit('Unavailable, inconsistent or immature login report. No alert decision.')
