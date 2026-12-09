# API image (used by render.yaml). Builds the API and the dashboard, then on start
# applies migrations, runs the idempotent seed and starts the Express server.
FROM node:22-slim

WORKDIR /app

RUN npm install -g pnpm@11.9.0

# Install dependencies first so this layer is cached when only source changes
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json web/
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm prisma generate && pnpm build

ENV NODE_ENV=production
EXPOSE 3000

CMD ["pnpm", "start:prod"]
