# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Jira: fewer questions. When an issue has no acceptance criteria the agent derives them from
  the issue and runs without asking; the derived criteria are listed on the issue card in the
  conversation and are marked as the agent's inference in the report. The agent picks the
  environment among the registered ones (`JiraEnvironmentMatch.basis`: named, issue, only) and
  the account by its name in that environment's vault; a value never reaches it. Questions are
  left for what only the person can answer.

- The report opens while a run is still on its way and refreshes itself. The `/r/<run>` link
  from the MCP server shows the interim report with a "run in progress" strip (the agent's
  current step, how many tests have ended); finished tests are added without losing the open
  tests, the filter or the reading position, and the same page becomes the final report when
  the run ends. Studio's own report page fills in during the run as well. Tool results carry
  `studioUrl`, the watch page and the interim report have "Watch in Studio"
  (`STUDIO_PUBLIC_URL`), and the start page lists the person's own conversations that are
  working now. A run cut off by the infrastructure now ends its watch page.

- Shared installation: a second role beside the administrator. `STUDIO_DEFAULT_ROLE=tester`
  switches roles on: the people of `STUDIO_ADMINS` are administrators, everybody else who signs
  in runs web and mobile tests in their own conversations and changes nothing the installation
  shares (environments, vaults, connections, saved agents and skills, knowledge sources, the
  shared device). A refusal is 403 `role_forbidden`. An administrator can stop somebody else's
  run and save somebody else's valid draft. `GET /api/me` tells the role and
  `capabilities.sharedWrite`. Without the setting nothing changes. The role is a workflow
  boundary, not a security boundary: an agent with a shell is not held by it.
- Screens for that role: a tester does not see the Connections page, reads Environments,
  Knowledge, Agents and Skills without the write controls, deletes only their own test apps
  (`TestApp.canDelete`) and is not asked to approve a save. An administrator sees Stop on
  somebody else's run and Save on their valid draft. The top bar shows the role. Without the
  setting no screen changes.

- Jira: the credential kind of a Cloud connection is found automatically. When a connection is
  added, its token is changed or it is checked, and the stored kind is rejected, the other kind
  (classic on the site, scoped through the Atlassian gateway) is tried once; if it connects, the
  connection switches kind and keeps its id, label, field mappings and settings. The token goes
  only to the site itself and to the gateway path of that site's cloud id.
- Jira: a site that is deleted and added again gets its old conversations back. Rows left behind
  by the deleted connection are re-linked when the issue address matches the new connection's
  site exactly, both when a connection is added and once at start-up.

- Environments page: each environment has a vault section. It lists the entry names and their
  count, adds or changes an entry (with a warning when the name exists), deletes one after a
  confirmation that names it, and can write the same entry to other environments at once,
  telling the result per environment. A name ending in `_user` is marked as open to the agent
  and the report. A value is never shown, never comes back from the server and is kept nowhere
  in the browser. No new endpoint.
- Shared installation with administrators (`STUDIO_ADMINS`): only an administrator, signed in on
  the web, writes to an environment's vault or deletes from it; anybody else gets 403. Everybody
  still sees the entry names, and everybody's runs use the values. A password that somebody else
  gives on a question card reaches that run only and never replaces the vault's; the card says so
  first. `GET /api/me` tells the page (`capabilities.vaultWrite: false`). Nothing changes where no
  administrator is named, or locally.

- Memory-aware admission: where the container has a memory limit (cgroup), a new test run starts
  only while the memory in use (`memory.current` minus the page cache nobody has mapped), plus
  what was set aside
  for runs that have just started, plus the run's estimate stays under
  `STUDIO_MEMORY_ADMIT_PERCENT` (85 by default, 0 switches it off) of the limit. Otherwise it
  waits in the run queue, and the queue says why (`queue.reason`: `slots` or `memory`). With no
  run at all a run always starts; without a known limit only the counts apply. Estimates:
  `STUDIO_RUN_MEMORY_MB` (700), `STUDIO_AGENT_MEMORY_MB` (200), both from a measurement in a
  4 CPU / 8 GiB container (one run held 416–445 MB, 540 MB at its peak). An agent run waits up
  to ten minutes for memory.
