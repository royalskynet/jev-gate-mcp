#!/bin/bash
# Hourly zero-token watchdog for the Jev cascade daemon (:8793).
# Every hook that calls the cascade fails open, so a dead daemon is invisible:
# 12-05..12-07 it crash-looped ~47h on a renamed dependency and nothing complained.
# Pushes only on change. One failed probe is ignored (a restart takes seconds);
# CASCADE_WATCH_FAILS (default 2) in a row counts as down. Same shape as zen-free-watch.sh.
set -u
D="$HOME/.jevgate"
mkdir -p "$D"
URL="${CASCADE_WATCH_URL:-http://127.0.0.1:${JEV_CASCADE_PORT:-8793}/health}"
MAX_FAILS="${CASCADE_WATCH_FAILS:-2}"
# Alerts go to Scribe; $HOME-relative so a test HOME gets its stub, never the real channel.
notify() { printf '%s\n' "$1" | "$HOME/.hermes/profiles/coco/scripts/brief/notify" "Jev cascade"; }

# 1. daemon
HEALTH=$(curl -s -m 5 "$URL" 2>/dev/null || true)
if printf '%s' "$HEALTH" | grep -q '"ok":true'; then UP=1; else UP=0; fi
CLOUD_FAILS=$(printf '%s' "$HEALTH" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("cloud_fails", 0))' 2>/dev/null)
case "$CLOUD_FAILS" in ''|*[!0-9]*) CLOUD_FAILS=0 ;; esac
PREV=$(cat "$D/cascade-watch.state" 2>/dev/null || echo up)
FAILS=$(cat "$D/cascade-watch.fails" 2>/dev/null || echo 0)
if [ "$UP" = 1 ]; then
  FAILS=0
  if [ "$PREV" = down ]; then notify "✅ Jev cascade（:8793）恢復了"; fi
  echo up > "$D/cascade-watch.state"
else
  FAILS=$((FAILS + 1))
  if [ "$FAILS" -ge "$MAX_FAILS" ] && [ "$PREV" != down ]; then
    notify "⚠️ Jev cascade（:8793）連續 ${FAILS} 次探測失敗。decide、compact、route-judge 都會靜默退回直連。看 ~/.jevgate/cascade.err.log"
    echo down > "$D/cascade-watch.state"
  fi
fi
echo "$FAILS" > "$D/cascade-watch.fails"

# 1b. consecutive cloud failures reported by that same /health response. A missing
# daemon says nothing about the cloud count, so it leaves this state untouched.
CLOUD_MAX_FAILS="${CASCADE_WATCH_CLOUD_FAILS:-5}"
CPREV=$(cat "$D/cascade-watch.cloud" 2>/dev/null || echo up)
if [ "$UP" = 1 ]; then
  if [ "$CLOUD_FAILS" -ge "$CLOUD_MAX_FAILS" ]; then
    if [ "$CPREV" != down ]; then
      notify "⚠️ 雲端裁決連續 ${CLOUD_FAILS} 次失敗。看 ~/.jevgate/cascade.err.log"
      echo down > "$D/cascade-watch.cloud"
    fi
  elif [ "$CLOUD_FAILS" = 0 ] && [ "$CPREV" = down ]; then
    notify "✅ 雲端裁決恢復了"
    echo up > "$D/cascade-watch.cloud"
  fi
fi

# 2. PII scrub gate (:4102). Every cloud call scrubs through it first and fails closed, so a dead
# gate leaves cascade /health green while decide/compact 502. Same 2-miss rule as the daemon.
SCRUB_URL="${CASCADE_WATCH_SCRUB_URL:-http://127.0.0.1:4102/health}"
if curl -s -m 5 "$SCRUB_URL" 2>/dev/null | grep -q '"ok":true'; then SUP=1; else SUP=0; fi
SPREV=$(cat "$D/cascade-watch.scrub" 2>/dev/null || echo up)
SFAILS=$(cat "$D/cascade-watch.scrub.fails" 2>/dev/null || echo 0)
if [ "$SUP" = 1 ]; then
  SFAILS=0
  if [ "$SPREV" = down ]; then notify "✅ 脫敏閘道（:4102）恢復了"; fi
  echo up > "$D/cascade-watch.scrub"
else
  SFAILS=$((SFAILS + 1))
  if [ "$SFAILS" -ge "$MAX_FAILS" ] && [ "$SPREV" != down ]; then
    notify "⚠️ 脫敏閘道（:4102）連續 ${SFAILS} 次探測失敗。雲端路徑（decide、compact 的 Zen/free pool）會全部 502。看 ~/dev/litellm-presidio-poc/logs/ensure.log"
    echo down > "$D/cascade-watch.scrub"
  fi
fi
echo "$SFAILS" > "$D/cascade-watch.scrub.fails"

# 3. launchd jobs of this stack whose script or venv no longer exists (a cleanup deleted it;
# launchd keeps respawning and exits 127). Mechanical diff of plist paths vs disk, no list of
# "what should exist". Push on change only.
PL_DIR="${CASCADE_WATCH_PLIST_DIR:-$HOME/Library/LaunchAgents}"
MISSING=$(python3 - "$PL_DIR" <<'PY' 2>/dev/null
import plistlib, sys, os, glob
out = []
for f in sorted(glob.glob(os.path.join(sys.argv[1], '*.plist'))):
    try:
        d = plistlib.load(open(f, 'rb'))
    except Exception:
        continue
    label = d.get('Label', '')
    if not (label.startswith('local.jev-gate.') or label == 'com.royalskynet.pii-gateway'):
        continue
    cands = list(d.get('ProgramArguments', [])[:2]) + [d.get('Program', '')]
    cands += [v for v in (d.get('EnvironmentVariables') or {}).values() if isinstance(v, str) and ':' not in v]
    for c in cands:
        if isinstance(c, str) and c.startswith('/') and ' ' not in c and not os.path.exists(c):
            out.append(f'{label} -> {c}')
print('\n'.join(sorted(set(out))))
PY
)
MPREV=$(cat "$D/cascade-watch.missing" 2>/dev/null || true)
if [ "$MISSING" != "$MPREV" ]; then
  printf '%s' "$MISSING" > "$D/cascade-watch.missing"
  if [ -n "$MISSING" ]; then
    notify "$(printf '⚠️ launchd 任務指到不存在的檔案（被清理刪掉？）：\n%s' "$MISSING")"
  else
    notify "✅ launchd 任務的路徑都回來了（先前缺的已恢復）"
  fi
fi

echo "$(date -u +%FT%TZ) up=$UP fails=$FAILS cloud_fails=$CLOUD_FAILS"
