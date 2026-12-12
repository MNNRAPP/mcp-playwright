import type { Browser, Page } from 'playwright';
import { chromium, firefox, webkit, request } from 'playwright';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { BROWSER_TOOLS, API_TOOLS } from './tools.js';
import type { ToolContext } from './tools/common/types.js';
import { ActionRecorder } from './tools/codegen/recorder.js';
import { spawn } from 'child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { 
  startCodegenSession,
  endCodegenSession,
  getCodegenSession,
  clearCodegenSession
} from './tools/codegen/index.js';
import { 
  ScreenshotTool,
  NavigationTool,
  CloseBrowserTool,
  ConsoleLogsTool,
  ExpectResponseTool,
  AssertResponseTool,
  CustomUserAgentTool,
  ResizeTool
} from './tools/browser/index.js';
import {
  ClickTool,
  IframeClickTool,
  FillTool,
  SelectTool,
  HoverTool,
  EvaluateTool,
  IframeFillTool,
  UploadFileTool
} from './tools/browser/interaction.js';
import { 
  VisibleTextTool, 
  VisibleHtmlTool 
} from './tools/browser/visiblePage.js';
import {
  GetRequestTool,
  PostRequestTool,
  PutRequestTool,
  PatchRequestTool,
  DeleteRequestTool
} from './tools/api/requests.js';
import { GoBackTool, GoForwardTool } from './tools/browser/navigation.js';
import { DragTool, PressKeyTool } from './tools/browser/interaction.js';
import { SaveAsPdfTool } from './tools/browser/output.js';
import { ClickAndSwitchTabTool } from './tools/browser/interaction.js';

type BrowserType = 'chromium' | 'firefox' | 'webkit';

function createTools(server: any) {
  return {
    screenshotTool: new ScreenshotTool(server),
    navigationTool: new NavigationTool(server),
    closeBrowserTool: new CloseBrowserTool(server),
    consoleLogsTool: new ConsoleLogsTool(server),
    clickTool: new ClickTool(server),
    iframeClickTool: new IframeClickTool(server),
    iframeFillTool: new IframeFillTool(server),
    fillTool: new FillTool(server),
    selectTool: new SelectTool(server),
    hoverTool: new HoverTool(server),
    uploadFileTool: new UploadFileTool(server),
    evaluateTool: new EvaluateTool(server),
    expectResponseTool: new ExpectResponseTool(server),
    assertResponseTool: new AssertResponseTool(server),
    customUserAgentTool: new CustomUserAgentTool(server),
    visibleTextTool: new VisibleTextTool(server),
    visibleHtmlTool: new VisibleHtmlTool(server),
    resizeTool: new ResizeTool(server),
    getRequestTool: new GetRequestTool(server),
    postRequestTool: new PostRequestTool(server),
    putRequestTool: new PutRequestTool(server),
    patchRequestTool: new PatchRequestTool(server),
    deleteRequestTool: new DeleteRequestTool(server),
    goBackTool: new GoBackTool(server),
    goForwardTool: new GoForwardTool(server),
    dragTool: new DragTool(server),
    pressKeyTool: new PressKeyTool(server),
    saveAsPdfTool: new SaveAsPdfTool(server),
    clickAndSwitchTabTool: new ClickAndSwitchTabTool(server),
  };
}

/**
 * Browser, page and tool state owned by one MCP server instance.
 * In HTTP mode every client session has its own server, so no session can
 * reach another session's browser, page, console logs or screenshots.
 */
interface SessionState {
  browser?: Browser;
  page?: Page;
  currentBrowserType: BrowserType;
  tools?: ReturnType<typeof createTools>;
}

const sessionStates = new WeakMap<object, SessionState>();
const sessionScope = new AsyncLocalStorage<SessionState>();
let defaultState: SessionState | undefined;

function newSessionState(): SessionState {
  return { currentBrowserType: 'chromium' };
}

function stateForServer(server: any): SessionState {
  if (server === null || (typeof server !== 'object' && typeof server !== 'function')) {
    return defaultState ??= newSessionState();
  }
  let state = sessionStates.get(server);
  if (!state) {
    state = defaultState ? newSessionState() : (defaultState = newSessionState());
    sessionStates.set(server, state);
  }
  return state;
}

