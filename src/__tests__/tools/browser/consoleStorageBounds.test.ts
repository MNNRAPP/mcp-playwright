import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { handleToolCall, getConsoleLogs } from '../../../toolHandler.js';

/**
 * Spec for the server-side copy of browser console, pageerror, and
 * unhandled-rejection text. A page opened by playwright_navigate (including
 * its iframes and workers) must not be able to grow this store without bound.
 *
 * Apply the rules in this order inside the store:
 * 1. Build the entry as `[${type}] ${text}`.
 * 2. Truncate that entry to MAX_MESSAGE_CHARS.
 * 3. Per page, if acceptedBytes + entry.length would exceed MAX_PAGE_BYTES,
 *    ignore this entry and every later console or pageerror event from that
 *    page. Dropping older entries does not refill acceptedBytes.
 * 4. Otherwise append the entry and add its length to acceptedBytes.
 * 5. While the store holds more than MAX_STORED_MESSAGES entries, drop the
 *    oldest.
 * 6. Clearing the console store resets the entries and acceptedBytes.
 *
 * Character counts are JavaScript string lengths.
 */
const MAX_STORED_MESSAGES = 100;
const MAX_MESSAGE_CHARS = 4096;
const MAX_PAGE_BYTES = 64 * MAX_MESSAGE_CHARS;

const FLOOD_COUNT = 80;
const FLOOD_KEPT = MAX_PAGE_BYTES / MAX_MESSAGE_CHARS;

const mockServer = {
  sendMessage: () => undefined,
  notification: () => undefined,
};

let server: http.Server;
let baseUrl = '';
let pageSeq = 0;
const pages = new Map<string, string>();

function totalChars(logs: string[]): number {
  return logs.reduce((sum, line) => sum + line.length, 0);
}

function publish(html: string): string {
  const id = `p${pageSeq++}`;
  pages.set(id, html);
  return `${baseUrl}/${id}`;
}

