FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
     tcc libc6-dev gcc g++ python3 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json server.mjs ./

ENV PORT=8000
ENV MAX_CONCURRENT=2
EXPOSE 8000

CMD ["node", "server.mjs"]
