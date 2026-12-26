# The image of the browser plugin's sidecar in the docker sandbox (`sidecar.sandbox.docker.image`): the same install as
# `kodel plugin sidecar install browser` makes on a machine (the packages of the lock file, with no install script, and
# the headless Chromium of that Playwright), in /opt/kodel-sidecar, the folder a sidecar's image keeps its install in.
#
#   docker build -t <registry>/kodel-browser-sidecar:<version> plugins/browser
#
# The person publishes it and pins its digest in kodel-plugin.json; until then the plugin is unavailable in docker.
FROM node:22-bookworm-slim
WORKDIR /opt/kodel-sidecar
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund --omit=dev \
  && PLAYWRIGHT_BROWSERS_PATH=/opt/kodel-sidecar/browsers \
    node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium \
  && rm -rf /root/.npm /tmp/* \
  && chmod -R a+rX /opt/kodel-sidecar
