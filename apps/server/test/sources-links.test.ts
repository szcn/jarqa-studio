import { describe, expect, it } from 'vitest';
import {
  designLinkKey,
  designLinksOf,
  figmaNodeId,
  LINKS_MAX,
  parseDesignUrl,
} from '../src/sources/links.ts';

/* K-443: design and document links in a Jira body. Every id here is made up. */

const KEY = 'AbCdEfGhIjKlMnOpQrStUv';
const P = '5f1a2b3c4d5e6f7a8b9c0d1e';
const S = '6a1b2c3d4e5f6a7b8c9d0e1f';

describe('Figma addresses', () => {
  it('node-id in every form the address and the API write it', () => {
    expect(figmaNodeId('12-34')).toBe('12:34');
    expect(figmaNodeId('12:34')).toBe('12:34');
    expect(figmaNodeId('I12:34;5:6')).toBe('I12:34;5:6');
    expect(figmaNodeId('I12-34;5-6')).toBe('I12:34;5:6');
    for (const bad of ['', 'abc', '12', '12:34:56', '12-34;x', '../1:2', null])
      expect(figmaNodeId(bad), String(bad)).toBeNull();
  });

  it('design, file, proto and board pages; the encoded colon; the branch form', () => {
    for (const page of ['design', 'file', 'proto', 'board'])
      expect(
        parseDesignUrl(`https://www.figma.com/${page}/${KEY}/Odeme-Akisi?node-id=12-34&t=abc`),
        page,
      ).toEqual({ kind: 'figma', fileKey: KEY, nodeId: '12:34', title: 'Odeme Akisi' });
    expect(parseDesignUrl(`https://figma.com/file/${KEY}/Ad?node-id=12%3A34`)).toMatchObject({
      nodeId: '12:34',
    });
    expect(
      parseDesignUrl(`https://www.figma.com/design/${KEY}/Ad?node-id=I12-34%3B5-6`),
    ).toMatchObject({ nodeId: 'I12:34;5:6' });
    expect(parseDesignUrl(`https://www.figma.com/design/${KEY}/Ad`)).toMatchObject({
      nodeId: null,
      title: 'Ad',
    });
    expect(parseDesignUrl(`https://www.figma.com/design/${KEY}`)).toMatchObject({ title: null });
    expect(
      parseDesignUrl(`https://www.figma.com/design/${KEY}/branch/BrAnChKeY12345678/Ad?node-id=1-2`),
    ).toEqual({ kind: 'figma', fileKey: 'BrAnChKeY12345678', nodeId: '1:2', title: 'Ad' });
  });

  it('refuses look-alikes', () => {
    for (const bad of [
      `https://figma.com.evil.example/design/${KEY}/x`,
      `https://evil.example/figma.com/design/${KEY}/x`,
      `https://user:pw@www.figma.com/design/${KEY}/x`,
      `https://www.figma.com:8443/design/${KEY}/x`,
      'https://www.figma.com/design/../../etc/x',
      'https://www.figma.com/community/file/123',
      `ftp://www.figma.com/design/${KEY}/x`,
    ])
      expect(parseDesignUrl(bad), bad).toBeNull();
  });
});

