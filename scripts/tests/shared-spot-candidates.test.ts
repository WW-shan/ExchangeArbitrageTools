import { describe, expect, it } from 'vitest';
import { parseCaptureCommandLine } from '../research-shared-spot-candidates.js';

describe('parseCaptureCommandLine', () => {
  it('extracts the shared bases and venues from a ws-tick capture', () => {
    const parsed = parseCaptureCommandLine(
      'node scripts/capture-ws-ticks.ts --venues gateio,bitget --bases BLUAI,KOR --db data/ticks/strict-h/ws-ticks.sqlite',
      123,
    );
    expect(parsed).toEqual({
      pid: 123,
      script: 'capture-ws-ticks.ts',
      venues: ['gateio', 'bitget'],
      bases: ['BLUAI', 'KOR'],
      dbPath: 'data/ticks/strict-h/ws-ticks.sqlite',
    });
  });

  it('treats the basis collector as Gate spot only', () => {
    const parsed = parseCaptureCommandLine(
      'node scripts/capture-basis-ws.ts --bases AKE,ARIA --db data/ticks/strict-g/basis.sqlite',
    );
    expect(parsed?.venues).toEqual(['gateio']);
    expect(parsed?.bases).toEqual(['AKE', 'ARIA']);
  });

  it('keeps only USDT legs from a cross-quote capture', () => {
    const parsed = parseCaptureCommandLine(
      'node scripts/capture-cross-quote-ws.ts --venue gateio --symbols ETH/BTC,ETH/USDT,BTC/USDT',
    );
    expect(parsed?.venues).toEqual(['gateio']);
    expect(parsed?.bases).toEqual(['ETH', 'BTC']);
  });
});