function currentState(): SessionState {
  return sessionScope.getStore() ?? (defaultState ??= newSessionState());
}

function resetState(state: SessionState) {
  state.browser = undefined;
  state.page = undefined;
  state.currentBrowserType = 'chromium';
}

/**
 * Resets browser and page variables
 * Used when browser is closed
 */
export function resetBrowserState() {
  resetState(currentState());
}
/**
 * Sets the provided page as the current session's page
 * @param newPage The Page object to set as the session page
 */
export function setGlobalPage(newPage: Page): void {
  const state = currentState();
  state.page = newPage;
  state.page.bringToFront();// Bring the new tab to the front
}

/**
 * Closes the browser owned by a server's session and forgets its state
 */
export async function disposeSession(server: any): Promise<void> {
  const state = sessionStates.get(server);
  if (!state) return;
  sessionStates.delete(server);
  const browser = state.browser;
  resetState(state);
  state.tools = undefined;
  if (browser) {
    await browser.close().catch(() => {});
  }
}

interface BrowserSettings {
  viewport?: {
    width?: number;
    height?: number;
  };
  userAgent?: string;
  headless?: boolean;
  browserType?: 'chromium' | 'firefox' | 'webkit';
}

async function registerConsoleMessage(page, state: SessionState = currentState()) {
  page.on("console", (msg) => {
    const consoleLogsTool = state.tools?.consoleLogsTool;
    if (consoleLogsTool) {
      const type = msg.type();
      const text = msg.text();

      // "Unhandled Rejection In Promise" we injected
      if (text.startsWith("[Playwright]")) {
        const payload = text.replace("[Playwright]", "");
        consoleLogsTool.registerConsoleMessage("exception", payload);
      } else {
        consoleLogsTool.registerConsoleMessage(type, text);
      }
    }
  });

  // Uncaught exception
  page.on("pageerror", (error) => {
    const consoleLogsTool = state.tools?.consoleLogsTool;
    if (consoleLogsTool) {
      const message = error.message;
      const stack = error.stack || "";
      consoleLogsTool.registerConsoleMessage("exception", `${message}\n${stack}`);
    }
  });

  // Unhandled rejection in promise
  await page.addInitScript(() => {
    window.addEventListener("unhandledrejection", (event) => {
      const reason = event.reason;
      const message = typeof reason === "object" && reason !== null
          ? reason.message || JSON.stringify(reason)
          : String(reason);

      const stack = reason?.stack || "";
      // Use console.error get "Unhandled Rejection In Promise"
      console.error(`[Playwright][Unhandled Rejection In Promise] ${message}\n${stack}`);
    });
  });
}

/**
 * Attempts to install browsers automatically
 */
