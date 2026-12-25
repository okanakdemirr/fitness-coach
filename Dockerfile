# The server only; the phone app is a static site. Build from the repository root: the server shares the app's icon.
FROM node:24-slim AS build
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY public/pwa-512x512.png ../public/
COPY server/ ./
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8095 DB_FILE=/data/fitcoach.db TRUST_PROXY="loopback, uniquelocal" DAILY_BACKUP=on
COPY --from=build /app/server/package.json ./
COPY --from=build /app/server/node_modules ./node_modules
COPY --from=build /app/server/src ./src
COPY --from=build /app/server/dist ./dist
COPY server/docker-entrypoint.sh /usr/local/bin/coach
VOLUME /data
EXPOSE 8095
HEALTHCHECK --start-period=20s --interval=60s CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["coach"]
CMD ["start"]
