#!/usr/bin/env bash
# Tests for publish-app.sh, in a throwaway folder: nothing here touches the
# real site.
#
#   scripts/publish-app.test.sh
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/publish-app.sh"
root="$(mktemp -d "${TMPDIR:-/var/tmp}/publish-app-test-XXXXXX")"
trap 'rm -rf "$root"' EXIT
export APPS_DIR="$root/site" APPS_URL="https://apps.example.test" KEEP=2
mkdir -p "$APPS_DIR"

failed=0
pass() { echo "ok   $1"; }
fail() { echo "FAIL $1" >&2; failed=1; }

# An update as the app's build lays it out.
build() {
  local version="$1" dir="$root/build-$1-$RANDOM"
  mkdir -p "$dir"
  printf 'app %s' "$version" >"$dir/MyClaude.app.tar.gz"
  printf 'sig-%s\n' "$version" >"$dir/MyClaude.app.tar.gz.sig"
  jq -n --arg v "$version" '{app: "myclaude", version: $v, notes: "Notes for \($v)",
    pub_date: "2026-12-16T13:00:00Z", platform: "darwin-aarch64",
    file: "MyClaude.app.tar.gz", signature: "sig-\($v)"}' >"$dir/update.json"
  echo "$dir"
}

publishes() { "$script" "$1" >/dev/null 2>"$root/err"; }

one="$(build 0.1.1)"
if publishes "$one"; then pass "publishes a first version"; else fail "publishes a first version: $(cat "$root/err")"; fi
latest="$APPS_DIR/myclaude/latest.json"
want='{"version":"0.1.1","notes":"Notes for 0.1.1","pub_date":"2026-12-16T13:00:00Z","platforms":{"darwin-aarch64":{"signature":"sig-0.1.1","url":"https://apps.example.test/myclaude/0.1.1/MyClaude.app.tar.gz"}}}'
if [ "$(jq -c . "$latest")" = "$want" ]; then pass "latest.json is the updater's format"; else fail "latest.json: $(cat "$latest")"; fi
if cmp -s "$one/MyClaude.app.tar.gz" "$APPS_DIR/myclaude/0.1.1/MyClaude.app.tar.gz"; then pass "the file is where the URL points"; else fail "the file is not at the URL's path"; fi

if publishes "$(build 0.1.1)"; then fail "refuses the same version again"; else pass "refuses the same version again"; fi
if publishes "$(build 0.1.0)"; then fail "refuses an older version"; else pass "refuses an older version"; fi
if [ "$(jq -r .version "$latest")" = 0.1.1 ]; then pass "a refused publish leaves latest.json"; else fail "a refused publish changed latest.json"; fi

if publishes "$(build 0.1.10)" && publishes "$(build 0.2.0)"; then pass "publishes newer versions, 0.1.10 after 0.1.1"; else fail "newer versions: $(cat "$root/err")"; fi
kept="$(cd "$APPS_DIR/myclaude" && ls -d */ | tr -d / | sort -V | tr '\n' ' ')"
if [ "$kept" = "0.1.10 0.2.0 " ]; then pass "keeps the newest KEEP versions"; else fail "kept: $kept"; fi

want='[{"name":"myclaude","version":"0.2.0","pub_date":"2026-12-16T13:00:00Z","notes":"Notes for 0.2.0","versions":["0.1.10","0.2.0"]}]'
if [ "$(jq -c . "$APPS_DIR/apps.json")" = "$want" ]; then pass "apps.json lists the app"; else fail "apps.json: $(cat "$APPS_DIR/apps.json")"; fi

# A publish that stopped after the version's folder and before latest.json: the same update goes out on a retry.
half="$(build 0.3.0)"
cp -r "$half" "$APPS_DIR/myclaude/0.3.0"
if publishes "$half" && [ "$(jq -r .version "$latest")" = 0.3.0 ]; then pass "a retry finishes a half-done publish"; else fail "retry after half: $(cat "$root/err")"; fi
other="$(build 0.4.0)"
mkdir -p "$APPS_DIR/myclaude/0.4.0"
printf 'something else' >"$APPS_DIR/myclaude/0.4.0/MyClaude.app.tar.gz"
if publishes "$other"; then fail "refuses a version folder holding another file"; else pass "refuses a version folder holding another file"; fi
rm -rf "$APPS_DIR/myclaude/0.4.0"

bad="$(build 0.5.0)"
jq '.file = "../../evil"' "$bad/update.json" >"$bad/u" && mv "$bad/u" "$bad/update.json"
if publishes "$bad"; then fail "refuses a file name with a path"; else pass "refuses a file name with a path"; fi
bad="$(build 0.5.0)"
jq '.app = "../x"' "$bad/update.json" >"$bad/u" && mv "$bad/u" "$bad/update.json"
if publishes "$bad"; then fail "refuses an app name with a path"; else pass "refuses an app name with a path"; fi
bad="$(build 0.5.0)"
jq '.signature = "sig-other"' "$bad/update.json" >"$bad/u" && mv "$bad/u" "$bad/update.json"
if publishes "$bad"; then fail "refuses a signature that is not the .sig's"; else pass "refuses a signature that is not the .sig's"; fi
bad="$(build 0.5.0)"
rm "$bad/MyClaude.app.tar.gz"
if publishes "$bad"; then fail "refuses a missing file"; else pass "refuses a missing file"; fi
if [ "$(jq -r .version "$latest")" = 0.3.0 ] && [ ! -e "$APPS_DIR/myclaude/0.5.0" ]; then pass "refused publishes leave the site as it was"; else fail "a refused publish changed the site"; fi
if [ -z "$(find "$APPS_DIR" -name '*.incoming*')" ]; then pass "leaves no half-written files"; else fail "half-written files left"; fi

