import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DefinitionRevision } from '@studio/contracts';
import { DefinitionConflictError, DefinitionPathError } from '../src/definitions/errors.ts';
import {
  DefinitionStore,
  EXTERNAL_EDIT_NOTE,
  resolveInside,
  sha256,
  splitRelativePath,
} from '../src/definitions/store.ts';
import type { DefinitionStoreOptions, DefinitionWriteStep } from '../src/definitions/store.ts';
import { AppError, NotFoundError, PayloadTooLargeError } from '../src/errors.ts';
import { skillVersionOf } from '../src/skills/service.ts';
import { tempDir } from './helpers.ts';
import { makeReadOnly, skillMd, snapshotTree, writeTree } from './skill-fixtures.ts';

interface Setup {
  root: string;
  builtinDir: string;
  userDir: string;
  open: (overrides?: Partial<DefinitionStoreOptions>) => DefinitionStore;
}

function setup(): Setup {
  const root = tempDir('studio-defs-');
  const builtinDir = path.join(root, 'library', 'skills');
  const userDir = path.join(root, 'data', 'skills');
  const open = (overrides: Partial<DefinitionStoreOptions> = {}): DefinitionStore =>
    new DefinitionStore({
      fileName: 'SKILL.md',
      label: 'Skill',
      builtinDir,
      userDir,
      versionOf: skillVersionOf,
      ...overrides,
    });
  return { root, builtinDir, userDir, open };
}

function conflictKind(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof DefinitionConflictError) {
      expect(err.statusCode).toBe(409);
      expect(err.code).toBe('conflict');
      expect(err.details?.[0]).toEqual({ path: 'kind', message: err.kind });
      return err.kind;
    }
    throw err;
  }
  throw new Error('expected a conflict');
}

function indexOf(userDir: string, name: string): { revisions: DefinitionRevision[] } & object {
  return JSON.parse(
    readFileSync(path.join(userDir, name, '.studio', 'index.json'), 'utf8'),
  ) as never;
}

