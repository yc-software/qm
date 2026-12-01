FROM node:24.22.3-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS wireproxy-build

RUN apk add --no-cache go \
  && CGO_ENABLED=0 GOBIN=/out go install github.com/windtf/wireproxy/cmd/wireproxy@v1.1.2

FROM node:24.22.3-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS connector-sdk-build
WORKDIR /app
COPY deploy/connector-sdk ./deploy/connector-sdk
RUN npm ci --prefix deploy/connector-sdk --ignore-scripts --no-audit --no-fund \
  && node deploy/connector-sdk/build.mjs

FROM node:24.22.3-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS web-ui-build
WORKDIR /app/plugins/web-ui
ARG WEB_UI_BASE=/
ENV WEB_UI_BASE=$WEB_UI_BASE
ENV NODE_OPTIONS=--max-old-space-size=4096
COPY plugins/web-ui/package.json plugins/web-ui/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY plugins/web-ui/index.html plugins/web-ui/shared.html plugins/web-ui/vite.config.ts plugins/web-ui/tsconfig.json ./
COPY plugins/web-ui/public ./public
COPY plugins/web-ui/src ./src
COPY plugins/chassis/src /app/plugins/chassis/src
COPY docs/images/slack-app-config-token-setup.gif /app/docs/images/slack-app-config-token-setup.gif
RUN npm run build

FROM scratch AS sandbox-plugins
COPY deploy/core/sandbox-plugins.md /README.md

FROM node:24.22.3-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5

RUN apk add --no-cache ca-certificates curl git git-daemon docker-cli

COPY --from=wireproxy-build /out/wireproxy /usr/local/bin/wireproxy

WORKDIR /app

COPY package.json package-lock.json ./
COPY scripts/audit-prod.ts ./scripts/audit-prod.ts
RUN npm ci --omit=dev --ignore-scripts && npm run audit:prod \
  && rm -rf /root/.npm /tmp/node-compile-cache

COPY --from=connector-sdk-build /app/.generated/connector-sdk ./.generated/connector-sdk
COPY src ./src
COPY db ./db
COPY cli/src/canonical-json.ts cli/src/credential-paths.ts cli/src/frontmatter.ts cli/src/render-job-command.ts cli/src/render-source.ts cli/src/scope-storage-key.ts cli/src/tool-descriptor.ts cli/src/web-release.ts ./cli/src/
COPY cli/templates/slack-manifest.json ./cli/templates/slack-manifest.json
COPY skills-seed ./skills-seed
COPY apps-seed ./apps-seed
COPY plugins/onboarding ./plugins/onboarding
COPY plugins/chassis ./plugins/chassis
COPY plugins/auth/src ./plugins/auth/src
COPY plugins/portal/src ./plugins/portal/src
COPY desktop/assets/becalmed-off-halfway-rock.webp ./desktop/assets/becalmed-off-halfway-rock.webp
COPY --from=web-ui-build /app/plugins/web-ui/dist-web ./plugins/web-ui/dist-web
COPY tsconfig.json ./
COPY --from=sandbox-plugins / /deployment/layer/sandbox-plugins/
RUN ln -s /app /deployment/qm

ENV NODE_ENV=production
ENV DATA_DIR=/data
ARG GIT_SHA=
ENV GIT_SHA=$GIT_SHA
RUN mkdir -p /data && chown node:node /data
EXPOSE 8080 8000

RUN apk add --no-cache util-linux
USER node
CMD ["node", "src/index.ts"]
