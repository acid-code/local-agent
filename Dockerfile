FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
COPY personas ./personas
RUN npm ci && npm run build

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends tini ca-certificates curl git ripgrep unzip libgomp1 chromium fonts-liberation fonts-dejavu-core fontconfig libreoffice-impress-nogui poppler-utils ffmpeg && rm -rf /var/lib/apt/lists/*
# Install Obscura (~35 MB lightweight JS/stealth browser engine with CDP) alongside Chromium.
RUN ARCH="$(dpkg --print-architecture)" \
 && case "$ARCH" in \
      amd64) OBSCURA_PKG="obscura-x86_64-linux-stealth.tar.gz" ;; \
      arm64) OBSCURA_PKG="obscura-aarch64-linux-stealth.tar.gz" ;; \
      *) OBSCURA_PKG="" ;; \
    esac \
 && if [ -n "$OBSCURA_PKG" ]; then \
      (curl -fsSL -L "https://github.com/h4ckf0r0day/obscura/releases/download/v0.2.7/${OBSCURA_PKG}" -o /tmp/obscura.tar.gz \
        && tar xzf /tmp/obscura.tar.gz -C /tmp \
        && install -m 0755 /tmp/obscura /usr/local/bin/obscura \
        && ([ ! -f /tmp/obscura-worker ] || install -m 0755 /tmp/obscura-worker /usr/local/bin/obscura-worker) \
        && rm -rf /tmp/obscura* ) || true; \
    fi
WORKDIR /app
ENV NODE_ENV=production
ENV DATA_DIR=/data
ENV LA_HOST=0.0.0.0
ENV LA_PORT=8787
COPY --from=build /app /app
# Register bundled Hebrew fonts (Heebo & Assistant) so headless LibreOffice renders Hebrew RTL accurately.
RUN mkdir -p /usr/local/share/fonts/local-agent \
 && cp /app/packages/server/assets/fonts/*.ttf /usr/local/share/fonts/local-agent/ \
 && fc-cache -f
EXPOSE 8787
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "packages/server/dist/index.js"]
