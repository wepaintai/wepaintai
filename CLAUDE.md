# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

Requires Node.js 22+ (`>=22.12.0`) and pnpm via Corepack (`corepack pnpm`).

```bash
# Development
pnpm dev              # Local dev (Vite on :3000 + local Convex backend)
pnpm dev:cloud        # Local dev with cloud Convex backend
pnpm dev:prod-db      # Local frontend connected to self-hosted prod Convex (use with caution!)
pnpm build            # Build for production (TanStack Start + Nitro SSR)
pnpm start            # Start production server from .output/

# Individual services (if needed)
pnpm dev:app          # Frontend only (port 3000)
pnpm dev:convex:local # Local Convex backend only
pnpm dev:convex:cloud # Cloud Convex backend only

# First-time setup on a fresh checkout/worktree: the local backend is selected
# automatically (dev:convex:local runs `convex deployment select local`), but if
# the project has no local deployment yet, create one first:
npx convex deployment create travis-irby:wepaint-core:local --select
# (equivalent alternative: npx convex dev --once --configure=existing --project wepaint-core --team travis-irby)

# Self-hosted production operations (run on the Mac mini)
pnpm deploy:convex    # Deploy backend functions/schema via selfhost/.env.convex
pnpm backup:convex    # Run verified backup via selfhost/bin/backup.sh

# Quality checks & tests
pnpm typecheck        # TypeScript check (app + convex)
pnpm test             # Vitest in watch mode
pnpm test:run         # Run all Vitest suites once (convex, src, server, selfhost)
pnpm lint             # ESLint (existing debt is reported as warnings)
pnpm format           # Prettier write / format:check to verify
```

Vitest is configured in `vitest.config.ts` (`convex-test` for Convex backend tests, `happy-dom` / `node` for frontend, middleware, and self-host tests).

## Architecture

### Tech Stack

- **Frontend**: TanStack Start (React 19 + file-based routing + Nitro SSR), TypeScript, Tailwind CSS v4 (`@tailwindcss/vite`)
- **Backend**: Convex (self-hosted real-time database, file storage, and HTTP actions)
- **Authentication**: Better Auth (self-hosted Google OAuth via `@convex-dev/better-auth`)
- **AI**: Google Gemini (image generation) and Replicate (Flux Kontext Pro generation, background removal, and image merging)
- **Billing**: Polar (one-time token packs, Standard Webhooks verification, periodic reconciliation)
- **Drawing**: `perfect-freehand` library for smooth strokes
- **Canvas Library**: Konva.js (via `react-konva`) for canvas rendering and layer management
- **Deployment**: Self-hosted on Mac mini — TanStack Start/Nitro Node server via launchd + Convex backend/dashboard in Docker behind Cloudflare Tunnel (see `selfhost/README.md` and `.agents/skills/deploy-mini/SKILL.md`)

### Key Patterns

1. **Real-time Collaboration**
   - Optimistic updates: Strokes drawn immediately on local canvas
   - Live strokes synced via WebSocket for multi-user drawing
   - Presence system tracks cursors and user states
   - URL-based session sharing

2. **Canvas Architecture**
   - `KonvaCanvas.tsx`: Konva.js canvas renderer with per-layer transform groups, RAF-isolated live stroke rendering, and P2P live previews
   - **Konva Features**:
     - Each visual layer maps to a Konva Layer component
     - Built-in dragging support for layers when pan tool is active
     - Automatic hit detection and event handling
     - Efficient batch drawing and caching
   - Single-flight pattern prevents duplicate stroke submissions
   - Coalesced pointer events for smooth drawing performance
   - Layer ordering: Higher order numbers appear on top

3. **Data Flow**
   - Frontend components use Convex hooks (`useQuery`, `useMutation`)
   - Backend functions in `/convex` handle real-time updates
   - Session state managed via URL parameters

### Directory Structure

