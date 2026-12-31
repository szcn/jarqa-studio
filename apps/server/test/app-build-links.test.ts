import { describe, expect, it } from 'vitest';
import { bitriseLinksOf, parseBitriseUrl } from '../src/app-builds/links.ts';
import { adfToText, sanitizeJiraText } from '../src/jira/text.ts';
import {
  adf,
  ANDROID_APP,
  buildUrl,
  card,
  installUrl,
  IOS_APP,
  manualComment,
  para,
  row,
  SITE,
  table,
  templateComment,
  text,
} from './app-build-helpers.ts';

const BUILD = '11111111-2222-4333-8444-555555555555';
const BUILD_2 = '99999999-2222-4333-8444-555555555555';
const ART = 'a1b2c3d4e5f60718';
const ART_2 = 'b1b2c3d4e5f60718';

const links = (body: unknown, options: { template?: boolean } = {}) =>
  bitriseLinksOf(body, {
    site: { origin: SITE, basePath: '' },
    allowTemplate: options.template ?? true,
  });

describe('Bitrise adresi', () => {
  it('yalnız https://app.bitrise.io/app/<uygulama>/ altındaki build ve kurulum adresi okunur', () => {
    expect(parseBitriseUrl(buildUrl(BUILD))).toEqual({
      appSlug: ANDROID_APP,
      buildSlug: BUILD,
      artifactSlug: null,
    });
    expect(parseBitriseUrl(`${buildUrl(BUILD)}?tab=artifacts#x`)?.buildSlug).toBe(BUILD);
    // Kurulum sayfasının gizli parçası dönmez.
    const install = parseBitriseUrl(installUrl(ART));
    expect(install).toEqual({ appSlug: ANDROID_APP, buildSlug: null, artifactSlug: ART });
    expect(JSON.stringify(install)).not.toContain('uydurmasayfa01');
  });

  it('sahte sunucu, başka şema, port, kullanıcı bilgisi ve başka yol aday sayılmaz', () => {
    const path = `/app/${ANDROID_APP}/build/${BUILD}`;
    for (const bad of [
      `https://app.bitrise.io.ornek.com${path}`,
      `https://ornek.com/https://app.bitrise.io${path}`,
      `https://ornek.com/?u=https://app.bitrise.io${path}`,
      `https://app.bitrise.io@ornek.com${path}`,
      `https://biri:parola@app.bitrise.io${path}`,
      `https://app.bitrise.io:8443${path}`,
      `http://app.bitrise.io${path}`,
      `https://bitrise.io${path}`,
      `https://xapp.bitrise.io${path}`,
      `https://app.bitrise.io./app/${ANDROID_APP}/build/${BUILD}`,
      `https://app.bitrise.io/build/${BUILD}`,
      `https://app.bitrise.io/app/${ANDROID_APP}`,
      `https://app.bitrise.io/app/${ANDROID_APP}/build/`,
      `https://app.bitrise.io/app/${ANDROID_APP}/build/%2e%2e%2fsettings`,
      `https://app.bitrise.io/app/../build/${BUILD}`,
      `https://api.qrserver.com/v1/?data=${encodeURIComponent(installUrl(ART))}`,
      'javascript:alert(1)',
      'app.bitrise.io',
      '',
    ])
      expect(parseBitriseUrl(bad), bad).toBeNull();
  });
});

