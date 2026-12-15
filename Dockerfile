# Debian-slim (not alpine): pkc-js pulls in heavy libp2p deps that are happiest
# on glibc. Node 22+ is required: pkc-js depends on undici@8, which needs
# node >=22.19 (on node 20 it crashes with "markAsUncloneable is not a function").
# Keep the container runtime aligned with the tested Node 24.24.x line.
FROM node:24.24.0-bookworm-slim

WORKDIR /app

# Install production deps first for better layer caching.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY . .

ENV NODE_ENV=production
EXPOSE 3924

CMD ["node", "start.js"]
