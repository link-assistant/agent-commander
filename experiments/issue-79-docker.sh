#!/usr/bin/env bash
# Verify Docker isolation against a local daemon with either CLI implementation.
# Usage examples: bash experiments/issue-79-docker.sh js
#                 bash experiments/issue-79-docker.sh rust
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-js}" in
  js)
    start=(node js/bin/start-agent.mjs)
    stop=(node js/bin/stop-agent.mjs)
    ;;
  rust)
    start=(rust/target/debug/start-agent)
    stop=(rust/target/debug/stop-agent)
    ;;
  *) exit 2 ;;
esac
docker_image=${AC_DOCKER_TEST_IMAGE:-bash:5}
work=$(mktemp -d)
container="ac-issue-79-$$"
cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
assert_removed() {
  for _ in {1..20}; do
    if ! docker inspect "$container" >/dev/null 2>&1; then
      return
    fi
    sleep 0.1
  done
  printf 'Docker did not remove %s\n' "$container" >&2
  return 1
}
cat > "$work/claude" <<'TOOL'
#!/usr/bin/env bash
case "${AC_PROBE:-}" in
  prompt) printf 'received='; cat ;;
  wait) sleep 8 ;;
  timeout) trap '' TERM; printf 'deadline-started\n'; sleep 8 ;;
  *) exit 5 ;;
esac
TOOL
chmod 700 "$work/claude"
printf 'file prompt\n' > "$work/input"
common=(
  --tool claude --tool-executable "$work/claude" --working-directory "$work"
  --isolated docker --container-name "$container" --docker-image "$docker_image"
  --docker-network none
  --docker-arg=--label --docker-arg='org.link-assistant.test=issue 79'
)
expected='none 67108864 500000000 issue 79'
resources=(--docker-memory 64m --docker-cpus 0.5)
inspect='{{.HostConfig.NetworkMode}} {{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{index .Config.Labels "org.link-assistant.test"}}'
if [[ ${AC_DOCKER_TEST_CGROUPS:-available} == unavailable ]]; then
  # A nested daemon with threaded cgroups may store limits but fail to start
  # a task with domain controllers. Verify stored limits before running it.
  dry_run=$("${start[@]}" "${common[@]}" "${resources[@]}" --prompt hi --dry-run --docker-keep-container)
  docker_command=$(sed -n 's/^docker run /docker create /p' <<< "$dry_run")
  [[ -n $docker_command ]]
  bash -c "$docker_command"
  [[ $(docker inspect --format "$inspect" "$container") == "$expected" ]]
  docker rm "$container"
  expected='none 0 0 issue 79'
else
  common+=("${resources[@]}")
fi
output=$("${start[@]}" "${common[@]}" --tool-env AC_PROBE=prompt --prompt-file "$work/input" </dev/null)
[[ $output == *'received=file prompt'* ]]
assert_removed

"${start[@]}" "${common[@]}" --tool-env AC_PROBE=wait --prompt hi --detached --docker-keep-container </dev/null
[[ $(docker inspect --format "$inspect" "$container") == "$expected" ]]
"${stop[@]}" --isolation docker --container-name "$container"
[[ $(docker inspect --format '{{.State.Running}}' "$container") == false ]]
docker rm "$container"

exit_code=0
"${start[@]}" "${common[@]}" --tool-env AC_PROBE=timeout --prompt hi --timeout-ms 1800 --close-timeout-ms 200 </dev/null > "$work/deadline.out" 2>&1 || exit_code=$?
cat "$work/deadline.out"
[[ $exit_code == 124 ]]
grep -q 'deadline-started' "$work/deadline.out"
grep -q 'exceeded its run deadline' "$work/deadline.out"
assert_removed
printf '%s Docker launch, resources, cleanup and deadline passed\n' "${1:-js}"