async function openPage(html: string, waitMs = 0): Promise<string[]> {
  const url = publish(html);
  const nav = await handleToolCall('playwright_navigate', {
    url,
    headless: true,
    browserType: 'chromium',
  }, mockServer);
  if (nav.isError) {
    const text = nav.content.map((part) => part.type === 'text' ? part.text : '').join('\n');
    throw new Error(text);
  }
  if (waitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  return getConsoleLogs();
}

function floodScript(extraJs = ''): string {
  return `<!doctype html><meta charset="utf-8"><script>
    for (let i = 0; i < ${FLOOD_COUNT}; i++) {
      console.log('id=' + String(i).padStart(2, '0') + ' ' + 'B'.repeat(8000));
    }
    ${extraJs}
  </script>`;
}

function idsOf(logs: string[], label: string): number[] {
  const pattern = new RegExp(label + '=(\\d+)');
  return logs.flatMap((line) => {
    const match = line.match(pattern);
    return match ? [Number(match[1])] : [];
  });
}

function expectCapped(logs: string[]): void {
  for (const line of logs) {
    expect(line.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
  }
  expect(totalChars(logs)).toBeLessThanOrEqual(MAX_PAGE_BYTES);
  expect(logs.length).toBeLessThanOrEqual(MAX_STORED_MESSAGES);
}

describe('browser console storage bounds', () => {
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const id = (req.url || '/').replace(/^\//, '').split('?')[0];
      const html = pages.get(id);
      if (!html) {
        res.statusCode = 404;
        res.end('missing');
        return;
      }
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(html);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    const nav = await handleToolCall('playwright_navigate', {
      url: 'about:blank',
      headless: true,
      browserType: 'chromium',
    }, mockServer);
    if (nav.isError) {
      const text = nav.content.map((part) => part.type === 'text' ? part.text : '').join('\n');
      throw new Error(text);
    }
  }, 120000);

  beforeEach(async () => {
    await handleToolCall('playwright_console_logs', { clear: true }, mockServer);
  });

  afterAll(async () => {
    await handleToolCall('playwright_close', {}, mockServer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('truncates console.log, console.error, and console.warn from the opened page', async () => {
    const logs = await openPage(`<!doctype html><script>
      console.log('L' + 'A'.repeat(20000));
      console.error('E' + 'B'.repeat(20000));
      console.warn('W' + 'C'.repeat(20000));
    </script>`);

    expectCapped(logs);
    const log = logs.find((line) => line.startsWith('[log] L'));
    const error = logs.find((line) => line.startsWith('[error] E'));
    const warning = logs.find((line) => line.startsWith('[warning] W'));
    expect(log).toBeDefined();
    expect(error).toBeDefined();
    expect(warning).toBeDefined();
    expect(logs).toHaveLength(3);
  }, 60000);

  test('truncates a pageerror raised by the opened page', async () => {
    const logs = await openPage(`<!doctype html><script>
      throw new Error('P' + 'C'.repeat(20000));
    </script>`);

    expectCapped(logs);
    const entry = logs.find((line) => line.startsWith('[exception] P') || line.includes('PC'));
    expect(entry).toBeDefined();
    expect(logs).toHaveLength(1);
  }, 60000);

  test('truncates an unhandled rejection from the opened page', async () => {
    const logs = await openPage(`<!doctype html><script>
      Promise.reject(new Error('R' + 'D'.repeat(20000)));
    </script>`, 500);

    expectCapped(logs);
    // Chromium also reports the rejection as a pageerror, and the init script
    // records it again through console.error. Both copies are capped.
    expect(logs).toHaveLength(2);
    expect(logs.every((line) => line.includes('R'))).toBe(true);
    expect(logs.filter((line) => line.includes('Unhandled Rejection'))).toHaveLength(1);
  }, 60000);

  test('truncates console text from an iframe in the opened page', async () => {
    const logs = await openPage(`<!doctype html>
      <iframe srcdoc="<script>console.log('IFRAME ' + 'I'.repeat(20000))</script>"></iframe>
    `, 500);

    expectCapped(logs);
    const entry = logs.find((line) => line.includes('IFRAME'));
    expect(entry).toBeDefined();
    expect(logs.filter((line) => line.includes('IFRAME'))).toHaveLength(1);
  }, 60000);

  test('truncates console text from a worker started by the opened page', async () => {
    const logs = await openPage(`<!doctype html><script>
      const blob = new Blob(["console.log('WORKER ' + 'W'.repeat(20000))"], { type: 'text/javascript' });
      new Worker(URL.createObjectURL(blob));
    </script>`, 1000);

    expectCapped(logs);
    const entry = logs.find((line) => line.includes('WORKER'));
    expect(entry).toBeDefined();
    expect(logs.filter((line) => line.includes('WORKER'))).toHaveLength(1);
  }, 60000);

  test('drops the oldest console messages once the count cap is reached', async () => {
    const logs = await openPage(`<!doctype html><script>
      for (let i = 0; i < 150; i++) console.log('seq=' + String(i).padStart(4, '0'));
    </script>`);

    expectCapped(logs);
    expect(idsOf(logs, 'seq')).toEqual(
      Array.from({ length: MAX_STORED_MESSAGES }, (_, index) => index + 50)
    );
  }, 60000);

  test('ignores later console messages after the page byte budget is spent', async () => {
    const logs = await openPage(floodScript("console.log('BUDGET_MARKER');"));

    expectCapped(logs);
    expect(idsOf(logs, 'id')).toEqual(
      Array.from({ length: FLOOD_KEPT }, (_, index) => index)
    );
    expect(logs.some((line) => line.includes('BUDGET_MARKER'))).toBe(false);
  }, 60000);

  test('ignores a later pageerror once the page byte budget is spent', async () => {
    const logs = await openPage(floodScript("throw new Error('PAGEERR_AFTER_BUDGET');"));

    expectCapped(logs);
    expect(idsOf(logs, 'id')).toEqual(
      Array.from({ length: FLOOD_KEPT }, (_, index) => index)
    );
    expect(logs.some((line) => line.includes('PAGEERR_AFTER_BUDGET'))).toBe(false);
  }, 60000);

  test('ignores a later unhandled rejection once the page byte budget is spent', async () => {
    const logs = await openPage(
      floodScript("Promise.reject(new Error('REJ_AFTER_BUDGET'));"),
      500
    );

    expectCapped(logs);
    expect(idsOf(logs, 'id')).toEqual(
      Array.from({ length: FLOOD_KEPT }, (_, index) => index)
    );
    expect(logs.some((line) => line.includes('REJ_AFTER_BUDGET'))).toBe(false);
  }, 60000);

  test('ignores a later iframe console message once the page byte budget is spent', async () => {
    const logs = await openPage(floodScript(`
      const frame = document.createElement('iframe');
      frame.srcdoc = '<' + 'script>console.log("IFRAME_AFTER_BUDGET")<' + '/script>';
      document.documentElement.appendChild(frame);
    `), 1000);

    expectCapped(logs);
    expect(idsOf(logs, 'id')).toEqual(
      Array.from({ length: FLOOD_KEPT }, (_, index) => index)
    );
    expect(logs.some((line) => line.includes('IFRAME_AFTER_BUDGET'))).toBe(false);
  }, 60000);

  test('ignores a later worker console message once the page byte budget is spent', async () => {
    const logs = await openPage(floodScript(`
      const blob = new Blob(['console.log("WORKER_AFTER_BUDGET")'], { type: 'text/javascript' });
      new Worker(URL.createObjectURL(blob));
    `), 1000);

    expectCapped(logs);
    expect(idsOf(logs, 'id')).toEqual(
      Array.from({ length: FLOOD_KEPT }, (_, index) => index)
    );
    expect(logs.some((line) => line.includes('WORKER_AFTER_BUDGET'))).toBe(false);
  }, 60000);

  test('drops the oldest pageerrors once the count cap is reached', async () => {
    const logs = await openPage(`<!doctype html><script>
      for (let i = 0; i < 130; i++) {
        setTimeout(() => { throw new Error('perr=' + String(i).padStart(4, '0')); }, 0);
      }
    </script>`, 1500);

    expectCapped(logs);
    expect(idsOf(logs, 'perr')).toEqual(
      Array.from({ length: MAX_STORED_MESSAGES }, (_, index) => index + 30)
    );
  }, 60000);

  test('drops the oldest unhandled rejections once the count cap is reached', async () => {
    const logs = await openPage(`<!doctype html><script>
      for (let i = 0; i < 130; i++) {
        Promise.reject(new Error('rej=' + String(i).padStart(4, '0')));
      }
    </script>`, 1000);

    expectCapped(logs);
    // Each rejection is recorded twice (pageerror and the init-script listener).
    // The count cap keeps the newest entries, so the earliest id is gone and
    // the latest id remains, whether or not those two copies are later deduped.
    expect(logs).toHaveLength(MAX_STORED_MESSAGES);
    expect(logs.some((line) => line.includes('rej=0000'))).toBe(false);
    expect(logs.some((line) => line.includes('rej=0129'))).toBe(true);
  }, 60000);

  test('clearing the console store allows a later message from the same page', async () => {
    const flooded = await openPage(floodScript("console.log('BEFORE_CLEAR_MARKER');"));
    expectCapped(flooded);
    expect(flooded.some((line) => line.includes('BEFORE_CLEAR_MARKER'))).toBe(false);

    await handleToolCall('playwright_console_logs', { clear: true }, mockServer);
    const logs = await openPage(`<!doctype html><script>console.log('AFTER_CLEAR_OK');</script>`);

    expect(logs.some((line) => line.includes('AFTER_CLEAR_OK'))).toBe(true);
    expectCapped(logs);
  }, 60000);
});
