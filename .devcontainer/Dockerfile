# Sandbox for Claude Code. Every version is pinned; updates come through the
# project template (copier update), not by rebuilding with "latest".
FROM node:24.22.3-bookworm@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623

ARG TZ=Europe/Zurich
ENV TZ="$TZ"

RUN apt-get update && apt-get install -y --no-install-recommends \
  aggregate \
  ca-certificates \
  curl \
  dnsmasq \
  dnsutils \
  fzf \
  git \
  gnupg2 \
  iproute2 \
  ipset \
  iptables \
  jq \
  less \
  man-db \
  nano \
  openssh-client \
  procps \
  sudo \
  unzip \
  vim \
  && apt-get clean && rm -rf /var/lib/apt/lists/*

# Shared libraries for Playwright's headless Chromium (frontend devDependency).
# The browser itself is fetched by `npx playwright install chromium`.
RUN apt-get update && apt-get install -y --no-install-recommends \
  fonts-liberation \
  libasound2 \
  libatk-bridge2.0-0 \
  libatk1.0-0 \
  libatspi2.0-0 \
  libcups2 \
  libdbus-1-3 \
  libdrm2 \
  libgbm1 \
  libnspr4 \
  libnss3 \
  libpango-1.0-0 \
  libcairo2 \
  libxcomposite1 \
  libxdamage1 \
  libxfixes3 \
  libxkbcommon0 \
  libxrandr2 \
  && apt-get clean && rm -rf /var/lib/apt/lists/*

# uv (Python, packages), just (task runner), Claude Code
COPY --from=ghcr.io/astral-sh/uv:0.13.12@sha256:9a080616fc96583cc7014041433121eec66b0e00d255a25b4d9ba81397716fbb /uv /uvx /usr/local/bin/
# Claude Code needs its install script (it fetches the native binary);
# everything else is installed without lifecycle scripts
RUN npm install -g @anthropic-ai/claude-code@2.1.337 \
  && npm install -g --ignore-scripts rust-just@1.59.0
# gh: the GitHub CLI the tracker skills use. Checked against the release's
# own checksum list; the wrapper in /usr/local/bin supplies the repo token.
ARG GH_VERSION=2.106.0
RUN arch="$(dpkg --print-architecture)" \
  && base="https://github.com/cli/cli/releases/download/v${GH_VERSION}" \
  && deb="gh_${GH_VERSION}_linux_${arch}.deb" \
  && cd /tmp \
  && curl -fsSL -o "$deb" "${base}/${deb}" \
  && curl -fsSL -o checksums.txt "${base}/gh_${GH_VERSION}_checksums.txt" \
  && awk -v f="$deb" '$2 == f { print $1 "  " f }' checksums.txt | sha256sum -c - \
  && dpkg -i "$deb" \
  && rm "$deb" checksums.txt
COPY gh-shim.sh /usr/local/bin/gh

# Skills at pinned commits, outside ~/.claude (that path is a volume)
COPY plugin /opt/sandbox/plugin
COPY install-skills.sh /tmp/install-skills.sh
RUN bash /tmp/install-skills.sh /opt/sandbox/plugin && rm /tmp/install-skills.sh
ENV CLAUDE_CODE_PLUGIN_DIRS=/opt/sandbox/plugin

# Firewall: script and domain lists are root-owned, so the sandbox user can
# run the script but cannot change what it allows
COPY init-firewall.sh /usr/local/bin/init-firewall.sh
COPY domains /etc/sandbox/domains
RUN chmod 0755 /usr/local/bin/init-firewall.sh \
  && chmod -R a-w /etc/sandbox \
  && echo "node ALL=(root) NOPASSWD: /usr/local/bin/init-firewall.sh" > /etc/sudoers.d/node-firewall \
  && chmod 0440 /etc/sudoers.d/node-firewall

RUN mkdir -p /commandhistory /workspace /home/node/.claude /home/node/.sandbox \
  && touch /commandhistory/.bash_history \
  && chmod 700 /home/node/.sandbox \
  && chown -R node:node /commandhistory /workspace /home/node/.claude /home/node/.sandbox \
  && echo "export PROMPT_COMMAND='history -a' HISTFILE=/commandhistory/.bash_history" >> /etc/bash.bashrc

ENV DEVCONTAINER=true
ENV EDITOR=nano
ENV VISUAL=nano
# Pinned Claude Code stays pinned; no telemetry the firewall would block.
# Not CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: it also stops the feature-flag
# fetch (api.anthropic.com), and without it Remote Control is unavailable.
ENV DISABLE_AUTOUPDATER=1
ENV DISABLE_TELEMETRY=1
ENV DISABLE_ERROR_REPORTING=1
ENV NEXT_TELEMETRY_DISABLED=1
# The uv cache and the workspace are on different filesystems
ENV UV_LINK_MODE=copy

WORKDIR /workspace
USER node
