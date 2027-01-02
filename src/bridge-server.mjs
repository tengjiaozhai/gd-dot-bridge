import { createServer } from 'node:http';
import {
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BridgeError,
  MAX_OUTPUT_BYTES,
  inspectImageBuffer,
  prepareInputImage,
  sha256Hex,
} from './image-utils.mjs';
import {
  STAGING_TTL_MS,
  assertSafeId,
  createStore,
} from './store.mjs';
import {
  DEFAULT_RETRY_DELAYS_MS,
  WebhookRpcError,
  computeSubId,
  decodeSecret,
  deliverEvent,
  validateWebhookUrl,
  verifyChallenge,
} from './webhooks.mjs';

const EVENT_NAME = 'task.created';
const DAY_MS = 86_400_000;
const MAX_TTL_MS = 7 * DAY_MS;
const DEFAULT_STUCK_CLAIMED_MS = 15 * 60 * 1000;
const MAX_MCP_BODY_BYTES = 512 * 1024;
const MAX_API_BODY_BYTES = 256 * 1024;
const INPUT_CHUNK_BYTES = 96 * 1024;
const MAX_UPLOAD_CHUNK_BYTES = 128 * 1024;
const MAX_TOTAL_CHUNKS = 100;
const SHA256_RE = /^[a-f0-9]{64}$/;
const NO_AUTH_SCHEMES = [{ type: 'noauth' }];

const EVENT_CATALOG = [
  {
    name: EVENT_NAME,
    description:
      'A new cross-border product image task was submitted. Claim the task, read its input images, generate outputs, upload result chunks, and call complete_task.',
    delivery: ['webhook'],
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string' },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        task_type: { type: 'string' },
        channel: { type: 'string' },
        instruction: { type: 'string' },
        input_count: { type: 'integer' },
        expected_output_count: { type: 'integer' },
        allow_text_only: { type: 'boolean' },
        created_at: { type: 'string' },
      },
      required: ['task_id', 'task_type', 'channel', 'instruction', 'input_count', 'expected_output_count', 'created_at'],
      additionalProperties: false,
    },
  },
];

const TOOL_CATALOG = [
  {
    name: 'bridge_status',
    description: 'Return gd-dot-bridge status, active subscription count, and task queue stats.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_pending_tasks',
    description: 'List tasks (defaults to pending/claimed tasks) so missed webhook events can be recovered.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string' },
        status: {
          type: 'string',
          enum: ['pending', 'claimed', 'completed', 'failed', 'cancelled', 'open', 'all'],
        },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'claim_task',
    description: 'Atomically claim a task before processing it. Returns full instruction and input image metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'get_task_image',
    description: 'Read one input image (1-based image_index) as an MCP image content block plus metadata and SHA-256.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        image_index: { type: 'integer', minimum: 1 },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_task_image_chunk',
    description: 'Read a lossless 96 KiB raw byte chunk (0-based chunk_index, Base64) of an input image.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        image_index: { type: 'integer', minimum: 1 },
        chunk_index: { type: 'integer', minimum: 0 },
      },
      required: ['task_id', 'chunk_index'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'report_task_progress',
    description: 'Record an optional progress update for an in-flight task.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        stage: { type: 'string' },
        note: { type: 'string' },
      },
      required: ['task_id', 'stage', 'note'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'stage_result_image_chunk',
    description:
      'Upload a generated PNG/JPEG result image in chunks (<= 96 KiB raw bytes per chunk recommended, max 128 KiB decoded, max 8 MiB total, max 100 chunks). Supports out-of-order and idempotent retries. Finalizes and verifies magic bytes, total_bytes, and SHA-256 automatically when all chunks arrive.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        image_index: { type: 'integer', minimum: 1 },
        transfer_id: { type: 'string' },
        chunk_index: { type: 'integer', minimum: 0 },
        total_chunks: { type: 'integer', minimum: 1, maximum: MAX_TOTAL_CHUNKS },
        total_bytes: { type: 'integer', minimum: 1, maximum: MAX_OUTPUT_BYTES },
        sha256: { type: 'string' },
        mime_type: { type: 'string', enum: ['image/png', 'image/jpeg'] },
        data_base64: { type: 'string' },
      },
      required: [
        'task_id',
        'image_index',
        'transfer_id',
        'chunk_index',
        'total_chunks',
        'total_bytes',
        'sha256',
        'mime_type',
        'data_base64',
      ],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'complete_task',
    description:
      'Mark a task as completed after all server-required result images (indices 1..expected_output_count) have passed stage_result_image_chunk verification. Expected output count and allow_text_only are enforced from task creation and cannot be lowered or bypassed here.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        summary: { type: 'string' },
        expected_output_count: {
          type: 'integer',
          minimum: 0,
          description: 'Optional legacy field; must not be less than the task server-side expected_output_count.',
        },
        allow_text_only: {
          type: 'boolean',
          description: 'Optional legacy field; cannot bypass a server-side false policy set at task creation.',
        },
      },
      required: ['task_id', 'summary'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'fail_task',
    description: 'Mark a task as failed with a clear reason and optional retryable flag.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        reason: { type: 'string' },
        retryable: { type: 'boolean' },
      },
      required: ['task_id', 'reason'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  },
].map((tool) => ({
  ...tool,
  securitySchemes: NO_AUTH_SCHEMES,
  _meta: { securitySchemes: NO_AUTH_SCHEMES },
}));

const INSTRUCTIONS =
  'Cross-border product image bridge for GD-商品运营. Subscribe to task.created when asked. On each task.created event: (1) call claim_task(task_id); (2) inspect input images with get_task_image (or get_task_image_chunk for raw bytes); (3) generate the requested PNG/JPEG outputs and read their real bytes and SHA-256; (4) upload each output via stage_result_image_chunk in chunks <= 90 KiB raw bytes (Base64) until finalized=true; (5) call complete_task(task_id, summary). Never claim completion without verified uploaded outputs.';

