'use strict';

const $ = (id) => document.getElementById(id);

const ui = {
  serverPill: $('server-pill'),
  statLsn: $('stat-lsn'),
  statEvents: $('stat-events'),
  statActiveCount: $('stat-active-count'),
  statActiveDigest: $('stat-active-digest'),
  statManifestSeq: $('stat-manifest-seq'),
  statManifestFile: $('stat-manifest-file'),
  statRecoverySource: $('stat-recovery-source'),
  statRecoveryDetail: $('stat-recovery-detail'),
  writeForm: $('write-form'),
  keyLabel: $('key-label'),
  key: $('record-key'),
  newKeyField: $('new-key-field'),
  newKey: $('record-new-key'),
  value: $('record-value'),
  addButton: $('add-button'),
  saveButton: $('save-button'),
  deleteButton: $('delete-button'),
  cancelSelection: $('cancel-selection'),
  quickWrite: $('quick-write'),
  writeMessage: $('write-message'),
  searchInput: $('search-input'),
  searchButton: $('search-button'),
  rangeFrom: $('range-from'),
  rangeTo: $('range-to'),
  rangeButton: $('range-button'),
  clearQuery: $('clear-query'),
  searchMeta: $('search-meta'),
  searchResults: $('search-results'),
  eventList: $('event-list'),
  rebuildStatus: $('rebuild-status'),
  startRebuild: $('start-rebuild'),
  catchUpButton: $('catch-up-button'),
  verifyButton: $('verify-button'),
  switchButton: $('switch-button'),
  lsnSnapshot: $('lsn-snapshot'),
  lsnApplied: $('lsn-applied'),
  lsnCurrent: $('lsn-current'),
  lsnPending: $('lsn-pending'),
  verificationPanel: $('verification-panel'),
  switchSuccess: $('switch-success'),
  diffAdded: $('diff-added'),
  diffMoved: $('diff-moved'),
  diffChanged: $('diff-changed'),
  diffRemoved: $('diff-removed'),
  diffEqual: $('diff-equal'),
  diffVerdict: $('diff-verdict'),
  oldIndexTitle: $('old-index-title'),
  newIndexTitle: $('new-index-title'),
  oldIndexMeta: $('old-index-meta'),
  newIndexMeta: $('new-index-meta'),
  oldIndexBody: $('old-index-body'),
  newIndexBody: $('new-index-body'),
  diffDetails: $('diff-details'),
  recoveryCommand: $('recovery-command'),
  replayButton: $('replay-button'),
  resetButton: $('reset-button'),
  toast: $('toast'),
};

let currentState = null;
let allRecords = [];
let selectedKey = null;
let lastSearch = { q: '', from: '', to: '' };
let searchItems = [];
let toastTimer = null;

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function shortDigest(digest) {
  return digest ? String(digest).slice(0, 12) : '—';
}

function displayValue(value) {
  if (value === null || value === undefined || value === '') return '（空值）';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: options.body ? { 'content-type': 'application/json' } : undefined,
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  let data = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  if (!response.ok || data?.ok === false) {
    const error = new Error(data?.error?.message ?? `请求失败：${response.status}`);
    error.code = data?.error?.code;
    error.details = data?.error?.details;
    error.status = response.status;
    throw error;
  }
  return data;
}

