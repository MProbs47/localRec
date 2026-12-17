#!/bin/bash
# Sandbox firewall: outbound traffic only to allowlisted domains.
#
# dnsmasq answers every DNS query in the container. When a name belongs to an
# allowlisted domain (subdomains included), dnsmasq puts the returned address
# into the ipset at that moment, so rotating CDN addresses stay reachable.
# The domain lists are baked into the image (/etc/sandbox/domains), so code
# running in the sandbox cannot widen them.
set -euo pipefail

DOMAIN_DIR=/etc/sandbox/domains
STATE_DIR=/run/sandbox
SET=allowed-domains
ENTRY_TIMEOUT=86400 # seconds an address stays allowed after its last lookup

IPV4_RE='^([0-9]{1,3}\.){3}[0-9]{1,3}$'
CIDR_RE='^([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}$'
DOMAIN_RE='^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$'

fail() {
    echo "ERROR: $*" >&2
    exit 1
}

# One domain per line, "#" starts a comment.
read_domains() {
    sed 's/#.*//; s/[[:space:]]//g; /^$/d' "$@"
}

resolve_ipv4() {
    dig +short +time=2 +tries=2 A "$1" @127.0.0.1 | grep -E "$IPV4_RE" || true
}

# 1. Domain lists: base.txt is required, every other list is optional

