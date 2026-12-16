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
RUN npm install --no-save tsx@^4.19.0
EXPOSE 8080
CMD ["npx", "tsx", "scripts/dev-server.ts"]
