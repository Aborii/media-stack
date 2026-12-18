#!/usr/bin/env bash
# Puts a new version of an app on https://apps.<HOME_DOMAIN>, where the
# installed app looks for updates (the home-domain stack serves the folder).
#
#   scripts/publish-app.sh <folder>
#   scripts/publish-app.sh --run <owner/repo> <run-id> <artifact>
#
# The folder (or the GitHub run's artifact, downloaded with gh) holds the
# app's update file, its .sig, maybe an installer, and update.json, as the
# app's build writes it:
#
#   { "app": "myclaude", "title": "MyClaude", "version": "1.2.3", "notes": "...",
#     "pub_date": "2026-12-16T13:00:00Z", "platform": "darwin-aarch64",
#     "file": "MyClaude.app.tar.gz", "installer": "MyClaude-1.2.3.dmg",
#     "signature": "<the .sig's text>" }
#
# title and installer may be left out. It lays out, under APPS_DIR (default
# /srv/appdata/apps):
#
#   <app>/<version>/         the update, the installer and update.json, one folder per version
#   <app>/latest.json        what the installed app reads (Tauri's updater format)
#   apps.json                every app with its kept releases, newest first, for the site's page
#
# Only a version newer than the published one goes out, and the newest
# KEEP (default 3) versions of each app are kept. latest.json is written last,
# so an app never hears of a version whose file is not all there yet.
#
#   APPS_DIR   where the site's files are
#   APPS_URL   the site's address, in the URLs latest.json gives (default https://apps.home.almofleh.dev)
#   KEEP       how many versions of each app to keep
set -euo pipefail

APPS_DIR="${APPS_DIR:-/srv/appdata/apps}"
APPS_URL="${APPS_URL:-https://apps.home.almofleh.dev}"
KEEP="${KEEP:-3}"

die() { echo "publish-app: $*" >&2; exit 1; }

for tool in jq flock sort; do
  command -v "$tool" >/dev/null || die "$tool is missing"
done
[[ "$KEEP" =~ ^[1-9][0-9]*$ ]] || die "KEEP must be 1 or more, not \"$KEEP\""
[ -d "$APPS_DIR" ] || die "$APPS_DIR does not exist: mkdir -p it first"
[ -w "$APPS_DIR" ] || die "$APPS_DIR is not writable here (made by Docker as root?): chown it to this user"

work="$(mktemp -d "${TMPDIR:-/var/tmp}/publish-app-XXXXXX")"
trap 'rm -rf "$work"' EXIT

case "${1:-}" in
  --run)
    [ "$#" -eq 4 ] || die "usage: publish-app.sh --run <owner/repo> <run-id> <artifact>"
    command -v gh >/dev/null || die "gh is missing"
    from="$work/download"
    gh run download "$3" --repo "$2" --name "$4" --dir "$from"
    ;;
  "" | -*)
    die "usage: publish-app.sh <folder> | --run <owner/repo> <run-id> <artifact>"
    ;;
  *)
    [ "$#" -eq 1 ] || die "usage: publish-app.sh <folder>"
    from="$1"
    ;;
esac
[ -f "$from/update.json" ] || die "no update.json in $from"

field() { jq -er --arg name "$1" '.[$name] | strings' "$from/update.json" || die "update.json has no \"$1\""; }
app="$(field app)"
version="$(field version)"
platform="$(field platform)"
file="$(field file)"
signature="$(field signature)"
pub_date="$(field pub_date)"
notes="$(jq -r '.notes // "" | strings' "$from/update.json")"
title="$(jq -r '.title // "" | strings' "$from/update.json")"
installer="$(jq -r '.installer // "" | strings' "$from/update.json")"

