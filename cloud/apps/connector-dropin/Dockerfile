FROM node:24.22.2-alpine@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85 AS build
WORKDIR /app
ENV PATH="/opt/pnpm/node_modules/.bin:$PATH"
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY patches patches
RUN npm install --prefix /opt/pnpm --ignore-scripts --no-audit --no-fund "$(node -p 'require("./package.json").packageManager.split("+")[0]')" \
  && npm audit signatures --prefix /opt/pnpm
COPY packages/push-contract/package.json packages/push-contract/package.json
COPY packages/connector-contract/package.json packages/connector-contract/package.json
COPY apps/connector-dropin/package.json apps/connector-dropin/package.json
RUN pnpm install --frozen-lockfile --filter @orca-cloud/connector-dropin...
COPY packages/push-contract packages/push-contract
COPY packages/connector-contract packages/connector-contract
COPY apps/connector-dropin apps/connector-dropin
RUN pnpm --filter @orca-cloud/push-contract build && pnpm --filter @orca-cloud/connector-contract build \
  && pnpm --filter @orca-cloud/connector-dropin build

FROM node:24.22.2-alpine@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85 AS runtime
ENV NODE_ENV=production
ENV PORT=8443
WORKDIR /app
# Pull Alpine security fixes published after the base image was built.
RUN apk upgrade --no-cache
COPY --from=build /opt/pnpm /opt/pnpm
ENV PATH="/opt/pnpm/node_modules/.bin:$PATH"
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches patches
COPY packages/push-contract/package.json packages/push-contract/package.json
COPY packages/connector-contract/package.json packages/connector-contract/package.json
COPY apps/connector-dropin/package.json apps/connector-dropin/package.json
COPY --from=build /app/packages/push-contract/dist packages/push-contract/dist
COPY --from=build /app/packages/connector-contract/dist packages/connector-contract/dist
COPY --from=build /app/apps/connector-dropin/dist apps/connector-dropin/dist
RUN pnpm install --prod --frozen-lockfile --filter @orca-cloud/connector-dropin... \
  && rm -rf patches /opt/pnpm /usr/local/lib/node_modules /opt/yarn-* /root/.cache /root/.local \
  && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/pnpm /usr/local/bin/pnpx /usr/local/bin/yarn /usr/local/bin/yarnpkg \
  && mkdir -p /data && chown node:node /data
USER node
EXPOSE 8443
CMD ["node", "apps/connector-dropin/dist/index.js"]
