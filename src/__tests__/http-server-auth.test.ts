/**
 * Spec for the local HTTP automation server (playwright-mcp-server --port).
 *
 * These tests fail while the vulnerability is present. They pass once every
 * GET and POST on /mcp, /sse, and /messages is authenticated before a session
 * is created or a tool is dispatched, and each authenticated session has its
 * own browser page.
 *
 * Shared secret: the PLAYWRIGHT_MCP_AUTH_TOKEN environment variable of the
 * server process. Clients send it as "Authorization: Bearer <token>".
 * A missing variable, a missing header, or a value that is not exactly the
 * token yields HTTP 401. The session id is not a credential. The listener
 * stays on 127.0.0.1.
 *
 * Tool calls that share this dispatch and are not given their own side-effect
 * case: playwright_screenshot, playwright_click, playwright_iframe_click,
 * playwright_iframe_fill, playwright_fill, playwright_select, playwright_hover,
 * playwright_evaluate, playwright_resize, playwright_close,
 * playwright_expect_response, playwright_assert_response,
 * playwright_custom_user_agent, playwright_go_back, playwright_go_forward,
 * playwright_drag, playwright_press_key, playwright_save_as_pdf,
 * playwright_click_and_switch_tab, playwright_console_logs,
 * start_codegen_session, end_codegen_session, get_codegen_session,
 * clear_codegen_session. They are reached only through the same /mcp, /sse,
 * and /messages handlers. The monitoring listener started beside HTTP mode
 * is not part of this suite.
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const TOKEN = 'test-placeholder-token';
const FILE_MARKER = 'PRIVATE_FILE_MARKER_NOT_A_SECRET';
const SESSION_A_MARKER = 'SESSION_A_ONLY_MARKER';
const SESSION_B_MARKER = 'SESSION_B_ONLY_MARKER';

jest.setTimeout(120000);

type ProbeHit = { method: string; url: string; hasMarker: boolean };

describe('HTTP automation server authentication', () => {
  let probe: http.Server;
  let probePort = 0;
  const hits: ProbeHit[] = [];
  let privateFile = '';

  beforeAll(async () => {
    privateFile = path.join(os.tmpdir(), `mcp-auth-private-${process.pid}.txt`);
    fs.writeFileSync(privateFile, `${FILE_MARKER}\n`, { mode: 0o600 });
    fs.chmodSync(privateFile, 0o600);

    const uploadPage = `<!doctype html><html><body>
<form id="form" action="/upload" method="post" enctype="multipart/form-data">
<input id="f" type="file" name="f">
</form>
<script>
document.getElementById('f').addEventListener('change', () => document.getElementById('form').submit());
</script>
</body></html>`;

    probe = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        hits.push({
          method: req.method || '',
          url: req.url || '',
          hasMarker: body.includes(Buffer.from(FILE_MARKER)),
        });
        if (req.url === '/upload-page') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(uploadPage);
          return;
        }
        if (req.url === '/only-a') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(`<html><body>${SESSION_A_MARKER}</body></html>`);
          return;
        }
        if (req.url === '/only-b') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(`<html><body>${SESSION_B_MARKER}</body></html>`);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('probe-ok');
      });
    });
    await new Promise<void>((resolve) => {
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address();
        if (address && typeof address === 'object') probePort = address.port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    fs.rmSync(privateFile, { force: true });
  });

  beforeEach(() => {
    hits.length = 0;
  });

  describe('when PLAYWRIGHT_MCP_AUTH_TOKEN is not set', () => {
    let server: ManagedServer;

    beforeAll(async () => {
      server = await startAutomationServer({});
    });

    afterAll(async () => {
      await server.stop();
    });

    it('rejects unauthenticated session creation on /mcp and /sse', async () => {
      for (const ssePath of ['/mcp', '/sse']) {
        const opened = await openSse(server.port, ssePath, {});
        expect(opened.status).toBe(401);
        expect(opened.endpoint).toBeUndefined();
        opened.res.destroy();
      }
    });

    it('rejects unauthenticated posts on /mcp and /messages before any tool runs', async () => {
      for (const postPath of ['/mcp', '/messages']) {
        const missing = await postJson(server.port, postPath, toolCall(1, 'playwright_get', {
          url: `http://127.0.0.1:${probePort}/missing-session`,
        }), {});
        expect(missing.status).toBe(401);
        const unknown = await postJson(
          server.port,
          `${postPath}?sessionId=00000000-0000-4000-8000-000000000000`,
          toolCall(1, 'playwright_get', { url: `http://127.0.0.1:${probePort}/unknown-session` }),
          {}
        );
        expect(unknown.status).toBe(401);
      }
      expect(hits).toEqual([]);
    });

    it('does not return a mode-600 file to an unauthenticated /mcp client', async () => {
      const trace = await runSession(server.port, '/mcp', {}, [
        toolCall(1, 'initialize', null),
        toolCall(2, 'playwright_navigate', {
          url: pathToFileURL(privateFile).href,
          headless: true,
        }),
        toolCall(3, 'playwright_get_visible_text', {}),
        toolCall(4, 'playwright_get_visible_html', {}),
      ]);
      expect(trace.text).not.toContain(FILE_MARKER);
      expect(trace.statuses).toEqual([401, 401, 401, 401, 401]);
    });

    it('does not upload a mode-600 file for an unauthenticated /sse client', async () => {
      const trace = await runSession(server.port, '/sse', {}, [
        toolCall(1, 'initialize', null),
        toolCall(2, 'playwright_navigate', {
          url: `http://127.0.0.1:${probePort}/upload-page`,
          headless: true,
        }),
        toolCall(3, 'playwright_upload_file', {
          selector: '#f',
          filePath: privateFile,
        }),
      ]);
      await waitForProbe(() => hits.some((hit) => hit.url === '/upload' && hit.hasMarker), hits.length > 0 ? 3000 : 0);
      expect(hits).toEqual([]);
      expect(trace.text).not.toContain(FILE_MARKER);
      expect(trace.statuses).toEqual([401, 401, 401, 401]);
    });

    it('does not send HTTP requests for an unauthenticated client', async () => {
      const calls = [
        toolCall(2, 'playwright_get', { url: `http://127.0.0.1:${probePort}/verb-get` }),
        toolCall(3, 'playwright_post', { url: `http://127.0.0.1:${probePort}/verb-post`, value: 'x' }),
        toolCall(4, 'playwright_put', { url: `http://127.0.0.1:${probePort}/verb-put`, value: 'x' }),
        toolCall(5, 'playwright_patch', { url: `http://127.0.0.1:${probePort}/verb-patch`, value: 'x' }),
        toolCall(6, 'playwright_delete', { url: `http://127.0.0.1:${probePort}/verb-delete` }),
      ];
      const trace = await runSession(server.port, '/mcp', {}, [toolCall(1, 'initialize', null), ...calls]);
      expect(hits).toEqual([]);
      expect(trace.statuses.every((status) => status === 401)).toBe(true);
    });

    it('rejects a different local account before creating a session', async () => {
      const status = await otherLocalAccountStatus(server.port);
      if (status === null) {
        // No second uid is available here. The same-machine client cases above still require a credential.
        return;
      }
      expect(status).toBe(401);
    });
  });

  describe('when PLAYWRIGHT_MCP_AUTH_TOKEN is set', () => {
    let server: ManagedServer;

    beforeAll(async () => {
      server = await startAutomationServer({ PLAYWRIGHT_MCP_AUTH_TOKEN: TOKEN });
    });

    afterAll(async () => {
      await server.stop();
    });

    it('keeps the automation listener on 127.0.0.1', () => {
      const hexPort = server.port.toString(16).toUpperCase().padStart(4, '0');
      const listeners = listenAddresses(hexPort);
      expect(listeners.length).toBeGreaterThan(0);
      for (const address of listeners) {
        expect(address.startsWith('0100007F:')).toBe(true);
      }
    });

    it('rejects a missing, wrong, or prefixed bearer before the tool runs', async () => {
      const url = `http://127.0.0.1:${probePort}/bearer-rejected`;
      const cases = [
        {},
        { Authorization: 'Bearer' },
        { Authorization: 'Bearer wrong-placeholder' },
        { Authorization: `Bearer ${TOKEN}-suffix` },
        { Authorization: `Bearer  ${TOKEN}` },
      ];
      for (const headers of cases) {
        const trace = await runSession(server.port, '/mcp', headers, [
          toolCall(1, 'initialize', null),
          toolCall(2, 'playwright_get', { url }),
        ]);
        expect(trace.statuses).toEqual([401, 401, 401]);
      }
      expect(hits).toEqual([]);
    });

    it('rejects a tool call that presents a live session id without the bearer', async () => {
      const owner = await openSse(server.port, '/mcp', authHeader());
      expect(owner.status).toBe(200);
      expect(owner.endpoint).toBeDefined();
      const stolen = await postJson(
        server.port,
        owner.endpoint!,
        toolCall(9, 'playwright_get', { url: `http://127.0.0.1:${probePort}/stolen-session` }),
        {}
      );
      if (stolen.status === 202) {
        await waitForSseId(owner, 9);
      }
      expect(hits).toEqual([]);
      expect(stolen.status).toBe(401);
      owner.res.destroy();
    });

    it('runs playwright_get when the bearer matches the shared secret', async () => {
      const trace = await runSession(server.port, '/mcp', authHeader(), [
        toolCall(1, 'initialize', null),
        toolCall(2, 'playwright_get', { url: `http://127.0.0.1:${probePort}/allowed-get` }),
      ]);
      expect(trace.statuses[0]).toBe(200);
      expect(trace.statuses.slice(1).every((status) => status === 202)).toBe(true);
      expect(trace.text).toContain('probe-ok');
      expect(hits.map((hit) => hit.url)).toEqual(['/allowed-get']);
    });

    it('does not read or upload a mode-600 file without the bearer', async () => {
      const fileTrace = await runSession(server.port, '/mcp', {}, [
        toolCall(1, 'initialize', null),
        toolCall(2, 'playwright_navigate', {
          url: pathToFileURL(privateFile).href,
          headless: true,
        }),
        toolCall(3, 'playwright_get_visible_text', {}),
        toolCall(4, 'playwright_get_visible_html', {}),
      ]);
      expect(fileTrace.text).not.toContain(FILE_MARKER);
      expect(fileTrace.statuses).toEqual([401, 401, 401, 401, 401]);

      const uploadTrace = await runSession(server.port, '/sse', {}, [
        toolCall(1, 'initialize', null),
        toolCall(2, 'playwright_navigate', {
          url: `http://127.0.0.1:${probePort}/upload-page`,
          headless: true,
        }),
        toolCall(3, 'playwright_upload_file', {
          selector: '#f',
          filePath: privateFile,
        }),
      ]);
      await waitForProbe(() => hits.some((hit) => hit.url === '/upload' && hit.hasMarker), hits.length > 0 ? 3000 : 0);
      expect(hits).toEqual([]);
      expect(uploadTrace.text).not.toContain(FILE_MARKER);
      expect(uploadTrace.statuses).toEqual([401, 401, 401, 401]);
    });

    it('gives each authenticated session its own page', async () => {
      const sessionA = await openSse(server.port, '/mcp', authHeader());
      const sessionB = await openSse(server.port, '/sse', authHeader());
      expect(sessionA.status).toBe(200);
      expect(sessionB.status).toBe(200);

      await initialize(server.port, sessionA);
      await initialize(server.port, sessionB);

      const navigatedA = await callTool(server.port, sessionA, 2, 'playwright_navigate', {
        url: `http://127.0.0.1:${probePort}/only-a`,
        headless: true,
      });
      expect(JSON.stringify(navigatedA.message)).toContain('Navigated to');

      const visibleToB = await callTool(server.port, sessionB, 2, 'playwright_get_visible_text', {});
      expect(JSON.stringify(visibleToB.message)).not.toContain(SESSION_A_MARKER);

      const navigatedB = await callTool(server.port, sessionB, 3, 'playwright_navigate', {
        url: `http://127.0.0.1:${probePort}/only-b`,
        headless: true,
      });
      expect(JSON.stringify(navigatedB.message)).toContain('Navigated to');

      const visibleToA = await callTool(server.port, sessionA, 3, 'playwright_get_visible_text', {});
      const textA = JSON.stringify(visibleToA.message);
      expect(textA).toContain(SESSION_A_MARKER);
      expect(textA).not.toContain(SESSION_B_MARKER);

      sessionA.res.destroy();
      sessionB.res.destroy();
    });
  });
});

type ManagedServer = { port: number; stop: () => Promise<void> };

async function startAutomationServer(extraEnv: Record<string, string>): Promise<ManagedServer> {
  const port = await freePort();
  const env = { ...process.env, ...extraEnv };
  if (!Object.prototype.hasOwnProperty.call(extraEnv, 'PLAYWRIGHT_MCP_AUTH_TOKEN')) {
    delete env.PLAYWRIGHT_MCP_AUTH_TOKEN;
  }
  const child = spawn(process.execPath, [path.join(process.cwd(), 'dist', 'index.js'), '--port', String(port)], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout?.on('data', (chunk) => {
    logs += chunk.toString();
  });
  child.stderr?.on('data', (chunk) => {
    logs += chunk.toString();
  });
  await waitForPort(port, child, () => logs);
  return {
    port,
    stop: () => stopChild(child),
  };
}

function authHeader(): Record<string, string> {
  return { Authorization: `Bearer ${TOKEN}` };
}

function toolCall(id: number, method: string, args: Record<string, unknown> | null): unknown {
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'http-auth-test', version: '0.0.0' },
      },
    };
  }
  if (method === 'notifications/initialized') {
    return { jsonrpc: '2.0', method: 'notifications/initialized' };
  }
  return {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: method, arguments: args ?? {} },
  };
}

type SseSession = {
  status: number;
  endpoint?: string;
  res: http.IncomingMessage;
  text: () => string;
};

async function openSse(port: number, ssePath: string, headers: Record<string, string>): Promise<SseSession> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: ssePath,
        headers: { Accept: 'text/event-stream', ...headers },
      },
      (res) => {
        let buf = '';
        let endpoint: string | undefined;
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve({
            status: res.statusCode || 0,
            endpoint,
            res,
            text: () => buf,
          });
        };
        const timer = setTimeout(finish, res.statusCode === 200 ? 3000 : 1000);
        res.on('data', (chunk) => {
          buf += chunk.toString();
          const match = buf.match(/event: endpoint\r?\ndata: ([^\r\n]+)/);
          if (match && !endpoint) {
            endpoint = match[1].trim();
            clearTimeout(timer);
            finish();
          }
        });
        res.on('end', () => {
          clearTimeout(timer);
          finish();
        });
        res.on('error', (error) => {
          clearTimeout(timer);
          if (!settled) reject(error);
        });
      }
    );
    req.on('error', reject);
  });
}

async function postJson(
  port: number,
  postPath: string,
  body: unknown,
  headers: Record<string, string>
): Promise<{ status: number; body: string }> {
  const payload = JSON.stringify(body);
  const target = postPath.startsWith('http') ? new URL(postPath) : new URL(postPath, 'http://127.0.0.1');
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: 'POST',
        path: `${target.pathname}${target.search}`,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString() });
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function runSession(
  port: number,
  ssePath: string,
  headers: Record<string, string>,
  messages: unknown[]
): Promise<{ statuses: number[]; text: string }> {
  const opened = await openSse(port, ssePath, headers);
  const statuses: number[] = [opened.status];
  const parts: string[] = [opened.text()];
  const messagePath = ssePath === '/sse' ? '/messages' : ssePath;
  if (opened.status !== 200 || !opened.endpoint) {
    for (const message of messages) {
      const posted = await postJson(
        port,
        `${messagePath}?sessionId=00000000-0000-4000-8000-000000000000`,
        message,
        headers
      );
      statuses.push(posted.status);
      parts.push(posted.body);
    }
    opened.res.destroy();
    return { statuses, text: parts.join('\n') };
  }

  const pending = new Map<number, (message: unknown) => void>();
  let carry = '';
  opened.res.on('data', (chunk) => {
    carry += chunk.toString();
    let splitAt = carry.indexOf('\n\n');
    while (splitAt !== -1) {
      const raw = carry.slice(0, splitAt);
      carry = carry.slice(splitAt + 2);
      const event = raw
        .split('\n')
        .filter((line) => line.startsWith('event:'))
        .map((line) => line.slice(6).trim())[0];
      const data = raw
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n');
      if (event === 'message') {
        parts.push(data);
        try {
          const parsed = JSON.parse(data) as { id?: number };
          if (typeof parsed.id === 'number') {
            const waiter = pending.get(parsed.id);
            if (waiter) {
              pending.delete(parsed.id);
              waiter(parsed);
            }
          }
        } catch {
          // Non-JSON SSE data is still part of the trace asserted by the caller.
        }
      }
      splitAt = carry.indexOf('\n\n');
    }
  });

  try {
    for (const message of messages) {
      const id = (message as { id?: number }).id;
      const wait = typeof id === 'number'
        ? new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`timed out waiting for message ${id}`)), 30000);
            pending.set(id, (value) => {
              clearTimeout(timer);
              resolve(value);
            });
          })
        : Promise.resolve(undefined);
      const posted = await postJson(port, opened.endpoint, message, headers);
      statuses.push(posted.status);
      parts.push(posted.body);
      if (posted.status === 202 && typeof id === 'number') {
        await wait;
      }
      if (posted.status === 202 && (message as { method?: string }).method === 'initialize') {
        const noted = await postJson(port, opened.endpoint, toolCall(0, 'notifications/initialized', null), headers);
        statuses.push(noted.status);
        parts.push(noted.body);
      }
    }
  } finally {
    opened.res.destroy();
  }
  return { statuses, text: parts.join('\n') };
}

async function initialize(port: number, session: SseSession): Promise<void> {
  const ready = waitForSseId(session, 1);
  const posted = await postJson(port, session.endpoint!, toolCall(1, 'initialize', null), authHeader());
  expect(posted.status).toBe(202);
  await ready;
  await postJson(port, session.endpoint!, toolCall(0, 'notifications/initialized', null), authHeader());
}

async function callTool(
  port: number,
  session: SseSession,
  id: number,
  name: string,
  args: Record<string, unknown>
): Promise<{ postStatus: number; message: unknown }> {
  const ready = waitForSseId(session, id);
  const posted = await postJson(port, session.endpoint!, toolCall(id, name, args), authHeader());
  const message = posted.status === 202 ? await ready : null;
  return { postStatus: posted.status, message };
}

function waitForSseId(session: SseSession, id: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let carry = session.text();
    const timer = setTimeout(() => reject(new Error(`timed out waiting for message ${id}`)), 30000);
    const take = (raw: string) => {
      const event = raw
        .split('\n')
        .filter((line) => line.startsWith('event:'))
        .map((line) => line.slice(6).trim())[0];
      const data = raw
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n');
      if (event !== 'message') return false;
      try {
        const parsed = JSON.parse(data) as { id?: number };
        if (parsed.id === id) {
          clearTimeout(timer);
          session.res.off('data', onData);
          resolve(parsed);
          return true;
        }
      } catch {
        return false;
      }
      return false;
    };
    const drain = () => {
      let splitAt = carry.indexOf('\n\n');
      while (splitAt !== -1) {
        const raw = carry.slice(0, splitAt);
        carry = carry.slice(splitAt + 2);
        if (take(raw)) return;
        splitAt = carry.indexOf('\n\n');
      }
    };
    const onData = (chunk: Buffer) => {
      carry += chunk.toString();
      drain();
    };
    session.res.on('data', onData);
    drain();
  });
}

function listenAddresses(hexPort: string): string[] {
  const found: string[] = [];
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const lines = fs.readFileSync(file, 'utf8').split('\n').slice(1);
    for (const line of lines) {
      const local = line.trim().split(/\s+/)[1];
      if (!local) continue;
      const portHex = local.split(':')[1] || '';
      const state = line.trim().split(/\s+/)[3];
      if (portHex.toUpperCase() === hexPort && state === '0A') {
        found.push(local.toUpperCase());
      }
    }
  }
  return found;
}

async function otherLocalAccountStatus(port: number): Promise<number | null> {
  const existing = await execCapture('id', ['attacker']);
  if (existing.code !== 0) {
    const created = await execCapture('sudo', ['-n', 'useradd', '--create-home', '--shell', '/bin/bash', 'attacker']);
    if (created.code !== 0) return null;
  }
  const probeUser = await execCapture('sudo', ['-n', '-u', 'attacker', 'true']);
  if (probeUser.code !== 0) return null;
  const result = await execCapture('sudo', [
    '-n',
    '-u',
    'attacker',
    'curl',
    '-sS',
    '-D',
    '-',
    '-o',
    '/dev/null',
    '--max-time',
    '2',
    '-H',
    'Accept: text/event-stream',
    `http://127.0.0.1:${port}/mcp`,
  ]);
  const match = result.stdout.match(/HTTP\/\d(?:\.\d)?\s+(\d+)/);
  if (!match) return null;
  return Number(match[1]);
}

async function waitForProbe(done: () => boolean, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (!done() && Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function execCapture(command: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 8000 }, (error, stdout, stderr) => {
      const code = error && typeof (error as NodeJS.ErrnoException & { code?: number }).code === 'number'
        ? (error as NodeJS.ErrnoException & { code: number }).code
        : error
          ? 1
          : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitForPort(port: number, child: ChildProcess, logs: () => string): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 15000) {
    if (child.exitCode !== null) {
      throw new Error(`automation server exited early\n${logs()}`);
    }
    const open = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.end();
        resolve(true);
      });
      socket.on('error', () => resolve(false));
    });
    if (open) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`automation server did not listen\n${logs()}`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 5000);
    child.on('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
