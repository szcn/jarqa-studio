/**
 * Excerpt selection, version 2 (2026-12-25): files take turns, ASP.NET endpoints are recognised,
 * the budget is the writing model's and part of the cache key, and a document says how many of
 * the matching files the model was shown.
 */
import { describe, expect, it } from 'vitest';

import {
  CLAUDE_EXCERPT_BUDGET,
  detectServices,
  codegenKey,
  coverageNote,
  EXCERPT_BUDGET,
  selectExcerpts,
} from '../src/knowledge/codegen.ts';
import { ClaudeCodeModel } from '../src/knowledge/codegen-claude.ts';
import type { ServiceTexts, SourceText } from '../src/knowledge/codegen.ts';

const texts = (code: SourceText[]): ServiceTexts => ({
  manifests: [],
  code,
  tests: [],
  readme: null,
  paths: code.map((f) => f.path),
});
const rules = (name: string, count: number): SourceText => ({
  path: `src/${name}.cs`,
  text: Array.from({ length: count }, (_, i) =>
    [`// ${name} ${i}`, '', '', '', `if (value${i} >= limit) throw new Error();`, '', '', ''].join(
      '\n',
    ),
  ).join('\n'),
});
const files = (ex: { refs: { path: string }[] }): string[] =>
  [...new Set(ex.refs.map((r) => r.path))].sort();

describe('excerpt selection: files take turns', () => {
  it('a file with many matches no longer fills the budget alone', () => {
    const big = rules('Big', 400);
    const small = ['A', 'B', 'C', 'D'].map((n) => rules(n, 3));
    const ex = selectExcerpts('business-rules', texts([big, ...small]), 6000);
    expect(files(ex)).toEqual(['src/A.cs', 'src/B.cs', 'src/Big.cs', 'src/C.cs', 'src/D.cs']);
    expect(ex.matchedFiles).toBe(5);
    expect(ex.seenFiles).toBe(5);
    expect(ex.text.length).toBeLessThanOrEqual(6000);
  });

  it('counts the matching files it could not show', () => {
    const many = Array.from({ length: 40 }, (_, i) => rules(`F${String(i).padStart(2, '0')}`, 2));
    const ex = selectExcerpts('business-rules', texts(many), 2000);
    expect(ex.matchedFiles).toBe(40);
    expect(ex.seenFiles).toBeGreaterThan(3);
    expect(ex.seenFiles).toBeLessThan(40);
    expect(files(ex)).toHaveLength(ex.seenFiles);
  });

  it('emits the blocks of one file together, in line order', () => {
    const ex = selectExcerpts('business-rules', texts([rules('A', 5), rules('B', 5)]), 100_000);
    const order = ex.refs.map((r) => r.path);
    expect(order).toEqual([...order].sort());
    for (const path of files(ex)) {
      const starts = ex.refs.filter((r) => r.path === path).map((r) => r.start);
      expect(starts).toEqual([...starts].sort((a, b) => a - b));
    }
  });

  it('is deterministic and keeps one huge first match from leaving the document empty', () => {
    const input = texts([rules('A', 30), rules('B', 30), rules('C', 30)]);
    expect(selectExcerpts('business-rules', input, 3000)).toEqual(
      selectExcerpts('business-rules', input, 3000),
    );
    const wall = {
      path: 'src/wall.ts',
      text: Array.from({ length: 2000 }, (_, i) => `if (x${i} > 1) throw e;`).join('\n'),
    };
    const ex = selectExcerpts('error-handling', texts([wall]), 4000);
    expect(ex.refs).toHaveLength(1);
    expect(ex.text.length).toBeLessThanOrEqual(4000);
  });
});

