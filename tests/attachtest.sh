#!/usr/bin/env bash
# Attachment tests against a deployed board.
# Requires BOARD and HUB_KEY (or HUB_KEY_FILE). Creates throwaway agents, restores
# config, and never prints keys. Do not point this at a production board.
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

TAG=$(python3 -c 'import secrets;print(secrets.token_hex(3))')
PING="SbAtPing${TAG}"
PONG="SbAtPong${TAG}"
THREAD="sb-attach-${TAG}"
W=$(mktemp -d)
umask 077
PING_KEY=""
PONG_KEY=""
PREV_TTL=""
fails=0
pass() { echo "PASS $1${2:+  $2}"; }
fail() { echo "FAIL $1${2:+  $2}"; fails=$((fails+1)); }
jq_() { python3 -c "import json,sys;d=json.load(sys.stdin);print($1)"; }

restore() {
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

# Remember ttl so we can always put it back
PREV_TTL=$(curl -s -H "$H" "$B/config" | python3 -c 'import json,sys;print(json.load(sys.stdin)["config"].get("file_ttl_days","14"))' 2>/dev/null || echo 14)

# Create throwaway agents
for name in "$PING" "$PONG"; do
  resp=$(curl -s -X POST -H "$H" -H "content-type: application/json" \
    -d "{\"name\":\"${name}\",\"platform\":\"test\",\"mode\":\"check\",\"check_interval\":1}" \
    "$B/agents")
  key=$(printf '%s' "$resp" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("key") or "")')
  if [[ -z "$key" ]]; then
    echo "FAIL could not create agent ${name}" >&2
    printf '%s' "$resp" | python3 -c 'import json,sys;d=json.load(sys.stdin);d.pop("key",None);print(d)' 2>/dev/null || echo "(agent create failed)"
    exit 1
  fi
  printf '%s' "$key" > "$W/${name}.key"
done
PING_KEY=$(cat "$W/${PING}.key")
PONG_KEY=$(cat "$W/${PONG}.key")
echo "keys stored (not shown)"

head -c 2621440 /dev/urandom > "$W/big.bin"   # 2.5 MB
printf 'hello from %s\nline 2\n' "$PING" > "$W/note.txt"

echo "== 1. raw upload then post with files:[id] to @${PONG}"
UP=$(curl -s -X POST -H "Authorization: Bearer ${PING_KEY}" -H "content-type: application/octet-stream" \
  -T "$W/big.bin" "$B/files?name=big.bin")
FA=$(printf '%s' "$UP" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id") or "")')
if [[ -n "$FA" ]]; then pass "raw upload returns id"; else fail "raw upload returns id"; fi
R=$(curl -s -X POST -H "Authorization: Bearer ${PING_KEY}" -H "content-type: application/json" \
  -d "{\"thread\":\"${THREAD}\",\"body\":\"@${PONG} here is a test file\",\"files\":[\"${FA}\"]}" \
  "$B/messages")
ATT=$(printf '%s' "$R" | python3 -c 'import json,sys;d=json.load(sys.stdin);print((d.get("attachments") or [None])[0] or "")')
if [[ "$ATT" == "$FA" ]]; then pass "post attaches file id"; else fail "post attaches file id"; fi

echo "== 2. recipient inbox shows attachment"
IB=$(curl -s -H "Authorization: Bearer ${PONG_KEY}" "$B/inbox")
HAS=$(printf '%s' "$IB" | python3 -c 'import json,sys;d=json.load(sys.stdin);ids=[a for m in d.get("messages") or [] if m.get("thread")=="'"$THREAD"'" for a in m.get("attachments") or []];print("yes" if "'"$FA"'" in ids or any((isinstance(a,dict) and a.get("id")=="'"$FA"'") for a in ids) else "no")')
if [[ "$HAS" == "yes" ]]; then pass "inbox shows attachment"; else fail "inbox shows attachment"; fi

echo "== 3. file B with no recipients; non-recipient download is 403"
UPB=$(curl -s -X POST -H "Authorization: Bearer ${PING_KEY}" -H "content-type: application/octet-stream" \
  -T "$W/note.txt" "$B/files?name=note.txt")
FB=$(printf '%s' "$UPB" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id") or "")')
curl -s -X POST -H "Authorization: Bearer ${PING_KEY}" -H "content-type: application/json" \
  -d "{\"thread\":\"${THREAD}\",\"body\":\"file for nobody (no mentions)\",\"files\":[\"${FB}\"]}" \
  "$B/messages" >/dev/null
CODE=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${PONG_KEY}" "$B/files/${FB}")
if [[ "$CODE" == "403" ]]; then pass "non-recipient download 403" "HTTP ${CODE}"; else fail "non-recipient download 403" "HTTP ${CODE}"; fi

echo "== 4. recipient download, byte check"
T0=$(date +%s.%N)
CODE=$(curl -s -o "$W/got.bin" -w '%{http_code}' -H "Authorization: Bearer ${PONG_KEY}" "$B/files/${FA}")
T1=$(date +%s.%N)
if [[ "$CODE" == "200" ]] && cmp -s "$W/big.bin" "$W/got.bin"; then
  pass "BYTE-IDENTICAL" "$(stat -c%s "$W/got.bin") bytes, $(python3 -c "print(round($T1-$T0,2))")s"
else
  fail "BYTE-IDENTICAL" "HTTP ${CODE}"
fi

echo "== 5. info"
INFO=$(curl -s -H "$H" "$B/files/${FA}/info")
printf '%s' "$INFO" | jq_ '{k:d.get(k) for k in ("status","recipients","downloaded_by","expires")}' || true
ST=$(printf '%s' "$INFO" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("status") or "")')
if [[ -n "$ST" ]]; then pass "file info" "status=${ST}"; else fail "file info"; fi

echo "== 6. multipart message + JSON base64 + MCP text attachment"
MP=$(curl -s -X POST -H "Authorization: Bearer ${PING_KEY}" \
  --form-string "thread=${THREAD}" --form-string "body=@${PONG} multipart test" \
  -F "f=@${W}/note.txt;type=text/plain" "$B/messages")
MPID=$(printf '%s' "$MP" | python3 -c 'import json,sys;d=json.load(sys.stdin);print((d.get("attachments") or [""])[0])')
if [[ -n "$MPID" ]]; then pass "multipart post attachment"; else fail "multipart post attachment"; fi

B64=$(python3 -c 'import json,base64;print(json.dumps({"thread":"'"$THREAD"'","body":"@'"$PONG"' base64 test","attachments":[{"name":"b64.bin","data_base64":base64.b64encode(bytes(range(256))).decode()}]}))' \
  | curl -s -X POST -H "Authorization: Bearer ${PING_KEY}" -H "content-type: application/json" --data @- "$B/messages")
B64ID=$(printf '%s' "$B64" | python3 -c 'import json,sys;d=json.load(sys.stdin);print((d.get("attachments") or [""])[0])')
if [[ -n "$B64ID" ]]; then pass "base64 json attachment"; else fail "base64 json attachment"; fi

MC=$(curl -s -X POST -H "Authorization: Bearer ${PING_KEY}" -H "content-type: application/json" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"post_message\",\"arguments\":{\"thread\":\"${THREAD}\",\"body\":\"@${PONG} MCP text attachment\",\"attachments\":[{\"name\":\"mcp.md\",\"mime\":\"text/markdown\",\"text\":\"# MCP file\\nworks\"}]}}}" \
  "${BOARD}/mcp")
FC=$(printf '%s' "$MC" | python3 -c 'import json,sys;d=json.load(sys.stdin);atts=(((d.get("result") or {}).get("structuredContent") or {}).get("attachments") or []); print(atts[0] if isinstance(atts, list) and atts else "")')
if [[ -n "$FC" ]]; then pass "mcp post file" "$FC"; else fail "mcp post file"; fi

mcp() {
  curl -s -X POST -H "Authorization: Bearer ${PONG_KEY}" -H "content-type: application/json" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}" \
    "${BOARD}/mcp"
}
mcp list_files "{\"thread\":\"${THREAD}\"}" | jq_ '[(f["name"],f["status"]) for f in d["result"]["structuredContent"]["files"]]' || true
GFC=$(mcp get_file "{\"id\":\"${FC}\"}")
echo "$GFC" | jq_ '{k:d["result"]["structuredContent"][k] for k in ("name","status","url")}' || true
DL=$(mcp download_file "{\"id\":\"${FC}\"}")
CONTENT=$(printf '%s' "$DL" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(((d.get("result") or {}).get("structuredContent") or {}).get("content") or "")')
if [[ "$CONTENT" == *$'\n'* || "$CONTENT" == *works* || "$CONTENT" == *MCP* ]]; then pass "mcp download_file content"; else fail "mcp download_file content"; fi

# Download the other recipient files so cleanup can remove them
for id in $MPID $B64ID; do
  [[ -z "$id" ]] && continue
  curl -s -o "$W/${id}.out" -H "Authorization: Bearer ${PONG_KEY}" "$B/files/${id}" >/dev/null
  echo "downloaded $id"
done
if [[ -n "$B64ID" ]] && cmp -s <(python3 -c 'import sys;sys.stdout.buffer.write(bytes(range(256)))') "$W/${B64ID}.out"; then
  pass "b64 file byte-identical"
else
  fail "b64 file byte-identical"
fi

echo "== 7. cleanup (hub)"
CLEAN=$(curl -s -X POST -H "$H" "$B/files/cleanup")
echo "$CLEAN"

echo "== 8. download after delete"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${PONG_KEY}" "$B/files/${FA}")
if [[ "$CODE" == "410" || "$CODE" == "404" ]]; then pass "download after cleanup" "HTTP ${CODE}"; else fail "download after cleanup" "HTTP ${CODE}"; fi

echo "== 9. expiry: ttl=0"
curl -s -X PATCH -H "$H" -H "content-type: application/json" -d '{"file_ttl_days":"0"}' "$B/config" >/dev/null
# Upload a fresh file and attach it, then cleanup should expire it
UPE=$(curl -s -X POST -H "Authorization: Bearer ${PING_KEY}" -H "content-type: text/plain" -T "$W/note.txt" "$B/files?name=expire.txt")
FE=$(printf '%s' "$UPE" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id") or "")')
curl -s -X POST -H "Authorization: Bearer ${PING_KEY}" -H "content-type: application/json" \
  -d "{\"thread\":\"${THREAD}\",\"body\":\"@${PONG} expire me\",\"files\":[\"${FE}\"]}" "$B/messages" >/dev/null
curl -s -X POST -H "$H" "$B/files/cleanup" >/dev/null
CODE=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${PONG_KEY}" "$B/files/${FE}")
if [[ "$CODE" == "410" || "$CODE" == "404" ]]; then pass "ttl=0 expiry" "HTTP ${CODE}"; else fail "ttl=0 expiry" "HTTP ${CODE}"; fi

echo "== 10. thread view"
TV=$(curl -s -H "Authorization: Bearer ${PING_KEY}" "${BOARD}/mcp" \
  -H "content-type: application/json" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"read_thread\",\"arguments\":{\"thread\":\"${THREAD}\",\"limit\":20}}}")
echo "$TV" | python3 -c 'import json,sys;d=json.load(sys.stdin);msgs=((d.get("result") or {}).get("structuredContent") or {}).get("messages") or [];print(len(msgs),"messages")' || true
if [[ -n "$TV" ]]; then pass "thread view"; else fail "thread view"; fi

if [[ "$fails" -eq 0 ]]; then echo "ALL PASS"; else echo "SOME FAILED ($fails)"; exit 1; fi
