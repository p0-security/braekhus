# Build this file with buildx on a Mac for deployment on Linux VMs:
# docker buildx build --load --platform linux/amd64 -t p0/kube-diver:latest .

# See
# source: https://github.com/nodejs/docker-node/blob/main/24/bookworm/Dockerfile
# best practices: https://github.com/nodejs/docker-node/blob/main/docs/BestPractices.md

# Build on the full Node image. Publish on Chainguard's slim runtime to keep
# build tools and npm out of the image that Artifact Analysis scans in p0-prod.
#
# The runtime has no shell, so every RUN step lives in the build stage and the
# runtime stage is COPY only. Pulling cgr.dev needs Chainguard auth, which CI
# gets keylessly from the p0-security-github OIDC identity (see docker.yaml).
# Locally, `chainctl auth login` then `chainctl auth configure-docker`.
ARG BUILD_BASE=node:24-bookworm@sha256:3d27e5c11e5786e309ec3e03f93ae536eb36e6e5eb3714d5eb3300a36157add0
ARG RUN_BASE=cgr.dev/p0.dev/node:24.24.0-slim@sha256:122fc624caa47382348934262cbefe71ebc88ca5436745c6794cabcbd96c2066
FROM ${BUILD_BASE} AS build
RUN corepack enable yarn && corepack prepare yarn@4.17.1 --activate

WORKDIR /usr/src/app
COPY .yarn.lock yarn.lock
COPY package.json .yarnrc.yml ./
COPY ./packages/braekhus/package.json ./packages/braekhus/
RUN yarn install --immutable && yarn cache clean


# Copy tsconfig.json and source files
# It is very important to exclude node_modules folder from these COPY commands with .dockerignore.
# Otherwise the node_modules folder created in the previous step with yarn install will be overwritten.
COPY . ./
WORKDIR /usr/src/app/packages/braekhus
RUN yarn build

# Prune dev dependencies in place so the node_modules carried into the deploy
# stage is production-only -- no second install.
RUN yarn workspaces focus @p0security/braekhus --production && yarn cache clean

# Yarn 4 is a single JS file. Stage the release Corepack prepared above next to
# the app so the runtime can start it with node (there is no corepack there).
RUN cp /root/.cache/node/corepack/v1/yarn/4.17.1/yarn.js /usr/src/app/yarn.js

# The client shells out to jq for braekhus-response-jq-transform. Fetch a
# current release, pinned by digest for each architecture, rather than relying
# on whatever the build base happens to ship.
ARG TARGETARCH
ARG JQ_VERSION=1.8.2
ARG JQ_SHA256_AMD64=b1c22172dd303f3be49e935aa56aa48a8b7a46e0bc838b4997d3bb451495870f
ARG JQ_SHA256_ARM64=8b85c817833814ddca00a144c33705546355afccf0cf39b188f3cdb48b852309
RUN curl -fsSLo /usr/local/bin/jq \
    "https://github.com/jqlang/jq/releases/download/jq-${JQ_VERSION}/jq-linux-${TARGETARCH}" \
  && case "${TARGETARCH}" in \
       amd64) echo "${JQ_SHA256_AMD64}  /usr/local/bin/jq" | sha256sum -c - ;; \
       arm64) echo "${JQ_SHA256_ARM64}  /usr/local/bin/jq" | sha256sum -c - ;; \
       *) echo "unsupported TARGETARCH ${TARGETARCH}" && exit 1 ;; \
     esac \
  && chmod 0755 /usr/local/bin/jq

# Deploy stage: hardened runtime. Carry over the built app from the build stage,
# production node_modules plus the compiled dist, instead of reinstalling.
FROM ${RUN_BASE} AS run

# The base defaults to uid 65532. This image still starts as root: customer
# volumes have no fsGroup, and an existing private key is root mode 0400.
# The client chowns that directory and then setuids to 65532, so the tunnel
# process is not root. USER stays 0 so a pod pulling :latest can still open
# that key. An image that starts as 65532 is a separate manifest, pinned by
# digest, and is not what :latest points at.
USER 0
WORKDIR /usr/src/app
COPY --from=build /usr/src/app ./

# The P0 install page has customers read the public key with
# `kubectl exec ... -- cat /p0-files/jwk.public.json`. The slim base has no
# coreutils, so carry cat over from the build stage. It links only libc, which
# the runtime already ships.
COPY --from=build /bin/cat /bin/cat

# jq for braekhus-response-jq-transform (see the build stage). The client
# reads JQ_PATH and falls back to `jq` on PATH.
COPY --from=build /usr/local/bin/jq /usr/local/bin/jq
ENV JQ_PATH=/usr/local/bin/jq

# Customer manifests pass a script name such as start:prod:client, so the
# entrypoint stays Yarn. Running the bundle with node keeps that contract on an
# image with no yarn binary. Yarn's own script runner also needs no /bin/sh.
WORKDIR /usr/src/app/packages/braekhus
ENTRYPOINT ["node", "/usr/src/app/yarn.js"]
