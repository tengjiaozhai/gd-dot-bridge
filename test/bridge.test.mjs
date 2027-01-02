import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { createBridgeServer } from '../src/bridge-server.mjs';
import { inspectImageBuffer, prepareInputImage, sha256Hex } from '../src/image-utils.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STDIO_SCRIPT = join(dirname(HERE), 'src', 'gd-mcp-stdio.mjs');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makePng(width, height, { noisy = false } = {}) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  if (noisy) {
    for (let y = 0; y < height; y += 1) {
      const base = y * rowLen;
      raw[base] = 0;
      const noise = randomBytes(width * 3);
      noise.copy(raw, base + 1);
    }
  } else {
    for (let y = 0; y < height; y += 1) {
      const base = y * rowLen;
      raw[base] = 0;
      for (let x = 0; x < width; x += 1) {
        raw[base + 1 + x * 3] = (x * 7) % 256;
        raw[base + 1 + x * 3 + 1] = (y * 13) % 256;
        raw[base + 1 + x * 3 + 2] = 128;
      }
    }
  }
  const idat = deflateSync(raw, { level: noisy ? 0 : 6 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function verifyWebhook(headers, rawBody, secret) {
  const msgId = headers['webhook-id'];
  const ts = headers['webhook-timestamp'];
  const sig = headers['webhook-signature'];
  assert.ok(msgId && ts && sig && headers['x-mcp-subscription-id']);
  const expected =
    'v1,' +
    createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
      .update(`${msgId}.${ts}.${rawBody}`)
      .digest('base64');
  assert.equal(sig, expected);
}

async function mcpRpc(baseUrl, method, params, { id = 1, token = '', notification = false } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const payload = notification
    ? { jsonrpc: '2.0', method, params }
    : { jsonrpc: '2.0', id, method, params };
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function apiJson(baseUrl, method, path, { token = '', body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return { status: res.status, body: json };
}

function startStdioClient(bridgeUrl, apiToken) {
  const child = spawn(process.execPath, [STDIO_SCRIPT], {
    env: { ...process.env, BRIDGE_URL: bridgeUrl, BRIDGE_API_TOKEN: apiToken },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    const entry = pending.get(msg.id);
    if (entry) {
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  });
  let nextId = 1;
  return {
    call(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`stdio timeout for ${method}`)), 15_000);
        pending.set(id, {
          resolve: (m) => {
            clearTimeout(t);
            resolve(m);
          },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    close() {
      child.stdin.end();
      child.kill();
    },
  };
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), 'gd-dot-bridge-test-'));
  const dataDir = join(workDir, 'data');
  const exportDir = join(workDir, 'export');
  const mcpToken = randomBytes(16).toString('hex');
  const apiToken = randomBytes(16).toString('hex');
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  let challengeMode = 'bad';
  const receivedEvents = [];

  const mockWebhook = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      verifyWebhook(req.headers, raw, secret);
      const data = JSON.parse(raw);
      if (data.type === 'verification') {
        const ch = challengeMode === 'good' ? data.challenge : 'bad';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ challenge: ch }));
        return;
      }
      receivedEvents.push(data);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  let bridge = null;
  let stdio = null;
  try {
    // Test 1: image utils (PNG, invalid bytes, >4 MiB auto-compression on macOS)
    const smallPng = makePng(64, 48);
    const smallPngPath = join(workDir, 'small.png');
    writeFileSync(smallPngPath, smallPng);
    const smallMeta = inspectImageBuffer(smallPng);
    assert.equal(smallMeta.mimeType, 'image/png');
    assert.equal(smallMeta.width, 64);
    assert.equal(smallMeta.height, 48);
    assert.throws(() => inspectImageBuffer(Buffer.from('not an image')), /PNG and JPEG/);

    let smallJpgPath = join(workDir, 'small.jpg');
    if (process.platform === 'darwin') {
      execFileSync('/usr/bin/sips', ['-s', 'format', 'jpeg', smallPngPath, '--out', smallJpgPath], {
        stdio: 'pipe',
      });
      const jpgMeta = inspectImageBuffer(readFileSync(smallJpgPath));
      assert.equal(jpgMeta.mimeType, 'image/jpeg');
      assert.equal(jpgMeta.width, 64);
      assert.equal(jpgMeta.height, 48);

      // Build >4 MiB noisy PNG to exercise auto-compression path
      const hugePng = makePng(1400, 1200, { noisy: true });
      assert.ok(hugePng.length > 4 * 1024 * 1024, `expected >4 MiB PNG, got ${hugePng.length}`);
      const hugePath = join(workDir, 'huge.png');
      const hugeOrigSha = sha256Hex(hugePng);
      writeFileSync(hugePath, hugePng);
      const cmpMeta = prepareInputImage(hugePath, join(workDir, 'huge_prepared'));
      assert.equal(cmpMeta.compressed, true);
      assert.ok(cmpMeta.sizeBytes <= Math.floor(3.5 * 1024 * 1024));
      assert.equal(sha256Hex(readFileSync(hugePath)), hugeOrigSha, 'original must remain untouched');
      assert.equal(cmpMeta.mimeType, 'image/jpeg');
    } else {
      smallJpgPath = smallPngPath;
    }

    // Start mock webhook + bridge server
    await new Promise((r) => mockWebhook.listen(0, '127.0.0.1', r));
    const webhookUrl = `http://127.0.0.1:${mockWebhook.address().port}/hook`;

    bridge = createBridgeServer({
      port: 0,
      dataDir,
      allowLocalWebhook: true,
      mcpLoopbackToken: mcpToken,
      apiToken,
    });
    const addr = await bridge.listen();
    let baseUrl = `http://127.0.0.1:${addr.port}`;

    // Test 2: auth enforcement, handshake, 9 tools, event catalog
    const unauth = await mcpRpc(baseUrl, 'initialize', {});
    assert.equal(unauth.status, 401);
    const unauthApi = await apiJson(baseUrl, 'GET', '/api/state');
    assert.equal(unauthApi.status, 401);

    const disc = await mcpRpc(baseUrl, 'server/discover', {}, { token: mcpToken });
    assert.equal(disc.body.error.code, -32601);
    const init = await mcpRpc(
      baseUrl,
      'initialize',
      { protocolVersion: '2025-06-18', capabilities: {} },
      { token: mcpToken },
    );
    assert.deepEqual(init.body.result.capabilities, { tools: {}, events: {} });
    const notify = await mcpRpc(baseUrl, 'notifications/initialized', {}, { token: mcpToken, notification: true });
    assert.equal(notify.status, 202);
    const toolsList = await mcpRpc(baseUrl, 'tools/list', {}, { token: mcpToken });
    assert.equal(toolsList.body.result.tools.length, 9);
    const eventsList = await mcpRpc(baseUrl, 'events/list', {}, { token: mcpToken });
    assert.equal(eventsList.body.result.events[0].name, 'task.created');

    // Test 3: challenge failure rejected, good challenge saved
    challengeMode = 'bad';
    const badSub = await mcpRpc(
      baseUrl,
      'events/subscribe',
      {
        name: 'task.created',
        arguments: { channel: 'default' },
        delivery: { mode: 'webhook', url: webhookUrl, secret },
      },
      { token: mcpToken },
    );
    assert.equal(badSub.body.error.code, -32015);

    challengeMode = 'good';
    const goodSub = await mcpRpc(
      baseUrl,
      'events/subscribe',
      {
        name: 'task.created',
        arguments: { channel: 'default' },
        delivery: { mode: 'webhook', url: webhookUrl, secret },
      },
      { token: mcpToken },
    );
    assert.ok(goodSub.body.result.id.startsWith('sub_'));

    // Test 4: multi-image submit + idempotency + signed webhook
    const img2 = makePng(90, 90);
    const img2Path = join(workDir, 'img2.png');
    writeFileSync(img2Path, img2);
    const create1 = await apiJson(baseUrl, 'POST', '/api/tasks', {
      token: apiToken,
      body: {
        instruction: 'Translate labels to English',
        image_paths: [smallPngPath, img2Path],
        idempotency_key: 'idem-001',
      },
    });
    assert.equal(create1.status, 200);
    assert.equal(create1.body.delivered_count, 1);
    assert.equal(create1.body.task.input_count, 2);
    assert.equal(create1.body.task.expected_output_count, 2);
    assert.equal(create1.body.task.allow_text_only, false);
    const taskId = create1.body.task.task_id;

    const createDup = await apiJson(baseUrl, 'POST', '/api/tasks', {
      token: apiToken,
      body: {
        instruction: 'Translate labels to English',
        image_paths: [smallPngPath, img2Path],
        idempotency_key: 'idem-001',
      },
    });
    assert.equal(createDup.body.duplicate, true);
    assert.equal(createDup.body.task.task_id, taskId);
    assert.equal(receivedEvents.length, 1);
    assert.equal(receivedEvents[0].data.task_id, taskId);
    assert.equal(receivedEvents[0].data.input_count, 2);
    assert.equal(receivedEvents[0].data.expected_output_count, 2);
    assert.equal(receivedEvents[0].data.allow_text_only, false);

    // Test 5: claim_task防重, get_task_image, get_task_image_chunk lossless restore
    const c1 = await mcpRpc(
      baseUrl,
      'tools/call',
      { name: 'claim_task', arguments: { task_id: taskId } },
      { token: mcpToken },
    );
    assert.equal(c1.body.result.structuredContent.claimed, true);
    const c2 = await mcpRpc(
      baseUrl,
      'tools/call',
      { name: 'claim_task', arguments: { task_id: taskId } },
      { token: mcpToken },
    );
    assert.equal(c2.body.result.structuredContent.claimed, false);
    assert.equal(c2.body.result.structuredContent.already_claimed, true);

    const imgResp = await mcpRpc(
      baseUrl,
      'tools/call',
      { name: 'get_task_image', arguments: { task_id: taskId, image_index: 1 } },
      { token: mcpToken },
    );
    const imgBlock = imgResp.body.result.content.find((b) => b.type === 'image');
    assert.ok(imgBlock);
    assert.equal(imgBlock.mimeType, 'image/png');
    assert.equal(sha256Hex(Buffer.from(imgBlock.data, 'base64')), sha256Hex(smallPng));

    const chunkResp = await mcpRpc(
      baseUrl,
      'tools/call',
      { name: 'get_task_image_chunk', arguments: { task_id: taskId, image_index: 1, chunk_index: 0 } },
      { token: mcpToken },
    );
    assert.equal(
      sha256Hex(Buffer.from(chunkResp.body.result.structuredContent.data_base64, 'base64')),
      sha256Hex(smallPng),
    );

    // Test 6: complete_task rejected when no verified outputs
    const earlyComplete = await mcpRpc(
      baseUrl,
      'tools/call',
      { name: 'complete_task', arguments: { task_id: taskId, summary: 'premature' } },
      { token: mcpToken },
    );
    assert.equal(earlyComplete.body.result.isError, true);

    // Test 7: out-of-order multi-chunk upload + duplicate chunk + bad sha rejection + oversize chunk rejection
    const resultPng = makePng(240, 200, { noisy: true });
    const chunkSize = 60 * 1024;
    const chunks = [];
    for (let off = 0; off < resultPng.length; off += chunkSize) {
      chunks.push(resultPng.subarray(off, Math.min(off + chunkSize, resultPng.length)));
    }
    assert.ok(chunks.length >= 2, `expected >=2 chunks, got ${chunks.length}`);
    const resultSha = sha256Hex(resultPng);

    // Oversize chunk (>128 KiB) rejected
    const tooBig = await mcpRpc(
      baseUrl,
      'tools/call',
      {
        name: 'stage_result_image_chunk',
        arguments: {
          task_id: taskId,
          image_index: 1,
          transfer_id: 'xfer_big',
          chunk_index: 0,
          total_chunks: 1,
          total_bytes: 130 * 1024,
          sha256: '0'.repeat(64),
          mime_type: 'image/png',
          data_base64: Buffer.alloc(130 * 1024, 1).toString('base64'),
        },
      },
      { token: mcpToken },
    );
    assert.equal(tooBig.body.result.isError, true);

    // Corrupted SHA rejected and staging cleaned
    const badSha = await mcpRpc(
      baseUrl,
      'tools/call',
      {
        name: 'stage_result_image_chunk',
        arguments: {
          task_id: taskId,
          image_index: 1,
          transfer_id: 'xfer_bad_sha',
          chunk_index: 0,
          total_chunks: 1,
          total_bytes: smallPng.length,
          sha256: 'f'.repeat(64),
          mime_type: 'image/png',
          data_base64: smallPng.toString('base64'),
        },
      },
      { token: mcpToken },
    );
    assert.equal(badSha.body.result.isError, true);
    assert.equal(existsSync(join(dataDir, 'staging', 'xfer_bad_sha')), false);

    // Upload real multi-chunk result out-of-order + duplicate chunk 1
    const uploadOrder = [chunks.length - 1, ...Array.from({ length: chunks.length - 1 }, (_, i) => i)];
    let finalRes;
    for (let idx = 0; idx < uploadOrder.length; idx += 1) {
      const ci = uploadOrder[idx];
      const r = await mcpRpc(
        baseUrl,
        'tools/call',
        {
          name: 'stage_result_image_chunk',
          arguments: {
            task_id: taskId,
            image_index: 1,
            transfer_id: 'xfer_good_1',
            chunk_index: ci,
            total_chunks: chunks.length,
            total_bytes: resultPng.length,
            sha256: resultSha,
            mime_type: 'image/png',
            data_base64: chunks[ci].toString('base64'),
          },
        },
        { token: mcpToken },
      );
      assert.equal(r.body.result.isError, undefined, JSON.stringify(r.body.result));
      finalRes = r.body.result.structuredContent;
      if (idx === 0) {
        // Re-send same chunk idempotently
        const dup = await mcpRpc(
          baseUrl,
          'tools/call',
          {
            name: 'stage_result_image_chunk',
            arguments: {
              task_id: taskId,
              image_index: 1,
              transfer_id: 'xfer_good_1',
              chunk_index: ci,
              total_chunks: chunks.length,
              total_bytes: resultPng.length,
              sha256: resultSha,
              mime_type: 'image/png',
              data_base64: chunks[ci].toString('base64'),
            },
          },
          { token: mcpToken },
        );
        assert.equal(dup.body.result.structuredContent.duplicate_chunk, true);
      }
    }
    assert.equal(finalRes.finalized, true);
    assert.equal(finalRes.output.sha256, resultSha);
    assert.equal(finalRes.output.width, 240);
    assert.equal(finalRes.output.height, 200);

    // Test 7b: 2-input task MUST NOT complete with only 1 output, nor allow caller overrides, nor accept index gap [1, 3]
    const premature1 = await mcpRpc(
      baseUrl,
      'tools/call',
      { name: 'complete_task', arguments: { task_id: taskId, summary: 'only 1 done' } },
      { token: mcpToken },
    );
    assert.equal(premature1.body.result.isError, true);
    assert.equal(premature1.body.result.structuredContent.code, 'OUTPUTS_INCOMPLETE');

    const bypassTextOnly = await mcpRpc(
      baseUrl,
      'tools/call',
      { name: 'complete_task', arguments: { task_id: taskId, summary: 'try bypass', allow_text_only: true } },
      { token: mcpToken },
    );
    assert.equal(bypassTextOnly.body.result.isError, true);
    assert.equal(bypassTextOnly.body.result.structuredContent.code, 'OUTPUT_POLICY_OVERRIDE_DENIED');

    const lowerExpected = await mcpRpc(
      baseUrl,
      'tools/call',
      { name: 'complete_task', arguments: { task_id: taskId, summary: 'try lower', expected_output_count: 1 } },
      { token: mcpToken },
    );
    assert.equal(lowerExpected.body.result.isError, true);
    assert.equal(lowerExpected.body.result.structuredContent.code, 'OUTPUT_POLICY_OVERRIDE_DENIED');

    // Upload image_index 3 (gap at index 2) -> must fail with OUTPUT_INDEX_MISSING
    const gapUpload = await mcpRpc(
      baseUrl,
      'tools/call',
      {
        name: 'stage_result_image_chunk',
        arguments: {
          task_id: taskId,
          image_index: 3,
          transfer_id: 'xfer_good_3',
          chunk_index: 0,
          total_chunks: 1,
          total_bytes: img2.length,
          sha256: sha256Hex(img2),
          mime_type: 'image/png',
          data_base64: img2.toString('base64'),
        },
      },
      { token: mcpToken },
    );
    assert.equal(gapUpload.body.result.structuredContent.finalized, true);
    const gapComplete = await mcpRpc(
      baseUrl,
      'tools/call',
      { name: 'complete_task', arguments: { task_id: taskId, summary: 'gap 1 and 3' } },
      { token: mcpToken },
    );
    assert.equal(gapComplete.body.result.isError, true);
    assert.equal(gapComplete.body.result.structuredContent.code, 'OUTPUT_INDEX_MISSING');

    // Upload missing image_index 2 -> now indices [1,2,3] satisfy 1..2 and complete succeeds
    const upload2 = await mcpRpc(
      baseUrl,
      'tools/call',
      {
        name: 'stage_result_image_chunk',
        arguments: {
          task_id: taskId,
          image_index: 2,
          transfer_id: 'xfer_good_2',
          chunk_index: 0,
          total_chunks: 1,
          total_bytes: img2.length,
          sha256: sha256Hex(img2),
          mime_type: 'image/png',
          data_base64: img2.toString('base64'),
        },
      },
      { token: mcpToken },
    );
    assert.equal(upload2.body.result.structuredContent.finalized, true);

    // Complete task
    const comp = await mcpRpc(
      baseUrl,
      'tools/call',
      { name: 'complete_task', arguments: { task_id: taskId, summary: 'done ok' } },
      { token: mcpToken },
    );
    assert.equal(comp.body.result.structuredContent.task.status, 'completed');

    // Test 7c: explicit expected_output_count=1 and allow_text_only=true at task creation
    const explicit1 = await apiJson(baseUrl, 'POST', '/api/tasks', {
      token: apiToken,
      body: {
        instruction: 'Combine two images into one collage',
        image_paths: [smallPngPath, img2Path],
        expected_output_count: 1,
      },
    });
    assert.equal(explicit1.body.task.expected_output_count, 1);
    const exp1Id = explicit1.body.task.task_id;
    const exp1Up = await mcpRpc(
      baseUrl,
      'tools/call',
      {
        name: 'stage_result_image_chunk',
        arguments: {
          task_id: exp1Id,
          image_index: 1,
          transfer_id: 'xfer_exp1_1',
          chunk_index: 0,
          total_chunks: 1,
          total_bytes: smallPng.length,
          sha256: sha256Hex(smallPng),
          mime_type: 'image/png',
          data_base64: smallPng.toString('base64'),
        },
      },
      { token: mcpToken },
    );
    assert.equal(exp1Up.body.result.structuredContent.finalized, true);
    const exp1Done = await mcpRpc(
      baseUrl,
      'tools/call',
      { name: 'complete_task', arguments: { task_id: exp1Id, summary: 'collage ready' } },
      { token: mcpToken },
    );
    assert.equal(exp1Done.body.result.structuredContent.task.status, 'completed');

    const textOnlyTask = await apiJson(baseUrl, 'POST', '/api/tasks', {
      token: apiToken,
      body: {
        instruction: 'Describe image only',
        image_paths: [smallPngPath],
        allow_text_only: true,
      },
    });
    assert.equal(textOnlyTask.body.task.expected_output_count, 0);
    assert.equal(textOnlyTask.body.task.allow_text_only, true);
    const textDone = await mcpRpc(
      baseUrl,
      'tools/call',
      { name: 'complete_task', arguments: { task_id: textOnlyTask.body.task.task_id, summary: 'text analysis' } },
      { token: mcpToken },
    );
    assert.equal(textDone.body.result.structuredContent.task.status, 'completed');

    const badZero = await apiJson(baseUrl, 'POST', '/api/tasks', {
      token: apiToken,
      body: {
        instruction: 'Invalid zero expected without allow_text_only',
        image_paths: [smallPngPath],
        expected_output_count: 0,
      },
    });
    assert.equal(badZero.status, 400);

    // Test 8: restart persistence
    await bridge.close();
    bridge = createBridgeServer({
      port: 0,
      dataDir,
      allowLocalWebhook: true,
      mcpLoopbackToken: mcpToken,
      apiToken,
    });
    const addr2 = await bridge.listen();
    baseUrl = `http://127.0.0.1:${addr2.port}`;

    const maskedState = await apiJson(baseUrl, 'GET', '/api/state', { token: apiToken });
    assert.ok(!JSON.stringify(maskedState.body).includes(secret));
    assert.equal(maskedState.body.tasks[taskId].status, 'completed');
    assert.equal(Object.keys(maskedState.body.subscriptions).length, 1);

    // Test 9: real gd-mcp-stdio.mjs child process
    stdio = startStdioClient(baseUrl, apiToken);
    const sInit = await stdio.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    assert.equal(sInit.result.serverInfo.name, 'gd-dot-bridge-stdio');
    const sTools = await stdio.call('tools/list', {});
    assert.equal(sTools.result.tools.length, 6);

    const sSubmit = await stdio.call('tools/call', {
      name: 'dot_submit_task',
      arguments: { instruction: 'stdio smoke', image_paths: [smallJpgPath] },
    });
    const stdioTaskId = sSubmit.result.structuredContent.task.task_id;
    const sGet = await stdio.call('tools/call', {
      name: 'dot_get_task',
      arguments: { task_id: stdioTaskId },
    });
    assert.equal(sGet.result.structuredContent.task.status, 'pending');

    const sExport = await stdio.call('tools/call', {
      name: 'dot_export_outputs',
      arguments: { task_id: taskId, dest_dir: exportDir },
    });
    assert.equal(sExport.result.structuredContent.count, 3);
    const exportedPath = sExport.result.structuredContent.files[0].path;
    assert.equal(sha256Hex(readFileSync(exportedPath)), resultSha);

    console.log('ALL 9 GD-DOT-BRIDGE TEST SUITES PASSED');

    // Test 10: P0+P1 hardening (7d default TTL, NO_ACTIVE_SUBSCRIPTION warning, webhook retry, stuck_claimed)
    let retryServer = null;
    let retryBridge = null;
    try {
      let attemptCount = 0;
      const seenEventIds = [];
      let responseMode = 'flaky';
      retryServer = createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          if (body.type === 'verification') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ challenge: body.challenge }));
            return;
          }
          attemptCount += 1;
          seenEventIds.push(body.eventId);
          if (responseMode === 'flaky' && attemptCount === 1) {
            res.writeHead(503);
            res.end('temporary');
            return;
          }
          if (responseMode === 'flaky' && attemptCount === 2) {
            res.writeHead(429);
            res.end('rate limited');
            return;
          }
          if (responseMode === 'bad400') {
            res.writeHead(400);
            res.end('bad request');
            return;
          }
          res.writeHead(200);
          res.end('ok');
        });
      });
      await new Promise((r) => retryServer.listen(0, '127.0.0.1', r));
      const retryUrl = `http://127.0.0.1:${retryServer.address().port}/hook`;
      const retryDataDir = join(workDir, 'retry-data');
      retryBridge = createBridgeServer({
        port: 0,
        dataDir: retryDataDir,
        allowLocalWebhook: true,
        mcpLoopbackToken: mcpToken,
        apiToken,
        webhookRetryDelaysMs: [5, 10, 15],
        stuckClaimedMs: 20,
      });
      const rAddr = await retryBridge.listen();
      const rBase = `http://127.0.0.1:${rAddr.port}`;

      // 10a: NO_ACTIVE_SUBSCRIPTION warning when submitting with 0 subs
      const noSub = await apiJson(rBase, 'POST', '/api/tasks', {
        token: apiToken,
        body: { instruction: 'No sub test', allow_text_only: true },
      });
      assert.equal(noSub.status, 200);
      assert.equal(noSub.body.delivered_count, 0);
      assert.ok(noSub.body.warnings.includes('NO_ACTIVE_SUBSCRIPTION'));
      assert.ok(noSub.body.subscription_warning);

      // 10b: default TTL is 7 days
      const subRes = await mcpRpc(
        rBase,
        'events/subscribe',
        {
          name: 'task.created',
          arguments: { channel: 'default' },
          delivery: { mode: 'webhook', url: retryUrl, secret },
        },
        { token: mcpToken },
      );
      const refreshMs = Date.parse(subRes.body.result.refreshBefore) - Date.now();
      assert.ok(refreshMs > 6.9 * 86_400_000 && refreshMs <= 7.01 * 86_400_000);

      // 10c: retryable 503 -> 429 -> 200 keeps same eventId across 3 attempts
      const flakyTask = await apiJson(rBase, 'POST', '/api/tasks', {
        token: apiToken,
        body: { instruction: 'Flaky webhook test', allow_text_only: true },
      });
      assert.equal(flakyTask.status, 200);
      assert.equal(attemptCount, 3);
      assert.equal(new Set(seenEventIds).size, 1);
      assert.equal(flakyTask.body.deliveries[0].ok, true);
      assert.equal(flakyTask.body.deliveries[0].attempts, 3);
      assert.equal(flakyTask.body.warnings.length, 0);

      // 10d: non-retryable 400 stops after 1 attempt and emits WEBHOOK_DELIVERY_FAILED
      attemptCount = 0;
      responseMode = 'bad400';
      const bad400Task = await apiJson(rBase, 'POST', '/api/tasks', {
        token: apiToken,
        body: { instruction: 'Bad 400 test', allow_text_only: true },
      });
      assert.equal(attemptCount, 1);
      assert.equal(bad400Task.body.deliveries[0].ok, false);
      assert.equal(bad400Task.body.deliveries[0].attempts, 1);
      assert.ok(bad400Task.body.warnings.includes('WEBHOOK_DELIVERY_FAILED'));

      // 10e: stuck_claimed_tasks reported on /healthz
      await mcpRpc(
        rBase,
        'tools/call',
        { name: 'claim_task', arguments: { task_id: bad400Task.body.task.task_id } },
        { token: mcpToken },
      );
      await new Promise((r) => setTimeout(r, 40));
      const hz = await apiJson(rBase, 'GET', '/healthz');
      assert.equal(hz.body.active_subscriptions, 1);
      assert.ok(hz.body.soonest_subscription_expiry_hours > 160);
      assert.equal(hz.body.stuck_claimed_tasks, 1);
      assert.ok(hz.body.morning_summary.includes('stuck_claimed=1'));

      console.log('TEST SUITE 10 (P0+P1 HARDENING) PASSED');
    } finally {
      if (retryBridge) await retryBridge.close().catch(() => {});
      if (retryServer) await new Promise((r) => retryServer.close(r));
    }
  } finally {
    if (stdio) stdio.close();
    if (bridge) await bridge.close().catch(() => {});
    await new Promise((r) => mockWebhook.close(r));
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
