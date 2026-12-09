#!/usr/bin/env bash
# Publishes package.json's version to npm when the registry does not have it yet, with a one-time password
# generated now: the account requires 2FA and npm rejects a code older than its 30-second window, so the code is
# made immediately before the one command that consumes it, never earlier in the step.
#   npm-publish.sh [--dry-run]
# NPM_TOKEN and NPM_TOTP_URI come from Woodpecker secrets. Nothing here prints them and `set -x` is never on.
# Idempotent on purpose: semantic-release has already pushed the release commit and tag by now, and a publish that
# failed (an expired code, npm down) is retried by running this again, since the version is then still absent.
# A dry run publishes a throwaway prerelease version (npm refuses a dry-run publish over a version that exists),
# under the `dryrun` tag, so it proves the pack, the token and the code on any branch and can never touch a real
# version. It consumes no code (a dry run sends no write).
set -euo pipefail
: "${NPM_TOKEN:?NPM_TOKEN is empty}"
: "${NPM_TOTP_URI:?NPM_TOTP_URI is empty}"
dry=()
tag=latest
if [ "${1:-}" = --dry-run ]; then
  dry=(--dry-run)
  tag=dryrun
  npm pkg set version="0.0.0-dryrun.${CI_PIPELINE_NUMBER:-0}"
fi

name="$(node -p 'require("./package.json").name')"
version="$(node -p 'require("./package.json").version')"
userconfig="$(mktemp)"
trap 'rm -f "$userconfig"' EXIT
umask 077
printf '//registry.npmjs.org/:_authToken=%s\n' "$NPM_TOKEN" > "$userconfig"

if [ "${#dry[@]}" -eq 0 ] && NPM_CONFIG_USERCONFIG="$userconfig" npm view "$name@$version" version >/dev/null 2>&1; then
  echo "$name@$version is already on the registry: nothing to publish"
  exit 0
fi

otp="$(printf '%s' "$NPM_TOTP_URI" | python3 .woodpecker/scripts/totp.py)"
npm publish --userconfig "$userconfig" --tag "$tag" --otp "$otp" "${dry[@]}"
echo "$name@$(node -p 'require("./package.json").version') ${dry[*]:+(dry run) }published"
