"""Read-only login probes. Only aggregate results leave this process."""
import json, os, re, subprocess, sys, time, statistics
from pathlib import Path
ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import login_report as report
import login_alerts
import summarize as m

STATE = Path('/run/ddc-login-guard')
HOUR = report.HOUR


def api_summary(lines, start):
    # Web3Auth 201 means registration, 200 is an existing account.
    times = {'new': [], 'returning': []}
    errors = 0
    for line in lines:
        if not re.search(rb'/api/auth/web3auth-login(?=[ ?"])', line):
            continue
        matched = re.search(rb' (200|201|5\d\d) ([0-9.]+) ms ', re.sub(rb'\x1b\[[0-9;]*m', b'', line))
        if not matched:
            continue
        if matched[1].startswith(b'5'):
            errors += 1
        else:
            times['new' if matched[1] == b'201' else 'returning'].append(float(matched[2]))
    return dict(since=m.date(start), errors=errors, **{
        k: dict(n=len(v), p50Ms=round(statistics.median(v)) if v else None) for k,v in times.items()})


def api_warnings(api):
    out = []
    if api['errors'] >= 3:
        out.append('login_http_5xx')
    for k,limit in [('new', 750), ('returning', 500)]:
        if api[k]['n'] >= 10 and api[k]['p50Ms'] > limit:
            out.append(k + '_account_slow')
    return out


def collect(worker, now):
    if not re.fullmatch('ddcnew-wa-[0-9a-f]{7,40}-forward', worker):
        raise ValueError('unexpected worker')
    result = {}
    try:
        p = subprocess.run(['docker','exec','-i',worker,'node'],input=(ROOT/'db_perf.cjs').read_bytes(),
                           stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=25)
        db = json.loads(p.stdout)
        if p.returncode not in (0,1,2) or db['status'] != ['ok','warn','critical'][p.returncode]:
            raise ValueError('DB probe failed')
        result['database'] = db
    except Exception:
        result['database'] = {'status':'error'}
    try:
        start = now - 6*HOUR
        with subprocess.Popen(['docker','logs','--since',str(start//1000),'--until',str(now//1000),worker],
                              stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as child:
            api = api_summary(child.stdout,start)
        if child.returncode:
            raise RuntimeError('worker logs missing')
        result['api'] = api
    except Exception:
        result['api'] = None
    try:
        end = now - 1800000
        start = end - 48*HOUR
        versions = (ROOT/'releases.txt').read_text().split()
        state, reasons = report.read(report.logs(start-m.WAIT,now),start,now,versions)
        result['login'] = {'comparisons':{}, 'alerts':[], 'windows':{}}
        for hours in (6,24):
            data = report.reduce(state,reasons,end-hours*2*HOUR,end,now,hours*HOUR,(None,None,None))
            if data['partial'] and hours == 24:
                result['login']['windows'][hours] = {'partial':True}
                continue
            evaluated = login_alerts.evaluate(data,hours)
            result['login']['windows'][hours] = evaluated
            if evaluated['comparisons']:
                result['login']['comparisons'][hours] = evaluated['comparisons']
            result['login']['alerts'].extend(dict(a, hours=hours) for a in evaluated['alerts'])
    except Exception:
        result['login'] = None
    return dict(at=m.date(now), **result)


def signals(snapshot):
    db,api,login = (snapshot[k] for k in ('database','api','login'))
    warnings = db.get('warnings',[]) + db.get('critical',[])
    if db['status']=='error':
        warnings.append('database_unavailable')
    warnings.extend(api_warnings(api) if api else ['api_unavailable'])
    if login is None:
        warnings.append('login_unavailable')
    else:
        for a in login['alerts']:
            warnings.append('/'.join((a['platform'],a['channel'],a['release'][:8],str(a['hours'])+'h',a['metric'])))
    return sorted(set(warnings))


def main():
    now = int(time.time()//900)*900000
    snap = collect(sys.argv[1], now)
    snap['warnings'] = signals(snap)
    target = STATE/'current.json'
    prev = json.loads(target.read_text()) if target.exists() else {}
    tmp = STATE/'next.json'
    tmp.write_text(json.dumps(snap))
    tmp.chmod(0o640)
    tmp.replace(target)
    if snap['warnings'] != prev.get('warnings'):
        print('<4>Login guard', json.dumps(snap['warnings'])) if snap['warnings'] else print('<5>Login guard recovered')
    if any(w.endswith('_unavailable') for w in snap['warnings']):
        sys.exit('Login guard incomplete')


if __name__=='__main__':
    main()
