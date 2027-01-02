# gd-dot-bridge

零外部依赖（Node 22 ESM）的 **Task + Image MCP Bridge**，通过 OpenAI Secure MCP Tunnel 与 MCP Events 将 **`GD-商品运营`（Orca Bot）** 和 **ChatGPT Dot（`你只管许愿`）** 直接连接，支持真实 PNG/JPEG 原图读取与分块 SHA-256 校验回传。

---

## 架构

```text
GD-商品运营 (Orca Bot)
   │ stdio MCP (src/gd-mcp-stdio.mjs)
   ▼
127.0.0.1:8790/api/* (Bearer BRIDGE_API_TOKEN)
   ▼
src/bridge-server.mjs  ──data/ (inputs, staging, outputs, state.json)
   ▲
   │ loopback /mcp (Bearer MCP_LOOPBACK_TOKEN)
tunnel-client-runtime v0.0.23  (OpenAI Tunnel: dots-communication)
   ▼
ChatGPT Plus · Dot「你只管许愿」 (MCP Events: task.created)
```

---

## 工具契约

### 暴露给 Dot（`/mcp`，`noauth` Tunnel 模式）

- **Event**：`task.created`（`arguments: { channel? }`，`payload: { task_id, task_type, channel, instruction, input_count, created_at }`）
- **Tools（9 个）**：
  1. `bridge_status`：查看活跃订阅数与队列统计
  2. `list_pending_tasks`：拉取待处理任务（防漏单）
  3. `claim_task(task_id)`：原子领单防重
  4. `get_task_image(task_id, image_index?)`：返回 MCP `image` 块 + 元数据/SHA-256（≤4 MiB；超 4 MiB 提交时自动生成 ≤3.5 MiB 临时副本，不动原图）
  5. `get_task_image_chunk(task_id, image_index?, chunk_index)`：按 96 KiB 无损读取原图原始字节 Base64
  6. `report_task_progress(task_id, stage, note)`：记录阶段进度
  7. `stage_result_image_chunk(task_id, image_index, transfer_id, chunk_index, total_chunks, total_bytes, sha256, mime_type, data_base64)`：支持乱序与幂等重传，单块解码上限 128 KiB（推荐 ≤90 KiB）、单图上限 8 MiB、最多 100 块；收齐自动拼装校验魔数/`total_bytes`/SHA-256
  8. `complete_task(task_id, summary)`：由服务端在创建任务时持久化 `expected_output_count`（默认等于原图张数）与 `allow_text_only`（默认 `false`），强制校验数量达标且索引覆盖 `1..expected_output_count`，Dot 无法通过入参降低预期或绕过
  9. `fail_task(task_id, reason, retryable?)`：失败回执

### 暴露给 `GD-商品运营`（`src/gd-mcp-stdio.mjs`）

- `dot_submit_task`
- `dot_get_task`
- `dot_list_tasks`
- `dot_wait_task`（最长 120s，每 3s 轮询）
- `dot_export_outputs`（导出并复检 SHA-256）
- `dot_cancel_task`

---

## 给 Dot「你只管许愿」的订阅提示词

> 请先调用 `gd-dot-bridge` 的 `bridge_status` 确认连通，再订阅事件 `task.created`（`channel="default"`），并告诉我订阅成功。之后每收到 `task.created` 事件：1) 调 `claim_task(task_id)`；2) 按 `input_count` 调 `get_task_image(task_id, image_index)` 看原图（需要原字节时可调 `get_task_image_chunk`）；3) 按 `instruction` 生成成品图，读取实际 PNG/JPEG 字节并算 SHA-256；4) 按每块 ≤90000 原始字节（Base64）分块调用 `stage_result_image_chunk` 上传；5) 全部上传成功后再调 `complete_task(task_id, summary)`。

---

## 运行与测试

### 本地自动化测试（Mac）

```bash
cd /Volumes/PortableSSD/cross-border/gd-dot-bridge
node --use-env-proxy test/bridge.test.mjs
```

### Phase 1（Mac 启动）

```bash
cp .env.example .env && chmod 600 .env
# 填入 CONTROL_PLANE_TUNNEL_ID / CONTROL_PLANE_API_KEY / MCP_LOOPBACK_TOKEN / BRIDGE_API_TOKEN
./start-bridge.sh
./start-tunnel.sh
```

### Phase 2（Windows `office-pc` 部署）

1. 将本目录（不含 Mac `.env`、`data/`、`bin/`）同步到 Windows `office-pc`；
2. 下载官方 `tunnel-client-runtime-v0.0.23-windows-amd64.zip` 并校验 SHA-256（`8e3ec48552c29c9c5fe030c6217afbbf0c92550821ff56b06e1aa89157e983ad`），解压至 `bin\tunnel-client-runtime.exe`；
3. 在 `.env` 填入**新轮换的** Restricted Key（`Tunnels: Read + Use`）及随机 `MCP_LOOPBACK_TOKEN`、`BRIDGE_API_TOKEN`；
4. 用 `windows\install-tasks.ps1` 注册计划任务（Windows 10/11 使用 `conhost.exe --headless` 无窗口托管，避免桌面留窗误关触发 `0xC000013A`）；日常晨检用 `windows\morning-check.ps1`（输出一行 `8790` / `8791` / `subs` / `stuck_claimed` 状态）；
5. 通过 Orca 给 `GD-商品运营` 挂载本地 stdio MCP：
   ```bash
   orca bot tools add --environment office-pc --bot "GD-商品运营" --name gd-dot-bridge "node <windows-path>/src/gd-mcp-stdio.mjs"
   ```

### 可靠性默认项（2027-01-02 加固）

- 订阅默认 TTL：`7 天`（上限同为 7 天），避免 24h 自动失效。
- 无活跃订阅告警：`POST /api/tasks`（`dot_submit_task`）在 `delivered_count === 0` 时返回 `warnings: ["NO_ACTIVE_SUBSCRIPTION"]` 与 `subscription_warning`。
- Webhook 自动退避重试：仅对网络错误 / 超时 / `HTTP 429` / `5xx` 按 `2s → 6s → 15s` 自动重试 3 次（保持同一 `eventId` 幂等），`4xx`（除 `429`）不重试。
- `/healthz` 新增 `soonest_subscription_expiry_hours`、`stuck_claimed_tasks`（默认 `claimed` 超过 15 分钟无进度）与 `morning_summary`。
