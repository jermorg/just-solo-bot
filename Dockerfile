FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production

RUN apk add --no-cache ca-certificates ffmpeg python3 py3-pip \
 && pip install --no-cache-dir --break-system-packages -U "yt-dlp[default]" \
 && command -v ffmpeg \
 && command -v yt-dlp \
 && ffmpeg -hide_banner -encoders 2>/dev/null | grep -q libopus

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
RUN mkdir -p /app/data && chown node:node /app/data

USER node

VOLUME ["/app/data"]
EXPOSE 3050

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3050}/" >/dev/null || exit 1

CMD ["node", "src/index.js"]