[[ "$app" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "app \"$app\" must be lower-case letters, digits and dashes"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "version \"$version\" must look like 1.2.3"
[[ "$platform" =~ ^[a-z0-9_]+-[a-z0-9_]+$ ]] || die "platform \"$platform\" must look like darwin-aarch64"
[[ "$file" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || die "file \"$file\" must be a plain file name"
[[ "$pub_date" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || die "pub_date \"$pub_date\" must look like 2026-12-16T13:00:00Z"
[ -f "$from/$file" ] && [ -s "$from/$file" ] || die "$from/$file is missing or empty"
[ -n "$signature" ] || die "the signature is empty"
[ "${#title}" -le 60 ] || die "title is longer than 60 characters"
if [ -n "$installer" ]; then
  [[ "$installer" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || die "installer \"$installer\" must be a plain file name"
  [ "$installer" != "$file" ] && [ "$installer" != update.json ] || die "installer \"$installer\" clashes with another file"
  [ -f "$from/$installer" ] && [ -s "$from/$installer" ] || die "$from/$installer is missing or empty"
fi
if [ -f "$from/$file.sig" ] && [ "$(tr -d '\n' <"$from/$file.sig")" != "$(printf '%s' "$signature" | tr -d '\n')" ]; then
  die "update.json's signature is not the one in $file.sig"
fi

# One publish at a time, and everything below reads the site only once it holds the lock.
exec 9>"$APPS_DIR/.publish.lock"
flock 9

place="$APPS_DIR/$app"
mkdir -p "$place"
# Half-copied folders of publishes that died before theirs went in.
rm -rf "$place"/.incoming-*

# Whether version $1 comes before version $2.
older() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -n 1)" = "$1" ]; }

version_folders() {
  find "$1" -mindepth 1 -maxdepth 1 -type d -regextype posix-extended -regex '.*/[0-9]+\.[0-9]+\.[0-9]+' -printf '%f\n' | sort -V
}

# An app's version folders, oldest first, up to and including the one published, and nothing
# when that one's folder is gone: a newer folder is one a publish stopped before announcing.
published_versions() {
  version_folders "$1" | awk -v published="$2" '{ seen[NR] = $0 } $0 == published { for (i = 1; i <= NR; i++) print seen[i]; exit }'
}

published=""
if [ -f "$place/latest.json" ]; then
  published="$(jq -er '.version' "$place/latest.json")" || die "$place/latest.json has no version"
  older "$published" "$version" || die "$app $published is published: $version is not newer"
fi

# The version's folder goes in whole, under a hidden name first. One left by a publish that
# stopped before latest.json is used again when it holds the same update.
if [ -d "$place/$version" ]; then
  cmp -s "$from/$file" "$place/$version/$file" || die "$place/$version holds a different $file: remove it first"
  if [ -n "$installer" ]; then
    cmp -s "$from/$installer" "$place/$version/$installer" || die "$place/$version holds a different $installer: remove it first"
  fi
else
  staging="$place/.incoming-$version"
  rm -rf "$staging"
  mkdir "$staging"
  cp "$from/$file" "$staging/$file"
  [ -z "$installer" ] || cp "$from/$installer" "$staging/$installer"
  cp "$from/update.json" "$staging/update.json"
  chmod -R a+rX "$staging"
  mv "$staging" "$place/$version"
fi

# Folders between the version that is out and this one were left by publishes that stopped before
# announcing them: no app was ever sent there. They go before this one is announced, while they
# are still above the published version: after, nothing would tell them from published ones.
version_folders "$place" | while read -r stray; do
  if older "$stray" "$version" && { [ -z "$published" ] || older "$published" "$stray"; }; then
    rm -rf "${place:?}/$stray"
  fi
done

# Writes a command's output to <target> in one step, and only once the command has succeeded.
write() {
  local target="$1"
  shift
  local fresh
  fresh="$(dirname "$target")/.$(basename "$target").incoming"
  "$@" >"$fresh"
  chmod a+r "$fresh"
  mv "$fresh" "$target"
}

latest_json() {
  jq -n \
    --arg version "$version" --arg notes "$notes" --arg pub_date "$pub_date" \
    --arg platform "$platform" --arg signature "$signature" \
    --arg url "$APPS_URL/$app/$version/$file" \
    '{version: $version, notes: $notes, pub_date: $pub_date,
      platforms: {($platform): {signature: $signature, url: $url}}}'
}
write "$place/latest.json" latest_json

# Older versions go once the new one is out; the published one and any newer folder stay.
published_versions "$place" "$version" | head -n "-$KEEP" | while read -r old; do
  rm -rf "${place:?}/$old"
done

# A file's size in bytes, or null when it is not there.
size_of() { if [ -n "$1" ] && [ -f "$1" ]; then stat -c %s "$1"; else echo null; fi; }

# One kept version, from the update.json published with it: what the site's page lists.
release_json() {
  local folder="$1/$2" kept file installer
  kept="$folder/update.json"
  # A record that is gone or cannot be read leaves the version listed bare, and stops nothing.
  if ! jq -e 'type == "object"' "$kept" >/dev/null 2>&1; then
    [ ! -e "$kept" ] || echo "publish-app: $kept cannot be read: $2 is listed without its details" >&2
    jq -n --arg version "$2" '{version: $version}'
    return
  fi
  file="$(jq -r '.file // "" | strings' "$kept")"
  installer="$(jq -r '.installer // "" | strings' "$kept")"
  jq --argjson file_size "$(size_of "${file:+$folder/$file}")" \
    --argjson installer_size "$(size_of "${installer:+$folder/$installer}")" \
    '{version, pub_date, notes: (.notes // ""), file, file_size: $file_size,
      installer: (.installer // null), installer_size: $installer_size}' "$kept"
}

# Every app on the site, for its page. An app whose latest.json cannot be read is left out with a
# warning, rather than stopping the list for every other app.
apps_json() {
  local latest dir name published version releases title
  for latest in "$APPS_DIR"/*/latest.json; do
    [ -f "$latest" ] || continue
    dir="$(dirname "$latest")"
    name="$(basename "$dir")"
    if ! published="$(jq -er '.version | strings' "$latest")"; then
      echo "publish-app: $latest cannot be read: $name is left out of apps.json" >&2
      continue
    fi
    releases="$(published_versions "$dir" "$published" | while read -r version; do
      release_json "$dir" "$version"
    done | jq -s 'reverse')"
    title="$(jq -r '.title // "" | strings' "$dir/$published/update.json" 2>/dev/null || true)"
    jq --arg name "$name" --arg title "${title:-$name}" --argjson releases "$releases" \
      '{name: $name, title: $title, version: .version, pub_date: .pub_date, notes: .notes,
        latest: ($name + "/latest.json"), versions: ($releases | map(.version) | reverse),
        releases: $releases}' "$latest"
  done | jq -s 'sort_by(.name)'
}
write "$APPS_DIR/apps.json" apps_json

echo "Published $app $version: $APPS_URL/$app/latest.json"
