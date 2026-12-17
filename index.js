/**
 * SolveHub - Node client for the SolveHub CAPTCHA API.
 *
 * One REST endpoint for Cloudflare Turnstile / challenge page, DataDome, Akamai,
 * PerimeterX (HUMAN), Imperva, AWS WAF, Alibaba Cloud CAPTCHA 2.0, Arkose
 * FunCaptcha, hCaptcha, reCAPTCHA v2/v3 (and Enterprise), GeeTest v4 and more.
 *
 * Docs: https://www.tiam.codes
 * Licence: MIT
 *
 *   import { SolveHub } from 'solvehub-node';
 *   const client = new SolveHub(process.env.SOLVEHUB_KEY);
 *   const task = await client.solve('turnstile', { websiteURL, websiteKey });
 *   console.log(task.solution.value);
 *
 * Node 18+ only: it uses the built-in global fetch and node:crypto.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export const VERSION = '0.2.0';

const DEFAULT_BASE_URL = 'https://www.tiam.codes';
const DEFAULT_TIMEOUT = 30_000;
const DEFAULT_POLL_INTERVAL = 2500;

/**
 * Challenge types accepted by POST /v1/tasks (the keys of GET /v1/prices;
 * priced variants such as funcaptcha:wr are chosen with task.platform).
 */
export const TASK_TYPES = Object.freeze([
  'turnstile',
  'interstitial',
  'datadome',
  'akamai',
  'perimeterx',
  'imperva',
  'awswaf',
  'aliyun',
  'alix5sec',
  'funcaptcha',
  'funcaptcha_classification',
  'hcaptcha',
  'recaptcha_v2',
  'recaptcha_v3',
  'recaptcha_v2_enterprise',
  'recaptcha_v3_enterprise',
  'geetest_v4',
  'botguard',
  'roblox_captcha',
]);

export const PENDING_STATUSES = Object.freeze(['queued', 'dispatching', 'processing', 'uncertain']);
export const TERMINAL_STATUSES = Object.freeze(['completed', 'failed', 'cancelled']);

// funcaptcha takes the whole proxy URL in task.proxy; these take none.
const PROXY_AS_URL = ['funcaptcha'];
const NO_PROXY = ['botguard', 'roblox_captcha', 'funcaptcha_classification'];

const taskId = (task) => task?.taskId ?? task?.id;

/** Turn http://user:pass@host:port into the fields the API expects in `task`. */
export function proxyFields(proxy) {
  let url;
  try {
    url = new URL(proxy);
  } catch {
    throw new TypeError('proxy must look like http://user:pass@host:port');
  }
  const scheme = url.protocol.replace(/:$/, '');
  if (!['http', 'https', 'socks4', 'socks5'].includes(scheme) || !url.hostname || !url.port) {
    throw new TypeError('proxy must look like http://user:pass@host:port (http, https, socks4 or socks5)');
  }
  const fields = { proxyType: scheme, proxyAddress: url.hostname.replace(/^\[|\]$/g, ''), proxyPort: url.port };
  if (url.username) fields.proxyLogin = decodeURIComponent(url.username);
  if (url.password) fields.proxyPassword = decodeURIComponent(url.password);
  return fields;
}

export class SolveHubError extends Error {
  constructor(message, { status, payload, requestId } = {}) {
    super(message);
    this.name = 'SolveHubError';
    this.status = status;
    this.payload = payload ?? {};
    this.requestId = requestId;
  }
}

export class TaskTimeout extends SolveHubError {
  constructor(task, timeoutMs) {
    super(
      `task ${taskId(task)} still "${task?.status}" after ${Math.round(timeoutMs / 1000)}s; ` +
        'it may still complete - keep polling with getTask(), never create a replacement task',
    );
    this.name = 'TaskTimeout';
    this.task = task;
  }
}

export class TaskFailed extends SolveHubError {
  constructor(task) {
    super(`task ${taskId(task)} ended as "${task?.status}": ${task?.errorCode ?? task?.error ?? 'no solution'}`);
    this.name = 'TaskFailed';
    this.task = task;
  }
}

/**
 * Verify a webhook delivery.
 * `rawBody`: the exact bytes received. `signature`: the X-SolveHub-Signature
 * header, `sha256=<hex>` (two comma-separated values during a secret rotation;
 * either may match). `timestamp`: the X-SolveHub-Timestamp header (Unix
 * seconds). The signed message is `timestamp + "." + rawBody`.
 */