function logEvent(message, meta = {}) {
  const parts = [new Date().toISOString(), '[gd-dot-bridge]', message];
  const entries = Object.entries(meta).filter(([, v]) => v !== undefined && v !== null);
  if (entries.length > 0) {
    parts.push(entries.map(([k, v]) => `${k}=${v}`).join(' '));
  }
  process.stdout.write(`${parts.join(' ')}\n`);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        rejectBody(new BridgeError('BODY_TOO_LARGE', `Request body exceeds ${maxBytes} bytes`, 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        resolveBody({});
        return;
      }
      try {
        resolveBody(JSON.parse(text));
      } catch {
        rejectBody(new BridgeError('INVALID_JSON', 'Invalid JSON body', 400));
      }
    });
    req.on('error', rejectBody);
  });
}

function checkBearerToken(authHeader, expectedToken) {
  if (!expectedToken) return true;
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return false;
  const provided = Buffer.from(authHeader.slice(7));
  const expected = Buffer.from(expectedToken);
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function parseChannel(args) {
  if (args === undefined || args === null) return 'default';
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new WebhookRpcError(-32602, 'arguments must be an object', {
      reason: 'invalid_arguments',
    });
  }
  if (Object.keys(args).some((k) => k !== 'channel')) {
    throw new WebhookRpcError(-32602, 'Unsupported argument key', {
      reason: 'invalid_arguments',
    });
  }
  if (args.channel === undefined) return 'default';
  if (typeof args.channel !== 'string' || args.channel.length < 1 || args.channel.length > 128) {
    throw new WebhookRpcError(-32602, 'channel must be a non-empty string (<= 128 chars)', {
      reason: 'invalid_arguments',
    });
  }
  return args.channel;
}

function publicInputMeta(inp) {
  return {
    image_index: inp.image_index,
    filename: inp.filename,
    mime_type: inp.mime_type,
    width: inp.width,
    height: inp.height,
    size_bytes: inp.size_bytes,
    sha256: inp.sha256,
    compressed: !!inp.compressed,
    original_size_bytes: inp.original_size_bytes,
    total_chunks_96k: Math.ceil(inp.size_bytes / INPUT_CHUNK_BYTES),
  };
}

function publicOutputMeta(out) {
  return {
    image_index: out.image_index,
    transfer_id: out.transfer_id,
    mime_type: out.mime_type,
    ext: out.ext,
    width: out.width,
    height: out.height,
    size_bytes: out.size_bytes,
    sha256: out.sha256,
    finalized_at: out.finalized_at,
  };
}

function publicTask(task) {
  return {
    task_id: task.task_id,
    task_type: task.task_type,
    channel: task.channel,
    instruction: task.instruction,
    metadata: task.metadata ?? {},
    idempotency_key: task.idempotency_key ?? null,
    status: task.status,
    created_at: task.created_at,
    claimed_at: task.claimed_at ?? null,
    completed_at: task.completed_at ?? null,
    failed_at: task.failed_at ?? null,
    cancelled_at: task.cancelled_at ?? null,
    summary: task.summary ?? null,
    fail_reason: task.fail_reason ?? null,
    retryable: task.retryable ?? null,
    input_count: task.inputs.length,
    inputs: task.inputs.map(publicInputMeta),
    expected_output_count:
      Number.isInteger(task.expected_output_count)
        ? task.expected_output_count
        : (task.allow_text_only === true ? 0 : task.inputs.length),
    allow_text_only: task.allow_text_only === true,
    output_count: task.outputs.length,
    outputs: task.outputs.map(publicOutputMeta),
    progress: task.progress ?? [],
  };
}

function decodeCanonicalBase64(b64) {
  if (typeof b64 !== 'string' || b64.length === 0) {
    throw new BridgeError('INVALID_BASE64', 'data_base64 must be a non-empty base64 string');
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw new BridgeError('INVALID_BASE64', 'data_base64 contains invalid characters');
  }
  const buf = Buffer.from(b64, 'base64');
  if (buf.length === 0 || buf.toString('base64') !== b64) {
    throw new BridgeError('INVALID_BASE64', 'data_base64 is not canonical base64');
  }
  return buf;
}