describe('definition store: layout and revisions', () => {
  it('works with no builtins and no directories at all', () => {
    const { open, userDir, builtinDir } = setup();
    expect(open().list()).toEqual([]);
    expect(open({ builtinDir: null }).list()).toEqual([]);
    expect(open().get('nothing')).toBeNull();
    expect(() => open().require('nothing')).toThrow(NotFoundError);
    expect(existsSync(userDir)).toBe(false);
    expect(existsSync(builtinDir)).toBe(false);
  });

  it('creates the documented layout: main file, index, immutable revision 1', () => {
    const { open, userDir } = setup();
    const store = open();
    const markdown = skillMd('alpha');
    const record = store.create({ name: 'alpha', markdown, origin: 'user', note: 'ilk' });

    expect(record).toMatchObject({
      name: 'alpha',
      source: 'user',
      location: 'user',
      shadowsBuiltin: false,
      markdown,
      sha256: sha256(markdown),
      archived: false,
      revision: 1,
      oversize: false,
    });
    expect(record.revisions).toHaveLength(1);
    DefinitionRevision.parse(record.revisions[0]);
    expect(record.revisions[0]).toMatchObject({
      revision: 1,
      version: '1.0.0',
      origin: 'user',
      note: 'ilk',
    });
    expect(record.updatedAt).toBe(record.revisions[0]!.createdAt);

    const dir = path.join(userDir, 'alpha');
    expect(readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toBe(markdown);
    expect(readFileSync(path.join(dir, '.studio', 'revisions', '000001.md'), 'utf8')).toBe(
      markdown,
    );
    expect(indexOf(userDir, 'alpha')).toMatchObject({
      format: 1,
      source: 'user',
      archived: false,
      revisions: [{ revision: 1, sha256: sha256(markdown) }],
    });
    // No temp or staging leftovers.
    expect(readdirSync(userDir)).toEqual(['alpha']);
    expect(readdirSync(dir).sort()).toEqual(['.studio', 'SKILL.md']);
  });

  it('every save is a new revision; old revisions keep their content', () => {
    const { open, userDir } = setup();
    const store = open();
    const v1 = skillMd('alpha');
    const v2 = skillMd('alpha', { version: '1.1.0', body: 'İkinci sürüm.' });
    const v3 = skillMd('alpha', { version: '2.0.0', body: 'Üçüncü sürüm.' });
    store.create({ name: 'alpha', markdown: v1, origin: 'user' });
    store.save({ name: 'alpha', markdown: v2, origin: 'user', baseRevision: 1 });
    const record = store.save({ name: 'alpha', markdown: v3, origin: 'agent', baseRevision: 2 });

    expect(record.revision).toBe(3);
    expect(record.markdown).toBe(v3);
    expect(record.revisions.map((r) => [r.revision, r.version, r.origin])).toEqual([
      [1, '1.0.0', 'user'],
      [2, '1.1.0', 'user'],
      [3, '2.0.0', 'agent'],
    ]);
    expect(store.readRevision('alpha', 1)).toBe(v1);
    expect(store.readRevision('alpha', 2)).toBe(v2);
    expect(store.readRevision('alpha', 3)).toBe(v3);
    expect(() => store.readRevision('alpha', 4)).toThrow(NotFoundError);
    expect(readdirSync(path.join(userDir, 'alpha', '.studio', 'revisions')).sort()).toEqual([
      '000001.md',
      '000002.md',
      '000003.md',
    ]);
  });

  it('rejects a stale baseRevision with 409 and changes nothing', () => {
    const { open, userDir } = setup();
    const store = open();
    store.create({ name: 'alpha', markdown: skillMd('alpha'), origin: 'user' });
    store.save({ name: 'alpha', markdown: skillMd('alpha', { body: 'iki' }), origin: 'user' });
    const before = snapshotTree(userDir);
    expect(
      conflictKind(() =>
        store.save({
          name: 'alpha',
          markdown: skillMd('alpha', { body: 'üç' }),
          origin: 'user',
          baseRevision: 1,
        }),
      ),
    ).toBe('stale_revision');
    expect(snapshotTree(userDir)).toEqual(before);
  });

  it('saving identical content is a no-op', () => {
    const { open, userDir } = setup();
    const store = open();
    const markdown = skillMd('alpha');
    store.create({ name: 'alpha', markdown, origin: 'user' });
    const before = snapshotTree(userDir);
    expect(store.save({ name: 'alpha', markdown, origin: 'user', baseRevision: 1 }).revision).toBe(
      1,
    );
    expect(snapshotTree(userDir)).toEqual(before);
  });

  it('refuses a taken name, an invalid name and empty or oversize content', () => {
    const { open, userDir } = setup();
    const store = open();
    store.create({ name: 'alpha', markdown: skillMd('alpha'), origin: 'user' });
    expect(
      conflictKind(() =>
        store.create({ name: 'alpha', markdown: skillMd('alpha'), origin: 'user' }),
      ),
    ).toBe('name_conflict');
    for (const name of ['', '..', '../x', 'a/b', 'Upper', 'a_b', '.hidden', 'a--b', 'x'.repeat(65)])
      expect(() => store.create({ name, markdown: skillMd('x'), origin: 'user' })).toThrow(
        AppError,
      );
    expect(() =>
      store.create({ name: 'big', markdown: 'x'.repeat(200_001), origin: 'user' }),
    ).toThrow(PayloadTooLargeError);
    expect(() => store.create({ name: 'empty', markdown: '', origin: 'user' })).toThrow(AppError);
    expect(() =>
      store.save({ name: 'alpha', markdown: 'x'.repeat(200_001), origin: 'user' }),
    ).toThrow(PayloadTooLargeError);
    expect(readdirSync(userDir)).toEqual(['alpha']);
  });

  it('archives, rolls back (as a new revision), duplicates and deletes', () => {
    const { open, userDir } = setup();
    const store = open();
    const v1 = skillMd('alpha');
    const v2 = skillMd('alpha', { version: '1.0.1', body: 'değişti' });
    store.create({
      name: 'alpha',
      markdown: v1,
      origin: 'user',
      files: [{ path: 'references/r.md', data: Buffer.from('ref') }],
    });
    store.save({ name: 'alpha', markdown: v2, origin: 'user' });

    expect(store.setArchived('alpha', true).archived).toBe(true);
    expect(open().require('alpha').archived).toBe(true);
    expect(store.setArchived('alpha', false).archived).toBe(false);

    const rolled = store.rollback('alpha', 1);
    expect(rolled.revision).toBe(3);
    expect(rolled.markdown).toBe(v1);
    expect(rolled.revisions[2]).toMatchObject({ origin: 'rollback', version: '1.0.0' });
    expect(store.readRevision('alpha', 2)).toBe(v2);
    expect(() => store.rollback('alpha', 9)).toThrow(NotFoundError);

    const copy = store.duplicate('alpha', 'beta', skillMd('beta'), 'kopya');
    expect(copy).toMatchObject({ name: 'beta', revision: 1, source: 'user' });
    expect(copy.revisions[0]).toMatchObject({ origin: 'duplicate', note: 'kopya' });
    expect(store.listFiles('beta')).toEqual([
      { path: 'SKILL.md', size: Buffer.byteLength(skillMd('beta')) },
      { path: 'references/r.md', size: 3 },
    ]);
    expect(conflictKind(() => store.duplicate('alpha', 'beta', skillMd('beta')))).toBe(
      'name_conflict',
    );

    expect(store.delete('beta')).toBeNull();
    expect(store.get('beta')).toBeNull();
    expect(existsSync(path.join(userDir, 'beta'))).toBe(false);
    expect(() => store.delete('beta')).toThrow(NotFoundError);
  });

  it('survives a restart: a new store on the same directories sees everything', () => {
    const { open } = setup();
    const first = open();
    first.create({
      name: 'alpha',
      markdown: skillMd('alpha'),
      origin: 'import',
      source: 'imported',
    });
    first.save({ name: 'alpha', markdown: skillMd('alpha', { body: 'iki' }), origin: 'user' });
    first.setArchived('alpha', true);
    const expected = first.require('alpha');

    const second = open();
    expect(second.require('alpha')).toEqual(expected);
    expect(second.require('alpha').source).toBe('imported');
    expect(second.list().map((r) => r.name)).toEqual(['alpha']);
    expect(second.readRevision('alpha', 1)).toBe(skillMd('alpha'));
  });
});

describe('definition store: external edits', () => {
  it('adopts a file changed outside Studio as a new revision, once', () => {
    const { open, userDir } = setup();
    const store = open();
    store.create({ name: 'alpha', markdown: skillMd('alpha'), origin: 'user' });
    const edited = skillMd('alpha', { version: '3.2.1', body: 'elle düzenlendi' });
    writeFileSync(path.join(userDir, 'alpha', 'SKILL.md'), edited);

    const record = store.require('alpha');
    expect(record.revision).toBe(2);
    expect(record.markdown).toBe(edited);
    expect(record.revisions[1]).toMatchObject({
      origin: 'user',
      note: EXTERNAL_EDIT_NOTE,
      version: '3.2.1',
      sha256: sha256(edited),
    });
    // File and index agree, the revision content is stored, and nothing is adopted twice.
    expect(indexOf(userDir, 'alpha').revisions).toHaveLength(2);
    expect(store.readRevision('alpha', 2)).toBe(edited);
    expect(store.readRevision('alpha', 1)).toBe(skillMd('alpha'));
    expect(store.require('alpha').revision).toBe(2);
    expect(open().list()[0]!.revision).toBe(2);
    // The adopted revision is the base for the next save.
    expect(
      conflictKind(() =>
        store.save({ name: 'alpha', markdown: skillMd('alpha'), origin: 'user', baseRevision: 1 }),
      ),
    ).toBe('stale_revision');
  });

  it('adopts a directory dropped in by hand as revision 1', () => {
    const { open, userDir } = setup();
    writeTree(userDir, { 'dropped/SKILL.md': skillMd('dropped', { version: '0.4.0' }) });
    const record = open().require('dropped');
    expect(record).toMatchObject({ revision: 1, source: 'user', location: 'user' });
    expect(record.revisions[0]).toMatchObject({ origin: 'user', note: null, version: '0.4.0' });
    expect(
      readFileSync(path.join(userDir, 'dropped', '.studio', 'revisions', '000001.md'), 'utf8'),
    ).toBe(skillMd('dropped', { version: '0.4.0' }));
  });

  it('rebuilds a lost or corrupt index from the revision files', () => {
    const { open, userDir } = setup();
    const store = open();
    store.create({ name: 'alpha', markdown: skillMd('alpha'), origin: 'user' });
    store.save({
      name: 'alpha',
      markdown: skillMd('alpha', { version: '1.0.1', body: 'iki' }),
      origin: 'user',
    });
    const indexFile = path.join(userDir, 'alpha', '.studio', 'index.json');

    writeFileSync(indexFile, '{ not json');
    let record = open().require('alpha');
    expect(record.revisions.map((r) => [r.revision, r.version])).toEqual([
      [1, '1.0.0'],
      [2, '1.0.1'],
    ]);
    expect(record.revision).toBe(2);
    expect(JSON.parse(readFileSync(indexFile, 'utf8'))).toMatchObject({ format: 1 });

    rmSync(indexFile);
    record = open().require('alpha');
    expect(record.revision).toBe(2);
    expect(open().readRevision('alpha', 1)).toBe(skillMd('alpha'));
  });

  it('ignores directories that are not definitions', () => {
    const { open, userDir, root } = setup();
    writeTree(userDir, {
      'no-main/notes.txt': 'x',
      'Bad_Name/SKILL.md': skillMd('bad'),
      '.staging-dead/SKILL.md': skillMd('dead'),
      'stray.txt': 'x',
    });
    writeTree(root, { 'elsewhere/real/SKILL.md': skillMd('linked') });
    symlinkSync(path.join(root, 'elsewhere', 'real'), path.join(userDir, 'linked'));
    mkdirSync(path.join(userDir, 'main-is-link'));
    symlinkSync(
      path.join(root, 'elsewhere', 'real', 'SKILL.md'),
      path.join(userDir, 'main-is-link', 'SKILL.md'),
    );

    const store = open();
    expect(store.list()).toEqual([]);
    expect(store.get('linked')).toBeNull();
    expect(store.get('main-is-link')).toBeNull();
    // Stale staging directories of a dead process are swept on start.
    expect(existsSync(path.join(userDir, '.staging-dead'))).toBe(false);
    // The link target was neither read into the store nor modified.
    expect(readdirSync(path.join(root, 'elsewhere', 'real'))).toEqual(['SKILL.md']);
  });

  it('serves an oversize main file as oversize without reading it', () => {
    const { open, userDir } = setup();
    writeTree(userDir, { 'huge/SKILL.md': 'x'.repeat(900_000) });
    const record = open().require('huge');
    expect(record.oversize).toBe(true);
    expect(record.markdown).toBe('');
    expect(record.revision).toBe(1);
    expect(existsSync(path.join(userDir, 'huge', '.studio'))).toBe(false);
  });
});

describe('definition store: crash safety', () => {
  function crashAt(step: DefinitionWriteStep): {
    arm: () => void;
    hook: Partial<DefinitionStoreOptions>;
  } {
    let armed = false;
    return {
      arm: () => {
        armed = true;
      },
      hook: {
        afterStep: (current) => {
          if (armed && current === step) throw new Error(`crash after ${step}`);
        },
      },
    };
  }

  it('a crash after the revision file leaves the previous content current', () => {
    const { open, userDir } = setup();
    const crash = crashAt('revision');
    const store = open(crash.hook);
    const v1 = skillMd('alpha');
    const v2 = skillMd('alpha', { version: '1.0.1', body: 'yarım kalan' });
    store.create({ name: 'alpha', markdown: v1, origin: 'user' });
    crash.arm();
    expect(() => store.save({ name: 'alpha', markdown: v2, origin: 'user' })).toThrow('crash');

    // "Restart": the main file is the old one, complete and valid; history says revision 1.
    const restarted = open();
    expect(readFileSync(path.join(userDir, 'alpha', 'SKILL.md'), 'utf8')).toBe(v1);
    expect(restarted.require('alpha')).toMatchObject({ revision: 1, markdown: v1 });
    // The orphan revision file is simply overwritten by the next save.
    const v3 = skillMd('alpha', { version: '1.0.2', body: 'sonraki' });
    expect(
      restarted.save({ name: 'alpha', markdown: v3, origin: 'user', baseRevision: 1 }).revision,
    ).toBe(2);
    expect(restarted.readRevision('alpha', 2)).toBe(v3);
    expect(readdirSync(path.join(userDir, 'alpha')).sort()).toEqual(['.studio', 'SKILL.md']);
  });

  it('a crash after the rename (before the index) is repaired on the next read', () => {
    const { open, userDir } = setup();
    const crash = crashAt('main');
    const store = open(crash.hook);
    const v1 = skillMd('alpha');
    const v2 = skillMd('alpha', { version: '1.0.1', body: 'yazıldı ama dizine girmedi' });
    store.create({ name: 'alpha', markdown: v1, origin: 'user' });
    crash.arm();
    expect(() => store.save({ name: 'alpha', markdown: v2, origin: 'user' })).toThrow('crash');
    expect(indexOf(userDir, 'alpha').revisions).toHaveLength(1);

    const restarted = open();
    const record = restarted.require('alpha');
    expect(record.markdown).toBe(v2);
    expect(record.revision).toBe(2);
    expect(record.revisions[1]).toMatchObject({ sha256: sha256(v2), version: '1.0.1' });
    expect(restarted.readRevision('alpha', 1)).toBe(v1);
    expect(restarted.readRevision('alpha', 2)).toBe(v2);
    expect(indexOf(userDir, 'alpha').revisions).toHaveLength(2);
  });

  it('a crash while creating leaves no half-built definition behind', () => {
    for (const step of ['files', 'revision', 'main', 'index'] as const) {
      const { open, userDir } = setup();
      const crash = crashAt(step);
      const store = open(crash.hook);
      crash.arm();
      expect(() =>
        store.create({
          name: 'alpha',
          markdown: skillMd('alpha'),
          origin: 'user',
          files: [{ path: 'references/r.md', data: Buffer.from('r') }],
        }),
      ).toThrow('crash');
      expect(open().get('alpha')).toBeNull();
      expect(readdirSync(userDir)).toEqual([]);
    }
  });

  it('a new revision with supporting files that fails before the main file changes no file', () => {
    for (const step of ['files', 'revision'] as const) {
      const { open, userDir } = setup();
      const crash = crashAt(step);
      const store = open(crash.hook);
      const v1 = skillMd('alpha');
      store.create({
        name: 'alpha',
        markdown: v1,
        origin: 'user',
        files: [{ path: 'references/a.md', data: Buffer.from('eski') }],
      });
      crash.arm();
      expect(() =>
        store.save({
          name: 'alpha',
          markdown: skillMd('alpha', { version: '1.0.1', body: 'yeni' }),
          origin: 'import',
          files: [
            { path: 'references/a.md', data: Buffer.from('yeni') },
            { path: 'references/b.md', data: Buffer.from('yeni') },
            { path: 'assets/img/c.txt', data: Buffer.from('yeni') },
          ],
        }),
      ).toThrow('crash');

      const restarted = open();
      expect(restarted.require('alpha')).toMatchObject({ revision: 1, markdown: v1 });
      expect(restarted.listFiles('alpha').map((file) => file.path)).toEqual([
        'SKILL.md',
        'references/a.md',
      ]);
      expect(readFileSync(path.join(userDir, 'alpha', 'references', 'a.md'), 'utf8')).toBe('eski');
      // Nothing half-written is left lying around either.
      expect(readdirSync(path.join(userDir, 'alpha')).sort()).toEqual([
        '.studio',
        'SKILL.md',
        'references',
      ]);
      expect(readdirSync(path.join(userDir, 'alpha', 'references'))).toEqual(['a.md']);
    }
  });

  it('once the main file is replaced the supporting files are in place too', () => {
    const { open, userDir } = setup();
    const crash = crashAt('main');
    const store = open(crash.hook);
    store.create({
      name: 'alpha',
      markdown: skillMd('alpha'),
      origin: 'user',
      files: [{ path: 'references/a.md', data: Buffer.from('eski') }],
    });
    const v2 = skillMd('alpha', { version: '1.0.1', body: 'yeni' });
    crash.arm();
    expect(() =>
      store.save({
        name: 'alpha',
        markdown: v2,
        origin: 'import',
        files: [
          { path: 'references/a.md', data: Buffer.from('yeni') },
          { path: 'references/b.md', data: Buffer.from('yeni') },
        ],
      }),
    ).toThrow('crash');
    const restarted = open();
    expect(restarted.require('alpha')).toMatchObject({ revision: 2, markdown: v2 });
    expect(readFileSync(path.join(userDir, 'alpha', 'references', 'a.md'), 'utf8')).toBe('yeni');
    expect(readdirSync(path.join(userDir, 'alpha', 'references')).sort()).toEqual(['a.md', 'b.md']);
  });

  it('a crash while copying a builtin leaves the builtin visible and untouched', () => {
    const { open, userDir, builtinDir } = setup();
    writeTree(builtinDir, { 'core/SKILL.md': skillMd('core') });
    const crash = crashAt('main');
    const store = open(crash.hook);
    crash.arm();
    expect(() =>
      store.save({ name: 'core', markdown: skillMd('core', { body: 'x' }), origin: 'user' }),
    ).toThrow('crash');
    expect(open().require('core')).toMatchObject({ location: 'builtin', revision: 1 });
    expect(readdirSync(userDir)).toEqual([]);
  });
});

describe('definition store: builtins', () => {
  function withBuiltins(): Setup & { before: Record<string, string> } {
    const env = setup();
    writeTree(env.builtinDir, {
      'core/SKILL.md': skillMd('core', { version: '2.0.0' }),
      'core/references/guide.md': '# Kılavuz\n',
      'core/scripts/run.sh': '#!/bin/sh\necho no\n',
      'other/SKILL.md': skillMd('other'),
      'not-a-skill/readme.txt': 'x',
    });
    symlinkSync(
      path.join(env.builtinDir, 'core', 'SKILL.md'),
      path.join(env.builtinDir, 'core', 'references', 'link.md'),
    );
    const before = snapshotTree(path.join(env.root, 'library'));
    makeReadOnly(path.join(env.root, 'library'));
    return { ...env, before };
  }

  it('lists builtins read-only at revision 1', () => {
    const { open, root, before, userDir } = withBuiltins();
    const store = open();
    expect(store.list().map((r) => [r.name, r.source, r.location, r.revision])).toEqual([
      ['core', 'builtin', 'builtin', 1],
      ['other', 'builtin', 'builtin', 1],
    ]);
    const core = store.require('core');
    expect(core.revisions).toEqual([
      expect.objectContaining({ revision: 1, origin: 'builtin', version: '2.0.0' }),
    ]);
    expect(store.readRevision('core', 1)).toBe(skillMd('core', { version: '2.0.0' }));
    expect(store.hasBuiltin('core')).toBe(true);
    expect(store.hasBuiltin('nope')).toBe(false);
    expect(store.listFiles('core').map((f) => f.path)).toEqual([
      'SKILL.md',
      'references/guide.md',
      'scripts/run.sh',
    ]);
    expect(conflictKind(() => store.delete('core'))).toBe('builtin_read_only');
    expect(snapshotTree(path.join(root, 'library'))).toEqual(before);
    expect(existsSync(userDir)).toBe(false);
  });

  it('editing a builtin creates a shadowing user copy; the library is never written', () => {
    const { open, root, before, userDir } = withBuiltins();
    const store = open();
    const original = skillMd('core', { version: '2.0.0' });
    const edited = skillMd('core', { version: '2.0.1', body: 'kullanıcı düzenledi' });
    const record = store.save({ name: 'core', markdown: edited, origin: 'user', baseRevision: 1 });

    expect(record).toMatchObject({
      source: 'user',
      location: 'user',
      shadowsBuiltin: true,
      revision: 2,
      markdown: edited,
    });
    expect(record.revisions.map((r) => [r.revision, r.origin, r.version])).toEqual([
      [1, 'builtin', '2.0.0'],
      [2, 'user', '2.0.1'],
    ]);
    expect(store.readRevision('core', 1)).toBe(original);
    // Supporting files come along; the symlink does not.
    expect(store.listFiles('core').map((f) => f.path)).toEqual([
      'SKILL.md',
      'references/guide.md',
      'scripts/run.sh',
    ]);
    expect(readFileSync(path.join(userDir, 'core', 'references', 'guide.md'), 'utf8')).toBe(
      '# Kılavuz\n',
    );
    expect(store.list().map((r) => [r.name, r.source])).toEqual([
      ['core', 'user'],
      ['other', 'builtin'],
    ]);

    // Rollback to the builtin content, archive, restart: all in the user directory.
    expect(store.rollback('core', 1)).toMatchObject({ revision: 3, markdown: original });
    expect(store.setArchived('core', true).archived).toBe(true);
    expect(open().require('core')).toMatchObject({ revision: 3, archived: true });

    // Deleting the copy brings the builtin back.
    const builtin = store.delete('core');
    expect(builtin).toMatchObject({ location: 'builtin', revision: 1, markdown: original });
    expect(store.require('core')).toMatchObject({ source: 'builtin', archived: false });
    expect(snapshotTree(path.join(root, 'library'))).toEqual(before);
  });

  it('archiving and duplicating a builtin stays out of the library', () => {
    const { open, root, before } = withBuiltins();
    const store = open();
    const archived = store.setArchived('other', true);
    expect(archived).toMatchObject({ location: 'user', archived: true, revision: 1 });
    expect(archived.revisions[0]!.origin).toBe('builtin');
    expect(store.readRevision('other', 1)).toBe(skillMd('other'));

    const copy = store.duplicate('core', 'core-copy', skillMd('core-copy'));
    expect(copy).toMatchObject({ source: 'user', shadowsBuiltin: false, revision: 1 });
    expect(store.listFiles('core-copy').map((f) => f.path)).toContain('references/guide.md');
    expect(
      conflictKind(() => store.create({ name: 'core', markdown: skillMd('core'), origin: 'user' })),
    ).toBe('name_conflict');
    expect(snapshotTree(path.join(root, 'library'))).toEqual(before);
  });
});

describe('definition store: paths, links and limits', () => {
  it('splitRelativePath accepts plain relative paths only', () => {
    expect(splitRelativePath('references/a.md')).toEqual(['references', 'a.md']);
    expect(splitRelativePath('a')).toEqual(['a']);
    for (const bad of [
      '',
      '/etc/passwd',
      '..',
      '../x',
      'a/../b',
      'a/./b',
      './a',
      'a//b',
      'a/',
      '/a',
      'a\\b',
      '..\\x',
      'C:/x',
      'a\u0000b',
      'a\nb',
      'a\u001fb',
      'a\u007fb',
      'x'.repeat(301),
    ])
      expect(() => splitRelativePath(bad), JSON.stringify(bad)).toThrow(DefinitionPathError);
  });

  it('never follows a symbolic link when reading or listing', () => {
    const { open, userDir, root } = setup();
    const store = open();
    store.create({
      name: 'alpha',
      markdown: skillMd('alpha'),
      origin: 'user',
      files: [{ path: 'references/real.md', data: Buffer.from('gerçek') }],
    });
    writeTree(root, { 'secret/key.txt': 'SECRET', 'secret/dir/inner.txt': 'INNER' });
    const dir = path.join(userDir, 'alpha');
    symlinkSync(path.join(root, 'secret', 'key.txt'), path.join(dir, 'references', 'leak.md'));
    symlinkSync(path.join(root, 'secret', 'dir'), path.join(dir, 'assets'));
    symlinkSync(path.join(dir, 'references', 'real.md'), path.join(dir, 'inside-link.md'));

    expect(store.listFiles('alpha').map((f) => f.path)).toEqual(['SKILL.md', 'references/real.md']);
    expect(store.readFile('alpha', 'references/real.md', 100).data.toString()).toBe('gerçek');
    expect(() => store.readFile('alpha', 'references/leak.md', 100)).toThrow(DefinitionPathError);
    expect(() => store.readFile('alpha', 'assets/inner.txt', 100)).toThrow(DefinitionPathError);
    expect(() => store.readFile('alpha', 'inside-link.md', 100)).toThrow(DefinitionPathError);
    expect(() => store.readFile('alpha', '../../../secret/key.txt', 100)).toThrow(
      DefinitionPathError,
    );
    expect(() => store.readFile('alpha', path.join(root, 'secret', 'key.txt'), 100)).toThrow(
      DefinitionPathError,
    );
    expect(() => store.readFile('alpha', 'references', 100)).toThrow(NotFoundError);
    expect(() => store.readFile('alpha', 'missing.md', 100)).toThrow(NotFoundError);
    expect(() => store.readFile('alpha', '.studio/index.json', 100)).toThrow(NotFoundError);
    expect(() => resolveInside(dir, 'assets/inner.txt', false)).toThrow(DefinitionPathError);

    // A copy does not carry links either.
    store.duplicate('alpha', 'beta', skillMd('beta'));
    expect(snapshotTree(path.join(userDir, 'beta'))).not.toContain('<link>');
    expect(store.listFiles('beta').map((f) => f.path)).toEqual(['SKILL.md', 'references/real.md']);
  });

  it('readFile truncates at the byte limit', () => {
    const { open } = setup();
    const store = open();
    store.create({
      name: 'alpha',
      markdown: skillMd('alpha'),
      origin: 'user',
      files: [{ path: 'references/long.txt', data: Buffer.from('0123456789') }],
    });
    expect(store.readFile('alpha', 'references/long.txt', 4)).toMatchObject({
      size: 10,
      truncated: true,
    });
    expect(store.readFile('alpha', 'references/long.txt', 4).data.toString()).toBe('0123');
    expect(store.readFile('alpha', 'references/long.txt', 10).truncated).toBe(false);
  });

  it('rejects unsafe supporting files before writing anything', () => {
    const { open, userDir, root } = setup();
    const store = open();
    const bad = [
      '../escape.md',
      '/abs.md',
      'a/../../b.md',
      '.studio/index.json',
      '.STUDIO/index.json',
      'SKILL.md',
      'skill.md',
      'a\u0000.md',
      'a//b.md',
      'x.tmp-1',
    ];
    for (const badPath of bad) {
      expect(
        () =>
          store.create({
            name: 'alpha',
            markdown: skillMd('alpha'),
            origin: 'import',
            files: [
              { path: 'references/ok.md', data: Buffer.from('ok') },
              { path: badPath, data: Buffer.from('bad') },
            ],
          }),
        JSON.stringify(badPath),
      ).toThrow(DefinitionPathError);
    }
    for (const files of [
      ['a.md', 'a.md'],
      ['a.md', 'A.MD'],
      ['a', 'a/b.md'],
    ])
      expect(() =>
        store.create({
          name: 'alpha',
          markdown: skillMd('alpha'),
          origin: 'import',
          files: files.map((p) => ({ path: p, data: Buffer.from('x') })),
        }),
      ).toThrow(DefinitionPathError);
    expect(existsSync(userDir) ? readdirSync(userDir) : []).toEqual([]);
    expect(readdirSync(root).sort()).toEqual(['data'].filter(() => existsSync(userDir)));
  });

  it('does not write through a symlinked directory of an existing definition', () => {
    const { open, userDir, root } = setup();
    const store = open();
    store.create({ name: 'alpha', markdown: skillMd('alpha'), origin: 'user' });
    mkdirSync(path.join(root, 'outside'));
    symlinkSync(path.join(root, 'outside'), path.join(userDir, 'alpha', 'references'));
    const before = snapshotTree(path.join(userDir, 'alpha'));

    expect(() =>
      store.save({
        name: 'alpha',
        markdown: skillMd('alpha', { body: 'yeni' }),
        origin: 'import',
        files: [
          { path: 'assets/fine.txt', data: Buffer.from('fine') },
          { path: 'references/pwned.md', data: Buffer.from('pwned') },
        ],
      }),
    ).toThrow(DefinitionPathError);
    expect(readdirSync(path.join(root, 'outside'))).toEqual([]);
    // All or nothing: the harmless file was not written either, the definition is unchanged.
    expect(snapshotTree(path.join(userDir, 'alpha'))).toEqual(before);
    expect(store.require('alpha').revision).toBe(1);
  });

  it('refuses to keep revisions behind a symlinked .studio', () => {
    const { open, userDir, root } = setup();
    writeTree(userDir, { 'alpha/SKILL.md': skillMd('alpha') });
    mkdirSync(path.join(root, 'outside'));
    symlinkSync(path.join(root, 'outside'), path.join(userDir, 'alpha', '.studio'));
    const store = open();
    // Readable, but nothing is written through the link.
    expect(store.require('alpha').markdown).toBe(skillMd('alpha'));
    expect(() =>
      store.save({ name: 'alpha', markdown: skillMd('alpha', { body: 'x' }), origin: 'user' }),
    ).toThrow(DefinitionPathError);
    expect(readdirSync(path.join(root, 'outside'))).toEqual([]);
    expect(readFileSync(path.join(userDir, 'alpha', 'SKILL.md'), 'utf8')).toBe(skillMd('alpha'));
  });

  it('enforces file count and size limits', () => {
    const { open, userDir } = setup();
    const store = open();
    const make = (files: Array<{ path: string; data: Buffer }>) => () =>
      store.create({ name: 'alpha', markdown: skillMd('alpha'), origin: 'import', files });
    expect(make([{ path: 'big.bin', data: Buffer.alloc(2_000_001) }])).toThrow(
      PayloadTooLargeError,
    );
    expect(
      make(
        Array.from({ length: 6 }, (_, i) => ({ path: `f${i}.bin`, data: Buffer.alloc(1_900_000) })),
      ),
    ).toThrow(PayloadTooLargeError);
    expect(
      make(Array.from({ length: 201 }, (_, i) => ({ path: `f${i}.txt`, data: Buffer.from('x') }))),
    ).toThrow(PayloadTooLargeError);
    expect(existsSync(userDir) ? readdirSync(userDir) : []).toEqual([]);
    make([{ path: 'ok.bin', data: Buffer.alloc(2_000_000) }])();
    expect(store.listFiles('alpha').map((f) => f.size)).toContain(2_000_000);
  });
});
