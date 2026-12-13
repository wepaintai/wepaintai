# CLAUDE.md

Guidance for working in this repository (wePaintAI on **Laravel for Rust**).

## Commands

```bash
# Development
laravel dev                  # Full-stack dev server (Rust + Vite Plus + Reverb)
cargo run -- migrate         # Run database migrations
cargo run -- serve           # Run Rust HTTP server
cargo run -- reverb:start    # Run Reverb WebSocket server
npm run dev                  # Run Vite Plus frontend dev server

# Testing & Quality
cargo test                   # Rust HTTP feature & domain integration tests
cargo clippy --all-targets   # Rust lints
npm run types:check          # TypeScript typecheck
npm run test:run             # Frontend Vitest suite (vp test run)
npm run build                # Production frontend bundle (public/build/)
cargo build --release        # Production Rust binary
```

## Architecture

- **Backend**: [Laravel for Rust](https://laravel.com/rust) (`laravel-rust` v0.3.0 — Axum, Tokio, typed SQLite/PostgreSQL migrations, Inertia v3, Laravel Social Google OAuth, Laravel Storage local/S3, Laravel Reverb WebSockets, scheduled maintenance tasks).
- **Frontend**: React 19 + TypeScript + Inertia v3 + Konva.js (`react-konva`) + `perfect-freehand` + Tailwind CSS v4 + Vite Plus + Laravel Echo (`pusher-js`).
- **Real-time Collaboration**:
  - Live strokes & cursors travel over WebRTC DataChannels (`P2PManager`) using HTTP + Reverb signaling (`/app/sessions/{id}/webrtc/*`).
  - Durable session mutations broadcast `.session.updated` events over private Reverb channels (`sessions.{sessionId}`) authorized via `src/routes/channels.rs`.
- **Security Invariants**:
  - Separate `guestOwnerKey` (owner), `editKey` (revocable/rotatable collaborator link), and `isPublic` (read-only viewers).
  - 3-step image upload (`POST /app/sessions/{id}/upload-intents` -> `POST /api/uploads/image` magic-byte/dimension validation -> `POST /app/sessions/{id}/images/commit`).
  - Atomic token debit/refund lifecycle for Replicate (`Flux Kontext Pro`, `Image Merger`, `Background Removal`) and Gemini (`gemini-2.5-flash-image`).
  - Standard Webhooks HMAC-SHA256 verification and idempotent token crediting on `POST /api/webhooks/polar`.
  - Soft-delete with 30-day restore window and scheduled cascade purge preserving `token_transactions`.

## Key Environment Variables

See `.env.example` for the full list:
- Core: `APP_NAME`, `APP_ENV`, `APP_KEY`, `APP_URL`, `DB_CONNECTION` (`sqlite` | `postgres`), `DATABASE_URL`
- Auth: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `AUTH_DISABLED`
- AI: `REPLICATE_API_TOKEN`, `REPLICATE_MODEL_VERSION`, `REPLICATE_TIMEOUT_SECONDS`, `GEMINI_API_KEY`, `GEMINI_MODEL`
- Billing: `POLAR_API_KEY`, `POLAR_WEBHOOK_SECRET`, `POLAR_PRODUCT_ID_50`, `POLAR_PRODUCT_ID_125`, `POLAR_API_BASE_URL`
- Realtime (Reverb): `BROADCAST_CONNECTION=reverb`, `REVERB_APP_ID`, `REVERB_APP_KEY`, `REVERB_APP_SECRET`, `REVERB_HOST`, `REVERB_PORT`, `REVERB_SCHEME`
- Storage: `FILESYSTEM_DISK` (`public` | `s3`), `AWS_*` (when using S3/R2)
