# Wallet APK release

Run `python3 deploy/android/stage.py file.apk new-staging-directory approved-sha256`
with Python 3.11+ and Android Build Tools on PATH. Use the digest from the approved
signed build. Staging has no server access. Its output directory must stay private.

1. Confirm in-place upgrade, account, address and signing on the target channel.
   Reject regressions in version or build. Put only the immutable versioned APK
   in the downloads directory. Never overwrite a different digest. Verify the
   full public download against SHA256SUMS.
2. In the app.datadance.ai server block, include the staged latest.conf outside
   the public directory. Validate nginx configuration and reload. Check that
   /downloads/latest.apk returns an uncached 302 and the final download matches
   the release digest. Keep prior URLs available to previously installed builds.
3. Apply recommended.env to the API using normal release tooling. Check
   /api/app/version-policy against the same versioned URL, version and build.
   Keep minimums unset for recommendation only. Do not advertise a Play release
   until available. Roll out the website, Wallet and Huawei QR only after these checks.
4. On failure revert the include and API settings to the preceding approved pair.
   Do not remove versioned files. Never redirect a versioned URL back to latest.
