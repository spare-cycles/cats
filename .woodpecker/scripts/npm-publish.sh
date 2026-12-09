#!/usr/bin/env bash
# Uploads .ci/package.tgz (written by npm-pack.sh) to npm with a one-time password generated now: the account
# requires 2FA and npm accepts a code for 30 seconds only, so it is made immediately before the one command that
# consumes it. NPM_TOKEN and NPM_TOTP_URI come from Woodpecker secrets held by this step alone; nothing here prints
# them and `set -x` is never on. No tarball means npm-pack.sh found the version already published: nothing to do.
# The credentials are proved by `--check`, before anything is pushed: `npm whoami` proves npm_token, and `npm token list` with
# a fresh code proves the 2FA seed in npm_totp_uri (it needs a valid code and changes nothing). A bad credential fails there,
# naming the secret. The publish run does not repeat the seed check: it would take a code in the window `--check` may have used,
# and npm accepts a code once; it always waits for a fresh window before the code that publishes.
#   npm-publish.sh --check      credentials and publish rights only: runs before semantic-release pushes a commit and a tag,
#                               so a failure leaves nothing behind. The account must be a maintainer of the package, or the
#                               package must not exist yet and sit in the @spare-cycles scope (npm answers 403 otherwise).
#   npm-publish.sh [--dry-run]
set -euo pipefail
: "${NPM_TOKEN:?NPM_TOKEN is empty}"
: "${NPM_TOTP_URI:?NPM_TOTP_URI is empty}"
out="$CI_WORKSPACE/.ci"
dry=()
check_only=false
[ "${1:-}" != --dry-run ] || dry=(--dry-run)
[ "${1:-}" != --check ] || check_only=true

userconfig="$(mktemp)"
trap 'rm -f "$userconfig"' EXIT
umask 077
printf '//registry.npmjs.org/:_authToken=%s\n' "$NPM_TOKEN" > "$userconfig"
totp() { printf '%s' "$NPM_TOTP_URI" | python3 "$CI_WORKSPACE/.woodpecker/scripts/totp.py"; }
if ! npm whoami --userconfig "$userconfig" >/dev/null 2>&1; then
  echo "FATAL: npm rejected the npm_token secret (npm whoami failed): it is expired, revoked or wrong" >&2
  exit 1
fi
if $check_only && ! npm token list --userconfig "$userconfig" --otp "$(totp)" >/dev/null 2>&1; then
  echo "FATAL: npm rejected the one-time code made from the npm_totp_uri secret (npm token list failed): the seed is wrong or the token cannot list tokens" >&2
  exit 1
fi
name="$(node -p "require('./package.json').name")"
me="$(npm whoami --userconfig "$userconfig")"
if view="$(npm view "$name" name 2>&1)"; then
  if ! npm view "$name" maintainers --json | node -e '
    const m = JSON.parse(require("fs").readFileSync(0, "utf8")); const l = Array.isArray(m) ? m : [m];
    process.exit(l.some((x) => String(x).split(" ")[0] === process.argv[1]) ? 0 : 1);' "$me"; then
    echo "FATAL: npm account $me is not a maintainer of $name (maintainers: $(npm view "$name" maintainers | tr '\n' ' ')): npm would answer 403 to the publish, after the release pushed a commit and a tag" >&2
    exit 1
  fi
elif printf '%s' "$view" | grep -q E404; then
  case "$name" in
    @spare-cycles/*) ;;
    *) echo "FATAL: $name is not on npm yet and is not in the @spare-cycles scope: publishing it would claim a name that is not ours" >&2; exit 1 ;;
  esac
else
  echo "FATAL: npm view $name failed without a 404, so whether the package exists is unknown: $view" >&2
  exit 1
fi
$check_only && { echo "credentials ok"; exit 0; }
[ -f "$out/package.tgz" ] || { echo "credentials ok; no .ci/package.tgz: nothing to publish"; exit 0; }
# npm accepts a one-time code once, and the `credentials` step may have used this window's: wait for the next window.
sleep "$((30 - $(date +%s) % 30 + 1))"
otp="$(totp)"
npm publish "$out/package.tgz" --userconfig "$userconfig" --tag "$(cat "$out/publish-tag")" --access public --otp "$otp" "${dry[@]}"
echo "published .ci/package.tgz${dry[*]:+ (dry run)}"
