FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS node-runtime
RUN npm install -g --allow-scripts=@anthropic-ai/claude-code \
      @anthropic-ai/claude-code@2.1.303 \
      @openai/codex@0.165.0

FROM debian:12-slim@sha256:7b140f374b289a7c2befc338f42ebe6441b7ea838a042bbd5acbfca6ec875818

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash coreutils findutils grep sed gawk \
      git curl wget jq unzip \
      nftables \
      python3 python3-venv python3-pip \
      ca-certificates gnupg \
  && rm -rf /var/lib/apt/lists/*

COPY --from=node-runtime /usr/local/ /usr/local/

ARG TARGETARCH
ARG GH_VERSION=2.108.0
RUN case "$TARGETARCH" in \
      amd64) GH_SHA=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e ;; \
      arm64) GH_SHA=46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02 ;; \
      *) exit 1 ;; \
    esac \
  && curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${TARGETARCH}.tar.gz" -o /tmp/gh.tgz \
  && echo "$GH_SHA  /tmp/gh.tgz" | sha256sum -c - \
  && tar xzf /tmp/gh.tgz -C /tmp \
  && install "/tmp/gh_${GH_VERSION}_linux_${TARGETARCH}/bin/gh" /usr/local/bin/gh \
  && rm -rf /tmp/gh* \
  && gh --version \
  && rm -rf /root/.local/state/gh

RUN claude --version \
  && codex --version

ARG AWSCLI_VERSION=2.39.7
RUN case "$TARGETARCH" in \
      amd64) AWS_ARCH=x86_64; AWS_SHA=707a900fde102f486d92e79f979493c747f475b9e2b94f2a42687d5d95129fb7 ;; \
      arm64) AWS_ARCH=aarch64; AWS_SHA=d64bf764ce41165ba16fa48372d46ecef50583a4621226e89e6269af8031e1c0 ;; \
      *) exit 1 ;; \
    esac \
  && curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-${AWS_ARCH}-${AWSCLI_VERSION}.zip" -o /tmp/awscliv2.zip \
  && echo "$AWS_SHA  /tmp/awscliv2.zip" | sha256sum -c - \
  && unzip -q /tmp/awscliv2.zip -d /tmp \
  && /tmp/aws/install \
  && rm -rf /tmp/aws /tmp/awscliv2.zip \
  && aws --version

RUN python3 -m venv /opt/agent-venv \
  && /opt/agent-venv/bin/pip install --no-cache-dir --upgrade pip
ENV PATH="/opt/agent-venv/bin:${PATH}"
ENV VIRTUAL_ENV=/opt/agent-venv

COPY fly/tools/x-api /usr/local/bin/x-api
RUN chmod +x /usr/local/bin/x-api
ARG INSTALL_BROWSER_ENGINE=0
COPY skills-seed/browse/install-runtime.sh /tmp/install-browse-runtime.sh
RUN if [ "$INSTALL_BROWSER_ENGINE" = "1" ]; then \
      set -eux; \
      apt-get update && apt-get install -y --no-install-recommends \
        chromium ca-certificates fontconfig \
        fonts-liberation fonts-noto-color-emoji fonts-noto-cjk fonts-freefont-ttf \
      && rm -rf /var/lib/apt/lists/*; \
      sh /tmp/install-browse-runtime.sh; \
      /usr/bin/chromium --version; \
      : > /etc/machine-id; \
      : > /var/lib/dbus/machine-id; \
    fi

ENV ANONYMIZED_TELEMETRY=false
ENV BROWSER_USE_CLOUD_SYNC=false

WORKDIR /workspace

CMD ["sh", "-c", "while true; do sleep 3600; done"]
