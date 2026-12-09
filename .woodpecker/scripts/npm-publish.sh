#!/usr/bin/env bash
# Uploads .ci/package.tgz (written by npm-pack.sh) to npm with a one-time password generated now: the account
# requires 2FA and npm accepts a code for 30 seconds only, so it is made immediately before the one command that
# consumes it. NPM_TOKEN and NPM_TOTP_URI come from Woodpecker secrets held by this step alone; nothing here prints
# them and `set -x` is never on. No tarball means npm-pack.sh found the version already published: nothing to do.
#   npm-publish.sh [--dry-run]
set -euo pipefail
: "${NPM_TOKEN:?NPM_TOKEN is empty}"
: "${NPM_TOTP_URI:?NPM_TOTP_URI is empty}"
out="$CI_WORKSPACE/.ci"
[ -f "$out/package.tgz" ] || { echo "no .ci/package.tgz: nothing to publish"; exit 0; }
dry=()
[ "${1:-}" != --dry-run ] || dry=(--dry-run)

userconfig="$(mktemp)"
trap 'rm -f "$userconfig"' EXIT
umask 077
printf '//registry.npmjs.org/:_authToken=%s\n' "$NPM_TOKEN" > "$userconfig"
otp="$(printf '%s' "$NPM_TOTP_URI" | python3 "$CI_WORKSPACE/.woodpecker/scripts/totp.py")"
npm publish "$out/package.tgz" --userconfig "$userconfig" --tag "$(cat "$out/publish-tag")" --access public --otp "$otp" "${dry[@]}"
echo "published .ci/package.tgz${dry[*]:+ (dry run)}"
