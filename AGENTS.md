# Repository Guidelines

## Project Structure & Modules
- `src/`: Laravel for Rust backend (`laravel-rust` v0.3.0, Axum + Tokio + Inertia v3 + Reverb).
  - `app.rs`, `lib.rs`, `main.rs`, `testing.rs`: Application bootstrap and test harness.
  - `config/`: Typed configuration (`database.rs`, `cors.rs`, `services.rs`).
  - `models/`: Database models & camelCase client DTOs (`User`, `PaintingSession`, `PaintLayer`, `Stroke`, `UploadedImage`, `AiGeneratedImage`, `ImageUploadIntent`, `UserPresence`, `LiveStroke`, `WebrtcSignal`, `ViewerState`, `AiGeneration`, `ImageMerge`, `BackgroundRemoval`, `TokenTransaction`, `PolarPurchase`, `UserPrompt`).
  - `actions/`: Domain services & atomic workflows (`session_access.rs`, `tokens.rs`, `strokes.rs`, `layers.rs`, `storage_lifecycle.rs`, `ai_operations.rs`, `polar.rs`).
  - `services/`: External API clients & validation (`image_validation.rs`, `replicate.rs`, `gemini.rs`).
  - `http/`: Middleware (`HandleInertiaRequests`, `SecurityHeaders`) and HTTP handlers (`painting`, `social`, `sessions`, `strokes`, `paint_layers`, `images`, `presence`, `live_strokes`, `webrtc`, `viewer_acks`, `ai`, `billing`).
  - `routes/`: `web.rs`, `api.rs`, `channels.rs` (Reverb channel authorization).
  - `events/`, `listeners/`, `console/`: Reverb broadcasts and scheduled maintenance tasks.
- `database/migrations/`: Typed Rust schema migrations (SQLite default for dev/test, PostgreSQL ready for production).
- `resources/`: Frontend assets.
  - `views/app.html`: Inertia root document.
  - `css/app.css`: Tailwind CSS v4 styles.
  - `js/`: React 19 + TypeScript + Inertia v3 + Konva.js + Laravel Echo (Reverb) frontend (`pages/`, `components/`, `context/`, `hooks/`, `lib/`, `utils/`).
- `tests/`: Laravel Rust HTTP feature and domain integration tests (`#[laravel::test]`).
- `public/`: Static assets and Vite Plus production builds (`public/build/`).
- `storage/`: Runtime storage (SQLite database, logs, local public disk blobs — gitignored).

## Build, Test, and Development
- `laravel dev` (or `cargo run -- serve` + `npm run dev` + `cargo run -- reverb:start`): Local full-stack development.
- `cargo run -- migrate`: Apply database migrations.
- `cargo test`: Run full Rust feature & domain integration test suite (isolated in-memory SQLite per test).
- `cargo clippy --all-targets`: Lint Rust backend and tests.
- `npm run types:check`: TypeScript type check.
- `npm run test:run`: Run frontend Vitest unit tests (`vp test run`).
- `npm run build`: Production Vite Plus asset build (`public/build/manifest.json`).
- `cargo build --release`: Production Rust binary.

Environment: copy `.env.example` to `.env`, generate an `APP_KEY` (`cargo run -- key:generate`), and fill Google OAuth, Replicate/Gemini, Polar, and Reverb keys as needed.

## Coding Style & Naming
- Rust: Idiomatic `laravel-rust` conventions (see `.agents/skills/` and bundled crate docs). Keep `[lib] name = "app"` in `Cargo.toml`.
- Frontend: TypeScript, React 19 function components, hooks-first, Tailwind CSS v4, Inertia v3 pages in `resources/js/pages/`.
- Indentation: 4 spaces for Rust (`rustfmt`), 2 spaces for TypeScript/TSX.

## Security & Configuration
- Never commit secrets; `.env` is gitignored.
- Enforce `guestOwnerKey` / `editKey` / `isPublic` separation on every session endpoint via `actions::session_access`.
- Validate uploaded image bytes server-side (magic headers, dimensions, size cap) and bind blobs to single-use intents.
- Verify Polar webhooks via Standard Webhooks HMAC-SHA256 before crediting tokens idempotently.
