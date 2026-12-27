# Security policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| 0.1.x   | yes       |

## Reporting a vulnerability

Please report security issues **privately** through GitHub:
**Security → Report a vulnerability** on this repository
(<https://github.com/szcn/jarqa-studio/security/advisories/new>).
Do not open a public issue for a vulnerability.

Useful to include: the commit (`git rev-parse --short HEAD`), the OS and Node.js version, and
the steps to reproduce, ideally against the bundled target app (`./pnpm target-app`).
**Do not paste real tokens, Claude credentials, test-account passwords or evidence captured
from a real system**; describe their shape instead.

You can expect a first answer within 7 days. This is a personal project maintained in spare
time; there is no bug bounty.

## Scope

In scope, for example:

- a token, password or Claude credential written to logs, reports, evidence or the knowledge
  base in clear text;
- a run, agent or MCP client reading or changing another person's runs, accounts or reports;
- the MCP server or HTTP API accepting a request without the expected bearer key, or a remote
  request while remote access is off (`STUDIO_ALLOW_REMOTE`, allowed hosts and origins);
- an agent calling a tool outside its allowed tool list, or writing to an external system
  (Jira) without the approval step;
- a verdict of _passed_ without the evidence the verifier requires.

Out of scope: what a model says in chat, content a person chooses to put into the knowledge
base, and findings that need an already compromised machine.
