#!/bin/bash
# Fresh Debian server only. Review relay.nft before enabling the firewall.
set -euo pipefail
cd "$(dirname "$0")"
domain=${1:-connect.openinterpreter.com}
ssh_port=${2:-22}
[[ $EUID == 0 && $(uname -m) == x86_64 ]] || { echo "Run as root on x86-64 Linux." >&2; exit 1; }
label='[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
[[ ${#domain} -le 253 && $domain =~ ^($label\.)+[a-z]{2,63}$ ]] || { echo "Enter a domain name without https:// or a path." >&2; exit 1; }
[[ $ssh_port =~ ^[1-9][0-9]{0,4}$ && $ssh_port -le 65535 ]] || { echo "Check your SSH port." >&2; exit 1; }
read -rp "Email for Let's Encrypt certificate notices: " contact
[[ $contact =~ ^[a-zA-Z0-9._+-]+@($label\.)+[a-z]{2,63}$ ]] || { echo "Check your email address." >&2; exit 1; }

export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q --no-install-recommends nftables unattended-upgrades python3 curl ca-certificates
id irohrelay >/dev/null 2>&1 || useradd --system --home-dir /var/lib/irohrelay --shell /usr/sbin/nologin irohrelay
config=/etc/iroh-relay
install -d -m 700 "$config"
# Apply IPv6 limits to a /64 so rotating addresses share a budget.
mask=$(python3 -c 'import ipaddress; print(ipaddress.IPv6Network((0, 64)).netmask)')
sed "s/@SSH_PORT@/$ssh_port/g; s/@PREFIX_MASK@/$mask/g" relay.nft > "$config/relay.nft"
sed "s/@DOMAIN@/$domain/g; s/@CONTACT@/$contact/g" relay.toml > "$config/relay.toml"
if [[ ! -s $config/app-pass ]]; then
    (
        umask 077
        head -c 32 /dev/urandom | od -An -v -tx1 | tr -d ' \n' > "$config/app-pass"
        echo >> "$config/app-pass"
    )
fi
chmod 600 "$config/app-pass"

install -m 755 relay-firewall relay-config relay-update /usr/local/sbin/
install -m 644 iroh-relay.service relay-firewall.service relay-firewall-tick.service relay-firewall-tick.timer /etc/systemd/system/
[ -x /opt/iroh-relay/iroh-relay ] || /usr/local/sbin/relay-update 1.7.0 5bae9cb4a5cc08a727d2dc8cb1572908daf1311db60daff863b60cb021f53704
systemctl daemon-reload
systemctl enable relay-firewall.service relay-firewall-tick.timer iroh-relay
systemctl reload-or-restart relay-firewall.service
systemctl start relay-firewall-tick.timer
systemctl restart iroh-relay
echo "Check the connector with curl -fsS https://$domain/healthz"
