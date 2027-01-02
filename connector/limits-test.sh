#!/bin/bash
# Exercise the monthly stop offline. No root, network namespaces or real nft calls.
set -euo pipefail
cd "$(dirname "$0")"
dir=$(mktemp -d)
trap 'rm -r "${dir:?}"' EXIT
mask=$(python3 -c 'import ipaddress; print(ipaddress.IPv6Network((0, 64)).netmask)')
sed "s/@SSH_PORT@/2222/g; s/@PREFIX_MASK@/$mask/g" relay.nft > "$dir/relay.nft"
sed -e "s|/etc/iroh-relay|$dir|g" -e "s|/var/lib/relay-firewall|$dir|g" relay-firewall > "$dir/firewall"

nft() {
    case "$*" in
        'list table inet relay') [[ -f $dir/loaded ]] ;;
        '-f -') cat > "$dir/loaded" ;;
        '-j list quota inet relay month')
            echo '{"nftables":[{"quota":{"used":1234}}]}' ;;
        'reset quota inet relay month') touch "$dir/reset" ;;
        *) return 1 ;;
    esac
}
firewall() ( source "$dir/firewall" "$@" )
firewall load
grep -q 'tcp dport 2222 accept' "$dir/loaded"
grep -q 'tcp sport 443 quota name "month" drop' "$dir/loaded"
grep -q 'used 0 bytes' "$dir/loaded"
firewall load
grep -q 'used 1234 bytes' "$dir/loaded"
firewall tick
[[ ! -e $dir/reset ]]
echo '1234 previous-month' > "$dir/used"
firewall tick
[[ -e $dir/reset ]]
echo "Firewall reload and monthly reset passed."