- `src/`: React + TypeScript frontend
  - `routes/`: TanStack Router file-based routes (`__root.tsx`, `index.tsx`, `login.tsx`, `sign-up.tsx`, `api/auth/$.ts`)
  - `components/`: UI components (`PaintingView`, `KonvaCanvas`, `ToolPanel`, modals, etc.)
  - `hooks/`: Custom React hooks
  - `context/`: Editor and clipboard React contexts
  - `lib/`: Convex client, Better Auth client/server proxy, WebRTC, security/privacy helpers
  - `utils/`: Canvas, export, and guest-key utilities
  - `styles/`: Tailwind CSS v4 stylesheet (`app.css`)
- `server/`: Nitro SSR middleware (`middleware/canonical-host.ts`)
- `convex/`: Backend queries, mutations, actions, HTTP router (`http.ts`), crons (`crons.ts`), and `schema.ts`
- `selfhost/`: Mac mini self-hosting stack (Docker Compose, launchd plists, backup/start scripts, PR preview pool)
- `docs/`: Setup guides (e.g., `POLAR_SETUP.md`)
- `public/`: Static assets

### Environment Variables

- `VITE_CONVEX_URL`: Backend API/WebSocket URL (`http://127.0.0.1:3210` locally, `https://api.wepaint.ai` in self-hosted prod)
- `VITE_CONVEX_SITE_URL`: Convex HTTP actions URL (`http://127.0.0.1:3211` locally, `.convex.site` for cloud, `https://site.wepaint.ai` for self-hosted prod) — used by the Better Auth server proxy, image uploads, and presence beacons
- `VITE_APP_URL`: (Optional) Public application origin (e.g. `https://app.wepaint.ai`)
- `VITE_INTERNAL_HIDE_ADMIN_PANEL`: Hide debug panel in production
- `VITE_AUTH_DISABLED`: Disable all auth for local dev (set to `true` to bypass auth, `false` or unset for normal auth flow)
- `VITE_POSTHOG_KEY`: (Optional) PostHog project key; analytics only initialize in production builds when set
- Frontend env vars must be prefixed with `VITE_`
- `AUTH_TRUSTED_HOSTS` (optional, frontend server runtime env): extra comma-separated hosts/origins whose `X-Forwarded-Host` the `/api/auth` proxy may forward. Built in: `app.wepaint.ai`, `preview-pr-<N>.wepaint.ai`, `preview-auth-<N>.wepaint.ai`, plus hosts of `SITE_URL`/`APP_URL`/`VITE_APP_URL` if set and localhost in dev; any other forwarded host is replaced by the request's own host

#### Convex Backend Environment Variables

Set these in the self-hosted Convex dashboard (`http://127.0.0.1:6791` via SSH tunnel) or via `corepack pnpm exec convex env --env-file selfhost/.env.convex set KEY value`:

- `GEMINI_API_KEY`: Google Gemini API key for Gemini image generation (`convex/geminiGeneration.ts`)
- `GEMINI_MODEL`: (Optional) Gemini model ID (default: `gemini-2.5-flash-image-preview`)
- `REPLICATE_API_TOKEN`: Your Replicate API token for AI image generation, background removal, and image merging
- `REPLICATE_MODEL_VERSION`: Replicate model version ID (default: `15589a1a9e6b240d246752fc688267b847db4858910cc390794703384b6a5443` for Flux Kontext Pro)
- `REPLICATE_BG_REMOVAL_VERSION`: (Optional) Replicate model version override for background removal (`convex/backgroundRemoval.ts`)
- `REPLICATE_IMAGE_MERGER_VERSION`: (Optional) Replicate model version override for image merging (`convex/imageMerger.ts`)
- `REPLICATE_TIMEOUT_SECONDS`: Timeout for Replicate API calls in seconds (default: 180) - applies to AI generation, background removal, and image merge operations
- `REPLICATE_POLL_INTERVAL_MS`: (Optional) Replicate status poll interval in ms (default: 1000); transient poll errors back off from this value
- `AI_GEN_DEBUG`: (Optional) Set `true` to enable verbose AI generation debug logs
- `POLAR_API_KEY`: Your Polar API key for payment processing
- `POLAR_WEBHOOK_SECRET`: Webhook secret from Polar for signature verification
- `POLAR_PRODUCT_ID_50`: Polar product ID for the fixed $4.99 / 50-token package
- `POLAR_PRODUCT_ID_125`: Polar product ID for the fixed $9.99 / 125-token package
- `POLAR_API_BASE_URL`: (Optional) API base URL
  - For sandbox (default): Leave empty or set to `https://sandbox-api.polar.sh`
  - For production: Set to `https://api.polar.sh`
