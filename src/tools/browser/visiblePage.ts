import { resetBrowserState } from "../../toolHandler.js";
import { ToolContext, ToolResponse, createErrorResponse, createSuccessResponse } from "../common/types.js";
import { BrowserToolBase } from "./base.js";

export const DEFAULT_MAX_LENGTH = 20000;
export const MAX_LENGTH_CEILING = 1_000_000;

/**
 * Normalizes a caller-supplied maxLength to an integer in [1, MAX_LENGTH_CEILING].
 * The browser never sends back more than this many characters (plus one, to
 * detect truncation), so page size does not determine server memory use.
 */
export function resolveMaxLength(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_LENGTH;
  const n = Math.floor(value);
  if (n < 1) return 1;
  return n > MAX_LENGTH_CEILING ? MAX_LENGTH_CEILING : n;
}

/**
 * Tool for getting the visible text content of the current page
 */
export class VisibleTextTool extends BrowserToolBase {
  /**
   * Execute the visible text page tool
   */
  async execute(args: any, context: ToolContext): Promise<ToolResponse> {
    // Check if browser is available
    if (!context.browser || !context.browser.isConnected()) {
      // If browser is not connected, we need to reset the state to force recreation
      resetBrowserState();
      return createErrorResponse(
        "Browser is not connected. The connection has been reset - please retry your navigation."
      );
    }

    // Check if page is available and not closed
    if (!context.page || context.page.isClosed()) {
      return createErrorResponse(
        "Page is not available or has been closed. Please retry your navigation."
      );
    }
    return this.safeExecute(context, async (page) => {
      try {
        const maxLength = resolveMaxLength(args.maxLength);
        const visibleText = await page!.evaluate((limit: number) => {
          // Collect at most limit + 2 untrimmed characters: the final trim drops
          // only the trailing newline, leaving limit + 1 when more text exists.
          const stopAt = limit + 2;
          const walker = document.createTreeWalker(
            document.body,
            NodeFilter.SHOW_TEXT,
            {
              acceptNode: (node) => {
                const style = window.getComputedStyle(node.parentElement!);
                return (style.display !== "none" && style.visibility !== "hidden")
                  ? NodeFilter.FILTER_ACCEPT
                  : NodeFilter.FILTER_REJECT;
              },
            }
          );
          let text = "";
          let node;
          while (text.length < stopAt && (node = walker.nextNode())) {
            const trimmedText = node.textContent?.trim();
            if (trimmedText) {
              text += String(trimmedText).slice(0, stopAt - text.length) + "\n";
            }
          }
          const result = String(text.trim()).slice(0, limit + 1);
          // Page scripts can replace String.prototype methods; the length of a
          // primitive string cannot be faked.
          if (typeof result !== "string" || result.length > limit + 1) return null;
          return result;
        }, maxLength);
        if (typeof visibleText !== 'string' || visibleText.length > maxLength + 1) {
          return createErrorResponse('Failed to get visible text content: page returned an unexpected result');
        }
        let output = visibleText;
        if (output.length > maxLength) {
          output = output.slice(0, maxLength) + '\n[Output truncated due to size limits]';
        }
        return createSuccessResponse(`Visible text content:\n${output}`);
      } catch (error) {
        return createErrorResponse(`Failed to get visible text content: ${(error as Error).message}`);
      }
    });
  }
}

/**
 * Tool for getting the visible HTML content of the current page
 */
