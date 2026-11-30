#!/usr/bin/env bash
#
# Manage the disposable Dovecot 2.3 test server used by the integration tests.
#
# The Docker daemon may be remote, so the build context is uploaded by
# `docker build`; no host bind mounts are used. `up` also generates the
# disposable ed25519 key pair used by the doveadm integration tests.
#
# Usage: scripts/dovecot-test-server.sh up|down|status|logs
#
# Environment overrides:
#   DOVECOT_TEST_CONTEXT   Docker context (default: default, i.e. the current context)
#   DOVECOT_TEST_BIND      Host address to publish on (default: 127.0.0.1)
#   DOVECOT_TEST_PORT      IMAP host port (default: 31143)
#   DOVECOT_TEST_SSH_PORT  SSH host port (default: 31022)
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "${SCRIPT_DIR}/.." && pwd)

DOVECOT_TEST_CONTEXT=${DOVECOT_TEST_CONTEXT:-default}
DOVECOT_TEST_BIND=${DOVECOT_TEST_BIND:-127.0.0.1}
DOVECOT_TEST_PORT=${DOVECOT_TEST_PORT:-31143}
DOVECOT_TEST_SSH_PORT=${DOVECOT_TEST_SSH_PORT:-31022}

CONTAINER=email-mcp-test-dovecot
IMAGE=email-mcp-test-dovecot:latest
BUILD_CONTEXT="${REPO_ROOT}/test/dovecot"
KEY_DIR="${BUILD_CONTEXT}/.keys"
KEY_FILE="${KEY_DIR}/id_ed25519"
PUB_KEY_FILE="${KEY_DIR}/id_ed25519.pub"

docker_remote() {
  docker --context "${DOVECOT_TEST_CONTEXT}" "$@"
}

usage() {
  cat <<'EOF'
Usage: scripts/dovecot-test-server.sh up|down|status|logs

  up      Generate the test SSH key if needed, build the image on the remote
          Docker host and (re)start the container.
  down    Stop and remove the container. The image is left in place.
  status  Print container state and probe the published IMAP and SSH ports.
  logs    Print the last 200 lines of container logs.

Environment:
  DOVECOT_TEST_CONTEXT   Docker context (default: default, i.e. the current context)
  DOVECOT_TEST_BIND      Host address to publish on (default: 127.0.0.1)
  DOVECOT_TEST_PORT      IMAP host port (default: 31143)
  DOVECOT_TEST_SSH_PORT  SSH host port (default: 31022)
EOF
}

container_running() {
  docker_remote container inspect --format '{{.State.Running}}' "${CONTAINER}" 2>/dev/null |
    grep -qx 'true'
}

ensure_test_key() {
  mkdir -p "${KEY_DIR}"
  chmod 0700 "${KEY_DIR}"

  if [ ! -f "${KEY_FILE}" ]; then
    echo "Generating disposable ed25519 test key at ${KEY_FILE}..."
    ssh-keygen -q -t ed25519 -N '' -C 'email-mcp-dovecot-test' -f "${KEY_FILE}"
  fi

  if [ ! -f "${PUB_KEY_FILE}" ]; then
    echo "Recreating missing public key ${PUB_KEY_FILE}..."
    ssh-keygen -y -f "${KEY_FILE}" >"${PUB_KEY_FILE}"
  fi

  chmod 0600 "${KEY_FILE}"
  chmod 0644 "${PUB_KEY_FILE}"
}

up() {
  ensure_test_key

  # The Docker build context is test/dovecot; copy the canonical wrapper in so
  # the image can test the optional hardening path. Generated, gitignored.
  install -m 0755 "${REPO_ROOT}/scripts/email-mcp-doveadm-wrapper.sh" \
    "${BUILD_CONTEXT}/email-mcp-doveadm-wrapper.sh"

  echo "Building ${IMAGE} on Docker context '${DOVECOT_TEST_CONTEXT}'..."
  docker_remote build -t "${IMAGE}" "${BUILD_CONTEXT}"

  if docker_remote container inspect "${CONTAINER}" >/dev/null 2>&1; then
    echo "Replacing existing container ${CONTAINER}..."
    docker_remote rm -f "${CONTAINER}" >/dev/null
  fi

  echo "Starting ${CONTAINER}:"
  echo "  ${DOVECOT_TEST_BIND}:${DOVECOT_TEST_PORT} -> 143/tcp (IMAP)"
  echo "  ${DOVECOT_TEST_BIND}:${DOVECOT_TEST_SSH_PORT} -> 22/tcp (SSH)"
  docker_remote run -d \
    --name "${CONTAINER}" \
    --hostname mail-test01.test.local \
    --restart no \
    -p "${DOVECOT_TEST_BIND}:${DOVECOT_TEST_PORT}:143" \
    -p "${DOVECOT_TEST_BIND}:${DOVECOT_TEST_SSH_PORT}:22" \
    "${IMAGE}" >/dev/null

  # Give Dovecot and sshd a moment to bind before probing.
  for _ in $(seq 1 30); do
    if nc -z "${DOVECOT_TEST_BIND}" "${DOVECOT_TEST_PORT}" 2>/dev/null &&
      nc -z "${DOVECOT_TEST_BIND}" "${DOVECOT_TEST_SSH_PORT}" 2>/dev/null; then
      break
    fi
    sleep 1
  done

  status
}

down() {
  if docker_remote container inspect "${CONTAINER}" >/dev/null 2>&1; then
    echo "Stopping and removing ${CONTAINER}..."
    docker_remote rm -f "${CONTAINER}" >/dev/null
    echo "Container removed. Image ${IMAGE} was left in place."
  else
    echo "Container ${CONTAINER} does not exist; nothing to remove."
  fi
}

status() {
  if container_running; then
    echo "container: running (${CONTAINER})"
    docker_remote port "${CONTAINER}" 143/tcp
    docker_remote port "${CONTAINER}" 22/tcp
  else
    echo "container: not running (${CONTAINER})"
  fi

  if nc -z "${DOVECOT_TEST_BIND}" "${DOVECOT_TEST_PORT}" 2>/dev/null; then
    echo "imap: reachable at ${DOVECOT_TEST_BIND}:${DOVECOT_TEST_PORT}"
  else
    echo "imap: NOT reachable at ${DOVECOT_TEST_BIND}:${DOVECOT_TEST_PORT}"
    return 1
  fi

  if nc -z "${DOVECOT_TEST_BIND}" "${DOVECOT_TEST_SSH_PORT}" 2>/dev/null; then
    echo "ssh: reachable at ${DOVECOT_TEST_BIND}:${DOVECOT_TEST_SSH_PORT}"
  else
    echo "ssh: NOT reachable at ${DOVECOT_TEST_BIND}:${DOVECOT_TEST_SSH_PORT}"
    return 1
  fi
}

logs() {
  docker_remote logs --tail 200 "${CONTAINER}"
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  status) status ;;
  logs) logs ;;
  -h | --help | help | "") usage ;;
  *)
    echo "Unknown command: ${1}" >&2
    usage >&2
    exit 2
    ;;
esac
