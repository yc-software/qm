FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git curl wget jq tar xz-utils unzip zip ripgrep \
    python3 python3-pip python3-venv \
    openssh-client gnupg less vim-tiny procps \
  && rm -rf /var/lib/apt/lists/* \
  && node --version && npm --version

ENV HOME=/workspace/home
ENTRYPOINT ["sleep", "infinity"]
CMD []
