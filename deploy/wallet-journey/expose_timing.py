"""Render an existing API vhost on stdout. Preserve origin, method and credential policy."""
import sys

ORIGINS = ('https://app.datadance.ai', 'https://localhost', 'datadance://localhost')
ROUTES = ('GET|/api/users/me', 'POST|/api/auth/web3auth-login',
          'POST|/api/auth/email-code/send', 'POST|/api/auth/email-code/verify')
BLOCKS = ('location / {', 'location ~ (?i)^/api/auth/web3auth-login/?$ {',
          'location = /api/auth/email-code/send {', 'location = /api/auth/email-code/verify {')
VAR = '$ddc_timing_exposed_v1'
BASE = 'Content-Length,Content-Range'
OLD = f"add_header 'Access-Control-Expose-Headers' '{BASE}' always;"
NEW = OLD.replace(f"'{BASE}'", VAR)


def render(source):
    """Add timing visibility to the same trusted OTP POSTs, including on re-render."""
    tao = ('map "$ddc_timing_client_v1|$request_method|$uri" $ddc_otp_tao {\n    default "";\n'
           + ''.join(f'    "1|{route}" $http_origin;\n' for route in ROUTES[-2:]) + '}\n')
    directive = 'add_header Timing-Allow-Origin $ddc_otp_tao always;'
    plain = source.replace(tao, '').replace('            ' + directive + '\n', '')
    if '$ddc_otp_tao' in plain:
        raise ValueError('unexpected TAO map')
    base = render_ids(plain)
    at = base.index('map "$ddc_timing_client_v1')
    out = base[:at] + tao + base[at:]
    for location in BLOCKS[-2:]:
        start = out.index(location)
        end = out.index('\n    }', start)
        post = out.index("if ($request_method = 'POST') {", start, end)
        pos = out.index(NEW, post, out.index('}', post, end)) + len(NEW)
        out = out[:pos] + '\n            ' + directive + out[pos:]
    if source != plain and out != source:
        raise ValueError('partial TAO configuration')
    return out


def render_ids(source):
    origins = ''.join(f'    "{origin}" 1;\n' for origin in ORIGINS)
    entries = ''.join(f'    "1|{route}" "{BASE},X-Request-Id";\n' for route in ROUTES)
    header = 'map $http_origin $ddc_timing_client_v1 {\n    default 0;\n' + origins + '}\n'
    header += f'map "$ddc_timing_client_v1|$request_method|$uri" {VAR} {{\n    default "{BASE}";\n' + entries + '}\n'
    if source.startswith(header):
        if source.count(VAR) != 21 or source.count(NEW) != 20:
            raise ValueError('partial configuration')
        return source
    if VAR in source:
        raise ValueError('unexpected existing map')
    current = None
    counts = dict.fromkeys(BLOCKS, 0)
    lines = source.splitlines(True)
    for i, line in enumerate(lines):
        if line.strip().startswith('location '):
            current = line.strip()
        if current in counts and line.strip() == OLD:
            lines[i] = line.replace(OLD, NEW)
            counts[current] += 1
    if set(counts.values()) != {5}:
        raise ValueError('unexpected API location layout')
    return header + ''.join(lines)


if __name__ == '__main__':
    sys.stdout.write(render(sys.stdin.read()))
