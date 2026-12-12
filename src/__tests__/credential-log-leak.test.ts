import { spawn, execFileSync, ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { Logger } from '../logging/logger';
import { RequestLoggingMiddleware } from '../logging/middleware';

/**
 * These tests are the spec for credential leakage into server logs.
 * They fail while the server records tool arguments and creates its log
 * with the process umask under /tmp. They pass once those arguments are
 * redacted and the log file is private to the user who ran the server.
 */

const TOKEN = 'PLACEHOLDER_TOKEN';
const FILL = 'PLACEHOLDER_FILL_VALUE';
const BODY = 'PLACEHOLDER_BODY_VALUE';
const AUTH = 'Bearer PLACEHOLDER_AUTHORIZATION';
const HEADER = 'PLACEHOLDER_HEADER_VALUE';
const NESTED = 'PLACEHOLDER_NESTED_VALUE';

const SECRETS = [TOKEN, FILL, BODY, 'PLACEHOLDER_AUTHORIZATION', HEADER, NESTED];

const STDIO_TMP_LOG = '/tmp/playwright-mcp-server.log';
const HTTP_TMP_LOG = '/tmp/playwright-mcp-server-http.log';

const REPO_ROOT = path.resolve(__dirname, '../..');

function secretHeaders(): Record<string, string> {
  return {
    Authorization: AUTH,
    'X-Api-Key': HEADER,
  };
}

function fileLogger(filePath: string): Logger {
  return new Logger({
    level: 'info',
    format: 'json',
    outputs: ['file'],
    filePath,
    maxFileSize: 10485760,
    maxFiles: 5,
  });
}

/**
 * Same wrapping as setupRequestHandlers: the call-tool request is logged,
 * then the tool name and arguments are logged again.
 */
async function driveCallTool(
  logger: Logger,
  name: string,
  args: Record<string, unknown>,
  handler: (name: string, args: any, server: any) => Promise<any> = async () => ({ isError: false })
): Promise<any> {
  const middleware = new RequestLoggingMiddleware(logger);
  const wrappedTool = middleware.wrapToolHandler(handler);
  const callTool = middleware.wrapHandler(
    'CallTool',
    async (request: any) => wrappedTool(request.params.name, request.params.arguments ?? {}, {})
  );
  return callTool({
    method: 'tools/call',
    params: { name, arguments: args },
  });
}

function assertSecretsAbsent(logText: string): void {
  for (const secret of SECRETS) {
    expect(logText).not.toContain(secret);
  }
}

function removeTmpLogs(): void {
  for (const filePath of [STDIO_TMP_LOG, HTTP_TMP_LOG]) {
    fs.rmSync(filePath, { force: true });
  }
}

function readLine(stream: NodeJS.ReadableStream, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffered = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for server output after ${timeoutMs}ms`));
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      buffered += chunk.toString();
      const newline = buffered.indexOf('\n');
      if (newline !== -1) {
        cleanup();
        resolve(buffered.slice(0, newline));
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      stream.off('data', onData);
    };
    stream.on('data', onData);
  });
}

function waitForStdout(stream: NodeJS.ReadableStream, needle: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffered = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for ${needle}`));
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      buffered += chunk.toString();
      if (buffered.includes(needle)) {
        cleanup();
        resolve();
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      stream.off('data', onData);
    };
    stream.on('data', onData);
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function send(child: ChildProcessWithoutNullStreams, message: unknown): void {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

function envWithoutHome(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.HOME;
  return env;
}

describe('credential leakage into server logs', () => {
  let logDir: string;
  const children: ChildProcessWithoutNullStreams[] = [];

  beforeAll(() => {
    execFileSync(path.join(REPO_ROOT, 'node_modules', '.bin', 'tsc'), ['--pretty', 'false'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    });
  }, 60000);

  beforeEach(() => {
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-log-leak-'));
    removeTmpLogs();
  });

  afterEach(() => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
    fs.rmSync(logDir, { recursive: true, force: true });
    removeTmpLogs();
  });

  describe('tool arguments recorded by the call-tool middleware', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['playwright_fill', { selector: '#password', value: FILL }],
      ['playwright_iframe_fill', { iframeSelector: '#frame', selector: '#password', value: FILL }],
      ['playwright_select', { selector: '#choice', value: FILL }],
      ['playwright_get', { url: 'http://127.0.0.1:9/unused', token: TOKEN, headers: secretHeaders() }],
      ['playwright_post', {
        url: 'http://127.0.0.1:9/unused',
        value: BODY,
        token: TOKEN,
        headers: secretHeaders(),
      }],
      ['playwright_put', {
        url: 'http://127.0.0.1:9/unused',
        value: { password: NESTED },
        token: TOKEN,
        headers: secretHeaders(),
      }],
      ['playwright_patch', {
        url: 'http://127.0.0.1:9/unused',
        value: BODY,
        token: TOKEN,
        headers: secretHeaders(),
      }],
      ['playwright_delete', { url: 'http://127.0.0.1:9/unused', token: TOKEN, headers: secretHeaders() }],
    ];

    it.each(cases)('omits secrets when logging %s', async (name, args) => {
      const logFile = path.join(logDir, 'server.log');
      const logger = fileLogger(logFile);
      await driveCallTool(logger, name, args);
      assertSecretsAbsent(fs.readFileSync(logFile, 'utf8'));
    });

    it('omits secrets when the tool reports isError', async () => {
      const logFile = path.join(logDir, 'server.log');
      const logger = fileLogger(logFile);
      await driveCallTool(
        logger,
        'playwright_post',
        { url: 'http://127.0.0.1:9/unused', value: BODY, token: TOKEN, headers: secretHeaders() },
        async () => ({ isError: true })
      );
      assertSecretsAbsent(fs.readFileSync(logFile, 'utf8'));
    });

    it('omits secrets when the tool throws', async () => {
      const logFile = path.join(logDir, 'server.log');
      const logger = fileLogger(logFile);
      await expect(driveCallTool(
        logger,
        'playwright_fill',
        { selector: '#password', value: FILL },
        async () => {
          throw new Error('tool failed');
        }
      )).rejects.toThrow('tool failed');
      assertSecretsAbsent(fs.readFileSync(logFile, 'utf8'));
    });
  });

  it('creates the log file with mode 0600 even when umask is 022', () => {
    const previous = process.umask(0o022);
    try {
      const logFile = path.join(logDir, 'server.log');
      const logger = fileLogger(logFile);
      logger.info('server starting');
      expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previous);
    }
  });

  it('does not create the stdio log under /tmp when HOME is unset', async () => {
    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'dist', 'index.js')], {
      cwd: REPO_ROOT,
      env: envWithoutHome(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(child);

    const ready = readLine(child.stdout, 15000);
    send(child, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'log-leak-test', version: '0' },
      },
    });
    const initializeResponse = await ready;
    expect(initializeResponse).toContain('"result"');

    send(child, { jsonrpc: '2.0', method: 'notifications/initialized' });
    send(child, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'playwright_fill',
        arguments: { selector: '#password', value: FILL },
      },
    });
    send(child, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'playwright_get',
        arguments: {
          url: 'http://127.0.0.1:9/unused',
          token: TOKEN,
          headers: secretHeaders(),
        },
      },
    });
    send(child, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'playwright_post',
        arguments: {
          url: 'http://127.0.0.1:9/unused',
          value: BODY,
          token: TOKEN,
          headers: secretHeaders(),
        },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 750));
    expect(child.exitCode).toBeNull();

    if (fs.existsSync(STDIO_TMP_LOG)) {
      assertSecretsAbsent(fs.readFileSync(STDIO_TMP_LOG, 'utf8'));
      expect(fs.statSync(STDIO_TMP_LOG).mode & 0o077).toBe(0);
    }
    expect(fs.existsSync(STDIO_TMP_LOG)).toBe(false);
  }, 20000);

  it('does not create the HTTP log under /tmp when HOME is unset', async () => {
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'dist', 'index.js'), '--port', String(port)], {
      cwd: REPO_ROOT,
      env: envWithoutHome(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(child);

    await waitForStdout(child.stdout, 'Listening:', 15000);
    expect(child.exitCode).toBeNull();
    expect(fs.existsSync(HTTP_TMP_LOG)).toBe(false);
  }, 20000);
});