- `BETTER_AUTH_SECRET`: Secret for Better Auth (generate with `openssl rand -base64 32`)
- `SITE_URL`: The app origin (e.g. `http://localhost:3000` for dev, `https://app.wepaint.ai` for prod)
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`: Google OAuth client credentials
  (authorized redirect URI: `<SITE_URL>/api/auth/callback/google`)

### Authentication Setup (Better Auth)

Authentication is self-hosted with [Better Auth](https://www.better-auth.com) via the
[`@convex-dev/better-auth`](https://labs.convex.dev/better-auth) component.
**Google OAuth is the only sign-in method** — no password accounts. `/sign-up`
redirects to `/login`; both are a single "Continue with Google" button.

- **Backend**: the component is registered in `convex/convex.config.ts`; `convex/auth.ts`
  defines `authComponent`/`createAuth` and a signup trigger that creates the app `users`
  row (with the 10-token welcome grant). Auth HTTP routes are registered in `convex/http.ts`.
- **Frontend**: `src/lib/auth-client.ts` (client + `useAuthState()` hook),
  `src/lib/auth-server.ts` (TanStack Start server helpers), `src/routes/api/auth/$.ts`
  (proxy route so auth cookies stay same-origin), `ConvexBetterAuthProvider` in `src/lib/convex.tsx`.
- **Setup**: set `BETTER_AUTH_SECRET` and `SITE_URL` in the Convex deployment env, and
  `VITE_CONVEX_SITE_URL` in `.env.local` (written automatically by `pnpm dev` for local).
- **Users**: app `users` rows link to Better Auth via `authId` (`identity.subject`).
  The `clerkId` field is vestigial from the pre-migration era; old rows keep it, new rows never set it.

### PR Previews

**Currently disabled** (audit #102): the deploy job runs only when the repository variable `PREVIEWS_ENABLED` is `true`, which should happen only once the runner is isolated from production. When enabled, every open same-repo PR can be served at `https://preview-pr-<N>.wepaint.ai` from a bounded pool of isolated self-hosted Convex slots. Each slot runs the branch's frontend, functions, schema, database, file storage, and preview-only Google auth; production data and sessions are never shared. When all slots are occupied, PRs queue until cleanup releases capacity. Built on the Mac mini's self-hosted runner; redeployed on every push, torn down on PR close. Details: `selfhost/preview/README.md`.

### Development Notes

- Use `pnpm dev` for local development with free local backend
- The admin panel (bottom-left debug info) is hidden in production
- When modifying Convex schema, the backend will auto-migrate
- Production database access (`pnpm dev:prod-db`) should be used carefully
- **Canvas Toggle**: In development, you can toggle between Canvas and KonvaCanvas implementations
- **Keyboard Shortcuts**: Tool shortcuts work when not typing in input fields

### Layer System Implementation

1. **Layer Types**
   - `stroke`: Paint strokes layer (always present, shows "Painting" or "Painting (empty)")
   - `image`: Uploaded images
   - `ai-image`: AI-generated images

2. **Layer Management**
   - Layers are computed in `PaintingView` component from strokes and images
   - Each layer has: id, type, name, visible, opacity, order, thumbnailUrl
   - Paint strokes are combined into a single "Painting" layer
   - Layer visibility, opacity, and order can be adjusted via the ToolPanel
   - Paint layer order and visibility are persisted in the database (paintingSessions table)

