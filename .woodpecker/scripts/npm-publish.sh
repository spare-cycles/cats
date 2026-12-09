#!/usr/bin/env bash
# Uploads .ci/package.tgz (written by npm-pack.sh) to npm with a one-time password generated now: the account
# requires 2FA and npm accepts a code for 30 seconds only, so it is made immediately before the one command that
# consumes it. NPM_TOKEN and NPM_TOTP_URI come from Woodpecker secrets held by this step alone; nothing here prints
# them and `set -x` is never on. No tarball means npm-pack.sh found the version already published: nothing to do.
# Both credentials are checked before anything is uploaded: `npm whoami` proves npm_token, and `npm token list` with a
# fresh code proves the 2FA seed in npm_totp_uri (it needs a valid code and changes nothing). A bad credential fails here,
# naming the secret, instead of at the end of a release.
#   npm-publish.sh [--dry-run]
set -euo pipefail
: "${NPM_TOKEN:?NPM_TOKEN is empty}"
: "${NPM_TOTP_URI:?NPM_TOTP_URI is empty}"
out="$CI_WORKSPACE/.ci"
dry=()
[ "${1:-}" != --dry-run ] || dry=(--dry-run)

userconfig="$(mktemp)"
trap 'rm -f "$userconfig"' EXIT
umask 077
printf '//registry.npmjs.org/:_authToken=%s\n' "$NPM_TOKEN" > "$userconfig"
totp() { printf '%s' "$NPM_TOTP_URI" | python3 "$CI_WORKSPACE/.woodpecker/scripts/totp.py"; }
if ! npm whoami --userconfig "$userconfig" >/dev/null 2>&1; then
  echo "FATAL: npm rejected the npm_token secret (npm whoami failed): it is expired, revoked or wrong" >&2
  exit 1
fi
if ! npm token list --userconfig "$userconfig" --otp "$(totp)" >/dev/null 2>&1; then
  echo "FATAL: npm rejected the one-time code made from the npm_totp_uri secret (npm token list failed): the seed is wrong or the token cannot list tokens" >&2
  exit 1
fi
[ -f "$out/package.tgz" ] || { echo "credentials ok; no .ci/package.tgz: nothing to publish"; exit 0; }
# npm accepts a one-time code once, and the seed check above just used this window's: wait for the next window.
sleep "$((30 - $(date +%s) % 30 + 1))"
otp="$(totp)"
npm publish "$out/package.tgz" --userconfig "$userconfig" --tag "$(cat "$out/publish-tag")" --access public --otp "$otp" "${dry[@]}"
echo "published .ci/package.tgz${dry[*]:+ (dry run)}"
