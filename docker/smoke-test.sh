#!/bin/sh
# Start a release image without privileges or writable storage and require a
# successful /healthz response. The image is removed before this script exits.
set -eu

if [ "$#" -ne 1 ]; then
    echo "usage: $0 image-reference" >&2
    exit 2
fi
image=$1

cid=$(docker run --detach --read-only --cap-drop ALL \
    --security-opt no-new-privileges \
    --publish 127.0.0.1::8080 \
    --env P2PTRANSFER_STATS_FILE= \
    "$image")
cleanup() {
    docker rm --force "$cid" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM

port=$(docker port "$cid" 8080/tcp | awk -F: 'NR == 1 { print $NF }')
attempt=0
while [ "$attempt" -lt 30 ]; do
    if [ -n "$port" ] && curl --fail --silent --show-error --max-time 2 "http://127.0.0.1:$port/healthz" >/dev/null; then
        exit 0
    fi
    running=$(docker inspect --format '{{.State.Running}}' "$cid" 2>/dev/null || true)
    if [ "$running" != "true" ]; then
        break
    fi
    attempt=$((attempt + 1))
    sleep 1
done

docker logs "$cid" >&2 || true
echo "container failed its health check: $image" >&2
exit 1
