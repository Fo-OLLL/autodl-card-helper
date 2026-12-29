// ==UserScript==
// @name         AutoDL 抢卡助手
// @namespace    autodl-card-helper
// @version      0.3.6
// @homepageURL  https://github.com/hysltway/autodl-card-helper
// @supportURL   https://github.com/hysltway/autodl-card-helper/issues
// @updateURL    https://raw.githubusercontent.com/hysltway/autodl-card-helper/main/autodl-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/hysltway/autodl-card-helper/main/autodl-helper.user.js
// @description  多实例抢开机、多任务抢新实例、刷新恢复和可选 Server酱通知
// @match        https://www.autodl.com/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @connect      sctapi.ftqq.com
// @connect      *.push.ft07.com
// ==/UserScript==

/* 网页接口核对日期：2026-10-13。此文件可直接安装，无打包步骤。 */
(function () {
  'use strict';
  const KEY = 'autodl-helper-v1';
  const GiB = 1024 ** 3;
  const active = t => t?.status === 'active';
  const uid = () => globalThis.crypto.randomUUID();
  const LOG_LIMIT = 200;
  const HEARTBEAT_MS = 60000;
  const formatClock = ts => ts ? new Date(ts).toLocaleTimeString('zh-CN', { hour12: false }) : '--:--:--';
  const formatDateTime = ts => ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '-';
  const isRateLimit = (code, msg) => /rate.?limit|too.?many|throttl|限流|频繁|请求过多|操作过快/i.test(`${code || ''} ${msg || ''}`);
  function parseRetryAfter(value, now = Date.now()) {
    if (!value) return 0;
    const text = String(value).trim();
    if (/^\d+(?:\.\d+)?$/.test(text)) return Math.min(600000, Math.max(0, Math.ceil(Number(text) * 1000)));
    const date = Date.parse(text);
    return Number.isFinite(date) ? Math.min(600000, Math.max(0, date - now)) : 0;
  }
  function pushLog(s, level, text, meta = {}, at = Date.now()) {
    if (!Array.isArray(s.logs)) s.logs = [];
    const entry = { at, level, text };
    if (meta.task) entry.task = meta.task;
    if (meta.code) entry.code = meta.code;
    s.logs.unshift(entry);
    if (s.logs.length > LOG_LIMIT) s.logs.length = LOG_LIMIT;
  }
  const fresh = () => ({ version: 1, nextCycleAt: 0, lastCycleAt: 0, cycleCount: 0, lastCycleDurationMs: 0, lastCycleError: '',
    settings: { intervalSeconds: 10, sound: true, desktop: true, serverChan: false, sendKey: '' }, tasks: [], events: [], logs: [] });
  const clone = x => JSON.parse(JSON.stringify(x));
  function compareVersion(a, b) {
    const parts = v => /^\d+(?:\.\d+)*$/.test(String(v).trim()) ? String(v).trim().split('.').map(Number) : null;
    const x = parts(a), y = parts(b);
    if (!x || !y) return null;
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] || 0) - (y[i] || 0);
      if (d) return Math.sign(d);
    }
    return 0;
  }
  function groupRegions(rows) {
    const groups = new Map();
    for (const r of rows) {
      if (r.visible !== 'all' || r.used_for !== 'all') continue;
      const key = r.data_center || r.region_name;
      if (!groups.has(key)) groups.set(key, { id: key, name: r.region_name, signs: [] });
      groups.get(key).signs.push(r.region_sign);
    }
    return [...groups.values()];
  }
  function flattenImages(nodes, path = [], out = []) {
    for (const node of nodes) {
      const label = node.label_name;
      if (node.children) flattenImages(node.children, [...path, String(label)], out);
      else if (label && typeof label === 'object' && label.uuid) out.push({
        type: 'base', uuid: label.uuid, name: [...path, label.v].join(' / '),
        chip_corp: label.chip_corp, cpu_arch: label.cpu_arch, cuda: label.v
      });
    }
    return out;
  }
  function regionalGpuOptions(rows, catalog) {
    if (!Array.isArray(rows) || !Array.isArray(catalog)) throw new Error('地区 GPU 列表结构发生变化');
    // 保留暂时没有空闲卡的型号，仍可用它建立持续监控任务。
    const names = new Set(rows.flatMap(row => Object.keys(row)));
    return catalog.filter(g => names.has(g.gpu_name) && g.chip_corp !== 'cpu')
      .map(g => ({ ...g, id: g.gpu_name, name: g.gpu_name }));
  }
  function availableDrivers(rows) {
    return [...new Set(rows.map(r => String(r.driver_version || '').trim()).filter(v => compareVersion(v, '0') !== null))]
      .sort((a, b) => compareVersion(b, a));
  }
  function instanceDisplay(row) {
    return { gpu: row.snapshot_gpu_alias_name || row.gpu_name || '型号未知',
      status: row.status, tone: row.status === 'running' ? 'running' : shutdownStates.has(row.status) ? 'shutdown' : 'pending',
      mode: row.start_mode === 'non_gpu' ? '无卡模式' : '', count: row.req_gpu_amount || '?' };
  }
  function matchesMachine(m, c) {
    if (!c.gpus.includes(m.gpu_name) || Number(m.gpu_idle_num) < c.gpuCount) return false;
    const minMemoryGb = c.minMemoryGb || 0;
    if (minMemoryGb > 0) {
      const perGpuBytes = Number(m.mem_per_gpu);
      if (!Number.isFinite(perGpuBytes) || perGpuBytes <= 0 || perGpuBytes * c.gpuCount / GiB < minMemoryGb) return false;
    }
    if ([3, 4, 5, 6].includes(Number(m.on_line))) return false;
    if (m.max_instance_num != null && Number(m.max_instance_num) <= Number(m.binding_instance_num)) return false;
    if (!c.regions.some(r => r.signs.includes(m.region_sign))) return false;
    const capacity = Number(m.max_data_disk_expand_size);
    if ((c.minExpandGb > 0 || c.expandGb > 0) && (!Number.isFinite(capacity) || capacity / GiB < Math.max(c.minExpandGb, c.expandGb))) return false;
    if (c.driver.mode === 'minimum') {
      const d = compareVersion(m.driver_version, c.driver.value);
      if (d === null || d < 0) return false;
    }
    if (c.driver.mode === 'exact' && !c.driver.value.split(/[,，\s]+/).some(v => compareVersion(m.driver_version, v) === 0)) return false;
    if (c.image.chip_corp && c.image.chip_corp !== m.chip_corp) return false;
    if (c.image.cpu_arch && c.image.cpu_arch !== m.cpu_arch) return false;
    // 没有 CUDA 筛选项；只排除网站明确不兼容的镜像/主机组合。
    if (m.chip_corp === 'nvidia' && c.image.cuda && m.highest_cuda_version) {
      const d = compareVersion(m.highest_cuda_version, c.image.cuda);
      if (d !== null && d < 0) return false;
    }
    return true;
  }
  function sortMachines(rows, c) {
    const rank = m => [c.gpus.indexOf(m.gpu_name), c.regions.findIndex(r => r.signs.includes(m.region_sign))];
    return rows.filter(m => matchesMachine(m, c)).sort((a, b) => {
      const x = rank(a), y = rank(b);
      return x[0] - y[0] || x[1] - y[1] || String(a.machine_id).localeCompare(String(b.machine_id));
    });
  }
  function createPayload(task, machine) {
    const c = task.config, disk = c.expandGb * GiB;
    return { instance_info: { machine_id: machine.machine_id, charge_type: 'payg', req_gpu_amount: c.gpuCount,
      base_image_uuid: c.image.type === 'base' ? c.image.uuid : '',
      private_image_uuid: c.image.type === 'private' ? c.image.uuid : '',
      reproduction_uuid: '', reproduction_id: 0, cg_application_uuid: '',
      cg_application_info: { image_name: '', current_version_id: 0, current_version: '', image_id: 0 },
      instance_name: task.marker, expand_data_disk: disk },
    price_info: { coupon_id_list: [], machine_id: machine.machine_id, charge_type: 'payg',
      duration: 1, num: c.gpuCount, expand_data_disk: disk } };
  }
  function isGpuRunning(row) { return row.status === 'running' && row.start_mode === 'gpu'; }
  function hasEnoughGpu(machine, required) {
    const count = Number(required), idle = Number(machine?.gpu_idle_num);
    return Number.isInteger(count) && count > 0 && Number.isFinite(idle) && idle >= count &&
      ![3, 4, 5, 6].includes(Number(machine?.on_line));
  }
  function cloneSourceConfig(source, snapshot, regions) {
    const machine = snapshot.machine_info_snapshot, image = snapshot.image;
    const region = groupRegions(regions).find(r => r.signs.includes(source.region_sign));
    const gpu = machine?.gpu_name || source.snapshot_gpu_alias_name;
    const extra = Number(snapshot.expand_data_disk_size ?? source.expand_data_disk_size);
    const base = Number(machine?.max_instance_disk_size);
    if (!region || !gpu || !image || !Number.isInteger(source.req_gpu_amount) || source.req_gpu_amount < 1 ||
      !Number.isFinite(extra) || extra < 0 || !Number.isFinite(base) || base <= 0) {
      throw new Error('无法确认源实例的地区、显卡或数据盘容量，保留任务等待核对');
    }
    return { gpus: [gpu], gpuCount: source.req_gpu_amount, regions: [region], driver: { mode: 'any', value: '' },
      minExpandGb: 0, expandGb: Math.ceil(extra / GiB), sourceDataBytes: base + extra,
      image: { type: source.private_image_uuid ? 'private' : 'base', uuid: source.private_image_uuid || image.image_name || '',
        name: '源实例系统盘', chip_corp: image.chip_corp, cpu_arch: image.cpu_arch, cuda: image.cuda_version },
      cloneImage: { base_image_uuid: image.image_type === 'public' ? image.image_name : '',
        private_image_uuid: source.private_image_uuid || '', reproduction_uuid: source.reproduction_uuid || '',
        reproduction_id: Number(source.reproduction_id) || 0, cg_application_uuid: snapshot.cg_application_uuid || '',
        cg_application_info: snapshot.cg_application_info || {} } };
  }
  function cloneTargetConfig(c, machine) {
    const base = Number(machine.max_instance_disk_size);
    if (!Number.isFinite(base) || base <= 0) return null;
    const expandGb = Math.max(c.expandGb, Math.ceil(Math.max(0, c.sourceDataBytes - base) / GiB));
    return { ...c, expandGb };
  }
  function applyCloneFilters(sourceConfig, filters) {
    if (!filters) return sourceConfig; // 兼容已保存的旧版克隆任务。
    const c = { ...sourceConfig, gpus: [...filters.gpus], gpuCount: filters.gpuCount,
      driver: { ...filters.driver }, minExpandGb: filters.minExpandGb, minMemoryGb: filters.minMemoryGb || 0,
      expandGb: Math.max(sourceConfig.expandGb, filters.expandGb) };
    validateNew({ ...c, image: { uuid: 'source-instance' } });
    return c; // 地区、镜像及源盘容量始终由源实例决定。
  }
  function clonePayload(task, machine) {
    const c = cloneTargetConfig(task.config, machine);
    if (!c) throw new Error('目标主机的数据盘容量未知');
    const payload = createPayload({ ...task, config: c }, machine);
    payload.instance_uuid = task.sourceUuid;
    Object.assign(payload.instance_info, c.cloneImage, { copy_data_disk_after_clone: true,
      keep_src_user_service_address_after_clone: false, ft_sparse: false });
    return payload;
  }
  function cloneDefaults(sources, snapshots, options) {
    const validIds = new Set(options.map(g => g.id));
    const gpuIds = [];
    let expandGb = 0;
    for (const source of sources) {
      const snap = snapshots?.[source.uuid] || {};
      const gpu = snap.machine_info_snapshot?.gpu_name || source.snapshot_gpu_alias_name || source.gpu_name;
      if (gpu && validIds.has(gpu) && !gpuIds.includes(gpu)) gpuIds.push(gpu);
      const extra = Number(snap.expand_data_disk_size ?? source.expand_data_disk_size);
      if (Number.isFinite(extra) && extra > 0) expandGb = Math.max(expandGb, Math.ceil(extra / GiB));
    }
    return { gpuIds, minExpandGb: expandGb, expandGb };
  }
  function cloneDataReady(row) {
    return ['Succeed', 'Success'].includes(row.additional_info?.copy_data_disk_after_clone_status);
  }
  const shutdownStates = new Set(['shutdown', 'shutdown_by_starting_error', 'shutdown_by_running_error']);
  class ApiError extends Error {
    constructor(message, code = 'NetworkError', uncertain = false, meta = {}) {
      super(message); this.code = code; this.uncertain = uncertain;
      this.path = meta.path || ''; this.status = meta.status || 0;
      this.retryAfterMs = meta.retryAfterMs || 0; this.rateLimited = Boolean(meta.rateLimited);
    }
  }
  class Api {
    constructor(session, fetcher = (...args) => globalThis.fetch(...args)) { this.session = session; this.fetcher = fetcher; }
    async call(path, body, account) {
      const session = this.session();
      const rawPath = path.split('?')[0];
      if (!session.token || !session.account) throw new ApiError('请登录 AutoDL，任务会在登录后继续', 'AuthorizeFailed', false, { path: rawPath });
      if (account && account !== session.account) throw new ApiError('当前账号与任务所属账号不同，等待切回原账号', 'AccountChanged', false, { path: rawPath });
      if (session.subUser) path = path.replace('/api/v1/', '/api/v1/sub_user/');
      const shortPath = path.split('?')[0];
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
      try {
        const res = await this.fetcher(path, { method: body === undefined ? 'GET' : 'POST', credentials: 'include',
          headers: { Authorization: session.token, AppVersion: session.appVersion, 'Content-Type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: controller.signal });
        if (!res.ok) {
          let detail = '', code = `HTTP${res.status}`;
          try {
            const text = await res.text?.();
            if (text) {
              try {
                const errJson = JSON.parse(text);
                detail = String(errJson.msg || errJson.message || errJson.code || '').slice(0, 160);
                if (errJson.code) code = `HTTP${res.status}/${errJson.code}`;
              } catch { detail = text.trim().slice(0, 120); }
            }
          } catch {}
          const retryAfterMs = parseRetryAfter(res.headers?.get?.('Retry-After'));
          const rateLimited = res.status === 429 || isRateLimit(code, detail);
          const label = rateLimited ? `触发限流 HTTP ${res.status}` : `接口 HTTP ${res.status}`;
          throw new ApiError(detail ? `${label}：${detail}` : label, code, res.status >= 500,
            { path: shortPath, status: res.status, retryAfterMs, rateLimited });
        }
        let json;
        try { json = await res.json(); } catch {
          throw new ApiError('接口返回了无法解析的内容', 'InvalidResponse', true, { path: shortPath, status: res.status });
        }
        if (json.code !== 'Success') {
          const msg = String(json.msg || json.code || '接口返回异常').slice(0, 240);
          const code = json.code || 'InvalidResponse';
          const rateLimited = isRateLimit(code, msg);
          throw new ApiError(rateLimited ? `触发限流：${msg}` : msg, code, !json.code,
            { path: shortPath, status: res.status, rateLimited });
        }
        return json.data;
      } catch (error) {
        if (error instanceof ApiError) throw error;
        if (error?.name === 'AbortError') {
          throw new ApiError('请求超时（15 秒），等待下一轮核对', 'Timeout', true, { path: shortPath });
        }
        const detail = error?.message ? `：${String(error.message).slice(0, 80)}` : '';
        throw new ApiError(`网络中断${detail}，等待下一轮核对`, 'NetworkError', true, { path: shortPath });
      } finally { clearTimeout(timer); }
    }
    async pages(path, body, account) {
      let page = 1, result = [];
      while (true) {
        const data = await this.call(path, { ...body, page_index: page, page_size: 90 }, account);
        if (!data || !Array.isArray(data.list)) throw new ApiError('列表接口结构发生变化，等待适配', 'SchemaChanged');
        result.push(...data.list);
        const size = Number(data.page_size) || 90;
        if (data.list.length === 0 || (data.result_total != null ? result.length >= Number(data.result_total) : data.list.length < size)) return result;
        page++;
        if (page > 1000) throw new ApiError('列表分页异常，任务保留', 'SchemaChanged');
      }
    }
    instances(account) { return this.pages('/api/v1/instance', { status: [], charge_type: [], name: '', sub_name: '' }, account); }
    machines(c, account, includeBusy = false) { return this.pages('/api/v1/user/machine/list', {
      charge_type: 'payg', gpu_type_name: c.gpus, gpu_idle_num: includeBusy ? 0 : c.gpuCount,
      region_sign_list: c.regions.flatMap(r => r.signs), default_order: true,
      machine_tag_name: [], mount_net_disk: false, cpu_arch: [], chip_corp: [],
      instance_disk_size_order: '', date_range: '', date_from: '', date_to: '', pay_price_order: '', gpu_idle_type: ''
    }, account); }
    powerOn(uuid, account) { return this.call('/api/v1/instance/power_on', { instance_uuid: uuid }, account); }
    powerOff(uuid, account) { return this.call('/api/v1/instance/power_off', { instance_uuid: uuid }, account); }
    machineDetail(machineId, account) { return this.call('/api/v1/machine/detail', { machine_id: machineId }, account); }
    create(task, m) { return this.call('/api/v1/order/instance/create/payg', createPayload(task, m), task.account); }
    clone(task, m) { return this.call('/api/v1/order/instance/clone/payg', clonePayload(task, m), task.account); }
    snapshot(uuid, account) { return this.call(`/api/v1/instance/snapshot?instance_uuid=${encodeURIComponent(uuid)}`, undefined, account); }
    regions(account) { return this.call('/api/v1/region/list', undefined, account); }
    retryClone(uuid, account) { return this.call('/api/v1/instance/clone/retry', { instance_uuid: uuid }, account); }
    init(uuid, account) { return this.call('/api/v1/instance/init', { instance_uuid: uuid }, account); }
  }
  class Engine {
    constructor({ api, read, update, now = Date.now }) { Object.assign(this, { api, read, update, now }); }
    async patch(id, fn) {
      return this.update(s => { const task = s.tasks.find(t => t.id === id); if (task && active(task)) return fn(task, s); });
    }
    markHealthy(t, s) {
      if (t.errors > 0) {
        pushLog(s, 'info', `检查已恢复正常（此前连续失败 ${t.errors} 次）`, { task: t.name }, this.now());
        t.errors = 0; t.lastError = ''; t.lastErrorCode = ''; t.rateLimitedUntil = 0;
      }
    }
    async message(id, text, opts = {}) {
      await this.patch(id, (t, s) => {
        const now = this.now();
        this.markHealthy(t, s);
        if (opts.checked) { t.checks = (t.checks || 0) + 1; t.lastCheckAt = now; }
        if (opts.action) t.actions = (t.actions || 0) + 1;
        const key = opts.logKey ?? text;
        const isImmediate = opts.alwaysLog || opts.level === 'action' || opts.level === 'warn';
        const shouldLog = isImmediate || key !== t.lastLogKey || now - (t.lastLogAt || 0) >= HEARTBEAT_MS;
        t.message = text;
        if (shouldLog) {
          const suffix = !isImmediate && key === t.lastLogKey ? `（已检查 ${t.checks || 1} 次）` : '';
          pushLog(s, opts.level || 'info', `${text}${suffix}`, { task: t.name, code: opts.code }, now);
          t.lastLogKey = key; t.lastLogAt = now;
        }
      });
    }
    async success(id, instance, completedVia) {
      await this.patch(id, (t, s) => {
        const now = this.now();
        t.checks = (t.checks || 0) + 1; t.lastCheckAt = now;
        this.markHealthy(t, s);
        t.status = 'success'; t.instanceUuid = instance.uuid; t.message = 'GPU 开机成功'; t.completedAt = now;
        if (completedVia) t.completedVia = completedVia;
        s.events.push({ id: t.id, taskName: t.name, instanceUuid: instance.uuid, createdAt: now,
          desktop: false, sound: false, server: false, serverAttempts: 0, nextAt: 0 });
        const via = completedVia === 'original' ? '（原实例）' : t.kind === 'clone' ? '（克隆实例）' : '';
        pushLog(s, 'success', `GPU 开机成功${via} (${instance.uuid})`, { task: t.name }, now);
      });
    }
    async preferOriginal(task, source, ctx = {}) {
      if (isGpuRunning(source)) { await this.success(task.id, source, 'original'); return true; }
      // 已发送的原实例开机请求必须先确认结果，不能并行创建克隆实例。
      if (task.sourceStartIntent) {
        if (source.status === 'starting') {
          await this.patch(task.id, t => { t.sourceStartIntent.observedStarting = true; });
        } else if (task.sourceStartIntent.observedStarting && shutdownStates.has(source.status)) {
          await this.patch(task.id, (t, s) => {
            t.sourceStartIntent = null; t.sourceRetryAfter = this.now() + s.settings.intervalSeconds * 1000;
            pushLog(s, 'warn', '原实例启动后再次关机，允许转入备用克隆', { task: t.name }, this.now());
          });
          return false;
        }
        await this.message(task.id, '原实例开机请求待确认，优先等待其结果，暂不克隆', { logKey: 'orig-intent-wait', checked: true }); return true;
      }
      if (!(source.status === 'running' && source.start_mode === 'non_gpu') && !shutdownStates.has(source.status)) {
        await this.message(task.id, `优先等待原实例状态变化（${source.status}），暂不克隆`, { logKey: `orig-status-${source.status}`, checked: true }); return true;
      }
      if ((task.sourceRetryAfter || 0) > this.now()) return false;
      if (!source.machine_id || !Number.isInteger(Number(source.req_gpu_amount)) || Number(source.req_gpu_amount) < 1) {
        await this.message(task.id, '等待确认原实例主机和卡数，暂不克隆', { logKey: 'orig-meta-wait', checked: true }); return true;
      }
      const machine = await this.api.machineDetail(source.machine_id, task.account);
      if (!hasEnoughGpu(machine, source.req_gpu_amount)) {
        ctx.origHint = [3, 4, 5, 6].includes(Number(machine?.on_line))
          ? `原主机维护中 (on_line=${machine.on_line})`
          : `原主机空闲 ${machine?.gpu_idle_num ?? '?'} / 需 ${source.req_gpu_amount} 张`;
        return false;
      }
      if (source.status === 'running') {
        if (task.lastAction?.type === 'off' && this.now() - task.lastAction.at < 60000) {
          await this.message(task.id, '原主机有卡，等待无卡实例关机后优先开机', { logKey: 'orig-off-wait', checked: true }); return true;
        }
        if (!await this.patch(task.id, t => { t.lastAction = { type: 'off', at: this.now() }; return true; })) return true;
        await this.api.powerOff(source.uuid, task.account);
        await this.message(task.id, `原主机空闲 ${machine.gpu_idle_num} / 需 ${source.req_gpu_amount} 张，已请求关机准备优先开机 (${source.uuid})`, { level: 'action', action: true, checked: true }); return true;
      }
      if (!await this.patch(task.id, t => { t.sourceStartIntent = { at: this.now(), observedStarting: false }; return true; })) return true;
      try {
        await this.api.powerOn(source.uuid, task.account);
        await this.message(task.id, `原主机空闲 ${machine.gpu_idle_num} / 需 ${source.req_gpu_amount} 张，已优先请求原实例开机 (${source.uuid})`, { level: 'action', action: true, checked: true }); return true;
      } catch (error) {
        if (error.uncertain) throw error;
        const stopFallback = ['AuthorizeFailed', 'AccountChanged'].includes(error.code) || error.rateLimited;
        await this.patch(task.id, (t, s) => {
          t.sourceStartIntent = null; t.sourceRetryAfter = this.now() + s.settings.intervalSeconds * 1000;
          if (!stopFallback) pushLog(s, 'warn', `原实例开机被拒绝：${error.message}，转入备用克隆`, { task: t.name, code: error.code }, this.now());
        });
        if (stopFallback) throw error;
        return false; // 明确开机失败时才尝试克隆备用路径。
      }
    }
    async step(id) {
      let t = this.read().tasks.find(t => t.id === id);
      if (!t || !active(t) || (t.nextAt || 0) > this.now()) return;
      let checked = false;
      try {
        const rows = await this.api.instances(t.account);
        t = this.read().tasks.find(t => t.id === id);
        if (!t || !active(t)) return;
        if (['new', 'clone'].includes(t.kind) && !t.instanceUuid) {
          const found = rows.filter(r => r.name === t.marker);
          if (found.length > 1) { await this.message(id, `发现 ${found.length} 个同名创建结果 (${t.marker})，请在控制台核对；任务保留`, { level: 'warn', logKey: 'dup-marker', checked: true }); return; }
          if (found.length === 1) {
            await this.patch(id, (t, s) => {
              t.instanceUuid = found[0].uuid; t.intent = null;
              pushLog(s, 'info', `通过名称 ${t.marker} 认领到已创建实例 (${found[0].uuid})`, { task: t.name }, this.now());
            });
            t = this.read().tasks.find(t => t.id === id);
            if (!active(t)) return;
          } else if (t.intent) {
            await this.message(id, `创建结果待核对，持续查找实例 ${t.marker}，不会重复下单`, { level: 'warn', logKey: 'intent-pending', checked: true }); return;
          } else {
            let source;
            const ctx = {};
            if (t.kind === 'clone') {
              source = rows.find(r => r.uuid === t.sourceUuid);
              if (!source) { await this.message(id, '等待源实例出现，未创建新实例', { logKey: 'clone-no-source', checked: true }); return; }
              if (await this.preferOriginal(t, source, ctx)) return;
              if (source.status !== 'running' && !shutdownStates.has(source.status)) {
                await this.message(id, `等待源实例状态变化（${source.status}），准备克隆`, { logKey: `clone-source-${source.status}`, checked: true }); return;
              }
              const config = applyCloneFilters(cloneSourceConfig(source, await this.api.snapshot(source.uuid, t.account), await this.api.regions(t.account)), t.targetFilters);
              if (!await this.patch(id, task => { task.config = config; return true; })) return;
              t = this.read().tasks.find(t => t.id === id);
              if (!active(t)) return;
            }
            const inventory = await this.api.machines(t.config, t.account);
            const machines = t.kind === 'clone' ? sortMachines(inventory.filter(m => {
              const c = cloneTargetConfig(t.config, m);
              return c && m.machine_id !== rows.find(r => r.uuid === t.sourceUuid)?.machine_id && matchesMachine(m, c);
            }), t.config) : sortMachines(inventory, t.config);
            if (!machines.length) {
              const detail = `${ctx.origHint ? `${ctx.origHint}；` : ''}目标库存返回 ${inventory.length} 台，符合条件 0 台`;
              await this.message(id, `${source?.status === 'running' ? '保持源实例运行，等待符合筛选的空闲 GPU 后再关机克隆' : '等待符合条件的空闲 GPU'}（${detail}）`,
                { logKey: source?.status === 'running' ? 'clone-wait-gpu' : 'new-wait-gpu', checked: true }); return;
            }
            // 查找克隆主机期间原主机可能刚释放 GPU，下单前再次给原实例优先权。
            if (source) {
              const latest = this.read().tasks.find(task => task.id === id);
              if (!active(latest) || await this.preferOriginal(latest, source)) return;
            }
            if (source && !shutdownStates.has(source.status)) {
              const first = machines[0];
              if (!t.lastAction || this.now() - t.lastAction.at >= 60000) {
                if (!await this.patch(id, t => { t.lastAction = { type: 'off', at: this.now() }; return true; })) return;
                await this.api.powerOff(source.uuid, t.account);
                await this.message(id, `发现 ${machines.length} 台符合条件主机（首选 ${first.gpu_name} / ${first.machine_id}），已请求关机源实例 (${source.uuid})`, { level: 'action', action: true, checked: true }); return;
              }
              await this.message(id, `发现 ${machines.length} 台符合条件主机，等待源实例关机后克隆`, { logKey: 'clone-wait-off', checked: true }); return;
            }
            const machine = machines[0];
            const kindLabel = t.kind === 'clone' ? '克隆' : '创建';
            const regionLabel = machine.region_name || machine.region_sign;
            const prepared = await this.patch(id, (t, s) => {
              const now = this.now();
              this.markHealthy(t, s);
              t.checks = (t.checks || 0) + 1; t.lastCheckAt = now; t.actions = (t.actions || 0) + 1;
              t.intent = { at: now, machineId: machine.machine_id };
              t.message = `正在${kindLabel}：${machine.gpu_name} / ${regionLabel} (${machine.machine_id})`;
              t.lastLogKey = `submit-${machine.machine_id}`; t.lastLogAt = now;
              pushLog(s, 'action', `发现 ${machines.length} 台符合条件主机，正在${kindLabel}：${machine.gpu_name} / ${regionLabel}，主机 ${machine.machine_id}，空闲 ${machine.gpu_idle_num} 卡`, { task: t.name }, now);
              return clone(t);
            });
            checked = true;
            if (!prepared || !active(this.read().tasks.find(t => t.id === id))) return;
            try {
              const result = prepared.kind === 'clone' ? await this.api.clone(prepared, machine) : await this.api.create(prepared, machine);
              const uuid = typeof result === 'string' ? result : result?.instance_uuid || result?.uuid;
              // 取消后的已发送请求仍需保存返回值，以便显示其实际结果。
              await this.update(s => { const task = s.tasks.find(t => t.id === id); if (!task) return;
                if (uuid) { task.instanceUuid = uuid; task.intent = null; }
                const text = active(task)
                  ? (uuid ? `${kindLabel}已受理 (${uuid})，等待 GPU 运行` : `${kindLabel}已受理但未返回 UUID，持续核对 ${prepared.marker}`)
                  : `已取消；${kindLabel}请求已发送${uuid ? ` (${uuid})` : ''}，请核对控制台`;
                task.message = text;
                pushLog(s, active(task) && uuid ? 'action' : 'warn', text, { task: task.name }, this.now());
              });
            } catch (error) {
              if (!error.uncertain) await this.patch(id, t => { t.intent = null; });
              throw error;
            }
            return;
          }
        }
        const row = rows.find(r => r.uuid === t.instanceUuid);
        if (!row) { await this.message(id, '等待实例出现在列表中；请确认实例未被释放', { level: 'warn', logKey: 'missing-row', checked: true }); return; }
        if (t.kind === 'clone' && row.status === 'created_clone_failed') {
          if (t.lastAction?.type === 'retryClone' && this.now() - t.lastAction.at < 60000) {
            await this.message(id, '重试克隆冷却中，等待响应', { logKey: 'retry-clone-wait', checked: true }); return;
          }
          if (!await this.patch(id, t => { t.lastAction = { type: 'retryClone', at: this.now() }; return true; })) return;
          await this.api.retryClone(row.uuid, t.account);
          await this.message(id, `已请求重试原克隆实例 (${row.uuid})，不重复创建`, { level: 'action', action: true, checked: true }); return;
        }
        if (isGpuRunning(row)) {
          if (t.kind === 'clone' && !cloneDataReady(row)) {
            const copyStatus = row.additional_info?.copy_data_disk_after_clone_status || '状态待确认';
            await this.message(id, `GPU 已运行，等待数据盘复制完成：${copyStatus}`, { logKey: `clone-copy-${copyStatus}`, checked: true }); return;
          }
          await this.success(id, row); return;
        }
        if (row.status === 'running' && row.start_mode === 'non_gpu') {
          if (t.lastAction?.type === 'off' && this.now() - t.lastAction.at < 60000) {
            await this.message(id, '等待无卡实例关机完成', { logKey: 'non-gpu-off-wait', checked: true }); return;
          }
          if (!row.machine_id || !Number.isInteger(Number(row.req_gpu_amount)) || Number(row.req_gpu_amount) < 1) {
            await this.message(id, '保持无卡模式运行，等待确认主机和所需 GPU 数量', { level: 'warn', logKey: 'non-gpu-meta', checked: true }); return;
          }
          const machine = await this.api.machineDetail(row.machine_id, t.account);
          if (!hasEnoughGpu(machine, row.req_gpu_amount)) {
            const reason = [3, 4, 5, 6].includes(Number(machine?.on_line))
              ? `原主机维护中 (on_line=${machine.on_line})`
              : `原主机空闲 ${machine?.gpu_idle_num ?? '?'} / 需 ${row.req_gpu_amount} 张`;
            await this.message(id, `保持无卡模式运行，等待原主机库存（${reason}）`, { logKey: 'non-gpu-wait', checked: true }); return;
          }
          if (!await this.patch(id, t => { t.lastAction = { type: 'off', at: this.now() }; return true; })) return;
          await this.api.powerOff(row.uuid, t.account);
          await this.message(id, `原主机空闲 ${machine.gpu_idle_num} / 需 ${row.req_gpu_amount} 张，已请求无卡关机准备抢卡`, { level: 'action', action: true, checked: true });
        } else if (shutdownStates.has(row.status)) {
          if (t.lastAction?.type === 'on' && this.now() - t.lastAction.at < 30000) {
            await this.message(id, '等待开机结果', { logKey: 'power-on-wait', checked: true }); return;
          }
          if (!await this.patch(id, t => { t.lastAction = { type: 'on', at: this.now() }; return true; })) return;
          await this.api.powerOn(row.uuid, t.account);
          await this.message(id, `已发送 GPU 开机请求 (${row.uuid})，等待 GPU 运行`, { level: 'action', action: true, checked: true });
        } else if (['new', 'clone'].includes(t.kind) && ['create_failed', 're_init_failed'].includes(row.status)) {
          if (t.lastAction?.type === 'init' && this.now() - t.lastAction.at < 60000) {
            await this.message(id, '重试初始化冷却中，等待响应', { logKey: 'init-wait', checked: true }); return;
          }
          if (!await this.patch(id, t => { t.lastAction = { type: 'init', at: this.now() }; return true; })) return;
          await this.api.init(row.uuid, t.account);
          await this.message(id, `已请求重试初始化原实例 (${row.uuid})`, { level: 'action', action: true, checked: true });
        } else {
          await this.message(id, `等待实例状态变化：${row.status} / ${row.start_mode || '模式未知'}`, { logKey: `state-${row.status}-${row.start_mode || ''}`, checked: true });
        }
      } catch (error) {
        await this.patch(id, (t, s) => {
          const now = this.now();
          if (!checked) { t.checks = (t.checks || 0) + 1; t.lastCheckAt = now; }
          t.errors = (t.errors || 0) + 1;
          const base = s.settings.intervalSeconds * 1000;
          const backoff = Math.min(300000, base * 2 ** Math.min(t.errors - 1, 5));
          const waitMs = Math.max(backoff, error.retryAfterMs || 0);
          t.nextAt = now + waitMs;
          t.lastErrorCode = error.code || 'Error';
          t.lastErrorAt = now;
          if (error.rateLimited) {
            t.rateLimitedUntil = t.nextAt;
            t.rateLimitCount = (t.rateLimitCount || 0) + 1;
          }
          const raw = error.message || '发生异常，稍后重试';
          const detail = `${raw}${error.path ? ` [${error.path}]` : ''}${error.uncertain ? '（结果不确定，暂不重复提交）' : ''}；连续失败 ${t.errors} 次，${Math.ceil(waitMs / 1000)} 秒后重试（${formatClock(t.nextAt)}）`;
          t.message = `${raw}；${Math.ceil(waitMs / 1000)} 秒后重试`;
          t.lastError = detail;
          t.lastLogKey = `err-${error.code || 'Error'}`; t.lastLogAt = now;
          pushLog(s, error.rateLimited ? 'limit' : 'error', detail, { task: t.name, code: error.code || 'Error' }, now);
        });
      }
    }
    async tick() {
      // 每个目标一轮最多一个写请求，独立完成；顺序提交避免库存和创建请求互相竞争。
      for (const t of this.read().tasks.filter(active)) await this.step(t.id);
    }
  }
  function serverChanUrl(key) {
    if (/^SCT[A-Za-z0-9]+$/.test(key)) return `https://sctapi.ftqq.com/${key}.send`;
    const match = key.match(/^sctp(\d+)t[A-Za-z0-9]+$/);
    if (match) return `https://${match[1]}.push.ft07.com/send/${key}.send`;
    throw new Error('SendKey 格式不正确，需要 SCT… 或 sctp…');
  }
  function validateNew(c) {
    if (!c.gpus?.length || !c.regions?.length || !c.image?.uuid) throw new Error('请选择 GPU、地区和镜像');
    if (!Number.isInteger(c.gpuCount) || c.gpuCount < 1) throw new Error('GPU 数量必须为正整数');
    if (![c.minExpandGb, c.expandGb].every(x => Number.isInteger(x) && x >= 0)) throw new Error('磁盘容量必须为非负整数');
    if (c.minMemoryGb !== undefined && (!Number.isFinite(c.minMemoryGb) || c.minMemoryGb < 0)) throw new Error('最低内存容量必须为非负数');
    if (c.driver.mode === 'minimum' && compareVersion(c.driver.value, '0') === null) throw new Error('请等待驱动加载完成并选择最低版本');
    if (c.driver.mode === 'exact' && !c.driver.value.split(/[,，\s]+/).filter(Boolean).length) throw new Error('请等待驱动加载完成并选择指定版本');
    if (c.driver.mode === 'exact' && c.driver.value.split(/[,，\s]+/).filter(Boolean).some(v => compareVersion(v, '0') === null)) throw new Error('驱动版本请用数字和点，多版本用逗号分隔');
  }
  // 无需构建即可在 Node 中测试业务逻辑；浏览器执行从此处开始。
  if (typeof module === 'object' && module.exports) {
    module.exports = { Api, ApiError, Engine, fresh, compareVersion, matchesMachine, sortMachines, createPayload,
      cloneSourceConfig, cloneTargetConfig, cloneDefaults, clonePayload, cloneDataReady, applyCloneFilters, hasEnoughGpu,
      groupRegions, regionalGpuOptions, availableDrivers, instanceDisplay, flattenImages, isGpuRunning,
      parseRetryAfter, isRateLimit, serverChanUrl, validateNew }; return;
  }
  if (window.top !== window.self || document.getElementById('autodl-helper-host')) return;
  function session() {
    try {
      const user = JSON.parse(localStorage.getItem('user') || '{}');
      const identity = user.uuid || user.id;
      return { token: localStorage.getItem('token'), account: identity ? `${identity}:${user.sub_name || ''}` : '',
        subUser: !!user.sub_name, appVersion: JSON.parse(localStorage.getItem('app_version') || '{}').version || '0.0.0' };
    } catch { return { token: null, account: '' }; }
  }
  const read = () => GM_getValue(KEY, fresh());
  let onState = () => {};
  async function update(fn) {
    if (!navigator.locks) throw new Error('此浏览器缺少 Web Locks，请使用新版 Chrome 或 Edge');
    return navigator.locks.request(`${KEY}-state`, async () => {
      const s = read(), result = fn(s); GM_setValue(KEY, s); onState(); return result;
    });
  }
  const api = new Api(session), engine = new Engine({ api, read, update });
  let audio;
  async function enableSound() {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    await audio.resume();
  }
  async function beep() {
    await enableSound();
    if (audio.state !== 'running') throw new Error('请点击“测试提醒”解锁提示音');
    for (const offset of [0, 0.25, 0.5]) {
      const o = audio.createOscillator(), gain = audio.createGain();
      o.type = 'sine'; o.frequency.value = 880; gain.gain.value = 0.08;
      o.connect(gain); gain.connect(audio.destination); o.start(audio.currentTime + offset); o.stop(audio.currentTime + offset + 0.15);
    }
  }
  function sendServer(key, title, desp) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({ method: 'POST', url: serverChanUrl(key), timeout: 15000, anonymous: true,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        data: new URLSearchParams({ title, desp }).toString(),
        onload: res => { try { const data = JSON.parse(res.responseText);
          if (res.status >= 200 && res.status < 300 && (data.code === 0 || data.errno === 0)) resolve();
          else reject(new Error('Server酱未接受通知，请检查 SendKey 和额度'));
        } catch { reject(new Error('Server酱返回内容异常')); } },
        onerror: () => reject(new Error('Server酱网络异常')), ontimeout: () => reject(new Error('Server酱通知超时')) });
    });
  }
  async function dispatchEvents() {
    for (const event of read().events) {
      const settings = read().settings;
      const title = `AutoDL 抢卡成功：${event.taskName}`;
      const text = `实例 ${event.instanceUuid} 已进入 GPU 运行状态`;
      if (!event.desktop && settings.desktop) {
        try {
          GM_notification({ title, text, timeout: 10000 });
          await update(s => { const e = s.events.find(e => e.id === event.id); if (e) e.desktop = true; });
        } catch { /* 通知权限异常不影响声音、微信通知和其他任务。 */ }
      }
      if (!event.sound && settings.sound) {
        try { await beep(); await update(s => { const e = s.events.find(e => e.id === event.id); if (e) e.sound = true; }); }
        catch { /* 浏览器的自动播放限制不会影响抢卡；面板提醒用户解锁声音。 */ }
      }
      if (!event.server && settings.serverChan && settings.sendKey && event.nextAt <= Date.now()) {
        try {
          await sendServer(settings.sendKey, title, `${text}\n\n任务：${event.taskName}\n\n[查看实例](https://www.autodl.com/console/instance/list)`);
          await update(s => { const e = s.events.find(e => e.id === event.id); if (e) { e.server = true; e.error = ''; }
            pushLog(s, 'success', 'Server酱微信通知已发送', { task: event.taskName }); });
        } catch (error) {
          await update(s => { const e = s.events.find(e => e.id === event.id); if (e) {
            e.serverAttempts++; e.nextAt = Date.now() + Math.min(3600000, 60000 * 2 ** Math.min(e.serverAttempts, 6)); e.error = error.message;
          } pushLog(s, 'warn', `Server酱通知失败：${error.message}，稍后退避重试`, { task: event.taskName }); });
        }
      }
    }
  }
  let runner = false, busy = false, loopTimer;
  async function loop() {
    if (busy) return;
    clearTimeout(loopTimer);
    busy = true;
    try {
      if (!navigator.locks) { notice('当前浏览器不支持任务互斥，请使用新版 Chrome 或 Edge'); return; }
      await navigator.locks.request(`${KEY}-runner`, { ifAvailable: true }, async lock => {
        runner = !!lock; renderTasks(); if (!lock) return;
        if ((read().nextCycleAt || 0) > Date.now()) return;
        const started = Date.now(), hadActive = read().tasks.some(active);
        await update(s => { s.nextCycleAt = started + s.settings.intervalSeconds * 1000; });
        await engine.tick(); await dispatchEvents();
        const finished = Date.now();
        await update(s => {
          if (hadActive) { s.lastCycleAt = finished; s.lastCycleDurationMs = finished - started; s.cycleCount = (s.cycleCount || 0) + 1; }
          s.lastCycleError = ''; s.nextCycleAt = finished + s.settings.intervalSeconds * 1000;
        });
      });
    } catch (error) {
      notice(error.message);
      try { await update(s => { s.lastCycleError = error.message; pushLog(s, 'error', `轮询异常：${error.message}`); }); } catch {}
    }
    finally { busy = false; loopTimer = setTimeout(loop, Math.max(1, Number(read().settings.intervalSeconds) || 10) * 1000); }
  }

  const host = document.createElement('div'); host.id = 'autodl-helper-host';
  document.documentElement.appendChild(host);
  const root = host.attachShadow({ mode: 'open' });
  const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key === 'class') node.className = value;
      else if (key in node) node[key] = value;
      else node.setAttribute(key, value);
    }
    node.append(...children.filter(x => x != null)); return node;
  };
  const button = (text, fn, cls = '') => el('button', { type: 'button', onclick: fn, class: cls }, text);
  const input = (type, value, attrs = {}) => el('input', { type, value, ...attrs });
  const label = (text, field) => {
    field.setAttribute('aria-label', text);
    return el('label', {}, el('span', {}, text), field);
  };
  const section = (step, title, description, ...children) => el('section', { class: 'section' },
    el('h3', { class: 'section-title' }, ...(step ? [el('span', { class: 'step' }, String(step))] : []), title),
    description ? el('p', { class: 'muted' }, description) : null, ...children);
  const safeAction = fn => async () => { try { await fn(); } catch (error) { notice(error.message); } };
  const style = el('style', {}, `
    :host{all:initial;font:14px/1.6 system-ui,"Microsoft YaHei",sans-serif;color:#24334a}
    *{box-sizing:border-box}button,input,select{font:inherit}button{cursor:pointer;border:1px solid #d5dfeb;border-radius:7px;padding:5px 10px;background:#fff;color:#24334a}
    button:hover{background:#edf3fa}button:disabled{opacity:.5;cursor:wait}.primary{background:#225bd6;color:white;border-color:#225bd6}.primary:hover{background:#1949b4}.danger{color:#ba2c36}
    .launcher{position:fixed;right:22px;bottom:24px;z-index:2147483646;box-shadow:0 4px 20px #1233;padding:12px 18px}
    .panel{position:fixed;right:22px;bottom:80px;width:min(600px,calc(100vw - 24px));max-height:80vh;overflow:auto;background:#fff;border:1px solid #d5dfeb;border-radius:14px;box-shadow:0 14px 60px #10203940;z-index:2147483646;padding:18px}
    .head,.bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}.head strong{font-size:19px}.tabs{display:flex;gap:7px;flex-wrap:wrap;margin:14px 0}.selected{background:#e8efff;color:#225bd6}
    .muted{color:#61728c;font-size:12px;white-space:pre-line}.notice{background:#fff3d9;border-radius:7px;padding:8px;margin:10px 0;white-space:pre-wrap}
    .card{border:1px solid #e0e7f0;border-radius:10px;padding:12px;margin:10px 0;overflow-wrap:anywhere}.success{border-color:#8cca9f;background:#f2fcf5}
    label{display:flex;flex-direction:column;gap:4px;margin:10px 0}input,select{width:100%;border:1px solid #cdd8e6;border-radius:7px;padding:7px;background:white;color:#24334a}input[type=checkbox]{width:auto;margin:0 6px 0 0}
    .check{display:flex;flex-direction:row;align-items:center;margin:8px 0}.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}.picks{display:flex;gap:6px;flex-wrap:wrap;max-height:155px;overflow:auto}.ordered{margin:6px 0;display:flex;gap:6px;align-items:center}.ordered span{flex:1}.row{display:flex;align-items:center;gap:7px}.row input{flex:1}
    .status{font-size:12px;color:#225bd6}.log{font:12px/1.7 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}hr{border:0;border-top:1px solid #e2e9f2;margin:16px 0}[hidden]{display:none!important}
    .top{position:sticky;top:-18px;z-index:2;background:#fff;margin:-18px -18px 10px;padding:18px 18px 0;border-bottom:1px solid #e2e9f2}
    .section{background:#f5f8fc;border:1px solid #e1e8f2;border-radius:12px;padding:14px;margin:12px 0;min-width:0}
    .section-title{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:650;margin:0 0 7px}.step{display:inline-flex;align-items:center;justify-content:center;width:23px;height:23px;flex:none;border-radius:7px;background:#e4edff;color:#225bd6;font-size:12px}
    .section .picks{margin:10px 0}.section label:last-child{margin-bottom:0}.section .grid label{margin:6px 0}.section fieldset{border:0;padding:0;margin:0;min-width:0}.section fieldset:disabled{opacity:.6}.section .ordered{background:#fff;border-radius:7px;padding:4px 7px}.section .ordered button{padding:2px 8px}
    .section-title + .muted{margin:0 0 10px}.section-footer{border-top:1px solid #e1e8f2;padding-top:12px;margin-top:12px}.section-footer button{width:100%;padding:9px}.picker-title{color:#4d5f7a;font-size:12px}
    @media(max-width:520px){.grid{grid-template-columns:1fr;gap:0}.panel{right:12px;padding:14px}.top{top:-14px;margin:-14px -14px 10px;padding:14px 14px 0}}
    .instance-option{background:#fff;border:1px solid #e1e8f2;border-radius:9px;padding:10px;gap:4px}.instance-detail{display:flex;flex-direction:column;gap:3px;min-width:0}.instance-meta{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12px}.state-badge{border-radius:5px;padding:1px 7px;background:#edf1f6;color:#61728c}.state-running{background:#e5f6eb;color:#18723b}.state-shutdown{background:#fdebed;color:#b32939}.driver-choices{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:8px;margin:10px 0}.driver-choices label.check{display:flex;align-items:center;gap:8px;margin:0;padding:8px 10px;min-height:38px;background:#fff;border:1px solid #d5dfeb;border-radius:7px;font-variant-numeric:tabular-nums}.driver-choices input[type=checkbox]{flex:none;margin:0}.driver-choices label:has(input:checked){background:#e8efff;border-color:#a7bff5}
    .log-list{display:flex;flex-direction:column;gap:6px;margin-top:10px}.log-item{border:1px solid #e1e8f2;border-radius:8px;padding:7px 9px;background:#fff;font:12px/1.55 ui-monospace,monospace;overflow-wrap:anywhere}.log-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:2px;color:#61728c}.log-text{white-space:pre-wrap;color:#24334a}.log-badge{border-radius:4px;padding:0 5px;font:11px/1.6 system-ui,"Microsoft YaHei",sans-serif;font-weight:600;background:#edf1f6;color:#61728c}.log-action{background:#e8efff;color:#225bd6}.log-success{background:#e5f6eb;color:#18723b}.log-limit{background:#fff3d9;color:#9a5700}.log-warn{background:#fff6e0;color:#8a5a00}.log-error{background:#fdebed;color:#b32939}.log-item-limit{border-color:#f0cf8e;background:#fffcf4}.log-item-error{border-color:#f0b8bf;background:#fff8f9}.log-alert{border-radius:7px;padding:7px 9px;margin:8px 0;font-size:12px}.log-task{background:#fff;border:1px solid #e1e8f2;border-radius:8px;padding:8px 10px;margin-top:8px;font-size:12px}.log-filters{display:flex;gap:6px;flex-wrap:wrap}
  `);
  const panel = el('section', { class: 'panel', hidden: true });
  const launcher = button('AutoDL 抢卡', () => { panel.hidden = !panel.hidden; renderTasks(); }, 'launcher primary');
  const noticeBox = el('div', { class: 'notice', hidden: true });
  function notice(text) { noticeBox.textContent = text; noticeBox.hidden = !text; }
  const statusLine = el('div', { class: 'muted' });
  const views = {}, tabs = el('nav', { class: 'tabs' });
  function show(name) {
    for (const [key, view] of Object.entries(views)) view.hidden = key !== name;
    for (const b of tabs.children) b.classList.toggle('selected', b.dataset.name === name);
    renderTasks();
    if (name === 'existing') autoLoad('instances', loadInstances, 0);
    if (name === 'new' && !regionsLoaded) autoLoad('regions', loadRegions, 0);
  }
  for (const [name, title] of [['tasks', '任务'], ['existing', '抢开机'], ['new', '抢新实例'], ['settings', '设置'], ['logs', '日志']]) {
    const b = button(title, () => show(name)); b.dataset.name = name; tabs.append(b);
    views[name] = el('div', { hidden: name !== 'tasks' });
  }
  panel.append(el('div', { class: 'top' },
    el('header', { class: 'head' }, el('strong', {}, 'AutoDL 抢卡助手'), button('收起', () => { panel.hidden = true; })),
    el('div', { class: 'muted' }, '普通容器实例 · 按量计费 · 保持本页面打开'), statusLine, noticeBox, tabs), ...Object.values(views));
  root.append(style, panel, launcher);
  let logFilter = 'all', lastLogSig = '';
  const LOG_LABELS = { info: '信息', action: '动作', success: '成功', limit: '限流', warn: '警告', error: '错误' };
  const LOG_FILTERS = [['all', '全部'], ['action', '动作'], ['limit', '限流'], ['error', '异常']];
  const matchLogFilter = (entry, filter) => filter === 'all' || (filter === 'action' ? ['action', 'success'].includes(entry.level) : filter === 'limit' ? entry.level === 'limit' : ['error', 'warn'].includes(entry.level));
  const logSummaryBody = el('div');
  const logFilterButtons = Object.fromEntries(LOG_FILTERS.map(([key, labelText]) => [key, button(labelText, () => { logFilter = key; renderTasks(); })]));
  const logClearBtn = button('清空日志', safeAction(async () => { await update(st => { st.logs = []; }); }));
  const logList = el('div', { class: 'log-list' });
  views.logs.append(section(null, '运行状态', null, logSummaryBody),
    el('div', { class: 'bar' }, el('div', { class: 'log-filters' }, ...Object.values(logFilterButtons)), logClearBtn),
    logList);
  function renderLogs(s, current) {
    const now = Date.now(), logs = Array.isArray(s.logs) ? s.logs : [];
    const activeTasks = current.filter(active);
    const runnerText = !session().token ? '未登录，暂停监控' : !activeTasks.length ? '无待完成任务' : runner ? '此页面执行监控' : '等待执行轮次 / 其他页面监控';
    const cycleText = s.cycleCount ? `第 ${s.cycleCount} 轮 · 最近 ${formatClock(s.lastCycleAt)}（${s.lastCycleDurationMs || 0}ms） · 下次 ${formatClock(s.nextCycleAt)}` : '尚无监控轮次';
    const summaryNodes = [el('div', { class: 'muted' }, `${runnerText} · ${cycleText}`)];
    const limited = activeTasks.filter(t => (t.rateLimitedUntil || 0) > now);
    const errored = activeTasks.filter(t => (t.errors || 0) > 0 && (t.rateLimitedUntil || 0) <= now);
    if (limited.length) {
      const nextUntil = Math.max(...limited.map(t => t.rateLimitedUntil));
      summaryNodes.push(el('div', { class: 'log-alert log-limit' }, `限流退避中：${limited.map(t => `${t.name}（${t.lastErrorCode || '限流'}）`).join('、')} · 预计 ${formatClock(nextUntil)} 恢复（剩 ${Math.max(1, Math.ceil((nextUntil - now) / 1000))} 秒）`));
    }
    if (errored.length) {
      summaryNodes.push(el('div', { class: 'log-alert log-error' }, `异常退避中：${errored.map(t => `${t.name}（${t.lastErrorCode || '错误'}，连续 ${t.errors} 次）`).join('、')}`));
    }
    if (s.lastCycleError) summaryNodes.push(el('div', { class: 'log-alert log-error' }, `轮询异常：${s.lastCycleError}`));
    for (const t of activeTasks) {
      const isLimited = (t.rateLimitedUntil || 0) > now;
      const isErrored = !isLimited && (t.errors || 0) > 0;
      const badgeCls = isLimited ? 'log-limit' : isErrored ? 'log-error' : t.intent ? 'log-warn' : 'log-action';
      const badgeText = isLimited ? '限流退避' : isErrored ? '错误退避' : t.intent ? '等待核对' : '监控中';
      const waitText = (t.nextAt || 0) > now ? ` · 下次 ${formatClock(t.nextAt)}（剩 ${Math.max(1, Math.ceil((t.nextAt - now) / 1000))}s）` : '';
      const limitText = t.rateLimitCount ? ` · 限流 ${t.rateLimitCount} 次` : '';
      summaryNodes.push(el('div', { class: 'log-task' },
        el('div', { class: 'bar' }, el('strong', {}, t.name), el('span', { class: `log-badge ${badgeCls}` }, badgeText)),
        el('div', { class: 'muted' }, `检查 ${t.checks || 0} 次 · 动作 ${t.actions || 0} 次 · 最近 ${formatClock(t.lastCheckAt)}${waitText}${limitText}`),
        el('div', {}, t.message || '等待首次检查')));
    }
    logSummaryBody.replaceChildren(...summaryNodes);
    for (const [key, labelText] of LOG_FILTERS) {
      const n = logs.filter(l => matchLogFilter(l, key)).length;
      const btn = logFilterButtons[key];
      btn.textContent = `${labelText} (${n})`;
      btn.classList.toggle('selected', logFilter === key);
    }
    logClearBtn.disabled = !logs.length;
    const sig = `${logFilter}|${logs.length}|${logs[0]?.at || 0}|${logs[0]?.text || ''}`;
    if (sig === lastLogSig) return;
    lastLogSig = sig;
    const filtered = logs.filter(l => matchLogFilter(l, logFilter));
    const items = [];
    if (!filtered.length) items.push(el('p', { class: 'muted' }, logs.length ? '当前筛选无日志' : '暂无日志'));
    for (const l of filtered) {
      const level = LOG_LABELS[l.level] ? l.level : 'info';
      const itemCls = level === 'limit' ? 'log-item log-item-limit' : level === 'error' ? 'log-item log-item-error' : 'log-item';
      items.push(el('div', { class: itemCls },
        el('div', { class: 'log-head' },
          el('span', { class: `log-badge log-${level}` }, LOG_LABELS[level]),
          l.code ? el('span', {}, `[${l.code}]`) : null,
          l.task ? el('strong', {}, l.task) : null,
          el('span', {}, formatDateTime(l.at))),
        el('div', { class: 'log-text' }, l.text)));
    }
    logList.replaceChildren(...items);
  }
  function renderTasks() {
    const s = read(), account = session().account;
    const current = s.tasks.filter(t => t.account === account);
    const count = current.filter(active).length;
    launcher.textContent = `AutoDL 抢卡 · ${count} 待完成`;
    statusLine.textContent = !session().token ? '等待登录；已保存的任务继续保留' :
      `${count} 个任务待完成 · ${runner ? '此页面执行监控' : '等待执行轮次 / 其他页面监控'} · ${s.settings.intervalSeconds} 秒间隔`;
    views.tasks.replaceChildren(el('p', { class: 'muted' }, '两种模式独立完成。创建请求发出后，取消任务不会撤回请求或关闭实例。'));
    if (!current.length) views.tasks.append(el('p', {}, '还没有任务。选择“抢开机”或“抢新实例”开始。'));
    for (const t of current) {
      const card = el('article', { class: `card ${t.status === 'success' ? 'success' : ''}` });
      const actions = el('div', { class: 'bar' }, el('strong', {}, t.name));
      if (active(t)) actions.append(button('取消任务', safeAction(async () => {
        await update(s => { const task = s.tasks.find(x => x.id === t.id); if (active(task)) {
          task.status = 'cancelled'; task.message = task.intent ? '已取消，已发送创建请求请核对控制台' : '已由你取消';
          pushLog(s, 'warn', task.intent ? '任务已取消；创建请求已发出，请核对控制台' : '任务已由用户取消', { task: task.name });
        } });
      }), 'danger'));
      else actions.append(button('移除记录', safeAction(async () => {
        await update(s => { s.tasks = s.tasks.filter(x => x.id !== t.id); s.events = s.events.filter(x => x.id !== t.id); });
      })));
      card.append(actions, el('div', { class: 'status' }, { active: '监控中', success: '已成功', cancelled: '已取消' }[t.status]),
        el('div', {}, t.message || '等待首次检查'));
      if (t.kind === 'new') card.append(el('div', { class: 'muted' },
        `${t.config.gpus.join(' → ')} · ${t.config.gpuCount} 卡 · ${t.config.regions.map(r => r.name).join(' → ')}${t.config.minMemoryGb ? ` · 内存≥${t.config.minMemoryGb}GB` : ''}\n镜像：${t.config.image.name}`));
      if (t.kind === 'clone') card.append(el('div', { class: 'muted' }, `原实例优先：${t.sourceUuid}${t.completedVia === 'original' ? '（已直接开机成功，未克隆）' : ''}\n克隆备用：系统盘＋数据盘 · 地区固定为源实例地区 · 原实例保留\n目标：${t.targetFilters ? `${t.targetFilters.gpus.join(' → ')} · ${t.targetFilters.gpuCount} 卡${t.targetFilters.minMemoryGb ? ` · 内存≥${t.targetFilters.minMemoryGb}GB` : ''}` : '沿用原型号和卡数'}`));
      if (t.instanceUuid) card.append(el('div', { class: 'muted' }, `实例：${t.instanceUuid}`));
      if (active(t) && t.intent && Date.now() - t.intent.at > 120000) card.append(button('已核对未创建，重新尝试', safeAction(async () => {
        if (!window.confirm(`请先到控制台核对不存在名称为 ${t.marker} 的实例和正在创建的实例。确认后重新发送创建请求？`)) return;
        await update(s => { const task = s.tasks.find(x => x.id === t.id); if (active(task)) {
          task.intent = null; task.nextAt = 0; task.message = '你已核对未创建，继续抢卡';
        } });
      })));
      const event = s.events.find(e => e.id === t.id);
      if (event?.error) card.append(el('div', { class: 'muted' }, `${event.error}；通知稍后重试`));
      views.tasks.append(card);
    }
    const foreign = s.tasks.filter(t => t.account !== account && active(t)).length;
    if (foreign) views.tasks.append(el('p', { class: 'muted' }, `其他账号有 ${foreign} 个待完成任务；切回对应账号后自动继续。`));
    renderLogs(s, current);
  }
  onState = renderTasks;
  GM_addValueChangeListener(KEY, () => renderTasks());

  const autoTimers = new Map();
  function cancelAuto(key) { clearTimeout(autoTimers.get(key)); autoTimers.delete(key); }
  function autoLoad(key, fn, delay = 200) {
    cancelAuto(key);
    autoTimers.set(key, setTimeout(async () => {
      autoTimers.delete(key);
      try { await fn(); } catch (error) {
        notice(error.message);
        if (error instanceof ApiError && session().token && !['AccountChanged', 'SchemaChanged'].includes(error.code)) autoLoad(key, fn, 10000);
      }
    }, delay));
  }
  let regionsLoaded = false, instancesGeneration = 0;
  const instanceList = el('div'), selectedInstances = new Map();
  async function loadInstances() {
    const generation = ++instancesGeneration, account = session().account;
    const rows = await api.instances(account);
    if (generation !== instancesGeneration || account !== session().account) return;
    const previouslySelected = new Set(selectedInstances.keys());
    instanceList.replaceChildren(); selectedInstances.clear();
    for (const r of rows) {
      if (previouslySelected.has(r.uuid)) selectedInstances.set(r.uuid, r);
      const cb = input('checkbox', '', { checked: previouslySelected.has(r.uuid), onchange: () => {
        if (cb.checked) selectedInstances.set(r.uuid, r); else selectedInstances.delete(r.uuid);
        refreshCloneEditor();
      } });
      const display = instanceDisplay(r);
      instanceList.append(el('label', { class: 'check instance-option' }, cb, el('span', { class: 'instance-detail' },
        el('strong', {}, r.name || r.uuid), el('span', { class: 'instance-meta' },
          el('span', { class: `state-badge state-${display.tone}` }, display.status),
          el('span', {}, `${display.gpu} · ${display.count} 卡`), display.mode ? el('span', { class: 'muted' }, display.mode) : null))));
    }
    if (!rows.length) instanceList.append(el('p', {}, '当前账号没有普通容器实例'));
    refreshCloneEditor();
  }
  const clonePanel = el('div');
  views.existing.append(section(null, '选择已有实例', '可多选目标，每个实例都需要成功。',
    instanceList),
    section(null, '开始抢开机', '优先监控原实例：本机能开就直接开（无卡模式先关机）；本机卡数不足或明确开机失败时，才使用同地区克隆备用路径（含系统盘与数据盘）。任一路径成功后任务结束。',
    clonePanel,
    button('启动所选实例抢卡', safeAction(async () => {
      if (!selectedInstances.size) throw new Error('请先选择实例');
      const account = session().account;
      if (!account) throw new Error('请先登录 AutoDL');
      const rows = [...selectedInstances.values()];
      const targetFilters = readCloneFilters();
      await update(s => { for (const r of rows) {
        if (s.tasks.some(t => t.account === account && active(t) && (t.sourceUuid || t.instanceUuid) === r.uuid)) continue;
        const id = uid(), name = `本机优先：${r.name || r.uuid}`;
        s.tasks.push({ id, kind: 'clone', name, account, sourceUuid: r.uuid, marker: `ADLH-${id}`, targetFilters,
          status: 'active', createdAt: Date.now(), message: '等待原实例开机或克隆（含数据盘）', nextAt: 0 });
        pushLog(s, 'info', '已创建任务，开始监控（原实例优先，备用克隆）', { task: name });
      } });
      enableSound().catch(() => {}); show('tasks'); loop();
    }), 'primary')));

  function orderedPicker(title, onChange = () => {}) {
    const selected = [], available = el('div', { class: 'picks' }), ordered = el('div'); let options = [];
    function render() {
      available.replaceChildren(...options.map(o => button(o.name, () => {
        const i = selected.findIndex(x => x.id === o.id);
        if (i >= 0) selected.splice(i, 1); else selected.push(o);
        render(); onChange();
      }, selected.some(x => x.id === o.id) ? 'selected' : '')));
      ordered.replaceChildren(...selected.map((o, i) => el('div', { class: 'ordered' }, el('span', {}, `${i + 1}. ${o.name}`),
        button('↑', () => { if (i > 0) { [selected[i - 1], selected[i]] = [selected[i], selected[i - 1]]; render(); } }),
        button('↓', () => { if (i < selected.length - 1) { [selected[i + 1], selected[i]] = [selected[i], selected[i + 1]]; render(); } }))));
    }
    return { node: el('div', {}, el('div', { class: 'picker-title' }, title), available, ordered), get: () => clone(selected),
      setOptions(list, defaultIds = null) {
        options = list;
        const refreshed = defaultIds
          ? defaultIds.map(id => list.find(o => o.id === id)).filter(Boolean)
          : selected.map(s => list.find(o => o.id === s.id)).filter(Boolean);
        selected.splice(0, selected.length, ...refreshed); render(); onChange();
      } };
  }
  const gpuPicker = orderedPicker('可选 GPU 型号 · 多选，↑↓调整优先级', () => {
    resetImages('选择 GPU 后自动加载镜像'); resetDrivers(); refreshNewForm();
    if (gpuPicker.get().length) { autoLoad('drivers', loadDrivers); autoLoad('images', loadImages); }
  });
  const regionPicker = orderedPicker('可选地区 · 多选，↑↓调整地区优先级', () => {
    gpuQueryGeneration++; gpuPicker.setOptions([]);
    cancelAuto('gpus');
    gpuHint.textContent = regionPicker.get().length ? '正在加载所选地区的 GPU…' : '请先选择地区。';
    refreshNewForm();
    if (regionPicker.get().length) autoLoad('gpus', loadRegionGpus);
  });
  const taskName = input('text', '', { placeholder: '例如：训练任务 A' });
  const gpuCount = input('number', 1, { min: 1, step: 1 });
  const minMemory = input('number', 0, { min: 0, step: 'any' });
  const minExpand = input('number', 0, { min: 0, step: 1 });
  const expand = input('number', 0, { min: 0, step: 1 });
  const driverMode = el('select', {}, el('option', { value: 'any' }, '不限制'), el('option', { value: 'minimum' }, '最低版本'), el('option', { value: 'exact' }, '指定版本'));
  const driverValue = el('select', {}, el('option', { value: '' }, '先读取已有驱动版本'));
  const driverExact = el('div', { class: 'driver-choices', hidden: true });
  const driverHint = el('p', { class: 'muted' }, '选择 GPU 后读取已有驱动版本。');
  let driverVersions = [], driverQueryGeneration = 0;
  const exactVersions = new Set();
  function renderDriverOptions() {
    driverExact.replaceChildren(...driverVersions.map(v => {
      const cb = input('checkbox', '', { checked: exactVersions.has(v), onchange: () => {
        if (cb.checked) exactVersions.add(v); else exactVersions.delete(v);
      } });
      return el('label', { class: 'check' }, cb, v);
    }));
  }
  function resetDrivers() {
    cancelAuto('drivers');
    driverQueryGeneration++; driverVersions = []; exactVersions.clear();
    driverValue.replaceChildren(el('option', { value: '' }, '等待自动加载驱动版本')); renderDriverOptions();
    driverHint.textContent = '选择 GPU 后自动加载已有驱动版本。';
  }
  async function loadDrivers() {
    const gpus = gpuPicker.get(); if (!gpus.length) throw new Error('先选择 GPU 型号');
    const generation = ++driverQueryGeneration, account = session().account;
    driverHint.textContent = '正在加载主机显卡驱动…';
    try {
      const c = { gpus: gpus.map(g => g.name), regions: regionPicker.get(), gpuCount: 1 };
      const rows = await api.machines(c, account, true);
      if (generation !== driverQueryGeneration || account !== session().account) return;
      driverVersions = availableDrivers(rows.filter(r => c.gpus.includes(r.gpu_name) && c.regions.some(region => region.signs.includes(r.region_sign))));
      exactVersions.clear();
      driverValue.replaceChildren(el('option', { value: '' }, driverVersions.length ? '请选择最低驱动版本' : '没有可用的驱动版本'),
        ...driverVersions.map(v => el('option', { value: v }, v)));
      renderDriverOptions();
      driverHint.textContent = driverVersions.length ? `读取到 ${driverVersions.length} 个已有版本，包含当前无空闲卡主机的驱动。指定版本可多选。` : '未读到有效驱动版本，可保持“不限制”或稍后重试。';
    } catch (error) {
      if (generation !== driverQueryGeneration || account !== session().account) return;
      driverHint.textContent = '驱动读取失败，请重试。'; throw error;
    } finally { if (generation === driverQueryGeneration) refreshNewForm(); }
  }
  const imageType = el('select', {}, el('option', { value: 'base' }, '官方基础镜像'), el('option', { value: 'private' }, '我的私有镜像'));
  const imageSelect = el('select', {}, el('option', { value: '' }, '选择 GPU 后自动加载镜像'));
  let images = [], imageQueryGeneration = 0, gpuQueryGeneration = 0;
  const gpuHint = el('p', { class: 'muted' }, '请先选择地区。');
  function resetImages(text) {
    cancelAuto('images');
    imageQueryGeneration++; images = [];
    imageSelect.replaceChildren(el('option', { value: '' }, text));
  }
  imageType.addEventListener('change', () => { resetImages('正在自动加载镜像…'); refreshNewForm(); if (gpuPicker.get().length) autoLoad('images', loadImages); });
  imageSelect.addEventListener('change', () => refreshNewForm());
  async function loadRegions() {
    const account = session().account;
    const data = await api.call('/api/v1/region/list', undefined, account);
    if (account !== session().account) return;
    if (!Array.isArray(data)) throw new Error('地区列表结构发生变化');
    regionPicker.setOptions(groupRegions(data));
    regionsLoaded = true;
  }
  async function loadRegionGpus() {
    const regions = regionPicker.get(); if (!regions.length) throw new Error('请先选择地区');
    const generation = ++gpuQueryGeneration, account = session().account;
    gpuHint.textContent = '正在加载所选地区的 GPU 型号…';
    try {
      const [regional, catalog] = await Promise.all([
        api.call('/api/v1/machine/region/gpu_type', { region_sign_list: [...new Set(regions.flatMap(r => r.signs))] }, account),
        api.call('/api/v1/machine/gpu_type', undefined, account)
      ]);
      if (generation !== gpuQueryGeneration || account !== session().account) return;
      const options = regionalGpuOptions(regional, catalog);
      gpuPicker.setOptions(options);
      gpuHint.textContent = options.length ? `所选地区共有 ${options.length} 种 GPU 可选，暂时无空闲卡的型号也可以监控。` : '这些地区没有可选 GPU，请更换地区。';
    } catch (error) {
      if (generation !== gpuQueryGeneration || account !== session().account) return;
      gpuHint.textContent = 'GPU 读取失败，请重试。'; throw error;
    } finally { if (generation === gpuQueryGeneration) refreshNewForm(); }
  }
  async function loadImages() {
    const gpus = gpuPicker.get(); if (!gpus.length) throw new Error('先选择 GPU 型号');
    const architectures = new Set(gpus.map(g => `${g.chip_corp}/${g.cpu_arch}`));
    if (architectures.size !== 1) throw new Error('同一任务的 GPU 需使用相同芯片厂商和 CPU 架构，以匹配镜像');
    const generation = ++imageQueryGeneration, type = imageType.value;
    const body = { chip_corp: [gpus[0].chip_corp], cpu_arch: [gpus[0].cpu_arch] };
    const data = await api.call(type === 'base' ? '/api/v1/image/all' : '/api/v1/image/private/get', body, session().account);
    if (generation !== imageQueryGeneration || type !== imageType.value) return;
    if (!Array.isArray(data)) throw new Error('镜像列表结构发生变化');
    images = type === 'base' ? flattenImages(data) : data.map(i => ({ type: 'private', uuid: i.image_uuid,
      name: i.name || i.image_uuid, chip_corp: i.chip_corp, cpu_arch: i.cpu_arch, cuda: i.cuda_v }));
    images = images.map(i => ({ ...i, chip_corp: i.chip_corp || gpus[0].chip_corp, cpu_arch: i.cpu_arch || gpus[0].cpu_arch }));
    imageSelect.replaceChildren(el('option', { value: '' }, images.length ? '请选择镜像' : '没有可用镜像'),
      ...images.map(i => el('option', { value: i.uuid }, i.name)));
    refreshNewForm();
  }
  const minimumDriverField = label('最低驱动版本', driverValue);
  const filtersFields = el('fieldset', {}, el('div', { class: 'grid' }, label('每个实例 GPU 数量', gpuCount), label('实例最低内存（GB，0 不限制）', minMemory)),
    el('p', { class: 'muted' }, '内存按每张 GPU 分配的容量 × 所选卡数计算，筛选实例总内存。'),
    label('显卡驱动筛选', driverMode), driverHint, minimumDriverField, driverExact,
    el('div', { class: 'grid' }, label('主机可扩容容量至少（GB）', minExpand), label('实际额外扩容（GB，0 使用基础盘）', expand)));
  const imageFields = el('fieldset', {}, label('镜像来源', imageType), label('使用的镜像', imageSelect));
  const startNewButton = button('添加并启动新实例任务', safeAction(async () => {
      const image = images.find(i => i.uuid === imageSelect.value && i.type === imageType.value);
      const selectedGpus = gpuPicker.get();
      if (image && selectedGpus.some(g => g.chip_corp !== image.chip_corp || g.cpu_arch !== image.cpu_arch)) throw new Error('GPU 架构已更改，请重新读取镜像');
      const c = { gpus: selectedGpus.map(g => g.name), regions: regionPicker.get(), gpuCount: Number(gpuCount.value),
        driver: { mode: driverMode.value, value: driverMode.value === 'minimum' ? driverValue.value : driverMode.value === 'exact' ? [...exactVersions].join(',') : '' }, minExpandGb: Number(minExpand.value), expandGb: Number(expand.value), minMemoryGb: Number(minMemory.value), image };
      validateNew(c);
      const account = session().account; if (!account) throw new Error('请先登录 AutoDL');
      const id = uid();
      await update(s => {
        const name = taskName.value.trim() || `新实例任务 ${s.tasks.length + 1}`;
        s.tasks.push({ id, marker: `ADLH-${id}`, kind: 'new', name,
          account, config: c, status: 'active', createdAt: Date.now(), nextAt: 0, message: '等待空闲 GPU' });
        pushLog(s, 'info', `已创建任务，目标 ${c.gpus.join(' → ')} × ${c.gpuCount}（${c.regions.map(r => r.name).join(' → ')}）`, { task: name });
      });
      enableSound().catch(() => {}); show('tasks'); loop();
    }), 'primary');
  function refreshNewForm() {
    const hasGpu = gpuPicker.get().length > 0;
    filtersFields.disabled = !hasGpu; imageFields.disabled = !hasGpu;
    minimumDriverField.hidden = driverMode.value !== 'minimum'; driverExact.hidden = driverMode.value !== 'exact';
    driverValue.disabled = driverMode.value !== 'minimum' || !driverVersions.length;
    startNewButton.disabled = !hasGpu || !imageSelect.value;
  }
  driverMode.addEventListener('change', refreshNewForm);
  views.new.append(el('p', { class: 'muted' }, '每个任务创建一个实例，可添加多个独立任务。按步骤配置；抢卡时仍优先 GPU 型号，再按地区排序。'),
    section(1, '选择地区', '地区自动加载，选择需要监控的机房。', regionPicker.node),
    section(2, '选择 GPU', '只展示所选地区中存在的型号。', gpuHint, gpuPicker.node),
    section(3, '设置筛选条件', '选择 GPU 后，可设置卡数、内存、显卡驱动和磁盘容量。', filtersFields),
    section(4, '选择镜像', '支持官方基础镜像和自己的私有镜像。', imageFields),
    section(5, '创建监控任务', '配置完成后自动监控，抢到一个实例即完成此任务。', label('任务名称', taskName),
      el('div', { class: 'section-footer' }, startNewButton)));
  refreshNewForm();

  // 克隆目标与新实例使用相同筛选结构；地区和镜像固定由源实例提供。
  clonePanel.className = 'clone-filter-editor';
  let cloneScopeKey = '', cloneScopeGeneration = 0, cloneDriverGeneration = 0, cloneRegions = [], cloneScopeReady = false;
  const cloneScopeHint = el('p', { class: 'muted' }, '先选择源实例，自动加载其地区的 GPU。');
  const cloneDriverHint = el('p', { class: 'muted' }, '选择目标 GPU 后自动加载已有驱动。');
  const cloneCount = input('number', 1, { min: 1, step: 1 });
  const cloneMemory = input('number', 0, { min: 0, step: 'any' });
  const cloneMinExpand = input('number', 0, { min: 0, step: 1 });
  const cloneExpand = input('number', 0, { min: 0, step: 1 });
  const cloneDriverMode = el('select', {}, el('option', { value: 'any' }, '不限制'),
    el('option', { value: 'minimum' }, '最低版本'), el('option', { value: 'exact' }, '指定版本'));
  const cloneDriverMinimum = el('select', {}, el('option', { value: '' }, '选择 GPU 后自动加载'));
  const cloneDriverExact = el('div', { class: 'driver-choices', hidden: true });
  const cloneExactVersions = new Set();
  const cloneMinimumField = label('克隆最低驱动版本', cloneDriverMinimum);
  function updateCloneDriverMode() {
    cloneMinimumField.hidden = cloneDriverMode.value !== 'minimum';
    cloneDriverExact.hidden = cloneDriverMode.value !== 'exact';
  }
  cloneDriverMode.addEventListener('change', updateCloneDriverMode);
  const cloneGpuPicker = orderedPicker('目标 GPU · 多选，↑↓调整优先级', () => {
    cloneDriverGeneration++; cancelAuto('clone-drivers'); cloneExactVersions.clear();
    cloneDriverMinimum.replaceChildren(el('option', { value: '' }, '选择 GPU 后自动加载'));
    cloneDriverExact.replaceChildren();
    if (cloneGpuPicker.get().length) autoLoad('clone-drivers', loadCloneDrivers);
    cloneDriverHint.textContent = cloneGpuPicker.get().length ? '正在加载目标 GPU 的驱动…' : '选择目标 GPU 后自动加载已有驱动。';
  });
  async function loadCloneDrivers() {
    const gpus = cloneGpuPicker.get().map(g => g.name); if (!gpus.length || !cloneScopeReady) return;
    const generation = ++cloneDriverGeneration, account = session().account;
    const rows = await api.machines({ gpus, regions: cloneRegions, gpuCount: 1 }, account, true);
    if (generation !== cloneDriverGeneration || account !== session().account) return;
    const versions = availableDrivers(rows.filter(r => gpus.includes(r.gpu_name) && cloneRegions.some(region => region.signs.includes(r.region_sign))));
    cloneDriverMinimum.replaceChildren(el('option', { value: '' }, '请选择最低驱动版本'), ...versions.map(v => el('option', { value: v }, v)));
    cloneDriverExact.replaceChildren(...versions.map(v => el('label', { class: 'check' },
      input('checkbox', '', { onchange: e => { if (e.target.checked) cloneExactVersions.add(v); else cloneExactVersions.delete(v); } }), v)));
    cloneDriverHint.textContent = versions.length ? `已加载 ${versions.length} 个驱动版本，指定版本可多选。` : '暂无有效驱动版本，可选择“不限制”。';
  }
  function refreshCloneEditor() {
    const rows = [...selectedInstances.values()];
    const key = `${session().account}|${rows.map(r => `${r.uuid}:${r.region_sign}`).sort().join('|')}`;
    if (key === cloneScopeKey) return;
    cloneScopeKey = key; cloneScopeGeneration++; cloneScopeReady = false;
    cancelAuto('clone-gpus'); cloneGpuPicker.setOptions([]); cloneRegions = [];
    cloneMinExpand.value = '0'; cloneExpand.value = '0';
    if (!rows.length) { cloneScopeHint.textContent = '请先选择源实例，地区固定为源实例地区。'; return; }
    cloneScopeHint.textContent = '正在自动加载源实例地区的 GPU…';
    autoLoad('clone-gpus', loadCloneGpus);
  }
  async function loadCloneGpus() {
    const generation = cloneScopeGeneration, account = session().account, sources = [...selectedInstances.values()];
    if (!sources.length) return;
    const regions = groupRegions(await api.regions(account));
    const selected = sources.map(source => regions.find(r => r.signs.includes(source.region_sign)));
    if (selected.some(r => !r)) throw new Error('无法确定源实例地区，暂不允许克隆');
    const uniqueRegions = [...new Map(selected.map(r => [r.id, r])).values()];
    const [catalog, regional, snapshots] = await Promise.all([
      api.call('/api/v1/machine/gpu_type', undefined, account),
      Promise.all(uniqueRegions.map(r => api.call('/api/v1/machine/region/gpu_type', { region_sign_list: r.signs }, account))),
      Promise.all(sources.map(source => api.snapshot(source.uuid, account).catch(() => null)))
    ]);
    if (generation !== cloneScopeGeneration || account !== session().account) return;
    const common = regional.map(rows => new Set(regionalGpuOptions(rows, catalog).map(g => g.id)));
    const options = catalog.filter(g => common.every(set => set.has(g.gpu_name))).map(g => ({ ...g, id: g.gpu_name, name: g.gpu_name }));
    const snapMap = Object.fromEntries(sources.map((source, i) => [source.uuid, snapshots[i]]));
    const defaults = cloneDefaults(sources, snapMap, options);
    cloneRegions = uniqueRegions; cloneScopeReady = true;
    cloneMinExpand.value = String(defaults.minExpandGb);
    cloneExpand.value = String(defaults.expandGb);
    cloneGpuPicker.setOptions(options, defaults.gpuIds);
    cloneScopeHint.textContent = `地区固定：${uniqueRegions.map(r => r.name).join('、')}。${common.length > 1 ? '仅列出各源地区共同支持的卡型；每个任务在自己的源地区克隆。' : '可选择该地区的其他卡型，暂时无空闲卡的型号也能监控。'}`;
  }
  function readCloneFilters() {
    if (!cloneScopeReady) throw new Error('请等待克隆目标卡型加载完成');
    const c = { gpus: cloneGpuPicker.get().map(g => g.name), gpuCount: Number(cloneCount.value),
      driver: { mode: cloneDriverMode.value, value: cloneDriverMode.value === 'minimum' ? cloneDriverMinimum.value : cloneDriverMode.value === 'exact' ? [...cloneExactVersions].join(',') : '' },
      minExpandGb: Number(cloneMinExpand.value), expandGb: Number(cloneExpand.value), minMemoryGb: Number(cloneMemory.value) };
    validateNew({ ...c, regions: cloneRegions, image: { uuid: 'source-instance' } }); return c;
  }
  clonePanel.append(section(null, '备用克隆目标筛选', '优先按原配置开启原实例；以下条件仅用于本机无法开机时的克隆备用路径。可更换卡型和卡数，地区及系统盘固定。',
    cloneScopeHint, cloneGpuPicker.node,
    el('div', { class: 'grid' }, label('克隆 GPU 数量', cloneCount), label('克隆实例最低内存（GB，0 不限制）', cloneMemory)),
    el('p', { class: 'muted' }, '按每张 GPU 分配的内存 × 目标卡数筛选实例总内存。'), label('克隆显卡驱动筛选', cloneDriverMode),
    cloneDriverHint, cloneMinimumField, cloneDriverExact,
    el('div', { class: 'grid' }, label('克隆主机可扩容容量至少（GB）', cloneMinExpand), label('克隆实际额外扩容（GB）', cloneExpand)),
    el('p', { class: 'muted' }, '始终复制系统盘和数据盘。若所选扩容小于完整复制所需容量，会自动提高目标盘容量。')));
  updateCloneDriverMode();

  const settings = read().settings;
  const interval = input('number', settings.intervalSeconds, { min: 1, step: 1 });
  const sound = input('checkbox', '', { checked: settings.sound });
  const desktop = input('checkbox', '', { checked: settings.desktop });
  const server = input('checkbox', '', { checked: settings.serverChan });
  const sendKey = input('password', settings.sendKey, { placeholder: '可选，填写 Server酱 SendKey', autocomplete: 'off' });
  views.settings.append(section(null, '监控频率', '所有任务共用一个检查间隔。', label('全局检查间隔（秒，最小 1，默认 10）', interval)),
    section(null, '本地提醒', '首次点击“测试提醒”解锁声音；浏览器可能限制后台定时器和声音。',
      el('label', { class: 'check' }, sound, '提示音'), el('label', { class: 'check' }, desktop, '浏览器桌面通知')),
    section(null, '微信通知 · 可选', 'SendKey 只保存在本机油猴存储中。请到 Server酱后台绑定微信推送渠道。',
      el('label', { class: 'check' }, server, '启用 Server酱微信通知（可选）'), label('Server酱 SendKey', sendKey)),
    el('div', { class: 'bar' },
    button('保存设置', safeAction(async () => {
      const n = Number(interval.value); if (!Number.isInteger(n) || n < 1) throw new Error('检查间隔应为至少 1 秒的整数');
      if (server.checked) serverChanUrl(sendKey.value.trim());
      await update(s => { s.settings = { intervalSeconds: n, sound: sound.checked, desktop: desktop.checked,
        serverChan: server.checked, sendKey: sendKey.value.trim() }; }); notice('设置已保存');
    }), 'primary'), button('测试提醒', safeAction(async () => {
      if (sound.checked) await beep();
      if (desktop.checked) GM_notification({ title: 'AutoDL 抢卡助手', text: '测试提醒：通知已启用', timeout: 8000 });
      if (server.checked) await sendServer(sendKey.value.trim(), 'AutoDL 抢卡助手测试', 'Server酱可选通知已连接');
      notice('测试提醒已发送');
    }))));
  show('tasks'); loop();
  if (session().token) { autoLoad('regions', loadRegions, 0); autoLoad('instances', loadInstances, 0); }
})();