function toast(message, type = '') {
  ui.toast.textContent = message;
  ui.toast.className = `toast ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ui.toast.classList.add('hidden'), 3600);
}

function setWriteMessage(message, type = '') {
  ui.writeMessage.textContent = message;
  ui.writeMessage.className = `form-message ${type}`;
}

function eventTypeLabel(type) {
  return {
    insert: '新增',
    update: '更新',
    put: '写入',
    rekey: '改键',
    delete: '删除',
  }[type] ?? type;
}

function statusLabel(status) {
  return {
    building: '快照构建中',
    ready: '快照就绪 / 待追平',
    verified: '校验通过 / 可切换',
    switching: '最终校验并切换中',
    switched: '已原子切换',
    failed: '重建失败',
    mismatch: '校验不一致',
  }[status] ?? status ?? '未开始';
}

function statusPillClass(status) {
  if (status === 'switched' || status === 'verified') return 'pill pill-success';
  if (status === 'building' || status === 'switching') return 'pill pill-warning';
  if (status === 'failed' || status === 'mismatch') return 'pill pill-danger';
  if (status === 'ready') return 'pill pill-info';
  return 'pill pill-muted';
}

function selectRecord(key) {
  const record =
    allRecords.find((item) => item.key === key) ??
    searchItems.find((item) => item.key === key) ??
    currentState?.rebuild?.old?.entries?.find((item) => item.key === key) ??
    currentState?.rebuild?.next?.entries?.find((item) => item.key === key);

  if (!record) return;
  selectedKey = key;
  ui.key.value = record.key;
  ui.keyLabel.textContent = '原键 Old Key';
  ui.newKeyField.classList.remove('hidden');
  ui.newKey.value = record.key;
  ui.value.value = typeof record.value === 'object' ? JSON.stringify(record.value) : record.value ?? '';
  ui.saveButton.disabled = false;
  ui.deleteButton.disabled = false;
  ui.cancelSelection.classList.remove('hidden');
  setWriteMessage(`已选择 ${record.key}，可改键、更新内容或删除。`, 'success');
  ui.key.focus();
}

function clearSelection() {
  selectedKey = null;
  ui.writeForm.reset();
  ui.keyLabel.textContent = '键 Key / 原键 Old Key';
  ui.newKeyField.classList.remove('hidden');
  ui.newKey.value = '';
  ui.saveButton.disabled = false;
  ui.deleteButton.disabled = false;
  ui.cancelSelection.classList.add('hidden');
  setWriteMessage('', '');
}

async function handleWriteResult(result, successMessage) {
  clearSelection();
  toast(successMessage, 'success');
  setWriteMessage(successMessage, 'success');
  await refresh();
  await runSearch({ silent: true });
  if (result?.event?.newKey) {
    ui.searchInput.value = result.event.newKey;
    await runSearch();
  } else if (result?.event?.key && result.event.type !== 'delete') {
    ui.searchInput.value = result.event.key;
    await runSearch();
  }
}

async function insertRecord(quick = false) {
  let key = ui.key.value.trim();
  let value = ui.value.value;
  if (quick) {
    const stamp = new Date().toISOString().slice(11, 19).replaceAll(':', '');
    key = `live:${stamp}-${Math.floor(Math.random() * 1000)}`;
    value = `重建期间插入 @ ${new Date().toLocaleTimeString()}，应被增量重放追上`;
  } else if (!key) {
    setWriteMessage('请输入键 Key', 'error');
    ui.key.focus();
    return;
  }

  try {
    const result = await api('/api/records', {
      method: 'POST',
      body: { action: 'insert', key, value },
    });
    if (quick) {
      ui.key.value = key;
      ui.value.value = value;
    }
    await handleWriteResult(result, `已新增并 fsync：${key}（LSN ${result.event.seq}）`);
  } catch (error) {
    setWriteMessage(error.message, 'error');
    toast(error.message, 'error');
  }
}

async function saveSelected() {
  const oldKey = ui.key.value.trim();
  if (!oldKey) return setWriteMessage('请输入要保存的原键', 'error');
  const newKey = ui.newKey.value.trim() || oldKey;
  try {
    const result = await api('/api/write', {
      method: 'POST',
      body: { action: 'rekey', oldKey, newKey, value: ui.value.value },
    });
    await handleWriteResult(
      result,
      oldKey === newKey ? `已更新 ${newKey}` : `已改键：${oldKey} → ${newKey}`,
    );
  } catch (error) {
    setWriteMessage(error.message, 'error');
    toast(error.message, 'error');
  }
}

async function deleteSelected() {
  const key = ui.key.value.trim();
  if (!key) return setWriteMessage('请输入要删除的键', 'error');
  try {
    const result = await api('/api/records/delete', {
      method: 'POST',
      body: { key },
    });
    await handleWriteResult(result, `已删除 ${key}（LSN ${result.event.seq}）`);
  } catch (error) {
    setWriteMessage(error.message, 'error');
    toast(error.message, 'error');
  }
}

function renderTopState(state) {
  currentState = state;
  ui.serverPill.textContent = `服务就绪 · PID ${state.pid}`;
  ui.serverPill.className = 'pill pill-success';
  ui.statLsn.textContent = state.lastSeq;
  ui.statEvents.textContent = `${state.eventCount} 条事件`;
  ui.statActiveCount.textContent = `${state.active.count} 条`;
  ui.statActiveDigest.textContent = `摘要 ${shortDigest(state.active.digest)}`;
  ui.statManifestSeq.textContent = state.active.manifestSeq ?? '待生成';
  ui.statManifestFile.textContent = state.active.manifestFile ?? '尚未提交索引文件';
  ui.statManifestFile.title = state.active.manifestFile ?? '';

  const recovery = state.recovery ?? {};
  ui.statRecoverySource.textContent =
    recovery.source === 'committed-index-plus-event-replay'
      ? 'Manifest + 日志重放'
      : recovery.source === 'full-event-replay'
        ? '全量日志重放'
        : recovery.source ?? '—';
  const torn = recovery.eventLog?.repaired?.discardedBytes
    ? `；截断尾部 ${recovery.eventLog.repaired.discardedBytes}B`
    : '';
  ui.statRecoveryDetail.textContent = `快照 LSN ${recovery.snapshotSeq ?? 0}，重放 ${recovery.replayedEvents ?? 0} 条${torn}`;

  ui.recoveryCommand.textContent =
    `# 硬杀后重启（读请求只会在恢复完成、端口监听后进入）\n` +
    `kill -9 ${state.pid} && DATA_DIR='${state.dataDir}' PORT=${new URLSearchParams(location.search).get('port') || location.port || 3000} npm start\n\n` +
    `# 崩溃演练：Manifest 临时文件 fsync 后、rename 前 SIGKILL\n` +
    `FAULT_POINT=manifest-before-rename DATA_DIR='${state.dataDir}' npm start`;
}