- `GET /api/system/capacity` (also under the read key's door): memory, budget, live and queued
  runs, processes by kind with their memory, CPU pressure and the limits the server actually
  read. Numbers only.
- While the model provider retries a throttled call, the chat shows "Model yoğun, bekleniyor
  (deneme k / n)" on the answer in progress, and the turn's silence watchdog no longer ends it.
- When a call is refused because the Claude usage limit is used up, the error says when it
  resets, and a test run that was live ends with that cause, named at the top of its report
  (`environmentIssue.code = usage_limit`). Nothing waits and nothing is refused.

- The knowledge explorer shows what each source found as soon as it answers ("3 / 10 banka yanıt
  verdi"). A stop, the time limit or a lost connection keeps what was found, and only the
  sources that did not answer can be asked again. `POST /api/knowledge/explore` answers line by
  line when asked with `accept: application/x-ndjson`.
- `GET /api/knowledge/gateway/searches` (also under the read key's door): how long the last 100
  searches took, per source, and how much of it was waiting. No question, no content.

### Changed

- Knowledge searches take turns: the question of a person at the screen goes before the agents',
  and questions advance source by source instead of first come, first served; among equals the one
  that has waited longest is next. The skill mode helper's own search (`bin/hindsight-ara`), when
  it goes through Studio, takes its turn at the same gate; its limit starts when its turn comes.
  No time limit was raised: asking the sources in parallel was measured and is not faster,
  because the service ranks one source at a time.
- The example settings of the knowledge service (`deploy/hindsight.example.yaml`): graph retrieval
  is off and a person's search ranks 60 candidates instead of 100. On 32 questions with known
  answers an agent's search put the right document first 30 times instead of 21, and a person's
  search was as good as before with 40% less work.
- `bin/hindsight-ara` ends after 110 seconds in all (an agent's shell cuts a command at 120),
  names the sources that did not answer, and exits with 1 when none did.
- The upper bounds of the count settings only catch typing mistakes now:
  `STUDIO_MAX_TEST_RUNS` up to 64, `STUDIO_MAX_AGENT_RUNS` up to 128,
  `STUDIO_MAX_CONCURRENT_EXECUTORS` and `STUDIO_MAX_LIVE_RUNS_PER_CONVERSATION` up to 16.
  Defaults are unchanged.

- A run no longer waits for the knowledge search: in skill mode the agent that only hands a
  request to run a test on to the executor makes no context search of its own (its answer never
  reached the agent that tests), and the `qa-test-akisi` skill opens the run before it searches.
  No search setting changed.
- When every run slot is taken, a conversation's run waits in a queue instead of being refused,
  and opens by itself when a run ends. `GET /api/test-runs?conversationId=` reports the place
  (`queue`).
- MCP server: while there is no run yet, `get_run_status` and the waiting page say why: queued
  (how many tests are ahead), what the agent is doing right now, or the agent's reply when it
  ended without opening a run. `get_run_status` takes `waitSeconds` and waits until the
  status changes. The server's instructions tell the client's model not to test the site itself.
- MCP server: the waiting, run list, error and live pages and the report share one look: the
  report's layout, the thin header (the organisation's logo on the right when Studio has one)
  and the gradient backdrop. In a report the backdrop belongs to the window and the sticky bar
  paints the same one, so the bar leaves no band and a long report keeps the glow.
- Install scripts: with `STUDIO_MCP_PREAPPROVE=1` (off by default) the install adds one Claude
  Code permission rule for this MCP server's tools only (`mcp__jarqa-studio-mcp`), tells the
  person, and `jarqa-mcp … izin-kaldir` removes it. The Windows step has not been run on a real
  Windows machine yet.
- Skill mode: a question waits for its answer inside the call unless `STUDIO_ASK_WAIT_CHAT=0`
  (it was off by default), so the browser and a half-finished sign-in stay open while a one-time
  code is typed. A run keeps the accounts its first turn started with, and a later turn of the
  same run is told that its browser is new.
- Report: a run that ended because Studio's server could not reach the test site says so once
  at its top, with the address and, when known, the cause ("Studio sunucusu test sitesine
  ulaşamadı: <address>, <cause>. …"), on the report screen, in the exported single file and in
  the MCP `get_report` result. `RunReport.environmentIssue` has a second code,
  `environment_unreachable`; its `caseIds` may be empty. The source is the run's recorded reason.
  The reachability probe now says why it failed (DNS, refused connection, no connection, late answer, certificate;
  never the raw error text) and waits 15 seconds instead of 5. A recorded technical reason
  replaces the general sentence beside the verdict, in the report and in the run list.
- Mobile test builds from Jira: `app.acquire` finds the Android test build of a Jira issue on
  Bitrise, downloads it and installs it on the test device. A rule picks the build, not the model
  (the links in the issue, its linked issues, then its branch); when more than one fits, the
  person is asked. The package name is read from the file itself and has to be on the definition
  file's list, so a production app is never installed. In a run that the device bridge drives the
  build goes to the person's own computer, and to that computer alone; without a bridge to an
  Android emulator beside Studio, or to a phone on a USB cable there. The person is asked before
  a phone is used that they did not name, and nothing is removed or cleared on it. When the phone
  refuses the build (another signature, a newer version, no permission, no space, no answer in
  time), the result says what the person has to do, and the same run goes on after that; a run
  over the bridge does the same. Off by default: `STUDIO_MOBILE_BUILDS_FILE` names the
  definition file (`config/mobile-builds/example.json`), and the read-only API token is entered
  once under Connections → Bitrise. `GET /api/app-builds`, the event `app.build.changed`, a card
  in the chat and a line in the report; migration 0033. See `docs/APP-BUILDS.md`.
- Device bridge 3 (`mac/3`, `windows/3`): goes back to an older test build without losing the
  app's data (`adb install -d`) and says whether the app was on the device before. On a Mac it
  starts a closed emulator with the DNS server the VPN gives for Studio's domain, so that an app
  reaches a test backend inside a company network. Version 2 goes on working.
- A question for a secret can be answered with "bende yok": the run goes on, and what needs that
  value is reported as not run.
- Shared installation: a second kind of administrator key that READS test runs from outside the
  sign-in (Settings → "Yönetici anahtarları" → "test koşularını okuma"; 7, 30 or 90 days,
  revocable). It opens `GET` under `/api/admin/read` and nothing else: runs, steps, checks,
  reports (JSON and the single HTML file), evidence files, agent runs and a run's events, of
  everybody whose runs an administrator sees on the web. Conversations, vaults, settings, the
  live picture and evidence marked sensitive stay closed. The key's row names the runs that were
  read. `scripts/run-pull.ts` is the client: it lists runs, or saves one into a folder with its
  report, pictures and a readable log of what the agents did (`--vekil 127.0.0.1:<port>` goes
  through a SOCKS5 tunnel on this machine).
- Report: when the test browser could not be started and two or more scenarios were closed
  `blocked` for that reason, the report says it once at its top ("Test tarayıcısı açılmadı. Ortam
  sorunu; N senaryo koşulmadı.") on the report screen, in the exported single file and in the MCP
  `get_report` result (`environmentIssue`). The scenarios stay below, closed; counts and the
  verdict are unchanged. `RunReport.environmentIssue` is new in the contract (null when absent).
- An expected result that only points somewhere ("the expectation in the task for T12", "TBD")
  is given back to the agent once per run by `run.case`; in the skill's own result file it is
  left out of the report. A test's result is never refused because of the field. The prompts, the
  tool description and the `qa-test-akisi` skill say the same, and tell the agent to retry a
  browser that does not start once and then end the run with one sentence.
- Report header: a thin line at the top of the report screen and of the exported single file,
  with the JARQA mark on the left and the organisation's logo on the right. `STUDIO_BRAND_LOGO`
  (path of a PNG or SVG file, at most 256 KB, checked once at startup; an SVG with a script, an
  event attribute, an outside reference or a DOCTYPE is refused) and `STUDIO_BRAND_NAME` (read
  out by screen readers). Both logos are embedded as `data:` pictures; the report's content
  security policy is unchanged. Unset by default: the right side stays empty.
  `GET /api/brand` gives the logo to the interface, never the file path.
- MCP server: a conversation or Jira link with several runs opens a short list (name, result,
  "Raporu aç") in the new layout. A conversation link whose run does not exist yet shows a
  waiting page ("Test hazırlanıyor") instead of 404; it reloads itself every 3 s, leads to the
  run once it exists and gives up after 5 minutes.

- Knowledge overview: `GET /api/knowledge/gateway/bank-states` asks the knowledge service, with
  the key, how many documents each attached bank really holds. The page shows "N banka bağlı ·
  M belge" and a state for each bank (full, empty, missing, key refused, no answer); at most four
  requests at once, 5 s each, kept for a minute (an answer that reports a problem: 5 s).
- A warm-up search: once the server listens, one throw-away search of one bank runs in the
  background, so that the first person's search is not the slow one. It leaves no record, holds
  nothing up and logs one line (`knowledge warm-up`, duration and outcome).
  `STUDIO_KNOWLEDGE_WARMUP=0` turns it off.
- A bank stage that is still on its way says how far it is ("4/10 banka").
- README (English and Turkish): "Mobile tests on Android and iPhone", with a live run, the report
  and the one-line setup from a real run on a Pixel 8 emulator and an iPhone 17 simulator.
- Device bridge for Windows (`windows/2`; not yet run on Windows itself):
  `GET /api/device-bridge/install/windows` serves one PowerShell setup script that carries its
  two programs, by the rules of `install/mac` and as `text/plain; charset=utf-8`. The view has
  `installWindows`; Settings → "Bilgisayarını bağla" has a Windows tab with
  `irm <address> | iex`, three steps and a line that says the setup is new. The `.ps1` files
  stay LF and without a BOM in the repository (`.gitattributes`).
- Settings → "Test uygulamaları" is shown only where the installation has a device bridge.
- Test apps (device bridge, second delivery): a test build of the mobile app is uploaded to
  Studio once (Settings → "Test uygulamaları"; Android `.apk`, or a `.zip` with one `.app` for
  the iPhone simulator; chunked upload, at most 500 MB) and the bridge installs it on the run's
  device before the model's first turn (bridge job `app`). Package, version and name are read
  from the file by small bounded readers (ZIP, binary AndroidManifest, plist; no new
  dependency). The newest three versions of a package are kept, within
  `STUDIO_TEST_APPS_MAX_BYTES` (default 5 GB). Migration `0032_test_apps.sql`. The prompt says
  which app was installed; an app that cannot be installed ends the run as blocked with the
  sentence for the person; `device.use` installs the other platform's app by the same rule. The
  app version in the report comes from the uploaded file.
- Device bridge, a computer that goes away: the run waits 90 seconds. A command that was at the
  bridge is not sent again (the tool is told to read the screen again); when the computer is
  back the same device is asked for by its id; otherwise the run ends as blocked.
- Choosing by hand: `POST /api/conversations` takes an optional
  `device: { computerId, deviceId?, appId? }`; the web shows the choice only when there is one
  to make. MCP `run_test`, `run_jira_test` and `run_test_template` take optional `computer`,
  `device` and `app` (name or id); new tool `list_test_apps`.
- Waiting test (web): a mobile test that did not start carries "Cihaz hazır olunca başlat"; the
  page asks `GET /api/device-bridge?platform=…&kind=…` every 3 seconds and sends the request
  again once when the device is ready (gives up after 15 minutes).
- The card of a finished test (chat and run list) opens the report first ("Raporu aç"), the run
  second ("Koşuyu aç"). A cancel in progress reads "İptal ediliyor".
- A mobile test that is refused because the device is not there leaves no conversation behind:
  the bridge is asked before anything is stored, and the same request can be sent again.
- The activity feed says "Koşu bitti: kısmen geçti" for a partial pass (`run.state` carries
  `partialPass`).
- A request for an emulator never runs on a plugged phone (and the other way round): Studio
  checks the kind of the device the bridge answers with.
- A run the agent closed as partial, with no failed test and at least one that passed, has one
  name everywhere: "Kısmen geçti" (report headline, single-file report, run and report lists,
  run screen, chat card, MCP `get_report` / `get_run_status` as `verdictLabel`). The reason is
  written with the real numbers. The label only: `overall`, `result` and the verdict rules are
  unchanged, and nothing changes with guards on.
- The failure summary names the device of each platform with the app version; MCP `get_report`
  returns `devices`. A screenshot that is already shown with its test is not repeated among the
  loose ones (same `sha256`). The orchestrator's final answer no longer mentions a report file.

- Test report, reader layout: a case can carry optional reader fields (platform, test type,
  one-line summary, steps, actual result, product question) and a run its app versions; the
  report screen and the single-file HTML share one layout (top box with a result bar per
  platform, filters, tests grouped by platform, the detailed record closed below) and one
  failure summary text. Migration `0030_case_report_fields.sql`.
- A run whose agent closed it as passed keeps "passed" as its headline when some tests lack a
  measured check; the report says so as a warning (`agent_pass_unmeasured`). A passed test
  contradicted by a failed deterministic assertion still lowers the headline.
- MCP: the report link (`/r/:runId`) of a finished run shows Studio's single-file report in the
  reader layout; a run with a usable video links to the previous page.
- Device bridge: a bridged mobile run can move to the other platform's device on the same
  computer with the `device.use` tool; a request naming both platforms starts on Android. When
  no device can be given the run returns to the device it had and the tool answers with the
  sentence for the person. The run's devices are recorded (migration `0031_run_devices.sql`)
  and shown in the report's top box next to the app version. The bridge must report `mac/2` or
  newer, and a computer preparing a device counts as connected.
- Report reader on a phone: a landscape screenshot takes 88% of the strip so the next one's
  edge shows (web reader and single-file HTML).
- Device bridge (shared installations with personal MCP keys): a mobile test runs on a phone,
  emulator or simulator at the requesting person's own computer. A small bridge on that computer
  signs in with the person's MCP key at `/api/device-bridge` and long-polls for work; Studio
  never connects to anybody's computer. A mobile run of that person gets the pinned mobile MCP
  server with a proxy in place of `mobilecli`; every command is checked against an allow-list
  at Studio's door (tied by a test to the mobile tool version in the `Dockerfile`) and goes
  only to the device chosen for the run. Installing or removing apps, clearing app data, the
  clipboard, screen recording, files and device power stay closed. The live frame of such a run
  comes from the person's computer. Settings shows "Bilgisayarımdaki cihaz" (computers,
  devices, "Bağlantıyı kes") and a one-line install command that carries no key. When no device
  is ready the run does not start and one sentence says why (the same in the web and in the MCP
  tools, which return `deviceBridge`). Works in skill mode only (`STUDIO_GUARDS=off`): with
  guards on a mobile run does not start. **Read the warning in `deploy/pod.example.yaml` before
  enabling it**: in skill mode agents share a container, and one agent can read another run's
  bridge token while that run lasts. New setting: `STUDIO_DEVICE_BRIDGE_MOBILE_COMMAND`.
- Device bridge, after the first runs with a real model and real devices: element references as
  the mobile tool writes them (`@e11`) pass the allow-list; the macOS setup is one script that
  carries its two programs; the screen list of `mobile_list_elements_on_screen` is a measurement
  the server judges (`run.case` check with `source: 'screen'`, `contains` / `notContains`), so a
  passed mobile test is "passed" in the report; vault values are masked in the screen list and
  device logs before the model sees them; a request that names an emulator never touches a
  plugged phone (`prepare` takes platform, kind and device id; `no_emulator`, `no_phone`,
  `device_gone`).
- The mobile MCP tool no longer reports usage to its maker: `MOBILEMCP_DISABLE_TELEMETRY=1` in
  the image, and `DO_NOT_TRACK=1` for a connection named `mobile`.
- Settings, "MCP anahtarım": the moment a personal MCP key is shown, the page also shows the
  ready `claude mcp add` command with a copy button and three plain steps. A renewed key gets a
  two-line form (remove the old entry, then add). If the browser refuses the clipboard, the text
  is left selected with a hint (`CodeBlock` gained an optional `copyFailedLabel`). No command is
  shown when the address or the key is not plain enough to paste into a shell. Nothing is kept
  after "Tamam"; the server and the contracts are unchanged.
- Shared installation: the knowledge service can run as its own workload in the cluster.
  With `STUDIO_DEPLOYMENT=pod`, `STUDIO_KNOWLEDGE_URL` may be a cluster-internal name (plain
  `http` only to the loopback, a service name without a dot such as `http://hindsight:8888`, or a
  name ending in `.svc` / `.svc.cluster.local`; anything else needs `https`), and
  `STUDIO_KNOWLEDGE_API_KEY` is read from the environment (at least 16 characters; it comes
  before the vault entry, is removed from the process environment once read, and never reaches
  agents, skill scripts, MCP children, logs or any route). Local installations keep both rules
  unchanged: loopback only, key in the keychain only. `deploy/hindsight.example.yaml` is an
  example of such a workload (Hindsight with an embedding service in one pod, no language model,
  persistent disks, a Service, and a NetworkPolicy that admits only Studio).
- Knowledge screen: when the knowledge service has no language model and refuses a synthesis
  request, the screen says that synthesised answers are off on this installation and that search
  works, instead of reporting the service as unreachable (new reflect status `no_llm`).
- Shared installation: administrator keys for writing an environment's vault from outside the
  sign-in. An administrator issues a key on the Settings page (7, 30 or 90 days; shown once;
  kept as a digest; revocable). The key opens four routes under `/api/admin/vault` (list
  environments and entry names, write, delete) and nothing else: no value is ever returned, a
  `production` environment's vault is not written, and the sign-in itself does not open that
  door. `scripts/vault-push.ts` is the client: a dry run by default, from a `0600` file or from
  the vault of the Studio on this machine.
- Shared installation: administrators (`STUDIO_ADMINS`, a comma-separated list of sign-in
  identities). An administrator sees everybody's conversations, runs, reports and evidence and
  changes only their own: a write to somebody else's work is refused (403). What nobody owns
  stays hidden from an administrator too. `/api/me` reports `admin`; conversation and run
  answers carry `owner` for an administrator looking at somebody else's work (both additive).
  The app shows the owner's name in the lists and a note instead of the composer.
- Shared installation (pod): everybody sees only their own conversations and what comes of
  them (test runs, reports, evidence, questions, drafts, the event stream). Somebody else's
  work answers 404; lists and totals are narrowed to the person. A conversation without an
  owner is shown to nobody and is not deleted. One module decides
  (`apps/server/src/identity/ownership.ts`): every API route is classified in one table, and a
  route missing from it is refused on a shared installation. Migration `0029_agent_run_owner`
  (`agent_runs.created_by`). A local installation is unchanged.
- Settings → "Android cihaz": connect an Android test device over the network from Studio
  itself (`GET /api/devices/android`, `POST …/connect`, `POST …/disconnect`). Only an IPv4
  address and a port, only inside `STUDIO_ADB_ALLOWED_NETS` (CIDR list; unset = off); only
  `adb devices`, `connect` and `disconnect` are run, never through a shell. On a shared
  installation the adb key and the connected addresses live on the data disk and devices are
  connected again after a restart.
- The container image ships `adb` and the mobile MCP server (`@mobilenext/mobile-mcp`, pinned;
  command `mcp-server-mobile`), so mobile tests and the live view work in a pod.
- The MCP server can run beside Studio on a shared installation (pod), under a path of Studio's
  own address: `STUDIO_MCP_BASE_PATH=/mcp` puts every endpoint and in-page address under the
  prefix (the prefix itself is the MCP endpoint; anything outside answers 404), and
  `STUDIO_MCP_HOST` (with `STUDIO_MCP_ALLOW_REMOTE=1`) sets the listening address. An empty
  prefix behaves as before.
- Settings → "MCP anahtarım": on a shared installation a signed-in person issues, renews and
  removes their own MCP key (`GET/POST/DELETE /api/me/mcp-key`). The key is shown once; only
  its digest is written to the MCP server's keys file (`STUDIO_MCP_KEYS_FILE`,
  `STUDIO_MCP_PUBLIC_URL`). Keys added to the file by hand are never touched.
- In a pod Studio accepts its MCP server's delegate headers only from the loopback socket and
  with the shared secret (`STUDIO_MCP_IDENTITY_SECRET`); a delegate request that fails either is
  refused and never falls back to the sign-in. Pages behind a signed link reach a short
  read-only list of routes (plus a question's answer) and nothing else.
- The container image also builds the MCP server (second container, same image);
  `deploy/pod.example.yaml` shows it.
- `scripts/pod-export.ts --with-claude-tokens` also carries each person's Claude token, sealed
  under the pod key (off by default; the report names people and counts, never a value).
  `--map <local identity>=<e-mail>` rewrites a user's identity in the copy so the person who
  signs in to the pod is the same user.
- A secret answered on a question card is also stored in the vault of the environment the
  asking run works against (an entry of that name is overwritten; the card says so first).
  One-time codes (`oneTime`) are never stored; a restricted user's answer reaches the run only.
  `rejected: true` lets an agent ask again for a secret the vault holds when the stored value
  was refused at sign-in.
- Default model: `STUDIO_DEFAULT_MODEL` (default `claude-opus-5-6`), used when a run names no
  model and only if the local Claude Code lists it; `none` leaves the choice to Claude Code.
- MCP server: personal keys (`STUDIO_MCP_KEYS_FILE`, digests only; `scripts/anahtar-uret.mjs`).
  A request with a personal key reaches Studio in that person's name and runs with that person's
  own Claude account.
- MCP server: "Connect your Claude account" card (MCP Apps) and the `/hesap/<ticket>` fallback
  page. The token goes straight to Studio, is checked with a short real call, and never passes
  through the chat or a model-written tool call.
- MCP server: invite-code registration page (`/kayit`, `scripts/davet-kodu.mjs`) that issues a
  personal key once, with a ready Claude Desktop configuration; rate-limited.
- A `user` role for registered keys: runs tests and sees only their own conversations, runs and
  reports. Enforced by Studio with an endpoint allow-list and ownership checks.
- Knowledge settings per conversation at creation time (`POST /api/conversations` `knowledge`),
  stored before the first turn; each run records the knowledge settings it started with
  (`TestRun.knowledge`, shown in MCP results and in the HTML report).
- MCP live watch page: full-window layout that follows the window size.
- Mobile App Testing skill 1.4.0: the target is a simulator, an emulator or a real device. An
  Android device is named as `adb devices` lists it (USB serial or `host:port`); the skill asks
  when several devices fit, and follows extra hygiene rules on a real device. The live view reads
  such devices as it reads an emulator (test added; no code change).
- Test tags (`TestCase.tags`, migration `0028`): a test can carry up to five lower-case tags, given
  by the agent (`run.case` `begin` `tags`, or `etiketler` / `tags` in a skill's `sonuc.json`). The
  run page and the test matrix show them as badges, the matrix can be narrowed to a tag, the HTML
  report shows the badge, and the MCP run result carries the field. First use: `security`; QA
  Orchestrator 2.13.0 tells the executing task of a security job to tag its tests.
- Knowledge from code: detailed mode (`options.codeDetail`, off by default). Every matching line
  of a service is packed into parts that fit the model (`STUDIO_KNOWLEDGE_CODEGEN_PART_CHARS`),
  each part becomes a document and a summary document is written from the parts; long answers are
  split into pages an agent can read whole. `options.codeInclude` limits the files read. C# / Razor
  patterns, non-UTF-8 (windows-1254) sources, and files up to 1 MiB are read. The secret mask no
  longer hides the line number of a code citation.
- QA Orchestrator 2.12.0: a security job that must be executed is split without asking. The
  Security QA Expert designs the checks; the API and / or UI expert runs them in a dependent
  graph task. The executing task and its tests are titled "Güvenlik:" (security). A review
  without execution stays with the security expert alone.
- Vault first: before `user.ask` or `task.needs_input` opens a secret question, the vault the run
  can use is read again. An item whose name the vault holds (same name, any case) is not asked;
  the tool returns the `{{secret:NAME}}` reference instead, and the run gets the entry at that
  moment. In skill mode the run's browsers are not restarted: an entry they did not start with is
  typed by reference (`browser_type`, `browser_fill_form`), as an answered secret is. Nothing
  changes when no vault or no such name is known.

### Changed

- Shared installation: an environment's network proxy is not used. It is a SOCKS5 tunnel on a
  person's own computer (loopback only); on a server nothing listens there, so an environment
  brought along from a computer sent every run into a closed port. The stored value is ignored
  when read, and saving a new one is refused with a sentence.
- MCP server: every link given to a person now leads to the new report. `/r/<run>` redirects
  to the live watch page while the run is on its way and shows the reader report once it has
  ended; the watch page moves to the report by itself when the run ends. `/c/` and `/j/` with
  one run redirect to that run's report. The old run page and the old combined page open only
  with `?gorunum=kayit`. Tool descriptions and `reportNote` suggest one link (`watchUrl`
  while running, `reportUrl` afterwards); end-of-job drafts carry the run's own report.

- A knowledge search gets two minutes: `STUDIO_KNOWLEDGE_RECALL_TIMEOUT_MS` defaults to 120 s
  (it was 30 s) and one question never takes more than two minutes in all. The context step may
  take 125 s, and while a run's context is gathered neither the first-answer limit nor the
  run's own time limit counts.
- "Kullanılabilir" is shown only after a request that carries the key has succeeded; a refused
  key says "Anahtar kabul edilmedi". Where the language-model profile cannot be read
  (`STUDIO_KNOWLEDGE_PROFILE_PROBE=off`, a pod) the page says "Çalışıyor" instead of a warning.
- The "no device" sentences of the device bridge name the person's computer ("Ayse MacBook
  üzerinde …", "Bilgisayarında …", "Bağlı bilgisayarlarında …") instead of "Bu bilgisayarda",
  and the refusal the model gets says whose computer that is. The setup scripts' "no device"
  line also names the virtual-device way; the bridge version is unchanged.
- The hand-made choice of a conversation carries `appIds` (at most one per platform) in place
  of `appId`. In the chat, the app list follows the platform of the chosen device.
- Settings → "Bilgisayarını bağla" opens on the tab of the person's own operating system.
- README: a Windows computer can be the bridge's host; test apps are uploaded once.
- The live panel is named "Canlı ekran" and knows a phone: the picture of a device is shown
  whole, with "Cihaz: Pixel 8, Android 14" in place of the address and the page title, and the
  current step reads as a sentence ("Uygulamayı açıyor"). `GET /api/test-runs/:id/frame`
  answers a device's picture with `x-frame-platform` (`android` / `ios`).
- `apps/mcp/README.md` is now in English.
- Knowledge settings schema moved to `packages/contracts/src/knowledge-settings.ts` (same names
  re-exported from `knowledge-gateway.ts`).

### Fixed

- Accounts: when the chosen vault account is rejected at sign-in, the agent no longer asks the
  person while another suitable account is in the vault; it goes on with the next one (at most
  two more). Acquired accounts are listed last, and a list holding both kinds says to choose a
  registered account first.
- Roles: `STUDIO_DEFAULT_ROLE` is read without regard to capitals, so `Tester` in a secret store
  no longer keeps the server from starting.
- Device bridge: asking for a real iPhone no longer ends the test with a sentence about Android
  phones. The run goes on in the iPhone simulator and the person is told so; an iPhone request
  is never answered with Android's sentence; "on my phone" with only an iPhone plugged goes to
  the iPhone simulator. Android requests behave as before.
- Roles: when an administrator stops somebody else's run, the run's reason says an administrator
  stopped it instead of reading as if the person had.

- The message box no longer drops a letter when more than fifty keys arrive without a pause (text
  expanders, dictation, browser automation).
- Jira tool with guards off: outside production it now says what the run says about changing
  data ("VAR", and no advice to ask for the permission). The registered setting said "YOK" while
  the run was allowed to write, so the agent could report a contradiction or ask needlessly.
  With guards on, and for a production environment, the text is unchanged.
- Unit tests: the fixed ports of the two scripted-run files (8907, 8908) can be moved with
  `STUDIO_TEST_FAZ5_PORT` / `STUDIO_TEST_FAZ6_PORT`, so two working copies can run their unit
  tests on one machine at the same time.
- A notification of a command left in the background no longer ends the next turn: the person's
  message was lost behind an empty answer.
- In a container the skill-mode browser did not start ("No usable sandbox!") and every web test
  ended as blocked: a container usually has no user namespaces, and the Playwright MCP server asks
  Chromium for its own sandbox on Linux. Before it listens, the server now starts the installed
  Chromium once for an empty page (well under a second, Linux only) and passes `--no-sandbox`
  only where the browser starts no other way; there the container is the fence.
  `STUDIO_BROWSER_SANDBOX`: `auto` (default), `on`, `off`.
- A scenario written as `"result": "engelli"` in the skill's result file is read as blocked; it
  used to be dropped without a word.
- MCP server, shared installation: the conversation, Jira and old run pages read from Studio
  without the service header and showed "502 Studio yanıt vermedi". They now read like the
  watch page, frames and evidence do.
- The report screen of a run on its way turns into the report when the run ends also while the
  event channel is down (it is read again every 5 s).

- A recall limit above 55 s made the context step throw the whole knowledge block away as a
  time-out; the search now always ends before the step does, and the banks that answered are
  kept.
- Knowledge explorer: a search that timed out no longer says the service could not be reached;
  documents of attached banks no longer carry the "Studio’nun durum tablosunda yok" badge, and
  the address and section lines are not drawn when they have no value.
- Device bridge: the right app, the right version, and commands that survive a short cut.
  - Which test app a bridged run gets is now a rule, not "the newest upload": the one chosen by
    hand; else the one whose name or package the request names (as a word of its own, whatever
    the case or the Turkish letters, without an ending like ".com"; its newest version); else
    the only package of the platform; else none is installed and the agent is given the list.
    `device.use` takes an optional `app` (name, "name version", package or id).
  - A report states the app version only when the run really opened that package.
  - The agent that hands work out is told the person's choice, or the names of the uploaded
    apps, and that a mobile request is not a web one.
  - A command's time starts when the bridge takes it; one that nobody took waits until the
    computer is back or 90 seconds have passed. Studio answers `--version` itself.
  - The mobile tools the bridge does not let through are not shown to the model.
  - A refused hand-over to the mobile agent reaches the model as one sentence for the person
    (no code, no field name); the tool result carries a `device_wait_*` code and the screen
    waits under the reply, then asks for the test again once. Under the answer to its own
    "try again" the switch starts off.
  - MCP: `app: "Notes"` that matches several records of one app is not ambiguous (the newest
    per platform); "Notes 1.0" picks that version; only different apps return the list. With
    no connected computer the answer is the bridge's own sentence (`deviceBridge`), not "no
    such device"; `GET /api/device-bridge` takes `computerId` to ask about one computer.
  - A queued command is dropped when its own lane has not asked for 90 seconds, even while
    the live view goes on asking. A run that ends or is stopped takes its untaken jobs out of
    the queue, so a tap of a stopped test cannot land in the next one.
  - Test apps: the name and the version name of an `.apk` are read from its resource table
    when the manifest only refers to them (`@string/app_name`); before, the file name was shown
    and "the app the request names" could not match a real build. A table that is missing,
    broken or over 64 MB does not refuse the app: the file name stays. An `.app` built for a
    real iPhone is refused at upload.
  - In a tool row the reason of a failure wraps on a line of its own under the tool's name.
    The preview of delegated work is plain text; text before and after a tool call is two
    paragraphs of a run's output.
- Device bridge for macOS (`mac/2`): `io drag` is allowed with `--hold` (the mobile tool sends it
  for press, hold and drag; Studio let it through and the bridge refused it), and a `/next`
  answer of 200 without a job line (a sign-in page on the way) counts as no answer. The
  allow-list examples of the server tests now also run against the bridge script's own list
  where zsh is available, so the two lists cannot drift apart again.
- Skill mode: cookie values in a tool's output (a `Cookie` / `Set-Cookie` header, `curl -b`, the
  cookies of a browser state, the output of a call that reads `document.cookie`) are masked
  before the model sees them and in what is recorded; cookie names stay. The prompt tells the
  agent to repeat a browser request from inside the page instead of copying cookies.
- Knowledge recall: a question's time limit now grows with the number of banks it has to ask
  (`STUDIO_KNOWLEDGE_RECALL_TIMEOUT_MS` covers two banks, each further bank adds half of it, at
  most four times), and the bank that answered longest ago is asked first. With many banks
  attached, the banks at the end of the queue were never asked. A caller with its own limit (the
  context step) keeps it.
- MCP server: a question with several items can be answered. The watch page, the question card
  and `answer_question` sent one item at a time, which Studio refuses (all items of a question
  must arrive in one request). They now show every item in one form and send them together; a
  missing item is named before anything is sent.
- Web: the live browser panel now shows the browser of a skill-mode run (guards off). The frame
  was served by `GET /api/test-runs/:id/frame` but the panel only followed the run detail and
  `run.frame` notices, which a skill-mode run has neither of.

## [0.1.0] - 2026-12-28

### Added

- First open-source release (MIT).
- GitHub files: CI workflow, issue and pull request templates, contributing guide, code of
  conduct, security policy.
- Logo (`docs/assets/logo.svg`, animated `logo-animated.svg`) and social preview image; the
  web app's mark and favicon use the original JARQA logo.
