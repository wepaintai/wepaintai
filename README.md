# wePaintAI 🎨

A real-time collaborative painting app with AI-powered image generation, built with React 19, Convex, and Konva.js. Turn your sketches into stunning AI-generated artwork!

![wePaintAI Screenshot](readme-screenshot.png)

## ✨ Features

- **🎨 Real-time Collaborative Painting** - Draw together with friends in real-time using WebSocket connections and P2P live strokes
- **🤖 AI Image Tools** - Transform sketches with Google Gemini or Replicate (Flux Kontext Pro), remove image backgrounds, and merge layers with AI
- **🖼️ Layer Management** - Work with multiple layers including paint, uploaded images, and AI-generated content
- **🛠️ Advanced Drawing Tools** - Brush, eraser, pan tool with customizable sizes and opacity
- **📱 Responsive Design** - Works seamlessly on desktop and mobile devices
- **🔗 URL-based Sharing** - Share your painting session with a simple link
- **👥 Live Presence** - See cursors and activity of other users in real-time
- **📸 Image Upload** - Add images to your canvas via upload or drag-and-drop
- **⚡ Optimistic Updates** - Instant visual feedback with local-first architecture

## 🚀 Quick Start

### Prerequisites

- Node.js 22+ (`>=22.12.0`)
- pnpm via Corepack (`corepack enable`)
- Convex CLI (local backend runs free without a cloud account)

### Installation

1. **Clone the repository:**
   ```bash
   git clone https://github.com/wepaintai/wepaintai.git
   cd wepaintai
   ```

2. **Install dependencies:**
   ```bash
   corepack pnpm install
   ```

3. **Set up environment variables:**
   Copy `.env.example` to `.env.local` (or create `.env.local`):
   ```bash
   # Optional for local development (bypass Google OAuth)
   VITE_AUTH_DISABLED=true

   # Convex URLs (local backend defaults; updated automatically by `pnpm dev`)
   VITE_CONVEX_URL=http://127.0.0.1:3210
   VITE_CONVEX_SITE_URL=http://127.0.0.1:3211
   ```

