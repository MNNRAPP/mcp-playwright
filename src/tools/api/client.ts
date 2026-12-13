/**
 * Minimal HTTP client used by the API tools.
 *
 * Playwright's APIRequestContext buffers the entire response body in memory
 * before a request resolves and offers no size limit, so a remote host could
 * make this process allocate as much memory as it chooses to send. This client
 * streams the body instead and stops reading (and closes the connection) once
 * MAX_RESPONSE_BODY_BYTES have been received.
 */

/** Hard cap on decoded response body bytes kept from any API tool request. */
export const MAX_RESPONSE_BODY_BYTES = 64 * 1024;

const DEFAULT_TIMEOUT_MS = 30000;

export interface ApiRequestOptions {
  headers?: Record<string, string>;
  data?: unknown;
}

export interface ApiResponse {
  status(): number;
  statusText(): string;
  /** Body decoded as UTF-8, cut off at MAX_RESPONSE_BODY_BYTES. */
  text(): Promise<string>;
  /** True when the body was longer than MAX_RESPONSE_BODY_BYTES. */
  truncated?(): boolean;
}

export interface ApiClient {
  get(url: string, options?: ApiRequestOptions): Promise<ApiResponse>;
  post(url: string, options?: ApiRequestOptions): Promise<ApiResponse>;
  put(url: string, options?: ApiRequestOptions): Promise<ApiResponse>;
  patch(url: string, options?: ApiRequestOptions): Promise<ApiResponse>;
  delete(url: string, options?: ApiRequestOptions): Promise<ApiResponse>;
}

function hasJsonContentType(headers: Record<string, string>): boolean {
  return Object.entries(headers).some(
    ([name, value]) => name.toLowerCase() === 'content-type' && value.toLowerCase().includes('application/json')
  );
}

function isJsonParsable(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

// Mirrors how Playwright's APIRequestContext serializes `data`.
function serializeBody(data: unknown, headers: Record<string, string>): string | undefined {
  if (data === undefined) return undefined;
  if (typeof data === 'string') {
    if (hasJsonContentType(headers) && !isJsonParsable(data)) return JSON.stringify(data);
    return data;
  }
  if (typeof data === 'object' || typeof data === 'number' || typeof data === 'boolean') {
    if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
    return JSON.stringify(data);
  }
  throw new Error(`Unexpected 'data' type`);
}

async function readBoundedBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number
): Promise<{ text: string; truncated: boolean }> {
  if (!body) return { text: '', truncated: false };

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let received = 0;
  let text = '';
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - received;
      if (value.byteLength > remaining) {
        text += decoder.decode(value.subarray(0, remaining), { stream: true });
        received = maxBytes;
        truncated = true;
        break;
      }
      received += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    if (truncated) {
      await reader.cancel().catch(() => {});
    } else {
      reader.releaseLock();
    }
  }

  text += decoder.decode();
  return { text, truncated };
}

function describeFetchError(error: unknown): Error {
  if (!(error instanceof Error)) return new Error(String(error));
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error && cause.message && !error.message.includes(cause.message)) {
    return new Error(`${error.message}: ${cause.message}`);
  }
  return error;
}

export async function sendBoundedRequest(
  method: string,
  url: string,
  options: ApiRequestOptions = {},
  maxBytes: number = MAX_RESPONSE_BODY_BYTES
): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const body = serializeBody(options.data, headers);

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`Request timed out after ${DEFAULT_TIMEOUT_MS}ms`)),
    DEFAULT_TIMEOUT_MS
  );

  try {
    let response: Response;
    try {
      response = await fetch(url, { method, headers, body, signal: controller.signal });
    } catch (error) {
      throw describeFetchError(error);
    }

    let bodyResult: { text: string; truncated: boolean } | undefined;
    let bodyError: unknown;
    try {
      bodyResult = await readBoundedBody(response.body, maxBytes);
    } catch (error) {
      bodyError = error;
    }
    if (bodyResult?.truncated) controller.abort();

    const { status, statusText } = response;
    return {
      status: () => status,
      statusText: () => statusText,
      text: () => (bodyResult ? Promise.resolve(bodyResult.text) : Promise.reject(bodyError)),
      truncated: () => bodyResult?.truncated ?? false,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createApiClient(): ApiClient {
  return {
    get: (url, options) => sendBoundedRequest('GET', url, options),
    post: (url, options) => sendBoundedRequest('POST', url, options),
    put: (url, options) => sendBoundedRequest('PUT', url, options),
    patch: (url, options) => sendBoundedRequest('PATCH', url, options),
    delete: (url, options) => sendBoundedRequest('DELETE', url, options),
  };
}