3. **Konva Layer Integration**
   - Each app layer maps to a Konva `<Layer>` component
   - Layers are rendered in order: `.sort((a, b) => a.order - b.order)`
   - Stroke layer contains all paint strokes as `<Path>` elements
   - Image layers contain individual `<KonvaImage>` components
   - Dragging is enabled when pan tool is selected (`draggable={selectedTool === 'pan'}`)
   - Position updates are saved to database on drag end

4. **Layer Ordering System**
   - **Unified Reordering**: Uses `api.layers.reorderLayer` mutation for all layer types
   - **Order Values**: 0-based indexing, higher numbers appear on top
   - **Default Order**: Paint layer starts at order 0, new images get max order + 1
   - **Reordering Logic**: When moving a layer, all affected layers shift to maintain sequential ordering
   - **Database Fields**: `paintLayerOrder` and `paintLayerVisible` in paintingSessions table

5. **Tools Available**
   - **Brush (B)**: Drawing tool for creating strokes
   - **Eraser (E)**: Eraser tool that works on all layer types
   - **Pan/Hand (H)**: Move individual image/AI layers by dragging
   - **Upload (U)**: Upload images to the canvas
   - **AI Generation (G)**: Generate AI images based on canvas content
   - **Inpaint (I)**: Inpainting tool (planned)

6. **Important Implementation Details**
   - **Guest User Support**: The `usePaintingSession` hook allows guest users (without authentication) to paint by accepting `undefined` userId
   - **Stroke Detection**: The painting layer shows as "Painting (empty)" when no strokes exist, "Painting" when strokes are present
   - **Data Source**: Both `PaintingView` and `Canvas` components must use strokes from the same source (`usePaintingSession` hook) to ensure consistency
   - **Layer Ordering**: Higher order numbers appear on top (painted last)
   - **Pan Tool Limitations**: The stroke/painting layer cannot be moved as it would require updating all stroke positions in the database
   - **Active Layer System**: Clicking on a layer in the layers panel makes it active (highlighted in blue). The eraser tool works on the active layer
   - **Cursor Indicators**: Brush and eraser tools show a semi-transparent circle indicating the tool size. Eraser shows in red

### Eraser Tool Implementation

1. **Database Schema**
   - Strokes table includes `isEraser: boolean` field to distinguish eraser strokes from paint strokes
   - Eraser strokes on the paint layer are stored in the database like regular strokes

2. **Rendering Strategy**
   - **Paint Layer**: Eraser strokes use `globalCompositeOperation: 'destination-out'` to remove pixels
   - **Image/AI Layers**: Uses local mask system - eraser strokes are stored in `imageMasks` state
   - Live preview works by rendering the current stroke directly on the target layer

3. **Stroke Management**
   - Fixed issue where old strokes would disappear/reappear by:
     - Using stroke IDs for tracking instead of coordinate matching
     - Storing pending stroke IDs in a ref map
     - Reducing aggressive cleanup from 5 seconds to 30 seconds
     - Only cleaning up when more than 20 pending strokes exist

4. **UI Features**
   - Cursor shows semi-transparent circle indicating eraser size
   - Red color scheme for eraser (cursor and stroke preview)
   - Active layer system determines which layer gets erased
   - Eraser masks are cleaned up when layers are deleted

### AI Image Generation

- Supports two generation providers plus two Replicate image tools (all cost 1 token per operation with atomic pre-debit and automatic refund on pre-acceptance failures):
  - **Google Gemini** (`convex/geminiGeneration.ts`): native image editing using `GEMINI_MODEL` (default `gemini-2.5-flash-image-preview`)
  - **Replicate Flux Kontext Pro** (`convex/aiGeneration.ts`): canvas-conditioned editing with adjustable weight (0–1 in UI, mapped to 0–2 for Replicate; default 0.85 → 1.7)
  - **Background Removal** (`convex/backgroundRemoval.ts`): Replicate cutout for image layers (`REPLICATE_BG_REMOVAL_VERSION` optional override)
  - **Image Merging** (`convex/imageMerger.ts`): Replicate two-layer image merge with optional control layer (`REPLICATE_IMAGE_MERGER_VERSION` optional override)
