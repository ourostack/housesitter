set -eu
here=$(cd "$(dirname "$0")" && pwd)
sudo mkdir -p /usr/local/bin /etc/try /tmp/try
sudo chmod 777 /tmp/try
# Both addresses are this machine, before anything runs: nothing here can reach the real Worker.
printf '127.0.0.1 kvm.example-tail.ts.net housesitter-push.mendelow-studio.workers.dev\n' | sudo tee -a /etc/hosts
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -keyout /tmp/try/key.pem -out /tmp/try/cert.pem -subj /CN=try \
  -addext 'subjectAltName=DNS:kvm.example-tail.ts.net,DNS:housesitter-push.mendelow-studio.workers.dev' 2>/dev/null
launchctl setenv NODE_EXTRA_CA_CERTS /tmp/try/cert.pem
cat > /tmp/try/tailscale <<'T'
#!/bin/sh
echo '{"BackendState":"Running","TUN":true,"Self":{"UserID":1,"DNSName":"mac.example-tail.ts.net."},"User":{"1":{"LoginName":"someone@example.com"}},"Peer":{"k":{"DNSName":"kvm.example-tail.ts.net.","Tags":["tag:kvm"],"Online":true}}}'
T
sudo install -m 755 /tmp/try/tailscale /usr/local/bin/tailscale
mkdir -p ~/.local/bin ~/AgentBundles
{ echo "#!$(command -v node)"; cat "$here/ouro-v2.cjs"; } > ~/.local/bin/ouro-v2
chmod 755 ~/.local/bin/ouro-v2
sudo "$(command -v node)" "$here/server.mjs" > /tmp/try/server.log 2>&1 &
sleep 3
curl -sS --cacert /tmp/try/cert.pem https://housesitter-push.mendelow-studio.workers.dev/ping
curl -sS --cacert /tmp/try/cert.pem https://kvm.example-tail.ts.net:8443/ping
echo
profiles status -type enrollment