async function installBrowsers(browserType: string = 'chromium'): Promise<{ success: boolean; message: string }> {
  return new Promise((resolve) => {
    console.error(`[Playwright MCP] Attempting to install ${browserType} browser...`);
    
    const installProcess = spawn('npx', ['playwright', 'install', browserType], {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let output = '';
    let errorOutput = '';

    installProcess.stdout?.on('data', (data) => {
      output += data.toString();
    });

    installProcess.stderr?.on('data', (data) => {
      errorOutput += data.toString();
    });

    installProcess.on('close', (code) => {
      if (code === 0) {
        console.error(`[Playwright MCP] Successfully installed ${browserType} browser`);
        resolve({
          success: true,
          message: `Successfully installed ${browserType} browser. Please try your request again.`
        });
      } else {
        console.error(`[Playwright MCP] Failed to install browser: ${errorOutput}`);
        resolve({
          success: false,
          message: `Failed to automatically install ${browserType} browser. Please run: npx playwright install ${browserType}`
        });
      }
    });

    installProcess.on('error', (error) => {
      console.error(`[Playwright MCP] Error during browser installation: ${error.message}`);
      resolve({
        success: false,
        message: `Error during installation: ${error.message}. Please run: npx playwright install ${browserType}`
      });
    });

    // Timeout after 2 minutes
    setTimeout(() => {
      installProcess.kill();
      resolve({
        success: false,
        message: `Browser installation timed out. Please run manually: npx playwright install ${browserType}`
      });
    }, 120000);
  });
}

/**
 * Ensures a browser is launched and returns the page
 */
export async function ensureBrowser(browserSettings?: BrowserSettings) {
  const state = currentState();
  try {
    // Check if browser exists but is disconnected
    if (state.browser && !state.browser.isConnected()) {
      try {
        await state.browser.close().catch(() => {});
      } catch (e) {
        // Ignore errors when closing disconnected browser
      }
      // Reset browser and page references
      resetState(state);
    }

    // Launch new browser if needed
    if (!state.browser) {
      const { viewport, userAgent, headless = false, browserType = 'chromium' } = browserSettings ?? {};
      
      // If browser type is changing, force a new browser instance
      if (state.browser && state.currentBrowserType !== browserType) {
        try {
          await state.browser.close().catch(() => {});
        } catch (e) {
          // Ignore errors
        }
        resetState(state);
      }

      // Use the appropriate browser engine
      let browserInstance;
      switch (browserType) {
        case 'firefox':
          browserInstance = firefox;
          break;
        case 'webkit':
          browserInstance = webkit;
          break;
        case 'chromium':
        default:
          browserInstance = chromium;
          break;
      }
      
      const executablePath = process.env.CHROME_EXECUTABLE_PATH;

      try {
        state.browser = await browserInstance.launch({
          headless,
          executablePath: executablePath
        });
        
        state.currentBrowserType = browserType;
      } catch (launchError: any) {
        // Check if error is due to missing browser executable
        if (launchError.message?.includes("Executable doesn't exist") || 
            launchError.message?.includes("Failed to launch") ||
            launchError.message?.includes("browserType.launch")) {
          
          console.error(`[Playwright MCP] Browser not found, attempting auto-installation...`);
          const installResult = await installBrowsers(browserType);
          
          if (installResult.success) {
            // Try launching again after installation
            state.browser = await browserInstance.launch({
              headless,
              executablePath: executablePath
            });
            state.currentBrowserType = browserType;
          } else {
            throw new Error(installResult.message);
          }
        } else {
          throw launchError;
        }
      }

      // Add cleanup logic when browser is disconnected
      const launched = state.browser;
      launched.on('disconnected', () => {
        if (state.browser === launched) {
          state.browser = undefined;
          state.page = undefined;
        }
      });

      const context = await state.browser.newContext({
        ...userAgent && { userAgent },
        viewport: {
          width: viewport?.width ?? 1280,
          height: viewport?.height ?? 720,
        },
        deviceScaleFactor: 1,
      });

      state.page = await context.newPage();

      // Register console message handler
      await registerConsoleMessage(state.page, state);
    }
    
    // Verify page is still valid
    if (!state.page || state.page.isClosed()) {
      // Create a new page if the current one is invalid
      const context = state.browser.contexts()[0] || await state.browser.newContext();
      state.page = await context.newPage();

      // Re-register console message handler
      await registerConsoleMessage(state.page, state);
    }

    return state.page!;
  } catch (error) {
    // If something went wrong, clean up completely and retry once
    try {
      if (state.browser) {
        await state.browser.close().catch(() => {});
      }
    } catch (e) {
      // Ignore errors during cleanup
    }
    
    resetState(state);
    
    // Check if error is due to missing browser, if so attempt install
    const errorMessage = (error as Error).message;
    if (errorMessage?.includes("Executable doesn't exist") || 
        errorMessage?.includes("Failed to launch") ||
        errorMessage?.includes("browserType.launch")) {
      
      const { browserType = 'chromium' } = browserSettings ?? {};
      console.error(`[Playwright MCP] Browser not found in retry, attempting auto-installation...`);
      const installResult = await installBrowsers(browserType);
      
      if (!installResult.success) {
        throw new Error(installResult.message);
      }
      // If installation successful, continue to retry
    }
    
    // Try one more time from scratch
    const { viewport, userAgent, headless = false, browserType = 'chromium' } = browserSettings ?? {};
    
    // Use the appropriate browser engine
    let browserInstance;
    switch (browserType) {
      case 'firefox':
        browserInstance = firefox;
        break;
      case 'webkit':
        browserInstance = webkit;
        break;
      case 'chromium':
      default:
        browserInstance = chromium;
        break;
    }
    
    state.browser = await browserInstance.launch({ headless });
    state.currentBrowserType = browserType;

    const launched = state.browser;
    launched.on('disconnected', () => {
      if (state.browser === launched) {
        state.browser = undefined;
        state.page = undefined;
      }
    });

    const context = await state.browser.newContext({
      ...userAgent && { userAgent },
      viewport: {
        width: viewport?.width ?? 1280,
        height: viewport?.height ?? 720,
      },
      deviceScaleFactor: 1,
    });

    state.page = await context.newPage();
    
    await registerConsoleMessage(state.page, state);
    
    return state.page!;
  }
}

/**
 * Creates a new API request context
 */
async function ensureApiContext(url: string) {
  return await request.newContext({
    baseURL: url,
  });
}

/**
 * Initialize the session's tool instances
 */
function initializeTools(state: SessionState, server: any) {
  if (!state.tools) state.tools = createTools(server);
  return state.tools;
}

/**
 * Main handler for tool calls
 */
export async function handleToolCall(
  name: string,
  args: any,
  server: any
): Promise<CallToolResult> {
  const state = stateForServer(server);
  return sessionScope.run(state, () => handleSessionToolCall(state, name, args, server));
}

async function handleSessionToolCall(
  state: SessionState,
  name: string,
  args: any,
  server: any
): Promise<CallToolResult> {
  const tools = initializeTools(state, server);

  try {
    // Handle codegen tools
    switch (name) {
      case 'start_codegen_session':
        return await handleCodegenResult(startCodegenSession.handler(args));
      case 'end_codegen_session':
        return await handleCodegenResult(endCodegenSession.handler(args));
      case 'get_codegen_session':
        return await handleCodegenResult(getCodegenSession.handler(args));
      case 'clear_codegen_session':
        return await handleCodegenResult(clearCodegenSession.handler(args));
    }

    // Record tool action if there's an active session
    const recorder = ActionRecorder.getInstance();
    const activeSession = recorder.getActiveSession();
    if (activeSession && name !== 'playwright_close') {
      recorder.recordAction(name, args);
    }

    // Special case for browser close to ensure it always works
    if (name === "playwright_close") {
      if (state.browser) {
        try {
          if (state.browser.isConnected()) {
            await state.browser.close().catch(e => console.error("Error closing browser:", e));
          }
        } catch (error) {
          console.error("Error during state.browser close in handler:", error);
        } finally {
          resetState(state);
        }
        return {
          content: [{
            type: "text",
            text: "Browser closed successfully",
          }],
          isError: false,
        };
      }
      return {
        content: [{
          type: "text",
          text: "No state.browser instance to close",
        }],
        isError: false,
      };
    }

    // Check if we have a disconnected browser that needs cleanup
    if (state.browser && !state.browser.isConnected() && BROWSER_TOOLS.includes(name)) {
      try {
        await state.browser.close().catch(() => {}); // Ignore errors
      } catch (e) {
        // Ignore any errors during cleanup
      }
      resetState(state);
    }

  // Prepare context based on tool requirements
  const context: ToolContext = {
    server
  };
  
  // Set up browser if needed
  if (BROWSER_TOOLS.includes(name)) {
    const browserSettings = {
      viewport: {
        width: args.width,
        height: args.height
      },
      userAgent: name === "playwright_custom_user_agent" ? args.userAgent : undefined,
      headless: args.headless,
      browserType: args.browserType || 'chromium'
    };
    
    try {
      context.page = await ensureBrowser(browserSettings);
      context.browser = state.browser;
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Failed to initialize browser: ${(error as Error).message}. Please try again.`,
        }],
        isError: true,
      };
    }
  }

    // Set up API context if needed
    if (API_TOOLS.includes(name)) {
      try {
        context.apiContext = await ensureApiContext(args.url);
      } catch (error) {
        return {
          content: [{
            type: "text",
            text: `Failed to initialize API context: ${(error as Error).message}`,
          }],
          isError: true,
        };
      }
    }

    // Route to appropriate tool
    switch (name) {
      // Browser tools
      case "playwright_navigate":
        return await tools.navigationTool.execute(args, context);
        
      case "playwright_screenshot":
        return await tools.screenshotTool.execute(args, context);
        
      case "playwright_resize":
        return await tools.resizeTool.execute(args, context);

      case "playwright_close":
        return await tools.closeBrowserTool.execute(args, context);
        
      case "playwright_console_logs":
        return await tools.consoleLogsTool.execute(args, context);
        
      case "playwright_click":
        return await tools.clickTool.execute(args, context);
        
      case "playwright_iframe_click":
        return await tools.iframeClickTool.execute(args, context);

      case "playwright_iframe_fill":
        return await tools.iframeFillTool.execute(args, context);
        
      case "playwright_fill":
        return await tools.fillTool.execute(args, context);
        
      case "playwright_select":
        return await tools.selectTool.execute(args, context);
        
      case "playwright_hover":
        return await tools.hoverTool.execute(args, context);

      case "playwright_upload_file":
        return await tools.uploadFileTool.execute(args, context);
        
      case "playwright_evaluate":
        return await tools.evaluateTool.execute(args, context);

      case "playwright_expect_response":
        return await tools.expectResponseTool.execute(args, context);

      case "playwright_assert_response":
        return await tools.assertResponseTool.execute(args, context);

      case "playwright_custom_user_agent":
        return await tools.customUserAgentTool.execute(args, context);
        
      case "playwright_get_visible_text":
        return await tools.visibleTextTool.execute(args, context);
      
      case "playwright_get_visible_html":
        return await tools.visibleHtmlTool.execute(args, context);
        
      // API tools
      case "playwright_get":
        return await tools.getRequestTool.execute(args, context);
        
      case "playwright_post":
        return await tools.postRequestTool.execute(args, context);
        
      case "playwright_put":
        return await tools.putRequestTool.execute(args, context);
        
      case "playwright_patch":
        return await tools.patchRequestTool.execute(args, context);
        
      case "playwright_delete":
        return await tools.deleteRequestTool.execute(args, context);
      
      // New tools
      case "playwright_go_back":
        return await tools.goBackTool.execute(args, context);
      case "playwright_go_forward":
        return await tools.goForwardTool.execute(args, context);
      case "playwright_drag":
        return await tools.dragTool.execute(args, context);
      case "playwright_press_key":
        return await tools.pressKeyTool.execute(args, context);
      case "playwright_save_as_pdf":
        return await tools.saveAsPdfTool.execute(args, context);
      case "playwright_click_and_switch_tab":
        return await tools.clickAndSwitchTabTool.execute(args, context);
      
      default:
        return {
          content: [{
            type: "text",
            text: `Unknown tool: ${name}`,
          }],
          isError: true,
        };
    }
  } catch (error) {
    // Handle browser-specific errors at the top level
    if (BROWSER_TOOLS.includes(name)) {
      const errorMessage = (error as Error).message;
      if (
        errorMessage.includes("Target page, context or state.browser has been closed") || 
        errorMessage.includes("Browser has been disconnected") ||
        errorMessage.includes("Target closed") ||
        errorMessage.includes("Protocol error") ||
        errorMessage.includes("Connection closed")
      ) {
        // Reset browser state if it's a connection issue
        resetState(state);
        return {
          content: [{
            type: "text",
            text: `Browser connection error: ${errorMessage}. Browser state has been reset, please try again.`,
          }],
          isError: true,
        };
      }
    }

    return {
      content: [{
        type: "text",
        text: error instanceof Error ? error.message : String(error),
      }],
      isError: true,
    };
  }
}

/**
 * Helper function to handle codegen tool results
 */
async function handleCodegenResult(resultPromise: Promise<any>): Promise<CallToolResult> {
  try {
    const result = await resultPromise;
    return {
      content: [{
        type: "text",
        text: JSON.stringify(result),
      }],
      isError: false,
    };
  } catch (error) {
    return {
      content: [{
        type: "text",
        text: error instanceof Error ? error.message : String(error),
      }],
      isError: true,
    };
  }
}

/**
 * Get console logs
 */
export function getConsoleLogs(server?: any): string[] {
  const state = server === undefined ? currentState() : stateForServer(server);
  return state.tools?.consoleLogsTool.getConsoleLogs() ?? [];
}

/**
 * Get screenshots
 */
export function getScreenshots(server?: any): Map<string, string> {
  const state = server === undefined ? currentState() : stateForServer(server);
  return state.tools?.screenshotTool.getScreenshots() ?? new Map();
}

export { registerConsoleMessage };
