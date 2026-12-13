import { VisibleTextTool, VisibleHtmlTool } from '../../../tools/browser/visiblePage.js';
import { ToolContext } from '../../../tools/common/types.js';
import { Page, Browser, ElementHandle } from 'playwright';
import { jest } from '@jest/globals';

// Mock the Page object
const mockEvaluate = jest.fn() as jest.MockedFunction<(pageFunction: Function | string, arg?: any) => Promise<any>>;
const mockContent = jest.fn();
const mockIsClosed = jest.fn().mockReturnValue(false);
const mock$ = jest.fn() as jest.MockedFunction<(selector: string) => Promise<ElementHandle | null>>;

const mockPage = {
  evaluate: mockEvaluate,
  content: mockContent,
  isClosed: mockIsClosed,
  $: mock$
} as unknown as Page;

// Mock the browser
const mockIsConnected = jest.fn().mockReturnValue(true);
const mockBrowser = {
  isConnected: mockIsConnected
} as unknown as Browser;

// Mock the server
const mockServer = {
  sendMessage: jest.fn()
};

// Mock context
const mockContext = {
  page: mockPage,
  browser: mockBrowser,
  server: mockServer
} as ToolContext;

describe('VisibleTextTool', () => {
  let visibleTextTool: VisibleTextTool;

  beforeEach(() => {
    jest.clearAllMocks();
    visibleTextTool = new VisibleTextTool(mockServer);
    // Reset mocks
    mockIsConnected.mockReturnValue(true);
    mockIsClosed.mockReturnValue(false);
    mockEvaluate.mockImplementation(() => Promise.resolve('Sample visible text content'));
  });

  test('should retrieve visible text content', async () => {
    const args = {};

    const result = await visibleTextTool.execute(args, mockContext);

    expect(mockEvaluate).toHaveBeenCalled();
    expect(result.isError).toBe(false);
    expect(result.content[0].type).toBe('text');
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toContain('Visible text content');
      expect(result.content[0].text).toContain('Sample visible text content');
    }
  });

  test('should handle missing page', async () => {
    const args = {};

    // Context with browser but without page
    const contextWithoutPage = {
      browser: mockBrowser,
      server: mockServer
    } as unknown as ToolContext;

    const result = await visibleTextTool.execute(args, contextWithoutPage);

    expect(mockEvaluate).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].type).toBe('text');
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toContain('Page is not available');
    }
  });
  
  test('should handle disconnected browser', async () => {
    const args = {};
    
    // Mock disconnected browser
    mockIsConnected.mockReturnValueOnce(false);
    
    const result = await visibleTextTool.execute(args, mockContext);
    
    expect(mockEvaluate).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].type).toBe('text');
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toContain('Browser is not connected');
    }
  });
  
  test('should handle closed page', async () => {
    const args = {};
    
    // Mock closed page
    mockIsClosed.mockReturnValueOnce(true);
    
    const result = await visibleTextTool.execute(args, mockContext);
    
    expect(mockEvaluate).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].type).toBe('text');
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toContain('Page is not available or has been closed');
    }
  });

  test('should handle evaluation errors', async () => {
    const args = {};

    // Mock evaluation error
    mockEvaluate.mockImplementationOnce(() => Promise.reject(new Error('Evaluation failed')));

    const result = await visibleTextTool.execute(args, mockContext);

    expect(mockEvaluate).toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].type).toBe('text');
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toContain('Failed to get visible text content');
      expect(result.content[0].text).toContain('Evaluation failed');
    }
  });

  test('should pass the default limit to the page and clamp large maxLength values', async () => {
    await visibleTextTool.execute({}, mockContext);
    expect(mockEvaluate.mock.calls[0][1]).toBe(20000);

    await visibleTextTool.execute({ maxLength: Number.MAX_SAFE_INTEGER }, mockContext);
    expect(mockEvaluate.mock.calls[1][1]).toBe(1_000_000);

    await visibleTextTool.execute({ maxLength: '5' }, mockContext);
    expect(mockEvaluate.mock.calls[2][1]).toBe(20000);
  });

  test('should truncate text longer than maxLength', async () => {
    mockEvaluate.mockImplementationOnce(() => Promise.resolve('abcdef'));
    const result = await visibleTextTool.execute({ maxLength: 5 }, mockContext);
    expect(result.isError).toBe(false);
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toBe('Visible text content:\nabcde\n[Output truncated due to size limits]');
    }
  });

  test('should reject a page result larger than the requested limit', async () => {
    mockEvaluate.mockImplementationOnce(() => Promise.resolve('x'.repeat(100)));
    const result = await visibleTextTool.execute({ maxLength: 10 }, mockContext);
    expect(result.isError).toBe(true);
  });
});