export class VisibleHtmlTool extends BrowserToolBase {
  /**
   * Execute the visible HTML page tool
   */
  async execute(args: any, context: ToolContext): Promise<ToolResponse> {
    // Check if browser is available
    if (!context.browser || !context.browser.isConnected()) {
      // If browser is not connected, we need to reset the state to force recreation
      resetBrowserState();
      return createErrorResponse(
        "Browser is not connected. The connection has been reset - please retry your navigation."
      );
    }

    // Check if page is available and not closed
    if (!context.page || context.page.isClosed()) {
      return createErrorResponse(
        "Page is not available or has been closed. Please retry your navigation."
      );
    }
    return this.safeExecute(context, async (page) => {
      try {
        const { selector, removeComments, removeStyles, removeMeta, minify, cleanHtml } = args;
        // Default removeScripts to true unless explicitly set to false
        const removeScripts = args.removeScripts === false ? false : true;
        const maxLength = resolveMaxLength(args.maxLength);

        let element = null;
        if (selector) {
          element = await page.$(selector);
          if (!element) {
            return createErrorResponse(`Element with selector "${selector}" not found`);
          }
        }

        // Determine if we need to apply filters
        const shouldRemoveScripts = removeScripts || cleanHtml;
        const shouldRemoveComments = removeComments || cleanHtml;
        const shouldRemoveStyles = removeStyles || cleanHtml;
        const shouldRemoveMeta = removeMeta || cleanHtml;

        // Serialize, filter and cut the HTML inside the browser so that only
        // the capped excerpt is sent to this process.
        const htmlContent = await page.evaluate(
          ({ element, limit, removeScripts, removeComments, removeStyles, removeMeta, minify }) => {
            let html: string;
            if (element) {
              html = (element as Element).outerHTML;
            } else {
              html = document.doctype ? new XMLSerializer().serializeToString(document.doctype) : '';
              if (document.documentElement) html += document.documentElement.outerHTML;
            }

            if (removeScripts || removeComments || removeStyles || removeMeta || minify) {
              // Create a DOM parser to work with the HTML
              const parser = new DOMParser();
              const doc = parser.parseFromString(html, 'text/html');

              // Remove script tags if requested
              if (removeScripts) {
                const scripts = doc.querySelectorAll('script');
                scripts.forEach(script => script.remove());
              }

              // Remove style tags if requested
              if (removeStyles) {
                const styles = doc.querySelectorAll('style');
                styles.forEach(style => style.remove());
              }

              // Remove meta tags if requested
              if (removeMeta) {
                const metaTags = doc.querySelectorAll('meta');
                metaTags.forEach(meta => meta.remove());
              }

              // Remove HTML comments if requested
              if (removeComments) {
                const removeCommentNodes = (node: Node) => {
                  const childNodes = node.childNodes;
                  for (let i = childNodes.length - 1; i >= 0; i--) {
                    const child = childNodes[i];
                    if (child.nodeType === 8) { // 8 is for comment nodes
                      node.removeChild(child);
                    } else if (child.nodeType === 1) { // 1 is for element nodes
                      removeCommentNodes(child);
                    }
                  }
                };
                removeCommentNodes(doc.documentElement);
              }

              // Get the processed HTML
              html = doc.documentElement.outerHTML;

              // Minify if requested
              if (minify) {
                // Simple minification: remove extra whitespace
                html = html.replace(/>\s+</g, '><').trim();
              }
            }

            const result = String(html).slice(0, limit + 1);
            // Page scripts can replace String.prototype methods; the length of a
            // primitive string cannot be faked.
            if (typeof result !== 'string' || result.length > limit + 1) return null;
            return result;
          },
          {
            element,
            limit: maxLength,
            removeScripts: shouldRemoveScripts,
            removeComments: shouldRemoveComments,
            removeStyles: shouldRemoveStyles,
            removeMeta: shouldRemoveMeta,
            minify
          }
        );

        if (typeof htmlContent !== 'string' || htmlContent.length > maxLength + 1) {
          return createErrorResponse('Failed to get visible HTML content: page returned an unexpected result');
        }
        let output = htmlContent;
        if (output.length > maxLength) {
          output = output.slice(0, maxLength) + '\n<!-- Output truncated due to size limits -->';
        }
        return createSuccessResponse(`HTML content:\n${output}`);
      } catch (error) {
        return createErrorResponse(`Failed to get visible HTML content: ${(error as Error).message}`);
      }
    });
  }
}
