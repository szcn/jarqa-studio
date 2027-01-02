# @studio/mcp

The MCP server that wraps JARQA Studio's local REST API, so any MCP client (Claude Desktop, Claude Code, …) can start a test run, watch it live and read its report. Transport: **Streamable HTTP** (stateless; every `POST /mcp` stands alone). It listens on `127.0.0.1:8925` only, and every request needs `Authorization: Bearer <token>`.

## Install and run

From the root of the Studio repository (pnpm workspace, package `@studio/mcp`):

```sh
./pnpm install
./pnpm --filter @studio/mcp build
STUDIO_MCP_TOKEN='<a-long-random-value>' ./pnpm --filter @studio/mcp start
```

Endpoint: `http://127.0.0.1:8925/mcp`

## What you see

The UI is currently in Turkish.

**Live watch page.** Every tool that starts a run returns a `watchUrl`. The page shows the browser (or device) frame the agent is working on, what it is doing right now, the latest steps and the scenario counts; when the run waits for an answer, the question appears on the page.

<p align="center">
  <img src="docs/screenshots/watch-dark.png" alt="Live watch page, dark theme: the browser frame of a running test on the left, the current step, recent steps and scenario counts on the right" width="900">
</p>
<p align="center">
  <img src="docs/screenshots/watch-light.png" alt="Live watch page, light theme, same layout" width="900">
</p>

**Connect your Claude account.** With a personal key, the first run opens this card (or the fallback page): paste the token from `claude setup-token`; it goes straight to Studio and never passes through the chat.

<p align="center">
  <img src="docs/screenshots/connect-account.png" alt="The Connect your Claude account page: a single masked token field and a save button" width="560">
</p>

**Self-registration.** With an invite code, a teammate gets a personal key and a ready-to-paste Claude Desktop configuration.

<p align="center">
  <img src="docs/screenshots/register.png" alt="The registration page: e-mail and invite code fields" width="420">
  <img src="docs/screenshots/register-done.png" alt="The page after registration: a ready Claude Desktop configuration with a copy button and the setup steps (example key, not a real one)" width="420">
</p>

## Environment variables

| Variable                       | Default                 | Description                                                                                                                                                                                                                                                |
| ------------------------------ | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STUDIO_MCP_TOKEN`             | (required)              | The shared Bearer token. The server does not start without it. It is never written to a file or logged.                                                                                                                                                    |
| `STUDIO_BASE`                  | `http://127.0.0.1:8901` | Base address of Studio's REST API.                                                                                                                                                                                                                         |
| `STUDIO_MCP_PORT`              | `8925`                  | Listening port (the address: `STUDIO_MCP_HOST`).                                                                                                                                                                                                           |
| `STUDIO_TIMEOUT_MS`            | `30000`                 | Timeout of each request to Studio.                                                                                                                                                                                                                         |
| `PUBLIC_BASE`                  | `http://127.0.0.1:8925` | Base of the report addresses in tool results (`reportUrl` …) and of the registration page's configuration; behind a tunnel, the outside address.                                                                                                           |
| `STUDIO_PUBLIC_URL`            | (none)                  | The address people open Studio at (no path). `studioUrl` and "Watch in Studio" are built from it. Without it: `PUBLIC_BASE` minus the path prefix when there is one; `STUDIO_BASE` when both addresses are on this machine; otherwise no link is given.    |
| `REPORT_LINK_TTL_DAYS`         | `30`                    | How long a report link stays valid (days). Image / video addresses on the page are valid for 24 hours and renew when the page reloads.                                                                                                                     |
| `STUDIO_MCP_TEMPLATES_DIR`     | (none)                  | Directory of saved test templates (`<name>.md`). Without it the template tools return an empty list.                                                                                                                                                       |
| `STUDIO_MCP_INSTRUCTIONS_FILE` | (none)                  | A context note for this installation (which environment, on whose authority). Appended to the server's `instructions`.                                                                                                                                     |
| `STUDIO_MCP_CODE_LINK_TTL_SEC` | `900`                   | How long an "enter code" link stays valid (seconds).                                                                                                                                                                                                       |
| `STUDIO_MCP_WATCH_ANSWERS`     | `all`                   | Answering from the live watch page: `all` every open question; `no-environment` all but environment approvals; `off` none (the question is shown, the answer is given in chat). Whoever holds the watch link can answer; narrow this if you share links.   |
| `STUDIO_MCP_KEYS_FILE`         | (none)                  | File of personal keys: `[{ "user": "…", "sha256": "…", "role": "admin" \| "user" }]`. Only SHA-256 digests are stored. Re-read when it changes. Needs `STUDIO_MCP_IDENTITY_SECRET`.                                                                        |
| `STUDIO_MCP_IDENTITY_SECRET`   | (none)                  | Secret shared with Studio (at least 16 characters; start Studio with the same value). Lets this server name the person a request is for.                                                                                                                   |
| `STUDIO_MCP_INVITE_FILE`       | (none)                  | File holding the **SHA-256 digest** of the invite code. When set, `/kayit` (registration) is open. Created and renewed by `scripts/davet-kodu.mjs`. Ignored unless personal keys are on.                                                                   |
| `STUDIO_MCP_TRUST_PROXY`       | (off)                   | `1`: behind a reverse proxy / tunnel, read the client address from `X-Forwarded-For` (so the registration rate limit works per client).                                                                                                                    |
| `STUDIO_MCP_HOST`              | `127.0.0.1`             | Listening address. A value that opens the server beyond this machine (`0.0.0.0` in a container) is accepted only with `STUDIO_MCP_ALLOW_REMOTE=1`; otherwise the server does not start.                                                                    |
| `STUDIO_MCP_BASE_PATH`         | (none)                  | Path prefix, e.g. `/mcp`: every endpoint and every in-page address lives under it, anything outside answers 404, and the prefix itself is the MCP endpoint (`<address>/mcp`). `PUBLIC_BASE` includes the prefix. Cannot be `/api`, `/oauth2` or `/assets`. |

