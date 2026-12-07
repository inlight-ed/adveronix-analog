#!/usr/bin/env bash
# Создаёт теги и релизы GitHub для версий из CHANGES.md, у которых ещё нет тега.
# Коммит версии — самый новый коммит, в заголовке которого есть «vX.Y:» (например «v2.4: …»).
# Текст релиза — раздел «## vX.Y» из CHANGES.md. Уже существующие теги не трогаются.
# DRY_RUN=1 — только показать, что будет сделано.
set -euo pipefail

versions=$(grep -oE '^## v[0-9]+(\.[0-9]+)+' CHANGES.md | sed 's/^## //' | tac)   # от старых к новым
code_version="v$(grep -oE "^const VERSION = '[0-9.]+'" Code.gs | grep -oE '[0-9][0-9.]*')"

for v in $versions; do
  if git rev-parse -q --verify "refs/tags/$v" >/dev/null; then
    echo "$v: тег уже есть"; continue
  fi
  esc=${v//./\\.}
  sha=$(git log --format='%H%x09%s' | grep -E $'\t'"(.* )?${esc}:" | head -1 | cut -f1 || true)
  if [ -z "$sha" ] && [ "$v" = "$code_version" ]; then sha=$(git rev-parse HEAD); fi
  if [ -z "$sha" ]; then echo "$v: коммит не найден — пропуск"; continue; fi
  notes=$(mktemp)
  awk -v h="## $v" '$0 == h {on=1; next} /^## / && on {exit} on' CHANGES.md > "$notes"
  echo "$v → ${sha:0:7}"
  if [ "${DRY_RUN:-}" = 1 ]; then sed 's/^/    /' "$notes"; continue; fi
  gh release create "$v" --target "$sha" --title "$v" --notes-file "$notes"
done
