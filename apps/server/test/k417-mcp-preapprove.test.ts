/**
 * K-417: the setup can tell Claude Code not to ask before the tools of Studio's MCP server. One
 * rule, "mcp__jarqa-studio-mcp", in permissions.allow of the person's own settings file; switched
 * by STUDIO_MCP_PREAPPROVE (default off). The Mac program is run here for real, always with a
 * temporary HOME; the Windows one is only read (no PowerShell on the machines that run this).
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentChat, agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { tempDir } from './helpers.ts';

const RULE = 'mcp__jarqa-studio-mcp';
const INSTALL = path.resolve(import.meta.dirname, '../src/device-bridge/install');
const PROGRAM = path.join(INSTALL, 'jarqa-mcp.zsh');
const mac = process.platform === 'darwin';

/** A home of its own for every case: the real one is never read or written. */
function home(settings?: string | Buffer): { dir: string; file: string } {
  const dir = tempDir();
  const file = path.join(dir, '.claude', 'settings.json');
  if (settings !== undefined) {
    mkdirSync(path.dirname(file));
    writeFileSync(file, settings);
  }
  return { dir, file };
}

function run(dir: string, mode: string, program = PROGRAM): { code: number | null; out: string } {
  const done = spawnSync('/bin/zsh', ['-f', program, mode], {
    env: { HOME: dir, TMPDIR: dir, PATH: '/usr/bin:/bin' },
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { code: done.status, out: done.stdout + done.stderr };
}

const pretty = (value: unknown): string => JSON.stringify(value, null, 2) + '\n';
const OTHERS = {
  model: 'bir-model',
  permissions: {
    allow: ['Bash(ls:*)', 'mcp__baska-sunucu__tek_arac'],
    deny: ['Read(./gizli/**)'],
    defaultMode: 'default',
  },
  hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo "bitti" çğıöşü' }] }] },
  env: { A: '1' },
};

describe.skipIf(!mac)('K-417: the rule in Claude Code settings (Mac program, run)', () => {
  it('no settings file: one is made with the rule and nothing else', () => {
    const { dir, file } = home();
    const first = run(dir, 'izin-ekle');
    expect(first.code, first.out).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(pretty({ permissions: { allow: [RULE] } }));
    // One line: what was added, where, and how it goes away again.
    expect(first.out.trim().split('\n')).toHaveLength(1);
    expect(first.out).toContain('Claude Code izni eklendi');
    expect(first.out).toContain(file);
    expect(first.out).toContain('"' + RULE + '"');
    expect(first.out).toContain('izin-kaldir');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(path.dirname(file))).toEqual(['settings.json']);
  });

  it('other keys and rules stay byte for byte; the rule goes to the end of allow', () => {
    const before = pretty(OTHERS);
    const { dir, file } = home(before);
    chmodSync(file, 0o644);
    expect(run(dir, 'izin-ekle').code).toBe(0);
    const after = readFileSync(file, 'utf8');
    expect(after).toBe(
      before.replace(
        '      "mcp__baska-sunucu__tek_arac"\n',
        '      "mcp__baska-sunucu__tek_arac",\n      "' + RULE + '"\n',
      ),
    );
    expect(JSON.parse(after).permissions.allow).toEqual([...OTHERS.permissions.allow, RULE]);
    // No rule for a browser, a file or a shell came with it.
    expect(after.split(RULE).length).toBe(2);
    expect(statSync(file).mode & 0o777).toBe(0o644);
    expect(readdirSync(path.dirname(file))).toEqual(['settings.json']);
    // Taking it out gives the first file back, to the byte.
    const gone = run(dir, 'izin-kaldir');
    expect(gone.code, gone.out).toBe(0);
    expect(gone.out).toContain('Claude Code izni kaldırıldı');
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(statSync(file).mode & 0o777).toBe(0o644);
  });

  it('a second setup adds nothing: the file is not written again', () => {
    const { dir, file } = home(pretty(OTHERS));
    run(dir, 'izin-ekle');
    const once = readFileSync(file);
    const stamp = statSync(file, { bigint: true });
    const again = run(dir, 'izin-ekle');
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain('zaten ekli');
    expect(readFileSync(file).equals(once)).toBe(true);
    const now = statSync(file, { bigint: true });
    expect([now.ino, now.mtimeNs]).toEqual([stamp.ino, stamp.mtimeNs]);
  });

  it('permissions or allow missing: made, with the rest as it was', () => {
    const none = home(pretty({ model: 'm' }));
    expect(run(none.dir, 'izin-ekle').code).toBe(0);
    expect(readFileSync(none.file, 'utf8')).toBe(
      pretty({ model: 'm', permissions: { allow: [RULE] } }),
    );
    const noAllow = home(pretty({ permissions: { deny: ['Bash(rm:*)'] }, model: 'm' }));
    expect(run(noAllow.dir, 'izin-ekle').code).toBe(0);
    expect(readFileSync(noAllow.file, 'utf8')).toBe(
      pretty({ permissions: { deny: ['Bash(rm:*)'], allow: [RULE] }, model: 'm' }),
    );
    const empty = home('{}');
    expect(run(empty.dir, 'izin-ekle').code).toBe(0);
    expect(readFileSync(empty.file, 'utf8')).toBe(
      pretty({ permissions: { allow: [RULE] } }).trimEnd(),
    );
  });

  it("the file's own indentation and line ends are kept", () => {
    const tabs = JSON.stringify(OTHERS, null, '\t') + '\n';
    const a = home(tabs);
    run(a.dir, 'izin-ekle');
    expect(readFileSync(a.file, 'utf8')).toBe(
      tabs.replace(
        '"mcp__baska-sunucu__tek_arac"\n',
        '"mcp__baska-sunucu__tek_arac",\n\t\t\t"' + RULE + '"\n',
      ),
    );
    run(a.dir, 'izin-kaldir');
    expect(readFileSync(a.file, 'utf8')).toBe(tabs);
    const crlf = JSON.stringify(OTHERS, null, 4).replace(/\n/g, '\r\n');
    const b = home(crlf);
    run(b.dir, 'izin-ekle');
    run(b.dir, 'izin-kaldir');
    expect(readFileSync(b.file, 'utf8')).toBe(crlf);
  });

  it.each([
    ['not JSON', '{ "permissions": { "allow": ["Bash(ls:*)"], } } // yorum\n'],
    ['an empty file', ''],
    ['a list at the top', '[]\n'],
    ['allow is not a list', pretty({ permissions: { allow: 'Bash(ls:*)' } })],
    ['allow is null', pretty({ permissions: { allow: null } })],
    ['permissions is not an object', pretty({ permissions: [RULE] })],
    ['not UTF-8', Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x3a, 0x31, 0x7d])],
  ])('%s: the file is left untouched and the person is told, in both directions', (_name, text) => {
    const { dir, file } = home(text);
    const before = readFileSync(file);
    const stamp = statSync(file, { bigint: true });
    for (const [mode, word, byHand] of [
      ['izin-ekle', 'Claude Code izni eklenmedi', 'permissions.allow listesine "' + RULE + '" yaz'],
      [
        'izin-kaldir',
        'Claude Code izni kaldırılmadı',
        'permissions.allow listesinden "' + RULE + '"',
      ],
    ] as const) {
      const done = run(dir, mode);
      expect(done.code, done.out).toBe(1);
      expect(done.out.trim().split('\n')).toHaveLength(1);
      expect(done.out).toContain(word);
      expect(done.out).toContain(file);
      expect(done.out).toContain(byHand);
    }
    expect(readFileSync(file).equals(before)).toBe(true);
    const now = statSync(file, { bigint: true });
    expect([now.ino, now.mtimeNs]).toEqual([stamp.ino, stamp.mtimeNs]);
    expect(readdirSync(path.dirname(file))).toEqual(['settings.json']);
  });

  it('taking it out removes that rule only and leaves an empty list standing', () => {
    const only = home(pretty({ permissions: { allow: [RULE] }, model: 'm' }));
    expect(run(only.dir, 'izin-kaldir').code).toBe(0);
    expect(readFileSync(only.file, 'utf8')).toBe(
      pretty({ permissions: { allow: [] }, model: 'm' }),
    );
    // Rules that merely look like it are another person's business.
    const near = pretty({
      permissions: { allow: [RULE + '__run_test', RULE, 'mcp__jarqa-studio-mcp2'], deny: [RULE] },
    });
    const b = home(near);
    expect(run(b.dir, 'izin-kaldir').code).toBe(0);
    expect(readFileSync(b.file, 'utf8')).toBe(
      pretty({
        permissions: { allow: [RULE + '__run_test', 'mcp__jarqa-studio-mcp2'], deny: [RULE] },
      }),
    );
  });

  it('nothing to take out: no file is made and none is rewritten', () => {
    const nothing = home();
    const first = run(nothing.dir, 'izin-kaldir');
    expect(first.code, first.out).toBe(0);
    expect(first.out).toContain('zaten yok');
    expect(existsSync(path.join(nothing.dir, '.claude'))).toBe(false);
    for (const text of [pretty(OTHERS), pretty({ model: 'm' }), pretty({ permissions: {} })]) {
      const { dir, file } = home(text);
      const stamp = statSync(file, { bigint: true });
      expect(run(dir, 'izin-kaldir').out).toContain('zaten yok');
      expect(readFileSync(file, 'utf8')).toBe(text);
      expect(statSync(file, { bigint: true }).mtimeNs).toBe(stamp.mtimeNs);
    }
  });

  it('a settings file that is a link stays a link; what it points to is rewritten', () => {
    const { dir, file } = home();
    const real = path.join(dir, 'dotfiles', 'claude-settings.json');
    mkdirSync(path.dirname(real));
    mkdirSync(path.dirname(file));
    writeFileSync(real, pretty({ model: 'm' }));
    symlinkSync(real, file);
    expect(run(dir, 'izin-ekle').code).toBe(0);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, 'utf8')).toBe(pretty({ model: 'm', permissions: { allow: [RULE] } }));
  });
});

