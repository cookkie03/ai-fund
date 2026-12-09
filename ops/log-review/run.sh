#!/usr/bin/env bash
# Daily log review: collect the last 24 h of runtime evidence and have a free
# model (OpenCode, read-only `plan` agent) look for bugs, suspicious behaviour
# and wiki misalignments. Report: .log-review/reports/<date>.md (gitignored);
# high/medium findings become GitHub issues labelled `log-review` (deduplicated).
set -uo pipefail

REPO="${REVIEW_REPO:-/home/luca/ai-fund}"
WORK="$REPO/.log-review"            # gitignored; inside the repo so the read-only agent may read it
OUT="${REVIEW_OUT:-$WORK/reports}"
GH_REPO="${REVIEW_GH_REPO:-cookkie03/ai-fund}"
FILE_ISSUES="${REVIEW_FILE_ISSUES:-1}"   # 0 = report only
MODELS="${REVIEW_MODELS:-kilo/kilo-auto/free opencode/deepseek-v4.1-flash-free kilo/nvidia/nemotron-3-ultra-550b-a55b:free}"
DAY="$(date +%F)"
BUNDLE="$WORK/bundle-$DAY.md"
REPORT="$OUT/$DAY.md"
LOG="$OUT/run-$DAY.log"
export PATH="$HOME/.local/bin:$HOME/.opencode/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

mkdir -p "$OUT" "$WORK"
cd "$REPO" || exit 1

redact() {
  sed -E \
    -e 's/((api[_-]?key|secret[_-]?key|secret|token|password|passwd|authorization)["'"'"' ]*[:=] *)["'"'"']?[^"'"'"' ,}]+/\1[REDACTED]/Ig' \
    -e 's/[Bb]earer +[A-Za-z0-9._~+\/=-]+/Bearer [REDACTED]/g' \
    -e 's/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/[REDACTED]/g' \
    -e 's/\b(PK|AK|CK)[A-Z0-9]{16,}\b/[REDACTED]/g' \
    -e 's/[A-Za-z0-9_+\/=-]{40,}/[REDACTED_LONG]/g'
}

{
  echo "== $(date -Is) collecting"
  {
    docker compose exec -T engine /app/.venv/bin/python - < ops/log-review/collect.py
    echo
    echo "## Container"
    echo
    docker inspect --format 'state={{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{end}} started={{.State.StartedAt}} restarts={{.RestartCount}} image={{.Config.Image}}' \
      "$(docker compose ps -q engine)" 2>&1
    docker compose ps 2>&1
    echo
    echo "## Engine log, last 24 h, deduplicated (count, message)"
    echo
    echo '```'
    docker compose logs --since 24h --no-color engine 2>&1 | sed -E 's/^[^|]*\| //' | cut -c1-400 \
      | sort | uniq -c | sort -nr | head -200
    echo '```'
    echo
    echo "## Engine log, last 80 lines"
    echo
    echo '```'
    docker compose logs --since 24h --no-color --timestamps engine 2>&1 | tail -80 | cut -c1-400
    echo '```'
    echo
    echo "## Commits of the last 48 h (HEAD $(git rev-parse --short HEAD), branch $(git branch --show-current))"
    echo
    git log --since=48.hours --format='- %h %ad %s' --date=iso-strict 2>&1 | head -60
    echo
    echo "## Open log-review issues"
    echo
    gh issue list -R "$GH_REPO" --label log-review --state open --limit 100 --json number,title,body \
      --jq '.[] | "- #\(.number) \(.title) (key: \((.body | capture("log-review-key: (?<k>[a-z0-9-]+)").k) // "?"))"' 2>&1 | head -100
  } | redact > "$BUNDLE"
  echo "bundle: $BUNDLE ($(wc -c < "$BUNDLE") bytes)"

  PREVIOUS="$(ls -1 "$OUT"/20??-??-??.md 2>/dev/null | grep -v "/$DAY.md" | tail -1)"
  PROMPT="$(sed -e "s#{{BUNDLE}}#${BUNDLE#$REPO/}#" -e "s#{{PREVIOUS}}#${PREVIOUS:-none}#" ops/log-review/prompt.md)"

  ok=0
  for M in $MODELS; do
    echo "== $(date -Is) reviewing with $M"
    if timeout 45m opencode run --agent plan -m "$M" "$PROMPT" > "$REPORT.tmp" 2>>"$LOG.stderr" \
       && grep -q '^# ' "$REPORT.tmp"; then
      sed -n '/^# /,$p' "$REPORT.tmp" > "$REPORT"
      ok=1
      echo "report: $REPORT (model $M)"
      break
    fi
    echo "model $M failed or returned no report"
  done
  rm -f "$REPORT.tmp"
  if [ "$ok" = 1 ] && [ "$FILE_ISSUES" = 1 ]; then
    echo "== $(date -Is) filing issues"
    "$REPO/.venv/bin/python" ops/log-review/file_issues.py "$REPORT" --repo "$GH_REPO" || echo "issue filing failed"
  fi
  if [ "$ok" = 0 ]; then
    printf '# Revisione log ai-fund — %s\n\nNessun modello gratuito ha prodotto il report (%s). Bundle: %s\n' \
      "$DAY" "$MODELS" "$BUNDLE" > "$REPORT"
  fi

  find "$WORK" -name 'bundle-*.md' -mtime +14 -delete
  find "$OUT" -name '*.md' -mtime +90 -delete
  find "$OUT" -name 'run-*.log*' -mtime +30 -delete
  echo "== $(date -Is) done"
} >> "$LOG" 2>&1

[ "$ok" = 1 ]
