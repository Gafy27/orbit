import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { describe, it } from 'node:test';

// P9.1 D7. The rule that keeps products out of the core, read from the source. The product names are the folder names under
// src/adapters/: nothing in this file is typed as a product.

const SRC = resolve(import.meta.dirname, '../src');
const ADAPTERS = resolve(SRC, 'adapters');
const INDEX = resolve(ADAPTERS, 'index.ts');
const TYPES = resolve(ADAPTERS, 'types.ts');

const tsFiles = (dir: string): string[] =>
  readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => resolve(dir, f));
const folders = readdirSync(ADAPTERS, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();
const core = tsFiles(SRC).filter((f) => !f.startsWith(ADAPTERS + sep));
const text = (file: string): string => readFileSync(file, 'utf8');
const owner = (file: string): string | undefined => {
  const rel = file.slice(ADAPTERS.length + 1).split(sep);
  return rel.length > 1 ? rel[0] : undefined; // a file directly under adapters/ belongs to no product (index, types)
};

const adapterFiles = tsFiles(ADAPTERS).filter((f) => owner(f) !== undefined); // the files inside a product folder

// Every module specifier in a file: `from '…'`, `import '…'`, and `import('…')`.
const SPECIFIER = /(?:\bfrom\s+|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g;
const specifiersOf = (file: string): string[] => [...text(file).matchAll(SPECIFIER)].map((m) => resolve(dirname(file), m[1] ?? ''));

describe('the core names no product (P9.1 D7)', () => {
  it('the products are the folders under src/adapters/, and there is at least one', () => {
    assert.ok(folders.length > 0);
    for (const f of folders) assert.match(f, /^[a-z][a-z0-9]*$/, `folder '${f}' is a product name: lower case, one word`);
  });

  it('no core file contains a product name as a whole word, comments included', () => {
    const pattern = new RegExp(`\\b(${folders.join('|')})\\b`, 'i');
    const hits = core.flatMap((f) =>
      text(f)
        .split('\n')
        .map((line, i) => ({ line, i }))
        .filter(({ line }) => pattern.test(line))
        .map(({ line, i }) => `${f.slice(SRC.length + 1)}:${i + 1}: ${line.trim()}`),
    );
    assert.deepEqual(hits, [], 'a product name in the core');
  });

  it('a core file imports an adapter only through src/adapters/index.ts', () => {
    const breaks = core.flatMap((f) =>
      specifiersOf(f)
        .filter((s) => s.startsWith(ADAPTERS + sep) && s !== INDEX)
        .map((s) => `${f.slice(SRC.length + 1)} imports ${s.slice(SRC.length + 1)}`),
    );
    assert.deepEqual(breaks, []);
  });

  it('an adapter imports no other adapter and no index: only its own files and the shared types', () => {
    const breaks = adapterFiles.flatMap((f) =>
      specifiersOf(f)
        .filter((s) => s.startsWith(ADAPTERS + sep))
        .filter((s) => s !== TYPES && owner(s) !== owner(f))
        .map((s) => `${f.slice(ADAPTERS.length + 1)} imports ${s.slice(ADAPTERS.length + 1)}`),
    );
    assert.deepEqual(breaks, []);
  });

  it('the adapter list names every folder, and only folders', () => {
    const idx = text(INDEX);
    const imported = new Map([...idx.matchAll(/import\s*\{\s*adapter as (\w+)\s*\}\s*from\s*'\.\/([^/']+)\/index\.ts'/g)].map((m) => [m[1] ?? '', m[2] ?? '']));
    const list = idx.match(/export const ADAPTERS\s*=\s*\[([^\]]*)\]/)?.[1];
    assert.ok(list !== undefined, 'ADAPTERS is one array literal in index.ts');
    const listed = list.split(',').map((s) => s.trim()).filter(Boolean).map((alias) => imported.get(alias));
    assert.deepEqual([...listed].sort(), folders, 'ADAPTERS lists each folder exactly once');
  });

  it('every adapter is a folder whose index exports it, named as the folder', () => {
    for (const f of folders) {
      const src = text(resolve(ADAPTERS, f, 'index.ts'));
      assert.match(src, /export const adapter\b/, `${f} exports its adapter`);
      assert.equal(src.match(/name:\s*'([^']+)'/)?.[1], f, `${f} names itself as its folder`);
    }
  });

  it('registry keys are unique across the adapters, and the registries load', async () => {
    const { merged } = await import('../src/adapters/index.ts');
    const { providerKinds } = await import('../src/providers.ts');
    for (const kind of ['destinations', 'sources', 'connectors'] as const) {
      assert.doesNotThrow(() => merged(kind), `${kind} keys are unique`);
    }
    const kinds = providerKinds();
    assert.equal(new Set(kinds).size, kinds.length, 'provider kinds are unique');
  });
});
