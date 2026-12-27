#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
root=${1:?deployment directory required}
candidate=${2:?binary required}
rev=${3:?revision required}
digest=${4:?checksum required}
[[ $EUID == 0 && $(uname -m) == x86_64 && $rev =~ ^[0-9a-f]{40}$ && $digest =~ ^[0-9a-f]{64}$ ]]
[[ $root =~ ^/[a-zA-Z0-9_./-]+$ && $(realpath "$root") == "$root" && $root != / ]]
cd "$root"
exec 9>.native-deploy.lock
flock -n 9
die() { echo "Deployment refused: $*" >&2; exit 1; }
case "$root/" in /tmp/*|/var/tmp/*) die "PrivateTmp hides this directory";; esac
[[ -d /run/systemd/system ]] || die "systemd must be running"
systemd_version=$(systemctl --version | awk 'NR == 1 {print $2}')
[[ $systemd_version =~ ^[0-9]+$ && $systemd_version -ge 250 ]] || die "systemd 250+ required"
if [[ $candidate != --prepare ]]; then
    [[ -f "$candidate" && ! -L "$candidate" ]] || die "missing binary"
    printf '%s  %s\n' "$digest" "$candidate" | sha256sum -c -
fi
[[ -s data/dev.db && ! -L data/dev.db && ! -L data && -s .env && -f .deploy_mode ]] || die "missing persistent data or configuration"
mode=$(cat .deploy_mode)
unit=/etc/systemd/system/jinvoice.service
relay=/etc/systemd/system/jinvoice-turn.service
for cmd in systemctl curl tar ss; do
    command -v "$cmd" >/dev/null || die "install $cmd first"
done
health() { curl -fsS --max-time 4 http://127.0.0.1:5000/api/health; }
health | grep -Fq '"engine":"pion"' || die "current Pion service unhealthy"
case "$mode" in
    docker)
        if systemctl is-active --quiet coturn || systemctl is-enabled --quiet coturn; then
            die "distribution coturn.service must be inactive and disabled"
        fi
        [[ ! -e $unit && ! -e $relay && ! -e jinvoice ]] || die "unexpected native installation"
        for container in jinvoice-sfu jinvoice-turn; do
            [[ $(docker inspect -f '{{.State.Running}}' "$container") == true ]] || die "$container not running"
            [[ $(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$container") == always ]] || die "unexpected restart policy"
        done
        mount=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Source}}{{end}}{{end}}' jinvoice-sfu)
        [[ $mount == "$root/data" ]] || die "database mount mismatch"
        ;;
    native)
        [[ -x jinvoice && -f $unit && -f $relay ]] || die "incomplete installation"
        systemctl is-active --quiet jinvoice
        systemctl is-active --quiet jinvoice-turn
        ;;
    *) die "unsupported mode";;
esac
ip=$(sed -n 's/^MEDIASOUP_ANNOUNCED_IP=//p' .env)
turn=$(sed -n 's/^TURN_USER=//p' .env)
[[ $ip =~ ^[0-9]+(\.[0-9]+){3}$ && $turn =~ ^[a-zA-Z0-9_.-]+:[a-zA-Z0-9_+=/@.-]+$ ]] || die "invalid IP or TURN configuration"
# Bootstrap only the missing runtime packages while both old services are online.
install_runtime() (
    packages=()
    command -v ffmpeg >/dev/null || packages+=(ffmpeg)
    command -v turnserver >/dev/null || packages+=(coturn)
    if (( ${#packages[@]} == 0 )); then exit 0; fi
    [[ $mode == docker ]] || die "install ${packages[*]} before migration"
    if ! command -v apt-get >/dev/null; then
        command -v dnf >/dev/null || die "install ${packages[*]} before migration"
        missing=()
        for pkg in "${packages[@]}"; do
            echo "Checking provider for $pkg"
            if ! timeout 75 dnf -q --setopt=timeout=10 --setopt=retries=2 list --available "$pkg" >/dev/null; then missing+=("$pkg"); fi
        done
        if (( ${#missing[@]} )); then die "not in enabled repositories: ${missing[*]}"; fi
        dnf -y --setopt=install_weak_deps=False install "${packages[@]}"
        if systemctl is-active --quiet coturn || systemctl is-enabled --quiet coturn; then
            die "distribution coturn.service must be inactive and disabled"
        fi
        exit 0
    fi
    export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
    echo "Preparing runtime: ${packages[*]}"
    apt-get -o Acquire::Retries=2 update -qq
    if [[ " ${packages[*]} " == *" coturn "* ]]; then
        [[ $(systemctl show -p LoadState --value coturn.service) == not-found ]] || die "existing coturn unit"
        systemctl mask --runtime coturn.service
        trap 'systemctl unmask --runtime coturn.service' EXIT
    fi
    apt-get install -y -qq --no-remove --no-upgrade --no-install-recommends "${packages[@]}"
    if [[ " ${packages[*]} " == *" coturn "* ]]; then
        systemctl unmask --runtime coturn.service
        trap - EXIT
        systemctl disable coturn.service
        if systemctl is-active --quiet coturn.service; then die "unexpected coturn startup"; fi
    fi
)
install_runtime </dev/null
command -v ffmpeg >/dev/null && command -v turnserver >/dev/null || die "missing runtime tools"
if [[ $candidate == --prepare ]]; then echo "Runtime ready"; exit 0; fi
backup=$(mktemp -d "$root/backup-$rev.XXXXXXXX")
echo "Deploying $rev; previous mode $mode; backup $backup"
install -m 755 "$candidate" "$backup/new"
printf '%s  %s\n' "$digest" "$backup/new" | sha256sum -c -
cp -p .deploy_mode "$backup/mode"
if [[ $mode == native ]]; then
    cp -p jinvoice "$backup/previous"
    cmp -s .native.env <(printf 'MEDIASOUP_ANNOUNCED_IP=%s\nTURN_USER=%s\n' "$ip" "$turn") || die "relay configuration changed; migrate relay first"
fi

wait_ready() {
    for _ in {1..20}; do
        if systemctl is-active --quiet jinvoice-turn && ss -H -ulnp 'sport = :3478' | grep 'turnserver' >/dev/null &&
            systemctl is-active --quiet jinvoice &&
            ./jinvoice check && health | grep -Fq "\"version\":\"$rev\""; then return 0; fi
        sleep 1
    done
    return 1
}
rollback() {
    trap - EXIT
    set +e
    echo "Deployment failed, restoring $mode" >&2
    if [[ $mode == docker ]]; then
        if [[ -f $unit || -f $relay ]]; then
            systemctl disable --now jinvoice.service jinvoice-turn.service
            if [[ -f $unit ]]; then mv "$unit" "$backup/failed.service"; fi
            if [[ -f $relay ]]; then mv "$relay" "$backup/failed-turn.service"; fi
            systemctl daemon-reload
        fi
        if [[ -f jinvoice ]]; then mv jinvoice "$backup/failed"; fi
        docker update --restart=always jinvoice-turn jinvoice-sfu
        docker start jinvoice-turn jinvoice-sfu
    else
        systemctl stop jinvoice
        install -m 755 "$backup/previous" jinvoice
        systemctl start jinvoice
    fi
    cp "$backup/mode" .deploy_mode
    sleep 2
    health || echo "URGENT: rollback health check failed" >&2
    exit 1
}
export JINVOICE_GO_PORT=5000
trap rollback EXIT
trap 'exit 1' TERM INT HUP
if [[ $mode == docker ]]; then
    docker update --restart=no jinvoice-sfu jinvoice-turn
    docker stop jinvoice-sfu jinvoice-turn
else
    systemctl stop jinvoice
fi
tar -cf "$backup/database.tar" data/dev.db* .env
mv "$backup/new" jinvoice
if [[ $mode == docker ]]; then
    printf 'MEDIASOUP_ANNOUNCED_IP=%s\nTURN_USER=%s\n' "$ip" "$turn" > .native.env
    cat > .native-turn.conf <<EOF
listening-port=3478
listening-ip=0.0.0.0
external-ip=$ip
min-port=49160
max-port=49200
realm=jinvoice.cn
user=$turn
lt-cred-mech
fingerprint
no-cli
no-tls
no-dtls
no-multicast-peers
log-file=stdout
pidfile=/tmp/jinvoice-turn.pid
EOF
    cat > "$unit" <<EOF
[Unit]
Description=JinVoice
After=network-online.target
[Service]
WorkingDirectory=$root
UMask=0077
EnvironmentFile=$root/.native.env
Environment=JINVOICE_GO_PORT=5000 JINVOICE_GO_DATABASE=$root/data/dev.db JINVOICE_RUNTIME=production
ExecStart=$root/jinvoice
NoNewPrivileges=yes
CapabilityBoundingSet=
PrivateTmp=yes
ProtectSystem=strict
ReadWritePaths=$root/data
Restart=on-failure
[Install]
WantedBy=multi-user.target
EOF
    cat > "$relay" <<EOF
[Unit]
Description=JinVoice TURN
After=network-online.target
[Service]
DynamicUser=yes
PrivateTmp=yes
LoadCredential=turn.conf:$root/.native-turn.conf
ExecStart=$(command -v turnserver) -c %d/turn.conf
Restart=on-failure
[Install]
WantedBy=multi-user.target
EOF
    chmod 644 "$unit" "$relay"
    systemctl daemon-reload
    systemctl enable jinvoice jinvoice-turn
    systemctl start jinvoice-turn
fi
systemctl start jinvoice
sleep 2
wait_ready || die "new service failed health or version check"
printf 'native\n' > .deploy_mode
printf '%s\n' "$rev" > .native-version.tmp
mv .native-version.tmp .native-version
trap - EXIT
echo "JinVoice $rev ready"
