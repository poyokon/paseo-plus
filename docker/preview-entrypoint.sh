#!/bin/sh
set -eu

HOME_DIR="${HOME:-/home/paseo}"
PASEO_DIR="${PASEO_HOME:-${HOME_DIR}/.paseo}"
SETTINGS_DIR="${PASEO_DIR}/plugin-settings/paseo-plus"
DATA_DIR="${PASEO_PLUS_DATA_DIR:-${HOME_DIR}/.paseo-plus}"

mkdir -p "$PASEO_DIR" "$SETTINGS_DIR" "$DATA_DIR"

HOME_DIR="$HOME_DIR" PASEO_DIR="$PASEO_DIR" SETTINGS_DIR="$SETTINGS_DIR" DATA_DIR="$DATA_DIR" node <<'EOF'
const fs = require("node:fs");
const path = require("node:path");

const paseoDir = process.env.PASEO_DIR;
const settingsDir = process.env.SETTINGS_DIR;
const dataDir = process.env.DATA_DIR;

const configPath = path.join(paseoDir, "config.json");
if (!fs.existsSync(configPath)) {
  fs.writeFileSync(
    configPath,
    `${JSON.stringify({
      version: 1,
      daemon: {
        relay: {
          enabled: false,
        },
      },
      features: {
        dictation: {
          enabled: false,
        },
        voiceMode: {
          enabled: false,
        },
      },
      pluginsEnabled: true,
      plugins: {
        "paseo-plus": {
          source: "directory",
          path: "/workspace",
          enabled: true,
        },
      },
    }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}

const serverIdPath = path.join(paseoDir, "server-id");
if (!fs.existsSync(serverIdPath)) {
  fs.writeFileSync(serverIdPath, "srv_paseopreview\n", { encoding: "utf8", mode: 0o600 });
}

const targets = [
  { backend: "antigravity-cli", model: "demo-pro-alpha", effort: "low", enabled: true, sessionProvider: "" },
  { backend: "antigravity-cli", model: "demo-fast-beta", effort: "low", enabled: true, sessionProvider: "" },
  { backend: "antigravity-cli", model: "demo-opus-gamma", effort: "low", enabled: true, sessionProvider: "" },
  { backend: "antigravity-cli", model: "demo-sonnet-delta", effort: "low", enabled: true, sessionProvider: "" },
  { backend: "codex-cli", model: "demo-codex-epsilon", effort: "low", enabled: true, sessionProvider: "" },
  { backend: "codex-cli", model: "demo-codex-zeta", effort: "low", enabled: true, sessionProvider: "" },
];

const settingsPath = path.join(settingsDir, "session-fingerprint.json");
if (!fs.existsSync(settingsPath)) {
  fs.writeFileSync(
    settingsPath,
    `${JSON.stringify({
      version: 1,
      values: {
        enabled: false,
        intervalMinutes: 30,
        baselineRounds: 5,
        confirmRounds: 2,
        pillMode: "drift",
        targets,
      },
    }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}

const probesPath = path.join(dataDir, "fingerprint-probes.json");
if (!fs.existsSync(probesPath)) {
  const blockSizes = [355, 16, 16, 16, 16, 10];
  const makeSample = (targetIndex, roundIndex) => {
    const out = [];
    let state = ((targetIndex + 1) * 1009 + (roundIndex + 1) * 97) >>> 0;
    const next = () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 0xffffffff;
    };
    for (let b = 0; b < blockSizes.length; b++) {
      const size = blockSizes[b];
      const raw = [];
      let sumSq = 0;
      for (let i = 0; i < size; i++) {
        const base = 0.4 + (((targetIndex + 1) * 37 + b * 13 + i * 7) % 100) / 100;
        const val = base + next() * 0.08;
        raw.push(val);
        sumSq += val * val;
      }
      const scale = Math.sqrt(sumSq);
      for (const val of raw) out.push(val / scale);
    }
    return out;
  };

  const now = Date.now();
  const stepMs = 30 * 60 * 1000;
  const patterns = [
    Array.from({ length: 48 }, (_, i) => (i === 5 ? "e" : i === 18 ? "w" : "n")),
    Array.from({ length: 48 }, (_, i) => (i === 0 ? "d" : i === 1 ? "w" : "n")),
    Array.from({ length: 48 }, () => "n"),
    Array.from({ length: 36 }, (_, i) => (i === 12 ? "e" : "n")),
    Array.from({ length: 48 }, (_, i) => (i % 15 === 4 ? "w" : "n")),
    Array.from({ length: 18 }, (_, i) => (i === 0 ? "e" : "n")),
  ];

  const entries = {};
  targets.forEach((target, idx) => {
    const key = JSON.stringify([target.backend, target.model, target.effort]);
    const samples = Array.from({ length: 5 }, (_, r) => makeSample(idx, r));
    const history = patterns[idx].map((code, i) => {
      const at = now - i * stepMs;
      if (code === "n") {
        return { status: "normal", at, distance: Number((0.18 + (i % 7) * 0.04).toFixed(4)), closestTarget: null, error: null };
      }
      if (code === "w") {
        return {
          status: "warn",
          at,
          distance: 0.89,
          closestTarget: { target: { backend: "antigravity-cli", model: "demo-fast-beta", effort: "low" }, distance: 0.78 },
          error: null,
        };
      }
      if (code === "d") {
        return {
          status: "drift",
          at,
          distance: 1.34,
          closestTarget: { target: { backend: "antigravity-cli", model: "demo-sonnet-delta", effort: "low" }, distance: 0.51 },
          error: null,
        };
      }
      return { status: "error", at, distance: null, closestTarget: null, error: i % 2 === 0 ? "backend" : "insufficient" };
    });
    entries[key] = { samples, history };
  });

  fs.writeFileSync(probesPath, `${JSON.stringify({ entries })}\n`, { encoding: "utf8", mode: 0o600 });
}
EOF

if [ "$(id -u)" = "0" ]; then
  chown -R paseo:paseo "$PASEO_DIR" "$DATA_DIR"
fi

if [ "$#" -eq 0 ]; then
  (
    (
      set +e
    run_paseo() {
      if [ "$(id -u)" = "0" ] && command -v gosu >/dev/null 2>&1; then
        HOME="$HOME_DIR" gosu paseo paseo --home "$PASEO_DIR" "$@"
      else
        HOME="$HOME_DIR" paseo --home "$PASEO_DIR" "$@"
      fi
    }
    if node -e '
      const deadline = Date.now() + 30000;
      (async () => {
        while (Date.now() < deadline) {
          try {
            const res = await fetch("http://127.0.0.1:6767/api/health", { signal: AbortSignal.timeout(2000) });
            if (res.status === 200) process.exit(0);
          } catch {}
          await new Promise((r) => setTimeout(r, 1000));
        }
        process.exit(1);
      })();
    ' >/dev/null 2>&1; then
      attempt=0
      while [ "$attempt" -lt 10 ]; do
        projects="$(run_paseo project ls --json 2>/dev/null | tr -d "[:space:]" || true)"
        if [ "$projects" = "[]" ]; then
          if run_paseo project create /workspace >/dev/null 2>&1; then
            echo "[preview] registered default project /workspace" >&2
          fi
          break
        fi
        case "$projects" in
          \[*\]) break ;;
        esac
        attempt=$((attempt + 1))
        sleep 1
      done
    fi
    exit 0
    ) </dev/null &
  )
fi

exec /usr/local/bin/paseo-docker-entrypoint "$@"
