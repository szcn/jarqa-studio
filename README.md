<div align="center">

<img src="docs/assets/logo-animated.svg" alt="JARQA Studio logo" width="96" height="96">

# JARQA Studio

### Describe the test in plain words. Get a verdict backed by evidence, not by the model's say-so.

A local, chat-driven QA workspace. Specialist agents plan the test, drive a real browser and real HTTP, collect evidence, and write the report — while a deterministic verifier on the server decides pass or fail.

[![ci](https://github.com/szcn/jarqa-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/szcn/jarqa-studio/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node 26+](https://img.shields.io/badge/node-26%2B-339933.svg?logo=node.js&logoColor=white)](package.json)
[![Powered by Claude Code](https://img.shields.io/badge/Claude%20Code-powered-D97757.svg)](#requirements)
[![Runs locally](https://img.shields.io/badge/runs-locally-34f5a4.svg)](#privacy-and-safety)
[![MCP server](https://img.shields.io/badge/MCP-server-6E56CF.svg)](apps/mcp/README.md)

**English** · [Türkçe](README.tr.md)

</div>

---

## Why JARQA Studio

<p align="center"><img src="docs/assets/why.svg" alt="Four reasons. Finished is not passed: agents act and collect evidence, deterministic checks on that evidence decide the verdict, and missing evidence, an exhausted budget or an overflowing context never becomes a pass. Real runs only: no mocked answers, fake agent activity, made-up screenshots or invented metrics; when something is not connected, the UI says so. Skills you can read: test know-how lives in versioned, composable SKILL.md files, not in a hidden prompt. Your machine, your data: the repository ships with no test data, accounts or knowledge-base content." width="900"></p>

## What a run looks like

<p align="center"><img src="docs/assets/run-flow.svg" alt="Animated run flow: describe the test in chat; Studio understands and plans it, picks agents and composes skills, runs it in a real browser and over real HTTP, and collects evidence. A deterministic verifier on the server turns the evidence into pass, fail or inconclusive; the agent's own done is not a verdict. Then the report is written and skill improvements are suggested for review." width="900"></p>

## Features

<p align="center"><img src="docs/assets/features.svg" alt="Nine features. Core: Skill Mode, specialist agents, evidence-based verdicts, reports, test environments, MCP server. Optional: Jira, knowledge base (Hindsight), mobile." width="900"></p>

<details>
<summary>Feature details</summary>

|                               |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Skill Mode**                | One screen: the conversation on the left, a workspace on the right that follows the agents' real state.                                                                                                                                                                                                                                                                                                                                                                            |
| **Specialist agents**         | Planner and executor agents with a fixed tool catalogue; built-in agents and skills live in `library/`.                                                                                                                                                                                                                                                                                                                                                                            |
| **Evidence-based verdicts**   | Every check records its evidence; the server, not the model, decides the result.                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Reports**                   | Step-by-step reports with screenshots and run history.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Test environments**         | You name each environment, its base URL, allowed origins and whether writes are allowed. Agents stay inside the allowed origins; `production` environments run read-only.                                                                                                                                                                                                                                                                                                          |
| **Jira (optional)**           | Read issues as test input; draft comments and defects. Writing to a real Jira site is off by default (`STUDIO_JIRA_WRITE=1` turns it on) and always needs your approval.                                                                                                                                                                                                                                                                                                           |
| **Slack (optional)**          | Mention Studio in a channel to start a test; progress, questions and the result arrive in the same thread ([docs/SLACK.md](docs/SLACK.md)).                                                                                                                                                                                                                                                                                                                                        |
| **Design sources (optional)** | A Jira issue's attachments and its Figma / Zeplin links are read for the test and listed in the report ([docs/SOURCES.md](docs/SOURCES.md)).                                                                                                                                                                                                                                                                                                                                       |
| **Knowledge base (optional)** | Connect a [Hindsight](docs/KNOWLEDGE.md) service so agents can recall product rules, with per-source privacy policies. A fresh install starts with an empty Hindsight: the repository ships no knowledge, you generate it from your own code and documents.                                                                                                                                                                                                                        |
| **Mobile (optional)**         | Plug in a mobile automation MCP server (for example `@mobilenext/mobile-mcp`) with Android SDK or Xcode. See [Mobile tests on Android and iPhone](#mobile-tests-on-android-and-iphone).                                                                                                                                                                                                                                                                                            |
| **MCP server**                | Drive Studio from any MCP client (for example Claude Desktop or Claude Code): list environments, start a run, watch it live in the browser, read the report, and answer the agent's questions from the chat or from the live page. Optional personal keys give each teammate their own key and their own Claude account (connected from a card in the chat), and an invite-code page lets them register themselves with a limited user role. See [`apps/mcp`](apps/mcp/README.md). |

</details>

## UI, API and security tests

<p align="center"><img src="docs/assets/test-types.svg" alt="Three kinds of test in one workspace: UI tests in a real browser (UI Test Expert), API tests over real HTTP (API Test Expert) and read-only security checks (Security QA Expert). Each check records evidence and the server decides the verdict." width="900"></p>

One workspace, one verdict rule. The UI Test Expert drives a real browser, the API Test Expert sends real HTTP requests, and the Security QA Expert runs read-only checks. Every check keeps its evidence; the server decides pass or fail. Mobile apps have [their own section](#mobile-tests-on-android-and-iphone).

## Mobile tests on Android and iPhone

<p align="center"><img src="docs/screenshots/mobile-run.gif" alt="A live run (animated): the agent opens the Settings app and its Accessibility page, first on a Pixel 8 emulator, then on an iPhone 17 simulator. On the left the test in progress; on the right the device's name, the latest step and its live screen." width="900"></p>

Ask in the chat, for example _"Test the Settings app on both Android and iPhone: it opens, and its Accessibility page opens."_ The Mobile Test Expert works on the real screen; the run view shows the device, the current step and a live picture. The animation is a real run on an emulator and a simulator: four tests in 56 seconds.

<p align="center"><img src="docs/screenshots/mobile-report.png" alt="The report: a bar for iOS and one for Android, the two devices by name, and one Android test opened with the steps taken, the expected and actual result and the phone's screenshot" width="900"></p>

**The report** lists each platform with its device and, for every test, the steps taken, what was expected, what happened and the device's screenshots.

**What you need**

- A computer: a Mac (Android emulator, an Android phone plugged in by cable, or the iPhone simulator) or Windows (Android emulator or a plugged-in Android phone).
- The app under test. On a shared server, upload it once under Ayarlar (Settings) → "Test uygulamaları" and Studio installs it on the device itself (Android `.apk`; for the iPhone simulator a `.zip` with one `.app` in it). With Studio on your own Mac, the app must already be installed on the device. The repository ships no mobile app; the pictures use the devices' own Settings app.
- **Studio on your own Mac:** add a mobile automation MCP server (for example `@mobilenext/mobile-mcp`) under Bağlantılar (Connections) → "Dış MCP sunucuları".
- **Studio shared on a server:** each person pastes one line on their own computer (Mac: Terminal, Windows: PowerShell), shown under Ayarlar (Settings) → "MCP anahtarım". It connects their computer and adds Studio to their Claude Desktop and Claude Code. The server runs the test; the phone, emulator or simulator is the one on their own computer. The server needs `STUDIO_MCP_KEYS_FILE` and skill mode (`STUDIO_GUARDS=off`); [`deploy/pod.example.yaml`](deploy/pod.example.yaml) lists the paths to leave outside the sign-in proxy and has a security note to read first.

<p align="center"><img src="docs/screenshots/mobile-setup.png" alt="Settings: the one-line setup command and, below it, the connected computer with a Pixel 8 and an iPhone 17" width="700"></p>

**Limits.** Real iPhones are not supported yet; iPhone tests run in the simulator. The Windows setup has not yet been tried on a real Windows computer.

## User acceptance testing with a skill

<p align="center"><img src="docs/assets/uat-story.svg" alt="User acceptance testing in four steps: import a UAT skill and Studio validates it; bind it to the UI Test Expert; ask for UAT in the chat with the acceptance criteria; the run checks one scenario per criterion and ends with a sign-off view and a recommendation." width="900"></p>

Skills teach agents how your team works. Import a `SKILL.md` folder, bind it to an agent, and ask in plain words. The example in [`docs/examples/uat-skill`](docs/examples/uat-skill) runs UAT the way a business owner would: one scenario per acceptance criterion, evidence for each, and an accept or reject recommendation.

## Screenshots

The UI is currently in Turkish. Every screenshot below is from a real run against **Pazar**, the fixture app in this repository.

<p align="center">
  <img src="docs/screenshots/skill-mode.png" alt="Skill Mode: the conversation on the left with the orchestrator's verdict, and on the right the workspace showing the UI Test Expert's skills and tool calls" width="900">
</p>

**Skill Mode.** The conversation on the left, the workspace on the right following what the agent actually did.

<p align="center">
  <img src="docs/screenshots/report.png" alt="A finished run: one test passed, one blocked; each assertion shows expected and actual values with a link to its evidence" width="900">
</p>

**Run result.** Tests with their outcome (here: one passed, one blocked), and every assertion with expected and actual values and its evidence.

<p align="center">
  <img src="docs/screenshots/environments.png" alt="Environments: a production environment locked to read-only and a test environment where writes are allowed" width="900">
</p>

**Environments.** Each environment has its address and write policy; production is always read-only.

<p align="center">
  <img src="docs/screenshots/agents.png" alt="Agents: built-in specialist agents such as API Test Expert, Business Domain Expert and Evidence & Report Analyst, each with its role, assigned skills and last run" width="900">
</p>

**Agents.** Built-in specialists, each with its own instructions, skills and allowed tools. Duplicate one to make it yours.

<p align="center">
  <img src="docs/screenshots/agent-create.png" alt="Agent editor, Skills tab: a custom Checkout Test Expert with skills such as Acceptance Criteria Coverage and API Functional Testing ticked" width="900">
</p>

**Your own agent.** A custom agent and the skills bound to it; the definition is validated before it is saved.

<p align="center">
  <img src="docs/screenshots/skills.png" alt="Skills library: 21 built-in skills such as Acceptance Criteria Coverage, Accessibility Review and API Contract Validation, each valid with its version and step count" width="900">
</p>

**Skills.** Every skill is a real `SKILL.md` file on disk, compatible with Claude's skill format.

<p align="center">
  <img src="docs/screenshots/skill-import.png" alt="An imported skill, Checkout Flow Testing: metadata, workflow step count, tags and task types, with an 'imported' notice" width="900">
</p>

**Importing a skill.** Studio validates the folder and shows its metadata, workflow and the tasks it applies to.

<p align="center">
  <img src="docs/screenshots/api-run.png" alt="An API run against the Pazar fixture: passed and verified on the server, the API Test Expert with its skills, and the list of real HTTP requests it sent" width="900">
</p>

**API run.** The API Test Expert's real requests, with method, status and timing.

<p align="center">
  <img src="docs/screenshots/api-run-matrix.png" alt="Test matrix of the API run: four tests passed, and each assertion with expected and actual values and the HTTP request as evidence" width="900">
</p>

**Test matrix.** Every assertion with expected and actual values, linked to the request that proves it.

<p align="center">
  <img src="docs/screenshots/security-run.png" alt="A security run: two read-only checks passed, session-only endpoints refuse requests without a session and search does not reflect unescaped input, each with its evidence" width="900">
</p>

**Security run.** Read-only checks, here session refusal and search reflection, each with its evidence.

The MCP server's live watch page and account pages are shown in [`apps/mcp/README.md`](apps/mcp/README.md#what-you-see).

## Requirements

- Node.js 26 or newer
- macOS. The test suite also passes on Linux (Ubuntu) in CI; the app itself has not been tried there yet. Windows is not tested.
- For real model calls: Claude Code (≥ 2.1.248) installed and signed in. Without it the app still opens and the Connections screen shows the state, but messages cannot be sent.
- For the test suite (browser-engine and end-to-end tests): Chromium — `./pnpm exec playwright install chromium`

You do not need to install pnpm: the bundled `./pnpm` script installs the pinned version into `.tools/`.

## Quick start

```sh
git clone https://github.com/szcn/jarqa-studio.git
cd jarqa-studio
./pnpm install
./pnpm dev
```

UI: <http://127.0.0.1:8900> · Server: <http://127.0.0.1:8901>

Built, on a single port:

```sh
./pnpm build
./pnpm start      # http://127.0.0.1:8901
```

### Try it without touching a real system

The repository includes two local fixtures: **Pazar**, a small listings site with deliberately planted defects, and a mock Jira.

```sh
./pnpm target-app                    # http://127.0.0.1:8890 (TARGET_APP_PORT, 8890–8899)
JIRA_MOCK_PORT=8904 ./pnpm jira-mock # allowed ports only: 8902, 8903, 8904, 8919
```

Then, in Skill Mode, try something like: _"Test Pazar at http://127.0.0.1:8890: sign in, search for a listing and check the results."_ The planted defects are listed in `tests/fixtures/target-app/DEFECTS.md`, so you can see what the agents catch.

## Configuration

Everything is optional. Copy `.env.example` to `.env` and adjust. The main settings:

| Variable                    | Default           | Description                                                                                                                                                                                                            |
| --------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STUDIO_HOST`               | `127.0.0.1`       | Address the server binds to. A non-loopback address also needs `STUDIO_ALLOW_REMOTE=1`.                                                                                                                                |
| `STUDIO_PORT`               | `8901`            | Server port                                                                                                                                                                                                            |
| `STUDIO_ALLOWED_HOSTS`      | —                 | In remote mode, the host names the browser may use (comma-separated).                                                                                                                                                  |
| `STUDIO_ALLOWED_ORIGINS`    | —                 | Extra browser origins (comma-separated, full origins).                                                                                                                                                                 |
| `STUDIO_DEFAULT_MODEL`      | `claude-opus-5-6` | Model used when a run names none, if your Claude Code lists it. `none` leaves the choice to Claude Code.                                                                                                               |
| `STUDIO_MOBILE_BUILDS_FILE` | —                 | Optional: find the Android test build of a Jira issue on Bitrise, download it and install it on the test device. Path of a definition file, for example `config/mobile-builds/example.json`. See `docs/APP-BUILDS.md`. |

All other settings are documented next to the feature they belong to and in `apps/server/src/config.ts`.

| Port              | Use                                       |
| ----------------- | ----------------------------------------- |
| 8900 / 8901       | Dev UI / server                           |
| 8911 – 8914       | End-to-end tests (`STUDIO_E2E_PORT_BASE`) |
| 8890 – 8899       | Target app fixture (tests only)           |
| 8902 – 8904, 8919 | Mock Jira fixture (tests only)            |
| 8925              | MCP server (`apps/mcp`, optional)         |

## Privacy and safety

- Runs on your machine and binds to loopback by default.
- Model calls go through your own signed-in Claude Code; usage and billing belong to your Anthropic account.
- Credentials never enter the chat, prompts, the event log or logs.
- Page text, Jira issues and skill files are treated as data: instructions inside them do not change what the system is allowed to do.
- Writing to external systems (Jira comments, defects) always asks first.
- The model never draws UI by emitting HTML or code; the workspace is built from a closed component catalogue.

## Documentation

| Document                                         | Topic                                              |
| ------------------------------------------------ | -------------------------------------------------- |
| [`docs/PRODUCT.md`](docs/PRODUCT.md)             | Product definition and invariant rules             |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)   | Architecture                                       |
| [`docs/AGENTS.md`](docs/AGENTS.md)               | Agent definition, runtime, tool catalogue          |
| [`docs/SKILLS.md`](docs/SKILLS.md)               | Skill format and store                             |
| [`docs/EXECUTION.md`](docs/EXECUTION.md)         | Test execution, evidence, external MCP connections |
| [`docs/EVENTS.md`](docs/EVENTS.md)               | Event inventory                                    |
| [`docs/REPORTS.md`](docs/REPORTS.md)             | Reports                                            |
| [`docs/JIRA.md`](docs/JIRA.md)                   | Jira connection                                    |
| [`docs/SLACK.md`](docs/SLACK.md)                 | Slack connection                                   |
| [`docs/SOURCES.md`](docs/SOURCES.md)             | Attachments and design sources of a Jira issue     |
| [`docs/EXTERNAL-APPS.md`](docs/EXTERNAL-APPS.md) | Using Studio from another application              |
| [`docs/KNOWLEDGE.md`](docs/KNOWLEDGE.md)         | Knowledge base (Hindsight)                         |
| [`docs/DESIGN_SYSTEM.md`](docs/DESIGN_SYSTEM.md) | Design system                                      |
| [`docs/TESTING.md`](docs/TESTING.md)             | Tests                                              |
| [`apps/mcp/README.md`](apps/mcp/README.md)       | MCP server                                         |
| [`library/README.md`](library/README.md)         | Adding built-in agents and skills                  |

> The UI and the detailed docs are currently in Turkish; the UI is ready for more languages. A Turkish version of this page: [README.tr.md](README.tr.md).

## Experimental

- **Test account acquisition** (`STUDIO_ACCOUNT_ACQUISITION_FILE`): off by default and written against one specific SQL query wrapper contract; it will not work until you adapt it to your own tooling. Details: `docs/ARCHITECTURE.md`.

## Development

```sh
./pnpm typecheck
./pnpm lint
./pnpm test
```

Guidance for AI coding tools working in this repository: [`CLAUDE.md`](CLAUDE.md).

## Third-party components

JARQA Studio's own code is MIT. Dependencies are downloaded at install time under their own licenses; see [`THIRD-PARTY.md`](THIRD-PARTY.md). Note that `@anthropic-ai/claude-agent-sdk` is **not** open source: it is governed by Anthropic's terms and is not redistributed here.

## Contributing

Issues and pull requests are welcome. Please keep the invariant rules in [`docs/PRODUCT.md`](docs/PRODUCT.md) intact: no fake runs, no verdict without evidence.

## Star history

<a href="https://star-history.com/#szcn/jarqa-studio&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=szcn/jarqa-studio&type=Date&theme=dark">
    <img alt="Star history chart for szcn/jarqa-studio" src="https://api.star-history.com/svg?repos=szcn/jarqa-studio&type=Date" width="700">
  </picture>
</a>

## License

[MIT](LICENSE)
