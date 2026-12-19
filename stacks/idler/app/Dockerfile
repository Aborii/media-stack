# idler: plain Node running the TypeScript sources directly (Node strips the
# types itself), with no npm dependencies and no build step, like subfill.
# The docker CLI and its compose plugin are the one addition: the page
# recreates a stack's containers with `docker compose`, the same way the
# owner would, so the stack's own files stay the truth.
FROM node:24-alpine

RUN apk add --no-cache docker-cli docker-cli-compose

WORKDIR /app
COPY package.json ./
COPY src ./src

ENV NODE_ENV=production
EXPOSE 8080 8081
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]
