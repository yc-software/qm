FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git curl wget jq tar xz-utils unzip zip \
    python3 python3-pip python3-venv \
    openssh-client gnupg less vim-tiny \
  && rm -rf /var/lib/apt/lists/* \
  && node --version && npm --version

ARG PG_MAJOR=16
ARG PGDG_KEY_SHA256=0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76
RUN curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /etc/apt/trusted.gpg.d/apt.postgresql.org.asc \
  && echo "${PGDG_KEY_SHA256}  /etc/apt/trusted.gpg.d/apt.postgresql.org.asc" | sha256sum -c - \
  && echo "deb https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update && apt-get install -y --no-install-recommends \
    sudo postgresql-${PG_MAJOR} postgresql-${PG_MAJOR}-pgvector \
  && rm -rf /var/lib/apt/lists/* \
  && cd /etc/postgresql/${PG_MAJOR}/main \
  && echo 'local all all trust' > pg_hba.conf \
  && echo 'host all all 127.0.0.1/32 trust' >> pg_hba.conf \
  && echo 'host all all ::1/128 trust' >> pg_hba.conf \
  && echo 'fsync = off' > conf.d/agent.conf \
  && echo 'synchronous_commit = off' >> conf.d/agent.conf \
  && echo 'full_page_writes = off' >> conf.d/agent.conf \
  && pg_ctlcluster ${PG_MAJOR} main start \
  && su postgres -c 'createuser --superuser user && createdb --owner user user' \
  && pg_ctlcluster ${PG_MAJOR} main stop

RUN npm install -g --allow-scripts=@anthropic-ai/claude-code \
      @anthropic-ai/claude-code@2.1.210 \
      @openai/codex@0.144.4 \
  && claude --version \
  && codex --version

ARG GH_VERSION=2.93.0
ARG GH_SHA256=02d1290eba130e0b896f3709ffff22e1c75a51475ddb70476a85abc6b5807af0
RUN curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" -o /tmp/gh.tgz \
  && echo "${GH_SHA256}  /tmp/gh.tgz" | sha256sum -c - \
  && tar xzf /tmp/gh.tgz -C /tmp \
  && install "/tmp/gh_${GH_VERSION}_linux_amd64/bin/gh" /usr/local/bin/gh \
  && rm -rf /tmp/gh* \
  && gh --version

ARG AWSCLI_VERSION=2.34.54
ARG AWSCLI_SHA256=de278754dec97e0f6e9b4e8167d4bd1a27004c3e56e9c2da10002597f76ca35a
RUN curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64-${AWSCLI_VERSION}.zip" -o /tmp/awscliv2.zip \
  && echo "${AWSCLI_SHA256}  /tmp/awscliv2.zip" | sha256sum -c - \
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

RUN id -u user >/dev/null 2>&1 || useradd --create-home --user-group --shell /bin/bash user
RUN chown -R user:user /opt/agent-venv \
  && mkdir -p /home/user/workspace /home/user/.config /home/user/.cache /home/user/.local/bin \
  && chown -R user:user /home/user

RUN echo 'Defaults env_keep += "HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy"' > /etc/sudoers.d/agent \
  && echo 'user ALL=(ALL:ALL) NOPASSWD: ALL' >> /etc/sudoers.d/agent \
  && chmod 0440 /etc/sudoers.d/agent \
  && visudo -c

ARG PLAYWRIGHT_VERSION=1.65.2
RUN PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright npx -y "playwright@${PLAYWRIGHT_VERSION}" install --with-deps chromium \
  && rm -rf /var/lib/apt/lists/* /root/.npm \
  && chown -R user:user /opt/ms-playwright \
  && ln -s /opt/ms-playwright /home/user/.cache/ms-playwright
