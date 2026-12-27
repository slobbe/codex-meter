#!/usr/bin/env bash
set -euo pipefail
shopt -s extglob

fail() {
    echo "$1" >&2
    exit 1
}

action=${1:-}
case "$action" in
    prepare|finalize)
        tag="v$(jq -er '.version' package.json)"
        pending="## [Unreleased] $tag"
        ;;
    extract) tag=${2:-} ;;
    latest) ;;
    *) fail 'Usage: changelog.sh prepare | finalize | extract vX.Y.Z | latest' ;;
esac
if [[ $action != latest && ! $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    fail 'Expected a tag in vX.Y.Z format'
fi

# Updates apply only to the first section. Extraction can select an older release.
mapfile -t lines < CHANGELOG.md
start=
fence=
opening='^ {0,3}(`{3,}|~{3,})'
end=${#lines[@]}
for i in "${!lines[@]}"; do
    line=${lines[i]%$'\r'}
    if [[ -n $fence ]]; then
        closing="^ {0,3}${fence:0:1}{${#fence},}[[:blank:]]*$"
        if [[ $line =~ $closing ]]; then fence=; fi
        continue
    fi
    if [[ $line =~ $opening ]]; then
        fence=${BASH_REMATCH[1]}
        continue
    fi
    [[ $line == '## '* ]] || continue
    if [[ -n ${start:-} ]]; then
        end=$i
        break
    fi
    if [[ $action != extract || $line == "## $tag ("* ]]; then
        start=$i
        heading=$line
    fi
done

if [[ $action == latest ]]; then
    if [[ -n ${start:-} ]]; then
        for line in "${lines[@]:start:end-start}"; do printf '%s\n' "${line%$'\r'}"; done
    fi
    exit 0
fi
[[ -n ${start:-} ]] || fail "No changelog entry found for $tag"

if [[ $action == prepare ]]; then
    if [[ $heading == '## [Unreleased]'* ]]; then
        sed -i "$((start + 1))c\\$pending" CHANGELOG.md
    else
        sed -i "$((start + 1))i\\$pending\\n" CHANGELOG.md
    fi
    exit 0
fi

notes=()
for line in "${lines[@]:start+1:end-start-1}"; do
    notes+=("${line%$'\r'}")
done
body=$(printf '%s\n' "${notes[@]}")
body=${body##+([[:space:]])}
body=${body%%+([[:space:]])}
[[ -n $body ]] || fail "Changelog entry for $tag is empty"

if [[ $action == extract ]]; then
    if [[ ${RELEASE_HIGHLIGHTS:-} =~ [^[:space:]] ]]; then
        printf '%s\n\n' "$RELEASE_HIGHLIGHTS"
    fi
    printf '%s\n' "$body"
    exit 0
fi

metadata=$(jq -er '."version-name"' src/metadata.json)
[[ v$metadata == "$tag" ]] || fail "Expected $tag in src/metadata.json"
# A retry must keep the original release date.
date_pattern='[0-9]{4}-[0-9]{2}-[0-9]{2}'
if [[ $heading =~ ^"## $tag ("$date_pattern")"$ ]]; then
    exit 0
fi
[[ $heading == "$pending" ]] || fail "Expected $pending in CHANGELOG.md"
date=${2:-$(date +%F)}
[[ $date =~ ^$date_pattern$ ]] || fail 'Expected a date in YYYY-MM-DD format'
sed -i "$((start + 1))c\\## $tag ($date)" CHANGELOG.md
