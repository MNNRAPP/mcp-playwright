import { BrowserToolBase } from './base.js';
import { ToolContext, ToolResponse, createSuccessResponse } from '../common/types.js';

export const MAX_STORED_MESSAGES = 100;
export const MAX_MESSAGE_CHARS = 4096;
export const MAX_PAGE_BYTES = 64 * MAX_MESSAGE_CHARS;

const DEFAULT_SOURCE = {};

/**
 * Tool for retrieving and filtering console logs from the browser
 */
export class ConsoleLogsTool extends BrowserToolBase {
  private consoleLogs: string[] = [];
  // Page-controlled text is untrusted: once a page spends its budget, every
  // later message from it is ignored until the log is cleared.
  private acceptedBytes = new WeakMap<object, number>();

  /**
   * Register a console message
   * @param type The type of console message
   * @param text The text content of the message
   * @param source The page that emitted the message
   */
  registerConsoleMessage(type: string, text: string, source: object = DEFAULT_SOURCE): void {
    const accepted = this.acceptedBytes.get(source) ?? 0;
    if (accepted >= MAX_PAGE_BYTES) {
      return;
    }

    const logEntry = `[${type}] ${String(text)}`.slice(0, MAX_MESSAGE_CHARS);
    if (accepted + logEntry.length > MAX_PAGE_BYTES) {
      this.acceptedBytes.set(source, MAX_PAGE_BYTES);
      return;
    }
    this.acceptedBytes.set(source, accepted + logEntry.length);

    this.consoleLogs.push(logEntry);
    if (this.consoleLogs.length > MAX_STORED_MESSAGES) {
      this.consoleLogs.splice(0, this.consoleLogs.length - MAX_STORED_MESSAGES);
    }
  }

  /**
   * Execute the console logs tool
   */
  async execute(args: any, context: ToolContext): Promise<ToolResponse> {
    // No need to use safeExecute here as we don't need to interact with the page
    // We're just filtering and returning logs that are already stored
    
    let logs = [...this.consoleLogs];
    
    // Filter by type if specified
    if (args.type && args.type !== 'all') {
      logs = logs.filter(log => log.startsWith(`[${args.type}]`));
    }
    
    // Filter by search text if specified
    if (args.search) {
      logs = logs.filter(log => log.includes(args.search));
    }
    
    // Limit the number of logs if specified
    if (args.limit && args.limit > 0) {
      logs = logs.slice(-args.limit);
    }
    
    // Clear logs if requested
    if (args.clear) {
      this.clearConsoleLogs();
    }
    
    // Format the response
    if (logs.length === 0) {
      return createSuccessResponse("No console logs matching the criteria");
    } else {
      return createSuccessResponse([
        `Retrieved ${logs.length} console log(s):`,
        ...logs
      ]);
    }
  }

  /**
   * Get all console logs
   */
  getConsoleLogs(): string[] {
    return this.consoleLogs;
  }

  /**
   * Clear all console logs
   */
  clearConsoleLogs(): void {
    this.consoleLogs = [];
    this.acceptedBytes = new WeakMap();
  }
} 