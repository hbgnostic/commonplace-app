# Commonplace server for Cloud Run. Builds the browser bundle inside the image, so what's served
# is exactly what's in this commit.
FROM oven/bun:1.3.11-slim
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build && rm -rf data
ENV HOST=0.0.0.0 PORT=8080 NODE_ENV=production
USER bun
EXPOSE 8080
CMD ["bun", "server.ts"]
