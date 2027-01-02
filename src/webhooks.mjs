import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { BridgeError } from './image-utils.mjs';

export const SECRET_RE = /^whsec_[A-Za-z0-9+/]+={0,2}$/;
export const WEBHOOK_TIMEOUT_MS = 10_000;
export const MAX_RESPONSE_PREVIEW = 512;
export const DEFAULT_RETRY_DELAYS_MS = [2_000, 6_000, 15_000];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isRetryableStatus(status) {
  return status === 0 || status === 429 || status >= 500;
}

export class WebhookRpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export function decodeSecret(secret) {
  if (typeof secret !== 'string' || !SECRET_RE.test(secret)) {
    throw new WebhookRpcError(-32602, 'Invalid webhook secret format', { reason: 'invalid_secret' });
  }
  const b64 = secret.slice(6);
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.length < 24 || bytes.length > 64 || bytes.toString('base64') !== b64) {
    throw new WebhookRpcError(-32602, 'Webhook secret must decode to 24-64 bytes', {
      reason: 'invalid_secret',
    });
  }
  return bytes;
}

export function validateWebhookUrl(rawUrl, allowLocalWebhook = false) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 4096 || rawUrl.includes('#')) {
    throw new WebhookRpcError(-32602, 'Invalid webhook delivery URL', { reason: 'invalid_url' });
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new WebhookRpcError(-32602, 'Invalid webhook delivery URL', { reason: 'invalid_url' });
  }
  if (parsed.username || parsed.password || parsed.port === '0') {
    throw new WebhookRpcError(-32602, 'Webhook URL must not include credentials or port 0', {
      reason: 'invalid_url',
    });
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (parsed.protocol === 'https:') {
    return parsed.toString();
  }
  if (
    allowLocalWebhook &&
    parsed.protocol === 'http:' &&
    (host === '127.0.0.1' || host === '::1')
  ) {
    return parsed.toString();
  }
  throw new WebhookRpcError(-32602, 'Webhook URL must use https:', { reason: 'invalid_url' });
}

export function computeSubId(url, name, channel) {
  const digest = createHash('sha256')
    .update(JSON.stringify([url, name, channel]))
    .digest('hex')
    .slice(0, 32);
  return `sub_${digest}`;
}

export function signWebhookHeaders(subId, secretBytes, messageId, bodyStr, nowMs = Date.now()) {
  const timestamp = String(Math.floor(nowMs / 1000));
  const sig = createHmac('sha256', secretBytes)
    .update(`${messageId}.${timestamp}.${bodyStr}`)
    .digest('base64');
  return {
    'Content-Type': 'application/json',
    'webhook-id': messageId,
    'webhook-timestamp': timestamp,
    'webhook-signature': `v1,${sig}`,
    'X-MCP-Subscription-Id': subId,
  };
}

function safeEqualStrings(a, b) {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export async function verifyChallenge(subId, url, secretBytes, logEvent = () => {}) {
  const challenge = randomBytes(32).toString('base64url');
  const body = JSON.stringify({ type: 'verification', challenge });
  const messageId = `msg_verification_${randomUUID()}`;
  const headers = signWebhookHeaders(subId, secretBytes, messageId, body);
  const start = Date.now();
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
  } catch (err) {
    const reason = err?.name === 'TimeoutError' ? 'timeout' : 'network_error';
    logEvent('webhook_challenge_failed', { subId, reason, ms: Date.now() - start });
    throw new WebhookRpcError(-32015, 'CallbackEndpointError', { reason });
  }
  const ms = Date.now() - start;
  if (res.status >= 300 && res.status < 400) {
    logEvent('webhook_challenge_failed', { subId, status: res.status, reason: 'redirect_blocked', ms });
    throw new WebhookRpcError(-32015, 'CallbackEndpointError', { reason: 'redirect_blocked' });
  }
  if (res.status < 200 || res.status >= 300) {
    logEvent('webhook_challenge_failed', { subId, status: res.status, reason: `http_${res.status}`, ms });
    throw new WebhookRpcError(-32015, 'CallbackEndpointError', { reason: `http_${res.status}` });
  }
  let parsed;
  try {
    parsed = JSON.parse(await res.text());
  } catch {
    logEvent('webhook_challenge_failed', { subId, status: res.status, reason: 'invalid_json', ms });
    throw new WebhookRpcError(-32015, 'CallbackEndpointError', { reason: 'invalid_json' });
  }
  if (typeof parsed?.challenge !== 'string' || !safeEqualStrings(parsed.challenge, challenge)) {
    logEvent('webhook_challenge_failed', { subId, status: res.status, reason: 'challenge_mismatch', ms });
    throw new WebhookRpcError(-32015, 'CallbackEndpointError', { reason: 'challenge_mismatch' });
  }
  logEvent('webhook_challenge_ok', { subId, status: res.status, ms });
}