- Known Replicate quirk: Replicate sometimes returns URLs as character arrays instead of strings; `extractOutputUrl` handles this
- Generated/processed images are validated and stored in Convex storage for reliable serving
- Safety tolerance is limited to 2 when using input images on Replicate
- Content moderation can sometimes flag benign content — users should try different prompts
- API parameter naming: Flux Kontext Pro uses `input_image` (not `image`) for the canvas URL
- Self-hosted production URLs: app `https://app.wepaint.ai`, Convex API/WS `https://api.wepaint.ai`, Convex HTTP actions/webhooks `https://site.wepaint.ai`

### Polar Sandbox Configuration

For testing payments without real money:

1. **Create Sandbox Account**: Go to https://sandbox.polar.sh/start (separate from production)
2. **Set Environment Variables** in Convex for development:
   - `POLAR_API_KEY`: Your sandbox API key
   - `POLAR_WEBHOOK_SECRET`: Your sandbox webhook secret
   - `POLAR_PRODUCT_ID_50`: Your sandbox 50-token product ID
   - `POLAR_PRODUCT_ID_125`: Your sandbox 125-token product ID
   - `POLAR_API_BASE_URL`: `https://sandbox-api.polar.sh`
3. **Test Card**: Use `4242 4242 4242 4242` with any future date and CVC
4. **Product IDs**: Keep the IDs in the Convex environment; they must never use a `VITE_` prefix
5. **Production Webhook URL**: `https://site.wepaint.ai/webhooks/polar` (see `docs/POLAR_SETUP.md`)

### Debugging Tips

- Filter Convex logs with `[AI-GEN]`, `[GEMINI]`, `[BG-REMOVAL]`, `[IMAGE-MERGE]`, or `[POLAR-ALERT]`
- Self-hosted production Convex dashboard (loopback-only on the Mac mini): `ssh -L 6791:127.0.0.1:6791 -L 3210:127.0.0.1:3210 <mini>` and open `http://127.0.0.1:6791`
- Self-hosted production app and backup logs on the mini: `~/Library/Logs/wepaintai/app.log` and `~/Library/Logs/wepaintai/backup.log`

## AI Generation Implementation Details

AI operations live in `convex/aiGeneration.ts` (Replicate Flux Kontext Pro), `convex/geminiGeneration.ts` (Gemini), `convex/backgroundRemoval.ts`, `convex/imageMerger.ts`, `convex/aiOperations.ts`, and `convex/replicate.ts`. Key implementation notes:

1. **Replicate API Quirk**: The model sometimes returns the output URL as an array of single characters (e.g., `["h", "t", "t", "p", "s", ":", "/", "/", ...]`) instead of a string. The code handles this by:
   - Detecting arrays with many single-character strings
   - Joining them to form the complete URL and validating against the HTTPS `replicate.delivery` allowlist
   - Marking the operation `failed_billed` if download, binary validation, or Convex storage fails (never persisting expiring provider URLs)

2. **Image Storage**: Generated images are downloaded and stored in Convex storage to ensure reliable serving and avoid CORS issues.

3. **Error Handling**:
   - Content moderation can flag benign content (error E005)
   - Single character URLs (just "h") indicate the Replicate bug
   - Proper error messages guide users to try different prompts

4. **Canvas Integration**: The canvas content is captured as a base64 PNG and sent along with the text prompt to the AI model.

5. **Weight Parameter**: The UI presents a 0-1 slider that gets multiplied by 2 before sending to Replicate:
   - 0.0 → 0.0 (AI ignores canvas completely)
   - 0.5 → 1.0 (balanced influence)
   - 0.85 → 1.7 (default - strong canvas preservation)
   - 1.0 → 2.0 (maximum canvas preservation)