function renderEvents(events) {
  if (!events?.length) {
    ui.eventList.innerHTML = `<li class="empty-state">暂无事件</li>`;
    return;
  }
  ui.eventList.innerHTML = events
    .map(
      (event) => `
      <li>
        <span class="event-seq">#${event.seq}</span>
        <span class="event-type ${escapeHtml(event.type)}">${eventTypeLabel(event.type)}</span>
        <span class="event-key" title="${escapeHtml(event.oldKey ? `${event.oldKey} → ${event.newKey}` : event.key)}">
          ${escapeHtml(event.oldKey ? `${event.oldKey} → ${event.newKey}` : event.key)}
        </span>
      </li>`,
    )
    .join('');
}

function rowStateMaps(diff) {
  const oldState = new Map();
  const nextState = new Map();
  for (const item of diff?.added ?? []) nextState.set(item.key, { cls: 'row-added', tag: '新增', tagCls: 'tag-added' });
  for (const item of diff?.removed ?? []) oldState.set(item.key, { cls: 'row-removed', tag: '删除', tagCls: 'tag-removed' });
  for (const item of diff?.changed ?? []) {
    oldState.set(item.key, { cls: 'row-changed', tag: '旧值', tagCls: 'tag-changed' });
    nextState.set(item.key, { cls: 'row-changed', tag: '已改', tagCls: 'tag-changed' });
  }
  for (const item of diff?.moved ?? []) {
    oldState.set(item.fromKey, { cls: 'row-moved', tag: '旧键', tagCls: 'tag-moved' });
    nextState.set(item.toKey, { cls: 'row-moved', tag: '改键', tagCls: 'tag-moved' });
  }
  return { oldState, nextState };
}