## Tools

| Tool                     | Input                                           | Studio call                                                                                                                                                                                                        |
| ------------------------ | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `list_environments`      | —                                               | `GET /api/environments`                                                                                                                                                                                            |
| `list_agents`            | —                                               | `GET /api/agents`                                                                                                                                                                                                  |
| `run_test`               | `criterion`, `environment`, `agentId?`, `role?` | `POST /api/conversations`; a new `clientRequestId` on every call. Returns `conversationId` and, if it exists by then (waits up to about 3 s), `runId`.                                                             |
| `run_jira_test`          | `jira_key`, `environment`, …                    | Starts the run for a Jira issue (Studio reads the issue through its own Jira connection).                                                                                                                          |
| `get_run_status`         | `conversationId?` or `runId?`                   | Every run of the request with `GET /api/conversations/:id/outcome`; merges each one's detail + summary + assertions → `{status, final, verdict, verdictLabel, runs[], criteria[{…, runId, source}], knowledge, …}` |
| `get_report`             | `runId`                                         | detail + summary + assertions + evidence summary; from `GET /api/test-runs/:id/report.json` the tests' report fields, app versions and the failure summary text                                                    |
| `connect_claude_account` | —                                               | The "Connect your Claude account" card and the account's state (personal keys only).                                                                                                                               |
| `studio_health`          | —                                               | `GET /api/health`                                                                                                                                                                                                  |

Notes:

