import { jest } from '@jest/globals';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { createToolDefinitions } from '../tools.js';
import { setupRequestHandlers } from '../requestHandler.js';

jest.mock('playwright', () => {
  const launch = jest.fn(async () => {
    throw new Error('browser launch blocked in codegen injection test');
  });
  return {
    chromium: { launch },
    firefox: { launch },
    webkit: { launch },
    request: {
      newContext: jest.fn(async () => {
        throw new Error('api context blocked in codegen injection test');
      }),
    },
  };
});

/**
 * Escape a value the way generated Playwright source must embed data.
 * Quotes, backslashes, and newlines stay inside one single-quoted literal.
 */
function jsString(value: unknown): string {
  return "'" + String(value)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n') + "'";
}

const SAFE_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

type ToolResult = {
  content?: { type: string; text: string }[];
  isError?: boolean;
};

type ToolHandler = (request: unknown, extra: unknown) => Promise<ToolResult>;

let callTool: (name: string, args: Record<string, unknown>) => Promise<ToolResult>;

beforeAll(() => {
  process.env.LOG_LEVEL = 'error';
  const server = new Server(
    { name: 'codegen-injection-test', version: '0.0.0' },
    { capabilities: { resources: {}, tools: {} } },
  );
  setupRequestHandlers(server, createToolDefinitions());
  const handlers = (server as unknown as { _requestHandlers: Map<string, ToolHandler> })._requestHandlers;
  const handler = handlers.get('tools/call');
  if (!handler) {
    throw new Error('tools/call handler was not registered');
  }
  callTool = (name, args) => handler({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  }, {});
});

function markerStatement(sentinel: string): string {
  return `process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(sentinel)}, 'x')`;
}

async function readSpec(outputDir: string): Promise<string | null> {
  const names = (await fs.promises.readdir(outputDir)).filter((name) => name.endsWith('.spec.ts'));
  if (names.length === 0) {
    return null;
  }
  if (names.length !== 1) {
    throw new Error(`expected one generated spec, found ${names.join(', ')}`);
  }
  return fs.promises.readFile(path.join(outputDir, names[0]), 'utf8');
}

