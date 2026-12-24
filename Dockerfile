FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
     tcc libc6-dev gcc g++ \
     python3 python3-pip \
     python3-numpy python3-pandas python3-matplotlib \
     python3-requests python3-sympy python3-pil \
     python3-bs4 python3-yaml python3-tabulate \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json server.mjs ./

ENV PORT=8000
ENV MAX_CONCURRENT=2
ENV MPLBACKEND=Agg
ENV PYTHONDONTWRITEBYTECODE=1
ENV PIP_BREAK_SYSTEM_PACKAGES=1
EXPOSE 8000

CMD ["node", "server.mjs"]
