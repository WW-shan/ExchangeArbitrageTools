import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'tests') continue;
      files.push(...sourceFiles(path));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(path);
    }
  }
  return files;
}

describe('kill switch release policy', () => {
  it('allows only the reconciliation-aware release CLI to clear the persisted latch', () => {
    const roots = ['apps/dashboard/src', 'apps/executor/src', 'apps/scanner/src', 'scripts'];
    const clearPattern = /setSetting\(\s*['"]kill_switch['"]\s*,\s*['"]false['"]/;
    const offenders = roots
      .flatMap((root) => sourceFiles(root))
      .filter((path) => clearPattern.test(readFileSync(path, 'utf8')))
      .map((path) => relative(process.cwd(), path).split(sep).join('/'));

    expect(offenders).toEqual(['apps/executor/src/release-cli.ts']);
  });
});
