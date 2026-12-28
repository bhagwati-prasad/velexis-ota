#!/usr/bin/env bash
# =====================================================================================================
# apt-signing-key.sh — install a vendor's apt signing key only when it is the key its fingerprint names
# (FIX-W89-REDIS-KEY, the owner's go for wave 89 of 2026-12-18).
#
# Usage: apt-signing-key.sh <https-url> <fingerprint> <keyring>
#
# Downloads the key at <https-url> into a private temporary folder, checks that the file holds exactly one primary
# key (one `pub` record of `gpg --show-keys --with-colons`) and that its fingerprint (the `fpr` record after it) is
# <fingerprint>, 40 hexadecimal digits in capitals as gpg prints it, and only then writes the key, dearmored, to
# <keyring> (mode 0644, replacing what was there): the file that the apt source's signed-by= names. Anything else
# stops it with exit 1 and a message naming the expected and the found fingerprints, and <keyring> stays as it was.
# Run it as root (sudo) for a keyring under /etc/apt/keyrings. It needs curl and gpg (package gnupg).
#
# Redis's key (Redis's APT page, https://redis.io/docs/latest/operate/oss_and_stack/install/install-stack/apt/): since
# 2026-12-16 packages.redis.io is signed with the key of https://packages.redis.io/keys/deb, fingerprint
# 7D18B3118601AE8E7164060C1DAFBC586C45B649; the old key of https://packages.redis.io/gpg (fingerprint
# 54318FA4052D1E61A6B6F7BB5F4349D6BF53AA0C) is revoked. The dev-setup job of .github/workflows/ci.yml,
# provision-vm.sh's step packages and box B2 of deploy/demo-deployment.html take Redis's key through this script.
# Since 2026-12-24 (FIX-W93-DEPLOY-KEYS) they take PGDG's key through it too, and provision-vm.sh also NodeSource's
# and Caddy's; each call names the key's address, its fingerprint and the keyring. PGDG's fingerprint is the one that
# PostgreSQL's download page prints, and Caddy's ends in the key id that Cloudsmith's setup page names. NodeSource
# publishes no fingerprint, so its call pins the key that its address served on 2026-12-24.
# Tested by tools/ci/apt-signing-key.test.mjs, without the network.
# =====================================================================================================
set -euo pipefail

die() { printf 'apt-signing-key.sh: %s\n' "$*" >&2; exit 1; }

[ $# -eq 3 ] || die "usage: apt-signing-key.sh <https-url> <fingerprint> <keyring>"
url="$1"
want="$2"
keyring="$3"
case "$url" in https://?*) ;; *) die "the key's address must start with https:// (found: $url)" ;; esac
[[ "$want" =~ ^[0-9A-F]{40}$ ]] || die "the fingerprint must be 40 hexadecimal digits in capitals (found: $want)"
[ -n "$keyring" ] || die "the keyring path is empty"
command -v gpg >/dev/null || die "gpg is not installed (package gnupg)"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
# A throwaway GnuPG home: reading the key imports nothing into root's (or anyone's) own keyrings.
export GNUPGHOME="$tmp/gnupg"
install -d -m 0700 "$GNUPGHOME"

curl -fsSL --proto '=https' --tlsv1.2 -o "$tmp/key" "$url" || die "could not download $url; $keyring was not changed"

# One line per primary key: its fingerprint, or "unknown" when gpg printed none for it. A file that is no key at all
# (an error page) gives no line.
mapfile -t found < <(
  gpg --batch --quiet --show-keys --with-colons "$tmp/key" 2>/dev/null \
    | awk -F: '$1 == "pub" { if (open) print "unknown"; open = 1; next }
               open && $1 == "fpr" { print $10; open = 0 }
               END { if (open) print "unknown" }'
)
if [ "${#found[@]}" -ne 1 ] || [ "${found[0]}" != "$want" ]; then
  die "refused the key of $url: expected exactly one primary key with the fingerprint $want, found ${#found[@]}" \
    "(${found[*]:-no key}); $keyring was not changed"
fi

gpg --batch --quiet --dearmor --yes -o "$tmp/keyring.gpg" "$tmp/key"
install -m 0644 "$tmp/keyring.gpg" "$keyring"
printf 'apt-signing-key.sh: %s now holds the key %s of %s\n' "$keyring" "$want" "$url"
