import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AUTO_REFRESH_ENV, autoRefreshEnabled, createSessionRefresher } from './session-refresh.ts';
import type { BrowserAuthConfig } from '../types/index.ts';
import type { ResolvedWorkspace } from './workspaces.ts';

const stale: BrowserAuthConfig = {
  workspace_id: 'T123',
  workspace_name: 'Acme',
  workspace_url: 'https://acme.slack.com',
  auth_type: 'browser',
  xoxd_token: 'xoxd-old',
  xoxc_token: 'xoxc-old',
};
const fresh: BrowserAuthConfig = { ...stale, xoxd_token: 'xoxd-new', xoxc_token: 'xoxc-new' };

describe('autoRefreshEnabled', () => {
  it('is on unless SLACKCLI_AUTO_REFRESH says otherwise', () => {
    expect(autoRefreshEnabled({})).toBe(true);
    expect(autoRefreshEnabled({ [AUTO_REFRESH_ENV]: '' })).toBe(true);
    expect(autoRefreshEnabled({ [AUTO_REFRESH_ENV]: '1' })).toBe(true);
    for (const value of ['0', 'false', 'OFF', ' no ']) {
      expect(autoRefreshEnabled({ [AUTO_REFRESH_ENV]: value })).toBe(false);
    }
  });
});

describe('createSessionRefresher', () => {
  let dir: string;
  let stored: BrowserAuthConfig;
  let captures: string[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'slackcli-refresh-'));
    stored = stale;
    captures = [];
  });

  afterEach(() => rm(dir, { recursive: true, force: true }));

  const entry = (): ResolvedWorkspace => ({ key: 'T123', config: stored });

  function refresher(overrides: Partial<Parameters<typeof createSessionRefresher>[0]> = {}) {
    return createSessionRefresher({
      capture: async (url) => {
        captures.push(url);
        stored = fresh;
        return true;
      },
      lookup: async () => entry(),
      env: {},
      profileDir: join(dir, 'profile'),
      hasProfile: async () => true,
      lockPath: join(dir, 'refresh.lock'),
      sleep: async () => {},
      ...overrides,
    });
  }

  it('captures once for the refused workspace and returns the stored credentials', async () => {
    expect(await refresher()(stale)).toEqual(fresh);
    expect(captures).toEqual(['https://acme.slack.com']);
  });

  it('does nothing when opted out', async () => {
    expect(await refresher({ env: { [AUTO_REFRESH_ENV]: '0' } })(stale)).toBeNull();
    expect(captures).toEqual([]);
  });

  it('does nothing without a browser profile to renew from', async () => {
    expect(await refresher({ hasProfile: async () => false })(stale)).toBeNull();
    expect(captures).toEqual([]);
  });

  it('gives up quietly when the capture saves nothing', async () => {
    const result = await refresher({ capture: async () => false })(stale);
    expect(result).toBeNull();
  });

  it('gives up when the capture throws', async () => {
    const result = await refresher({ capture: async () => { throw new Error('browser_exited'); } })(stale);
    expect(result).toBeNull();
  });

  it('treats credentials identical to the refused ones as no refresh', async () => {
    expect(await refresher({ capture: async () => true })(stale)).toBeNull();
  });

  it('shares one capture between concurrent calls in a process', async () => {
    const run = refresher();
    const [a, b, c] = await Promise.all([run(stale), run(stale), run(stale)]);
    expect([a, b, c]).toEqual([fresh, fresh, fresh]);
    expect(captures).toHaveLength(1);
  });

  it('reuses credentials another process saved while it waited on the lock', async () => {
    stored = fresh;
    expect(await refresher()(stale)).toEqual(fresh);
    expect(captures).toEqual([]);
  });

  it('waits for a held lock, then gives up when the holder never finishes', async () => {
    await writeFile(join(dir, 'refresh.lock'), '');
    let now = 0;
    const result = await refresher({
      now: () => now,
      sleep: async (ms) => { now += ms; },
      lockWaitMs: 1_000,
    })(stale);
    expect(result).toBeNull();
    expect(captures).toEqual([]);
  });

  it('clears a lock left behind by a process that died', async () => {
    const lock = join(dir, 'refresh.lock');
    await writeFile(lock, '');
    const old = new Date(Date.now() - 600_000);
    await utimes(lock, old, old);
    expect(await refresher()(stale)).toEqual(fresh);
    expect(captures).toHaveLength(1);
  });

  it('releases the lock after a failed capture', async () => {
    await refresher({ capture: async () => false })(stale);
    expect(await refresher()(stale)).toEqual(fresh);
  });
});