function renderIndexRows(body, entries, side, stateMap = new Map()) {
  if (!entries?.length) {
    body.innerHTML = `<tr><td colspan="4" class="empty-state">${side === 'new' ? '开始重建后显示新索引快照' : '暂无记录'}</td></tr>`;
    return;
  }
  body.innerHTML = entries
    .map((record, index) => {
      const state = stateMap.get(record.key);
      const tag = state ? `<span class="row-tag ${state.tagCls}">${state.tag}</span>` : '';
      return `
        <tr class="clickable ${state?.cls ?? ''}" data-key="${escapeHtml(record.key)}" data-testid="${side}-row">
          <td>${index + 1}</td>
          <td class="key-cell">${escapeHtml(record.key)}${tag}</td>
          <td class="value-cell">${escapeHtml(displayValue(record.value))}</td>
          <td class="lsn-cell">#${escapeHtml(record.version ?? '—')}</td>
        </tr>`;
    })
    .join('');

  body.querySelectorAll('tr[data-key]').forEach((row) => {
    row.addEventListener('click', () => selectRecord(row.dataset.key));
  });
}

function renderDiffDetails(diff) {
  const items = [];
  for (const item of diff?.added ?? []) {
    items.push(`<div class="diff-item added"><b>新增</b> <code>${escapeHtml(item.key)}</code><div>${escapeHtml(displayValue(item.record?.value))}</div></div>`);
  }
  for (const item of diff?.moved ?? []) {
    items.push(`<div class="diff-item moved"><b>改键</b> <code>${escapeHtml(item.fromKey)}</code><span class="diff-arrow">→</span><code>${escapeHtml(item.toKey)}</code>${item.valueChanged ? '<div>内容也发生了变化</div>' : ''}</div>`);
  }
  for (const item of diff?.changed ?? []) {
    items.push(`<div class="diff-item changed"><b>内容变更</b> <code>${escapeHtml(item.key)}</code><div>旧：${escapeHtml(displayValue(item.oldRecord?.value))}</div><div>新：${escapeHtml(displayValue(item.newRecord?.value))}</div></div>`);
  }
  for (const item of diff?.removed ?? []) {
    items.push(`<div class="diff-item removed"><b>删除</b> <code>${escapeHtml(item.key)}</code><div>${escapeHtml(displayValue(item.record?.value))}</div></div>`);
  }
  if (!items.length) {
    ui.diffDetails.innerHTML = `<div class="diff-item">当前对比没有结构或值差异。重建尚未追平增量时，新索引会缺少重建开始后的写入。</div>`;
  } else {
    ui.diffDetails.innerHTML = items.join('');
  }
}

function renderVerification(rebuild) {
  const report = rebuild?.verification ?? rebuild?.switchReport;
  if (!report) {
    ui.verificationPanel.classList.add('hidden');
    ui.verificationPanel.innerHTML = '';
    return;
  }
  ui.verificationPanel.classList.remove('hidden', 'failed');
  if (!report.ok) ui.verificationPanel.classList.add('failed');
  ui.verificationPanel.innerHTML = `
    <h4>${report.ok ? '✅ 切换前校验通过' : '❌ 校验未通过'}</h4>
    <ul class="check-list">
      ${(report.checks ?? []).map((check) => `<li>${check.ok ? '✅' : '❌'} <span>${escapeHtml(check.label)}</span></li>`).join('')}
    </ul>
    <div class="digest-line">target: ${escapeHtml(report.targetDigest ?? '—')}</div>
    <div class="digest-line">replay: ${escapeHtml(report.replayDigest ?? '—')}</div>
  `;
}

function renderSwitchSuccess(rebuild) {
  if (rebuild?.status !== 'switched' || !rebuild.switchReport) {
    ui.switchSuccess.classList.add('hidden');
    ui.switchSuccess.innerHTML = '';
    return;
  }
  const report = rebuild.switchReport;
  ui.switchSuccess.classList.remove('hidden');
  ui.switchSuccess.innerHTML = `
    🎉 新索引已成为唯一读根：${escapeHtml(report.artifact)}（LSN ${report.appliedSeq}）。
    现在可在左侧搜索/范围扫描，切换后的写入与查询都会落到新索引。
  `;
}

