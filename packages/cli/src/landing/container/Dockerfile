FROM docker.io/library/node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

RUN mkdir /workspace && chown node:node /workspace
WORKDIR /workspace
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NEXT_TELEMETRY_DISABLED=1
COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml ./
USER node
RUN corepack pnpm fetch --frozen-lockfile
COPY --chown=node:node . .
RUN corepack pnpm install --offline --frozen-lockfile --child-concurrency=2
RUN corepack pnpm --filter @tampiloka/cafe-starter build

ENV NODE_ENV=production
EXPOSE 8080
ENTRYPOINT ["node", "/workspace/tampiloka-start.mjs"]
