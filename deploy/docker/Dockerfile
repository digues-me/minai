FROM node:22-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .

ENV DATA_DIR=/data
VOLUME ["/data"]

CMD ["node", "src/main.ts"]