export async function deliverEvent(sub, eventPayload, logEvent = () => {}, options = {}) {
  const eventBody = JSON.stringify(eventPayload);
  if (Buffer.byteLength(eventBody) > 256 * 1024) {
    throw new BridgeError('EVENT_TOO_LARGE', 'Event payload exceeds 256 KiB', 500);
  }
  const retryDelaysMs = Array.isArray(options.retryDelaysMs)
    ? options.retryDelaysMs
    : DEFAULT_RETRY_DELAYS_MS;
  const maxAttempts = retryDelaysMs.length + 1;
  const secretBytes = decodeSecret(sub.secret);
  const startAll = Date.now();
  let lastRecord = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const start = Date.now();
    try {
      const headers = signWebhookHeaders(sub.id, secretBytes, eventPayload.eventId, eventBody);
      const response = await fetch(sub.url, {
        method: 'POST',
        headers,
        body: eventBody,
        redirect: 'manual',
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
      const text = (await response.text().catch(() => '')).slice(0, MAX_RESPONSE_PREVIEW);
      const ok = response.status >= 200 && response.status < 300;
      lastRecord = {
        subscription_id: sub.id,
        event_id: eventPayload.eventId,
        task_id: eventPayload.data?.task_id ?? null,
        channel: sub.channel,
        sent_at: new Date().toISOString(),
        status: response.status,
        ok,
        attempts: attempt,
        duration_ms: Date.now() - startAll,
        response_preview: text,
      };
      if (ok || !isRetryableStatus(response.status) || attempt === maxAttempts) {
        logEvent('webhook_delivery', {
          subId: sub.id,
          task_id: lastRecord.task_id,
          status: response.status,
          attempts: attempt,
          ms: Date.now() - start,
        });
        return lastRecord;
      }
      const delayMs = retryDelaysMs[attempt - 1];
      logEvent('webhook_delivery_retry', {
        subId: sub.id,
        task_id: lastRecord.task_id,
        status: response.status,
        attempt,
        next_delay_ms: delayMs,
      });
      if (delayMs > 0) await sleep(delayMs);
    } catch (err) {
      const reason = err?.name === 'TimeoutError' ? 'timeout' : String(err?.message || 'network_error');
      lastRecord = {
        subscription_id: sub.id,
        event_id: eventPayload.eventId,
        task_id: eventPayload.data?.task_id ?? null,
        channel: sub.channel,
        sent_at: new Date().toISOString(),
        status: 0,
        ok: false,
        attempts: attempt,
        duration_ms: Date.now() - startAll,
        response_preview: reason.slice(0, MAX_RESPONSE_PREVIEW),
      };
      if (attempt === maxAttempts) {
        logEvent('webhook_delivery_error', {
          subId: sub.id,
          task_id: lastRecord.task_id,
          reason: err?.name === 'TimeoutError' ? 'timeout' : 'network_error',
          attempts: attempt,
          ms: Date.now() - start,
        });
        return lastRecord;
      }
      const delayMs = retryDelaysMs[attempt - 1];
      logEvent('webhook_delivery_retry', {
        subId: sub.id,
        task_id: lastRecord.task_id,
        reason: err?.name === 'TimeoutError' ? 'timeout' : 'network_error',
        attempt,
        next_delay_ms: delayMs,
      });
      if (delayMs > 0) await sleep(delayMs);
    }
  }
  return lastRecord;
}
