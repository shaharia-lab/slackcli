import { open, rm, stat } from 'node:fs/promises';
import { getLogger } from '@logtape/logtape';
import type { BrowserAuthConfig } from '../types/index.ts';
import { defaultProfileDir, isOwnedProfile } from './browser-launcher.ts';
import type { ResolvedWorkspace } from './workspaces.ts';
import { errorMessageForLog } from './tildify.ts';

const logger = getLogger(['slackcli', 'session-refresh']);

/** Set to `0` to stop SlackCLI launching a browser to renew a refused session. */
export const AUTO_REFRESH_ENV = 'SLACKCLI_AUTO_REFRESH';

const OPT_OUT_VALUES = new Set(['0', 'false', 'off', 'no']);

/**
 * Renews a browser session Slack refused. Resolves to the stored credentials to
 * retry with, or null when nothing could be renewed.
 */
export type SessionRefresher = (stale: BrowserAuthConfig) => Promise<BrowserAuthConfig | null>;

export interface SessionRefreshDeps {
  /** Runs the headless capture for one workspace URL; true when a profile was saved. */
  capture: (workspaceUrl: string) => Promise<boolean>;
  /** Reads one stored profile, credentials included, by its exact key. */
  lookup: (key: string) => Promise<ResolvedWorkspace | null>;
  env?: Readonly<Record<string, string | undefined>>;
  profileDir?: string;
  hasProfile?: (dir: string) => Promise<boolean>;
  lockPath?: string;
  lockWaitMs?: number;
  lockStaleMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Told once per refresh that a browser is about to be launched. */
  notify?: (line: string) => void;
}

export function autoRefreshEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env[AUTO_REFRESH_ENV]?.trim().toLowerCase();
  return value === undefined || !OPT_OUT_VALUES.has(value);
}

function sameCredentials(a: BrowserAuthConfig, b: BrowserAuthConfig): boolean {
  return a.xoxc_token === b.xoxc_token && a.xoxd_token === b.xoxd_token && a.dbd_cookie === b.dbd_cookie;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const LOCK_POLL_MS = 250;
const DEFAULT_LOCK_WAIT_MS = 90_000;
// A headless capture is cut off after a minute, so an older lock is a crash's leftover.
const DEFAULT_LOCK_STALE_MS = 180_000;

/**
 * Take the profile lock, waiting for a holder to finish. Null when the wait runs
 * out. A lock older than `staleMs` belongs to a process that died and is cleared.
 */
async function acquireLock(path: string, deps: Required<Pick<SessionRefreshDeps, 'sleep' | 'now' | 'lockWaitMs' | 'lockStaleMs'>>) {
  const deadline = deps.now() + deps.lockWaitMs;
  for (;;) {
    try {
      const handle = await open(path, 'wx', 0o600);
      await handle.close();
      return () => rm(path, { force: true }).catch(() => {});
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const info = await stat(path).catch(() => null);
    if (info && deps.now() - info.mtimeMs > deps.lockStaleMs) {
      await rm(path, { force: true }).catch(() => {});
      continue;
    }
    if (deps.now() >= deadline) return null;
    await deps.sleep(LOCK_POLL_MS);
  }
}

/**
 * Build the refresher a stored browser profile uses when Slack refuses its
 * session (#611). It does nothing when opted out, or when the dedicated browser
 * profile `login-auto` signs in with does not exist (a profile from
 * `parse-curl` or `login-browser` has nothing to renew from). Concurrent
 * refusals share one launch: calls in this process share a promise, and other
 * processes wait on a lock file and then reuse the credentials the winner saved.
 */
export function createSessionRefresher(deps: SessionRefreshDeps): SessionRefresher {
  const env = deps.env ?? process.env;
  const hasProfile = deps.hasProfile ?? isOwnedProfile;
  const timing = {
    sleep: deps.sleep ?? defaultSleep,
    now: deps.now ?? Date.now,
    lockWaitMs: deps.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS,
    lockStaleMs: deps.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
  };
  const inFlight = new Map<string, Promise<BrowserAuthConfig | null>>();

  async function refresh(stale: BrowserAuthConfig, key: string): Promise<BrowserAuthConfig | null> {
    const profileDir = deps.profileDir ?? defaultProfileDir();
    if (!(await hasProfile(profileDir))) {
      logger.info('No browser profile to refresh from for {profile_key}', { profile_key: key });
      return null;
    }

    const release = await acquireLock(deps.lockPath ?? `${profileDir}.refresh.lock`, timing);
    if (!release) {
      logger.warn('Gave up waiting for another refresh of {profile_key}', { profile_key: key });
      return null;
    }
    try {
      // Another process may have renewed the session while this one waited.
      const current = await deps.lookup(key);
      if (current?.config.auth_type === 'browser' && !sameCredentials(current.config, stale)) {
        logger.info('Reusing credentials another run refreshed for {profile_key}', { profile_key: key });
        return current.config;
      }

      deps.notify?.('Slack refused the saved browser session; refreshing it headlessly...');
      const started = timing.now();
      if (!(await deps.capture(stale.workspace_url))) return null;

      const renewed = await deps.lookup(key);
      if (renewed?.config.auth_type !== 'browser' || sameCredentials(renewed.config, stale)) return null;
      logger.info('Refreshed the browser session for {profile_key} in {duration_ms} ms', {
        profile_key: key,
        duration_ms: timing.now() - started,
      });
      return renewed.config;
    } catch (error) {
      logger.warn('Headless refresh for {profile_key} failed: {error}', {
        profile_key: key,
        error: errorMessageForLog(error),
      });
      return null;
    } finally {
      await release();
    }
  }

  return async (stale) => {
    if (!autoRefreshEnabled(env)) return null;
    const key = stale.profile ?? stale.workspace_id;
    let pending = inFlight.get(key);
    if (!pending) {
      pending = refresh(stale, key).finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    return pending;
  };
}
