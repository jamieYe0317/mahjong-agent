# One image for the hosted demo: Bun runs the game server, which starts the AI
# seats as Python processes. See "Hosted demo" in README.md.

# The page. Node runs the Next.js compiler, Bun installs from the lock file.
FROM node:24-bookworm-slim AS web
COPY --from=oven/bun:1.4.5 /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app/game
COPY game/package.json game/bun.lock ./
RUN bun install --frozen-lockfile
COPY game/ ./
# Set this when the demo is served below a path, such as /mahjong.
ARG BASE_PATH=
ENV NEXT_TELEMETRY_DISABLED=1
RUN BASE_PATH="$BASE_PATH" bun run build

# The Python packages of the AI seats, exactly as locked.
FROM python:3.12-slim-bookworm AS python
COPY --from=ghcr.io/astral-sh/uv:0.11.19 /uv /usr/local/bin/uv
WORKDIR /app/harness
COPY harness/pyproject.toml harness/uv.lock ./
RUN UV_PYTHON_DOWNLOADS=never UV_PROJECT_ENVIRONMENT=/venv \
    uv sync --frozen --no-dev

FROM python:3.12-slim-bookworm
COPY --from=oven/bun:1.4.5 /usr/local/bin/bun /usr/local/bin/bun
COPY --from=python /venv /venv
WORKDIR /app/game
COPY bot/ /app/bot/
COPY harness/mahjong_harness/ /app/harness/mahjong_harness/
COPY harness/tools/ /app/harness/tools/
COPY game/server.js game/package.json ./
COPY game/lib/ ./lib/
COPY game/ai/ ./ai/
COPY --from=web /app/game/out/ ./out/
# The only packages the server itself needs; none of them has dependencies.
COPY --from=web /app/game/node_modules/ws/ ./node_modules/ws/
COPY --from=web /app/game/node_modules/jose/ ./node_modules/jose/
COPY --from=web /app/game/node_modules/dotenv/ ./node_modules/dotenv/

ARG BASE_PATH=
ENV PATH=/venv/bin:$PATH \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    NODE_ENV=production \
    BASE_PATH=$BASE_PATH \
    PORT=3000 \
    TURN_SECONDS=60 \
    CLAIM_SECONDS=20 \
    SECURE_COOKIE=1 \
    DEBUG=0 \
    DEMO_ONLY=1

# Everything above belongs to root. The server writes only to /tmp.
RUN useradd --system --no-create-home --uid 10001 mahjong
USER mahjong
EXPOSE 3000
CMD ["bun", "server.js"]
