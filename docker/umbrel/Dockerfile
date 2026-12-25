FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build
RUN apt-get update && apt-get install -y --no-install-recommends git python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/portos
COPY client/package*.json client/.npmrc ./client/
COPY server/package*.json server/.npmrc ./server/
RUN npm ci --prefix client --ignore-scripts && npm ci --prefix server --omit=dev --ignore-scripts
COPY . .
RUN node scripts/trusted-rebuilds.js server && npm run build

FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
RUN apt-get update && apt-get install -y --no-install-recommends git ffmpeg postgresql-client ca-certificates && rm -rf /var/lib/apt/lists/*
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
