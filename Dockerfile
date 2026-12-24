# JARVIS API image — file only, not built/pushed anywhere yet.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY src ./src
COPY scripts ./scripts
COPY frontend ./frontend
# tsx is a devDependency; production should compile with tsc instead.
# Until then this image is a local-verification shape, not a release.
RUN npm install --no-save tsx@4.23.16
# Containers must bind all interfaces for platform routing/healthchecks.
ENV JARVIS_API_HOST=0.0.0.0 JARVIS_API_PORT=8080
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/api/healthz || exit 1
CMD ["npx", "tsx", "scripts/dev-server.ts"]
