# NOTE: node:22 broke cluster SCHED_RR conn hand-off here (workers reply
# accepted:false for every connection; master pins at 100% redistributing).
# Stay on 20 until that's root-caused on a staging box.
FROM node:20-bookworm-slim

WORKDIR /app

# System deps: build tools, sqlite, fonts, Chrome runtime libs, xvfb for headed Chrome.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    gnupg \
    wget \
    python3 \
    make \
    g++ \
    build-essential \
    libsqlite3-dev \
    xvfb \
    xauth \
    fonts-liberation \
    fonts-noto-color-emoji \
    fonts-unifont \
    libnss3 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libgtk-3-0 \
    libasound2 \
    libpango-1.0-0 \
    libpangocairo-1.0-0 \
    libcairo2 \
    libx11-6 \
    libxcb1 \
    libxext6 \
    libxi6 \
    libxtst6 \
 && rm -rf /var/lib/apt/lists/*

# Google Chrome stable (patchright CF bypass relies on real-Chrome fingerprint).
RUN install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg \
 && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.gpg] http://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update && apt-get install -y --no-install-recommends google-chrome-stable \
 && rm -rf /var/lib/apt/lists/*

# Puppeteer should use system Chrome, not its bundled binary.
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV CHROMIUM_PATH=/usr/bin/google-chrome

COPY package*.json ./
COPY pnpm-lock.yaml ./

RUN npm install -g pnpm@9 && pnpm install --no-frozen-lockfile

COPY . .

EXPOSE 55771

# Entrypoint starts Xvfb on :99 then execs the node cluster. The in-process
# patchright browser (shared across viewcrate) attaches to this
# display. Cluster workers inherit DISPLAY from the parent.
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["npm", "run", "start"]
