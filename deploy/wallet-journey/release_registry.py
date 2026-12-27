"""Resolve build names only from the deployment operator's receipts. No client writes."""
import hashlib
import json
import zipfile
import re
from pathlib import Path

SHA = re.compile('[0-9a-f]{40}')
VERSION = re.compile(r'[0-9]{1,9}(?:\.[0-9]{1,9}){0,3}')


def checked_native(record):
    sha = record['release']
    platform, version, build = record['platform'], record['version'], record['build']
    if (platform not in ('android', 'ios') or not SHA.fullmatch(sha)
            or not VERSION.fullmatch(version) or not re.fullmatch('[0-9]{1,10}', build)):
        raise ValueError('invalid native release receipt')
    return platform, sha, version, build


def from_archive(path, platform, version, build, digest):
    """Run after signature verification, using the distributor's published hash."""
    if not re.fullmatch('[0-9a-f]{64}', digest):
        raise ValueError('invalid artifact digest')
    with path.open('rb') as f:
        check = hashlib.sha256()
        for block in iter(lambda: f.read(1024*1024), b''):
            check.update(block)
        if check.hexdigest() != digest:
            raise ValueError('artifact mismatch')
        with zipfile.ZipFile(f) as archive:
            pattern = (r'(?:base/)?assets/public/ddc-build\.json' if platform == 'android'
                       else r'Payload/[^/]+\.app/public/ddc-build\.json')
            marker, = [item for item in archive.infolist() if re.fullmatch(pattern, item.filename)]
            if marker.file_size > 65536:
                raise ValueError('invalid build marker')
            meta = json.loads(archive.read(marker))
    journey = meta.get('nativeJourney', {})
    if (meta.get('apiEnv') != 'production' or journey.get('v2') is not True
            or journey.get('diagnostics') is not True):
        raise ValueError('missing production diagnostics')
    record = dict(platform=platform, version=version, build=str(build),
                  release=journey['release'], sha256=digest)
    checked_native(record)
    return record


def official_download(directory):
    latest = directory/'android-latest.json'
    if not latest.is_file() or latest.stat().st_size > 4096:
        return None
    info = json.loads(latest.read_bytes())
    version, build = info['versionName'], str(info['versionCode'])
    if not VERSION.fullmatch(version) or not re.fullmatch('[0-9]{1,10}', build):
        return None
    apk = directory/f'datadance-wallet-{version}-{build}.apk'
    if apk.is_symlink() or not apk.is_file() or (directory/'latest.apk').resolve() != apk.resolve():
        return None
    # Older APKs contain no nativeJourney marker. Never infer their build from a date.
    with zipfile.ZipFile(apk) as z:
        marker = z.getinfo('assets/public/ddc-build.json')
        if marker.file_size > 65536 or not json.loads(z.read(marker)).get('nativeJourney'):
            return None
    return from_archive(apk, 'android', version, build, info['sha256'])


def registry(root=Path('/opt/ddc')):
    base = (root / 'wallet-journey/releases.txt').read_text().split()
    if not base or len(base) > 500 or not all(SHA.fullmatch(v) for v in base):
        raise ValueError('invalid release registry')
    seen = dict.fromkeys(base)
    builds = {}
    receipts = []
    # Only successful cutovers in the operator-owned release directory.
    for plan in (root / 'web-releases').glob('wallet-*/plan.json'):
        folder = plan.parent
        active = folder / 'active'
        code = folder / 'cutover.code'
        if not (active.is_file() and code.is_file() and code.read_text().strip() == '0'):
            continue
        if plan.is_symlink() or folder.is_symlink() or plan.stat().st_size > 2_000_000:
            continue
        try:
            sha = json.loads(plan.read_bytes()).get('source')
        except (ValueError, AttributeError):
            continue
        if isinstance(sha, str) and SHA.fullmatch(sha):
            receipts.append((active.stat().st_mtime_ns, sha))
    for path in (root / 'wallet-journey/native-releases').glob('*.json'):
        if path.is_symlink() or path.stat().st_size > 2048:
            continue
        try:
            platform, sha, version, build = checked_native(json.loads(path.read_bytes()))
        except (ValueError, KeyError, TypeError, OSError):
            continue
        receipts.append((path.stat().st_mtime_ns, sha))
        builds.setdefault((platform, sha), set()).add((version, build))
    try:
        latest = official_download(root/'downloads')
        if latest:
            platform, sha, version, build = checked_native(latest)
            receipts.append(((root/'downloads/android-latest.json').stat().st_mtime_ns, sha))
            builds.setdefault((platform, sha), set()).add((version, build))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, zipfile.BadZipFile):
        pass  # A failed or incomplete download cutover cannot drop all login statistics.
    for _, sha in sorted(receipts):
        seen.pop(sha, None)
        seen[sha] = None
    return list(seen)[-500:], builds


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description='Generate a release receipt after store verification')
    parser.add_argument('platform', choices=['ios', 'android'])
    parser.add_argument('archive', type=Path)
    parser.add_argument('version')
    parser.add_argument('build')
    parser.add_argument('sha256')
    args = parser.parse_args()
    print(json.dumps(from_archive(args.archive, args.platform, args.version, args.build, args.sha256)))
