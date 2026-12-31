import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { BridgeError } from './image-utils.mjs';

export const STAGING_TTL_MS = 15 * 60 * 1000;
export const MAX_DELIVERIES = 500;
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function assertSafeId(value, label = 'id') {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value) || value.includes('..')) {
    throw new BridgeError('INVALID_ID', `Invalid ${label}`);
  }
  return value;
}

export function createStore(dataDir) {
  const rootDir = resolve(dataDir);
  const inputsDir = join(rootDir, 'inputs');
  const outputsDir = join(rootDir, 'outputs');
  const stagingDir = join(rootDir, 'staging');
  const stateFile = join(rootDir, 'state.json');

  for (const dir of [rootDir, inputsDir, outputsDir, stagingDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  let state = {
    subscriptions: {},
    tasks: {},
    deliveries: [],
    staging: {},
  };

  if (existsSync(stateFile)) {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'));
    state = {
      subscriptions:
        raw.subscriptions && typeof raw.subscriptions === 'object' ? raw.subscriptions : {},
      tasks: raw.tasks && typeof raw.tasks === 'object' ? raw.tasks : {},
      deliveries: Array.isArray(raw.deliveries) ? raw.deliveries : [],
      staging: raw.staging && typeof raw.staging === 'object' ? raw.staging : {},
    };
  }

  function persist() {
    if (state.deliveries.length > MAX_DELIVERIES) {
      state.deliveries = state.deliveries.slice(-MAX_DELIVERIES);
    }
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    const tmp = `${stateFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmp, stateFile);
  }

  function removeStaging(transferId, { persistAfter = true } = {}) {
    if (transferId && SAFE_ID_RE.test(transferId) && !transferId.includes('..')) {
      rmSync(join(stagingDir, transferId), { recursive: true, force: true });
    }
    if (state.staging[transferId]) {
      delete state.staging[transferId];
      if (persistAfter) persist();
    }
  }

  function cleanupExpiredStaging(nowMs = Date.now()) {
    let removed = 0;
    for (const [transferId, meta] of Object.entries(state.staging)) {
      const expiresAt = meta?.expiresAtMs ?? 0;
      if (expiresAt <= nowMs) {
        removeStaging(transferId, { persistAfter: false });
        removed += 1;
      }
    }
    if (removed > 0) persist();
    return removed;
  }

  function maskState() {
    const maskedSubs = {};
    for (const [id, sub] of Object.entries(state.subscriptions)) {
      maskedSubs[id] = { ...sub, secret: 'whsec_***' };
    }
    return {
      subscriptions: maskedSubs,
      tasks: state.tasks,
      deliveries: state.deliveries,
      staging: state.staging,
    };
  }

  function getTaskInputDir(taskId) {
    assertSafeId(taskId, 'task_id');
    const dir = join(inputsDir, taskId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  function getTaskOutputDir(taskId) {
    assertSafeId(taskId, 'task_id');
    const dir = join(outputsDir, taskId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  function getStagingTransferDir(transferId) {
    assertSafeId(transferId, 'transfer_id');
    const dir = join(stagingDir, transferId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  return {
    rootDir,
    inputsDir,
    outputsDir,
    stagingDir,
    stateFile,
    get state() {
      return state;
    },
    persist,
    maskState,
    removeStaging,
    cleanupExpiredStaging,
    getTaskInputDir,
    getTaskOutputDir,
    getStagingTransferDir,
  };
}