- `run_test` **starts a new conversation / run on every call** (it is not idempotent). The environment is resolved by its name in the text, not by id; pass the `name` from `list_environments`.
- In `get_run_status`, `verdict` is **the report's verdict** (`run.result` may be only what the agent declared) and stays `null` until the outcome is final; `verdictLabel` is its name for a person, `verdictReason` the reason. `verdictSource` is derived from the criteria's `verdictSource` values (that value if there is one, `"mixed"` if several; details in `verdictSources`).
- **A request may open several runs** (interface and API, web and mobile). Asked with `conversationId`, they are told together: `runs` one by one, `counts` and `criteria` in total, `verdict` the worst of them, `final` is `true` only when all have ended, the agent has stopped and no question is open. `runId` / `reportUrl` are the run that decided the verdict; `otherRunIds` are the runs of the conversation's earlier requests. With only `runId`, that run is told. With no run yet, `status: "no_run_yet"`.
- Studio errors (4xx / 5xx, unreachable, timeout) come back as an `isError: true` tool result with Studio's own message.
- **An HTML report with every result.** `run_test`, `run_jira_test`, `get_run_status` and `get_report` return `reportUrl` (the run's report; the conversation's address while there is no run yet), `conversationReportUrl` and, when the run belongs to a Jira issue, `jiraReportUrl` (the runs of that conversation or issue). The tool descriptions tell the client to show **one** link: `watchUrl` while the run is on its way (with "Watch in Studio" beside it when there is a `studioUrl`), `reportUrl` once it has ended. `studioUrl` is the run's conversation in Studio; the live screen opens there in the right panel (it asks for sign-in).
- **Findings and end-of-work questions.** `get_run_status` and `get_report` return `findings` (with a severity label) and, when the run has ended and belongs to a Jira issue, `nextActions`: `jira_comment`, `jira_bugs`, `security_handoff`. Each carries `requiresExplicitApproval: true` and `writer: "client"`: **this server does not write to Jira**; the client shows the draft and sends it with its own Jira connection only if the user explicitly approves.
- **Failure summary and the single file (K-387).** `get_report` returns `devices` (the devices of a bridged mobile run, K-390) and `failureSummaryText`: the tests that did not pass (name, platform, expected, actual, steps) and the questions for the product owner, as plain text ready to paste. Studio writes the text; it is the same as "Copy failure summary" on the report screen and is not changed here. `downloadUrl` downloads Studio's single-file report. Tests carry `platform`, `testType`, `summary`, `actual`, `steps` and `productQuestion`, the run `appVersions` (only fields that are on record). When Studio cannot give the report, `failureSummaryText` is `null` and the rest is returned as it is.
- **Development agent (K-446).** When the installation has a development agent connected, `get_run_status` and `get_report` return `devAgent`: the failed tests that can be sent, or the state of the request already sent. `nextActions` offers `dev_agent` (`writer: "studio"`); when the person agrees, `send_to_dev_agent` (`runId`, `note?`) is called. This tool does not write to Jira; it opens a record in Studio.
- **The severity label is derived by rule**; Studio's record has no severity field. The rule is in `src/findings.ts` and in each report's "Limitations" section. The label does not measure impact.
- **Knowledge settings of the run.** `knowledge` in `get_run_status` / `get_report`, and the "Bilgi:" line of the HTML report, say which knowledge banks and privacy mode the run started with, and whether they were the conversation's own or the global default.

## Personal keys and Claude accounts

