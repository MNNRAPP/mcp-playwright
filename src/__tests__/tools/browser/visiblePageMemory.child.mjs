/**
 * Drives the real visible-text and visible-HTML tools against a page whose
 * body is far larger than the tool's returned excerpt. The parent process
 * starts this file with a heap smaller than that page. Printing only a
 * short JSON summary keeps the parent from retaining the page.
 */
import { chromium } from 'playwright';
import { VisibleHtmlTool, VisibleTextTool } from '../../../../dist/tools/browser/visiblePage.js';

const mode = process.argv[2];
const chars = Number(process.argv[3]);
const maxLength = process.argv[4] === undefined ? undefined : Number(process.argv[4]);

const MARKER = 'VISIBLE-START';
const PREFIX = 'PAYLOAD-START';

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
await page.setContent(
  `<!DOCTYPE html><html><head><title>t</title></head><body><p id="visible">${MARKER}</p><div id="payload"></div></body></html>`
);
await page.evaluate(
  ({ count, prefix }) => {
    const el = document.getElementById('payload');
    el.style.cssText = 'position:absolute;left:-100000px;top:0;';
    el.textContent = prefix + 'Z'.repeat(count);
  },
  { count: chars, prefix: PREFIX }
);

const textTool = new VisibleTextTool({});
const htmlTool = new VisibleHtmlTool({});
const args = {};
if (maxLength !== undefined) args.maxLength = maxLength;

let result;
if (mode === 'text') {
  result = await textTool.execute(args, { page, browser, server: {} });
} else if (mode === 'html') {
  result = await htmlTool.execute(args, { page, browser, server: {} });
} else if (mode === 'html-raw') {
  result = await htmlTool.execute({ ...args, removeScripts: false }, { page, browser, server: {} });
} else if (mode === 'html-selector') {
  result = await htmlTool.execute({ ...args, selector: '#payload' }, { page, browser, server: {} });
} else {
  throw new Error(`Unknown mode ${mode}`);
}

const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
process.stdout.write(
  JSON.stringify({
    mode,
    isError: result.isError,
    responseLen: text.length,
    hasMarker: text.includes(MARKER),
    hasPrefix: text.includes(PREFIX),
  }) + '\n'
);
await browser.close();
