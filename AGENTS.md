# Repository Guidelines

## Project Structure & Modules
- `src/`: React + TypeScript app (TanStack Start + Vite).
  - `routes/`: File-based routes (`__root.tsx`, `index.tsx`, `login.tsx`, `api/auth/$.ts`).
  - `components/`, `hooks/`, `context/`, `lib/`, `utils/`, `styles/`: UI, state, helpers, and CSS.
- `server/`: Nitro SSR middleware (`middleware/canonical-host.ts`).
- `convex/`: Convex backend functions, HTTP routes, crons, schema, and migrations.
- `selfhost/`: Self-hosted Mac mini production stack (Docker Compose, launchd plists, backup/startup scripts, PR preview pool).
- `public/`: Static assets served as-is.
- `docs/`: Project docs and reference material.
- Config: `vite.config.ts`, `tsconfig.json`, `vitest.config.ts`, `eslint.config.js`, `.env.example`.

## Build, Test, and Development
Requires Node.js 22+ (`>=22.12.0`) and pnpm via Corepack (`corepack pnpm`).
- `pnpm dev`: Run app + Convex locally (Vite on port 3000).
- `pnpm dev:cloud`: App + Convex against Convex cloud prod.
- `pnpm dev:prod-db`: App with `VITE_CONVEX_URL` and `VITE_CONVEX_SITE_URL` pointing to self-hosted prod Convex; no local Convex.
- `pnpm typecheck`: TypeScript checks for both app (`tsc --noEmit`) and Convex (`tsc -p convex --noEmit`).
- `pnpm test` / `pnpm test:run`: Run Vitest unit/integration tests.
- `pnpm lint`: Run ESLint (`pnpm exec eslint . --quiet` in CI).
- `pnpm format` / `pnpm format:check`: Prettier formatting.
- `pnpm build`: Production build (SSR via Nitro/TanStack Start).
- `pnpm start`: Start built server from `.output/`.
- `pnpm deploy:convex`: Deploy Convex functions/schema to self-hosted production (`selfhost/.env.convex`).
- `pnpm backup:convex`: Run verified Convex backup (`selfhost/bin/backup.sh`).

Environment: copy `.env.example` to `.env.local` and fill `VITE_CONVEX_URL`, `VITE_CONVEX_SITE_URL`, and other keys. Production is self-hosted on the Mac mini (see `selfhost/README.md`).

## Coding Style & Naming
- Language: TypeScript, React function components, hooks-first.
- Files: `PascalCase.tsx` for components, `camelCase.ts` for utilities, route files in `src/routes/`.
- Indentation: 2 spaces; keep lines focused and small components preferred.
- Styling: Tailwind CSS v4 (`@tailwindcss/vite` + `src/styles/app.css`). Prefer utility-first; use `clsx`/`tailwind-merge` where needed.
- Routing: Use TanStack Router conventions from `src/router.tsx` and `src/routes/*`.

## Testing Guidelines
- Vitest is configured in `vitest.config.ts` and runs via `pnpm test` / `pnpm test:run` (covering `convex/**/*.test.ts`, `src/**/*.test.ts(x)`, `server/**/*.test.ts`, and `selfhost/**/*.test.ts`).
- Backend tests use `convex-test` (edge-runtime); frontend/server/ops tests specify `@vitest-environment happy-dom` or `node` as appropriate.
- Place unit/integration tests next to the source modules they cover (`*.test.ts(x)`).
- E2E tests (e.g. Playwright for export, layers, P2P session join) are not yet configured.

## Commit & Pull Requests
- Commits: imperative, concise, present tense. Example: `components: improve Konva drag handles`.
- Group related changes; avoid mixing Convex schema and UI refactors in one commit.
- PRs: include summary, linked issues, test plan (commands and steps), screenshots/GIFs for UI, and note any Convex schema/migration changes.

## Security & Configuration
- Never commit secrets; use `.env.local` (or machine-local `selfhost/.env*` on the mini).
- Convex: changing schema/migrations requires coordination and clear PR notes.
- Authentication: Better Auth config must align across app and Convex (`SITE_URL`, `BETTER_AUTH_SECRET`, `GOOGLE_CLIENT_ID`/`SECRET` on the deployment; `VITE_CONVEX_URL` + `VITE_CONVEX_SITE_URL` on the app).
