# wePaintAI 🎨

A real-time collaborative painting app with AI-powered image generation, built with **Laravel for Rust** (`laravel-rust`), React 19, Inertia v3, Konva.js, and Laravel Reverb. Turn your sketches into stunning AI-generated artwork!

![wePaintAI Screenshot](readme-screenshot.png)

## ✨ Features

- **🎨 Real-time Collaborative Painting** — Draw together in real time with WebRTC P2P live strokes + Laravel Reverb WebSocket state sync
- **🤖 AI Image Generation & Editing** — Transform sketches with Replicate (Flux Kontext Pro) or Gemini 2.5 Flash Image, merge two layers, and remove backgrounds with atomic token billing
- **🖼️ Multi-Layer Canvas** — Combine paint layers, uploaded images, and AI-generated layers with transforms, opacity, visibility, and drag-to-reorder
- **🔐 Secure Sharing & Collaboration** — Private by default, public view-only links, and revocable/rotatable collaborate edit links
- **📸 Safe Image Uploads** — 3-step intent + binary magic-byte/dimension validation pipeline supporting local disk or S3/R2 storage
- **💳 Polar Token Billing** — Signed Standard Webhooks integration with idempotent token crediting and reconciliation
- **⚡ Single-Binary Rust Backend** — Powered by Laravel for Rust (Axum + Tokio + SQLite/PostgreSQL + Inertia v3 + Reverb)

## 🚀 Quick Start

### Prerequisites

- Rust (`rustc` / `cargo`, edition 2024)
- Node.js (v20+ recommended) & `npm`
- Optional: [Laravel CLI](https://laravel.com/rust) (`laravel`)

### Installation

1. **Clone and install dependencies:**
   ```bash
   git clone https://github.com/yourusername/wepaintai.git
   cd wepaintai
   npm install
   ```

2. **Configure environment:**
   ```bash
   cp .env.example .env
   cargo run -- key:generate
   ```
   Edit `.env` to add your Google OAuth, Replicate/Gemini, and Polar credentials (or set `AUTH_DISABLED=true` for local unauthenticated development).

3. **Run database migrations:**
   ```bash
   cargo run -- migrate
   ```

4. **Start development:**
   ```bash
   laravel dev
   ```
   Or run processes individually:
   ```bash
   cargo run -- serve          # Rust app server (http://127.0.0.1:8000)
   cargo run -- reverb:start   # Reverb WebSocket server (port 8080)
   npm run dev                 # Vite Plus HMR dev server
   ```

## 🧪 Testing & Verification

```bash
cargo test                  # Rust HTTP feature & domain integration tests
cargo clippy --all-targets  # Rust linter
npm run types:check         # TypeScript typecheck
npm run test:run            # Frontend Vitest unit tests
npm run build               # Production Vite Plus build
```

## 📁 Project Structure

```text
src/
  actions/          # Domain logic (access control, strokes, layers, AI ops, tokens, Polar, storage lifecycle)
  config/           # Typed config (database, CORS, AI/Polar/runtime services)
  console/          # Scheduled maintenance tasks
  events/           # Reverb broadcast helpers
  http/             # Middleware & HTTP handlers
  models/           # Database models & camelCase client DTOs
  routes/           # web.rs, api.rs, channels.rs
  services/         # Replicate, Gemini, binary image header validation
database/
  migrations/       # Typed SQLite / PostgreSQL migrations
resources/
  css/              # Tailwind CSS v4
  js/               # React 19 + Inertia v3 + Konva.js + Echo frontend
  views/            # Inertia root template (app.html)
tests/              # Laravel Rust integration test suites
```