function loadSuite(outputDir: string): Promise<{ code: number; output: string }> {
  const configPath = path.join(outputDir, 'playwright.config.cjs');
  const config = `module.exports = { testDir: ${JSON.stringify(outputDir)}, respectGitIgnore: false };\n`;
  fs.writeFileSync(configPath, config);
  const cli = path.resolve('node_modules/@playwright/test/cli.js');
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: path.resolve('node_modules') };
    // Playwright refuses to load a spec when it sees Jest's worker id.
    delete env.JEST_WORKER_ID;
    const child = spawn(process.execPath, [cli, 'test', '--config', configPath, '--list'], {
      cwd: process.cwd(),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (chunk) => chunks.push(chunk));
    child.stderr?.on('data', (chunk) => chunks.push(chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, output: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

async function withOutputDir<T>(fn: (outputDir: string, sentinel: string) => Promise<T>): Promise<T> {
  const outputDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'codegen-injection-'));
  const sentinel = path.join(outputDir, 'sentinel');
  try {
    return await fn(outputDir, sentinel);
  } finally {
    await fs.promises.rm(outputDir, { recursive: true, force: true });
  }
}

async function startSession(outputDir: string, testNamePrefix: string): Promise<string> {
  const started = await callTool('start_codegen_session', {
    options: {
      outputPath: outputDir,
      testNamePrefix,
      includeComments: true,
    },
  });
  if (started.isError) {
    throw new Error(started.content?.[0]?.text || 'start_codegen_session failed');
  }
  const body = JSON.parse(started.content?.[0]?.text || '{}') as { sessionId?: string };
  if (!body.sessionId) {
    throw new Error(`start_codegen_session did not return a session id: ${started.content?.[0]?.text}`);
  }
  return body.sessionId;
}

async function endSession(sessionId: string): Promise<void> {
  await callTool('end_codegen_session', { sessionId });
  await callTool('clear_codegen_session', { sessionId });
}

describe('codegen treats recorded values as data', () => {
  test('a benign session still writes a loadable spec', async () => {
    await withOutputDir(async (outputDir) => {
      const sessionId = await startSession(outputDir, 'MCP');
      await callTool('playwright_navigate', { url: 'https://example.com', waitUntil: 'load' });
      await callTool('playwright_fill', { selector: '#name', value: 'hello' });
      await callTool('playwright_click', { selector: '#go' });
      await callTool('playwright_hover', { selector: '#go' });
      await callTool('playwright_select', { selector: '#pet', value: 'dog' });
      await callTool('playwright_screenshot', { name: 'home' });
      await callTool('playwright_expect_response', { id: '_ok$', url: 'https://example.com/api' });
      await callTool('playwright_assert_response', { id: '_ok$', value: 'ok' });
      await callTool('playwright_custom_user_agent', { userAgent: 'Mozilla/5.0' });
      await endSession(sessionId);

      const source = await readSpec(outputDir);
      expect(source).not.toBeNull();
      expect(source).toContain(jsString('https://example.com'));
      expect(source).toContain(jsString('load'));
      expect(source).toContain(jsString('#name'));
      expect(source).toContain(jsString('hello'));
      expect(source).toContain(jsString('#go'));
      expect(source).toContain(jsString('#pet'));
      expect(source).toContain(jsString('dog'));
      expect(source).toContain(jsString('home.png'));
      expect(source).toContain(jsString('https://example.com/api'));
      expect(source).toContain(jsString('ok'));
      expect(source).toContain(jsString('Mozilla/5.0'));
      expect(source).toContain('const _ok$Response');
      expect(SAFE_IDENTIFIER.test('_ok$')).toBe(true);
      const loaded = await loadSuite(outputDir);
      if (loaded.code !== 0) {
        throw new Error(`benign spec did not load:\n${loaded.output}\n${source}`);
      }
    });
  });

  const stringCases: Array<{
    title: string;
    build: (sentinel: string) => { tool: string; args: Record<string, unknown>; tainted: string[] };
    expectEscaped?: (source: string, tainted: string[]) => void;
  }> = [
    {
      title: 'playwright_navigate url',
      build: (sentinel) => {
        const url = `'); }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { await page.goto('`;
        return { tool: 'playwright_navigate', args: { url }, tainted: [url] };
      },
    },
    {
      title: 'playwright_navigate waitUntil',
      build: (sentinel) => {
        const waitUntil = `load' }); }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { await page.goto('https://example.com', { waitUntil: 'load`;
        return {
          tool: 'playwright_navigate',
          args: { url: 'https://example.com', waitUntil },
          tainted: [waitUntil],
        };
      },
    },
    {
      title: 'playwright_fill selector',
      build: (sentinel) => {
        const selector = `S', 'ok'); }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { await page.fill('S`;
        return { tool: 'playwright_fill', args: { selector, value: 'ok' }, tainted: [selector] };
      },
    },
    {
      title: 'playwright_fill value',
      build: (sentinel) => {
        const value = `V'); }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { await page.fill('#n', 'V`;
        return { tool: 'playwright_fill', args: { selector: '#n', value }, tainted: [value] };
      },
    },
    {
      title: 'playwright_fill value with a backslash before a quote',
      build: (sentinel) => {
        const value = `a\\'); }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { await page.fill('#n', 'a`;
        return { tool: 'playwright_fill', args: { selector: '#n', value }, tainted: [value] };
      },
    },
    {
      title: 'playwright_fill value with newline and carriage return',
      build: (sentinel) => {
        const value = `'); }); ${markerStatement(sentinel)};\r\ntest('z', async ({ page, context }) => { await page.fill('#n', '`;
        return { tool: 'playwright_fill', args: { selector: '#n', value }, tainted: [value] };
      },
    },
    {
      title: 'playwright_click selector',
      build: (sentinel) => {
        const selector = `'); }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { await page.click('`;
        return { tool: 'playwright_click', args: { selector }, tainted: [selector] };
      },
    },
    {
      title: 'playwright_hover selector',
      build: (sentinel) => {
        const selector = `'); }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { await page.hover('`;
        return { tool: 'playwright_hover', args: { selector }, tainted: [selector] };
      },
    },
    {
      title: 'playwright_select selector',
      build: (sentinel) => {
        const selector = `S', 'dog'); }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { await page.selectOption('S`;
        return { tool: 'playwright_select', args: { selector, value: 'dog' }, tainted: [selector] };
      },
    },
    {
      title: 'playwright_select value',
      build: (sentinel) => {
        const value = `dog'); }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { await page.selectOption('#pet', 'dog`;
        return { tool: 'playwright_select', args: { selector: '#pet', value }, tainted: [value] };
      },
    },
    {
      title: 'playwright_screenshot name',
      build: (sentinel) => {
        const name = `N' }); }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { await page.screenshot({ path: 'N`;
        return { tool: 'playwright_screenshot', args: { name }, tainted: [name] };
      },
      expectEscaped: (source, tainted) => {
        const name = tainted[0];
        expect(source.includes(jsString(name)) || source.includes(jsString(`${name}.png`))).toBe(true);
      },
    },
    {
      title: 'playwright_screenshot path',
      build: (sentinel) => {
        const shotPath = `'); } }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { await page.screenshot({ path: 'home.png', { path: '`;
        return { tool: 'playwright_screenshot', args: { name: 'home', path: shotPath }, tainted: [shotPath] };
      },
    },
    {
      title: 'playwright_custom_user_agent userAgent',
      build: (sentinel) => {
        const userAgent = `'); }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { await context.setUserAgent('`;
        return { tool: 'playwright_custom_user_agent', args: { userAgent }, tainted: [userAgent] };
      },
    },
    {
      title: 'playwright_expect_response url',
      build: (sentinel) => {
        const url = `'); }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { const loginResponse = page.waitForResponse('`;
        return { tool: 'playwright_expect_response', args: { id: 'login', url }, tainted: [url] };
      },
    },
    {
      title: 'playwright_assert_response value',
      build: (sentinel) => {
        const value = `'); }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { const responseText = await loginResponse.text(); expect(responseText).toContain('`;
        return { tool: 'playwright_assert_response', args: { id: 'login', value }, tainted: [value] };
      },
    },
  ];

  test.each(stringCases)('$title is embedded as a JavaScript string and does not run', async ({ build, expectEscaped }) => {
    await withOutputDir(async (outputDir, sentinel) => {
      const sessionId = await startSession(outputDir, 'MCP');
      const { tool, args, tainted } = build(sentinel);
      await callTool(tool, args);
      await endSession(sessionId);

      const source = await readSpec(outputDir);
      expect(source).not.toBeNull();
      const loaded = await loadSuite(outputDir);
      if (fs.existsSync(sentinel)) {
        throw new Error(`injected code ran while loading the generated spec:\n${loaded.output}\n${source}`);
      }
      if (expectEscaped) {
        expectEscaped(source as string, tainted);
      } else {
        for (const value of tainted) {
          expect(source).toContain(jsString(value));
        }
      }
    });
  });

  test('testNamePrefix that is not a safe identifier is rejected before a spec is written', async () => {
    await withOutputDir(async (outputDir, sentinel) => {
      const prefix = `T', ${markerStatement(sentinel)}, '`;
      expect(SAFE_IDENTIFIER.test(prefix)).toBe(false);
      const started = await callTool('start_codegen_session', {
        options: { outputPath: outputDir, testNamePrefix: prefix, includeComments: true },
      });
      if (!started.isError) {
        const body = JSON.parse(started.content?.[0]?.text || '{}') as { sessionId?: string };
        if (body.sessionId) {
          await endSession(body.sessionId);
        }
      }
      const source = await readSpec(outputDir);
      if (source) {
        await loadSuite(outputDir);
      }
      expect({
        executed: fs.existsSync(sentinel),
        wroteSpec: source !== null,
      }).toEqual({ executed: false, wroteSpec: false });
    });
  });

  test('playwright_expect_response rejects an id that is not a safe identifier before writing a spec', async () => {
    await withOutputDir(async (outputDir, sentinel) => {
      const id = `x = 0; }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { const y`;
      expect(SAFE_IDENTIFIER.test(id)).toBe(false);
      const sessionId = await startSession(outputDir, 'MCP');
      await callTool('playwright_expect_response', { id, url: 'https://example.com/api' });
      await endSession(sessionId);
      const source = await readSpec(outputDir);
      if (source) {
        await loadSuite(outputDir);
      }
      expect({
        executed: fs.existsSync(sentinel),
        wroteSpec: source !== null,
      }).toEqual({ executed: false, wroteSpec: false });
    });
  });

  test('playwright_assert_response rejects an id that is not a safe identifier before writing a spec', async () => {
    await withOutputDir(async (outputDir, sentinel) => {
      const id = `null); }); ${markerStatement(sentinel)}; test('z', async ({ page, context }) => { expect(null`;
      expect(SAFE_IDENTIFIER.test(id)).toBe(false);
      const sessionId = await startSession(outputDir, 'MCP');
      await callTool('playwright_assert_response', { id });
      await endSession(sessionId);
      const source = await readSpec(outputDir);
      if (source) {
        await loadSuite(outputDir);
      }
      expect({
        executed: fs.existsSync(sentinel),
        wroteSpec: source !== null,
      }).toEqual({ executed: false, wroteSpec: false });
    });
  });

  const unsafeIds = ["resp');", 'resp-id', '9resp', 'ok name', 'ok\nid'];

  test.each(unsafeIds)('playwright_expect_response rejects unsafe id %p before writing a spec', async (id) => {
    expect(SAFE_IDENTIFIER.test(id)).toBe(false);
    await withOutputDir(async (outputDir) => {
      const sessionId = await startSession(outputDir, 'MCP');
      await callTool('playwright_expect_response', { id, url: 'https://example.com/api' });
      await endSession(sessionId);
      expect(await readSpec(outputDir)).toBeNull();
    });
  });

  test.each(unsafeIds)('playwright_assert_response rejects unsafe id %p before writing a spec', async (id) => {
    expect(SAFE_IDENTIFIER.test(id)).toBe(false);
    await withOutputDir(async (outputDir) => {
      const sessionId = await startSession(outputDir, 'MCP');
      await callTool('playwright_assert_response', { id });
      await endSession(sessionId);
      expect(await readSpec(outputDir)).toBeNull();
    });
  });
});
