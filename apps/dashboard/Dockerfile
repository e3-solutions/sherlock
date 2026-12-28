FROM node:24-alpine AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
RUN pnpm install --frozen-lockfile
COPY frontend ./frontend
COPY src ./src
COPY server.mjs ./
COPY portal/assets/example-activity.js ./portal/assets/example-activity.js
RUN pnpm check && pnpm test && pnpm build

FROM node:24-alpine
ENV NODE_ENV=production PORT=8080
WORKDIR /app
RUN addgroup -g 10001 app && adduser -D -u 10001 -G app app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server.mjs ./
COPY --from=build /app/src ./src
COPY --from=build /app/dist ./dist
COPY portal ./portal
USER app
EXPOSE 8080
CMD ["node", "server.mjs"]
