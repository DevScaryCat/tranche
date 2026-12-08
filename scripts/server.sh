#!/usr/bin/env bash
# 서버에 있는 봇에 명령을 보내요. 예:
#   npm run server -- npm run status
#   npm run server -- npm run check
#   npm run server -- tail -n 50 logs/bot.log
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONF="$ROOT/.deploy.env"
[[ -f "$CONF" ]] || { echo "먼저 npm run deploy -- ubuntu@<서버 IP> <SSH 개인 키 파일> 을 해 주세요"; exit 1; }
# shellcheck disable=SC1090
source "$CONF"

(($# > 0)) || set -- npm run status
opts=(-i "$SSH_KEY" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15)
if [[ -t 0 && -t 1 ]]; then opts+=(-t); fi # 터미널에서 직접 칠 때만 (맥 기본 bash 3.2 는 빈 배열을 못 써요)
exec ssh "${opts[@]}" "$SERVER" "cd ai-trading-bot && $(printf '%q ' "$@")"
