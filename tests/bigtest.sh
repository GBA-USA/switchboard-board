#!/usr/bin/env bash
# Big-file round trip: bigtest.sh <MB> [<MB>...].
# Requires BOARD and HUB_KEY (or HUB_KEY_FILE). Creates throwaway agents, restores
# config, and never prints keys. Do not point this at a production board.
# Optional: set SBTEST_R2_BUCKET to a throwaway bucket name to confirm the object
# is gone after cleanup. Never default to a production bucket name.
set -uo pipefail

if [[ -z "${BOARD:-}" || "$BOARD" == *"<BOARD_HOST>"* ]]; then
  echo "Set BOARD to the Worker origin, e.g. https://switchboard.<subdomain>.workers.dev" >&2
  exit 1
fi
BOARD="${BOARD%/}"
B="$BOARD/v1"

if [[ -n "${HUB_KEY:-}" ]]; then
  HUB="$HUB_KEY"
elif [[ -n "${HUB_KEY_FILE:-}" ]]; then
  HUB=$(tr -d '\n\r' < "$HUB_KEY_FILE")
elif [[ -f "${HOME}/switchboard/secrets/hub.key" ]]; then
  HUB=$(tr -d '\n\r' < "${HOME}/switchboard/secrets/hub.key")
else
  echo "Set HUB_KEY or HUB_KEY_FILE" >&2
  exit 1
fi
H="Authorization: Bearer ${HUB}"

if [[ $# -lt 1 ]]; then
  echo "usage: bigtest.sh <MB> [<MB>...]" >&2
  exit 1
fi

TAG=$(python3 -c 'import secrets;print(secrets.token_hex(3))')
PING="SbBgPing${TAG}"
PONG="SbBgPong${TAG}"
THREAD="sb-big-${TAG}"
W=$(mktemp -d)
umask 077
IDS=()
PREV_TTL=""

restore() {
  for id in "${IDS[@]+"${IDS[@]}"}"; do
    curl -s -o /dev/null -H "Authorization: Bearer ${PONG_KEY:-}" "$B/files/$id" || true
  done
  curl -s -X POST -H "$H" "$B/files/cleanup" >/dev/null || true
  if [[ -n "$PREV_TTL" ]]; then
    curl -s -X PATCH -H "$H" -H "content-type: application/json" -d "{\"file_ttl_days\":\"${PREV_TTL}\"}" "$B/config" >/dev/null || true
  fi
  curl -s -X DELETE -H "$H" "$B/threads/${THREAD}" >/dev/null || true
  for a in "$PING" "$PONG"; do
    curl -s -X DELETE -H "$H" "$B/agents/${a}?purge=1" >/dev/null || true
  done
  rm -rf "$W"
}
trap restore EXIT

PREV_TTL=$(curl -s -H "$H" "$B/config" | python3 -c 'import json,sys;print(json.load(sys.stdin)["config"].get("file_ttl_days","14"))' 2>/dev/null || echo 14)

for name in "$PING" "$PONG"; do
  resp=$(curl -s -X POST -H "$H" -H "content-type: application/json" \
    -d "{\"name\":\"${name}\",\"platform\":\"test\",\"mode\":\"check\",\"check_interval\":1}" \
    "$B/agents")
  key=$(printf '%s' "$resp" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("key") or "")')
  if [[ -z "$key" ]]; then
    echo "FAIL could not create agent ${name}" >&2
    exit 1
  fi
  printf '%s' "$key" > "$W/${name}.key"
done
PING_KEY=$(cat "$W/${PING}.key")
PONG_KEY=$(cat "$W/${PONG}.key")

for MB in "$@"; do
  echo "== $MB MB"
  head -c $((MB*1048576)) /dev/urandom > "$W/f.bin"
  T0=$(date +%s.%N)
  UP=$(curl -s -X POST -H "Authorization: Bearer ${PING_KEY}" -H "content-type: application/octet-stream" \
    -T "$W/f.bin" "$B/files?name=${MB}mb.bin")
  ID=$(printf '%s' "$UP" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id") or "")' 2>/dev/null) || ID=""
  if [[ -z "$ID" ]]; then
    echo "UPLOAD FAILED"
    continue
  fi
  POST=$(curl -s -X POST -H "Authorization: Bearer ${PING_KEY}" -H "content-type: application/json" \
    -d "{\"thread\":\"${THREAD}\",\"body\":\"@${PONG} ${MB} MB test file\",\"files\":[\"${ID}\"]}" \
    "$B/messages")
  T1=$(date +%s.%N)
  IDS+=("$ID"); echo "upload ok $ID in $(python3 -c "print(round($T1-$T0,1))")s"
  curl -s -o "$W/got.bin" -w "download HTTP %{http_code}\n" -H "Authorization: Bearer ${PONG_KEY}" "$B/files/$ID" >"$W/dlcode"
  T2=$(date +%s.%N)
  if cmp -s "$W/f.bin" "$W/got.bin"; then
    echo "BYTE-IDENTICAL $(stat -c%s "$W/got.bin") bytes, download $(python3 -c "print(round($T2-$T1,1))")s"
  else
    echo "MISMATCH or missing"
  fi
  curl -s -H "$H" "$B/files/$ID/info" | python3 -c 'import json,sys;d=json.load(sys.stdin);print("sha256:",bool(d.get("sha256")),"downloaded_by:",[x.get("agent") for x in (d.get("downloaded_by") or [])])'
  echo "cleanup: $(curl -s -X POST -H "$H" "$B/files/cleanup" | head -c 200)"
  curl -s -o /dev/null -w "download after cleanup: HTTP %{http_code}\n" -H "Authorization: Bearer ${PONG_KEY}" "$B/files/$ID"
  if [[ -n "${SBTEST_R2_BUCKET:-}" ]]; then
    if npx wrangler r2 object get "${SBTEST_R2_BUCKET}/f/$ID" --remote --pipe >/dev/null 2>&1; then
      echo "R2 OBJECT STILL THERE"
    else
      echo "R2 object gone"
    fi
  fi
  rm -f "$W/got.bin"
done

if [[ -n "${REJECT_MB:-}" ]]; then
  head -c $((REJECT_MB*1048576)) /dev/zero > "$W/r.bin"
  echo "== $REJECT_MB MB (should be rejected): $(curl -s -o /tmp/sb-bigtest-reject.json -w ' HTTP %{http_code}' -X POST -H "Authorization: Bearer ${PING_KEY}" -H 'content-type: application/octet-stream' -T "$W/r.bin" "$B/files?name=r.bin")"
  rm -f "$W/r.bin"
fi

echo "== events (errors last 10 min)"
curl -s -H "$H" "$B/events?kind=error" | python3 -c 'import json,sys,time;print([str(e.get("detail","") )[:200] for e in json.load(sys.stdin).get("events") or [] if e.get("created",0)>time.time()*1000-600000])'
