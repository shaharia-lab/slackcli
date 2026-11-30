import { describe, expect, it, mock, afterEach, beforeEach, spyOn } from 'bun:test';
import { createAuthCommand, resolveSecretBackend } from './auth.ts';
import * as authLib from '../lib/auth.ts';
import * as workspacesLib from '../lib/workspaces.ts';
import { NotFoundError } from '../lib/cli-errors.ts';
import type { IdentityResult, ProfileCheck } from '../types/index.ts';

// A failing --json command's error object is the last line of stderr (#326);
// a spinner's start line may come before it.
function lastJsonLine(text: string): any {
  const lines = text.trimEnd().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

function subcommand(name: string) {
  return createAuthCommand().commands.find((command) => command.name() === name);
}

function longOptions(name: string): string[] {
  return (subcommand(name)?.options ?? []).map((option) => option.long ?? '');
}

function mandatoryOptions(name: string): string[] {
  return (subcommand(name)?.options ?? [])
    .filter((option) => option.mandatory)
    .map((option) => option.long ?? '')
    .sort();
}

describe('resolveSecretBackend', () => {
  it('accepts "file" on any platform', () => {
    expect(resolveSecretBackend('file', 'linux')).toBe('file');
    expect(resolveSecretBackend('file', 'darwin')).toBe('file');
  });

  it('accepts "keychain" only on darwin', () => {
    expect(resolveSecretBackend('keychain', 'darwin')).toBe('keychain');
  });

  it('exits with a clear message for an unrecognised value', () => {
    const exitSpy = mock(() => { throw new Error('exit'); });
    const original = process.exit;
    process.exit = exitSpy as never;
    try {
      expect(() => resolveSecretBackend('vault', 'darwin')).toThrow('exit');
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      process.exit = original;
    }
  });

  it('exits rather than silently falling back to file when keychain is requested off macOS', () => {
    const exitSpy = mock(() => { throw new Error('exit'); });
    const original = process.exit;
    process.exit = exitSpy as never;
    try {
      expect(() => resolveSecretBackend('keychain', 'linux')).toThrow('exit');
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      process.exit = original;
    }
  });
});

describe('auth command wiring', () => {
  it('exposes --secret-backend, defaulting to file, on every login path', () => {
    for (const name of ['login', 'login-browser', 'login-auto']) {
      expect(longOptions(name)).toContain('--secret-backend');
      const opt = subcommand(name)?.options.find((o) => o.long === '--secret-backend');
      expect(opt?.defaultValue).toBe('file');
    }
    const parseCurl = longOptions('parse-curl');
    expect(parseCurl).toContain('--secret-backend');
    expect(parseCurl).toContain('--login');
  });

  it('adds migrate-secrets requiring --to, with --profile optional and --yes off by default', () => {
    expect(mandatoryOptions('migrate-secrets')).toEqual(['--to']);
    const options = subcommand('migrate-secrets')?.options ?? [];
    expect(options.find((o) => o.long === '--profile')?.mandatory).toBe(false);
    expect(options.find((o) => o.long === '--yes')?.defaultValue).toBe(false);
  });
});

describe('migrate-secrets confirmation gate', () => {
  const savedExitCode = process.exitCode;

  afterEach(() => {
    mock.restore();
    // A refused confirmation sets exit code 1; do not let it become the run's own.
    process.exitCode = savedExitCode ?? 0;
  });

  it('refuses to run unattended without --yes when stdin is not a TTY', async () => {
    const command = createAuthCommand();
    const migrate = command.commands.find((c) => c.name() === 'migrate-secrets')!;
    migrate.exitOverride();
    migrate.configureOutput({ writeErr: () => {}, writeOut: () => {} });

    const realIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    const exitSpy = mock(() => { throw new Error('exit'); });
    const originalExit = process.exit;
    process.exit = exitSpy as never;

    try {
      await expect(
        command.parseAsync(['migrate-secrets', '--to', 'file'], { from: 'user' }),
      ).rejects.toThrow('exit');
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: realIsTTY, configurable: true });
      process.exit = originalExit;
    }
  });
});

