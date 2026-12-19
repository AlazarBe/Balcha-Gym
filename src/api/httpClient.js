import axios from 'axios';

export class ApiError extends Error {
  constructor(message, { status = null, code = null, requestId = null, details = undefined, retryAfter = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
    this.retryAfter = retryAfter;
  }
}

let inMemoryCsrfToken = null;
const sessionInvalidationListeners = new Set();

export function subscribeToSessionInvalidation(listener) {
  if (typeof listener !== 'function') return () => {};
  sessionInvalidationListeners.add(listener);
  return () => sessionInvalidationListeners.delete(listener);
}

function notifySessionInvalidation(error) {
  if (error?.status !== 401 || error?.code !== 'SESSION_INVALID') return;
  for (const listener of sessionInvalidationListeners) {
    listener(error);
  }
}

export function setCsrfToken(token) {
  inMemoryCsrfToken = typeof token === 'string' && token.length > 0 ? token : null;
}

export function getCsrfToken() {
  return inMemoryCsrfToken;
}

export function clearCsrfToken() {
  inMemoryCsrfToken = null;
}

export function normalizeApiError(error) {
  if (error instanceof ApiError) return error;

  if (
    error?.code === 'ECONNABORTED'
    || error?.code === 'ETIMEDOUT'
    || /timeout/i.test(error?.message || '')
  ) {
    return new ApiError(
      'The registration request timed out. The result is uncertain.',
      { code: 'REQUEST_TIMEOUT' },
    );
  }

  if (!error?.response) {
    return new ApiError(
      'Unable to reach the server. Check your network connection.',
      { code: 'NETWORK_ERROR' },
    );
  }

  const status = error.response.status;
  const payload = error.response.data;
  const backendError = payload?.error;
  const retryAfterHeader = error.response.headers?.['retry-after'];
  const retryAfter = Number.isSafeInteger(Number(retryAfterHeader))
    ? Number(retryAfterHeader)
    : null;

  return new ApiError(
    backendError?.message || 'The server could not complete the request.',
    {
      status,
      code: backendError?.code || `HTTP_${status}`,
      requestId: backendError?.requestId || error.response.headers?.['x-request-id'] || null,
      details: backendError?.details,
      retryAfter,
    },
  );
}

export function createHttpClient({
  baseURL = import.meta.env?.VITE_API_BASE_URL || 'http://127.0.0.1:5001/api',
  axiosFactory = axios,
} = {}) {
  const normalizedBaseURL = String(baseURL).replace(/\/+$/, '');
  const instance = axiosFactory.create({
    baseURL: normalizedBaseURL,
    withCredentials: true,
    headers: {
      Accept: 'application/json',
    },
  });

  async function request(method, path, options = {}) {
    const { data, headers = {}, requireCsrf = false, timeout } = options;
    const finalHeaders = { ...headers };

    if (requireCsrf) {
      if (!inMemoryCsrfToken) {
        throw new ApiError('A valid security token is required. Restore or log in to the session again.', {
          status: 403,
          code: 'CSRF_TOKEN_MISSING',
        });
      }
      finalHeaders['X-CSRF-Token'] = inMemoryCsrfToken;
    }

    try {
      const response = await instance.request({
        method,
        url: path,
        data,
        headers: finalHeaders,
        ...(Number.isSafeInteger(timeout) && timeout > 0 ? { timeout } : {}),
        validateStatus: () => true,
      });

      if (response.status >= 200 && response.status < 300) {
        if (response.status === 204) return null;
        if (response.data?.status === 'ok' && Object.hasOwn(response.data, 'data')) {
          return response.data.data;
        }
        return response.data;
      }

      const normalized = normalizeApiError({
        response,
      });
      notifySessionInvalidation(normalized);
      throw normalized;
    } catch (error) {
      throw normalizeApiError(error);
    }
  }

  return {
    baseURL: normalizedBaseURL,
    get: (path, options) => request('GET', path, options),
    post: (path, data, options) => request('POST', path, { ...options, data }),
    patch: (path, data, options) => request('PATCH', path, { ...options, data }),
    delete: (path, data, options) => request('DELETE', path, { ...options, data }),
  };
}

export const httpClient = createHttpClient();
