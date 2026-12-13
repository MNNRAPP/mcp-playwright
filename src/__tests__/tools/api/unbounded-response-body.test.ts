import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { handleToolCall } from '../../../toolHandler.js';

/**
 * Security property: an HTTP tool may be pointed at a host the caller does not
 * control. That host chooses the response size. The tool only needs a short
 * excerpt, so reading and retaining the rest must not grow process memory with
 * the attacker-chosen body, and the client must stop before the host has
 * delivered the whole body.
 */

const OFFERED_BYTES = 8 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;

const API_METHODS = [
  'playwright_get',
  'playwright_post',
  'playwright_put',
  'playwright_patch',
  'playwright_delete',
] as const;

type ApiMethod = (typeof API_METHODS)[number];

function toolArgs(method: ApiMethod, url: string): Record<string, unknown> {
  if (method === 'playwright_post' || method === 'playwright_put' || method === 'playwright_patch') {
    return { url, value: '{"ok":true}' };
  }
  return { url };
}

function retainedBytes(): number {
  const gc = (global as { gc?: () => void }).gc;
  if (typeof gc === 'function') gc();
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.arrayBuffers;
}

function resultText(result: { content?: Array<{ type?: string; text?: string }> }): string {
  return (result.content ?? [])
    .map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .join('\n');
}

describe('API tools bound untrusted response bodies', () => {
  let server: http.Server;
  let baseUrl: string;
  let bytesAccepted = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/small') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('hello-api');
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/plain' });
      let accepted = 0;
      let stopped = false;
      const stop = () => {
        stopped = true;
        bytesAccepted = accepted;
      };
      res.on('close', stop);
      res.on('error', stop);

      const writeMore = () => {
        if (stopped) return;
        while (accepted < OFFERED_BYTES) {
          const size = Math.min(CHUNK_BYTES, OFFERED_BYTES - accepted);
          const chunk = Buffer.alloc(size, 0x61);
          let ok = false;
          try {
            ok = res.write(chunk);
          } catch {
            stop();
            return;
          }
          accepted += size;
          bytesAccepted = accepted;
          if (!ok) {
            res.once('drain', writeMore);
            return;
          }
        }
        if (!stopped) {
          res.end();
          stop();
        }
      };

      writeMore();
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  test('a normal response is still returned to the caller', async () => {
    const result = await handleToolCall('playwright_get', { url: `${baseUrl}/small` }, {});
    expect(resultText(result)).toContain('hello-api');
  }, 30000);

  test.each(API_METHODS)(
    '%s does not buffer an oversized response body',
    async (method) => {
      bytesAccepted = 0;
      const before = retainedBytes();
      let peak = before;
      const sampler = setInterval(() => {
        const usage = process.memoryUsage();
        peak = Math.max(peak, usage.heapUsed + usage.arrayBuffers);
      }, 1);

      let result: { content?: Array<{ type?: string; text?: string }> };
      try {
        result = await handleToolCall(method, toolArgs(method, `${baseUrl}/large`), {});
      } finally {
        clearInterval(sampler);
      }

      const growth = Math.max(peak, retainedBytes()) - before;
      const returnedBytes = Buffer.byteLength(resultText(result!));

      // The caller is only supposed to see a short excerpt. The host must not
      // be able to force this process to hold the rest of the body, and the
      // download has to stop before that body has all been accepted.
      expect(returnedBytes).toBeLessThan(OFFERED_BYTES / 2);
      expect(growth).toBeLessThan(OFFERED_BYTES / 2);
      expect(bytesAccepted).toBeLessThan(OFFERED_BYTES);
    },
    30000
  );
});
