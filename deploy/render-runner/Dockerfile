FROM litestream/litestream:0.3.14@sha256:c5a1e1b01916b3a110f6600820ef176d048d9b9c2411ef0a680de0caa68934a5 AS litestream
FROM node:24-alpine@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0
COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream
RUN apk add --no-cache bash ca-certificates curl git python3 py3-pip make g++ util-linux tini \
  && addgroup -g 10001 -S app \
  && adduser -S -D -u 10001 -G app -h /home/app app \
  && litestream version
COPY start.mjs sqlite.mjs /opt/qm/
WORKDIR /app
RUN chown -R app:app /app
ENV PORT=8080
EXPOSE 8080
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "/opt/qm/start.mjs"]
