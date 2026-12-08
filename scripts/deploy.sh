#!/usr/bin/env bash
# 이 Mac 의 봇을 리눅스 서버(오라클 무료 서버 등)로 올려요.
#   처음:   npm run deploy -- ubuntu@<서버 IP> <SSH 개인 키 파일>
#   그다음: npm run deploy                (.deploy.env 에 적어 둔 서버로)
#   키 바꿈: npm run deploy -- --env       (.env 를 서버에 다시 덮어써요)
# 하는 일: 서버 준비 → 코드·설정 복사 → .env(키)는 서버에 없을 때만 복사 → npm ci
# 자동 실행 예약은 하지 않아요. 예약은 따로: npm run server -- npm run schedule:install
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONF="$ROOT/.deploy.env"
APP_DIR="ai-trading-bot" # 서버 홈 폴더 아래

force_env=""
args=()
for a in "$@"; do
  if [[ "$a" == "--env" ]]; then force_env=1; else args+=("$a"); fi
done

if ((${#args[@]} >= 2)); then
  SERVER="${args[0]}"
  given_key="${args[1]/#\~/$HOME}"
  [[ -f "$given_key" ]] || { echo "SSH 키 파일이 없어요: $given_key"; exit 1; }
  # 키는 ~/.ssh 에 복사해서 써요 (다운로드 폴더의 원본은 그대로 둬요)
  SSH_KEY="$HOME/.ssh/ai-trading-bot-server.key"
  mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
  if [[ "$given_key" != "$SSH_KEY" ]]; then
    (umask 077 && cp "$given_key" "$SSH_KEY")
  fi
  chmod 600 "$SSH_KEY"
  printf 'SERVER=%q\nSSH_KEY=%q\n' "$SERVER" "$SSH_KEY" >"$CONF"
  echo "서버 정보를 .deploy.env 에, 키를 $SSH_KEY 에 저장했어요"
elif [[ -f "$CONF" ]]; then
  # shellcheck disable=SC1090
  source "$CONF"
else
  echo "사용법: npm run deploy -- ubuntu@<서버 IP> <SSH 개인 키 파일>"
  exit 1
fi

case "$SSH_KEY" in
  *[[:space:]]*) echo "키 파일 경로에 공백이 있으면 안 돼요: $SSH_KEY"; exit 1 ;;
esac
SSH_OPTS=(-i "$SSH_KEY" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -o BatchMode=yes)
remote() { ssh "${SSH_OPTS[@]}" "$SERVER" "$@"; }
# rsync -e 는 따옴표 이스케이프를 다 지원하지 않아서(맥 기본 openrsync), 공백 없는 경로만 써요.
RSYNC_SSH="ssh ${SSH_OPTS[*]}"

echo "1/5 서버 연결 확인 ($SERVER)"
remote true || {
  echo "서버에 접속하지 못했어요. IP 주소, 키 파일, 서버 상태(Running)를 확인해 주세요."
  exit 1
}

echo "2/5 서버 준비 (한국 시간대·Node 22·cron·스왑)"
remote 'bash -s' <"$ROOT/scripts/server-setup.sh"

echo "3/5 코드·설정 복사"
remote "mkdir -p $APP_DIR"
# 서버에만 있는 것(.env, 장부·상태 data/, 로그, 리포트, STOP, node_modules)은 지우지도 덮어쓰지도 않아요.
# 앞의 / 는 맨 위 폴더만 뜻해요. 없으면 코드 폴더 src/data/ 까지 빠져서 서버에서 봇이 안 켜져요.
rsync -a --delete \
  --exclude 'node_modules/' --exclude '.env' --exclude '/data/' --exclude '/logs/' --exclude '/reports/' \
  --exclude '/STOP' --exclude '.deploy.env' --exclude '.DS_Store' --exclude '/.git/' \
  -e "$RSYNC_SSH" "$ROOT/" "$SERVER:$APP_DIR/"

echo "4/5 키(.env)·기록(data)"
if [[ -z "$force_env" ]] && remote "test -f $APP_DIR/.env"; then
  echo "  서버에 .env 가 이미 있어서 그대로 둬요 (덮어쓰려면 npm run deploy -- --env)"
else
  # 처음부터 권한 600 으로 만들어요 (내용은 화면에 나오지 않아요)
  remote "umask 077 && cat > $APP_DIR/.env.tmp && chmod 600 $APP_DIR/.env.tmp && mv $APP_DIR/.env.tmp $APP_DIR/.env" <"$ROOT/.env"
  echo "  .env 를 서버로 복사했어요 (본인만 읽을 수 있게 권한 600)"
fi
if [[ -d "$ROOT/data" ]] && ! remote "test -d $APP_DIR/data"; then
  # 처음 한 번만: 이후엔 서버 장부가 기준이라 덮어쓰지 않아요. 토스 토큰은 서버가 새로 받아요.
  rsync -a --exclude 'toss-token.json' --exclude 'run.lock' -e "$RSYNC_SSH" "$ROOT/data/" "$SERVER:$APP_DIR/data/"
  echo "  data/ 를 처음 한 번 복사했어요"
fi

echo "5/5 패키지 설치 (npm ci)"
remote "cd $APP_DIR && npm ci --no-audit --no-fund --loglevel=error"

echo
echo "끝났어요. 서버에서 점검: npm run server -- npm run check"
