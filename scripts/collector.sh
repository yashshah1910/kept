#!/usr/bin/env bash
# Start, stop or check the background collector (samples every 5 minutes).
#   scripts/collector.sh start | stop | status
# The collector keeps the Mac from idle-sleeping while it runs (caffeinate -i).
# Closing the lid still sleeps the Mac and pauses collection.
set -euo pipefail
cd "$(dirname "$0")/.."
PIDFILE=data/collector.pid
mkdir -p data
running() { [[ -f $PIDFILE ]] && kill -0 "$(cat $PIDFILE)" 2>/dev/null; }
case "${1:-status}" in
  start)
    if running; then echo "already running (pid $(cat $PIDFILE))"; exit 0; fi
    nohup node --no-warnings=ExperimentalWarning --import tsx src/collector/run.ts --loop >> data/collector.out 2>&1 &
    echo $! > $PIDFILE
    command -v caffeinate >/dev/null && nohup caffeinate -i -w "$(cat $PIDFILE)" >/dev/null 2>&1 &
    echo "collector started (pid $(cat $PIDFILE)); log: data/collector.log"
    ;;
  stop)
    if running; then kill "$(cat $PIDFILE)"; rm -f $PIDFILE; echo stopped; else echo "not running"; fi
    ;;
  status)
    if running; then echo "running (pid $(cat $PIDFILE))"; else echo "NOT running"; fi
    [[ -f data/heartbeat.json ]] && cat data/heartbeat.json && echo
    [[ -f data/kept.sqlite ]] && sqlite3 data/kept.sqlite "select count(*)||' runs, '||sum(ok)||' clean, first '||min(started_at)||', last '||max(started_at) from runs;"
    ;;
  *) echo "usage: $0 start|stop|status"; exit 1 ;;
esac
