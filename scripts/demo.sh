#!/usr/bin/env bash
#
# End-to-end validation of every scenario from the assignment:
#   1. Basic job completes successfully
#   2. Failed job retries with backoff and moves to DLQ
#   3. Multiple workers process jobs without overlap
#   4. Invalid commands fail gracefully
#   5. Job data survives restart
#
# Runs against an isolated QUEUECTL_HOME so your real queue is untouched.
# Exits non-zero if any assertion fails.

set -euo pipefail
cd "$(dirname "$0")/.."

export QUEUECTL_HOME="$(mktemp -d)/queuectl-demo"
QUEUECTL="npx tsx src/cli/index.ts"
if [ -f dist/cli/index.js ]; then
  QUEUECTL="node dist/cli/index.js"
fi

PASS=0
step()   { printf '\n\033[1m▶ %s\033[0m\n' "$1"; }
assert() { # assert <description> <command...>
  local description="$1"; shift
  if "$@" > /dev/null 2>&1; then
    printf '  \033[32m✔\033[0m %s\n' "$description"
    PASS=$((PASS + 1))
  else
    printf '  \033[31m✖ FAILED:\033[0m %s\n' "$description"
    exit 1
  fi
}
json_field() { node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{$1})"; }
state_of() { $QUEUECTL list --json | json_field "const j=JSON.parse(d).find(j=>j.id==='$1');console.log(j?j.state:'missing')"; }
attempt_count() { $QUEUECTL logs "$1" --json | json_field "console.log(JSON.parse(d).length)"; }
wait_for_state() { # wait_for_state <job-id> <state> <timeout-seconds>
  local deadline=$((SECONDS + $3))
  while [ "$(state_of "$1")" != "$2" ]; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "  timed out waiting for $1 to become $2 (currently: $(state_of "$1"))"; exit 1
    fi
    sleep 1
  done
}

cleanup() { $QUEUECTL worker stop --timeout 10 > /dev/null 2>&1 || true; }
trap cleanup EXIT

step "Setup: fast backoff (base 1 → 1s delays) so the demo runs quickly"
$QUEUECTL config set backoff-base 1
$QUEUECTL config list

step "Scenario 4: invalid input fails gracefully"
$QUEUECTL enqueue '{"id":"ok-1","command":"echo hello from queuectl"}'
assert "duplicate job id is rejected" bash -c "! $QUEUECTL enqueue '{\"id\":\"ok-1\",\"command\":\"echo dup\"}'"
assert "malformed JSON is rejected"   bash -c "! $QUEUECTL enqueue 'not json'"
assert "unknown config key is rejected" bash -c "! $QUEUECTL config set max-retry 5"

step "Scenarios 1 & 3: three workers process jobs in parallel"
$QUEUECTL enqueue '{"id":"ok-2","command":"sleep 1 && echo done"}'
$QUEUECTL enqueue '{"id":"ok-3","command":"sleep 1 && echo done"}'
$QUEUECTL enqueue '{"id":"doomed","command":"no-such-command-xyz","max_retries":2}'
$QUEUECTL worker start --count 3
wait_for_state ok-1 completed 20
wait_for_state ok-2 completed 20
wait_for_state ok-3 completed 20
assert "basic jobs completed successfully" true
runs_1=$(attempt_count ok-1); runs_2=$(attempt_count ok-2); runs_3=$(attempt_count ok-3)
assert "no duplicate processing: each job ran exactly once" \
  bash -c "[ $runs_1 -eq 1 ] && [ $runs_2 -eq 1 ] && [ $runs_3 -eq 1 ]"

step "Scenario 2: failing job retries with backoff, then lands in the DLQ"
wait_for_state doomed dead 40
assert "job is visible in dlq list" bash -c "$QUEUECTL dlq list | grep -q doomed"
assert "execution history shows 3 attempts (1 initial + 2 retries)" \
  bash -c "[ \"$(attempt_count doomed)\" -eq 3 ]"

step "Graceful shutdown: workers finish their current job before exiting"
$QUEUECTL worker stop

step "DLQ retry re-queues the dead job"
$QUEUECTL dlq retry doomed
assert "doomed is pending again" bash -c "[ \"$(state_of doomed)\" = 'pending' ]"

step "Scenario 5: 'restart' the system — new worker processes, same data"
$QUEUECTL worker start --count 1
wait_for_state doomed dead 40
assert "job completed before restart is still completed" bash -c "[ \"$(state_of ok-1)\" = 'completed' ]"
assert "requeued DLQ job was picked up and processed after restart" \
  bash -c "[ \"$(attempt_count doomed)\" -eq 6 ]"
$QUEUECTL worker stop

step "Final state"
$QUEUECTL status
$QUEUECTL dlq list

printf '\n\033[32m✔ All scenarios passed (%d assertions)\033[0m\n' "$PASS"
echo "Demo state was kept in: $QUEUECTL_HOME"
