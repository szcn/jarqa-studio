import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  appBuildsOf,
  BRAND_NAME_MAX_CHARS,
  ConfigError,
  DEFAULT_MAX_CONCURRENT_EXECUTORS,
  DEFAULT_MAX_LIVE_RUNS_PER_CONVERSATION,
  DEFAULT_MAX_TEST_RUNS,
  isLoopbackHost,
  loadConfig,
  sourcesOf,
} from '../src/config.ts';
import { BRAND_NAME_MAX } from '@studio/contracts';
import { REPO_ROOT } from '../src/paths.ts';

it("K-395: the name limit written out in config.ts is the contract's", () => {
  expect(BRAND_NAME_MAX_CHARS).toBe(BRAND_NAME_MAX);
});

describe('config', () => {
  it('applies defaults and resolves paths against the repo root', () => {
    const config = loadConfig({});
    expect(config).toEqual({
      host: '127.0.0.1',
      port: 8901,
      dataDir: path.join(REPO_ROOT, 'storage'),
      logLevel: 'info',
      webDist: path.join(REPO_ROOT, 'apps', 'web', 'dist'),
      libraryDir: path.join(REPO_ROOT, 'library'),
      allowRemote: false,
      allowedHosts: [],
      maxAgentRuns: 4,
      capacity: { admitPercent: 85, runBytes: 700 * 1024 * 1024, agentBytes: 200 * 1024 * 1024 },
      mcpWithGuards: false,
      testAppsMaxBytes: 5 * 1024 * 1024 * 1024,
      frameEventsPerSecond: 5,
      // K-330: skill mode is the default; guards come back with STUDIO_GUARDS=on.
      guards: 'off',
      // K-397: found out at the start (Linux); a container usually has no user namespaces.
      browserSandbox: 'auto',
      // K-352: a skill-mode question waits ten minutes for its answer inside the call.
      askWaitMs: 600_000,
      askWaitChat: true,
      externalToolMs: 300_000,
      defaultModel: 'claude-opus-5-6',
      allowedOrigins: ['http://127.0.0.1:8900', 'http://localhost:8900'],
      jiraTestMode: false,
      jiraGatewayBase: 'https://api.atlassian.com',
      // Mobile builds: off until a definition file is named.
      appBuilds: {
        file: null,
        testMode: false,
        apiBase: 'https://api.bitrise.io',
        cacheMaxBytes: 5 * 1024 * 1024 * 1024,
        cacheMaxAgeMs: 14 * 24 * 60 * 60 * 1000,
      },
      // K-438: Slack's real address; the connection itself is off until two tokens are saved.
      slack: { testMode: false, apiBase: 'https://slack.com/api' },
      // K-443: the design services at their real addresses.
      sources: {
        testMode: false,
        figmaApiBase: 'https://api.figma.com',
        zeplinApiBase: 'https://api.zeplin.dev',
        zeplinShortBase: 'https://zpl.io',
      },
      knowledge: {
        enabled: false,
        url: null,
        timeoutMs: 10_000,
        roots: [path.join(os.homedir(), 'studio-kb')],
        dumpRoots: [],
        bankPrefix: 'jqs',
        concurrency: 1,
        maxDocsPerRun: 50,
        chunkChars: 12_000,
        retainTimeoutMs: 600_000,
        profileProbe: 'docker',
        warmUp: true,
        gitRoots: [],
        codegen: { url: 'http://127.0.0.1:11434', model: 'gemma3:12b', timeoutMs: 600_000 },
        // K-317: code may go through Claude; Claude (subscription, sonnet) writes code documents.
        codeExternal: true,
        codeGenerator: {
          backend: 'claude',
          claudeModel: 'sonnet',
          claudeExcerptChars: 120_000,
          partChars: 60_000,
        },
        // FAZ 7.4 (K-227): the gateway's limits and the K-222 guard switch.
        gateway: {
          recallTimeoutMs: 120_000,
          recallParallel: 1,
          reflectTimeoutMs: 120_000,
          attachedBanks: [],
          queryBudget: 8,
          cacheTtlMs: 600_000,
          stripLocalCodeBlocks: true,
          codeSource: { mode: 'studio', kbBanks: [], codeBanks: [] },
        },
      },
      execution: {
        webPort: 8900,
        maxTestRuns: DEFAULT_MAX_TEST_RUNS,
        maxConcurrentExecutors: DEFAULT_MAX_CONCURRENT_EXECUTORS,
        maxLiveRunsPerConversation: DEFAULT_MAX_LIVE_RUNS_PER_CONVERSATION,
        runRetentionDays: 30,
        evidenceMaxBytes: 5 * 1024 * 1024 * 1024,
        runHoldLimitMs: 120 * 60 * 1000,
      },
    });
  });

  it('resolves relative paths against the repo root, not cwd, and keeps absolute paths', () => {
    expect(loadConfig({ STUDIO_DATA_DIR: 'var/data' }).dataDir).toBe(
      path.join(REPO_ROOT, 'var', 'data'),
    );
    expect(loadConfig({ STUDIO_DATA_DIR: '/abs/data' }).dataDir).toBe('/abs/data');
    expect(loadConfig({ STUDIO_WEB_DIST: '/abs/dist' }).webDist).toBe('/abs/dist');
  });

  it('reads the organisation logo and its name; empty means none', () => {
    expect(loadConfig({})).not.toHaveProperty('brandLogo');
    expect(loadConfig({})).not.toHaveProperty('brandName');
    const empty = loadConfig({ STUDIO_BRAND_LOGO: ' ', STUDIO_BRAND_NAME: '' });
    expect(empty).not.toHaveProperty('brandLogo');
    expect(empty).not.toHaveProperty('brandName');
    const config = loadConfig({
      STUDIO_BRAND_LOGO: 'brand/ornek.svg',
      STUDIO_BRAND_NAME: ' Örnek\tA.Ş. ',
    });
    expect(config.brandLogo).toBe(path.join(REPO_ROOT, 'brand', 'ornek.svg'));
    expect(config.brandName).toBe('Örnek A.Ş.');
    expect(loadConfig({ STUDIO_BRAND_LOGO: '/srv/logo.png' }).brandLogo).toBe('/srv/logo.png');
    expect(() => loadConfig({ STUDIO_BRAND_NAME: 'x'.repeat(121) })).toThrow(ConfigError);
  });

  it('K-417: the permission rule in the served setup is off unless asked for', () => {
    expect(loadConfig({}).mcpPreapprove).toBeUndefined();
    expect(loadConfig({ STUDIO_MCP_PREAPPROVE: '0' }).mcpPreapprove).toBeUndefined();
    expect(loadConfig({ STUDIO_MCP_PREAPPROVE: '' }).mcpPreapprove).toBeUndefined();
    for (const yes of ['1', 'true', 'yes'])
      expect(loadConfig({ STUDIO_MCP_PREAPPROVE: yes }).mcpPreapprove).toBe(true);
    expect(() => loadConfig({ STUDIO_MCP_PREAPPROVE: 'belki' })).toThrow(/STUDIO_MCP_PREAPPROVE/);
  });

  it('treats empty values as unset', () => {
    expect(loadConfig({ STUDIO_PORT: '', STUDIO_HOST: ' ' }).port).toBe(8901);
  });

  it('rejects invalid values with a readable message naming the variable', () => {
    expect(() => loadConfig({ STUDIO_PORT: 'abc' })).toThrow(ConfigError);
    expect(() => loadConfig({ STUDIO_PORT: '70000' })).toThrow(/STUDIO_PORT/);
    expect(() => loadConfig({ STUDIO_LOG_LEVEL: 'loud' })).toThrow(/STUDIO_LOG_LEVEL/);
    expect(() => loadConfig({ STUDIO_ALLOW_REMOTE: 'maybe' })).toThrow(/STUDIO_ALLOW_REMOTE/);
  });

  it('refuses non-loopback hosts unless STUDIO_ALLOW_REMOTE=1', () => {
    expect(() => loadConfig({ STUDIO_HOST: '0.0.0.0' })).toThrow(/STUDIO_ALLOW_REMOTE=1/);
    expect(() => loadConfig({ STUDIO_HOST: '192.168.1.5' })).toThrow(ConfigError);
    const config = loadConfig({
      STUDIO_HOST: '0.0.0.0',
      STUDIO_ALLOW_REMOTE: '1',
      STUDIO_ALLOWED_HOSTS: 'studio.lan, 192.168.1.5',
    });
    expect(config.allowedHosts).toEqual(['studio.lan', '192.168.1.5']);
    expect(config.host).toBe('0.0.0.0');
    expect(config.allowRemote).toBe(true);
  });

  it('derives the allowed browser origins from the web port unless they are given exactly', () => {
    expect(loadConfig({ STUDIO_WEB_PORT: '5173' }).allowedOrigins).toEqual([
      'http://127.0.0.1:5173',
      'http://localhost:5173',
    ]);
    expect(
      loadConfig({
        STUDIO_WEB_PORT: '5173',
        STUDIO_ALLOWED_ORIGINS: ' http://localhost:3000 , https://studio.example ',
      }).allowedOrigins,
    ).toEqual(['http://localhost:3000', 'https://studio.example']);
    for (const bad of [
      'localhost:3000',
      'http://localhost:3000/',
      'http://a/b',
      '*',
      'file:///x',
    ]) {
      expect(() => loadConfig({ STUDIO_ALLOWED_ORIGINS: bad })).toThrow(/STUDIO_ALLOWED_ORIGINS/);
    }
  });

  it('reads the execution ceilings', () => {
    expect(
      loadConfig({
        STUDIO_WEB_PORT: '5173',
        STUDIO_MAX_TEST_RUNS: '4',
        STUDIO_MAX_CONCURRENT_EXECUTORS: '3',
        STUDIO_MAX_LIVE_RUNS_PER_CONVERSATION: '6',
        STUDIO_RUN_RETENTION_DAYS: '7',
        STUDIO_EVIDENCE_MAX_BYTES: '1048576',
        STUDIO_RUN_HOLD_LIMIT_MINUTES: '30',
      }).execution,
    ).toEqual({
      webPort: 5173,
      maxTestRuns: 4,
      maxConcurrentExecutors: 3,
      // FAZ 8 (K-259): never more than the server-wide ceiling.
      maxLiveRunsPerConversation: 4,
      runRetentionDays: 7,
      evidenceMaxBytes: 1048576,
      runHoldLimitMs: 30 * 60 * 1000,
    });
    expect(() => loadConfig({ STUDIO_MAX_TEST_RUNS: '0' })).toThrow(/STUDIO_MAX_TEST_RUNS/);
    expect(() => loadConfig({ STUDIO_MAX_LIVE_RUNS_PER_CONVERSATION: '17' })).toThrow(
      /STUDIO_MAX_LIVE_RUNS_PER_CONVERSATION/,
    );
    expect(() => loadConfig({ STUDIO_MAX_CONCURRENT_EXECUTORS: '0' })).toThrow(
      /STUDIO_MAX_CONCURRENT_EXECUTORS/,
    );
    expect(() => loadConfig({ STUDIO_RUN_HOLD_LIMIT_MINUTES: '0' })).toThrow(
      /STUDIO_RUN_HOLD_LIMIT_MINUTES/,
    );
  });

  it('Jira gateway base: the real gateway, or a loopback mock only in Jira test mode', () => {
    expect(loadConfig({}).jiraGatewayBase).toBe('https://api.atlassian.com');
    expect(
      loadConfig({
        STUDIO_JIRA_TEST_MODE: '1',
        STUDIO_JIRA_GATEWAY_BASE: 'http://127.0.0.1:8906',
      }).jiraGatewayBase,
    ).toBe('http://127.0.0.1:8906');
    for (const bad of [
      'http://127.0.0.1:8906', // without test mode
      'https://api.atlassian.com/',
      'https://api.atlassian.com/ex/jira',
      'https://evil.example.test',
      'http://localhost:8906',
      'https://api.atlassian.com.evil.test',
    ])
      expect(() => loadConfig({ STUDIO_JIRA_GATEWAY_BASE: bad }), bad).toThrow(
        /STUDIO_JIRA_GATEWAY_BASE/,
      );
    expect(() =>
      loadConfig({ STUDIO_JIRA_TEST_MODE: '1', STUDIO_JIRA_GATEWAY_BASE: 'http://127.0.0.1' }),
    ).toThrow(/STUDIO_JIRA_GATEWAY_BASE/);
  });

  it('mobile builds: definition file, cache limits and a directory under the data directory', () => {
    const config = loadConfig({
      STUDIO_DATA_DIR: '/abs/data',
      STUDIO_MOBILE_BUILDS_FILE: 'config/mobile-builds/example.json',
      STUDIO_APP_BUILDS_MAX_BYTES: '1073741824',
      STUDIO_APP_BUILDS_MAX_AGE_DAYS: '3',
    });
    expect(appBuildsOf(config)).toEqual({
      file: path.join(REPO_ROOT, 'config', 'mobile-builds', 'example.json'),
      testMode: false,
      apiBase: 'https://api.bitrise.io',
      cacheMaxBytes: 1024 * 1024 * 1024,
      cacheMaxAgeMs: 3 * 24 * 60 * 60 * 1000,
      cacheDir: '/abs/data/app-builds',
    });
    // A hand-built config (tests) need not name the block: the feature is off.
    expect(appBuildsOf({ dataDir: '/x' })).toEqual({
      ...appBuildsOf(loadConfig({})),
      cacheDir: '/x/app-builds',
    });
    expect(() => loadConfig({ STUDIO_APP_BUILDS_MAX_BYTES: '1000' })).toThrow(
      /STUDIO_APP_BUILDS_MAX_BYTES/,
    );
    expect(() => loadConfig({ STUDIO_APP_BUILDS_MAX_AGE_DAYS: '0' })).toThrow(
      /STUDIO_APP_BUILDS_MAX_AGE_DAYS/,
    );
  });

  it('Bitrise address: the real API, or a loopback mock only in Bitrise test mode', () => {
    expect(
      loadConfig({
        STUDIO_BITRISE_TEST_MODE: '1',
        STUDIO_BITRISE_API_BASE: 'http://127.0.0.1:50123',
      }).appBuilds,
    ).toMatchObject({ testMode: true, apiBase: 'http://127.0.0.1:50123' });
    for (const bad of [
      'http://127.0.0.1:50123', // without test mode
      'https://api.bitrise.io/',
      'https://api.bitrise.io/v0.1',
      'https://api.bitrise.io.ornek.com',
      'https://ornek.com',
    ])
      expect(() => loadConfig({ STUDIO_BITRISE_API_BASE: bad }), bad).toThrow(
        /STUDIO_BITRISE_API_BASE/,
      );
    for (const bad of ['http://localhost:50123', 'http://127.0.0.1', 'http://127.0.0.1:1/x'])
      expect(
        () => loadConfig({ STUDIO_BITRISE_TEST_MODE: '1', STUDIO_BITRISE_API_BASE: bad }),
        bad,
      ).toThrow(/STUDIO_BITRISE_API_BASE/);
  });

  it('design services: the real addresses, or a loopback mock only in sources test mode', () => {
    const names = [
      ['STUDIO_FIGMA_API_BASE', 'https://api.figma.com', 'figmaApiBase'],
      ['STUDIO_ZEPLIN_API_BASE', 'https://api.zeplin.dev', 'zeplinApiBase'],
      ['STUDIO_ZEPLIN_SHORT_BASE', 'https://zpl.io', 'zeplinShortBase'],
    ] as const;
    const mock = 'http://127.0.0.1:50124';
    for (const [name, real, field] of names) {
      expect(
        loadConfig({ STUDIO_SOURCES_TEST_MODE: '1', [name]: mock }).sources,
        name,
      ).toMatchObject({ testMode: true, [field]: mock });
      for (const bad of [mock, `${real}/`, `${real}/v1`, `${real}.ornek.com`, 'https://ornek.com'])
        expect(() => loadConfig({ [name]: bad }), bad).toThrow(new RegExp(name));
      for (const bad of ['http://localhost:50124', 'http://127.0.0.1', 'http://127.0.0.1:1/x'])
        expect(() => loadConfig({ STUDIO_SOURCES_TEST_MODE: '1', [name]: bad }), bad).toThrow(
          new RegExp(name),
        );
    }
    // Another feature's test mode does not open these.
    expect(() =>
      loadConfig({ STUDIO_BITRISE_TEST_MODE: '1', STUDIO_FIGMA_API_BASE: mock }),
    ).toThrow(/STUDIO_FIGMA_API_BASE/);
    // A hand-built config (tests) need not name the block.
    expect(sourcesOf({})).toEqual(loadConfig({}).sources);
  });

  it('K-438, Slack address: the real API, or a loopback mock only in Slack test mode', () => {
    expect(loadConfig({}).slack).toEqual({ testMode: false, apiBase: 'https://slack.com/api' });
    expect(
      loadConfig({ STUDIO_SLACK_TEST_MODE: '1', STUDIO_SLACK_API_BASE: 'http://127.0.0.1:50123' })
        .slack,
    ).toEqual({ testMode: true, apiBase: 'http://127.0.0.1:50123' });
    for (const bad of [
      'http://127.0.0.1:50123', // without test mode
      'https://slack.com/api/',
      'https://slack.com',
      'https://slack.com.ornek.com/api',
    ])
      expect(() => loadConfig({ STUDIO_SLACK_API_BASE: bad }), bad).toThrow(
        /STUDIO_SLACK_API_BASE/,
      );
    for (const bad of ['http://localhost:50123', 'http://127.0.0.1', 'http://127.0.0.1:1/x'])
      expect(
        () => loadConfig({ STUDIO_SLACK_TEST_MODE: '1', STUDIO_SLACK_API_BASE: bad }),
        bad,
      ).toThrow(/STUDIO_SLACK_API_BASE/);
  });

  it('recognises loopback hosts', () => {
    for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]'])
      expect(isLoopbackHost(host)).toBe(true);
    for (const host of ['0.0.0.0', '10.0.0.1', 'example.com', '127.0.0.1.evil.com', '::']) {
      expect(isLoopbackHost(host)).toBe(false);
    }
  });
});

describe('G-05: remote mode keeps a Host allowlist', () => {
  it('requires STUDIO_ALLOWED_HOSTS when listening on every interface', () => {
    expect(() => loadConfig({ STUDIO_HOST: '0.0.0.0', STUDIO_ALLOW_REMOTE: '1' })).toThrow(
      /STUDIO_ALLOWED_HOSTS/,
    );
    expect(() => loadConfig({ STUDIO_HOST: '::', STUDIO_ALLOW_REMOTE: '1' })).toThrow(
      /STUDIO_ALLOWED_HOSTS/,
    );
    // A concrete address is its own allowlist entry.
    expect(
      loadConfig({ STUDIO_HOST: '192.168.1.5', STUDIO_ALLOW_REMOTE: '1' }).allowedHosts,
    ).toEqual([]);
  });

  it('rejects entries that are not plain host names', () => {
    for (const bad of ['http://studio.lan', 'studio.lan:8901', 'studio.lan/x', '0.0.0.0', '*'])
      expect(() =>
        loadConfig({ STUDIO_HOST: '0.0.0.0', STUDIO_ALLOW_REMOTE: '1', STUDIO_ALLOWED_HOSTS: bad }),
      ).toThrow(/STUDIO_ALLOWED_HOSTS/);
  });
});
