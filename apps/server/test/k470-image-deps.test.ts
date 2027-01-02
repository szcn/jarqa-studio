/**
 * K-470: every package that the server, the MCP server or the contracts package loads while it
 * runs is one of its `dependencies`.
 *
 * The release image is installed with `--prod`. A package that is only a development dependency
 * is not in it, and a module that imports it ends the process as it starts: `ws`, loaded by the
 * Slack socket, was one, and the image of the fifth package did not open. The unit and screen
 * suites run in the development tree, where every package is installed, and saw nothing.
 *
 * Read from the source with the compiler's own parser; nothing is started.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '../../..');

/** Every source file under a folder; tests and declarations are no part of what runs. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(file);
    return /\.tsx?$/.test(entry.name) && !/\.(test|d)\.tsx?$/.test(entry.name) ? [file] : [];
  });
}

/** `late`: asked for by a call (`import()`, `require()`), not by a statement of the module. */
interface Load {
  specifier: string;
  late: boolean;
}

/**
 * What a module asks for when it is loaded. `import type` and `export type` are erased; an
 * import that names only types (`import { type A } from 'a'`) is not: with
 * `verbatimModuleSyntax` the statement stays and the package is loaded.
 */
function loaded(text: string, file = 'module.ts'): Load[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const loads: Load[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const typeOnly = node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword;
      if (!typeOnly && ts.isStringLiteral(node.moduleSpecifier))
        loads.push({ specifier: node.moduleSpecifier.text, late: false });
    } else if (ts.isExportDeclaration(node)) {
      const from = node.moduleSpecifier;
      if (!node.isTypeOnly && from !== undefined && ts.isStringLiteral(from))
        loads.push({ specifier: from.text, late: false });
    } else if (ts.isCallExpression(node)) {
      const called = node.expression;
      const loader =
        called.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(called) && called.text === 'require');
      const [first] = node.arguments;
      if (loader && first !== undefined && ts.isStringLiteralLike(first))
        loads.push({ specifier: first.text, late: true });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return loads;
}

/**
 * Packages that are asked for only if they are there: by a call whose failure is caught and
 * answered without them. `pino-pretty` colours the log on a developer's terminal; the image
 * writes JSON (`logger.ts`).
 */
const OPTIONAL: Record<string, readonly string[]> = { 'apps/server': ['pino-pretty'] };

/** The package a specifier is of; null: a file of the package itself, or a part of Node. */
function packageOf(specifier: string): string | null {
  if (/^(\.|\/|node:)/.test(specifier)) return null;
  const [first = '', second = ''] = specifier.split('/');
  if (builtinModules.includes(first)) return null;
  return first.startsWith('@') ? `${first}/${second}` : first;
}

describe('K-470: what runs in the release image is installed there', () => {
  it('a type-only import is told from one that loads the package', () => {
    const text = [
      "import type A from 'erased-default';",
      "import type { B } from 'erased-named';",
      "export type { C } from 'erased-export';",
      "import { type D } from 'kept-though-only-types';",
      "import E from 'kept-default';",
      "import 'kept-side-effect';",
      "export * from 'kept-export';",
      "const f = await import('kept-dynamic');",
      "const g = require('kept-require');",
      "const h = store.require('a-method-is-no-loader');",
      'const text = "require(\'inside-a-string\')";',
    ].join('\n');
    expect(loaded(text)).toEqual([
      { specifier: 'kept-though-only-types', late: false },
      { specifier: 'kept-default', late: false },
      { specifier: 'kept-side-effect', late: false },
      { specifier: 'kept-export', late: false },
      { specifier: 'kept-dynamic', late: true },
      { specifier: 'kept-require', late: true },
    ]);
  });

  it('a package is named by its scope and name; files and parts of Node are none', () => {
    expect(
      [
        'ws',
        'yaml/util',
        '@fastify/static',
        '@studio/contracts/api',
        'node:fs',
        'fs',
        './a.ts',
      ].map(packageOf),
    ).toEqual(['ws', 'yaml', '@fastify/static', '@studio/contracts', null, null, null]);
  });

  it.each(['apps/server', 'apps/mcp', 'packages/contracts'])(
    '%s: every package its source loads is one of its dependencies',
    (folder) => {
      const manifest = JSON.parse(
        readFileSync(path.join(ROOT, folder, 'package.json'), 'utf8'),
      ) as {
        dependencies?: Record<string, string>;
      };
      const installed = new Set(Object.keys(manifest.dependencies ?? {}));
      const optional = OPTIONAL[folder] ?? [];
      const files = sources(path.join(ROOT, folder, 'src'));
      expect(files.length).toBeGreaterThan(5);
      const missing = new Map<string, string>();
      for (const file of files)
        for (const { specifier, late } of loaded(readFileSync(file, 'utf8'), file)) {
          const name = packageOf(specifier);
          if (name === null || installed.has(name) || missing.has(name)) continue;
          // Only a call can be caught; a statement of the module ends the process.
          if (late && optional.includes(name)) continue;
          missing.set(name, path.relative(ROOT, file));
        }
      expect([...missing]).toEqual([]);
    },
  );
});
