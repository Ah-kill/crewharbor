# Contributing to Crewharbor

Thanks for helping. Small, focused pull requests are the easiest to review and merge.

## Set up

You need Node.js 22 or newer and git. Docker is only needed for real workspaces and the container tests.

```bash
git clone https://github.com/Ah-kill/crewharbor.git
cd crewharbor
npm install
npm run demo     # try it: no Docker, API key or database needed
npm run doctor   # checks what a real setup needs
```

`npm run dev` starts the real app (API on port 4000, web on port 5173). See the README for the first admin account.

## Before you open a pull request

```bash
npm run typecheck
npm test            # API tests; container tests run when Docker is up and skip otherwise
npx playwright install chromium   # once
npm run test:e2e    # browser tests on desktop and phone sizes, no credentials needed
```

- Add a test that fails without your change.
- For a larger change, open an issue first so we can agree on the approach.
- Database changes are new numbered files in `apps/api/migrations`. Never edit one that is already on `main`.
- Update the page in `docs/` that describes what you changed.

## Where things are

| Folder | What is in it |
|--------|---------------|
| `apps/api` | The server. Every rule lives here; the web app only shows or hides buttons |
| `apps/web` | The browser app |
| `apps/runtime` | The workspace container image, egress proxy and terminal bridge |
| `e2e` | Browser tests |
| `docs` | Start with `docs/00-how-it-works.md` |

## Changes that touch safety

Sign-in, permissions, the command policy (`apps/api/src/agents/tool-policy.ts`), git handling, the container setup
and the egress proxy need extra care. Say in the pull request what an attacker could try and which test covers it.

**Found a vulnerability? Please do not open an issue.** Follow [SECURITY.md](SECURITY.md).

## AI-assisted contributions

Welcome. You are responsible for what you submit: read it, run it, and be able to explain it.

By contributing you agree that your work is licensed under the [MIT License](LICENSE).
