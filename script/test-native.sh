#!/usr/bin/env bash
# Only run on disposable GitHub-hosted runners.
set -euo pipefail
[[ $EUID == 0 && ! -e /etc/systemd/system/jinvoice.service && ! -e /etc/systemd/system/jinvoice-turn.service ]]
root=$(mktemp -d /opt/jinvoice-ci.XXXXXXXX)
bin=$PWD/dist_native/jinvoice
digest=$(sha256sum "$bin" | cut -d' ' -f1)
mkdir "$root/data"
export JINVOICE_GO_DATABASE="$root/data/dev.db" JINVOICE_RUNTIME=production JINVOICE_GO_PORT=5000 MEDIASOUP_ANNOUNCED_IP=127.0.0.1
printf 'MEDIASOUP_ANNOUNCED_IP=127.0.0.1\nTURN_USER=ci:%s\n' "$(openssl rand -hex 20)" > "$root/.env"
echo docker > "$root/.deploy_mode"
"$bin" init
if "$bin" init; then echo "Reinitialization unexpectedly succeeded"; exit 1; fi
"$bin" &
old=$!
sleep 2
"$bin" check
# Model only the old container operations. New units, SQLite and health probes are real.
docker() {
    case "$1:$3" in
        inspect:*Running*) echo true ;;
        inspect:*RestartPolicy*) echo always ;;
        inspect:*Mounts*) echo "$JINVOICE_TEST_ROOT/data" ;;
        update:*) return 0 ;;
        stop:*) kill -TERM "$JINVOICE_TEST_PID"; sleep 1 ;;
        *) echo "unexpected Docker action" >&2; return 1 ;;
    esac
}
export -f docker
export JINVOICE_TEST_PID=$old JINVOICE_TEST_ROOT=$root
trap 'journalctl -u jinvoice -u jinvoice-turn -n 40 --no-pager; systemctl stop jinvoice jinvoice-turn' EXIT
bash script/deploy-native.sh "$root" --prepare "$1" "$digest"
kill -0 "$old"
bash script/deploy-native.sh "$root" "$bin" "$1" "$digest"
wait "$old"
[[ $(cat "$root/.deploy_mode") == native ]]
bash script/deploy-native.sh "$root" "$bin" "$1" "$digest"
before=$(systemctl show -p MainPID --value jinvoice)
if bash script/deploy-native.sh "$root" "$bin" 0000000000000000000000000000000000000000 "$digest"; then exit 1; fi
[[ $(cat "$root/.native-version") == "$1" && $(systemctl show -p MainPID --value jinvoice) != "$before" ]]
"$bin" check
curl -fsS http://127.0.0.1:5000/api/health | grep -Fq "$1"