describe('Zeplin, Google and Confluence addresses', () => {
  it('a screen, a short link, a project without a screen', () => {
    expect(parseDesignUrl(`https://app.zeplin.io/project/${P}/screen/${S}`)).toEqual({
      kind: 'zeplin',
      projectId: P,
      screenId: S,
    });
    expect(parseDesignUrl(`https://app.zeplin.io/project/${P}/screen/${S}/version/${P}`)).toEqual({
      kind: 'zeplin',
      projectId: P,
      screenId: S,
    });
    expect(parseDesignUrl('https://zpl.io/aBcD123')).toEqual({
      kind: 'zeplin_short',
      code: 'aBcD123',
    });
    expect(parseDesignUrl(`https://app.zeplin.io/project/${P}`)).toEqual({ kind: 'zeplin_other' });
    // "Copy section web link".
    expect(parseDesignUrl(`https://app.zeplin.io/project/${P}?seid=${S}`)).toEqual({
      kind: 'zeplin_section',
      projectId: P,
      sectionId: S,
    });
    expect(parseDesignUrl(`https://app.zeplin.io/project/${P}?seid=../../x`)).toEqual({
      kind: 'zeplin_other',
    });
    expect(parseDesignUrl('https://zpl.io/a/b')).toBeNull();
    expect(
      parseDesignUrl(`https://app.zeplin.io.evil.example/project/${P}/screen/${S}`),
    ).toBeNull();
  });

  it('Google and Confluence are recognised, only to be listed', () => {
    expect(parseDesignUrl('https://docs.google.com/spreadsheets/d/1AbC/edit#gid=0')).toEqual({
      kind: 'google',
      product: 'sheets',
    });
    expect(parseDesignUrl('https://docs.google.com/document/d/1AbC/edit')).toMatchObject({
      product: 'docs',
    });
    expect(parseDesignUrl('https://drive.google.com/file/d/1AbC/view')).toMatchObject({
      product: 'drive',
    });
    expect(
      parseDesignUrl('https://ornek.atlassian.net/wiki/spaces/QA/pages/123456/Test+Plan%C4%B1'),
    ).toEqual({ kind: 'confluence', title: 'Test Planı' });
    // The site's own issue pages are not Confluence.
    expect(parseDesignUrl('https://ornek.atlassian.net/browse/KLM-1')).toBeNull();
  });
});

describe('links of a body', () => {
  const figma = `https://www.figma.com/design/${KEY}/Odeme?node-id=12-34`;

  it('ADF: link marks, cards and bare addresses; the same link twice is one', () => {
    const body = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Tasarım', marks: [{ type: 'link', attrs: { href: figma } }] },
            { type: 'text', text: ` yine: ${figma}.` },
            {
              type: 'inlineCard',
              attrs: { url: `https://app.zeplin.io/project/${P}/screen/${S}` },
            },
            {
              type: 'text',
              text: ' kısa: https://zpl.io/aBcD123, tablo: https://docs.google.com/spreadsheets/d/1/edit',
            },
          ],
        },
      ],
    };
    const { links, truncated } = designLinksOf(body);
    expect(truncated).toBe(false);
    expect(links.map((link) => link.kind)).toEqual(['figma', 'zeplin', 'zeplin_short', 'google']);
  });

  it('wiki text: trailing punctuation is not part of the address', () => {
    const { links } = designLinksOf(`Bakınız: [tasarım|${figma}]. Ayrıca *${figma}*`);
    expect(links).toEqual([{ kind: 'figma', fileKey: KEY, nodeId: '12:34', title: 'Odeme' }]);
  });

  it('two nodes of one file are two links; the ceiling is reported', () => {
    const two = designLinksOf(`${figma} https://www.figma.com/design/${KEY}/Odeme?node-id=12-35`);
    expect(two.links).toHaveLength(2);
    expect(new Set(two.links.map(designLinkKey)).size).toBe(2);
    const many = Array.from(
      { length: LINKS_MAX + 5 },
      (_, i) => `https://www.figma.com/design/${KEY}/A?node-id=1-${i + 1}`,
    ).join(' ');
    const cut = designLinksOf(many);
    expect(cut.links).toHaveLength(LINKS_MAX);
    expect(cut.truncated).toBe(true);
  });

  it('hostile shapes do not throw', () => {
    expect(designLinksOf(null).links).toEqual([]);
    expect(designLinksOf({ type: 'text', text: 5, content: 'x' }).links).toEqual([]);
    let deep: unknown = { type: 'text', text: figma };
    for (let i = 0; i < 100; i += 1) deep = { type: 'x', content: [deep] };
    expect(designLinksOf(deep)).toEqual({ links: [], truncated: true });
  });
});
