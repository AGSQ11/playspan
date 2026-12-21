# PlaySpan browser service image. Build from a checkout after `npm run build`:
#   docker build -f utils/playspan-server/Dockerfile -t playspan-server packages/playwright-core
# Run (the API is published on the host's loopback only; put TLS in front for anything else):
#   docker volume create playspan-data
#   docker run --rm -v playspan-data:/var/lib/playspan playspan-server token create --id codespan
#   docker run -d --name playspan -p 127.0.0.1:9233:9233 --init --ipc=host \
#     --security-opt seccomp=utils/docker/seccomp_profile.json -v playspan-data:/var/lib/playspan playspan-server
# Docker's default seccomp profile blocks the user namespaces of the Chromium sandbox; the server then refuses to start
# a browser ("Chromium could not start its sandbox") instead of running it without one. The profile above allows them.
FROM node:22-bookworm-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PLAYSPAN_SERVER_DATA_DIR=/var/lib/playspan \
    PLAYSPAN_SERVER_HOST=0.0.0.0 \
    PLAYSPAN_SERVER_ALLOW_INSECURE_REMOTE=1

# The bundled library has no runtime dependencies; only the built files are copied.
COPY lib /opt/playwright-core/lib
COPY cli.js index.js index.mjs package.json browsers.json ThirdPartyNotices.txt /opt/playwright-core/
COPY types /opt/playwright-core/types

RUN node /opt/playwright-core/cli.js install --with-deps chromium \
 && useradd --system --create-home --home-dir /var/lib/playspan --shell /usr/sbin/nologin playspan \
 && chmod 0700 /var/lib/playspan

# Not root: Chromium keeps its own sandbox, which needs unprivileged user namespaces in the container.
USER playspan
WORKDIR /var/lib/playspan
EXPOSE 9233
VOLUME ["/var/lib/playspan"]
ENTRYPOINT ["node", "/opt/playwright-core/lib/entry/playspanServer.js"]