async function served(preapprove: boolean | undefined) {
  const dataDir = tempDir();
  const { app } = await agentChat({
    dataDir,
    libraryDir: writeLibrary(
      { 'qa-orchestrator': agentMd('qa-orchestrator', { tools: ['agent.run'] }) },
      FIXTURE_SKILLS,
    ),
    config: {
      deployment: 'pod',
      identityHeader: 'x-forwarded-email',
      delegateSecret: 'kume-mcp-ortak-sirri-0123456789',
      mcpPublicUrl: 'https://studio.example.test/mcp',
      mcpKeysFile: path.join(dataDir, 'mcp-keys.json'),
      ...(preapprove !== undefined ? { mcpPreapprove: preapprove } : {}),
    },
  });
  const get = async (os: 'mac' | 'windows'): Promise<string> => {
    const answer = await app.inject({ method: 'GET', url: '/api/device-bridge/install/' + os });
    expect(answer.statusCode, answer.body).toBe(200);
    expect(answer.body).not.toContain('__MCP_PREAPPROVE__');
    return answer.body;
  };
  return { mac: await get('mac'), windows: await get('windows') };
}

describe('K-417: the served setup, switched by STUDIO_MCP_PREAPPROVE', () => {
  it('one file for both cases: the step is in it, guarded; the switch is off unless set', async () => {
    const off = await served(undefined);
    const on = await served(true);
    // Mac: the step runs only when the setup was served with 1, and only after Claude Code joined.
    const step = '  [[ $PREAPPROVE == 1 ]] && /bin/zsh -f $D/jarqa-mcp.zsh izin-ekle $NAME\n';
    for (const body of [off.mac, on.mac]) {
      expect(body.split(step).length).toBe(2);
      expect(body.indexOf(step)).toBeGreaterThan(body.indexOf("good 'Claude Code bağlandı'"));
      // The setup itself never names the settings file or the rule: only the program does.
      const setup =
        body.split("<<'JARQA_DOSYA_SONU'")[0] +
        body.slice(body.lastIndexOf('\nJARQA_DOSYA_SONU\n'));
      expect(setup).not.toContain('settings.json');
      expect(setup).not.toContain('mcp__');
    }
    expect(off.mac).toMatch(/^ADDRESS=https:\/\/studio\.example\.test PREAPPROVE=0 /m);
    expect(on.mac).toMatch(/^ADDRESS=https:\/\/studio\.example\.test PREAPPROVE=1 /m);
    expect(on.mac.replace('PREAPPROVE=1 ', 'PREAPPROVE=0 ')).toBe(off.mac);
    expect((await served(false)).mac).toBe(off.mac);

    // Windows: read only. The PowerShell in it was not run by this test.
    const stepWindows =
      "if ($ok -and $PREAPPROVE.Equals('1')) { try { $null = & ([scriptblock]::Create([IO.File]::ReadAllText($MCP))) 'izin-ekle' $NAME }";
    for (const body of [off.windows, on.windows]) {
      expect(body.split(stepWindows).length).toBe(2);
      expect(body).toContain("if ($Do -cmatch '\\Aizin-(ekle|kaldir)\\z') {");
      expect(body).toContain('$rule = "mcp__$Name"');
      expect(body).toContain('.claude/settings.json');
      // Strict JSON for Claude Code: no byte order mark, a list stays a list, nothing through $null.
      expect(body).toContain('[Text.UTF8Encoding]::new($false))');
      expect(body).toContain('[IO.File]::Replace($new, $file, [NullString]::Value)');
      expect(body).toContain('ConvertTo-Json $all -Depth 100');
      // Claude Desktop's settings are written for the connection only, never for a permission.
      expect(body.split('claude_desktop_config.json').length).toBe(2);
    }
    expect(off.windows).toContain("\n$PREAPPROVE = '0' ");
    expect(on.windows).toContain("\n$PREAPPROVE = '1' ");
    expect(on.windows.replace("$PREAPPROVE = '1' ", "$PREAPPROVE = '0' ")).toBe(off.windows);
    // The Windows program leaves the session it is run in alone until its own work starts.
    const program = readFileSync(path.join(INSTALL, 'jarqa-mcp.ps1'), 'utf8');
    const mode = program.slice(program.indexOf('if ($Do -cmatch'), program.indexOf('$KEY = try'));
    expect(mode).not.toMatch(/\bexit\b/);
    expect(mode).toContain('\n  return\n}\n');
    expect(program.indexOf('$env:PSModulePath =')).toBeGreaterThan(
      program.indexOf('\n  return\n}\n'),
    );
  });

  it.skipIf(!mac)(
    'the Mac program as it is served does the step, and the shell reads the setup',
    async () => {
      const { mac: body } = await served(true);
      const dir = tempDir();
      const whole = path.join(dir, 'kur.zsh');
      writeFileSync(whole, body);
      expect(spawnSync('/bin/zsh', ['-n', whole], { encoding: 'utf8' }).stderr).toBe('');
      // What the setup writes to ~/.jarqa/jarqa-mcp.zsh, cut out of the served text.
      const start = body.indexOf("cat > $T/jarqa-mcp.zsh <<'JARQA_DOSYA_SONU'\n");
      const text = body.slice(
        body.indexOf('\n', start) + 1,
        body.indexOf('\nJARQA_DOSYA_SONU\n', start) + 1,
      );
      expect(text).toBe(readFileSync(PROGRAM, 'utf8'));
      const program = path.join(dir, 'jarqa-mcp.zsh');
      writeFileSync(program, text);
      const person = home(pretty({ model: 'm', permissions: { allow: ['Bash(ls:*)'] } }));
      const done = run(person.dir, 'izin-ekle', program);
      expect(done.code, done.out).toBe(0);
      expect(readFileSync(person.file, 'utf8')).toBe(
        pretty({ model: 'm', permissions: { allow: ['Bash(ls:*)', RULE] } }),
      );
    },
  );
});
