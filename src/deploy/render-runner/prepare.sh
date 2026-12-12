set -eu
root=${1:-/opt/qm-preview}
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends bash ca-certificates curl git python3 python3-pip python3-venv build-essential util-linux
rm -rf /var/lib/apt/lists/*
python3 -m venv /opt/app-venv
/opt/app-venv/bin/pip install --no-cache-dir --upgrade pip
groupadd -r -g 10001 app
useradd -r -M -u 10001 -g 10001 -d /home/app -s /bin/bash app
useradd -r -M -u 10002 -g 10001 -d /home/preview -s /bin/bash preview
chown -R 10001:10001 /opt/app-venv
chmod -R g+rwX /opt/app-venv
find /opt/app-venv -type d -exec chmod 2775 {} +
chmod 0711 "$root"