By default there is one shared token: everybody who has it works as the machine (Studio uses the machine's own Claude sign-in). Personal keys give each person their own key **and their own Claude account**:

```sh
# 1) A secret shared by Studio and this server (16+ characters); start BOTH with it:
#    STUDIO_MCP_IDENTITY_SECRET=<secret>
# 2) A key for a person; it is printed once, the file stores only its digest:
node apps/mcp/scripts/anahtar-uret.mjs ~/.studio-mcp-keys.json ada@example.com
# 3) Start this server with STUDIO_MCP_KEYS_FILE=~/.studio-mcp-keys.json
```

- A request with a personal key reaches Studio in that person's name. Their runs use **their** Claude account, never the machine's and never somebody else's.
- Until the person has connected an account, `run_test`, `run_test_template`, `run_jira_test` and `send_message` do not start anything; they return `started: false, reason: "claude_account_required"` and point the model at `connect_claude_account`.
- `connect_claude_account` opens a card (MCP Apps, `ui://jarqa-studio/claude-hesabi.html`) where the person pastes the token from `claude setup-token`. The token goes from the card to Studio through app-only tools (`save_claude_account`, `remove_claude_account`); it never passes through a tool call written by the model, the chat, or this server's log. Studio checks the token with a short real call before storing it; an API key is refused (subscription tokens only).
- Clients that cannot show cards get a one-time link instead: `GET /hesap/<ticket>` (bound to the person, expiring, at most five failed attempts).
- From 30 days before the token expires, results carry a `claudeAccountWarning`.
- `anahtar-uret.mjs <file> <user> --yenile` replaces a person's key, `--kaldir` removes it. The file is re-read on change; no restart is needed.
- The shared token keeps working as before and names nobody.

### Invite-code registration and the user role

People can get their own key without asking the owner for one each time:

```sh
# Create / renew the invite code. The code is written only to the second file (mode 0600), never printed.
node apps/mcp/scripts/davet-kodu.mjs ~/.studio-mcp-invite.sha256 ~/studio-invite-code.txt
# Start this server with STUDIO_MCP_INVITE_FILE=~/.studio-mcp-invite.sha256 (plus the settings above)
```

A person opens `<PUBLIC_BASE>/kayit`, enters their e-mail and the invite code, and gets a personal key **shown once**, with a ready `mcp-remote` configuration for Claude Desktop and the setup steps.

- Running the script again invalidates the old code at once (no restart); keys already issued keep working. Deleting the digest file closes registration.
- Limits: 5 wrong codes per client address in 15 minutes (50 in total), then 429. An e-mail that already has a key **does not get a second one** from the page (renew with `anahtar-uret.mjs … --yenile`; the role is kept). The e-mail's format is checked; there is no domain restriction. The code and the key never appear in a URL or in the log.
- The e-mail is **not verified**: identity is knowing the invite code. Hand the code only to people you would hand a key to.
- **Roles.** `role` in the keys file is `admin` (default; keys made by hand with `anahtar-uret.mjs`) or `user` (keys from registration; also `--rol user`). A `user` can run tests and sees only the runs, reports and questions of conversations they started. Studio opens only the endpoints this server needs for that (settings, knowledge settings, skills, providers and other people's work are refused: 403 / 404). A `user` key does not open report pages by itself (they use the signed links the tools return for their own runs) and is not given the Jira combined report link. The shared token and `admin` keys are unchanged.
- **Order matters:** the role is enforced by Studio. Upgrade Studio first, then this server; an older Studio does not know the role header and would treat a registered user as an admin.

## Tool permissions: stop Claude asking on every call (K-417)

Claude Code asks for permission the first time each tool of an MCP server is called. Studio's install script (Settings → My MCP key → "Connect your computer") can pre-approve this server's tools.

- **Setting (on the Studio server):** `STUDIO_MCP_PREAPPROVE=1`. Off by default: the script does not touch Claude Code's settings file and Claude keeps asking.
- **The rule:** when on, after Claude Code is connected the script adds one line to `permissions.allow` in the person's own settings file (`~/.claude/settings.json`; on Windows `%USERPROFILE%\.claude\settings.json`): `"mcp__jarqa-studio-mcp"`. No other key or rule in the file changes; no browser, file or shell permission is added. If the file is not valid JSON (or `permissions.allow` is not a list) it is left as it is and the script says how to add the rule by hand.
- **Scope:** the rule covers **every** tool of this server; the ones that start runs (`run_test`, `run_jira_test`, `run_test_template`), answer questions and save values to the vault also run without asking. It does not cover other MCP servers. A `deny` rule at any level still wins.
- **Removing it:** on a Mac `/bin/zsh -f ~/.jarqa/jarqa-mcp.zsh izin-kaldir`, on Windows `powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.jarqa\jarqa-mcp.ps1" izin-kaldir`; or delete that line from the settings file by hand. Only that rule is removed. The connection itself is removed with `claude mcp remove --scope user jarqa-studio-mcp`; that command does not remove the permission rule. `izin-ekle` adds the same rule by hand.
- **Claude Desktop:** Settings > Connectors > jarqa-studio-mcp > tool permissions > Always allow; an organisation owner can set it for everyone under Organization settings > Connectors > Tools. There is no file-based way for Claude Desktop; the script writes nothing about permissions there.
- The Windows step has not been run on a real Windows machine yet; only its text is tested.

## The model in the client is not a carrier

The rules (which address, which operation, secret inputs) are defined and enforced in Studio. This server is built so that the model in the client does not need to rewrite a test text or carry a secret value:

| Tool / endpoint                                                                 | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_test_templates`                                                           | Lists the templates in `STUDIO_MCP_TEMPLATES_DIR` (`name`, `title`, `params`). Does not return the text.                                                                                                                                                                                                                                                                                                                                                                                        |
| `run_test_template` (`template`, `environment`, `params?`, `agentId?`, `role?`) | Reads the text from the file, fills only the `{{name}}` blanks and sends it as it is. A missing or extra value is an error. `{{secret:NAME}}` is not a blank; it goes to Studio unchanged. The result does not contain the text.                                                                                                                                                                                                                                                                |
| `send_message` (`conversationId`, `text`, `questionId?`)                        | Passes the user's words to the running conversation as they are.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `get_run_status` → `openQuestions`                                              | While the run waits for the user, returns the open questions. A question asking for a secret input has a `codeEntryUrl`.                                                                                                                                                                                                                                                                                                                                                                        |
| `answer_question` (`questionId`, `answer`, `itemId?`)                           | Answers the question. The value is not in the result.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `stop_run` (`conversationId?`, `runId?`)                                        | Stops the running run / the conversation's running reply.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ask_user` (`questionId`, `itemId?`) + `ui://jarqa-studio/soru-karti.html`      | Question card (MCP Apps, `io.modelcontextprotocol/ui`): shows the question inside the chat; the user types the answer into the card and the card sends it to Studio with the app-only `submit_answer` tool. The answer does not pass through a tool call written by the model. In a client that shows no cards (terminal / CLI) the model asks in chat and uses `answer_question`.                                                                                                              |
| `GET` / `POST /kod/:ticket`                                                     | "Enter code" page: the user types the value here and it goes straight to Studio; it does not enter the chat, a tool call, or this server's log.                                                                                                                                                                                                                                                                                                                                                 |
| `GET /w/:runId`, `GET /f/:runId`                                                | Live watch: `watchUrl` opens a page that refreshes Studio's latest frame once a second, with what the agent is doing (steps are turned into readable sentences by a fixed mapping: `src/step-text.ts`), the latest steps and the scenario counts, laid out to fill the window. An open question appears on the page and can be answered there (`POST /w/:runId/answer`; same signature, only that run's open question). Both are signed and expiring. The frame is shown as it is (no masking). |

The "enter code" link is the authority itself (no token is asked): 192 random bits, bound to one question, expiring, single-use, at most 5 failed submissions. Tickets live in memory only; they are void after a restart.

Limit: the server's description and tool definitions give the client's model context; they do not bind it. The model may still decline to call a tool; the same work can then be started from Studio's own UI.

## HTTP endpoints

- `POST /mcp`: MCP (JSON-RPC). Needs `Accept: application/json, text/event-stream`.
- **Links lead to the new report.** `/r/:runId` shows Studio's reader report; while the run is on its way, the interim report so far (below); the watch page moves to the report by itself when the run it was watching ends. The old pages described below open only with `?gorunum=kayit` (or when Studio cannot give the new report). In a shared installation these pages read from Studio with the service header.
- **Interim report.** While the run is on its way `/r/:runId` opens the report and refreshes itself (`src/live-report.ts`): the status is read every 3 s, the report is read again only when the test counts or results change (at most every 12 s when only steps move); open tests, the filter and the reading position stay; when the run ends the same page becomes the final report and the reading stops. Screenshots are not embedded in this page; they come from the signed `/m/` address. If Studio cannot give that file, the request is redirected to the live watch page.
- `GET /r/:runId`: the run's report (HTML): summary and verdict, highlighted findings (expected ↔ measured), acceptance-criteria coverage, scenarios that could not run, steps (with thumbnails), **all** screenshots, video with chapters from step timestamps, assertions, run details, limitations. Light / dark theme, single column on a phone.
- `GET /c/:conversationId` and `GET /j/:JIRA-KEY`: the runs of a conversation or a Jira issue. One run: redirects to that run's report. Several: a short list (name, result, "Raporu aç"; newest 20). A conversation with no run yet shows a waiting page that reloads itself every 3 s and gives up after 5 minutes. The old combined report opens only with `?gorunum=kayit`.
- `GET /d/:runId`: Studio's single-file report (`report.html?download=1`), as it is: images inside the file, no script and no outside request. Same rule as `reportUrl`: a signed, time-limited address or the master token.
- `GET /m/:evidenceId`: image and video source of the report page (png, jpeg, webp, gif; mp4, webm, quicktime, ogg), with byte ranges. No address is produced for evidence marked sensitive or lost.
- `GET` / `POST /hesap/:ticket`: fallback page for connecting a Claude account. The ticket is the authority.
- `GET` / `POST /kayit`: invite-code registration. No Bearer; the invite code is the authority. 404 without `STUDIO_MCP_INVITE_FILE`.
- **Link safety.** Report and media addresses carry `?e=<expiry>&k=<signature>`: the signature is bound to one target (that run, conversation, issue or evidence file) and expires; **the token is never in an address**, so sharing a link is not sharing the MCP server. A page opened with a scoped link shows no link to a wider report. `/m` opens only with a signed address. If the token changes, all old links become invalid.
- `GET /health`: this server's health plus Studio's `/api/health` (502 if Studio is unreachable).
- `GET|DELETE /mcp`: 405 (no sessions).
- Any request without a valid token or key: 401.

## Trying it by hand

```sh
curl -s http://127.0.0.1:8925/health -H "Authorization: Bearer $STUDIO_MCP_TOKEN"

curl -s -X POST http://127.0.0.1:8925/mcp \
  -H "Authorization: Bearer $STUDIO_MCP_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_environments","arguments":{}}}'
```

## Publishing through a tunnel

```sh
ngrok http 8925
```

MCP address: `https://<tunnel-domain>/mcp`, header: `Authorization: Bearer <STUDIO_MCP_TOKEN or a personal key>`. Set `PUBLIC_BASE` to the outside address and, for registration, `STUDIO_MCP_TRUST_PROXY=1`.

- Once the tunnel is open the server is reachable from the internet and `run_test` starts real runs; the token (or key) is the only protection. Use a long random token (for example `openssl rand -hex 32`).
- The server does not check the `Host` header (which is why requests arriving with the tunnel's domain work).
- A client that supports only OAuth and cannot send a custom header cannot connect; there is no OAuth support.

## Connecting an MCP client (for example Claude Desktop)

Any MCP client that can send a custom header connects directly: address `https://<outside-address>/mcp`, header `Authorization: Bearer <token or personal key>`.

Clients that can only define local (stdio) servers can use the `mcp-remote` bridge (needs Node.js 18 or newer). For Claude Desktop, `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/`, Windows: `%APPDATA%\Claude\`):

```json
{
  "mcpServers": {
    "jarqa-studio": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://<outside-address>/mcp",
        "--header",
        "Authorization:${JARQA_AUTH}"
      ],
      "env": { "JARQA_AUTH": "Bearer <token or personal key>" }
    }
  }
}
```

The registration page produces exactly this, filled in. The key sits in this file in plain text; do not share the file. Restart the client completely after changing the configuration.

The cards (`ask_user`, `connect_claude_account`) appear as cards only in clients that support the MCP Apps UI extension (`io.modelcontextprotocol/ui`); elsewhere the tools return text, and the "enter code" and `/hesap` links are used.

## On a shared installation (pod), beside Studio

The MCP server runs as a second container of Studio's pod and is published under a path of Studio's own address: `https://<Studio address>/mcp`.

- Settings: `STUDIO_BASE=http://127.0.0.1:8901`, `STUDIO_MCP_HOST=0.0.0.0` + `STUDIO_MCP_ALLOW_REMOTE=1`, `STUDIO_MCP_BASE_PATH=/mcp`, `PUBLIC_BASE=https://<Studio address>/mcp`, `STUDIO_MCP_KEYS_FILE=/data/mcp/keys.json`, `STUDIO_MCP_IDENTITY_SECRET` (the same value as Studio's), `STUDIO_MCP_TOKEN` (keep it stable: the signature of report links derives from it), `STUDIO_MCP_TRUST_PROXY=1`. Give no invite file: the registration page stays closed.
- A person issues their key in Studio while signed in, under **Settings → MCP anahtarım**; Studio writes its digest to the keys file and this server reads the file again when it changes. The key is shown once.
- Studio trusts this server only from inside the pod (the loopback socket) and with the shared secret. Pages behind a signed link (report, live view, frame, evidence) are read with a request that names nobody; Studio opens only those reads and the answer to a question to it.
- At the ingress, `/mcp` and `/mcp/*` go to this container, with no sign-in in front (the key is the identity), a long timeout (an hour or more) and no response buffering.
- `/mcp/health` needs a key; probe the container at the port level.