function toolResult(payload) {
  return {
    structuredContent: payload,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

function toolError(code, message) {
  return {
    isError: true,
    structuredContent: { ok: false, code, message },
    content: [{ type: 'text', text: `${code}: ${message}` }],
  };
}

export function createBridgeServer({
  port = 8790,
  dataDir = join(dirname(dirname(fileURLToPath(import.meta.url))), 'data'),
  allowLocalWebhook = false,
  mcpLoopbackToken = '',
  apiToken = '',
  webhookRetryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  stuckClaimedMs = DEFAULT_STUCK_CLAIMED_MS,
} = {}) {
  const store = createStore(dataDir);
  store.cleanupExpiredStaging();

  function getStats(nowMs = Date.now()) {
    const subs = Object.values(store.state.subscriptions);
    const activeSubs = subs.filter((s) => s.expiresAt > nowMs);
    const activeSubscriptions = activeSubs.length;
    const soonestExpiryHours =
      activeSubs.length > 0
        ? Math.round(((Math.min(...activeSubs.map((s) => s.expiresAt)) - nowMs) / 3_600_000) * 10) / 10
        : null;
    const tasks = Object.values(store.state.tasks);
    const counts = {
      pending: 0,
      claimed: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };
    let stuckClaimedTasks = 0;
    for (const t of tasks) {
      if (counts[t.status] !== undefined) counts[t.status] += 1;
      if (t.status === 'claimed') {
        const lastProgAt =
          Array.isArray(t.progress) && t.progress.length > 0
            ? Date.parse(t.progress[t.progress.length - 1].at || '')
            : NaN;
        const claimedAt = Date.parse(t.claimed_at || t.created_at || '');
        const lastTs = Number.isFinite(lastProgAt) ? Math.max(claimedAt || 0, lastProgAt) : claimedAt;
        if (Number.isFinite(lastTs) && nowMs - lastTs >= stuckClaimedMs) {
          stuckClaimedTasks += 1;
        }
      }
    }
    const expLabel = soonestExpiryHours === null ? 'none' : `${soonestExpiryHours}h`;
    return {
      active_subscriptions: activeSubscriptions,
      soonest_subscription_expiry_hours: soonestExpiryHours,
      stuck_claimed_tasks: stuckClaimedTasks,
      total_tasks: tasks.length,
      counts,
      staging_transfers: Object.keys(store.state.staging).length,
      deliveries: store.state.deliveries.length,
      morning_summary: `8790 ok | subs=${activeSubscriptions}(exp=${expLabel}) | pending=${counts.pending} | stuck_claimed=${stuckClaimedTasks}`,
    };
  }

  function getTaskOrThrow(taskId) {
    assertSafeId(taskId, 'task_id');
    const task = store.state.tasks[taskId];
    if (!task) {
      throw new BridgeError('TASK_NOT_FOUND', `Unknown task_id: ${taskId}`, 404);
    }
    return task;
  }

  function getInputOrThrow(task, imageIndexRaw) {
    const imageIndex = imageIndexRaw === undefined ? 1 : imageIndexRaw;
    if (!Number.isInteger(imageIndex) || imageIndex < 1) {
      throw new BridgeError('INVALID_INPUT', 'image_index must be a positive integer');
    }
    const inp = task.inputs.find((item) => item.image_index === imageIndex);
    if (!inp) {
      throw new BridgeError(
        'IMAGE_NOT_FOUND',
        `Input image ${imageIndex} not found for task ${task.task_id}`,
        404,
      );
    }
    if (!existsSync(inp.path)) {
      throw new BridgeError('IMAGE_MISSING_ON_DISK', `Input image file missing for ${task.task_id}#${imageIndex}`, 500);
    }
    return inp;
  }

  async function dispatchTaskCreated(task) {
    const nowMs = Date.now();
    const eventId = `evt_${randomUUID()}`;
    const eventPayload = {
      eventId,
      name: EVENT_NAME,
      timestamp: new Date(nowMs).toISOString(),
      cursor: null,
      data: {
        task_id: task.task_id,
        task_type: task.task_type,
        channel: task.channel,
        instruction: task.instruction,
        input_count: task.inputs.length,
        expected_output_count:
          Number.isInteger(task.expected_output_count)
            ? task.expected_output_count
            : (task.allow_text_only === true ? 0 : task.inputs.length),
        allow_text_only: task.allow_text_only === true,
        created_at: task.created_at,
      },
    };
    const targets = Object.values(store.state.subscriptions).filter(
      (sub) => sub.name === EVENT_NAME && sub.channel === task.channel && sub.expiresAt > nowMs,
    );
    const deliveries = [];
    for (const sub of targets) {
      const rec = await deliverEvent(sub, eventPayload, logEvent, {
        retryDelaysMs: webhookRetryDelaysMs,
      });
      store.state.deliveries.push(rec);
      deliveries.push(rec);
    }
    if (deliveries.length > 0) {
      store.persist();
    }
    return { eventId, deliveries };
  }

  async function handleSubscribe(params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw new WebhookRpcError(-32602, 'Invalid subscription parameters', {
        reason: 'invalid_params',
      });
    }
    if (params.name !== EVENT_NAME) {
      throw new WebhookRpcError(-32602, `Unknown event: ${String(params.name)}`, {
        reason: 'invalid_name',
      });
    }
    const channel = parseChannel(params.arguments);
    const delivery = params.delivery;
    if (!delivery || typeof delivery !== 'object' || delivery.mode !== 'webhook') {
      throw new WebhookRpcError(-32602, 'delivery.mode must be webhook', {
        reason: 'invalid_mode',
      });
    }
    const url = validateWebhookUrl(delivery.url, allowLocalWebhook);
    const secretBytes = decodeSecret(delivery.secret);

    let ttlMs = MAX_TTL_MS;
    if (params.ttlMs !== undefined && params.ttlMs !== null) {
      if (!Number.isSafeInteger(params.ttlMs) || params.ttlMs <= 0) {
        throw new WebhookRpcError(-32602, 'ttlMs must be a positive integer or null', {
          reason: 'invalid_ttl',
        });
      }
      ttlMs = Math.min(params.ttlMs, MAX_TTL_MS);
    }

    const id = computeSubId(url, params.name, channel);
    await verifyChallenge(id, url, secretBytes, logEvent);

    const nowMs = Date.now();
    const expiresAt = nowMs + ttlMs;
    store.state.subscriptions[id] = {
      id,
      name: params.name,
      channel,
      url,
      secret: delivery.secret,
      createdAt: store.state.subscriptions[id]?.createdAt ?? new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      expiresAt,
    };
    store.persist();
    return {
      id,
      refreshBefore: new Date(expiresAt).toISOString(),
      cursor: null,
      truncated: false,
    };
  }

  function handleUnsubscribe(params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw new WebhookRpcError(-32602, 'Invalid unsubscribe parameters', {
        reason: 'invalid_params',
      });
    }
    if (params.name !== EVENT_NAME) {
      throw new WebhookRpcError(-32602, `Unknown event: ${String(params.name)}`, {
        reason: 'invalid_name',
      });
    }
    const channel = parseChannel(params.arguments);
    const delivery = params.delivery;
    if (!delivery || typeof delivery !== 'object' || delivery.mode !== 'webhook') {
      throw new WebhookRpcError(-32602, 'delivery.mode must be webhook', {
        reason: 'invalid_mode',
      });
    }
    const url = validateWebhookUrl(delivery.url, allowLocalWebhook);
    const id = computeSubId(url, params.name, channel);
    if (store.state.subscriptions[id]) {
      delete store.state.subscriptions[id];
      store.persist();
    }
    return {};
  }

  function handleStageResultChunk(args) {
    store.cleanupExpiredStaging();

    const task = getTaskOrThrow(args.task_id);
    if (task.status === 'cancelled') {
      throw new BridgeError('TASK_CANCELLED', `Task ${task.task_id} is cancelled`, 409);
    }
    const imageIndex = args.image_index;
    if (!Number.isInteger(imageIndex) || imageIndex < 1) {
      throw new BridgeError('INVALID_INPUT', 'image_index must be an integer >= 1');
    }
    const transferId = assertSafeId(args.transfer_id, 'transfer_id');
    const chunkIndex = args.chunk_index;
    const totalChunks = args.total_chunks;
    const totalBytes = args.total_bytes;
    const mimeType = args.mime_type;
    const expectedSha = typeof args.sha256 === 'string' ? args.sha256.trim().toLowerCase() : '';

    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_TOTAL_CHUNKS) {
      throw new BridgeError(
        'INVALID_TOTAL_CHUNKS',
        `total_chunks must be an integer between 1 and ${MAX_TOTAL_CHUNKS}`,
      );
    }
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
      throw new BridgeError(
        'INVALID_CHUNK_INDEX',
        `chunk_index must be between 0 and ${totalChunks - 1}`,
      );
    }
    if (!Number.isInteger(totalBytes) || totalBytes < 1 || totalBytes > MAX_OUTPUT_BYTES) {
      throw new BridgeError(
        'INVALID_TOTAL_BYTES',
        `total_bytes must be between 1 and ${MAX_OUTPUT_BYTES}`,
      );
    }
    if (!SHA256_RE.test(expectedSha)) {
      throw new BridgeError('INVALID_SHA256', 'sha256 must be a 64-char hex digest');
    }
    if (mimeType !== 'image/png' && mimeType !== 'image/jpeg') {
      throw new BridgeError('UNSUPPORTED_IMAGE_FORMAT', 'mime_type must be image/png or image/jpeg');
    }

    const chunkBuf = decodeCanonicalBase64(args.data_base64);
    if (chunkBuf.length < 1 || chunkBuf.length > MAX_UPLOAD_CHUNK_BYTES) {
      throw new BridgeError(
        'CHUNK_TOO_LARGE',
        `Decoded chunk size ${chunkBuf.length} exceeds limit ${MAX_UPLOAD_CHUNK_BYTES} bytes`,
      );
    }

    // Check if transfer already finalized on this task (idempotent retry)
    const existingOutput = task.outputs.find((o) => o.transfer_id === transferId);
    if (existingOutput) {
      if (
        existingOutput.image_index !== imageIndex ||
        existingOutput.sha256 !== expectedSha ||
        existingOutput.size_bytes !== totalBytes ||
        existingOutput.mime_type !== mimeType
      ) {
        throw new BridgeError(
          'TRANSFER_CONFLICT',
          `transfer_id ${transferId} already finalized with different metadata`,
          409,
        );
      }
      return {
        ok: true,
        finalized: true,
        duplicate: true,
        received_chunks: totalChunks,
        total_chunks: totalChunks,
        output: publicOutputMeta(existingOutput),
      };
    }

    const nowMs = Date.now();
    let rec = store.state.staging[transferId];
    if (!rec) {
      rec = {
        transfer_id: transferId,
        task_id: task.task_id,
        image_index: imageIndex,
        total_chunks: totalChunks,
        total_bytes: totalBytes,
        sha256: expectedSha,
        mime_type: mimeType,
        chunks: {},
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        expiresAtMs: nowMs + STAGING_TTL_MS,
      };
      store.state.staging[transferId] = rec;
    } else if (
      rec.task_id !== task.task_id ||
      rec.image_index !== imageIndex ||
      rec.total_chunks !== totalChunks ||
      rec.total_bytes !== totalBytes ||
      rec.sha256 !== expectedSha ||
      rec.mime_type !== mimeType
    ) {
      throw new BridgeError(
        'TRANSFER_CONFLICT',
        `transfer_id ${transferId} metadata mismatch with existing staging transfer`,
        409,
      );
    }

    const chunkSha = sha256Hex(chunkBuf);
    const chunkKey = String(chunkIndex);
    const transferDir = store.getStagingTransferDir(transferId);
    const chunkPath = join(transferDir, `${chunkIndex}.part`);

    if (rec.chunks[chunkKey]) {
      if (rec.chunks[chunkKey].sha256 !== chunkSha) {
        store.removeStaging(transferId);
        throw new BridgeError(
          'CHUNK_CONFLICT',
          `Chunk ${chunkIndex} conflicts with previously uploaded bytes; staging cleared`,
          409,
        );
      }
      return {
        ok: true,
        finalized: false,
        duplicate_chunk: true,
        transfer_id: transferId,
        received_chunks: Object.keys(rec.chunks).length,
        total_chunks: totalChunks,
      };
    }

    writeFileSync(chunkPath, chunkBuf, { mode: 0o600 });
    rec.chunks[chunkKey] = { size: chunkBuf.length, sha256: chunkSha };
    rec.updatedAtMs = nowMs;
    rec.expiresAtMs = nowMs + STAGING_TTL_MS;
    store.persist();

    const receivedCount = Object.keys(rec.chunks).length;
    if (receivedCount < totalChunks) {
      return {
        ok: true,
        finalized: false,
        transfer_id: transferId,
        received_chunks: receivedCount,
        total_chunks: totalChunks,
      };
    }

    // All chunks present: assemble and strictly verify
    let assembled;
    try {
      const parts = [];
      for (let i = 0; i < totalChunks; i += 1) {
        const p = join(transferDir, `${i}.part`);
        if (!existsSync(p)) {
          throw new BridgeError('MISSING_CHUNK', `Missing chunk file ${i} during assembly`, 500);
        }
        parts.push(readFileSync(p));
      }
      assembled = Buffer.concat(parts);
      if (assembled.length !== totalBytes) {
        throw new BridgeError(
          'SIZE_MISMATCH',
          `Assembled size ${assembled.length} does not match expected total_bytes ${totalBytes}`,
        );
      }
      const meta = inspectImageBuffer(assembled);
      if (meta.mimeType !== mimeType) {
        throw new BridgeError(
          'MIME_MISMATCH',
          `Detected MIME ${meta.mimeType} does not match declared ${mimeType}`,
        );
      }
      if (meta.sha256 !== expectedSha) {
        throw new BridgeError(
          'SHA256_MISMATCH',
          `Assembled SHA-256 ${meta.sha256} does not match expected ${expectedSha}`,
        );
      }

      const outDir = store.getTaskOutputDir(task.task_id);
      const finalPath = join(outDir, `${imageIndex}.${meta.ext}`);
      const tmpPath = `${finalPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      writeFileSync(tmpPath, assembled, { mode: 0o600 });
      renameSync(tmpPath, finalPath);

      const outputRec = {
        image_index: imageIndex,
        transfer_id: transferId,
        mime_type: meta.mimeType,
        ext: meta.ext,
        width: meta.width,
        height: meta.height,
        size_bytes: meta.sizeBytes,
        sha256: meta.sha256,
        path: finalPath,
        finalized_at: new Date().toISOString(),
      };
      const existingIdx = task.outputs.findIndex((o) => o.image_index === imageIndex);
      if (existingIdx >= 0) {
        task.outputs[existingIdx] = outputRec;
      } else {
        task.outputs.push(outputRec);
        task.outputs.sort((a, b) => a.image_index - b.image_index);
      }
      store.removeStaging(transferId, { persistAfter: false });
      store.persist();

      logEvent('output_finalized', {
        task_id: task.task_id,
        image_index: imageIndex,
        bytes: meta.sizeBytes,
        chunks: totalChunks,
        dims: `${meta.width}x${meta.height}`,
      });
      return {
        ok: true,
        finalized: true,
        received_chunks: totalChunks,
        total_chunks: totalChunks,
        output: publicOutputMeta(outputRec),
      };
    } catch (err) {
      store.removeStaging(transferId);
      logEvent('output_verification_failed', {
        task_id: task.task_id,
        image_index: imageIndex,
        code: err instanceof BridgeError ? err.code : 'ASSEMBLY_ERROR',
      });
      throw err;
    }
  }

  function handleToolCall(params) {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return toolError('INVALID_INPUT', 'arguments must be an object');
    }

    try {
      if (name === 'bridge_status') {
        store.cleanupExpiredStaging();
        return toolResult({
          ok: true,
          server: 'gd-dot-bridge',
          version: '1.0.0',
          ...getStats(),
        });
      }

      if (name === 'list_pending_tasks') {
        const channelFilter = typeof args.channel === 'string' && args.channel ? args.channel : null;
        const statusFilter = typeof args.status === 'string' && args.status ? args.status : 'open';
        const limit = Number.isInteger(args.limit) ? Math.min(Math.max(args.limit, 1), 50) : 20;
        let list = Object.values(store.state.tasks);
        if (channelFilter) list = list.filter((t) => t.channel === channelFilter);
        if (statusFilter === 'open') {
          list = list.filter((t) => t.status === 'pending' || t.status === 'claimed');
        } else if (statusFilter !== 'all') {
          list = list.filter((t) => t.status === statusFilter);
        }
        list.sort((a, b) => a.created_at.localeCompare(b.created_at));
        return toolResult({
          ok: true,
          count: list.length,
          tasks: list.slice(0, limit).map(publicTask),
        });
      }

      if (name === 'claim_task') {
        const task = getTaskOrThrow(args.task_id);
        if (task.status === 'cancelled' || task.status === 'completed' || task.status === 'failed') {
          return toolResult({
            ok: true,
            claimed: false,
            already_terminal: true,
            task: publicTask(task),
          });
        }
        if (task.claimed_at) {
          return toolResult({
            ok: true,
            claimed: false,
            already_claimed: true,
            task: publicTask(task),
          });
        }
        task.claimed_at = new Date().toISOString();
        task.status = 'claimed';
        store.persist();
        logEvent('task_claimed', { task_id: task.task_id });
        return toolResult({ ok: true, claimed: true, task: publicTask(task) });
      }

      if (name === 'get_task_image') {
        const task = getTaskOrThrow(args.task_id);
        const inp = getInputOrThrow(task, args.image_index);
        const buf = readFileSync(inp.path);
        const meta = {
          ok: true,
          task_id: task.task_id,
          ...publicInputMeta(inp),
          untrusted_content: true,
        };
        logEvent('task_image_read', {
          task_id: task.task_id,
          image_index: inp.image_index,
          bytes: buf.length,
        });
        return {
          content: [
            { type: 'text', text: JSON.stringify(meta) },
            { type: 'image', data: buf.toString('base64'), mimeType: inp.mime_type },
          ],
        };
      }

      if (name === 'get_task_image_chunk') {
        const task = getTaskOrThrow(args.task_id);
        const inp = getInputOrThrow(task, args.image_index);
        const chunkIndex = args.chunk_index;
        const buf = readFileSync(inp.path);
        const totalChunks = Math.ceil(buf.length / INPUT_CHUNK_BYTES);
        if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
          throw new BridgeError(
            'INVALID_CHUNK_INDEX',
            `chunk_index must be between 0 and ${totalChunks - 1}`,
          );
        }
        const start = chunkIndex * INPUT_CHUNK_BYTES;
        const slice = buf.subarray(start, Math.min(start + INPUT_CHUNK_BYTES, buf.length));
        return toolResult({
          ok: true,
          task_id: task.task_id,
          image_index: inp.image_index,
          chunk_index: chunkIndex,
          total_chunks: totalChunks,
          chunk_bytes: slice.length,
          total_bytes: buf.length,
          sha256: inp.sha256,
          mime_type: inp.mime_type,
          data_base64: slice.toString('base64'),
        });
      }

      if (name === 'report_task_progress') {
        const task = getTaskOrThrow(args.task_id);
        if (typeof args.stage !== 'string' || !args.stage.trim()) {
          throw new BridgeError('INVALID_INPUT', 'stage must be a non-empty string');
        }
        if (typeof args.note !== 'string' || !args.note.trim()) {
          throw new BridgeError('INVALID_INPUT', 'note must be a non-empty string');
        }
        if (!Array.isArray(task.progress)) task.progress = [];
        const entry = {
          at: new Date().toISOString(),
          stage: args.stage.trim().slice(0, 64),
          note: args.note.trim().slice(0, 1000),
        };
        task.progress.push(entry);
        store.persist();
        logEvent('task_progress', { task_id: task.task_id, stage: entry.stage });
        return toolResult({ ok: true, task_id: task.task_id, entry });
      }

      if (name === 'stage_result_image_chunk') {
        return toolResult(handleStageResultChunk(args));
      }

      if (name === 'complete_task') {
        const task = getTaskOrThrow(args.task_id);
        if (typeof args.summary !== 'string' || !args.summary.trim()) {
          throw new BridgeError('INVALID_INPUT', 'summary must be a non-empty string');
        }
        if (task.status === 'cancelled') {
          throw new BridgeError('TASK_CANCELLED', `Task ${task.task_id} is cancelled`, 409);
        }
        if (task.status === 'completed') {
          return toolResult({
            ok: true,
            duplicate: true,
            task: publicTask(task),
          });
        }
        const taskAllowTextOnly = task.allow_text_only === true;
        const taskExpectedOutputs = Number.isInteger(task.expected_output_count)
          ? task.expected_output_count
          : (taskAllowTextOnly ? 0 : task.inputs.length);

        if (args.allow_text_only === true && !taskAllowTextOnly) {
          throw new BridgeError(
            'OUTPUT_POLICY_OVERRIDE_DENIED',
            'allow_text_only cannot be enabled at complete_task; it must be set when creating the task.',
            409,
          );
        }
        if (args.expected_output_count !== undefined) {
          if (!Number.isInteger(args.expected_output_count) || args.expected_output_count < 0) {
            throw new BridgeError('INVALID_INPUT', 'expected_output_count must be an integer >= 0');
          }
          if (args.expected_output_count < taskExpectedOutputs) {
            throw new BridgeError(
              'OUTPUT_POLICY_OVERRIDE_DENIED',
              `expected_output_count (${args.expected_output_count}) cannot be less than task requirement (${taskExpectedOutputs}).`,
              409,
            );
          }
        }
        for (const out of task.outputs) {
          if (!existsSync(out.path)) {
            throw new BridgeError(
              'OUTPUT_MISSING_ON_DISK',
              `Verified output #${out.image_index} missing on disk`,
              500,
            );
          }
        }
        const outputCount = task.outputs.length;
        if (outputCount < taskExpectedOutputs) {
          throw new BridgeError(
            'OUTPUTS_INCOMPLETE',
            `Expected ${taskExpectedOutputs} verified output image(s), got ${outputCount}`,
            409,
          );
        }
        if (taskExpectedOutputs > 0) {
          const present = new Set(task.outputs.map((o) => o.image_index));
          const missing = [];
          for (let i = 1; i <= taskExpectedOutputs; i += 1) {
            if (!present.has(i)) missing.push(i);
          }
          if (missing.length > 0) {
            throw new BridgeError(
              'OUTPUT_INDEX_MISSING',
              `Missing required output image_index value(s): ${missing.join(', ')}`,
              409,
            );
          }
        }
        task.status = 'completed';
        task.completed_at = new Date().toISOString();
        task.summary = args.summary.trim();
        store.persist();
        logEvent('task_completed', { task_id: task.task_id, outputs: outputCount });
        return toolResult({ ok: true, task: publicTask(task) });
      }

      if (name === 'fail_task') {
        const task = getTaskOrThrow(args.task_id);
        if (typeof args.reason !== 'string' || !args.reason.trim()) {
          throw new BridgeError('INVALID_INPUT', 'reason must be a non-empty string');
        }
        if (task.status === 'completed' || task.status === 'cancelled') {
          throw new BridgeError(
            'TASK_TERMINAL',
            `Cannot fail task in terminal status ${task.status}`,
            409,
          );
        }
        task.status = 'failed';
        task.failed_at = new Date().toISOString();
        task.fail_reason = args.reason.trim().slice(0, 2000);
        task.retryable = args.retryable === true;
        store.persist();
        logEvent('task_failed', { task_id: task.task_id, retryable: task.retryable });
        return toolResult({ ok: true, task: publicTask(task) });
      }

      throw new BridgeError('UNKNOWN_TOOL', `Unknown tool: ${String(name)}`, 400);
    } catch (err) {
      if (err instanceof BridgeError) {
        return toolError(err.code, err.message);
      }
      logEvent('tool_call_error', { tool: String(name), error: err?.name || 'Error' });
      return toolError('INTERNAL_ERROR', 'Tool execution failed');
    }
  }

  async function handleMcpPost(req, res) {
    const start = Date.now();
    const protocolHeader = req.headers['mcp-protocol-version'];
    const extraHeaders =
      typeof protocolHeader === 'string' && protocolHeader
        ? { 'MCP-Protocol-Version': protocolHeader }
        : {};

    if (!checkBearerToken(req.headers.authorization, mcpLoopbackToken)) {
      logEvent('mcp_http', { method: 'auth_check', status: 401, ms: Date.now() - start });
      res.writeHead(401, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    let msg;
    try {
      msg = await readJsonBody(req, MAX_MCP_BODY_BYTES);
    } catch (err) {
      const code = err instanceof BridgeError && err.status === 413 ? -32600 : -32700;
      logEvent('mcp_http', { method: 'parse_error', status: 400, ms: Date.now() - start });
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code, message: err.message } }, extraHeaders);
      return;
    }

    if (
      !msg ||
      typeof msg !== 'object' ||
      Array.isArray(msg) ||
      msg.jsonrpc !== '2.0' ||
      typeof msg.method !== 'string'
    ) {
      sendJson(
        res,
        400,
        { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } },
        extraHeaders,
      );
      return;
    }

    const { id, method, params } = msg;
    if (method === 'server/discover') {
      logEvent('mcp_rpc', { method, status: 200, rpc_error: -32601, ms: Date.now() - start });
      sendJson(
        res,
        200,
        { jsonrpc: '2.0', id: id ?? null, error: { code: -32601, message: 'Method not found' } },
        extraHeaders,
      );
      return;
    }
    if (id === undefined) {
      logEvent('mcp_notify', { method, status: 202, ms: Date.now() - start });
      res.writeHead(202, { 'Cache-Control': 'no-store', ...extraHeaders });
      res.end();
      return;
    }

    try {
      let result;
      if (method === 'initialize') {
        const version =
          typeof params?.protocolVersion === 'string' && params.protocolVersion
            ? params.protocolVersion
            : '2025-06-18';
        result = {
          protocolVersion: version,
          capabilities: { tools: {}, events: {} },
          serverInfo: { name: 'gd-dot-bridge', version: '1.0.0' },
          instructions: INSTRUCTIONS,
        };
      } else if (method === 'ping') {
        result = {};
      } else if (method === 'tools/list') {
        result = { tools: TOOL_CATALOG };
      } else if (method === 'tools/call') {
        result = handleToolCall(params);
      } else if (method === 'events/list') {
        result = { events: EVENT_CATALOG };
      } else if (method === 'events/subscribe') {
        result = await handleSubscribe(params);
      } else if (method === 'events/unsubscribe') {
        result = handleUnsubscribe(params);
      } else {
        throw new WebhookRpcError(-32601, `Method not found: ${method}`);
      }
      logEvent('mcp_rpc', {
        method,
        tool: method === 'tools/call' ? String(params?.name || '') : undefined,
        status: 200,
        ms: Date.now() - start,
      });
      sendJson(res, 200, { jsonrpc: '2.0', id, result }, extraHeaders);
    } catch (err) {
      const rpcErr =
        err instanceof WebhookRpcError ? err : new WebhookRpcError(-32603, 'Internal error');
      const errorObj = { code: rpcErr.code, message: rpcErr.message };
      if (rpcErr.data !== undefined) errorObj.data = rpcErr.data;
      logEvent('mcp_rpc', { method, status: 200, rpc_error: rpcErr.code, ms: Date.now() - start });
      sendJson(res, 200, { jsonrpc: '2.0', id, error: errorObj }, extraHeaders);
    }
  }

  async function handleCreateTask(req, res) {
    const body = await readJsonBody(req, MAX_API_BODY_BYTES);
    const instruction = typeof body?.instruction === 'string' ? body.instruction.trim() : '';
    if (!instruction) {
      throw new BridgeError('INVALID_INPUT', 'instruction must be a non-empty string');
    }
    const channel =
      typeof body?.channel === 'string' && body.channel.trim() ? body.channel.trim() : 'default';
    const taskType =
      typeof body?.task_type === 'string' && body.task_type.trim()
        ? body.task_type.trim()
        : 'image_edit';
    const idempotencyKey =
      typeof body?.idempotency_key === 'string' && body.idempotency_key.trim()
        ? body.idempotency_key.trim()
        : null;
    const metadata =
      body?.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
        ? body.metadata
        : {};
    const imagePaths = Array.isArray(body?.image_paths) ? body.image_paths : [];
    if (imagePaths.some((p) => typeof p !== 'string' || !p.trim())) {
      throw new BridgeError('INVALID_INPUT', 'image_paths must be an array of file paths');
    }
    if (body?.allow_text_only !== undefined && typeof body.allow_text_only !== 'boolean') {
      throw new BridgeError('INVALID_INPUT', 'allow_text_only must be a boolean');
    }
    const allowTextOnly = body?.allow_text_only === true;
    let expectedOutputCount;
    if (body?.expected_output_count !== undefined && body?.expected_output_count !== null) {
      if (!Number.isInteger(body.expected_output_count) || body.expected_output_count < 0) {
        throw new BridgeError('INVALID_INPUT', 'expected_output_count must be an integer >= 0');
      }
      if (!allowTextOnly && imagePaths.length > 0 && body.expected_output_count === 0) {
        throw new BridgeError(
          'INVALID_INPUT',
          'expected_output_count cannot be 0 for image tasks unless allow_text_only=true',
        );
      }
      expectedOutputCount = body.expected_output_count;
    } else {
      expectedOutputCount = allowTextOnly ? 0 : imagePaths.length;
    }

    if (idempotencyKey) {
      const existing = Object.values(store.state.tasks).find(
        (t) => t.idempotency_key === idempotencyKey,
      );
      if (existing) {
        sendJson(res, 200, {
          ok: true,
          duplicate: true,
          task: publicTask(existing),
          deliveries: store.state.deliveries.filter((d) => d.task_id === existing.task_id),
        });
        return;
      }
    }

    const nowMs = Date.now();
    const taskId = `task_${nowMs}_${randomBytes(3).toString('hex')}`;
    const inputDir = store.getTaskInputDir(taskId);
    const inputs = [];
    for (let i = 0; i < imagePaths.length; i += 1) {
      const src = resolve(imagePaths[i]);
      const base = join(inputDir, String(i + 1));
      const prepared = prepareInputImage(src, base);
      inputs.push({
        image_index: i + 1,
        filename: src.split(/[\\/]/).pop() || `image_${i + 1}.${prepared.ext}`,
        mime_type: prepared.mimeType,
        ext: prepared.ext,
        width: prepared.width,
        height: prepared.height,
        size_bytes: prepared.sizeBytes,
        sha256: prepared.sha256,
        compressed: prepared.compressed,
        original_size_bytes: prepared.originalSizeBytes,
        original_sha256: prepared.originalSha256,
        path: prepared.path,
      });
    }

    const task = {
      task_id: taskId,
      task_type: taskType,
      channel,
      instruction,
      metadata,
      idempotency_key: idempotencyKey,
      status: 'pending',
      created_at: new Date(nowMs).toISOString(),
      claimed_at: null,
      completed_at: null,
      failed_at: null,
      cancelled_at: null,
      summary: null,
      fail_reason: null,
      retryable: null,
      inputs,
      expected_output_count: expectedOutputCount,
      allow_text_only: allowTextOnly,
      outputs: [],
      progress: [],
    };
    store.state.tasks[taskId] = task;
    store.persist();
    logEvent('task_created', { task_id: taskId, channel, inputs: inputs.length });

    const { eventId, deliveries } = await dispatchTaskCreated(task);
    const warnings = [];
    if (deliveries.length === 0) {
      warnings.push('NO_ACTIVE_SUBSCRIPTION');
    } else if (deliveries.some((d) => !d.ok)) {
      warnings.push('WEBHOOK_DELIVERY_FAILED');
    }
    const payload = {
      ok: true,
      event_id: eventId,
      active_subscriptions: getStats().active_subscriptions,
      delivered_count: deliveries.length,
      deliveries,
      warnings,
      task: publicTask(task),
    };
    if (deliveries.length === 0) {
      payload.subscription_warning =
        'No active task.created subscription for this channel; ask Dot to re-subscribe before waiting.';
    }
    sendJson(res, 200, payload);
  }

  async function handleExportOutputs(req, res, taskId) {
    const task = getTaskOrThrow(taskId);
    const body = await readJsonBody(req, MAX_API_BODY_BYTES);
    const destDir = typeof body?.dest_dir === 'string' && body.dest_dir.trim() ? resolve(body.dest_dir.trim()) : '';
    if (!destDir) {
      throw new BridgeError('INVALID_INPUT', 'dest_dir must be a non-empty directory path');
    }
    mkdirSync(destDir, { recursive: true });
    const exported = [];
    for (const out of task.outputs) {
      if (!existsSync(out.path)) {
        throw new BridgeError('OUTPUT_MISSING_ON_DISK', `Output #${out.image_index} missing`, 500);
      }
      const outName = `${task.task_id}_out_${String(out.image_index).padStart(2, '0')}.${out.ext}`;
      const dstPath = join(destDir, outName);
      copyFileSync(out.path, dstPath);
      const copiedBuf = readFileSync(dstPath);
      const copiedSha = sha256Hex(copiedBuf);
      if (copiedSha !== out.sha256) {
        throw new BridgeError('EXPORT_SHA_MISMATCH', `Export verification failed for ${outName}`, 500);
      }
      exported.push({
        image_index: out.image_index,
        path: dstPath,
        mime_type: out.mime_type,
        width: out.width,
        height: out.height,
        size_bytes: copiedBuf.length,
        sha256: copiedSha,
      });
    }
    sendJson(res, 200, {
      ok: true,
      task_id: task.task_id,
      dest_dir: destDir,
      count: exported.length,
      files: exported,
    });
  }

  async function handleApiRequest(req, res, reqUrl) {
    if (!checkBearerToken(req.headers.authorization, apiToken)) {
      sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: 'Invalid API token' });
      return;
    }

    const pathname = reqUrl.pathname;
    if (pathname === '/api/state' && req.method === 'GET') {
      store.cleanupExpiredStaging();
      sendJson(res, 200, store.maskState());
      return;
    }
    if (pathname === '/api/tasks' && req.method === 'POST') {
      await handleCreateTask(req, res);
      return;
    }
    if (pathname === '/api/tasks' && req.method === 'GET') {
      const statusFilter = reqUrl.searchParams.get('status') || 'all';
      const channelFilter = reqUrl.searchParams.get('channel');
      let list = Object.values(store.state.tasks);
      if (channelFilter) list = list.filter((t) => t.channel === channelFilter);
      if (statusFilter === 'open') {
        list = list.filter((t) => t.status === 'pending' || t.status === 'claimed');
      } else if (statusFilter !== 'all') {
        list = list.filter((t) => t.status === statusFilter);
      }
      list.sort((a, b) => b.created_at.localeCompare(a.created_at));
      sendJson(res, 200, { ok: true, count: list.length, tasks: list.map(publicTask) });
      return;
    }

    const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskMatch && req.method === 'GET') {
      const task = getTaskOrThrow(decodeURIComponent(taskMatch[1]));
      sendJson(res, 200, {
        ok: true,
        task: publicTask(task),
        deliveries: store.state.deliveries.filter((d) => d.task_id === task.task_id),
      });
      return;
    }

    const actionMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/(export|cancel|redeliver)$/);
    if (actionMatch && req.method === 'POST') {
      const taskId = decodeURIComponent(actionMatch[1]);
      const action = actionMatch[2];
      if (action === 'export') {
        await handleExportOutputs(req, res, taskId);
        return;
      }
      const task = getTaskOrThrow(taskId);
      if (action === 'cancel') {
        if (task.status === 'completed') {
          throw new BridgeError('TASK_TERMINAL', 'Cannot cancel a completed task', 409);
        }
        task.status = 'cancelled';
        task.cancelled_at = new Date().toISOString();
        store.persist();
        logEvent('task_cancelled', { task_id: task.task_id });
        sendJson(res, 200, { ok: true, task: publicTask(task) });
        return;
      }
      if (action === 'redeliver') {
        if (task.status === 'cancelled' || task.status === 'completed') {
          throw new BridgeError('TASK_TERMINAL', `Cannot redeliver task in status ${task.status}`, 409);
        }
        const { eventId, deliveries } = await dispatchTaskCreated(task);
        sendJson(res, 200, {
          ok: true,
          task_id: task.task_id,
          event_id: eventId,
          delivered_count: deliveries.length,
          deliveries,
        });
        return;
      }
    }

    sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'API route not found' });
  }

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = reqUrl.pathname;

    if (pathname === '/mcp') {
      if (req.method === 'POST') {
        void handleMcpPost(req, res).catch((err) => {
          logEvent('mcp_unhandled', { error: err?.name || 'Error' });
          if (!res.headersSent) {
            sendJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
          } else {
            res.end();
          }
        });
        return;
      }
      if (req.method === 'GET') {
        res.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (req.method === 'DELETE') {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      res.writeHead(405, { Allow: 'POST, DELETE', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (pathname === '/healthz' && req.method === 'GET') {
      store.cleanupExpiredStaging();
      sendJson(res, 200, { ok: true, ...getStats() });
      return;
    }

    if (pathname.startsWith('/api/')) {
      void handleApiRequest(req, res, reqUrl).catch((err) => {
        if (err instanceof BridgeError) {
          sendJson(res, err.status, { ok: false, code: err.code, message: err.message });
          return;
        }
        logEvent('api_unhandled', { error: err?.name || 'Error' });
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, code: 'INTERNAL_ERROR', message: 'Internal error' });
        }
      });
      return;
    }

    sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'Not found' });
  });

  return {
    server,
    store,
    listen: () =>
      new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', rejectListen);
          resolveListen(server.address());
        });
      }),
    close: () =>
      new Promise((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.BRIDGE_PORT || 8790);
  const dataDir =
    process.env.BRIDGE_DATA_DIR || join(dirname(dirname(fileURLToPath(import.meta.url))), 'data');
  const mcpLoopbackToken = process.env.MCP_LOOPBACK_TOKEN || '';
  const apiToken = process.env.BRIDGE_API_TOKEN || '';
  const allowLocalWebhook = process.env.BRIDGE_ALLOW_LOCAL_WEBHOOK === '1';

  const app = createBridgeServer({
    port,
    dataDir,
    allowLocalWebhook,
    mcpLoopbackToken,
    apiToken,
  });
  app
    .listen()
    .then((addr) => {
      logEvent('listening', {
        mcp: `http://127.0.0.1:${addr.port}/mcp`,
        mcp_auth: mcpLoopbackToken ? 'bearer' : 'loopback-open',
        api_auth: apiToken ? 'bearer' : 'loopback-open',
        proxy: process.env.HTTPS_PROXY || process.env.https_proxy ? 'env' : 'none',
      });
    })
    .catch((err) => {
      console.error('Failed to start gd-dot-bridge:', err);
      process.exit(1);
    });
}
