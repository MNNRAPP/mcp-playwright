import { spawn, type ChildProcess, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const execFileAsync = promisify(execFile);

const repoRoot = process.cwd();
const childPath = path.join(repoRoot, 'src/__tests__/tools/browser/visiblePageMemory.child.mjs');

// Larger than the child heap below, so copying the document into Node aborts
// the process. A capture that stops at the tool's output cap fits easily.
const PAYLOAD_CHARS = 40_000_000;
const HEAP_MB = 48;
const EXTREME_MAX_LENGTH = Number.MAX_SAFE_INTEGER;

interface CaptureReport {
  code: number | null;
  signal: NodeJS.Signals | null;
  parsed: {
    mode: string;
    isError: boolean;
    responseLen: number;
    hasMarker: boolean;
    hasPrefix: boolean;
  } | null;
  stderr: string;
}

function runCapture(mode: string, chars: number, maxLength?: number): Promise<CaptureReport> {
  const args = [
    `--max-old-space-size=${HEAP_MB}`,
    childPath,
    mode,
    String(chars),
  ];
  if (maxLength !== undefined) args.push(String(maxLength));

  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(process.execPath, args, {
      cwd: repoRoot,
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 60_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 8_000) stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 4_000) stderr = stderr.slice(-4_000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const line = stdout.trim().split('\n').filter(Boolean).pop();
      let parsed: CaptureReport['parsed'] = null;
      if (line) {
        try {
          parsed = JSON.parse(line);
        } catch {
          parsed = null;
        }
      }
      resolve({ code, signal, parsed, stderr });
    });
  });
}

function expectProcessFinished(report: CaptureReport) {
  if (report.code !== 0 || report.signal) {
    throw new Error(
      `page capture process did not finish (code=${report.code}, signal=${report.signal}). ` +
        `Retaining the document exhausts the ${HEAP_MB}MB heap. ${report.stderr.slice(-400)}`
    );
  }
  if (!report.parsed) {
    throw new Error(`page capture process produced no result. ${report.stderr.slice(-400)}`);
  }
}

function expectBoundedRead(
  report: CaptureReport,
  options: { requireMarker?: boolean; requirePrefix?: boolean }
) {
  expectProcessFinished(report);
  const parsed = report.parsed!;
  expect(parsed.responseLen).toBeLessThan(PAYLOAD_CHARS / 20);
  expect(parsed.isError).toBe(false);
  if (options.requireMarker) expect(parsed.hasMarker).toBe(true);
  if (options.requirePrefix) expect(parsed.hasPrefix).toBe(true);
}

describe('visible page capture memory bound', () => {
  beforeAll(async () => {
    await execFileAsync('npx', ['tsc', '--pretty', 'false'], {
      cwd: repoRoot,
      timeout: 60_000,
    });
  }, 90_000);

  test('a small page is readable under the same heap limit', async () => {
    const report = await runCapture('text', 100);
    expect(report.code).toBe(0);
    expect(report.parsed?.isError).toBe(false);
    expect(report.parsed?.hasMarker).toBe(true);
    expect(report.parsed?.hasPrefix).toBe(true);
  }, 60_000);

  test('visible text does not exhaust memory on an off-screen text node', async () => {
    const report = await runCapture('text', PAYLOAD_CHARS);
    expectBoundedRead(report, { requireMarker: true, requirePrefix: true });
  }, 60_000);

  test('visible text rejects or clamps a maxLength above the output ceiling', async () => {
    const report = await runCapture('text', PAYLOAD_CHARS, EXTREME_MAX_LENGTH);
    expectProcessFinished(report);
    expect(report.parsed!.responseLen).toBeLessThan(PAYLOAD_CHARS / 20);
  }, 60_000);

  test('visible HTML does not load the whole document before limiting it', async () => {
    const report = await runCapture('html', PAYLOAD_CHARS);
    expectBoundedRead(report, { requireMarker: true });
  }, 60_000);

  test('visible HTML without script filtering does not load the whole document', async () => {
    const report = await runCapture('html-raw', PAYLOAD_CHARS);
    expectBoundedRead(report, { requireMarker: true });
  }, 60_000);

  test('visible HTML for a selector does not load that element whole', async () => {
    const report = await runCapture('html-selector', PAYLOAD_CHARS);
    expectBoundedRead(report, { requirePrefix: true });
  }, 60_000);

  test('visible HTML rejects or clamps a maxLength above the output ceiling', async () => {
    const report = await runCapture('html', PAYLOAD_CHARS, EXTREME_MAX_LENGTH);
    expectProcessFinished(report);
    expect(report.parsed!.responseLen).toBeLessThan(PAYLOAD_CHARS / 20);
  }, 60_000);
});
