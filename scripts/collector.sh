#!/usr/bin/env bash
# Start, stop or check Kept's two background processes:
#   collector  samples CoinGecko every 5 minutes            (log: data/collector.log)
#   agent      investigates, notifies and settles after it  (log: data/agent.log, notices: data/notices.log)
#   scripts/collector.sh start | stop | status | restart
# Both keep the Mac from idle-sleeping while they run (caffeinate -i).
# Closing the lid still sleeps the Mac and pauses them; run on an always-on machine for real use.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p data
NODE=(node --no-warnings=ExperimentalWarning --import tsx)
pidfile() { echo "data/$1.pid"; }
running() { local f; f=$(pidfile "$1"); [[ -f $f ]] && kill -0 "$(cat "$f")" 2>/dev/null; }
start_one() { # name script
  local f; f=$(pidfile "$1")
  if running "$1"; then echo "$1 already running (pid $(cat "$f"))"; return; fi
  nohup "${NODE[@]}" "$2" --loop >> "data/$1.out" 2>&1 &
  echo $! > "$f"
  if command -v caffeinate >/dev/null; then nohup caffeinate -i -w "$(cat "$f")" >/dev/null 2>&1 & fi
  echo "$1 started (pid $(cat "$f"))"
}
stop_one() {
  local f; f=$(pidfile "$1")
  if running "$1"; then kill "$(cat "$f")"; rm -f "$f"; echo "$1 stopped"; else echo "$1 not running"; fi
}
case "${1:-status}" in
  start)
    start_one collector src/collector/run.ts
    start_one agent src/agent/loop.ts
    ;;
  stop) stop_one agent; stop_one collector ;;
  restart) "$0" stop; "$0" start ;;
  status)
    for p in collector agent; do
      if running $p; then echo "$p running (pid $(cat "$(pidfile $p)"))"; else echo "$p NOT running"; fi
    done
    [[ -f data/heartbeat.json ]] && cat data/heartbeat.json && echo
    [[ -f data/kept.sqlite ]] && sqlite3 data/kept.sqlite "select count(*)||' runs, '||sum(ok)||' clean, first '||min(started_at)||', last '||max(started_at) from runs;"
    [[ -f data/agent.log ]] && tail -3 data/agent.log
    ;;
  *) echo "usage: $0 start|stop|status|restart"; exit 1 ;;
esac
