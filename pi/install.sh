#!/usr/bin/env bash
# Installation idempotente du profil de contexte Pi sur une machine.
set -euo pipefail

LIBRARY="${AKM_LIBRARY_DIR:-$HOME/.local/share/akm/library}"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"

mkdir -p "$AGENT_DIR/extensions"
ln -sfn "$LIBRARY/pi/context-profile.ts" "$AGENT_DIR/extensions/context-profile.ts"
rm -f "$AGENT_DIR/extensions/llama-minimal-context.ts"

python3 - "$AGENT_DIR/settings.json" "$LIBRARY/pi/settings-fragment.json" <<'PY'
import json
import os
import sys

settings_path, fragment_path = sys.argv[1], sys.argv[2]
settings = {}
if os.path.exists(settings_path):
    with open(settings_path, encoding="utf-8") as handle:
        settings = json.load(handle)
with open(fragment_path, encoding="utf-8") as handle:
    fragment = json.load(handle)

settings["contextProfile"] = fragment["contextProfile"]
compaction = settings.setdefault("compaction", {})
overrides = compaction.setdefault("modelOverrides", {})
overrides.update(fragment["compaction"]["modelOverrides"])

with open(settings_path, "w", encoding="utf-8") as handle:
    json.dump(settings, handle, indent=2, ensure_ascii=False)
    handle.write("\n")
PY

python3 - "$AGENT_DIR/models.json" <<'PY'
import json
import os
import sys

models_path = sys.argv[1]
expected_id = "Qwen4-35B-A3B-GGUF-UD-Q4_K_XL"
if not os.path.exists(models_path):
    print(f"attention: {models_path} absent")
    sys.exit(0)
with open(models_path, encoding="utf-8") as handle:
    models = json.load(handle)
lemonade = models.get("providers", {}).get("lemonade", {})
matches = [m for m in lemonade.get("models", []) if m.get("id") == expected_id]
if not matches:
    print(f"attention: modele {expected_id} absent de {models_path}")
elif matches[0].get("contextWindow") != 65536 or matches[0].get("maxTokens") != 32768:
    print(f"attention: fenetre ou maxTokens de {expected_id} differents du design")
PY

node --test "$LIBRARY/pi/context-profile.test.mjs"
