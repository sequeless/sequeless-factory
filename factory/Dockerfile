# Factory images. Build context: factory/. Used by infra/local/docker-compose.yml (spec: docs/specs/s4/LOCAL-1.md).
#   --target factory   the orchestrator and the private page (node dist/main.js)
#   --target egress    the egress proxy (node dist/egress/main.js)

FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY config ./config
# tsc keeps the extensionless relative imports of src/, and the Node ESM loader does not resolve those. The script
# after tsc adds ".js" (or "/index.js" for a directory) to each relative import in dist/, so that dist/ runs as built.
RUN npx tsc -p tsconfig.build.json \
 && node -e 'const fs = require("node:fs"), path = require("node:path"); \
   const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith(".js") ? [path.join(d, e.name)] : []); \
   const rel = /(\bfrom\s*|\bimport\s*\(?\s*)(["\x27])(\.\.?\/[^"\x27\n]+)\2/g; \
   for (const file of walk("dist")) { \
     const text = fs.readFileSync(file, "utf8").replace(rel, (m, pre, q, s) => { \
       if (/\.[cm]?js$/.test(s)) return m; \
       const ext = fs.existsSync(path.resolve(path.dirname(file), s) + ".js") ? ".js" : "/index.js"; \
       return pre + q + s + ext + q; \
     }); \
     fs.writeFileSync(file, text); \
   }'

# The runtime: node and the docker CLI. The orchestrator starts the runner and clean containers on the host daemon
# through the docker.sock that the compose file mounts. There is no npm install: the package has no runtime
# dependencies. package.json is copied for its "type": "module", which makes dist/ an ES module tree.
# There is no USER directive: the container runs as root, because the docker.sock group differs from host to host.
FROM node:26-alpine AS runtime
RUN apk add --no-cache docker-cli
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/dist ./dist
COPY --from=build /app/config/settings.json ./config/settings.json
CMD ["node", "dist/main.js"]

FROM runtime AS factory

FROM runtime AS egress
CMD ["node", "dist/egress/main.js"]