describe('VisibleHtmlTool', () => {
  let visibleHtmlTool: VisibleHtmlTool;
  const defaultParams = {
    element: null,
    limit: 20000,
    removeScripts: true,
    removeComments: undefined,
    removeStyles: undefined,
    removeMeta: undefined,
    minify: undefined
  };

  beforeEach(() => {
    jest.clearAllMocks();
    visibleHtmlTool = new VisibleHtmlTool(mockServer);
    // Reset mocks
    mockIsConnected.mockReturnValue(true);
    mockIsClosed.mockReturnValue(false);
    mockEvaluate.mockImplementation(() => Promise.resolve('<html><body>Sample HTML content</body></html>'));
  });

  test('should retrieve HTML content without loading the whole page into the server', async () => {
    const args = { removeScripts: false };

    const result = await visibleHtmlTool.execute(args, mockContext);

    expect(mockContent).not.toHaveBeenCalled();
    expect(mockEvaluate).toHaveBeenCalledTimes(1);
    expect(mockEvaluate.mock.calls[0][1]).toEqual({ ...defaultParams, removeScripts: undefined });
    expect(result.isError).toBe(false);
    expect(result.content[0].type).toBe('text');
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toContain('HTML content');
      expect(result.content[0].text).toContain('<html><body>Sample HTML content</body></html>');
    }
  });

  test('should supply the correct filters', async () => {
    const args = {
      removeScripts: true,
      removeComments: true,
      removeStyles: true,
      removeMeta: true,
      minify: true,
      cleanHtml: true
    };

    mockEvaluate.mockImplementationOnce((callback, params) => {
      expect(params).toEqual({
        element: null,
        limit: 20000,
        removeScripts: true,
        removeComments: true,
        removeStyles: true,
        removeMeta: true,
        minify: true
      });
      return Promise.resolve('<html><body>Processed HTML content</body></html>');
    });

    const result = await visibleHtmlTool.execute(args, mockContext);

    expect(mockEvaluate).toHaveBeenCalled();
    expect(result.isError).toBe(false);
    expect(result.content[0].type).toBe('text');
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toContain('HTML content');
      expect(result.content[0].text).toContain('Processed HTML content');
    }
  });

  test('should handle individual filter combinations', async () => {
    const args = {
      removeScripts: true,
      minify: true
    };

    mockEvaluate.mockImplementationOnce((callback, params: any) => {
      expect(params).toEqual({ ...defaultParams, minify: true });
      return Promise.resolve('<html><body>Filtered content</body></html>');
    });

    const result = await visibleHtmlTool.execute(args, mockContext);
    expect(result.isError).toBe(false);
    expect(result.content[0].type).toBe('text');
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toContain('Filtered content');
    }
  });

  test('should handle selector parameter', async () => {
    const args = {
      selector: '#main-content',
      removeScripts: true
    };

    const mockElement = {
      outerHTML: '<div id="main-content">Selected content</div>'
    } as unknown as ElementHandle<Element>;
    mock$.mockResolvedValueOnce(mockElement);

    mockEvaluate.mockImplementationOnce((_: any, params: any) => {
      expect(params).toEqual({ ...defaultParams, element: mockElement });
      return Promise.resolve('<div>Processed selected content</div>');
    });

    const result = await visibleHtmlTool.execute(args, mockContext);
    expect(mock$).toHaveBeenCalledWith('#main-content');
    expect(result.isError).toBe(false);
    expect(result.content[0].type).toBe('text');
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toContain('Processed selected content');
    }
  });

  test('should report a missing selector', async () => {
    mock$.mockResolvedValueOnce(null);
    const result = await visibleHtmlTool.execute({ selector: '#missing' }, mockContext);
    expect(mockEvaluate).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
  });

  test('should handle empty HTML content', async () => {
    const args = {
      removeScripts: true
    };

    mockEvaluate.mockImplementationOnce(() => Promise.resolve(''));

    const result = await visibleHtmlTool.execute(args, mockContext);
    expect(result.isError).toBe(false);
    expect(result.content[0].type).toBe('text');
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toContain('HTML content');
    }
  });

  test('should handle cleanHtml flag setting all filters', async () => {
    const args = {
      cleanHtml: true
    };

    mockEvaluate.mockImplementationOnce((callback, params) => {
      expect(params).toEqual({
        ...defaultParams,
        removeComments: true,
        removeStyles: true,
        removeMeta: true
      });
      return Promise.resolve('<html><body>Processed HTML content</body></html>');
    });

    const result = await visibleHtmlTool.execute(args, mockContext);
    expect(result.isError).toBe(false);
  });

  test('should clamp maxLength to the ceiling and truncate long output', async () => {
    await visibleHtmlTool.execute({ maxLength: Number.MAX_SAFE_INTEGER }, mockContext);
    expect((mockEvaluate.mock.calls[0][1] as any).limit).toBe(1_000_000);

    mockEvaluate.mockImplementationOnce(() => Promise.resolve('<p>ab'));
    const result = await visibleHtmlTool.execute({ maxLength: 4 }, mockContext);
    expect(result.isError).toBe(false);
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toBe('HTML content:\n<p>a\n<!-- Output truncated due to size limits -->');
    }
  });

  test('should reject a page result larger than the requested limit', async () => {
    mockEvaluate.mockImplementationOnce(() => Promise.resolve('x'.repeat(100)));
    const result = await visibleHtmlTool.execute({ maxLength: 10 }, mockContext);
    expect(result.isError).toBe(true);
  });

  test('should handle missing page', async () => {
    const args = {};

    // Context with browser but without page
    const contextWithoutPage = {
      browser: mockBrowser,
      server: mockServer
    } as unknown as ToolContext;

    const result = await visibleHtmlTool.execute(args, contextWithoutPage);

    expect(mockEvaluate).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].type).toBe('text');
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toContain('Page is not available');
    }
  });
  
  test('should handle disconnected browser', async () => {
    const args = {};
    
    // Mock disconnected browser
    mockIsConnected.mockReturnValueOnce(false);
    
    const result = await visibleHtmlTool.execute(args, mockContext);
    
    expect(mockEvaluate).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].type).toBe('text');
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toContain('Browser is not connected');
    }
  });
  
  test('should handle closed page', async () => {
    const args = {};
    
    // Mock closed page
    mockIsClosed.mockReturnValueOnce(true);
    
    const result = await visibleHtmlTool.execute(args, mockContext);
    
    expect(mockEvaluate).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].type).toBe('text');
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toContain('Page is not available or has been closed');
    }
  });

  test('should handle content retrieval errors', async () => {
    const args = {};

    mockEvaluate.mockImplementationOnce(() => Promise.reject(new Error('Content retrieval failed')));

    const result = await visibleHtmlTool.execute(args, mockContext);

    expect(mockEvaluate).toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].type).toBe('text');
    if (result.content[0].type === 'text') {
      expect(result.content[0].text).toContain('Failed to get visible HTML content');
      expect(result.content[0].text).toContain('Content retrieval failed');
    }
  });
});