[[ -f $DOMAIN_DIR/base.txt ]] || fail "$DOMAIN_DIR/base.txt is missing"
mapfile -t REQUIRED < <(read_domains "$DOMAIN_DIR/base.txt")
mapfile -t ALL < <(read_domains "$DOMAIN_DIR"/*.txt | sort -u)
for domain in "${ALL[@]}"; do
    [[ $domain =~ $DOMAIN_RE ]] || fail "Invalid domain in allowlist: $domain"
done

# 2. Upstream DNS: the servers Docker gave the container

mkdir -p "$STATE_DIR"
if ! grep -qx 'nameserver 127.0.0.1' /etc/resolv.conf; then
    cp /etc/resolv.conf "$STATE_DIR/resolv.conf.orig"
fi
[[ -f $STATE_DIR/resolv.conf.orig ]] || fail "Original resolv.conf not found"
mapfile -t UPSTREAM < <(awk '$1 == "nameserver" {print $2}' "$STATE_DIR/resolv.conf.orig" | grep -E "$IPV4_RE" || true)
[[ ${#UPSTREAM[@]} -gt 0 ]] || fail "No IPv4 nameserver in the original resolv.conf"

# 3. Reset: open policies, keep Docker's internal DNS rules, flush the rest

DOCKER_DNS_RULES=$(iptables-save -t nat | grep "127\.0\.0\.11" || true)

iptables -P INPUT ACCEPT
iptables -P FORWARD ACCEPT
iptables -P OUTPUT ACCEPT
for table in filter nat mangle; do
    iptables -t "$table" -F
    iptables -t "$table" -X
done
pkill -x dnsmasq 2>/dev/null || true
ipset destroy "$SET" 2>/dev/null || true

if [[ -n $DOCKER_DNS_RULES ]]; then
    iptables -t nat -N DOCKER_OUTPUT 2>/dev/null || true
    iptables -t nat -N DOCKER_POSTROUTING 2>/dev/null || true
    echo "$DOCKER_DNS_RULES" | xargs -L 1 iptables -t nat
fi
printf 'nameserver %s\n' "${UPSTREAM[@]}" > /etc/resolv.conf

# 4. ipset: GitHub's published ranges stay permanently, the rest comes via DNS

ipset create "$SET" hash:net timeout "$ENTRY_TIMEOUT"

echo "Fetching GitHub IP ranges..."
gh_ranges=$(curl -fsS --max-time 10 https://api.github.com/meta) ||
    fail "Failed to fetch GitHub IP ranges"
jq -e '.web and .api and .git' >/dev/null <<< "$gh_ranges" ||
    fail "GitHub API response missing required fields"
while read -r cidr; do
    [[ $cidr =~ $CIDR_RE ]] || fail "Invalid CIDR range from GitHub meta: $cidr"
    ipset add -exist "$SET" "$cidr" timeout 0
done < <(jq -r '(.web + .api + .git)[] | select(contains(":") | not)' <<< "$gh_ranges" | aggregate -q)

# 5. dnsmasq: the only resolver in the container

{
    echo "no-resolv"
    echo "no-hosts"
    echo "listen-address=127.0.0.1"
    echo "bind-interfaces"
    echo "user=root"       # needs CAP_NET_ADMIN to write the ipset
    echo "cache-size=1000"
    echo "max-cache-ttl=300" # re-query often, so ipset entries are refreshed
    echo "filter-AAAA"     # IPv6 is blocked below; hand out IPv4 only
    printf 'server=%s\n' "${UPSTREAM[@]}"
    printf "ipset=/%s/$SET\n" "${ALL[@]}"
} > "$STATE_DIR/dnsmasq.conf"
dnsmasq --conf-file="$STATE_DIR/dnsmasq.conf" --pid-file="$STATE_DIR/dnsmasq.pid"
echo "nameserver 127.0.0.1" > /etc/resolv.conf

# 6. Rules

iptables -A INPUT -i lo -j ACCEPT
iptables -A OUTPUT -o lo -j ACCEPT

# DNS leaves the container only from dnsmasq to Docker's resolvers
for server in "${UPSTREAM[@]}"; do
    [[ $server == 127.* ]] && continue
    iptables -A OUTPUT -p udp -d "$server" --dport 53 -j ACCEPT
    iptables -A OUTPUT -p tcp -d "$server" --dport 53 -j ACCEPT
done

HOST_IP=$(ip route | awk '/^default/ {print $3; exit}')
[[ -n $HOST_IP ]] || fail "Failed to detect host IP"
HOST_NETWORK="${HOST_IP%.*}.0/24"
echo "Host network detected as: $HOST_NETWORK"
iptables -A INPUT -s "$HOST_NETWORK" -j ACCEPT
iptables -A OUTPUT -d "$HOST_NETWORK" -j ACCEPT

iptables -P INPUT DROP
iptables -P FORWARD DROP
iptables -P OUTPUT DROP

iptables -A INPUT -m state --state ESTABLISHED,RELATED -j ACCEPT
iptables -A OUTPUT -m state --state ESTABLISHED,RELATED -j ACCEPT
iptables -A OUTPUT -m set --match-set "$SET" dst -j ACCEPT
iptables -A OUTPUT -j REJECT --reject-with icmp-admin-prohibited

# IPv6 fully blocked (except localhost); otherwise it would be unfiltered
if command -v ip6tables >/dev/null 2>&1; then
    {
        ip6tables -F &&
            ip6tables -A INPUT -i lo -j ACCEPT &&
            ip6tables -A OUTPUT -o lo -j ACCEPT &&
            ip6tables -A OUTPUT -j REJECT &&
            ip6tables -P INPUT DROP &&
            ip6tables -P FORWARD DROP &&
            ip6tables -P OUTPUT DROP
    } 2>/dev/null || echo "WARNING: Could not apply IPv6 rules" >&2
fi

# 7. Verification

for domain in "${REQUIRED[@]}"; do
    [[ -n $(resolve_ipv4 "$domain") ]] || fail "Required domain does not resolve: $domain"
done
for domain in "${ALL[@]}"; do
    [[ -n $(resolve_ipv4 "$domain") ]] || echo "WARNING: Optional domain does not resolve: $domain" >&2
done

if curl --connect-timeout 5 -s https://example.com >/dev/null 2>&1; then
    fail "Verification failed - https://example.com is reachable"
fi
echo "Verification passed - https://example.com blocked as expected"

for url in https://api.github.com/zen https://api.anthropic.com https://pypi.org/simple/ https://registry.npmjs.org/; do
    curl --connect-timeout 5 -s -o /dev/null "$url" || fail "Verification failed - unable to reach $url"
    echo "Verification passed - $url reachable"
done
echo "Firewall ready: ${#ALL[@]} domains allowlisted"
