import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

function loadDotEnv() {
  const envPath = join(dirname(dirname(fileURLToPath(import.meta.url))), '.env');
  if (!existsSync(envPath)) return {};
  const map = {};
  const lines = readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    let val = trimmed.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    map[key] = val;
  }
  return map;
}

const fileEnv = loadDotEnv();
const BRIDGE_URL = (process.env.BRIDGE_URL || fileEnv.BRIDGE_URL || 'http://127.0.0.1:8790').replace(
  /\/+$/,
  '',
);
const BRIDGE_API_TOKEN = process.env.BRIDGE_API_TOKEN || fileEnv.BRIDGE_API_TOKEN || '';

const TOOLS = [
  {
    name: 'dot_submit_task',
    description:
      'Submit a task (with optional local PNG/JPEG image paths) to gd-dot-bridge and wake Dot via MCP Events.',
    inputSchema: {
      type: 'object',
      properties: {
        instruction: { type: 'string', description: 'Clear instruction for Dot.' },
        image_paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional absolute paths to local PNG/JPEG input images.',
        },
        task_type: { type: 'string', description: 'Defaults to image_edit.' },
        channel: { type: 'string', description: 'Defaults to default.' },
        idempotency_key: { type: 'string', description: 'Optional deduplication key.' },
        expected_output_count: {
          type: 'integer',
          minimum: 0,
          description: 'Required number of verified output images (defaults to image_paths.length unless allow_text_only=true).',
        },
        allow_text_only: {
          type: 'boolean',
          description: 'Set true only when the task is allowed to complete with zero output images.',
        },
        metadata: { type: 'object', description: 'Optional caller metadata.' },
      },
      required: ['instruction'],
      additionalProperties: false,
    },
  },
  {
    name: 'dot_get_task',
    description: 'Get full status, progress, inputs, outputs, and webhook deliveries for a task_id.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'dot_list_tasks',
    description: 'List tasks from gd-dot-bridge filtered by status or channel.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['pending', 'claimed', 'completed', 'failed', 'cancelled', 'open', 'all'],
        },
        channel: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dot_wait_task',
    description:
      'Poll a task every 3 seconds until it reaches completed/failed/cancelled or timeout_seconds elapses (max 120s).',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        timeout_seconds: { type: 'integer', minimum: 3, maximum: 120 },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'dot_export_outputs',
    description:
      'Copy all SHA-256 verified output images of a task to dest_dir and re-verify their SHA-256 digests.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        dest_dir: { type: 'string' },
      },
      required: ['task_id', 'dest_dir'],
      additionalProperties: false,
    },
  },
  {
    name: 'dot_cancel_task',
    description: 'Cancel a non-completed task.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
];

async function apiRequest(method, path, body) {
  const headers = {};
  if (BRIDGE_API_TOKEN) {
    headers.Authorization = `Bearer ${BRIDGE_API_TOKEN}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${BRIDGE_URL}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`HTTP ${res.status}: non-JSON response`);
  }
  if (!res.ok) {
    const code = json?.code || `HTTP_${res.status}`;
    const msg = json?.message || text.slice(0, 200);
    throw new Error(`${code}: ${msg}`);
  }
  return json;
}

function writeMsg(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function handleToolCall(name, args = {}) {
  if (name === 'dot_submit_task') {
    return apiRequest('POST', '/api/tasks', args);
  }
  if (name === 'dot_get_task') {
    return apiRequest('GET', `/api/tasks/${encodeURIComponent(args.task_id)}`);
  }
  if (name === 'dot_list_tasks') {
    const qs = new URLSearchParams();
    if (args.status) qs.set('status', args.status);
    if (args.channel) qs.set('channel', args.channel);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiRequest('GET', `/api/tasks${suffix}`);
  }
  if (name === 'dot_wait_task') {
    const timeoutSec = Math.min(Math.max(Number(args.timeout_seconds || 60), 3), 120);
    const deadline = Date.now() + timeoutSec * 1000;
    let last = null;
    while (true) {
      last = await apiRequest('GET', `/api/tasks/${encodeURIComponent(args.task_id)}`);
      const status = last?.task?.status;
      if (status === 'completed' || status === 'failed' || status === 'cancelled') {
        return { ...last, timed_out: false };
      }
      if (Date.now() >= deadline) {
        return { ...last, timed_out: true };
      }
      await sleep(Math.min(3000, Math.max(200, deadline - Date.now())));
    }
  }
  if (name === 'dot_export_outputs') {
    return apiRequest('POST', `/api/tasks/${encodeURIComponent(args.task_id)}/export`, {
      dest_dir: args.dest_dir,
    });
  }
  if (name === 'dot_cancel_task') {
    return apiRequest('POST', `/api/tasks/${encodeURIComponent(args.task_id)}/cancel`, {});
  }
  throw new Error(`Unknown tool: ${name}`);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  void (async () => {
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const { id, method, params } = msg;
    if (id === undefined) {
      return;
    }
    try {
      if (method === 'initialize') {
        const version =
          typeof params?.protocolVersion === 'string' && params.protocolVersion
            ? params.protocolVersion
            : '2025-06-18';
        writeMsg({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: version,
            capabilities: { tools: {} },
            serverInfo: { name: 'gd-dot-bridge-stdio', version: '1.0.0' },
          },
        });
        return;
      }
      if (method === 'ping') {
        writeMsg({ jsonrpc: '2.0', id, result: {} });
        return;
      }
      if (method === 'tools/list') {
        writeMsg({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      }
      if (method === 'tools/call') {
        try {
          const out = await handleToolCall(params?.name, params?.arguments ?? {});
          writeMsg({
            jsonrpc: '2.0',
            id,
            result: {
              structuredContent: out,
              content: [{ type: 'text', text: JSON.stringify(out) }],
            },
          });
        } catch (err) {
          const msgText = err instanceof Error ? err.message : String(err);
          writeMsg({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: msgText }],
            },
          });
        }
        return;
      }
      writeMsg({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      process.stderr.write(`[gd-mcp-stdio] error: ${err?.message || err}\n`);
      writeMsg({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } });
    }
  })();
});