describe('auth whoami', () => {
  const profile = {
    profile: 'acme',
    workspace_id: 'T1',
    workspace_name: 'example',
    auth_type: 'browser',
    source: 'default',
  } as const;
  const verified: IdentityResult = { ...profile, status: 'ok', user: 'alice', user_id: 'U1' };
  const refused: IdentityResult = {
    ...profile,
    status: 'auth_failed',
    user_id: 'U1',
    error: { code: 'invalid_auth', meaning: 'The stored browser session is no longer valid.', fix: 'slackcli auth login-auto' },
  };
  const unreachable: IdentityResult = {
    ...profile,
    status: 'unreachable',
    user_id: 'U1',
    error: { message: 'Slack API error: fetch failed' },
  };

  let stdout: string;
  let stderr: string;
  let savedExitCode: typeof process.exitCode;

  beforeEach(() => {
    stdout = '';
    stderr = '';
    savedExitCode = process.exitCode;
    process.exitCode = 0;
    spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout += chunk.toString();
      return true;
    }) as typeof process.stdout.write);
    spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr += chunk.toString();
      return true;
    }) as typeof process.stderr.write);
    spyOn(console, 'log').mockImplementation((...args: unknown[]) => { stdout += `${args.join(' ')}\n`; });
    spyOn(console, 'error').mockImplementation((...args: unknown[]) => { stderr += `${args.join(' ')}\n`; });
  });

  afterEach(() => {
    mock.restore();
    // The command reports failure through process.exitCode; do not let it
    // become the test run's own exit code.
    process.exitCode = savedExitCode ?? 0;
  });

  async function whoami(result: IdentityResult, args: string[] = []) {
    const check = spyOn(authLib, 'checkIdentity').mockResolvedValue(result);
    await createAuthCommand().parseAsync(['whoami', ...args], { from: 'user' });
    return { check, exitCode: process.exitCode };
  }

  describe('a browser session Slack refused with HTTP 401/403 (#568)', () => {
    const rejected = (status: number, authType: 'browser' | 'standard' = 'browser'): IdentityResult => ({
      ...profile,
      auth_type: authType,
      status: 'unreachable',
      user_id: 'U1',
      error: { message: `Slack API error: HTTP error! status: ${status}`, http_status: status },
    });

    it.each([401, 403])('keeps the HTTP %p and points at login-auto, not the connection', async (status) => {
      const { exitCode } = await whoami(rejected(status));
      expect(stdout).toContain('Status: unreachable');
      expect(stderr).toContain(`Slack API error: HTTP error! status: ${status}`);
      expect(stderr).toContain('slackcli auth login-auto');
      expect(stderr).toContain('slackcli auth parse-curl');
      expect(stderr).not.toContain('Check the connection');
      expect(exitCode).toBe(1);
    });

    it('keeps the unreachable JSON result unchanged', async () => {
      await whoami(rejected(403), ['--json']);
      expect(JSON.parse(stdout)).toEqual(rejected(403));
    });

    it.each([
      ['an app token\'s 403', rejected(403, 'standard')],
      ['a browser 500', rejected(500)],
    ] as const)('keeps the connection hint for %s', async (_label, result) => {
      await whoami(result);
      expect(stderr).toContain('Check the connection and try again.');
      expect(stderr).not.toContain('login-auto');
    });
  });

  it('offers --workspace and --json, with --json off by default', () => {
    expect(longOptions('whoami').sort()).toEqual(['--json', '--workspace']);
    expect(subcommand('whoami')?.options.find((o) => o.long === '--json')?.defaultValue).toBe(false);
  });

  it('passes --workspace to the lookup', async () => {
    const { check } = await whoami(verified, ['--workspace', 'acme', '--json']);
    expect(check).toHaveBeenCalledWith('acme');
  });

  it.each([
    ['ok', verified, 0],
    ['auth_failed', refused, 1],
    ['unreachable', unreachable, 1],
  ] as const)('writes exactly the %s result as one JSON object', async (_status, result, code) => {
    const { exitCode } = await whoami(result, ['--json']);
    expect(JSON.parse(stdout)).toEqual(result);
    expect(exitCode).toBe(code);
  });

  it('prints the verified identity and exits 0', async () => {
    const { exitCode } = await whoami(verified);
    expect(stdout).toContain('Profile: acme');
    expect(stdout).toContain('User: alice (U1)');
    expect(stdout).toContain('Status: verified');
    expect(exitCode).toBe(0);
  });

  it('prints the stored details, then the meaning and fix, when Slack refuses the credentials', async () => {
    const { exitCode } = await whoami(refused);
    expect(stdout).toContain('Profile: acme');
    expect(stdout).toContain('Status: authentication failed (invalid_auth)');
    expect(stderr).toContain('invalid_auth: The stored browser session is no longer valid.');
    expect(stderr).toContain('To fix: slackcli auth login-auto');
    expect(exitCode).toBe(1);
  });

  it('reports an unreachable Slack as such, never as an authentication failure', async () => {
    const { exitCode } = await whoami(unreachable);
    expect(stdout).toContain('Profile: acme');
    expect(stdout).toContain('Status: unreachable');
    expect(stderr).toContain('Slack API error: fetch failed');
    expect(stderr).toContain('the credentials were not checked');
    expect(stdout + stderr).not.toContain('authentication failed');
    expect(stdout + stderr).not.toContain('To fix:');
    expect(exitCode).toBe(1);
  });

  it('reports a JSON error object and nothing on stdout when no profile resolves', async () => {
    spyOn(authLib, 'checkIdentity').mockRejectedValue(new NotFoundError('Workspace not found: nope'));
    await createAuthCommand().parseAsync(['whoami', '--workspace', 'nope', '--json'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    // The spinner's failure line is not printed; the error object ends stderr.
    expect(stderr).not.toContain('Could not check identity');
    expect(lastJsonLine(stderr)).toEqual({
      error: { code: 'not_found', message: 'Workspace not found: nope', retryable: false },
    });
  });

  it('keeps the text error when no profile resolves without --json', async () => {
    spyOn(authLib, 'checkIdentity').mockRejectedValue(new Error('Workspace not found: nope'));
    await createAuthCommand().parseAsync(['whoami', '--workspace', 'nope'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(stderr).toContain('Workspace not found: nope');
    expect(stdout).toBe('');
  });
});

describe('auth list', () => {
  // As stored: metadata only, the way getAllWorkspaceEntries() returns it.
  const entries = [
    {
      key: 'T1',
      config: { workspace_id: 'T1', workspace_name: 'example', auth_type: 'browser', workspace_url: 'https://example.slack.com' },
    },
    {
      key: 'bot',
      config: { workspace_id: 'T1', workspace_name: 'example', auth_type: 'standard', token_type: 'bot', profile: 'bot', secret_backend: 'keychain' },
    },
  ] as unknown as workspacesLib.ResolvedWorkspace[];
  const listed = [
    { profile: 'T1', workspace_id: 'T1', workspace_name: 'example', auth_type: 'browser', is_default: true, secret_backend: 'file' },
    { profile: 'bot', workspace_id: 'T1', workspace_name: 'example', auth_type: 'standard', is_default: false, secret_backend: 'keychain' },
  ];

  const ok: ProfileCheck = { status: 'ok', user: 'alice', user_id: 'U1' };
  const refused: ProfileCheck = {
    status: 'auth_failed',
    error: { code: 'invalid_auth', meaning: 'The stored browser session is no longer valid.', fix: 'slackcli auth login-auto' },
  };
  const unreachable: ProfileCheck = { status: 'unreachable', error: { message: 'Slack API error: fetch failed' } };

  let stdout: string;
  let stderr: string;
  let savedExitCode: typeof process.exitCode;

  beforeEach(() => {
    stdout = '';
    stderr = '';
    savedExitCode = process.exitCode;
    process.exitCode = 0;
    spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout += chunk.toString();
      return true;
    }) as typeof process.stdout.write);
    spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr += chunk.toString();
      return true;
    }) as typeof process.stderr.write);
    spyOn(console, 'log').mockImplementation((...args: unknown[]) => { stdout += `${args.join(' ')}\n`; });
    spyOn(console, 'error').mockImplementation((...args: unknown[]) => { stderr += `${args.join(' ')}\n`; });
  });

  afterEach(() => {
    mock.restore();
    // The command reports failure through process.exitCode; do not let it
    // become the test run's own exit code.
    process.exitCode = savedExitCode ?? 0;
  });

  async function list(args: string[], checks: ProfileCheck[] = [], stored = entries, defaultKey: string | null = 'T1') {
    spyOn(workspacesLib, 'getAllWorkspaceEntries').mockResolvedValue(stored);
    spyOn(workspacesLib, 'getDefaultWorkspaceId').mockResolvedValue(defaultKey ?? undefined);
    const check = spyOn(authLib, 'checkAllProfiles').mockImplementation(async (onProgress) => {
      stored.forEach(({ key }, i) => onProgress?.({ profile: key, index: i + 1, total: stored.length }));
      return stored.map(({ key }, i) => ({ profile: key, check: checks[i] }));
    });
    await createAuthCommand().parseAsync(['list', ...args], { from: 'user' });
    return { check, exitCode: process.exitCode };
  }

  it('offers --check and --json, both off by default', () => {
    expect(longOptions('list').sort()).toEqual(['--check', '--json']);
    for (const option of subcommand('list')?.options ?? []) {
      expect(option.defaultValue).toBe(false);
    }
  });

  it('prints the stored profiles and checks nothing without --check', async () => {
    const { check, exitCode } = await list([]);
    expect(check).not.toHaveBeenCalled();
    expect(stdout).toContain('Authenticated Workspaces (2)');
    expect(stdout).toContain('1. ');
    expect(stdout).toContain('Profile: bot');
    expect(stdout).not.toContain('Status:');
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
  });

  it('writes one JSON object with no check field without --check', async () => {
    const { check, exitCode } = await list(['--json']);
    expect(check).not.toHaveBeenCalled();
    expect(JSON.parse(stdout)).toEqual({ default: 'T1', workspaces: listed });
    expect(exitCode).toBe(0);
  });

  it('reports a null default when none is stored', async () => {
    await list(['--json'], [], entries, null);
    const parsed = JSON.parse(stdout);
    expect(parsed.default).toBeNull();
    expect(parsed.workspaces.map((w: { is_default: boolean }) => w.is_default)).toEqual([false, false]);
  });

  it('adds a check to every profile and exits 0 when all are ok', async () => {
    const { check, exitCode } = await list(['--check', '--json'], [ok, ok]);
    expect(check).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout)).toEqual({
      default: 'T1',
      workspaces: [{ ...listed[0], check: ok }, { ...listed[1], check: ok }],
    });
    expect(exitCode).toBe(0);
  });

  it.each([
    ['an auth failure', [ok, refused]],
    ['an unreachable profile', [unreachable, ok]],
    ['a mix of failures', [refused, unreachable]],
  ] as const)('exits 1 with %s, still writing one JSON object for every profile', async (_name, checks) => {
    const { exitCode } = await list(['--check', '--json'], [...checks]);
    expect(JSON.parse(stdout).workspaces.map((w: { check: ProfileCheck }) => w.check)).toEqual([...checks]);
    expect(exitCode).toBe(1);
  });

  it('prints a status under each profile with --check', async () => {
    const { exitCode } = await list(['--check'], [refused, unreachable]);
    expect(stdout).toContain('Status: auth failed (invalid_auth: The stored browser session is no longer valid.)');
    expect(stdout).toContain('To fix: slackcli auth login-auto');
    expect(stdout).toContain('Status: unreachable (Slack API error: fetch failed)');
    expect(exitCode).toBe(1);

    stdout = '';
    process.exitCode = 0;
    const verified = await list(['--check'], [ok, ok]);
    expect(stdout.match(/Status: ok \(alice, U1\)/g)).toHaveLength(2);
    expect(verified.exitCode).toBe(0);
  });

  it.each([[[]], [['--check']]] as const)('prints the guidance and exits 0 for %j when no profile is stored', async (args) => {
    const { check, exitCode } = await list([...args], [], [], null);
    expect(check).not.toHaveBeenCalled();
    expect(stdout).toContain('No authenticated workspaces found.');
    expect(stdout).toContain('Run "slackcli auth login" or "slackcli auth login-browser" to authenticate.');
    expect(exitCode).toBe(0);
  });

  it.each([[['--json']], [['--check', '--json']]] as const)('writes an empty list for %j when no profile is stored', async (args) => {
    const { check, exitCode } = await list([...args], [], [], null);
    expect(check).not.toHaveBeenCalled();
    expect(JSON.parse(stdout)).toEqual({ default: null, workspaces: [] });
    expect(exitCode).toBe(0);
  });

  it('reports a JSON error object and nothing on stdout when the config cannot be read', async () => {
    spyOn(workspacesLib, 'getAllWorkspaceEntries').mockRejectedValue(new Error('workspaces.json is not valid JSON'));
    await createAuthCommand().parseAsync(['list', '--check', '--json'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(lastJsonLine(stderr)).toEqual({
      error: { code: 'unknown', message: 'workspaces.json is not valid JSON', retryable: false },
    });
  });

  it('exits 1 with the text error when the config cannot be read without --json', async () => {
    spyOn(workspacesLib, 'getAllWorkspaceEntries').mockRejectedValue(new Error('workspaces.json is not valid JSON'));
    const exitSpy = mock(() => { throw new Error('exit'); });
    const originalExit = process.exit;
    process.exit = exitSpy as never;
    try {
      await expect(
        createAuthCommand().parseAsync(['list', '--check'], { from: 'user' }),
      ).rejects.toThrow('exit');
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(stderr).toContain('workspaces.json is not valid JSON');
      expect(stdout).toBe('');
    } finally {
      process.exit = originalExit;
    }
  });
});

