# Hugging Face Spaces Docker compatible (default port 7860, UID 1000, no credit card!)
FROM node:22-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY . .

RUN mkdir -p /app/data && chown -R 1000:1000 /app

USER 1000

ENV NODE_ENV=production
ENV PORT=7860
ENV HOME=/tmp

EXPOSE 7860

CMD ["node", "server.js"]
