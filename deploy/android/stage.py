"""Prepare a signed Wallet APK and matching nginx/API inputs in a new, offline staging directory."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

SIGNER = "a421d1b4025c25b91ac83b7d8011158f5d333d262217ccdfbd8fc745a73d9a5b"
ORIGIN = "https://app.datadance.ai/downloads/"

def stage(source, output, expected_sha):
    if output.exists() or output.is_symlink():
        raise ValueError("Use a new staging path")
    with tempfile.TemporaryDirectory(dir=output.parent) as temporary:
        root = Path(temporary)
        apk = root / 'staging.apk'
        shutil.copyfile(source, apk)
        with apk.open('rb') as f:
            digest = hashlib.file_digest(f, 'sha256').hexdigest()
        if digest != expected_sha:
            raise ValueError("Release digest mismatch")
        signature = subprocess.check_output(['apksigner', 'verify', '--print-certs', apk], text=True)
        signers = re.findall(r'^Signer #\d+ certificate SHA-256 digest: ([a-fA-F0-9]+)$', signature, re.M)
        if signers != [SIGNER]:
            raise ValueError("Unexpected Android signing certificate")
        metadata = subprocess.check_output(['aapt', 'dump', 'badging', apk], text=True)
        match = re.match(r"package: name='ai\.datadance\.wallet' versionCode='([1-9]\d{0,9})' versionName='(\d+\.\d+\.\d+)'", metadata)
        if not match or 'application-debuggable' in metadata:
            raise ValueError("Unexpected package, version or debug flag")
        build, version = match.groups()
        filename = f'datadance-wallet-{version}-{build}.apk'
        url = ORIGIN + filename
        apk.rename(root / filename)
        (root / 'SHA256SUMS').write_text(f'{digest}  {filename}\n')
        (root / 'latest.conf').write_text(
            'location = /downloads/latest.apk {\n'
            '    add_header Cache-Control "no-store" always;\n'
            f'    return 302 {url};\n'
            '}\n')
        # Existing installed apps check for a version in the filename.
        (root / 'recommended.env').write_text(
            f'APP_DOWNLOAD_URL_ANDROID={url}\n'
            f'APP_LATEST_VERSION_ANDROID={version}\n'
            f'APP_LATEST_BUILD_ANDROID={build}\n')
        os.rename(root, output)

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("approved_sha256")
    args = parser.parse_args()
    stage(args.apk, args.output, args.approved_sha256)
