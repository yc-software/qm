FROM envoyproxy/envoy:v1.31.10@sha256:caa5b411be1633b90023592a34a7e010c933d6e60206c758f631485e53006865 AS envoy

FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
COPY --from=envoy /usr/local/bin/envoy /usr/local/bin/envoy

RUN apt-get update && apt-get install -y --no-install-recommends iptables && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY src ./src
COPY cli/src/canonical-json.ts cli/src/credential-paths.ts cli/src/render-source.ts cli/src/sandbox-providers.ts cli/src/scope-storage-key.ts cli/src/tool-descriptor.ts ./cli/src/
COPY plugins/chassis ./plugins/chassis
COPY tsconfig.json ./
RUN node --input-type=module -e "await import('./src/egress-authz-main.ts')"
COPY deploy/egress-proxy/envoy.yaml deploy/egress-proxy/start.sh ./
RUN chmod +x start.sh
# A rejected config is a fleet-wide outage: start.sh kills the container when Envoy dies, so an
# invalid envoy.yaml has to fail the build, not the deploy.
RUN envoy --mode validate -c /app/envoy.yaml

ENV NODE_ENV=production
EXPOSE 48080

CMD ["/app/start.sh"]