function setWorkflowStep(stepName, state) {
  const el = document.querySelector(`.workflow-step[data-step="${stepName}"]`);
  if (!el) return;
  el.classList.remove('active', 'done');
  if (state) el.classList.add(state);
}

function renderWorkflow(rebuild) {
  setWorkflowStep('write', 'done');
  const status = rebuild?.status;
  setWorkflowStep('snapshot', ['building'].includes(status) ? 'active' : rebuild ? 'done' : '');
  setWorkflowStep('compare', ['ready'].includes(status) ? 'active' : ['verified', 'switching', 'switched'].includes(status) ? 'done' : '');
  setWorkflowStep('verify', ['verified', 'switching'].includes(status) ? 'active' : status === 'switched' ? 'done' : '');
  setWorkflowStep('switch', status === 'switched' ? 'done' : status === 'switching' ? 'active' : '');
}

function renderRebuild(rebuild) {
  if (!rebuild) {
    ui.rebuildStatus.textContent = '未开始';
    ui.rebuildStatus.className = 'pill pill-muted';
    ui.startRebuild.disabled = false;
    ui.startRebuild.textContent = '① 开始重建快照';
    ui.catchUpButton.disabled = true;
    ui.verifyButton.disabled = true;
    ui.switchButton.disabled = true;
    ui.lsnSnapshot.textContent = '—';
    ui.lsnApplied.textContent = '—';
    ui.lsnCurrent.textContent = currentState?.lastSeq ?? '—';
    ui.lsnPending.textContent = '—';
    ui.diffAdded.textContent = '0';
    ui.diffMoved.textContent = '0';
    ui.diffChanged.textContent = '0';
    ui.diffRemoved.textContent = '0';
    ui.diffEqual.textContent = '0';
    ui.diffVerdict.textContent = '开始重建后，这里会对比旧索引与新索引。';
    ui.oldIndexTitle.textContent = '旧索引 / 当前读流量';
    ui.newIndexTitle.textContent = '新索引';
    ui.oldIndexMeta.textContent = `当前活动索引 · ${allRecords.length} 条`;
    ui.newIndexMeta.textContent = '尚未重建';
    renderIndexRows(ui.oldIndexBody, allRecords, 'old');
    renderIndexRows(ui.newIndexBody, [], 'new');
    renderDiffDetails(null);
    ui.verificationPanel.classList.add('hidden');
    ui.switchSuccess.classList.add('hidden');
    renderWorkflow(null);
    return;
  }

  ui.rebuildStatus.textContent = statusLabel(rebuild.status);
  ui.rebuildStatus.className = statusPillClass(rebuild.status);

  const active = ['building', 'ready', 'verified', 'switching'].includes(rebuild.status);
  const failed = rebuild.status === 'failed';
  ui.startRebuild.disabled = active;
  ui.startRebuild.textContent =
    rebuild.status === 'switched'
      ? '① 再次重建'
      : rebuild.status === 'failed'
        ? '① 重新开始重建'
        : rebuild.status === 'building'
          ? '① 快照构建中…'
          : '① 重建任务进行中';
  const snapshotReady = rebuild.status !== 'building';
  const terminal = rebuild.status === 'switched';
  ui.catchUpButton.disabled = !snapshotReady || rebuild.status === 'switching' || failed || terminal;
  ui.verifyButton.disabled = !snapshotReady || rebuild.status === 'switching' || failed || terminal;
  ui.switchButton.disabled =
    !snapshotReady || rebuild.status === 'switching' || terminal || failed;
  ui.switchButton.textContent =
    rebuild.status === 'switched' ? '✓ 已切换' : rebuild.status === 'switching' ? '切换中…' : '④ 最终校验并原子切换';

  ui.lsnSnapshot.textContent = rebuild.snapshotSeq;
  ui.lsnApplied.textContent = rebuild.appliedSeq;
  ui.lsnCurrent.textContent = rebuild.currentSeq;
  ui.lsnPending.textContent = rebuild.pendingCount;
  ui.lsnPending.className = rebuild.pendingCount > 0 ? 'has-pending' : '';

  const counts = rebuild.diff?.counts ?? {};
  ui.diffAdded.textContent = counts.added ?? 0;
  ui.diffMoved.textContent = counts.moved ?? 0;
  ui.diffChanged.textContent = counts.changed ?? 0;
  ui.diffRemoved.textContent = counts.removed ?? 0;
  ui.diffEqual.textContent = counts.equal ?? 0;
  if (rebuild.status === 'switched') {
    const postWrites = rebuild.postSwitchWriteCount ?? 0;
    ui.diffVerdict.textContent = postWrites
      ? `切换点对比已冻结且摘要一致；切换后又有 ${postWrites} 条写入，可在查询区从新活动索引读到。`
      : '切换点旧索引与新索引摘要一致；下方为切换瞬间冻结对比。之后的写入可在查询区读到。';
  } else if (rebuild.pendingCount > 0) {
    ui.diffVerdict.textContent = `有 ${rebuild.pendingCount} 条快照后的写入尚未重放到新索引，因此差异是预期的。点击“重放增量并对比”。`;
  } else if (rebuild.diff?.identical) {
    ui.diffVerdict.textContent = '新索引已追平，且与当前旧索引完全一致；可执行校验和原子切换。';
  } else {
    ui.diffVerdict.textContent = '新索引已应用到当前 LSN，但摘要/内容存在差异；请查看差异明细和校验报告。';
  }

  ui.oldIndexTitle.textContent = rebuild.old?.label ?? '旧索引';
  ui.newIndexTitle.textContent = rebuild.next?.label ?? '新索引';
  ui.oldIndexMeta.textContent = `${rebuild.old?.count ?? 0} 条 · LSN ${rebuild.status === 'switched' ? rebuild.switchReport?.appliedSeq : rebuild.currentSeq} · ${shortDigest(rebuild.old?.digest)}`;
  ui.newIndexMeta.textContent = `${rebuild.next?.count ?? 0} 条 · LSN ${rebuild.appliedSeq} · ${shortDigest(rebuild.next?.digest)}`;

  const maps = rowStateMaps(rebuild.diff);
  renderIndexRows(ui.oldIndexBody, rebuild.old?.entries ?? [], 'old', maps.oldState);
  renderIndexRows(ui.newIndexBody, rebuild.next?.entries ?? [], 'new', maps.nextState);
  renderDiffDetails(rebuild.diff);
  renderVerification(rebuild);
  renderSwitchSuccess(rebuild);
  renderWorkflow(rebuild);
}

