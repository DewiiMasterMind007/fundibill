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

Normal rounds go straight to `main` (the owner tests on the live app):

1. Make the change and verify it locally (`npx vite build`, plus any offline tests that fit).
2. Bump the version in `package.json` and `package-lock.json` (the footer of the app shows it).
3. Commit with the title `X.Y.Z - <exact fixes>` (Vercel and GitHub show this as the deploy note) and the details in the body; push `main` and tag `vX.Y.Z`. Vercel deploys in about 1–2 minutes.
4. Add the round to the release log in `CLAUDE.md` (section 13) and the table below — in the same commit.
5. Things that do **not** deploy from a git push: Supabase Edge Functions (`supabase functions deploy <name>`), SQL migrations (run by hand), and the PHP files on cPanel (upload by hand). `CLAUDE.md` Known Issues #12, #13, #16 and #17 list the exact steps.
6. Desktop releases: set `GH_TOKEN`, run `npm run build:win` / the release script. The Windows app auto-updates from GitHub Releases.

### Release notes

Newest first, times in SAST. Full details (files, manual steps, what was and wasn't verified) are in `CLAUDE.md` section 13.

| Version | Date | What changed |
|---|---|---|
| 1.8.44 | 2026-11-28 22:14 | "App Built by Fundi AI" (linked to fundiai.co.za) under the version number in the sidebar and mobile More menu. |
| 1.8.43 | 2026-11-28 22:08 | Recurring Invoices page gets a Help (?) button with tips for setting up recurring invoices. |
| 1.8.42 | 2026-11-28 21:39 | New-signup alert email now goes through the main relay (api.fundibill.online). Needs an Edge Function redeploy. |
| 1.8.41 | 2026-11-28 21:30 | Invoice "Amount Paid" is now read-only and only changes when a payment is recorded or deleted. |
| 1.8.40 | 2026-11-28 21:20 | Mobile date fields (recurring send date, invoice and quote dates) are the same size as neighbouring fields and no longer overflow. |
| 1.8.39 | 2026-11-28 21:09 | Signing in now opens the dashboard immediately (no blank page). Any unknown address redirects to the dashboard. |
| 1.8.38 | 2026-11-28 21:03 | Mobile Recurring Invoices list scrolls fully; last item no longer hidden behind the bottom nav. |
| 1.8.37 | 2026-11-28 20:58 | Mobile More menu gets Recurring Invoices (above Items). Quotes already had the Download / View + Download / Share changes from 1.8.36. |
| 1.8.36 | 2026-11-28 20:54 | "Preview PDF" is now "Download / View"; on mobile one "Download / Share" button opens a sheet with Download / View, WhatsApp and Email (invoices and quotes). |
| 1.8.35 | 2026-11-28 20:07 | Mobile autosave bubble can no longer be hidden by the keyboard; if autosave is skipped or fails, a note says why. |
| 1.8.34 | 2026-11-28 20:00 | Mobile autosave notice is now a bubble that grows from the cursor to "Autosaved✅" and bursts. |
| 1.8.33 | 2026-11-28 19:53 | Autosave now also works on sent/paid invoices and sent/approved quotes; mobile shows a "Saving… / Saved to your account" pill. |
| 1.8.32 | 2026-11-28 18:55 | Documentation round: full audit, README rewrite, up-to-date CLAUDE.md, action list, working agreement and release log. No app behaviour changed. |
| 1.8.31 | 2026-11-28 18:01 | Gmail-sent and auto-sent emails get a real plain-text part; recurring/reminder emails stop sending placeholder text; calmer welcome email subject. |
| 1.8.30 | 2026-11-28 17:38 | SMTP relay fixed: always sends Date/To/Message-ID (DKIM was failing), quoted-printable bodies, generated plain text, checked SMTP replies, send log. |
| 1.8.29 | 2026-11-27 22:05 | Line items no longer lost on save (atomic saves + send gate + integrity banner), PDF footer overlap fixed, line order kept with move arrows, drafts autosave. |
| 1.8.28 | 2026-09-23 20:25 | Show/hide banking details on recurring invoice templates. |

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

- **Saving documents:** invoices and quotes are saved through one atomic database function and verified after saving; documents autosave as you type. Never write a document's header and line items separately. Rules are in `CLAUDE.md` section 10.
- **Sending:** PDFs, emails and WhatsApp shares are always built from freshly loaded, saved data — never from what is on screen.
- **Email:** users send either through their connected Gmail (`api/send-gmail.js`) or their own SMTP server via the PHP relay. Both generate a real plain-text part alongside the HTML.
- **Desktop vs web data:** both use the same Supabase backend. (An early prototype stored data in a local SQLite file; that was abandoned and is not used.)

---

## Support

FundiAI — info@fundiai.co.za
