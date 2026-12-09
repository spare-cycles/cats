#!/usr/bin/env bash
# Packs the version to publish into .ci/package.tgz, with no secret in reach: npm-publish.sh then uploads the
# tarball as is, so no package or dependency code ever runs next to the npm token and the 2FA seed.
#   npm-pack.sh            the newest vX.Y.Z tag on origin/main (fetched now), packed from a worktree of that
#                          tag, when the registry lacks that version. After semantic-release that is the version it
#                          just tagged; on a re-run, or a manual run with PUBLISH_ONLY=1, it is the newest release
#                          that never reached npm. When the registry has it, .ci/package.tgz is not written.
#   npm-pack.sh --dry-run  the checked-out tree under a throwaway prerelease version (0.0.0-dryrun.<pipeline>), so a
#                          dry-run publish can never collide with, or stand in for, a real version.
set -euo pipefail
out="$CI_WORKSPACE/.ci"
mkdir -p "$out"
rm -f "$out/package.tgz" "$out/publish-tag"
name="$(node -p 'require("./package.json").name')"

if [ "${1:-}" = --dry-run ]; then
  tree=.
  npm pkg set version="0.0.0-dryrun.${CI_PIPELINE_NUMBER:-0}"
  echo dryrun > "$out/publish-tag"
else
  git fetch -q --tags origin main
  tag="$(git describe --tags --abbrev=0 --match 'v[0-9]*.[0-9]*.[0-9]*' origin/main)"
  version="${tag#v}"
  if npm view "$name@$version" version >/dev/null 2>&1; then
    echo "$name@$version ($tag, the newest release on origin/main) is already on the registry: nothing to publish"
    exit 0
  fi
  tree="$out/release-tree"
  rm -rf "$tree"
  git worktree add -q --detach "$tree" "$tag"
  (cd "$tree" && npm ci --ignore-scripts)
  echo latest > "$out/publish-tag"
fi

(cd "$tree" && npm pack --pack-destination "$out" >/dev/null)
mv "$out"/*.tgz "$out/package.tgz"
echo "packed $name@$(node -p "require('$tree/package.json').version") into .ci/package.tgz (dist-tag $(cat "$out/publish-tag"))"
