import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const root = new URL('../../../', import.meta.url);

function text(path: string): string {
  return readFileSync(new URL(path, root), 'utf8');
}

describe('operational launch defaults', () => {
  it('keeps the ordinary rotation start command on the read-only profile', () => {
    const packageJson = JSON.parse(text('package.json')) as {
      scripts: Record<string, string>;
    };
    expect(packageJson.scripts['rotation:start']).toContain('config/live-test.toml');
    expect(packageJson.scripts['rotation:start']).not.toContain('config/live-rotation.toml');
    expect(packageJson.scripts['rotation:start:live']).toContain('config/live-rotation.toml');
  });

  it('does not let watchdog or installer defaults select live trading', () => {
    for (const path of [
      'scripts/start-rotation.ps1',
      'scripts/watch-rotation.ps1',
      'scripts/install-rotation-task.ps1',
      'scripts/install-rotation-autostart.ps1',
    ]) {
      const source = text(path);
      expect(source, path).toContain("[string]$Config = 'config/live-test.toml'");
      expect(source, path).not.toContain("[string]$Config = 'config/live-rotation.toml'");
    }
  });

  it('keeps the dashboard kill switch engage-only', () => {
    const source = text('apps/dashboard/public/app.js');
    expect(source).toContain('body: JSON.stringify({ active: true, reason })');
    expect(source).not.toContain('active: !current');
  });
});