async function runSearch(options = {}) {
  const silent = options.silent === true;
  const params = new URLSearchParams();
  const q = ui.searchInput.value.trim();
  const from = ui.rangeFrom.value.trim();
  const to = ui.rangeTo.value.trim();
  lastSearch = { q, from, to };
  if (q) params.set('q', q);
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  params.set('limit', '200');

  try {
    const result = await api(`/api/records?${params}`);
    searchItems = result.items ?? [];
    ui.searchMeta.textContent = `命中 ${result.total} 条，返回 ${result.returned} 条 · 读摘要 ${shortDigest(result.active?.digest)} · Manifest LSN ${result.active?.manifestSeq ?? '—'}`;
    if (!searchItems.length) {
      ui.searchResults.innerHTML = `<div class="empty-state">没有匹配记录。可先快速插入一条写入，切换后再按完整或部分键查询。</div>`;
      return;
    }
    ui.searchResults.innerHTML = searchItems
      .map(
        (record) => `
        <button class="record-item" type="button" data-key="${escapeHtml(record.key)}" data-testid="search-result">
          <div class="record-key">${escapeHtml(record.key)}</div>
          <div class="record-value">${escapeHtml(displayValue(record.value))}</div>
          <div class="record-meta"><span>id=${escapeHtml(record.id?.slice(0, 13) ?? '')}</span><span>LSN #${escapeHtml(record.version ?? '—')}</span></div>
        </button>`,
      )
      .join('');
    ui.searchResults.querySelectorAll('[data-key]').forEach((button) => {
      button.addEventListener('click', () => selectRecord(button.dataset.key));
    });
  } catch (error) {
    if (!silent) toast(error.message, 'error');
    ui.searchMeta.textContent = `查询失败：${error.message}`;
  }
}

