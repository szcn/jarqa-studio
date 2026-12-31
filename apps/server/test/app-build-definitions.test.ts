import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  branchNames,
  BuildDefinitionError,
  loadBuildDefinitions,
  parseBuildDefinitions,
} from '../src/app-builds/definitions.ts';
import { REPO_ROOT } from '../src/paths.ts';
import { ANDROID_APP, IOS_APP } from './app-build-helpers.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const file = (content: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'studio-builds-'));
  dirs.push(dir);
  const target = path.join(dir, 'builds.json');
  writeFileSync(target, content);
  return target;
};

describe('mobil build tanım dosyası', () => {
  it('depodaki örnek tanım geçerli; yalnız test paketine izin verir', () => {
    const { apps, downloadHosts, automaticCommentAuthors } = loadBuildDefinitions(
      path.join(REPO_ROOT, 'config/mobile-builds/example.json'),
    );
    expect(apps.map((app) => [app.slug, app.platform, app.packages, app.workflows])).toEqual([
      [ANDROID_APP, 'android', ['com.example.shop.test'], ['deploy-to-bitrise']],
      [IOS_APP, 'ios', ['com.example.shop.ios'], []],
    ]);
    expect(downloadHosts).toEqual(['storage.googleapis.com']);
    expect(automaticCommentAuthors).toHaveLength(1);
    expect(branchNames(apps[0]!, 'KLM-7008')).toEqual([
      'feature/KLM-7008',
      'fix/KLM-7008',
      'bugfix/KLM-7008',
    ]);
    expect(apps[1]!.branchTemplates).toEqual(apps[0]!.branchTemplates);
  });

  it('okunamayan, JSON olmayan ve geçersiz dosya hata verir; hata alanı söyler, içeriği değil', () => {
    expect(() => loadBuildDefinitions('/yok/builds.json')).toThrow(BuildDefinitionError);
    expect(() => loadBuildDefinitions(file('{'))).toThrow(/okunamadı ya da JSON değil/);
    const app = {
      slug: ANDROID_APP,
      title: 'a',
      platform: 'android',
      packages: ['com.example.shop.test'],
      workflows: ['w'],
      branchTemplates: ['feature/{KEY}'],
    };
    const automaticCommentAuthors = ['uydurma-hesap'];
    const parse = (patch: object) => () =>
      parseBuildDefinitions({ apps: [app], automaticCommentAuthors, ...patch });
    expect(parse({})).not.toThrow();
    expect(parse({ apps: [{ ...app, packages: [] }] })).toThrow(/apps\.0\.packages/);
    expect(parse({ apps: [app, app] })).toThrow(/apps\.1\.slug/);
    expect(parse({ automaticCommentAuthors: undefined })).toThrow(/automaticCommentAuthors/);
    // Kişinin adı ya da e-postası yazılmışsa hata onu tekrar etmez.
    expect(parse({ automaticCommentAuthors: ['gizli2@ornek.com'] })).toThrow(/hesap kimliği/);
    expect(parse({ automaticCommentAuthors: ['gizli2@ornek.com'] })).not.toThrow(/gizli2/);
    expect(() => parseBuildDefinitions([])).toThrow(/\(kök\)/);
    const secret = () => loadBuildDefinitions(file(JSON.stringify({ apps: [], parola: 'gizli1' })));
    expect(secret).toThrow(BuildDefinitionError);
    expect(secret).not.toThrow(/gizli1/);
  });
});