export function verifyWebhook(rawBody, signature, secret, timestamp, { tolerance = 300 } = {}) {
  if (!signature || timestamp === undefined || timestamp === null) return false;
  const ts = Number.parseInt(String(timestamp).trim(), 10);
  if (!Number.isFinite(ts)) return false;
  if (tolerance && Math.abs(Date.now() / 1000 - ts) > tolerance) return false;
  const expected = Buffer.from(
    createHmac('sha256', String(secret)).update(`${ts}.`).update(rawBody).digest('hex'),
    'utf8',
  );
  return String(signature)
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.startsWith('sha256='))
    .some((part) => {
      const given = Buffer.from(part.slice('sha256='.length), 'utf8');
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class SolveHub {
  /**
   * @param {string} apiKey console API key (sh_live_...)
   * @param {{baseUrl?: string, timeout?: number}} [options]
   */
  constructor(apiKey, { baseUrl = DEFAULT_BASE_URL, timeout = DEFAULT_TIMEOUT } = {}) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.timeout = timeout;
  }

  // ------------------------------------------------------------------ HTTP
  async #request(method, path, { body, headers, query } = {}) {
    let url = this.baseUrl + path;
    if (query) {
      const qs = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) qs.set(key, String(value));
      }
      const s = qs.toString();
      if (s) url += `?${s}`;
    }

    if (!this.apiKey && !(method === 'GET' && path === '/v1/prices')) {
      throw new SolveHubError(`apiKey is required for ${method} ${path}`);
    }
    const hdrs = {
      Accept: 'application/json',
      'User-Agent': `solvehub-node/${VERSION}`,
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      ...headers,
    };
    let payloadBody;
    if (body !== undefined) {
      hdrs['Content-Type'] = 'application/json';
      payloadBody = JSON.stringify(body);
    }

    let res;
    try {
      res = await fetch(url, {
        method,
        headers: hdrs,
        body: payloadBody,
        signal: AbortSignal.timeout(this.timeout),
      });
    } catch (error) {
      throw new SolveHubError(`network error: ${error.message}`, {});
    }

    const text = await res.text();
    let payload = {};
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { message: text };
      }
    }

    if (!res.ok) {
      throw new SolveHubError(
        payload.message ?? payload.error ?? res.statusText,
        { status: res.status, payload, requestId: res.headers.get('x-request-id') ?? undefined },
      );
    }
    return payload;
  }

  // ------------------------------------------------------------------ meta
  /** Public price catalogue; works without an API key. */
  prices() {
    return this.#request('GET', '/v1/prices');
  }

  /** Available and reserved balance. */
  balance() {
    return this.#request('GET', '/v1/balance');
  }

  // ------------------------------------------------------------------ tasks
  /**
   * Create a task. Resolves with the task in `queued`.
   * The price is frozen now, charged only on completion and refunded on
   * failure or cancellation.
   */
  createTask(type, task, { proxy, idempotencyKey } = {}) {
    if (!TASK_TYPES.includes(type)) {
      throw new TypeError(`unknown task type "${type}"; expected one of ${TASK_TYPES.join(', ')}`);
    }
    const fields = { ...task };
    if (proxy) {
      if (NO_PROXY.includes(type)) throw new TypeError(`${type} does not accept a proxy`);
      if (PROXY_AS_URL.includes(type)) {
        proxyFields(proxy);
        fields.proxy = proxy;
      } else {
        Object.assign(fields, proxyFields(proxy));
      }
    }
    const body = { type, task: fields };
    return this.#request('POST', '/v1/tasks', {
      body,
      headers: { 'Idempotency-Key': idempotencyKey ?? randomUUID() },
    });
  }

  /** Status and, once finished, the solution of one task. */
  getTask(taskId) {
    return this.#request('GET', `/v1/tasks/${encodeURIComponent(taskId)}`);
  }

  /** Most recent tasks, newest first. */
  listTasks({ limit = 50 } = {}) {
    return this.#request('GET', '/v1/tasks', { query: { limit } });
  }

  /** Cancel a queued task; the reserved amount is refunded. */
  cancelTask(taskId) {
    return this.#request('POST', `/v1/tasks/${encodeURIComponent(taskId)}/cancel`);
  }

  /**
   * Poll until the task reaches a terminal state and resolve with it.
   * `uncertain` is NOT terminal: the result or its cost is still being
   * confirmed, polling continues and the task can still resolve.
   */
  async wait(taskId, { timeout = 300_000, interval = DEFAULT_POLL_INTERVAL } = {}) {
    const deadline = Date.now() + timeout;
    let delay = interval;
    let task;
    for (;;) {
      task = await this.getTask(taskId);
      if (task.status === 'completed') return task;
      if (task.status === 'failed' || task.status === 'cancelled') throw new TaskFailed(task);
      const left = deadline - Date.now();
      if (left <= 0) throw new TaskTimeout(task, timeout);
      await sleep(Math.min(delay, left));
      delay = Math.min(delay * 1.5, 10_000);
    }
  }

  /** Create a task and wait for it in one call. */
  async solve(type, task, { proxy, timeout, interval } = {}) {
    const created = await this.createTask(type, task, { proxy });
    return this.wait(taskId(created), { timeout, interval });
  }

  // ------------------------------------------------------------------ webhook
  /**
   * Register or rotate the HTTPS callback URL. The response carries the
   * signing secret once; store it for verifyWebhook().
   */
  setWebhook(url) {
    return this.#request('PUT', '/v1/webhook', { body: { url } });
  }

  /** Current webhook configuration. */
  webhook() {
    return this.#request('GET', '/v1/webhook');
  }

  /** Recent delivery attempts, useful when debugging a callback. */
  webhookDeliveries({ limit = 50 } = {}) {
    return this.#request('GET', '/v1/webhook/deliveries', { query: { limit } });
  }
}

export default SolveHub;
