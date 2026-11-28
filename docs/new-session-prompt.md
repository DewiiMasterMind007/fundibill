# Prompt to paste at the start of a new Claude Code session

Copy everything inside the block.

```
You are working on FundiBill, my invoicing app (web/PWA on Vercel, Windows desktop, Supabase backend). Before doing anything else:

1. Read these files IN FULL, start to finish, not skimmed or partially:
   - CLAUDE.md  (start with section 0, "How to work with me" — it overrides your default habits — then the rest, including the release log in section 13)
   - README.md
   - docs/audit-2026-11-28.md
   - docs/action-list-2026-11-28.md
2. Run `git status`, `git log --oneline -10` and `git pull` so you know the current state and which version is live (package.json).
3. Reply with a short confirmation (under 10 lines): the current version, how you will handle my requests (direct instruction = fix, verify locally, bump version, commit with the fixes in the title, push to main, document in CLAUDE.md and README, report; question or "how do I…" = research and recommend only, no code changes), and the three most urgent open items from the audit. Then wait for my request.

Rules that matter most:
- I test on the LIVE app and verify the version number in the footer, so every round of fixes must end with a version bump and a commit title like "X.Y.Z - exact fixes", pushed to main after you have tested locally.
- Every round gets an entry in the CLAUDE.md release log (section 13) and a row in the README table, with the exact changes and a SAST timestamp, in the same commit.
- Tell me plainly what is NOT live yet (Edge Function deploys, SQL, cPanel uploads cannot be done by a git push) and give me the exact commands.
- Never push a failing build. If code needs SQL I haven't run, give me the SQL and wait.
```
