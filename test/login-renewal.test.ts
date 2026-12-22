import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// No real `claude`, `security` or login server: every child process and fetch is a stub.
const execFile = vi.fn();
vi.mock('node:child_process', () => ({ execFile: (...args: unknown[]) => execFile(...args) }));

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const setPlatform = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { ...platform, value });

let dir: string;
const credentialsFile = () => join(dir, '.credentials.json');
const saved = (oauth: Record<string, unknown> = {}) => ({
  claudeAiOauth: { accessToken: 'old', refreshToken: 'r1', expiresAt: 1, scopes: ['user:profile', 'user:sessions:claude_code'], subscriptionType: 'max', ...oauth },
  mcpOAuth: { keep: 'me' },
});
const writeSettings = (settings: unknown) => writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
const reply = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

/** A fresh copy of cloud.ts each test, so the 5-minute throttle starts clear. */
const load = async () => { vi.resetModules(); return import('../src/server/cloud.ts'); };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'office-login-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
  setPlatform('linux');
  execFile.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('usesWorkProvider', () => {
  it('spots a work setup in an env object or an older KEY=value list', async () => {
    const { usesWorkProvider } = await load();
    expect(usesWorkProvider({ env: { CLAUDE_CODE_USE_FOUNDRY: '1' } })).toBe(true);
    expect(usesWorkProvider({ env: ['CLAUDE_CODE_USE_FOUNDRY=1'] })).toBe(true);
    expect(usesWorkProvider({ env: ['ANTHROPIC_FOUNDRY_BASE_URL=https://example.invalid', 'ANTHROPIC_FOUNDRY_API_KEY=k'] })).toBe(true);
    expect(usesWorkProvider({ apiKeyHelper: '~/bin/key.sh' })).toBe(true);
  });

  it('leaves a plain claude.ai setup alone', async () => {
    const { usesWorkProvider } = await load();
    expect(usesWorkProvider({ env: ['FOO=1', 'not a pair', 3] })).toBe(false);
    expect(usesWorkProvider({ env: { CLAUDE_CODE_USE_FOUNDRY: '' } })).toBe(false);
    expect(usesWorkProvider({})).toBe(false);
    expect(usesWorkProvider(null)).toBe(false);
  });
});

describe('renewLogin', () => {
  it('saves the new tokens and keeps everything else claude stored', async () => {
    // claude saves this file readable only by you; renewing keeps it that way.
    writeFileSync(credentialsFile(), JSON.stringify(saved()), { mode: 0o600 });
    const fetch = vi.fn(async () => reply(200, { access_token: 'new', refresh_token: 'r2', expires_in: 3600 }));
    vi.stubGlobal('fetch', fetch);
    const { renewLogin } = await load();

    expect(await renewLogin()).toBe(true);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://platform.claude.com/v1/oauth/token');
    expect(JSON.parse(String(init.body))).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'r1', scope: 'user:profile user:sessions:claude_code' });
    const after = JSON.parse(readFileSync(credentialsFile(), 'utf8'));
    expect(after.claudeAiOauth).toMatchObject({ accessToken: 'new', refreshToken: 'r2', subscriptionType: 'max' });
    expect(after.mcpOAuth).toEqual({ keep: 'me' });
    expect(statSync(credentialsFile()).mode & 0o777).toBe(0o600);
  });

  it('writes nothing when the login server says no', async () => {
    const before = JSON.stringify(saved());
    writeFileSync(credentialsFile(), before);
    vi.stubGlobal('fetch', vi.fn(async () => reply(400, '{"error":"invalid_grant"}')));
    const { renewLogin } = await load();

    expect(await renewLogin()).toBe(false);
    expect(readFileSync(credentialsFile(), 'utf8')).toBe(before);
  });

  it('writes nothing when the reply has no access token or the server is unreachable', async () => {
    const before = JSON.stringify(saved());
    writeFileSync(credentialsFile(), before);
    vi.stubGlobal('fetch', vi.fn(async () => reply(200, { refresh_token: 'r2' })));
    expect(await (await load()).renewLogin()).toBe(false);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    expect(await (await load()).renewLogin()).toBe(false);
    expect(readFileSync(credentialsFile(), 'utf8')).toBe(before);
  });

  it("doesn't call the login server without a saved refresh token", async () => {
    writeFileSync(credentialsFile(), JSON.stringify(saved({ refreshToken: undefined })));
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await (await load()).renewLogin()).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('saves to the macOS keychain under the same account', async () => {
    setPlatform('darwin');
    execFile.mockImplementation((command: string, args: string[], _options: unknown, done: (e: Error | null, out: string) => void) => {
      if (args.includes('-w')) return done(null, JSON.stringify(saved()));
      if (args[0] === 'find-generic-password') return done(null, '    "acct"<blob>="mike"\n');
      return done(null, '');
    });
    vi.stubGlobal('fetch', vi.fn(async () => reply(200, { access_token: 'new' })));

    expect(await (await load()).renewLogin()).toBe(true);
    const add = execFile.mock.calls.find((call) => call[1][0] === 'add-generic-password')!;
    expect(add[0]).toBe('security');
    expect(add[1].slice(0, 6)).toEqual(['add-generic-password', '-U', '-a', 'mike', '-s', 'Claude Code-credentials']);
    const stored = JSON.parse(Buffer.from(add[1][7], 'hex').toString());
    expect(stored.claudeAiOauth).toMatchObject({ accessToken: 'new', refreshToken: 'r1' });
    expect(stored.mcpOAuth).toEqual({ keep: 'me' });
  });
});

