FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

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
