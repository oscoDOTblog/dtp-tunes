# Deployment automation (hybrid GitHub CI + Ubuntu cron)

Production is updated automatically, with CI as the quality gate and cron as
the delivery mechanism. **Nothing in this repository deploys itself** — the
cron/CD logic lives in the separate automation repository
[oscoDOTblog/dtp-k4](https://github.com/oscoDOTblog/dtp-k4)
(see its `docs/DTP_TUNES_CRON.md` for full setup and troubleshooting).

## How it works

1. **CI gate (this repo):** every PR and push to `main` runs
   [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) —
   "DTP Tunes CI": backend `pytest`, web `typecheck`, and a web production
   build on GitHub-hosted runners.
2. **CD (automation repo):** a cron job on the Ubuntu server runs
   `scripts/dtp-tunes-deploy.sh` every five minutes. It:
   - fetches `origin/main` in the existing production checkout
     (`~/apps/dtp/dtp-tunes` — never re-clone or relocate it);
   - refuses to deploy if the tree is dirty, history diverged, or a deploy is
     already running (`flock`);
   - **fails closed** unless the exact remote `main` SHA has a completed,
     successful `push` run of the workflow named `DTP Tunes CI` (queried via
     the `gh` CLI — that's why the workflow name and triggers in `ci.yml`
     must not change casually);
   - fast-forwards the checkout and runs `make prod-deploy`
     (config preflight → Compose build/up → `/health` gate);
   - records the last successful SHA under `~/.local/state/dtp-tunes-deploy/`
     and skips no-op ticks.

## Practical consequences for this repo

- **Do not add a deploy job to `.github/workflows/`** — CI only checks here;
  deployment is deliberately external to the application repository.
- The workflow name `DTP Tunes CI`, its `push: branches: [main]` trigger, and
  the `backend`/`frontend` jobs are load-bearing for the CD gate.
- `main` should only ever contain CI-green commits; once branch protection is
  enabled in the automation-repo setup, PRs are the normal way in.
- Manual deploys (`make prod-deploy`) still work, but cron ticks run on their
  own schedule — coordinate manually or pause the cron entry first if you are
  mid-repair (see the automation repo's doc).
- `make prod-deploy` removes containers for services that are no longer in the
  Compose files, so deleting a service also stops it in production. Named
  volumes are kept.
- Never run `sudo git pull` in the production checkout. It leaves root-owned
  directories that Git cannot clean up later, and stale source files then end
  up in the Docker build.
- There is **no automatic rollback**: a failed deploy keeps the previous
  running containers only if Compose kept them up; check `make prod-ps` and
  logs, then fix forward.
