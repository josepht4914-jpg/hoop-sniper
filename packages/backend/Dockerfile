FROM node:20-alpine AS builder
WORKDIR /app

# Copy the entire monorepo manifest set + lockfile so npm can resolve
# the full workspace dependency graph deterministically. `--workspace=`
# scoped installs don't pull transitive peer deps (e.g. prisma 6.19's
# CLI requires `effect`, which peer-depends on `fast-check` — missing
# that crashes `prisma migrate deploy` at container start).
COPY package.json package-lock.json ./
COPY packages/backend/package.json packages/backend/
COPY packages/frontend/package.json packages/frontend/
RUN npm ci

COPY packages/backend/ packages/backend/
COPY tsconfig.base.json ./
# Use `npm run build` (not just `npx tsc`) so the post-tsc cpSync step
# copies src/services/social/assets (fonts + brand PNGs) into dist/.
# Without that, fontConfig.ts can't find the bundled Inter TTFs at
# runtime and resvg silently drops <text> glyphs (the "empty card" bug).
RUN cd packages/backend && npx prisma generate && npm run build

FROM node:20-alpine
WORKDIR /app

# Preserve the full monorepo layout from the builder. Why we can't just
# flatten /app/node_modules into a single dir at the runtime root:
# npm 10's workspace install hoists most deps to /app/node_modules but
# leaves some (Prisma CLI's bin symlinks, peer-conflict resolution
# fallouts) in /app/packages/backend/node_modules — and across multi-
# stage COPY, the symlinks break, so the runtime stage was missing
# `/app/node_modules/prisma`. Keeping both directories side-by-side
# and running from /app/packages/backend lets node's module resolver
# walk both the workspace-local node_modules AND the hoisted root.
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./
COPY --from=builder /app/packages/backend ./packages/backend

WORKDIR /app/packages/backend

EXPOSE 3001

# Run schema sync against the container's Postgres on every boot, then
# start the server. Three non-obvious choices:
#   - `db push` not `migrate deploy`: the project uses prototype-style
#     schema sync (no migrations folder exists), so `migrate deploy`
#     would fail with "No migration found in prisma/migrations".
#   - `npx --no-install` (no fallback to fetching from registry):
#     prevents npm from downloading a fresh `prisma@7.x` that requires
#     Node 22, which is what was crashing the previous boots. With this
#     flag, npx fails loudly if the local prisma binary is missing.
#   - `--accept-data-loss` is safe on a fresh empty DB and is also a
#     no-op when the schema already matches; it's how the team has
#     been syncing locally throughout development.
CMD ["sh", "-c", "npx --no-install prisma db push --skip-generate --accept-data-loss && node dist/index.js"]
