FROM litestream/litestream:0.3.13@sha256:027eda2a89a86015b9797d2129d4dd447e8953097b4190e1d5a30b73e76d8d58 AS litestream
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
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
