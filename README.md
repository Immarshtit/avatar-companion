# avatar-companion

A side-panel avatar companion plugin for **Google Antigravity** (MCP App over `stdio` + lifecycle hooks).  
Google Antigravity 사이드 패널에 실시간 AI 활동, 5종 상태 모션·프리셋, AI CLI 사용량을 표시하는 아바타 컴패니언 플러그인입니다.

> Ships with code and the generic `assets/logo.png` icon only — bring your own character art, GIFs, MP4s, or WebP loops!

## Features / 주요 기능

- **5 Live Lifecycle States**: `idle`, `working`, `waiting` (`ask_question` / background task), `celebrate`, and `waking` (after idle timeout; default 5 min via `AVATAR_WAKE_DELAY_MS`).
- **Static-Thumbnail Presets**: Save, switch, overwrite, and delete character presets with validated static thumbnails (`PNG`/`JPEG`/`WebP` ≤ 256 KiB) and chunked uploads.
- **MP4 / GIF → WebP Converter (Optional FFmpeg)**: Converts local animations to square looping WebP files with `cover` / `contain` / `stretch` aspect modes and `light` / `standard` / `high` size tiers, while archiving originals in `source_mp4/`.
- **Dynamic Multi-CLI AI Usage Strip**: Polls locally installed `agy`, `codex`, `claude`, and `omp` (`opencode-go`) CLIs for quota percentages and reset countdowns (hover popover + expandable detail drawer). Add, hide, delete, or reorder up to 12 sources inline (`usage-config.json` via `사용량 관리`), including extra Codex profile folders auto-detected from `~/.codex-*` names with isolated `CODEX_HOME`.
- **Zero Broken Images Out of the Box**: Falls back to `assets/logo.png` automatically when `assets/avatar-base.png` is absent.

## States & Hook Triggers / 상태 및 훅 트리거

| State | Hook Trigger | Fallback Behavior |
|---|---|---|
| `idle` | `SessionStart`, `Stop` (cancel/error), after `celebrate` / `waking` | Gentle breathing CSS animation |
| `working` | `PreInvocation`, `PostToolUse` | Focused tilt animation + dashed ring |
| `waiting` | `PreToolUse` (`ask_question`), `Stop` (`fullyIdle: false`) | Sway animation + gold ring |
| `celebrate` | `Stop` (`fullyIdle: true`, `NO_TOOL_CALL`, 5.5 s) | Bounce animation + sparkles |
| `waking` | Idle longer than `AVATAR_WAKE_DELAY_MS` (default `300000` ms) | Stretch animation; click/key/focus dismisses or plays |

## Motion & Preset Layout / 모션·프리셋 폴더 구조

```text
assets/
├── logo.png                # Included fallback portrait & plugin icon
├── avatar-base.png         # Optional custom static base portrait
└── motions/
    ├── NOW/                # Active slot files (idle, working, waiting, celebrate, waking)
    │   └── source_mp4/     # Archived MP4/GIF originals created on conversion
    └── <preset-name>/      # Saved presets (preset.json, preview.*, motion files)
```

Supported formats (priority order): `.mp4`, `.webp`, `.webm`, `.gif`, `.png`, `.jpg`, `.jpeg`.  
Keep combined active motions under **~5.6 MiB** so the embedded MCP App HTML stays under the 9 MiB safety cap (10 MiB host limit).

## Install / 설치

Requires **Node.js 20+** and Google Antigravity. `ffmpeg` is optional (needed only for MP4/GIF → WebP conversion).

### macOS / Linux
```bash
git clone https://github.com/Immarshtit/avatar-companion ~/.gemini/config/plugins/avatar-companion
cd ~/.gemini/config/plugins/avatar-companion/server
npm ci
npm run build
# Optional: brew install ffmpeg   (or apt/dnf install ffmpeg)
agy plugin validate ~/.gemini/config/plugins/avatar-companion --strict
```

### Windows (PowerShell)
```powershell
git clone https://github.com/Immarshtit/avatar-companion "$env:USERPROFILE\.gemini\config\plugins\avatar-companion"
cd "$env:USERPROFILE\.gemini\config\plugins\avatar-companion\server"
npm ci
npm run build
# Optional: winget install Gyan.FFmpeg
agy plugin validate "$env:USERPROFILE\.gemini\config\plugins\avatar-companion" --strict
```

Restart or reload Antigravity, then open the **`아바타`** panel from the side-panel **`+`** menu.

## Environment Variables / 환경 변수

| Variable | Default | Purpose |
|---|---|---|
| `AVATAR_WAKE_DELAY_MS` | `300000` | Idle duration (ms) before entering `waking` |
| `AVATAR_NO_SHELL_OPEN` | unset | Set to `1` to disable launching Explorer/Finder/`xdg-open` (used in tests) |

## Development & Tests

```bash
cd server
npm run build
node --test test/*.test.mjs
```

## Privacy & Security / 개인정보·보안

- Runs strictly over local `stdio` MCP transport — no background network server or telemetry.
- Never stores credentials or raw CLI outputs; emails/tokens are stripped and validated by `server/usage-schema.js` and `hooks/update-state.mjs`.
- See [SECURITY.md](SECURITY.md) for details.

## License

[MIT](LICENSE) © 2026 Immarshtit
