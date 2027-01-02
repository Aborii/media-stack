#!/usr/bin/env bash
# The receiver's own certificate for the home network: tls.key and tls.crt in
# the folder given. README.md says where each goes.
#
#   receiver/make-cert.sh <folder> [address]
set -euo pipefail
dir=${1:?folder} ip=${2:-192.168.71.213}
umask 077
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
  -keyout "$dir/tls.key" -out "$dir/tls.crt" -subj "/CN=media-stack backup receiver" \
  -addext "subjectAltName=IP:$ip" -addext "keyUsage=critical,digitalSignature,keyCertSign" \
  -addext "extendedKeyUsage=serverAuth" 2>/dev/null
echo "made $dir/tls.key and $dir/tls.crt for $ip"
