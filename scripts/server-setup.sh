#!/usr/bin/env bash
# 리눅스 서버(Ubuntu)에서 돌아요. deploy.sh 가 서버로 보내서 실행해요. 여러 번 돌려도 괜찮아요.
# 하는 일: 한국 시간대, cron·rsync 설치, Node.js 22(nodejs.org 공식 파일, 체크섬 확인), 메모리가 작으면 스왑 2GB
set -euo pipefail

SUDO=""
if [[ $(id -u) -ne 0 ]]; then SUDO="sudo"; fi
NODE_MAJOR=22

# 1. 한국 시간대 (crontab 예약 시각이 서버 시간 기준이라서요)
tz_changed=""
if [[ "$(timedatectl show -p Timezone --value 2>/dev/null || true)" != "Asia/Seoul" ]]; then
  $SUDO timedatectl set-timezone Asia/Seoul
  tz_changed=1
  echo "  시간대를 Asia/Seoul 로 바꿨어요"
fi

# 2. 필요한 프로그램
need=()
command -v crontab >/dev/null 2>&1 || need+=(cron)
command -v rsync >/dev/null 2>&1 || need+=(rsync)
command -v curl >/dev/null 2>&1 || need+=(curl)
command -v xz >/dev/null 2>&1 || need+=(xz-utils)
if ((${#need[@]} > 0)); then
  echo "  설치: ${need[*]}"
  # 서버를 막 켰을 땐 자동 업데이트가 apt 를 잡고 있을 수 있어서 최대 3분 기다려요.
  $SUDO apt-get -o DPkg::Lock::Timeout=180 update -qq
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=180 install -y -qq "${need[@]}" >/dev/null
fi
$SUDO systemctl enable --now cron >/dev/null 2>&1 || true
if [[ -n "$tz_changed" ]]; then $SUDO systemctl restart cron || true; fi

# 3. Node.js 22 이상
if ! node -v 2>/dev/null | grep -qE '^v(2[2-9]|[3-9][0-9])\.'; then
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) echo "  지원하지 않는 CPU 예요: $(uname -m)"; exit 1 ;;
  esac
  base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  tmp="$(mktemp -d)"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  file="$(grep -m1 -oE "node-v[0-9.]+-linux-${arch}\.tar\.xz" "$tmp/SHASUMS256.txt" || true)"
  [[ -n "$file" ]] || { echo "  Node 내려받을 파일을 찾지 못했어요"; exit 1; }
  curl -fsSL "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep " ${file}\$" SHASUMS256.txt | sha256sum -c --quiet -)
  $SUDO tar -xJf "$tmp/$file" -C /usr/local --strip-components=1 --no-same-owner \
    --exclude='*/CHANGELOG.md' --exclude='*/LICENSE' --exclude='*/README.md'
  rm -rf "$tmp"
  hash -r
  echo "  Node $(node -v) 를 설치했어요"
fi

# 4. 메모리가 2GB 보다 작으면 npm 설치 중에 모자랄 수 있어서 스왑 2GB
mem_mb=$(awk '/^MemTotal:/{print int($2 / 1024)}' /proc/meminfo)
if [[ "$mem_mb" -lt 2000 ]] && [[ -z "$(swapon --show --noheadings 2>/dev/null)" ]]; then
  $SUDO fallocate -l 2G /swapfile
  $SUDO chmod 600 /swapfile
  $SUDO mkswap /swapfile >/dev/null
  $SUDO swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | $SUDO tee -a /etc/fstab >/dev/null
  echo "  스왑 2GB 를 추가했어요 (메모리 ${mem_mb}MB)"
fi

echo "  서버 준비 끝: Node $(node -v), 시간대 $(timedatectl show -p Timezone --value 2>/dev/null)"
