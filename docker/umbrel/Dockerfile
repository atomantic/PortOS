ARG DEBIAN_SNAPSHOT=20261218T000000Z

FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build
ARG DEBIAN_SNAPSHOT
COPY docker/umbrel/verify-snapshot.sh docker/umbrel/debian-inrelease.sha256 /tmp/portos-apt/
# Point apt at the dated snapshot instead of the moving mirror. Valid-Until is
# necessarily in the past for an archived Release file. HTTP pipelining is
# disabled to limit concurrent requests; Snapshot can still return 503 (#14916).
RUN set -eux; \
    sed -i \
      -e "s#http://deb.debian.org/debian-security#http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}#" \
      -e "s#http://deb.debian.org/debian\$#http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}#" \
      /etc/apt/sources.list.d/debian.sources; \
    grep -q "^URIs: http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}\$" /etc/apt/sources.list.d/debian.sources; \
    grep -q "^URIs: http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}\$" /etc/apt/sources.list.d/debian.sources; \
    ! grep -q 'http://deb.debian.org/' /etc/apt/sources.list.d/debian.sources; \
    printf 'Acquire::Check-Valid-Until "false";\nAcquire::Retries "5";\nAcquire::http::Timeout "60";\nAcquire::http::Pipeline-Depth "0";\nAPT::Install-Recommends "false";\n' \
      > /etc/apt/apt.conf.d/99portos-snapshot; \
    rm -rf /var/lib/apt/lists/*; \
    apt-get update --error-on=any; \
    sh /tmp/portos-apt/verify-snapshot.sh /var/lib/apt/lists /tmp/portos-apt/debian-inrelease.sha256; \
    for attempt in 1 2 3 4 5; do \
      if apt-get install -y --no-install-recommends git python3 make g++ ca-certificates; then \
        break; \
      fi; \
      if [ "$attempt" -eq 5 ]; then \
        echo "apt-get install failed after 5 attempts" >&2; \
        exit 1; \
      fi; \
      echo "apt-get install failed on attempt ${attempt}; retrying after sleep..." >&2; \
      sleep $(( attempt * 5 )); \
    done; \
    rm -rf /var/lib/apt/lists/* /tmp/portos-apt
WORKDIR /opt/portos
COPY client/package*.json client/.npmrc ./client/
COPY server/package*.json server/.npmrc ./server/
RUN npm ci --prefix client --ignore-scripts && npm ci --prefix server --omit=dev --ignore-scripts
COPY . .
RUN node scripts/trusted-rebuilds.js server && npm run build

FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
ARG DEBIAN_SNAPSHOT
COPY docker/umbrel/verify-snapshot.sh docker/umbrel/debian-inrelease.sha256 /tmp/portos-apt/
RUN set -eux; \
    sed -i \
      -e "s#http://deb.debian.org/debian-security#http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}#" \
      -e "s#http://deb.debian.org/debian\$#http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}#" \
      /etc/apt/sources.list.d/debian.sources; \
    grep -q "^URIs: http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}\$" /etc/apt/sources.list.d/debian.sources; \
    grep -q "^URIs: http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}\$" /etc/apt/sources.list.d/debian.sources; \
    ! grep -q 'http://deb.debian.org/' /etc/apt/sources.list.d/debian.sources; \
    printf 'Acquire::Check-Valid-Until "false";\nAcquire::Retries "5";\nAcquire::http::Timeout "60";\nAcquire::http::Pipeline-Depth "0";\nAPT::Install-Recommends "false";\n' \
      > /etc/apt/apt.conf.d/99portos-snapshot; \
    rm -rf /var/lib/apt/lists/*; \
    apt-get update --error-on=any; \
    sh /tmp/portos-apt/verify-snapshot.sh /var/lib/apt/lists /tmp/portos-apt/debian-inrelease.sha256; \
    for attempt in 1 2 3 4 5; do \
      if apt-get install -y --no-install-recommends git ffmpeg postgresql-client ca-certificates; then \
        break; \
      fi; \
      if [ "$attempt" -eq 5 ]; then \
        echo "apt-get install failed after 5 attempts" >&2; \
        exit 1; \
      fi; \
      echo "apt-get install failed on attempt ${attempt}; retrying after sleep..." >&2; \
      sleep $(( attempt * 5 )); \
    done; \
    rm -rf /var/lib/apt/lists/* /tmp/portos-apt
WORKDIR /opt/portos
COPY --from=build /opt/portos/package.json ./
COPY --from=build /opt/portos/server ./server
COPY --from=build /opt/portos/client/dist ./client/dist
COPY --from=build /opt/portos/scripts ./scripts
COPY --from=build /opt/portos/lib ./lib
COPY --from=build /opt/portos/data.reference ./data.reference
COPY --from=build /opt/portos/.claude ./.claude
COPY --from=build /opt/portos/ecosystem.config.cjs /opt/portos/docker-compose.yml ./
COPY --from=build /opt/portos/docker/supercollider ./docker/supercollider
RUN mkdir -p /opt/portos/data && chown node:node /opt/portos/data
ENV NODE_ENV=production HOST=0.0.0.0 PORT=5555 PORTOS_SHARED_SIDECARS=0
USER node
EXPOSE 5555
ENTRYPOINT ["/opt/portos/docker/umbrel/entrypoint.sh"]
COPY --chmod=755 docker/umbrel/entrypoint.sh /opt/portos/docker/umbrel/entrypoint.sh