describe('askClaudeToRefresh', () => {
  const work = { ANTHROPIC_API_KEY: 'sk-work', ANTHROPIC_BASE_URL: 'https://gateway.invalid', CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_FOUNDRY_API_KEY: 'k', PATH: '/usr/bin' };

  it('falls back to claude -p on the claude.ai login, with every work key removed', async () => {
    vi.stubGlobal('fetch', vi.fn());
    execFile.mockImplementation((_c: string, _a: string[], _o: unknown, done: (e: Error | null) => void) => done(null));
    await (await load()).askClaudeToRefresh(work);

    expect(execFile).toHaveBeenCalledTimes(1);
    const [command, args, options] = execFile.mock.calls[0];
    expect(command).toBe('claude');
    expect(args).toEqual(['-p', 'Reply with just OK.', '--model', 'haiku']);
    expect(options.env).toEqual({ PATH: '/usr/bin' });
  });

  it('never runs claude when its settings use a work setup, in either env form', async () => {
    vi.stubGlobal('fetch', vi.fn());
    for (const settings of [{ env: { CLAUDE_CODE_USE_FOUNDRY: '1' } }, { env: ['CLAUDE_CODE_USE_FOUNDRY=1', 'ANTHROPIC_FOUNDRY_API_KEY=k'] }]) {
      writeSettings(settings);
      await (await load()).askClaudeToRefresh({ PATH: '/usr/bin' });
    }
    expect(execFile).not.toHaveBeenCalled();
  });

  it("doesn't run claude when the direct renewal worked", async () => {
    writeFileSync(credentialsFile(), JSON.stringify(saved()));
    vi.stubGlobal('fetch', vi.fn(async () => reply(200, { access_token: 'new' })));
    await (await load()).askClaudeToRefresh({ PATH: '/usr/bin' });
    expect(execFile).not.toHaveBeenCalled();
  });

  it('tries at most once every 5 minutes', async () => {
    writeFileSync(credentialsFile(), JSON.stringify(saved()));
    const fetch = vi.fn(async () => reply(500, 'down'));
    vi.stubGlobal('fetch', fetch);
    execFile.mockImplementation((_c: string, _a: string[], _o: unknown, done: (e: Error | null) => void) => done(null));
    const { askClaudeToRefresh } = await load();

    await askClaudeToRefresh({ PATH: '/usr/bin' });
    await askClaudeToRefresh({ PATH: '/usr/bin' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(execFile).toHaveBeenCalledTimes(1);
  });
});