describe('yorumdan link okuma', () => {
  it('şablon yorum: kimlikler bağlantı işaretinden, dal anahtarı satır içi karttan gelir', () => {
    const result = links(templateComment({ build: BUILD, artifact: ART, key: 'KLM-7008' }));
    expect(result).toEqual({
      links: [
        {
          appSlug: ANDROID_APP,
          buildSlug: BUILD,
          artifactSlug: ART,
          kind: 'template',
          branchKey: 'KLM-7008',
        },
      ],
      truncated: false,
    });
  });

  it('elle yazılmış yorum: her link ayrı adaydır, dal anahtarı aranmaz', () => {
    expect(links(manualComment(installUrl(ART), 'şu build')).links).toEqual([
      {
        appSlug: ANDROID_APP,
        buildSlug: null,
        artifactSlug: ART,
        kind: 'manual',
        branchKey: null,
      },
    ]);
    const both = adf(para(text('a', installUrl(ART)), text(' b ', buildUrl(BUILD))));
    expect(links(both).links.map((l) => [l.kind, l.buildSlug, l.artifactSlug])).toEqual([
      ['manual', null, ART],
      ['manual', BUILD, null],
    ]);
  });

  it('şablon kararı yapıdan gelir: tablo ya da aynı uygulamanın build linki yoksa elle sayılır', () => {
    const kinds = (body: unknown) => links(body).links.map((l) => l.kind);
    const onlyInstall = adf(table(row('Download URL', text('x', installUrl(ART)))));
    expect(kinds(onlyInstall)).toEqual(['manual']);
    const otherApp = adf(
      table(row('Download URL', text('x', installUrl(ART)))),
      para(text('y', buildUrl(BUILD, IOS_APP))),
    );
    expect(kinds(otherApp)).toEqual(['manual', 'manual']);
    // Hangi build'e ait olduğu belli değil: eşleştirilmez.
    const twoBuilds = adf(
      table(row('Download URL', text('x', installUrl(ART)))),
      para(text('y', buildUrl(BUILD)), text('z', buildUrl(BUILD_2))),
    );
    expect(kinds(twoBuilds)).toEqual(['manual', 'manual', 'manual']);
    // İşin açıklaması hiçbir zaman şablon sayılmaz.
    expect(
      links(templateComment({ build: BUILD, artifact: ART }), { template: false }).links.map(
        (l) => l.kind,
      ),
    ).toEqual(['manual', 'manual']);
  });

  it('şablon yorumdaki fazladan link (ör. commit iletisinden) elle sayılır', () => {
    const body = templateComment({
      build: BUILD,
      artifact: ART,
      message: [text('bak', installUrl(ART_2))],
    });
    // Hangi build'e ait olduğu bilinmiyor: şablonla eşleştirilmez, farklıysa kullanıcıya sorulur.
    expect(links(body).links.map((l) => [l.kind, l.artifactSlug, l.buildSlug])).toEqual([
      ['template', ART, BUILD],
      ['manual', ART_2, null],
    ]);
  });

  it('düz metin, işaretlenmemiş adres, kart ve wiki metni okunur; noktalama adrese girmez', () => {
    const plain = adf(para(text(`Son hali (${buildUrl(BUILD)}). Teşekkürler`)));
    expect(links(plain).links.map((l) => l.buildSlug)).toEqual([BUILD]);
    for (const type of ['inlineCard', 'blockCard', 'embedCard'])
      expect(
        links(adf({ type, attrs: { url: buildUrl(BUILD) } })).links.map((l) => l.buildSlug),
        type,
      ).toEqual([BUILD]);
    expect(links(`Test: [kurulum|${installUrl(ART)}], olmadı.`).links).toEqual([
      expect.objectContaining({ artifactSlug: ART, kind: 'manual' }),
    ]);
    const wiki = [
      `|Download URL|[Install|${installUrl(ART)}]|`,
      '|Branch|feature/KLM-7008|',
      `[Show build details|${buildUrl(BUILD)}]`,
    ].join('\n');
    expect(links(wiki).links).toEqual([
      {
        appSlug: ANDROID_APP,
        buildSlug: BUILD,
        artifactSlug: ART,
        kind: 'template',
        branchKey: 'KLM-7008',
      },
    ]);
  });

  it('B11: düz metindeki kalın, eğik, altı ve üstü çizili adres kaybolmaz', () => {
    const url = buildUrl(BUILD);
    for (const marked of [
      `*${url}*`,
      `_${url}_`,
      `+${url}+`,
      `~${url}~`,
      `Son hali: *${url}*.`,
      `_*${url}*_, denendi`,
    ])
      for (const body of [marked, adf(para(text(marked)))])
        expect(
          links(body).links.map((l) => l.buildSlug),
          marked,
        ).toEqual([BUILD]);
    expect(links(`*${installUrl(ART)}*`).links.map((l) => l.artifactSlug)).toEqual([ART]);
  });

  it('S2: uzun noktalama dizisi ve çok sayıda link sunucuyu bekletmez', () => {
    const timed = (body: unknown) => {
      const from = performance.now();
      const { links: found } = links(body);
      return { found, ms: performance.now() - from };
    };
    // Sınırlar bol: doğrusal kod bunları milisaniyelerde bitirir, karesel kod saniyeler sürer.
    const dots = `https://ornek.com/${'.'.repeat(1900)}x`;
    const long = timed(adf(...Array.from({ length: 4000 }, () => para(text(dots)))));
    expect(long.found).toEqual([]);
    expect(long.ms).toBeLessThan(2000);

    // Tabloda çok sayıda kurulum linki ve iki build linki: hiçbiri şablon sayılmaz.
    const marks = Array.from({ length: 30_000 }, (_, i) => ({
      type: 'link',
      attrs: { href: installUrl(`a1b2c3d4${String(10_000_000 + i)}`) },
    }));
    const cell = [
      { type: 'text', text: 'Kur', marks },
      text('1', buildUrl(BUILD)),
      text('2', buildUrl(BUILD_2)),
    ];
    const many = timed(adf(table(row('Kurulum', ...cell))));
    expect(many.found).toHaveLength(30_002);
    expect(new Set(many.found.map((l) => l.kind))).toEqual(new Set(['manual']));
    expect(many.ms).toBeLessThan(2000);
  });

  it('görünen metin adres gibi olsa da yalnız bağlantının kendisi sayılır', () => {
    expect(links(manualComment('https://ornek.com/x', buildUrl(BUILD))).links).toEqual([]);
    expect(
      links(manualComment(buildUrl(BUILD_2), buildUrl(BUILD))).links.map((l) => l.buildSlug),
    ).toEqual([BUILD_2]);
  });

  it('QR adresinin içindeki kopya ve görselin adresi aday sayılmaz', () => {
    const qr = `https://api.qrserver.com/v1/?data=${encodeURIComponent(installUrl(ART))}`;
    const rawQr = `https://api.qrserver.com/v1/?data=${installUrl(ART)}`;
    const media = { type: 'media', attrs: { type: 'external', url: installUrl(ART) } };
    expect(links(adf(para(text(qr), text(rawQr), text('qr', qr)), media)).links).toEqual([]);
  });

  it('dal anahtarı: yalnız işin kendi sitesi ve hücrenin tamamı dal adıysa', () => {
    const branchOf = (...cell: Parameters<typeof para>) =>
      links(
        adf(
          table(row('Download URL', text('x', installUrl(ART))), row('Branch', ...cell)),
          para(text('d', buildUrl(BUILD))),
        ),
      ).links[0]!.branchKey;
    expect(branchOf(text('feature/KLM-7008'))).toBe('KLM-7008');
    expect(branchOf(text('feature/'), card(`${SITE}/browse/KLM-7008`))).toBe('KLM-7008');
    expect(branchOf(text('feature/'), card('https://baska.atlassian.net/browse/KLM-7008'))).toBe(
      null,
    );
    expect(branchOf(text('Merge feature/KLM-1 into develop'))).toBeNull();
    expect(branchOf(card(`${SITE}/browse/KLM-7008`))).toBeNull();
    expect(branchOf(text('develop'))).toBeNull();
  });

  it('aynı link bir kez döner; bozuk ve aşırı derin gövde çökertmez, eksik işaretlenir', () => {
    expect(links(adf(para(text('a', buildUrl(BUILD)), text(buildUrl(BUILD))))).links).toHaveLength(
      1,
    );
    for (const odd of [null, undefined, 5, [], {}, { type: 'text', text: 5, marks: 'x' }])
      expect(links(odd)).toEqual({ links: [], truncated: false });
    let deep: Record<string, unknown> = para(text('a', buildUrl(BUILD)));
    for (let i = 0; i < 200; i++) deep = { type: 'blockquote', content: [deep] };
    expect(links(adf(deep))).toEqual({ links: [], truncated: true });
    const wide = adf(...Array.from({ length: 30_000 }, () => text('x')));
    expect(links(wide).truncated).toBe(true);
    expect(links(`${'x'.repeat(200_000)} ${buildUrl(BUILD)}`)).toEqual({
      links: [],
      truncated: true,
    });
  });

  it('maskenin bozduğu link ham gövdeden sağlam okunur', () => {
    // Onaltılık bir kimlik IBAN denetimini tutturabilir; uydurma kimliklerden ilki aranır.
    const masked = (body: unknown) => sanitizeJiraText(adfToText(body), 20_000).text;
    const unlucky = Array.from({ length: 5000 }, (_, i) => `ab12cdef${String(10_000_000 + i)}`)
      .map((id) => ({ id, body: manualComment(installUrl(id)) }))
      .find(({ id, body }) => !masked(body).includes(id))!;
    expect(unlucky).toBeDefined();
    expect(masked(unlucky.body)).toContain('[maskeli:iban]');
    expect(links(unlucky.body).links.map((l) => l.artifactSlug)).toEqual([unlucky.id]);
  });
});
