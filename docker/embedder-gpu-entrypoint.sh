#!/bin/sh
set -eu

PRESET_DIR="/etc/llama"
TEMPLATE="${PRESET_DIR}/embedder-gpu.models.ini"
OUT_PRESET="/tmp/embedder-gpu.models.ini"

if [ -n "${BRAIN_GPU_MODELS_PRESET:-}" ]; then
  PRESET_PATH="${PRESET_DIR}/${BRAIN_GPU_MODELS_PRESET}"
else
  MODEL_LOWER="$(printf '%s' "${BRAIN_EMBED_MODEL:-qwen3}" | tr '[:upper:]' '[:lower:]')"
  case "$MODEL_LOWER" in
    *nomic*)
      awk '
        /^\[.*\]$/ { section = $0 }
        section == "[Qwen/Qwen3-Embedding-0.6B]" && /^load-on-startup[[:space:]]*=/ {
          print "load-on-startup = false"
          next
        }
        section == "[nomic-ai/nomic-embed-text-v1.5]" && /^load-on-startup[[:space:]]*=/ {
          print "load-on-startup = true"
          next
        }
        { print }
      ' "$TEMPLATE" > "$OUT_PRESET"
      PRESET_PATH="$OUT_PRESET"
      ;;
    *)
      PRESET_PATH="$TEMPLATE"
      ;;
  esac
fi

exec /app/llama-server \
  --host 0.0.0.0 \
  --port 7997 \
  --models-preset "$PRESET_PATH" \
  --models-max 4 \
  "$@"
