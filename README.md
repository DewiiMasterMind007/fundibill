# FundiBill

South African invoicing for small businesses and freelancers — invoices, quotes, clients, expenses, recurring invoices, partial payments and branded PDFs, with email (Gmail or your own SMTP) and WhatsApp sending.

FundiBill ships as:

| Target | How it's delivered |
|---|---|
| **Web app / PWA** | https://app.fundibill.online (Vercel, deployed from `main`) |
| **Windows desktop app** | `FundiBill-Setup-<version>.exe` from GitHub Releases (Electron, auto-updating) |

Both share one React + Vite codebase. Data lives in **Supabase** (PostgreSQL, Auth, Edge Functions); subscriptions are billed through **PayFast** (R29/month or R299/year, 7-day free trial).

> The full engineering reference — database schema, every feature, deployment steps, coding rules and known issues — is in [`CLAUDE.md`](CLAUDE.md). A dated audit of the whole project is in [`docs/`](docs/).

---

## Tech stack

React 18 · Vite 5 · react-router-dom 6 (HashRouter) · Supabase JS v2 · `@react-pdf/renderer` (PDFs) · recharts · Electron 31 + electron-builder + electron-updater · Vercel serverless functions (`api/`) · Supabase Edge Functions (Deno, `supabase/functions/`) · a PHP SMTP relay on cPanel (`send-reminder.php`).

---

## Getting started

### Prerequisites
- Node.js 22 (see `.nvmrc`; 18+ works for the web build) and npm 9+
- A Supabase project (the app needs its URL and anon key)

### Install and run

```bash
npm install
npm run dev        # Vite dev server + Electron window
npx vite           # browser only, http://localhost:5173
```

### Environment variables

Create `.env.local` (never commit it — `.env*` is git-ignored):

| Variable | Purpose |
|---|---|
| `VITE_SUPABASE_URL` | Supabase project URL |
| `VITE_SUPABASE_ANON_KEY` | Supabase anon (public) key |

The Vercel project additionally needs the server-side variables for the Gmail integration and the API functions (`GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REDIRECT_URI`, `SUPABASE_SERVICE_ROLE_KEY`, `VITE_APP_URL`); the Edge Functions have their own secrets. The complete list, with what each is used for, is in `CLAUDE.md` section 11.

### Database

Run the SQL files in `supabase/migrations/` in the Supabase SQL Editor (each file's header says what it does). The base tables (`profiles`, `clients`, `items`, `invoices`, `estimates`, their `*_items` tables, `expenses`, `recurring_invoices`) pre-date the migration files and are not defined in this repo — see `CLAUDE.md` section 4 for the schema. `supabase/diagnostics/` holds read-only and one-off SQL for investigating data problems.

---

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Vite + Electron together (hot reload for the React side) |
| `npm run build` | Production web build into `dist/renderer` |
| `npm run vercel-build` | What Vercel runs: compiles the shared PDF component for the serverless function, then builds |
| `npm run build:electron` | Web build with relative paths for Electron (`file://`) |
| `npm run build:win` | Builds the Windows installer into `dist/` |
| `npm run release:patch` / `:minor` / `:major` | Bumps the version, tags it and pushes `main` (the tag publishes the desktop auto-update) |

---

## Releasing

1. Branch from `main`, make the change, push the branch — Vercel builds a preview URL to test on.
2. Fast-forward merge to `main` and bump the version in `package.json` (the footer of the app shows it). Pushing `main` deploys the web app to production.
3. Things that do **not** deploy from a git push: Supabase Edge Functions (`supabase functions deploy <name>`), SQL migrations (run by hand), and the PHP files on cPanel (upload by hand). `CLAUDE.md` Known Issues #12, #13, #16 and #17 list the exact steps.
4. Desktop releases: set `GH_TOKEN`, run `npm run build:win` / the release script. The Windows app auto-updates from GitHub Releases.

---

## Project layout

```
api/                    Vercel serverless functions: Gmail OAuth + send, server-side invoice PDF
electron/               Electron main process, preload bridge, (dormant) licence helper
public/                 Static assets and PWA icons
scripts/                Build helpers (PDF compile step, icon generator)
send-reminder.php       Repo copy of the cPanel SMTP relay (the live file is edited in cPanel)
test-build-message.php  Offline test for the relay's message building (do not upload)
src/
  pages/                Dashboard, Invoices, Estimates, Clients, Items, Expenses, Settings, Auth
  components/           Sidebar, modals, banners, tutorial, settings walkthrough, ...
  context/              Auth, app data cache, trial/subscription state, recurring notifications
  pdf/                  PdfDocument.jsx — the one PDF layout used everywhere
  lib/                  Supabase client, email templates, WhatsApp helpers, PDF buffer builder
  utils/                Save/load/verify for documents, payments, banking accounts, contacts
  hooks/                useIsMobile, useAutosave
supabase/
  functions/            Edge Functions: subscription cancel, welcome email, signup alert,
                        recurring invoices, payment reminders
  migrations/           SQL to run in the Supabase SQL Editor
  diagnostics/          Read-only / one-off SQL
docs/                   Audit reports
```

---

## Things worth knowing

- **Saving documents:** invoices and quotes are saved through one atomic database function and verified after saving; drafts autosave as you type. Never write a document's header and line items separately. Rules are in `CLAUDE.md` section 10.
- **Sending:** PDFs, emails and WhatsApp shares are always built from freshly loaded, saved data — never from what is on screen.
- **Email:** users send either through their connected Gmail (`api/send-gmail.js`) or their own SMTP server via the PHP relay. Both generate a real plain-text part alongside the HTML.
- **Desktop vs web data:** both use the same Supabase backend. (An early prototype stored data in a local SQLite file; that was abandoned and is not used.)

---

## Support

FundiAI — info@fundiai.co.za
