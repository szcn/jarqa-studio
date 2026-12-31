import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AppBuildDefinitionFile } from '@studio/contracts';
import { REPO_ROOT } from '../src/paths.ts';
import { tempDir } from './helpers.ts';

/*
 * Bitrise comments as Jira stores them (ADF), rebuilt from their structure only. Every id, install
 * address and message here is made up; the app slugs are the ones in `config/mobile-builds`.
 */
export const ANDROID_APP = 'a1b2c3d4e5f60718';
export const IOS_APP = 'b2c3d4e5f6071829';
export const SITE = 'https://ornek.atlassian.net';

/** The made-up account that writes Bitrise's automatic comments, and a person's. */
export const SHARED_ACCOUNT = '557058:uydurma-ortak-hesap';
export const OTHER_ACCOUNT = '557058:uydurma-kisi-hesabi';

/** The repository's definition file with the made-up shared account instead of the real one. */
export function definitionFile(): string {
  const real = readFileSync(`${REPO_ROOT}/config/mobile-builds/example.json`, 'utf8');
  const file = path.join(tempDir(), 'mobile-builds.json');
  writeFileSync(
    file,
    JSON.stringify({
      ...AppBuildDefinitionFile.parse(JSON.parse(real)),
      automaticCommentAuthors: [SHARED_ACCOUNT],
    }),
  );
  return file;
}

export type Adf = Record<string, unknown>;

export const text = (value: string, href?: string): Adf => ({
  type: 'text',
  text: value,
  ...(href === undefined ? {} : { marks: [{ type: 'link', attrs: { href } }] }),
});
export const card = (url: string): Adf => ({ type: 'inlineCard', attrs: { url } });
export const para = (...content: Adf[]): Adf => ({ type: 'paragraph', content });
export const adf = (...content: Adf[]): Adf => ({ type: 'doc', version: 1, content });
export const row = (label: string, ...value: Adf[]): Adf => ({
  type: 'tableRow',
  content: [
    { type: 'tableHeader', attrs: {}, content: [para(text(label))] },
    { type: 'tableCell', attrs: {}, content: [para(...value)] },
  ],
});
export const table = (...rows: Adf[]): Adf => ({ type: 'table', attrs: {}, content: rows });

export const installUrl = (artifact: string, app = ANDROID_APP): string =>
  `https://app.bitrise.io/app/${app}/installable-artifacts/${artifact}/public-install-page/uydurmasayfa01`;
export const buildUrl = (build: string, app = ANDROID_APP): string =>
  `https://app.bitrise.io/app/${app}/build/${build}`;

/** Bitrise's automatic comment: a table, a QR image and "Show build details". */
export function templateComment(options: {
  build: string;
  artifact: string;
  /** The Jira key in the branch, stored as an inline card after `feature/`. */
  key?: string;
  app?: string;
  message?: Adf[];
  /** The Jira site the branch card points to. */
  site?: string;
}): Adf {
  const { build, artifact, key, app = ANDROID_APP, site = SITE } = options;
  const message = options.message ?? [text('Uydurma ileti')];
  const install = installUrl(artifact, app);
  const qr = `https://api.qrserver.com/v1/create-qr-code/?size=100x100&data=${encodeURIComponent(install)}`;
  return adf(
    para(text('New build is ready to test')),
    table(
      row('Download URL', text('Install page', install)),
      row('QR Code', text(qr, qr)),
      row('Message', ...message),
      row('Build number', text('10001')),
      row('Author', text('Uydurma Kişi')),
      ...(key === undefined
        ? []
        : [row('Branch', text('feature/'), card(`${site}/browse/${key}#icft=${key}`))]),
      row('Commit hash', text('0123456789abcdef0123456789abcdef01234567')),
    ),
    {
      type: 'mediaSingle',
      content: [{ type: 'media', attrs: { type: 'external', url: qr } }],
    },
    para(text('Show build details', buildUrl(build, app))),
  );
}

/** A person's comment: a sentence, a line break and the pasted install link. */
export const manualComment = (href: string, visible = href): Adf =>
  adf(para(text('Bununla test edebilirsiniz:'), { type: 'hardBreak' }, text(visible, href)));