# A folder a stopped publish left for a newer version is not out yet: it never pushes the published one out.
stray="$(build 9.0.0)"
cp -r "$stray" "$APPS_DIR/myclaude/9.0.0"
if KEEP=1 publishes "$(build 0.6.0)"; then pass "publishes beside a newer folder not yet out"; else fail "beside a newer folder: $(cat "$root/err")"; fi
url="$(jq -r '.platforms["darwin-aarch64"].url' "$latest")"
if [ -f "$APPS_DIR/${url#"$APPS_URL"/}" ]; then pass "latest.json's file is still there after pruning"; else fail "latest.json points at $url, which is gone"; fi
if [ "$(jq -c '.[0].versions' "$APPS_DIR/apps.json")" = '["0.6.0"]' ]; then pass "apps.json lists only versions that are out"; else fail "apps.json: $(cat "$APPS_DIR/apps.json")"; fi
rm -rf "$APPS_DIR/myclaude/9.0.0"

# Another app whose latest.json is broken stays out of apps.json, and every other app stays in.
mkdir -p "$APPS_DIR/zzz"
printf 'not json' >"$APPS_DIR/zzz/latest.json"
if publishes "$(build 0.7.0)" && [ "$(jq -r '.[].name' "$APPS_DIR/apps.json")" = myclaude ]; then pass "a broken app is left out of apps.json"; else fail "broken app: $(cat "$root/err") $(cat "$APPS_DIR/apps.json")"; fi
rm -rf "$APPS_DIR/zzz"

# A folder a stopped publish left between the version out and the next one was never announced:
# the next publish removes it, so it is neither listed nor kept in a published one's place.
cp -r "$(build 0.7.5)" "$APPS_DIR/myclaude/0.7.5"
if publishes "$(build 0.8.0)" && [ ! -e "$APPS_DIR/myclaude/0.7.5" ]; then pass "removes a never-announced folder below the new version"; else fail "stray 0.7.5: $(cat "$root/err")"; fi
if ! jq -e '.[0].versions | index("0.7.5")' "$APPS_DIR/apps.json" >/dev/null; then pass "apps.json does not list a never-announced version"; else fail "apps.json: $(cat "$APPS_DIR/apps.json")"; fi

# An app whose published folder was removed by hand lists no versions, never a stray newer one.
mkdir -p "$APPS_DIR/other"
jq '.version = "1.1.0"' "$latest" >"$APPS_DIR/other/latest.json"
cp -r "$(build 1.0.0)" "$APPS_DIR/other/1.0.0"
cp -r "$(build 5.0.0)" "$APPS_DIR/other/5.0.0"
if publishes "$(build 0.9.0)" && [ "$(jq -c '.[] | select(.name == "other") | .versions' "$APPS_DIR/apps.json")" = '[]' ]; then pass "lists nothing for an app whose published folder is gone"; else fail "other: $(cat "$root/err") $(cat "$APPS_DIR/apps.json")"; fi
rm -rf "$APPS_DIR/other"

# A never-announced folder that cannot be removed stops the publish before it is announced, and
# a retry, once it can be, finishes it.
cp -r "$(build 0.9.5)" "$APPS_DIR/myclaude/0.9.5"
mkdir -p "$APPS_DIR/myclaude/0.9.5/stuck"
touch "$APPS_DIR/myclaude/0.9.5/stuck/file"
chmod 555 "$APPS_DIR/myclaude/0.9.5/stuck"
next="$(build 0.10.0)"
if publishes "$next"; then fail "stops when a never-announced folder cannot be removed"; else pass "stops when a never-announced folder cannot be removed"; fi
if [ "$(jq -r .version "$latest")" = 0.9.0 ]; then pass "announces nothing while one is left"; else fail "announced $(jq -r .version "$latest")"; fi
chmod 755 "$APPS_DIR/myclaude/0.9.5/stuck"
if publishes "$next" && [ ! -e "$APPS_DIR/myclaude/0.9.5" ] && [ "$(jq -r .version "$latest")" = 0.10.0 ]; then pass "a retry removes it and announces"; else fail "retry: $(cat "$root/err")"; fi

# A half-copied folder from a publish that died is cleared by the next one.
mkdir -p "$APPS_DIR/myclaude/.incoming-0.10.5"
printf 'half' >"$APPS_DIR/myclaude/.incoming-0.10.5/MyClaude.app.tar.gz"
if publishes "$(build 0.11.0)" && [ ! -e "$APPS_DIR/myclaude/.incoming-0.10.5" ]; then pass "clears a dead publish's half-copied folder"; else fail "half-copied folder left: $(cat "$root/err")"; fi

# A site folder this user cannot write to is refused before anything is touched.
locked="$root/locked"
mkdir -p "$locked"
chmod 555 "$locked"
if APPS_DIR="$locked" publishes "$(build 1.0.0)"; then fail "refuses a site folder it cannot write to"; else pass "refuses a site folder it cannot write to"; fi
if grep -q "not writable" "$root/err"; then pass "says the folder is not writable"; else fail "message: $(cat "$root/err")"; fi
chmod 755 "$locked"

exit "$failed"