describe('auth parse-curl never prints a token (#514)', () => {
  // Synthetic, deliberately unusable values. SECRET is the part after the
  // token-type tag: neither it nor any prefix of it may reach the output.
  const SECRET = 'Q9leakMARKER514';
  const xoxd = `xoxd-${SECRET}cookie`;
  const xoxc = `xoxc-${SECRET}token`;
  const dbd = 'browser-cookie-secret%2F%3D';
  const curl = `curl --url 'https://acme.slack.com/api/auth.test' -b 'd=${xoxd}; dbd=${dbd}' --data-raw 'token=${xoxc}'`;

  let stdout: string;
  let stderr: string;

  beforeEach(() => {
    stdout = '';
    stderr = '';
    spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout += chunk.toString();
      return true;
    }) as typeof process.stdout.write);
    spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr += chunk.toString();
      return true;
    }) as typeof process.stderr.write);
    spyOn(console, 'log').mockImplementation((...args: unknown[]) => { stdout += `${args.join(' ')}\n`; });
    spyOn(console, 'error').mockImplementation((...args: unknown[]) => { stderr += `${args.join(' ')}\n`; });
  });

  afterEach(() => {
    mock.restore();
  });

  function expectNoTokenMaterial(): void {
    const output = stdout + stderr;
    // The shortest prefix the old preview leaked beyond the type tag.
    expect(output).not.toContain(SECRET.slice(0, 2));
    expect(output).not.toContain('MARKER514');
    expect(output).not.toContain(dbd);
  }

  it('reports presence and length, and a placeholder-only hint, without --login', async () => {
    const authenticate = spyOn(authLib, 'authenticateBrowser');
    await createAuthCommand().parseAsync(['parse-curl', curl], { from: 'user' });

    expectNoTokenMaterial();
    expect(authenticate).not.toHaveBeenCalled();
    expect(stdout).toContain(`xoxd: found (${xoxd.length} chars)`);
    expect(stdout).toContain(`xoxc: found (${xoxc.length} chars)`);
    expect(stdout).toContain('dbd cookie found');
    expect(stdout).toContain('slackcli auth parse-curl --login');
    expect(stdout).toContain('--xoxd="<xoxd-token>"');
    expect(stdout).toContain('--xoxc="<xoxc-token>"');
    expect(stdout).toContain('--workspace-url="https://acme.slack.com"');
  });

  it('prints no token when --login succeeds', async () => {
    const authenticate = spyOn(authLib, 'authenticateBrowser').mockResolvedValue({
      config: { workspace_id: 'T01234567', workspace_name: 'acme' },
      profileKey: 'acme',
    } as Awaited<ReturnType<typeof authLib.authenticateBrowser>>);
    await createAuthCommand().parseAsync(['parse-curl', curl, '--login'], { from: 'user' });

    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(authenticate.mock.calls[0].slice(0, 3)).toEqual([xoxd, xoxc, 'https://acme.slack.com']);
    expect(authenticate.mock.calls[0][3]).toMatchObject({ dbdCookie: dbd });
    expect(stdout).toContain('Authenticated as workspace: acme');
    expect(stdout).not.toContain('<xoxd-token>');
    expectNoTokenMaterial();
  });

  it('prints no token when --login fails', async () => {
    spyOn(authLib, 'authenticateBrowser').mockRejectedValue(new Error('invalid_auth'));
    const original = process.exit;
    const exitSpy = mock(() => { throw new Error('exit'); });
    process.exit = exitSpy as never;
    try {
      await expect(
        createAuthCommand().parseAsync(['parse-curl', curl, '--login'], { from: 'user' }),
      ).rejects.toThrow('exit');
    } finally {
      process.exit = original;
    }

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stdout + stderr).toContain('invalid_auth');
    expectNoTokenMaterial();
  });
});

