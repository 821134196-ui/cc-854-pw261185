# 可重放有序索引服务

一个零外部依赖的小型有序索引服务：所有新增、改键、更新和删除先写入带校验的追加事件日志，内存中维护按 UTF-8 键序排列的索引。重建时基于一致性快照构造新索引，同时继续接纳写入；切换前再次追平快照后的全部事件、校验 LSN 连续性和全量重放摘要，最后用原子 rename + fsync Manifest 完成读根切换。

## 快速开始

```bash
npm start
# 默认监听 http://0.0.0.0:3000
```

自定义端口和数据目录：

```bash
PORT=8080 DATA_DIR=/tmp/ordered-index-demo npm start
```

运行测试：

```bash
npm test
```

无需 `npm install`，仅使用 Node.js 20+ 内置模块。

## 界面演示路径

打开 <http://localhost:3000>：

1. 页面启动时已有少量演示记录，左侧可新增、改键、更新内容或删除。
2. 点击 **“① 开始重建快照”**。
3. 在“快照构建中”或“快照就绪”后，继续用左侧表单或 **“⚡ 快速插入一条重建期写入”** 写入。
4. 点击 **“② 重放增量并对比”**，左右两张有序索引表会高亮：
   - 绿色：新索引新增；
   - 蓝色：改键/移动；
   - 黄色：内容变更；
   - 红色：删除；
   - 顶部显示快照 LSN、新索引已应用 LSN、日志最新 LSN 和未追平事件数。
5. 点击 **“③ 追平并校验”**，检查事件连续性、`appliedSeq == lastSeq`，以及增量重放索引与全量重放索引的 SHA-256 摘要。
6. 点击 **“④ 最终校验并原子切换”**。切换动作内部会再做一次最终追平和校验，防止校验后又有写入。
7. 在左侧 **“切换后查询”** 中按键、ID、内容搜索，或输入 `From` / `To` 做有序范围扫描。结果区会显示当前活动索引摘要和 Manifest LSN。

## 主要 HTTP API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 健康检查；服务完成恢复后才开始监听 |
| `GET` | `/api/state` | LSN、活动索引摘要、恢复来源、重建状态 |
| `GET` | `/api/records?q=&from=&to=&prefix=&limit=` | 有序查询/范围扫描 |
| `GET` | `/api/records/exact?key=` | 精确查询 |
| `POST` | `/api/records` | 新增；键已存在时返回 `409` |
| `POST` | `/api/write` | 统一写入：`insert` / `update` / `rekey` / `delete` |
| `POST` | `/api/records/rekey` | 改键，body：`{ "oldKey": "a", "newKey": "b" }` |
| `POST` | `/api/records/delete` | 删除，body：`{ "key": "a" }` |
| `GET` | `/api/events?limit=40` | 查看追加事件 |
| `POST` | `/api/rebuild/start` | 获取快照并开始重建 |
| `POST` | `/api/rebuild/catch-up` | 将快照后的事件重放到新索引 |
| `POST` | `/api/rebuild/verify` | 追平并执行一致性校验 |
| `POST` | `/api/rebuild/switch` | 最终追平、校验、持久化并原子切换 |
| `POST` | `/api/admin/verify-replay` | 从全部事件重新构造索引并比较摘要 |
| `POST` | `/api/demo/reset` | 清空并重新播种演示数据 |

写入示例：

```bash
curl -sS localhost:3000/api/records \
  -H 'content-type: application/json' \
  -d '{"action":"insert","key":"user:1003","value":"重建期间新增"}'

curl -sS localhost:3000/api/write \
  -H 'content-type: application/json' \
  -d '{"action":"rekey","oldKey":"user:1003","newKey":"user:1004-renamed"}'

curl -sS localhost:3000/api/records/delete \
  -H 'content-type: application/json' \
  -d '{"key":"metric:alpha"}'
```

## 可重放事件模型

`data/events.log` 是 JSONL 追加日志。每行形如：

```json
{
  "checksum": "sha256...",
  "event": {
    "seq": 7,
    "type": "rekey",
    "at": "2026-11-26T11:50:00.000Z",
    "oldKey": "user:1001",
    "newKey": "user:1001-renamed",
    "record": { "id": "...", "key": "user:1001-renamed", "value": "..." }
  }
}
```

事件类型：