async function refresh() {
  try {
    const [state, records, events] = await Promise.all([
      api('/api/state'),
      api('/api/records?limit=1000'),
      api('/api/events?limit=40'),
    ]);
    renderTopState(state);
    allRecords = records.items ?? [];
    renderEvents(events.events ?? []);
    renderRebuild(state.rebuild);
    ui.serverPill.className = 'pill pill-success';
  } catch (error) {
    ui.serverPill.textContent = '服务未就绪，重试中…';
    ui.serverPill.className = 'pill pill-danger';
  }
}

async function rebuildAction(path, successMessage) {
  try {
    const result = await api(path, { method: 'POST', body: {} });
    await refresh();
    if (successMessage) toast(successMessage(result), 'success');
    return result;
  } catch (error) {
    await refresh();
    toast(error.message, 'error');
    setWriteMessage(error.message, 'error');
    return null;
  }
}

function bindEvents() {
  ui.writeForm.addEventListener('submit', (event) => {
    event.preventDefault();
    insertRecord(false);
  });
  ui.quickWrite.addEventListener('click', () => insertRecord(true));
  ui.saveButton.addEventListener('click', saveSelected);
  ui.newKey.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      saveSelected();
    }
  });
  ui.deleteButton.addEventListener('click', deleteSelected);
  ui.cancelSelection.addEventListener('click', clearSelection);

  ui.searchButton.addEventListener('click', () => runSearch());
  ui.searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') runSearch();
  });
  ui.rangeButton.addEventListener('click', () => runSearch());
  ui.clearQuery.addEventListener('click', async () => {
    ui.searchInput.value = '';
    ui.rangeFrom.value = '';
    ui.rangeTo.value = '';
    await runSearch();
  });

  ui.startRebuild.addEventListener('click', async () => {
    await rebuildAction('/api/rebuild/start', () => '已获取一致性快照，后台构建期间可继续写入');
  });
  ui.catchUpButton.addEventListener('click', async () => {
    const result = await rebuildAction('/api/rebuild/catch-up', (r) =>
      r.catchUp?.count ? `已重放 ${r.catchUp.count} 条增量，可对比差异` : '没有待重放增量',
    );
    return result;
  });
  ui.verifyButton.addEventListener('click', () =>
    rebuildAction('/api/rebuild/verify', () => '快照后的全部变更已追上，摘要校验通过'),
  );
  ui.switchButton.addEventListener('click', async () => {
    const result = await rebuildAction('/api/rebuild/switch', () => '已原子切换到新索引');
    if (!result) return;
    ui.searchInput.value = '';
    await runSearch();
  });

  ui.replayButton.addEventListener('click', async () => {
    try {
      const result = await api('/api/admin/verify-replay', { method: 'POST', body: {} });
      toast(`全量重放摘要一致，共 ${result.eventCount} 条事件`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  ui.resetButton.addEventListener('click', async () => {
    try {
      await api('/api/demo/reset', { method: 'POST', body: {} });
      clearSelection();
      ui.searchInput.value = '';
      ui.rangeFrom.value = '';
      ui.rangeTo.value = '';
      toast('演示数据已重置', 'success');
      await refresh();
      await runSearch();
    } catch (error) {
      toast(error.message, 'error');
    }
  });
}

bindEvents();
refresh();
runSearch({ silent: true });
setInterval(refresh, 900);
setInterval(() => {
  // Keep query results fresh after writes and switch without resetting inputs.
  if (lastSearch.q || lastSearch.from || lastSearch.to || document.visibilityState === 'visible') {
    runSearch({ silent: true });
  }
}, 1800);
