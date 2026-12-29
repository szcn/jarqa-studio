# Contributing to JARQA Studio

Thanks for taking the time. Bug reports, documentation fixes and pull requests are welcome.

## Before you start

- For a larger change, open an issue first so we can agree on the approach.
- Security issues: please do **not** open a public issue; see [`SECURITY.md`](SECURITY.md).
- Read [`docs/PRODUCT.md`](docs/PRODUCT.md) (product rules) and
  [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) once; most review comments point back to them.

## Development setup

```bash
git clone https://github.com/szcn/jarqa-studio.git
cd jarqa-studio
./pnpm install            # the repo pins its own pnpm; no global install needed
./pnpm typecheck && ./pnpm lint && ./pnpm test
./pnpm dev                # server + web; ./pnpm target-app starts the bundled demo app
```

Node.js 26 or newer. macOS is the main development platform. CI requires the test suite to pass on Linux (Ubuntu); a separate macOS workflow runs on every push to main, nightly and on demand.

## Ground rules

- **No fake runs.** Runtime code never mocks an answer, invents agent activity, screenshots or
  metrics. When something is not connected, the UI says so.
- **The verdict comes from evidence.** Agents act and collect evidence; the server's
  deterministic checks decide pass or fail. Do not add a path where the model's claim becomes
  the result.
- **External writes need approval.** Anything that writes outside the workspace (Jira, an
  environment under test) stays behind an explicit, visible approval step.
- **A test for every behaviour change.** Tests must not call a real model, a real Claude
  account or the network; use the fixtures in `tests/fixtures/` (target app, Jira mock).
- **No secrets or real data** in code, tests, fixtures, skills or docs. The repository ships
  with no test data, accounts or knowledge-base content and must stay that way.
- Code, identifiers and commit messages are in English. User-facing text may be localized.

## Pull requests

1. Fork, create a branch, make the change with tests.
2. Run `./pnpm typecheck`, `./pnpm lint` and `./pnpm test` (and `./pnpm test:e2e` if you
   touched the browser flow).
3. Update `CHANGELOG.md` under **Unreleased** and the docs the change touches.
4. Open the pull request with a short description of what changed and why.

By contributing you agree that your contribution is licensed under the MIT License of this
project.
