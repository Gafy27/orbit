# Orbit runs TypeScript directly (Node strips the types), so the image needs no build step.
FROM node:26-slim

WORKDIR /app
ENV ORBIT_CONFIG=/app/config/orbit.config.yaml \
    ORBIT_STATE_DIR=/app/state

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
RUN mkdir -p /app/config /app/state && chown node:node /app/state

USER node
ENTRYPOINT ["node", "src/orbit.ts"]
CMD ["serve"]