- `insert`：新键；
- `update`：同键内容更新；
- `rekey`：稳定记录 ID 不变，键移动；
- `delete`：删除键。

每次追加后 `fsync` 日志文件，成功响应只在刷盘后返回。重启时：

1. 读取最后一个已提交 Manifest；
2. 校验其指向的不可变索引快照和 SHA-256；
3. 载入快照，再按连续 LSN 重放之后的事件；
4. 如果 Manifest/索引损坏或不存在，则从完整事件日志重放；
5. 如果最后一行是硬崩溃造成的不完整事件，则截断尾部残行；完整且校验失败的中间事件不会被静默忽略；
6. 恢复完成后才启动 HTTP 监听。

## 重建与切换协议

```text
当前活动索引 (LSN=S)
        │
        ├─ clone 一致性快照 ──> staging/<rebuild-id>/
        │                         构造新的有序索引
        │
        ├─ 写请求继续追加 events.log 并更新旧读索引
        │
        ├─ 重放 S+1..N 到新索引
        ├─ 校验 seq 连续、appliedSeq=N
        ├─ 全量事件重放得到 reference index
        └─ 比较新索引与 reference 的 SHA-256
                  │
                  ▼
        最终再追平一次并重新校验
                  │
                  ├─ 写 indexes/index-<lsn>-<digest>.json.tmp
                  ├─ fsync 文件
                  ├─ rename 为不可变索引文件
                  ├─ fsync indexes/
                  ├─ 写 manifest.json.tmp 并 fsync
                  └─ rename manifest.json + fsync data/
                  │
                  ▼
             原子替换内存读根
```

切换期间，最终追平、校验和提交在同一个串行写入队列中执行，因此不会出现“校验通过后、切换前又漏掉一个写入”的窗口。

## 失败重启不会读到半成品

读请求在进程恢复完成后才会被接受。磁盘上的读根只由 `manifest.json` 决定：

- `staging/` 中的重建文件永远不会被 Manifest 引用；
- `*.tmp-*` 是临时文件，崩溃后可保留但不会成为读根；
- 新索引文件先持久化，再原子替换 Manifest；
- 若 Manifest rename 前被杀，旧 Manifest 仍指向旧索引，重启后重放事件日志即可得到最新状态；
- 若 Manifest 或索引摘要损坏，启动流程隔离坏 Manifest 并回退到全量事件重放。

### 手动崩溃演练

先正常启动并完成一次重建切换，使数据目录中存在有效 Manifest：

```bash
DATA_DIR=./data PORT=3000 npm start
```

在另一个终端执行写入和重建，或直接在 UI 操作。然后用故障注入重启；该故障点会在“新 Manifest 临时文件已 fsync、尚未 rename”时发送 `SIGKILL`：

```bash
FAULT_POINT=manifest-before-rename DATA_DIR=./data PORT=3000 npm start
```

在 UI 中开始重建、插入写入并点击最终切换；进程会按预期被杀。检查数据目录会发现旧 `manifest.json` 仍是旧 LSN，同时存在未提交的 `.manifest.json.tmp-*`。去掉故障变量后重启：

```bash
DATA_DIR=./data PORT=3000 npm start
```

启动状态会显示类似 `Manifest + 日志重放`、`replayedEvents: N`；崩溃前写入的 `crash-key`、改键和删除均已通过事件日志恢复，查询不会落到临时索引。

也可以直接硬杀进程：

```bash
kill -9 <pid>
DATA_DIR=./data PORT=3000 npm start
```

## 目录结构

```text
server.js                 HTTP 服务、静态资源和 API
lib/ordered-index.js      二分查找有序索引、事件应用、差异对比、摘要
lib/service.js            事件日志、恢复、写入队列、重建/校验/切换状态机
lib/storage.js            持久化原子 JSON 写入、fsync、故障注入
public/index.html         单页控制台结构
public/app.js             轮询、写入、对比、校验、查询交互
public/styles.css         响应式界面样式
test/service.test.js      索引、重建、重启、坏 Manifest、残行恢复测试
```

## 设计边界

这是一个教学/小型数据量服务：有序索引使用排序键数组 + Map，范围扫描和差异对比足够直观；事件日志默认不压缩。生产系统通常还会加入日志快照压缩、副本、并发读无锁化、更严格的键编码和大数据量分页，但本实现完整覆盖了可重放、在线重建、追平校验、原子切换和崩溃恢复协议。
