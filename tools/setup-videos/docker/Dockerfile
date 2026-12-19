# Linux image for recording the setup videos on a developer machine (see ../README.md, "Record and
# publish locally"). The engine records through Xvfb and x11grab.
#
# The image is built for the host's architecture. Offline Electron confinement uses Landlock, which
# Rosetta-emulated amd64 containers do not provide (ENOSYS), so Apple silicon runs a native arm64
# image. The pinned FFmpeg exists only for Linux x64; on arm64 it runs through Rosetta with the amd64
# C library and the XCB libraries x11grab loads installed alongside, which OrbStack supports.
#
# Build context: tools/setup-videos (local.mjs builds it). The repository itself is mounted at run
# time and copied inside the container, so the host's macOS node_modules are never touched.
FROM mcr.microsoft.com/playwright:v1.64.1-noble

ARG NODE_VERSION=26.15.1
ARG NODE_SHA256_X64=382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae
ARG NODE_SHA256_ARM64=47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420
ARG GO_VERSION=1.26.12
ARG GO_SHA256_AMD64=625e6b3f7170876645a980a9c5813c1bba8b3182ba2d06f002b8dcbb599b9f1f
ARG GO_SHA256_ARM64=f9d17b1a3568a74cf5ff519f43de64dd6b90460fb0fc875324b3df8aba991428

SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ENV DEBIAN_FRONTEND=noninteractive

# The CI runner packages the video tools relied on, plus Electron's runtime libraries and the Azure
# CLI for the live FV-01 recording.
# The legacy builder sets no TARGETARCH, so each step asks dpkg for the architecture.
RUN arch=$(dpkg --print-architecture); if [ "$arch" = arm64 ]; then \
      sed -i '/^Signed-By:/a Architectures: arm64' /etc/apt/sources.list.d/ubuntu.sources; \
      printf '%s\n' 'Types: deb' 'URIs: http://archive.ubuntu.com/ubuntu/' 'Suites: noble noble-updates noble-security' \
        'Components: main' 'Architectures: amd64' 'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg' \
        > /etc/apt/sources.list.d/ubuntu-amd64.sources; \
      dpkg --add-architecture amd64; \
    fi \
 && apt-get update \
 && if [ "$arch" = arm64 ]; then apt-get install -y --no-install-recommends libc6:amd64 libgcc-s1:amd64 \
      libxcb1:amd64 libxcb-shm0:amd64 libxcb-xfixes0:amd64 libxcb-shape0:amd64; fi \
 && apt-get install -y --no-install-recommends ca-certificates curl jq git xz-utils fontconfig xvfb xauth \
      x11-xserver-utils libseccomp2 python3 libnss3 libgtk-3-0t64 libasound2t64 libgbm1 libxss1 libsecret-1-0 \
 && curl -fsSL https://aka.ms/InstallAzureCLIDeb | bash \
 && rm -rf /var/lib/apt/lists/*

# Node 26 and Go, as in CI. The Playwright image ships a newer Node.
RUN arch=$(dpkg --print-architecture); case "$arch" in \
      amd64) node_arch=x64; node_sha=$NODE_SHA256_X64; go_sha=$GO_SHA256_AMD64 ;; \
      arm64) node_arch=arm64; node_sha=$NODE_SHA256_ARM64; go_sha=$GO_SHA256_ARM64 ;; \
      *) echo "Unsupported architecture $arch" >&2; exit 1 ;; \
    esac \
 && curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" \
 && echo "${node_sha}  /tmp/node.tar.xz" | sha256sum --check \
 && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --exclude=CHANGELOG.md --exclude=LICENSE --exclude=README.md \
 && rm /tmp/node.tar.xz \
 && curl -fsSLo /tmp/go.tar.gz "https://go.dev/dl/go${GO_VERSION}.linux-${arch}.tar.gz" \
 && echo "${go_sha}  /tmp/go.tar.gz" | sha256sum --check \
 && tar -xzf /tmp/go.tar.gz -C /usr/local \
 && rm /tmp/go.tar.gz
ENV PATH=/usr/local/go/bin:$PATH

# The pinned FFmpeg, ffprobe and DejaVu fonts from toolchain-lock.json, checked like CI checked them.
COPY toolchain-lock.json /tmp/toolchain-lock.json
RUN lock=/tmp/toolchain-lock.json; toolchain=/opt/tenuvault-media; mkdir -p "$toolchain" \
 && archive_name=$(jq -er '.media.linuxX64.archiveName' "$lock") \
 && curl -fsSL --retry 3 -o "/tmp/$archive_name" "$(jq -er '.media.linuxX64.url' "$lock")" \
 && echo "$(jq -er '.media.linuxX64.archiveSha256' "$lock")  /tmp/$archive_name" | sha256sum --check \
 && tar -xJf "/tmp/$archive_name" -C "$toolchain" --strip-components=2 \
      "${archive_name%.tar.xz}/bin/ffmpeg" "${archive_name%.tar.xz}/bin/ffprobe" \
 && printf '%s  %s\n' "$(jq -er '.media.linuxX64.ffmpegSha256' "$lock")" "$toolchain/ffmpeg" \
      "$(jq -er '.media.linuxX64.ffprobeSha256' "$lock")" "$toolchain/ffprobe" | sha256sum --check \
 && rm "/tmp/$archive_name" \
 && curl -fsSL --retry 3 -o /tmp/fonts.deb "$(jq -er '.fonts.dejavuSans.packageUrl' "$lock")" \
 && echo "$(jq -er '.fonts.dejavuSans.packageSha256' "$lock")  /tmp/fonts.deb" | sha256sum --check \
 && dpkg-deb --extract /tmp/fonts.deb "$toolchain/fonts" \
 && rm /tmp/fonts.deb /tmp/toolchain-lock.json \
 && "$toolchain/ffmpeg" -hide_banner -version | head -1

ENV FFMPEG_PATH=/opt/tenuvault-media/ffmpeg \
    FFPROBE_PATH=/opt/tenuvault-media/ffprobe \
    TV_VIDEO_FONT_REGULAR=/opt/tenuvault-media/fonts/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf \
    TV_VIDEO_FONT_BOLD=/opt/tenuvault-media/fonts/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf \
    TV_VIDEO_ENFORCE_TOOLCHAIN_PIN=1 \
    AZURE_CORE_COLLECT_TELEMETRY=no

# local.mjs mounts the repository read-only at /src. The run script comes from there, so changing it
# needs no image rebuild.
ENTRYPOINT ["bash", "/src/tools/setup-videos/docker/run.sh"]