4. **Run locally with free local backend:**
   ```bash
   corepack pnpm dev
   ```
   
   This starts both the frontend (http://localhost:3000) and a local Convex backend — no cloud services needed!

## 🛠️ Development

### Available Scripts

```bash
# Development
pnpm dev              # Local dev (Vite on :3000 + local Convex backend)
pnpm dev:cloud        # Local dev with Convex Cloud backend
pnpm dev:prod-db      # Local frontend against self-hosted prod Convex (use carefully!)

# Quality & Testing
pnpm typecheck        # TypeScript check (app + convex)
pnpm test             # Vitest in watch mode
pnpm test:run         # Run all unit/integration tests once
pnpm lint             # ESLint across the repository
pnpm format           # Prettier write (`pnpm format:check` to verify)

# Build, Deploy & Ops
pnpm build            # Production SSR build (TanStack Start + Nitro)
pnpm start            # Start production server from .output/
pnpm deploy:convex    # Deploy Convex functions/schema to self-hosted prod
pnpm backup:convex    # Run verified Convex backup script
```

### Tech Stack

- **Frontend**: TanStack Start (React 19 + file-based routing + Nitro SSR)
- **Canvas**: Konva.js (`react-konva`) + `perfect-freehand` for smooth 2D strokes
- **Backend**: Convex (self-hosted real-time database, file storage, and HTTP actions)
- **Authentication**: Better Auth (self-hosted Google OAuth via `@convex-dev/better-auth`)
- **AI**: Google Gemini (image generation) and Replicate (Flux Kontext Pro generation, background removal, and image merging)
- **Billing**: Polar (one-time token packs with signed webhooks and reconciliation)
- **Styling**: Tailwind CSS v4 (`@tailwindcss/vite`)
- **Testing**: Vitest (`convex-test`, `happy-dom`, Node)
- **Deployment**: Self-hosted on Mac mini (launchd + Docker Convex + Cloudflare Tunnel; see [`selfhost/README.md`](selfhost/README.md))
- **Language**: TypeScript

### Project Structure

```
src/
  routes/         # TanStack Router file-based routes (__root.tsx, index.tsx, api/auth/$.ts)
  components/     # React UI components (PaintingView, KonvaCanvas, ToolPanel, modals)
  hooks/          # Custom React hooks
  context/        # Editor and clipboard React contexts
  lib/            # Convex/auth/WebRTC/security helpers
  utils/          # Canvas, export, and guest-key utilities
  styles/         # Tailwind CSS v4 entrypoint (app.css)
server/
  middleware/     # Nitro SSR middleware (canonical host & security headers)
convex/           # Convex backend functions, HTTP router, crons, and schema.ts
selfhost/         # Self-hosted Docker Compose, launchd plists, backup & preview scripts
docs/             # Setup guides (Polar billing, etc.)
public/           # Static assets
```

## 🎨 Features in Detail

### Real-time Collaboration
- WebSocket-based synchronization using Convex
- Optimistic updates for instant feedback
- Presence system shows live cursors
- URL-based session sharing

### AI Image Tools
- **Generation**: Google Gemini (`gemini-2.5-flash-image-preview` by default) and Replicate Flux Kontext Pro with adjustable canvas influence (0–100% weight)
- **Background Removal**: Replicate-powered cutout for image layers
- **Image Merging**: Blend two image layers (with an optional control layer) via Replicate
- Generated images are stored in Convex storage and added as canvas layers

### Layer System
- **Paint Layer**: All brush strokes combined
- **Image Layers**: Uploaded images
- **AI Layers**: AI-generated images
- Adjustable opacity and visibility
- Drag-to-reorder functionality

### Drawing Tools
- **Brush (B)**: Variable size painting
- **Eraser (E)**: Works on active layer
- **Pan (H)**: Move image layers
- **Upload (U)**: Add images to canvas
- **AI Generate (G)**: Create AI images

## 🤝 Contributing

We welcome contributions! Whether you're fixing bugs, adding features, or improving documentation, your help is appreciated.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

### Ideas for Contribution

- 🎨 New drawing tools (shapes, text, patterns)
- 🖌️ Brush presets and custom brushes
- 🎯 Selection tools and transformations
- 📊 Drawing history and version control
- 🌍 Internationalization support
- 🎭 Filters and effects
- 📱 Mobile app version
- 🔌 Plugin system for extensibility

## 🐛 Known Issues

- AI features require `REPLICATE_API_TOKEN` and/or `GEMINI_API_KEY` in the Convex deployment environment (see setup docs)
- Some content may be flagged by moderation - try different prompts
- Local storage limited to browser session in development

## 📚 Documentation

For detailed setup and configuration:
- [Self-Hosting Guide (Mac mini)](selfhost/README.md)
- [Polar Billing Setup](docs/POLAR_SETUP.md)
- [Authentication Setup](CLAUDE.md#authentication-setup-better-auth)
- [Environment Variables](CLAUDE.md#environment-variables)
- [AI Configuration](CLAUDE.md#ai-image-generation)
- [Development Notes](CLAUDE.md#development-notes)

## 🔐 Security

- Never commit API keys or secrets
- Use environment variables for sensitive data
- Authentication can be disabled for local development only
- See [Security Best Practices](CLAUDE.md#development-notes)

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## 🙏 Acknowledgments

- [Convex](https://convex.dev) for the amazing real-time backend
- [Konva.js](https://konvajs.org) for powerful canvas capabilities
- [Replicate](https://replicate.com) for AI image generation
- [Better Auth](https://www.better-auth.com) for authentication
- [perfect-freehand](https://github.com/steveruizok/perfect-freehand) for smooth drawing
- The open source community for inspiration and support

## 🌟 Star History

If you find this project useful, please consider giving it a star! It helps others discover the project and motivates continued development.

---

**Ready to paint with AI?** Clone the repo and start creating! 🚀

For questions and discussions, feel free to open an issue or start a discussion in the GitHub repository.