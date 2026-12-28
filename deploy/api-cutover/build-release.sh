#!/usr/bin/env bash
# Package exactly the tested Git tree. Never send an operator checkout to Docker.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
mode=${1:-bundle}
out=${2:?Specify a fresh output directory outside the repository}
case "$mode" in bundle|image) ;; *) echo 'Expected bundle or image' >&2; exit 2;; esac
rev=$(git rev-parse --verify HEAD)
clean() {
  test "$(git rev-parse HEAD)" = "$rev" && test -z "$(git status --porcelain --untracked-files=normal)" ||
    { echo 'Use a clean, stable Git checkout' >&2; exit 1; }
}
clean
mkdir -p "$(dirname "$out")"
out="$(cd "$(dirname "$out")" && pwd -P)/$(basename "$out")"
case "$out/" in "$(pwd -P)/"*) echo 'Choose an output directory outside Git' >&2; exit 2;; esac
test ! -e "$out"
if [ "$mode" = image ]; then docker info >/dev/null; fi
bash deploy/api-cutover/check-release.sh
clean
tmp=$(mktemp -d "$(dirname "$out")/.ddc-release.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
# Use tracked runtime files only. No local config, certificates, fixtures or CI credentials.
git archive --format=tar "$rev" -- Dockerfile .dockerignore package.json yarn.lock src prisma config public scripts |
  gzip -n >"$tmp/backend.tar.gz"
python3 - "$tmp/backend.tar.gz" <<'PY'
import sys,tarfile
from pathlib import PurePosixPath
with tarfile.open(sys.argv[1]) as tar:
    expected={'Dockerfile','.dockerignore','package.json','yarn.lock','src/server.js','prisma/schema.prisma'}
    for m in tar:
        p=PurePosixPath(m.name.lower())
        if (not (m.isfile() or m.isdir()) or p.is_absolute() or '..' in p.parts or
            set(p.parts) & {'keys','keys_fixed','secrets','node_modules','.git'} or
            '.env' in p.name or p.suffix in {'.p8','.pem','.key','.p12','.pfx','.jks'}):
            raise SystemExit('Unexpected build input')
        expected.discard(m.name)
    if expected:
        raise SystemExit('Incomplete build inputs')
PY
printf '%s\n' "$rev" > "$tmp/REVISION"
if [ "$mode" = image ]; then
  tag="ddc-backend:$rev"
  docker build --platform linux/amd64 --label "org.opencontainers.image.revision=$rev" \
    --iidfile "$tmp/IMAGE_ID" --tag "$tag" - <"$tmp/backend.tar.gz"
  docker run --rm --network none --entrypoint node "$(cat "$tmp/IMAGE_ID")" -e '
    require("sharp");
    if (!require("@prisma/client").Prisma.UserScalarFieldEnum.sessionRevision ||
        require("fs").existsSync("/app/keys_fixed")) process.exit(1)'
  docker save "$tag" | gzip -n >"$tmp/backend-image.tar.gz"
fi
(cd "$tmp"; shasum -a 256 REVISION *.tar.gz > SHA256SUMS; if [ -f IMAGE_ID ]; then shasum -a 256 IMAGE_ID >> SHA256SUMS; fi)
mv "$tmp" "$out"
trap - EXIT
echo "Built $mode $rev"
