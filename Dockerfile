FROM oven/bun:1.3.14-alpine

WORKDIR /app

# Copy the full, docker-ignored project so an optional committed bun.lock is used.
COPY . .
RUN if [ -f bun.lock ]; then \
      bun install --production --frozen-lockfile; \
    else \
      bun install --production; \
    fi

RUN mkdir -p /app/data && chown -R bun:bun /app
USER bun

ENV NODE_ENV=production
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:8080/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["bun", "run", "start"]