describe('excerpt selection: ASP.NET endpoints', () => {
  const controller = (name: string): SourceText => ({
    path: `Web/Controllers/${name}Controller.cs`,
    text: [
      `public class ${name}Controller : BaseController`,
      '{',
      '    [HttpPost]',
      `    public ActionResult Save(${name}Model model)`,
      '    {',
      '        return View(model);',
      '    }',
      '}',
    ].join('\n'),
  });
  const routes = {
    path: 'Web/App_Start/Helper.cs',
    text: Array.from({ length: 300 }, (_, i) => `var route${i} = "endpoint/${i}";`).join(
      '\n\n\n\n\n\n\n\n\n\n',
    ),
  };

  it('matches attribute-routed controllers', () => {
    const ex = selectExcerpts('api-contracts', texts([controller('Listing')]));
    expect(files(ex)).toEqual(['Web/Controllers/ListingController.cs']);
    expect(ex.text).toContain('[HttpPost]');
  });

  it('shows controllers before a file that only mentions routes', () => {
    const ex = selectExcerpts(
      'api-contracts',
      texts([routes, controller('Listing'), controller('Garage'), controller('Order')]),
      2500,
    );
    expect(files(ex).filter((p) => p.endsWith('Controller.cs'))).toHaveLength(3);
  });
});

describe('budget and cache key', () => {
  const service = { name: 's', dir: '', manifests: [], code: [], tests: [], readme: null };

  it('the budget is part of the key; the default is the local model budget', () => {
    const base = codegenKey({ model: 'm', kind: 'business-rules', service });
    expect(
      codegenKey({ model: 'm', kind: 'business-rules', service, budget: EXCERPT_BUDGET }),
    ).toBe(base);
    expect(
      codegenKey({ model: 'm', kind: 'business-rules', service, budget: CLAUDE_EXCERPT_BUDGET }),
    ).not.toBe(base);
  });

  it('the Claude model asks for the large budget unless configured', () => {
    const provider = (): undefined => undefined;
    expect(new ClaudeCodeModel({ provider, model: 'sonnet', timeoutMs: 1 }).excerptBudget).toBe(
      CLAUDE_EXCERPT_BUDGET,
    );
    expect(
      new ClaudeCodeModel({ provider, model: 'sonnet', timeoutMs: 1, excerptBudget: 60_000 })
        .excerptBudget,
    ).toBe(60_000);
  });
});

describe('coverage note', () => {
  const ex = (matchedFiles: number, seenFiles: number) => ({
    text: '',
    refs: [],
    matchedFiles,
    seenFiles,
  });

  it('says how many matching files were not shown', () => {
    const note = coverageNote(ex(55, 4), 20_000);
    expect(note).toContain('## Kapsam');
    expect(note).toContain('55 kaynak dosyanın 4 tanesinden');
    expect(note).toContain('Görülmeyen 51 dosyadaki içerik bu belgede YOKTUR');
  });

  it('says so when every matching file was shown, and nothing when none matched', () => {
    expect(coverageNote(ex(12, 12), 120_000)).toContain('12 kaynak dosyanın hepsinden');
    expect(coverageNote(ex(0, 0), 20_000)).toBe('');
  });
});

describe('single-file components are code', () => {
  it('a .vue screen belongs to the service code and reaches the excerpts', () => {
    const file = (path: string) => ({ path, object: path, size: 10 });
    const [service] = detectServices(
      [file('package.json'), file('src/modules/order/OrderList.vue'), file('src/api/order.ts')],
      [],
      'admin-ui',
    );
    expect(service?.code.map((f) => f.path).sort()).toEqual([
      'src/api/order.ts',
      'src/modules/order/OrderList.vue',
    ]);
    const ex = selectExcerpts(
      'business-rules',
      texts([
        {
          path: 'src/modules/order/OrderList.vue',
          text: [
            '<script setup lang="ts">',
            'const canApprove = computed(() => order.value.status === 2 && total.value <= limit);',
            '</script>',
            '<template><Button v-if="canApprove" /></template>',
          ].join('\n'),
        },
      ]),
    );
    expect(files(ex)).toEqual(['src/modules/order/OrderList.vue']);
  });
});