// login-browser hands its optional flags to authenticateBrowser() by name (#562).
describe('auth login-browser', () => {
  beforeEach(() => {
    spyOn(console, 'log').mockImplementation(() => {});
    spyOn(console, 'error').mockImplementation(() => {});
    spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write);
  });

  afterEach(() => {
    mock.restore();
  });

  it('passes --workspace-name, --profile and the secret backend as options', async () => {
    const authenticate = spyOn(authLib, 'authenticateBrowser').mockResolvedValue({
      config: { workspace_id: 'T01234567', workspace_name: 'Acme Ops', auth_type: 'browser', workspace_url: 'https://acme.slack.com' },
      profileKey: 'work',
    } as Awaited<ReturnType<typeof authLib.authenticateBrowser>>);

    await createAuthCommand().parseAsync([
      'login-browser',
      '--xoxd', 'xoxd-DUMMYAUDIT',
      '--xoxc', 'xoxc-DUMMYAUDIT',
      '--workspace-url', 'https://acme.slack.com',
      '--workspace-name', 'Acme Ops',
      '--profile', 'work',
    ], { from: 'user' });

    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(authenticate.mock.calls[0]).toEqual([
      'xoxd-DUMMYAUDIT',
      'xoxc-DUMMYAUDIT',
      'https://acme.slack.com',
      { workspaceName: 'Acme Ops', profile: 'work', secretBackend: 'file' },
    ]);
  });
});
