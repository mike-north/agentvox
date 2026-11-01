# Builds the relay plus the companion page it serves. Run from the repository root:
#   docker build -f packages/relay/Dockerfile -t voice-claude-relay .
FROM node:24-slim AS build
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/server/package.json packages/server/
COPY packages/relay/package.json packages/relay/
COPY packages/plugin/package.json packages/plugin/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter voice-claude build:web && pnpm --filter @voice-claude/relay build

FROM node:24-slim
RUN corepack enable
WORKDIR /app
COPY --from=build /app/package.json /app/pnpm-workspace.yaml /app/pnpm-lock.yaml ./
COPY --from=build /app/packages/relay/package.json packages/relay/
COPY --from=build /app/packages/server/package.json packages/server/
COPY --from=build /app/packages/plugin/package.json packages/plugin/
RUN pnpm install --frozen-lockfile --prod --filter @voice-claude/relay
COPY --from=build /app/packages/relay/dist packages/relay/dist
COPY --from=build /app/packages/server/public packages/relay/public
ENV PORT=8080
EXPOSE 8080
CMD ["node", "packages/relay/dist/cli.js"]
