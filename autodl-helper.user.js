// ==UserScript==
// @name         AutoDL 抢卡助手
// @namespace    autodl-card-helper
// @version      0.3.10
// @author       Fo_OL, hysltway
// @homepageURL  https://github.com/Fo-OLLL/autodl-card-helper
// @supportURL   https://github.com/Fo-OLLL/autodl-card-helper/issues
// @updateURL    https://raw.githubusercontent.com/Fo-OLLL/autodl-card-helper/main/autodl-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/Fo-OLLL/autodl-card-helper/main/autodl-helper.user.js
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
  const compareLabel = (a, b) => String(a).localeCompare(String(b), 'zh-CN', { numeric: true, sensitivity: 'base' });
  const sortByName = list => [...list].sort((a, b) => compareLabel(a.name, b.name) || compareLabel(a.id, b.id));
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
  const priceCents = raw => Math.round(raw / 10);
  const formatPriceCents = c => `¥${(c / 100).toFixed(2)}/时`;
  function formatPriceRange(tiers) {
    if (!Array.isArray(tiers) || !tiers.length) return '';
    return tiers.length === 1
      ? formatPriceCents(tiers[0])
      : `¥${(tiers[0] / 100).toFixed(2)}–${(tiers.at(-1) / 100).toFixed(2)}/时`;
  }
  function machinePaygPrice(m, memberLevel = 'normal_user') {
    if (!m || m.payg === false) return null;
    const sku = (m.machine_sku_info || []).find(s => s.type === 'payg');
    const levelPrice = sku?.level_config?.find(l => l.level_name === memberLevel)?.discounted_price;
    return [levelPrice, sku?.current_price, m.payg_price].map(Number).find(v => Number.isFinite(v) && v > 0) || null;
  }
  function extractGpuPriceTiers(rows, memberLevel = 'normal_user') {
    const tiers = new Map();
    for (const m of rows || []) {
      const raw = machinePaygPrice(m, memberLevel);
      if (!raw || !m.gpu_name) continue;
      if (!tiers.has(m.gpu_name)) tiers.set(m.gpu_name, new Set());
      tiers.get(m.gpu_name).add(priceCents(raw));
    }
    return Object.fromEntries([...tiers.entries()].map(([name, set]) => [name, [...set].sort((a, b) => a - b)]));
  }
  function formatGpuTarget(gpus, gpuPrices) {
    return gpus.map(name => {
      const cents = gpuPrices?.[name];
      return Array.isArray(cents) && cents.length ? `${name}(${cents.map(formatPriceCents).join('/')})` : name;
    }).join(' → ');
  }
  function regionalGpuOptions(rows, catalog) {
    if (!Array.isArray(rows) || !Array.isArray(catalog)) throw new Error('地区 GPU 列表结构发生变化');
    // 保留暂时没有空闲卡的型号，仍可用它建立持续监控任务。
    const names = new Set(rows.flatMap(row => Object.keys(row)));
    return sortByName(catalog.filter(g => names.has(g.gpu_name) && g.chip_corp !== 'cpu')
      .map(g => ({ ...g, id: g.gpu_name, name: g.gpu_name })));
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
    const allowedPrices = c.gpuPrices?.[m.gpu_name];
    if (Array.isArray(allowedPrices) && allowedPrices.length) {
      const raw = machinePaygPrice(m, c.memberLevel || 'normal_user');
      if (!raw || !allowedPrices.includes(priceCents(raw))) return false;
    }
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
  function sortMachines(rows, c, filtered = false) {
    const rank = m => [c.gpus.indexOf(m.gpu_name), c.regions.findIndex(r => r.signs.includes(m.region_sign))];
    return (filtered ? [...rows] : rows.filter(m => matchesMachine(m, c))).sort((a, b) => {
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
    const rawExtra = snapshot.expand_data_disk_size ?? source.expand_data_disk_size;
    const extra = rawExtra === '' || rawExtra == null ? NaN : Number(rawExtra);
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
      gpuPrices: filters.gpuPrices ? clone(filters.gpuPrices) : {},
      memberLevel: filters.memberLevel || 'normal_user',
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
    async pages(path, body, account, pageSize = 90) {
      const shortPath = path.split('?')[0];
      let page = 1, result = [];
      while (true) {
        const data = await this.call(path, { ...body, page_index: page, page_size: pageSize }, account);
        if (!data || !Array.isArray(data.list)) throw new ApiError('列表接口结构发生变化，等待适配', 'SchemaChanged', false, { path: shortPath });
        result.push(...data.list);
        const size = Number(data.page_size) || pageSize;
        if (data.list.length === 0 || (data.result_total != null ? result.length >= Number(data.result_total) : data.list.length < size)) return result;
        page++;
        if (page > 1000) throw new ApiError('列表分页异常，任务保留', 'SchemaChanged', false, { path: shortPath });
      }
    }
    instances(account) { return this.pages('/api/v1/instance', { status: [], charge_type: [], name: '', sub_name: '' }, account); }
    machines(c, account, includeBusy = false, pageSize = 90) { return this.pages('/api/v1/user/machine/list', {
      charge_type: 'payg', gpu_type_name: c.gpus, gpu_idle_num: includeBusy ? 0 : c.gpuCount,
      region_sign_list: c.regions.flatMap(r => r.signs), default_order: true,
      machine_tag_name: [], mount_net_disk: false, cpu_arch: [], chip_corp: [],
      instance_disk_size_order: '', date_range: '', date_from: '', date_to: '', pay_price_order: '', gpu_idle_type: ''
    }, account, pageSize); }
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
    async runAction(id, type, fn) {
      if (!await this.patch(id, t => { t.lastAction = { type, at: this.now() }; return true; })) return false;
      try { await fn(); return true; }
      catch (error) {
        if (!error.uncertain) await this.patch(id, t => { if (t.lastAction?.type === type) t.lastAction = null; });
        throw error;
      }
    }
    markHealthy(t, s) {
      if (t.errors > 0) {
        pushLog(s, 'info', `检查已恢复正常（此前连续失败 ${t.errors} 次）`, { task: t.name }, this.now());
        t.errors = 0; t.lastErrorCode = ''; t.rateLimitedUntil = 0;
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
        const staleShutdown = !task.sourceStartIntent.observedStarting && shutdownStates.has(source.status) && this.now() - task.sourceStartIntent.at > 120000;
        await this.message(task.id, staleShutdown
          ? '原实例开机请求已超 2 分钟仍为关机态，请在任务卡核对未启动后再允许转克隆'
          : '原实例开机请求待确认，优先等待其结果，暂不克隆',
          { logKey: staleShutdown ? 'orig-intent-stale' : 'orig-intent-wait', checked: true }); return true;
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
        if (!await this.runAction(task.id, 'off', () => this.api.powerOff(source.uuid, task.account))) return true;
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
            const sourceMachineId = rows.find(r => r.uuid === t.sourceUuid)?.machine_id;
            const machines = t.kind === 'clone' ? sortMachines(inventory.filter(m => {
              const c = cloneTargetConfig(t.config, m);
              return c && m.machine_id !== sourceMachineId && matchesMachine(m, c);
            }), t.config, true) : sortMachines(inventory, t.config);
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
                if (!await this.runAction(id, 'off', () => this.api.powerOff(source.uuid, t.account))) return;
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
          if (!await this.runAction(id, 'retryClone', () => this.api.retryClone(row.uuid, t.account))) return;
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
          if (!await this.runAction(id, 'off', () => this.api.powerOff(row.uuid, t.account))) return;
          await this.message(id, `原主机空闲 ${machine.gpu_idle_num} / 需 ${row.req_gpu_amount} 张，已请求无卡关机准备抢卡`, { level: 'action', action: true, checked: true });
        } else if (shutdownStates.has(row.status)) {
          if (t.lastAction?.type === 'on' && this.now() - t.lastAction.at < 30000) {
            await this.message(id, '等待开机结果', { logKey: 'power-on-wait', checked: true }); return;
          }
          if (!await this.runAction(id, 'on', () => this.api.powerOn(row.uuid, t.account))) return;
          await this.message(id, `已发送 GPU 开机请求 (${row.uuid})，等待 GPU 运行`, { level: 'action', action: true, checked: true });
        } else if (['new', 'clone'].includes(t.kind) && ['create_failed', 're_init_failed'].includes(row.status)) {
          if (t.lastAction?.type === 'init' && this.now() - t.lastAction.at < 60000) {
            await this.message(id, '重试初始化冷却中，等待响应', { logKey: 'init-wait', checked: true }); return;
          }
          if (!await this.runAction(id, 'init', () => this.api.init(row.uuid, t.account))) return;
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
          if (error.rateLimited) {
            t.rateLimitedUntil = t.nextAt;
            t.rateLimitCount = (t.rateLimitCount || 0) + 1;
          }
          const raw = error.message || '发生异常，稍后重试';
          const detail = `${raw}${error.path ? ` [${error.path}]` : ''}${error.uncertain ? '（结果不确定，暂不重复提交）' : ''}；连续失败 ${t.errors} 次，${Math.ceil(waitMs / 1000)} 秒后重试（${formatClock(t.nextAt)}）`;
          t.message = `${raw}；${Math.ceil(waitMs / 1000)} 秒后重试`;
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
      groupRegions, regionalGpuOptions, priceCents, formatPriceCents, formatPriceRange, machinePaygPrice, extractGpuPriceTiers, availableDrivers, instanceDisplay, flattenImages, isGpuRunning,
      parseRetryAfter, isRateLimit, pushLog, serverChanUrl, validateNew }; return;
  }
  if (window.top !== window.self || document.getElementById('autodl-helper-host')) return;
  function session() {
    try {
      const user = JSON.parse(localStorage.getItem('user') || '{}');
      const identity = user.uuid || user.id;
      return { token: localStorage.getItem('token'), account: identity ? `${identity}:${user.sub_name || ''}` : '',
        subUser: !!user.sub_name, appVersion: JSON.parse(localStorage.getItem('app_version') || '{}').version || '0.0.0',
        memberLevel: user.member_level || 'normal_user' };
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
  let fieldSeq = 0;
  const label = (text, field, hintNode = null) => {
    const id = `adlh-f-${++fieldSeq}`;
    field.id = id;
    field.setAttribute('aria-label', text);
    return el('div', { class: 'field' },
      el('div', { class: 'field-head' }, el('label', { for: id, class: 'field-label' }, text), hintNode),
      field);
  };
  const section = (step, title, meta, ...children) => el('section', { class: 'section' },
    el('div', { class: 'section-head' },
      el('h3', { class: 'section-title' }, step ? `${step}. ${title}` : title),
      typeof meta === 'string' ? el('span', { class: 'section-meta' }, meta) : meta),
    ...children);
  const safeAction = fn => async () => { try { await fn(); } catch (error) { notice(error.message); } };
  const style = el('style', {}, `
    :host{all:initial;--bg:#f8fafc;--surface:#ffffff;--surface-hover:#f1f5f9;--border:#e2e8f0;--border-strong:#cbd5e1;--text:#0f172a;--text-secondary:#334155;--text-muted:#64748b;--primary:#1d4ed8;--primary-hover:#1e40af;--primary-soft:#eff6ff;--primary-border:#93c5fd;--ok:#15803d;--ok-bg:#f0fdf4;--ok-border:#bbf7d0;--warn:#9a5700;--warn-bg:#fffbeb;--warn-border:#fde68a;--danger:#b91c1c;--danger-bg:#fef2f2;--danger-border:#fecaca;--fs-title:16px;--fs-body:14px;--fs-sm:12px;--sans:"HarmonyOS Sans SC","MiSans","PingFang SC","Noto Sans SC","Microsoft YaHei UI","Microsoft YaHei","Hiragino Sans GB",sans-serif;--mono:"Cascadia Mono","SF Mono","Consolas","HarmonyOS Sans SC","MiSans","PingFang SC","Microsoft YaHei UI",monospace;font:var(--fs-body)/1.5 var(--sans);color:var(--text)}
    *{box-sizing:border-box}
    button,input,select{font:inherit;color:inherit}
    button{display:inline-flex;align-items:center;justify-content:center;gap:4px;cursor:pointer;border:1px solid var(--border-strong);border-radius:6px;height:32px;padding:0 12px;background:var(--surface);color:var(--text);font-size:var(--fs-sm);font-weight:500;line-height:1;white-space:nowrap;transition:background-color .15s ease,border-color .15s ease,color .15s ease}
    button:hover:not(:disabled){background:var(--surface-hover)}
    button:disabled{opacity:.48;cursor:not-allowed}
    button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
    .primary{background:var(--primary);color:#ffffff;border-color:var(--primary)}
    .primary:hover:not(:disabled){background:var(--primary-hover);border-color:var(--primary-hover)}
    .danger{color:var(--danger);border-color:var(--danger-border);background:var(--surface)}
    .danger:hover:not(:disabled){background:var(--danger-bg);border-color:var(--danger)}
    .btn-sm{height:28px;padding:0 12px;font-size:var(--fs-sm)}
    .btn-lg{height:36px;padding:0 16px;font-size:var(--fs-body)}
    .launcher{position:fixed;right:24px;bottom:24px;z-index:2147483646;height:36px;padding:0 16px;font-size:var(--fs-body);font-weight:500;box-shadow:0 2px 8px rgba(15,23,42,.08);font-variant-numeric:tabular-nums;transition:none}
    .panel{position:fixed;right:24px;bottom:68px;width:min(576px,calc(100vw - 32px));height:min(680px,calc(100vh - 96px));display:flex;flex-direction:column;background:var(--surface);border:1px solid var(--border-strong);border-radius:8px;box-shadow:0 2px 8px rgba(15,23,42,.08);z-index:2147483646;overflow:hidden}
    .top{flex:none;background:var(--bg);padding:12px 16px 0;border-bottom:1px solid var(--border)}
    .head{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:28px}
    .head strong{font-size:var(--fs-title);font-weight:600;line-height:24px;letter-spacing:-.01em}
    .status-line{margin-top:4px;font-size:var(--fs-sm);line-height:20px;color:var(--text-muted);font-variant-numeric:tabular-nums}
    .tabs{display:flex;gap:20px;margin-top:8px;overflow-x:auto}
    .tabs button{height:36px;border:0;border-bottom:2px solid transparent;border-radius:0;padding:0 2px;background:transparent;color:var(--text-muted);font-size:var(--fs-body);font-weight:500;margin-bottom:-1px;transition:none}
    .tabs button:hover:not(:disabled){background:transparent;color:var(--text)}
    .tabs button.selected{background:transparent;color:var(--primary);border-bottom-color:var(--primary);font-weight:600}
    .notice{flex:none;background:var(--warn-bg);border:1px solid var(--warn-border);color:var(--warn);border-radius:6px;padding:8px 12px;margin:12px 16px 0;font-size:var(--fs-sm);line-height:1.5;white-space:pre-wrap}
    .notice:not([hidden]) + .panel-body .view-scroll{padding-top:12px}
    .notice-ok{background:var(--ok-bg);border-color:var(--ok-border);color:var(--ok)}
    .panel-body{flex:1;min-height:0;display:flex;flex-direction:column}
    .view{flex:1;min-height:0;display:flex;flex-direction:column}
    .view-scroll{flex:1;min-height:0;overflow-y:auto;padding:16px}
    .view-footer{flex:none;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-top:1px solid var(--border);background:var(--bg)}
    .footer-meta{font-size:var(--fs-sm);color:var(--text-muted);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}
    .footer-actions{display:flex;align-items:center;gap:8px;flex:none;margin-left:auto}
    .bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
    .selected{background:var(--primary-soft);border-color:var(--primary-border);color:var(--primary)}
    .selected:hover:not(:disabled){background:var(--primary-soft);border-color:var(--primary)}
    .muted{color:var(--text-muted);font-size:var(--fs-sm);line-height:1.5;margin:4px 0 0}
    .section{padding:0;min-width:0}
    .section + .section,.section + .clone-filter-editor{margin-top:16px;padding-top:16px;border-top:1px solid var(--border)}
    .section-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;margin-bottom:8px}
    .section-title{font-size:var(--fs-body);font-weight:600;line-height:20px;margin:0;color:var(--text)}
    .section-meta{font-size:var(--fs-sm);line-height:20px;color:var(--text-muted);font-variant-numeric:tabular-nums}
    .section fieldset{border:0;padding:0;margin:0;min-width:0}
    .section fieldset:disabled{opacity:.52}
    .field{display:flex;flex-direction:column;gap:4px;min-width:0}
    .field + .field,.grid + .field,.field + .grid,.grid + .grid,.picker-block:not([hidden]) + .picker-block:not([hidden]),.picker-block:not([hidden]) + .grid,.picker-block:not([hidden]) + .field,.driver-block + .grid{margin-top:12px}
    .field-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}
    .field-label{font-size:var(--fs-sm);font-weight:500;line-height:20px;color:var(--text-secondary)}
    .field-hint{font-size:var(--fs-sm);line-height:20px;color:var(--text-muted)}
    input[type=text],input[type=number],input[type=password],select{width:100%;height:36px;border:1px solid var(--border-strong);border-radius:6px;padding:0 12px;background:var(--surface);color:var(--text);font-size:var(--fs-body);line-height:1.5;transition:border-color .15s ease}
    input[type=number]{font-variant-numeric:tabular-nums}
    input:hover:not(:disabled),select:hover:not(:disabled){border-color:#94a3b8}
    select{appearance:none;padding-right:32px;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 16 16' fill='none' stroke='%2364748b' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 6l4 4 4-4'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 8px center}
    input[type=checkbox]{width:16px;height:16px;margin:0;flex:none;accent-color:var(--primary);cursor:pointer}
    .grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:end}
    .grid-image{display:grid;grid-template-columns:160px minmax(0,1fr);gap:12px;align-items:end}
    .field-note{margin:4px 0 0;font-size:var(--fs-sm);line-height:1.5;color:var(--text-muted)}
    .section-desc{margin:0 0 12px;font-size:var(--fs-sm);line-height:1.5;color:var(--text-muted)}
    .picker-block{display:flex;flex-direction:column;gap:8px;min-width:0}
    .picker-title{font-size:var(--fs-sm);font-weight:500;line-height:20px;color:var(--text-secondary)}
    .picks{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;min-width:0}
    .picks:empty{display:none}
    .picks button{display:block;width:100%;min-width:0;height:32px;line-height:30px;padding:0 8px;font-size:var(--fs-sm);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:center}
    .picks button.pick-priced{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;height:48px;line-height:16px;padding:4px 8px}
    .pick-name,.pick-price{width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:center;line-height:16px}
    .pick-name{font-weight:500}
    .pick-price{font-weight:400;color:var(--text-muted);font-variant-numeric:tabular-nums}
    .picks button.selected .pick-price{color:var(--primary)}
    .ordered-list{border:1px solid var(--border);border-radius:6px;overflow:hidden;background:var(--bg)}
    .ordered-list:empty{display:none}
    .ordered{display:flex;gap:8px;align-items:center;height:36px;padding:0 8px 0 12px;border-bottom:1px solid var(--border);font-size:var(--fs-sm)}
    .ordered:last-child{border-bottom:0}
    .ordered-idx{width:20px;flex:none;font-family:var(--mono);color:var(--text-muted);font-variant-numeric:tabular-nums}
    .ordered-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text);font-weight:500}
    .ordered-price{flex:none;font-size:var(--fs-sm);color:var(--text-muted);font-variant-numeric:tabular-nums}
    .ordered-btn{width:24px;height:24px;padding:0;font-size:var(--fs-sm);background:var(--surface)}
    .driver-block{margin-top:12px;display:flex;flex-direction:column;gap:8px}
    .driver-choices{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
    .driver-choices:empty{display:none}
    .driver-choices label.check{display:flex;align-items:center;gap:8px;margin:0;padding:0 12px;height:36px;background:var(--surface);border:1px solid var(--border-strong);border-radius:6px;font-family:var(--mono);font-size:var(--fs-sm);font-variant-numeric:tabular-nums;cursor:pointer;transition:background-color .15s ease,border-color .15s ease,color .15s ease}
    .driver-choices label.check:hover{background:var(--surface-hover)}
    .driver-choices label.check:has(input:checked){background:var(--primary-soft);border-color:var(--primary-border);color:var(--primary)}
    .instance-list{border:1px solid var(--border);border-radius:6px;background:var(--surface);overflow:hidden}
    .instance-option{display:flex;align-items:center;gap:12px;padding:12px;margin:0;border-bottom:1px solid var(--border);cursor:pointer;transition:background-color .15s ease}
    .instance-option:last-child{border-bottom:0}
    .instance-option:hover{background:var(--surface-hover)}
    .instance-option:has(input:checked){background:var(--primary-soft)}
    .instance-detail{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}
    .instance-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
    .instance-name{font-size:var(--fs-body);font-weight:600;line-height:20px;color:var(--text);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .instance-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:var(--fs-sm);line-height:20px;color:var(--text-muted);font-variant-numeric:tabular-nums}
    .state-badge{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:4px;font-family:var(--mono);font-size:var(--fs-sm);font-weight:500;line-height:1;flex:none;background:var(--bg);color:var(--text-muted);border:1px solid var(--border)}
    .state-running{background:var(--ok-bg);color:var(--ok);border-color:var(--ok-border)}
    .state-shutdown{background:var(--danger-bg);color:var(--danger);border-color:var(--danger-border)}
    .state-pending{background:var(--warn-bg);color:var(--warn);border-color:var(--warn-border)}
    .task-note{margin:0;padding:0 0 12px;border-bottom:1px solid var(--border);color:var(--text-muted);font-size:var(--fs-sm);line-height:20px}
    .task-list{display:flex;flex-direction:column}
    .task-item{padding:16px 0;border-bottom:1px solid var(--border);overflow-wrap:anywhere}
    .task-item:last-child{border-bottom:0;padding-bottom:0}
    .task-head{display:flex;align-items:center;justify-content:space-between;gap:12px}
    .task-title-group{display:flex;align-items:center;gap:8px;min-width:0;flex:1;flex-wrap:wrap}
    .task-name{font-size:var(--fs-body);font-weight:600;line-height:20px;color:var(--text)}
    .task-msg{margin-top:4px;font-size:var(--fs-body);line-height:1.5;color:var(--text-secondary)}
    .status{font-size:var(--fs-sm);font-weight:600;line-height:20px;white-space:nowrap}
    .status-active{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:4px;background:var(--primary-soft);color:var(--primary);border:1px solid var(--primary-border)}
    .status-success{color:var(--ok)}
    .status-cancelled{color:var(--text-muted)}
    .kv-list{margin-top:8px;display:grid;grid-template-columns:64px minmax(0,1fr);gap:4px 12px;font-size:var(--fs-sm);line-height:1.5}
    .kv-key{color:var(--text-muted)}
    .kv-val{color:var(--text-secondary);min-width:0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
    .kv-mono{font-family:var(--mono)}
    .card-actions{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}
    .empty-row{margin:0;padding:24px 12px;text-align:center;color:var(--text-muted);font-size:var(--fs-sm)}
    .check-list{border:1px solid var(--border);border-radius:6px;overflow:hidden;background:var(--surface)}
    .check-row{display:flex;align-items:center;gap:12px;min-height:40px;padding:8px 12px;margin:0;border-bottom:1px solid var(--border);font-size:var(--fs-body);color:var(--text);cursor:pointer;transition:background-color .15s ease}
    .check-row:last-child{border-bottom:0}
    .check-row:hover{background:var(--surface-hover)}
    .check-standalone{display:flex;align-items:center;gap:8px;min-height:32px;margin:0 0 8px;font-size:var(--fs-body);color:var(--text);cursor:pointer}
    .status-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border:1px solid var(--border);border-radius:6px;background:var(--bg);overflow:hidden}
    .status-cell{padding:8px 12px;min-width:0}
    .status-cell + .status-cell{border-left:1px solid var(--border)}
    .status-cell-label{font-size:var(--fs-sm);line-height:16px;color:var(--text-muted)}
    .status-cell-val{margin-top:4px;font-size:var(--fs-sm);font-weight:600;line-height:20px;color:var(--text);font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .status-cell-mono{font-family:var(--mono)}
    .log-alert{border-radius:6px;padding:8px 12px;margin-top:8px;font-size:var(--fs-sm);line-height:1.5}
    .log-task-list{margin-top:12px;border:1px solid var(--border);border-radius:6px;overflow:hidden;background:var(--surface)}
    .log-task{padding:8px 12px;border-bottom:1px solid var(--border);font-size:var(--fs-sm)}
    .log-task:last-child{border-bottom:0}
    .log-task-msg{margin-top:4px;color:var(--text-secondary)}
    .log-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:16px 0 8px;flex-wrap:wrap}
    .log-filters{display:flex;gap:8px;flex-wrap:wrap}
    .log-filters button,.log-toolbar > button{height:28px;padding:0 12px;font-size:var(--fs-sm);font-variant-numeric:tabular-nums}
    .log-list{display:flex;flex-direction:column;border:1px solid var(--border);border-radius:6px;min-height:96px;background:var(--surface);overflow:hidden}
    .log-list .empty-row{margin:auto 0}
    .log-item{padding:8px 12px;border-bottom:1px solid var(--border);font-size:var(--fs-sm);overflow-wrap:anywhere}
    .log-item:last-child{border-bottom:0}
    .log-head{display:flex;align-items:center;gap:8px;margin-bottom:4px;min-height:20px}
    .log-task-name{font-weight:600;color:var(--text);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .log-code{font-family:var(--mono);color:var(--text-muted);font-variant-numeric:tabular-nums;flex:none}
    .log-time{margin-left:auto;font-family:var(--mono);font-size:var(--fs-sm);color:var(--text-muted);font-variant-numeric:tabular-nums;white-space:nowrap;flex:none}
    .log-text{white-space:pre-wrap;color:var(--text-secondary);line-height:1.5}
    .log-level{font-size:var(--fs-sm);font-weight:600;color:var(--text-muted);flex:none}
    .log-action{color:var(--primary)}
    .log-success{color:var(--ok)}
    .log-badge{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:4px;font-size:var(--fs-sm);font-weight:600;line-height:1;flex:none;background:var(--bg);color:var(--text-muted);border:1px solid var(--border)}
    .log-badge.log-action{background:var(--primary-soft);color:var(--primary);border-color:var(--primary-border)}
    .log-limit,.log-warn{background:var(--warn-bg);color:var(--warn);border:1px solid var(--warn-border)}
    .log-error{background:var(--danger-bg);color:var(--danger);border:1px solid var(--danger-border)}
    .log-item-limit{background:var(--warn-bg)}
    .log-item-error{background:var(--danger-bg)}
    .tabular{font-variant-numeric:tabular-nums}
    [hidden]{display:none!important}
    @media(max-width:520px){.grid,.grid-image,.status-grid{grid-template-columns:1fr}.status-cell + .status-cell{border-left:0;border-top:1px solid var(--border)}.driver-choices,.picks{grid-template-columns:repeat(2,minmax(0,1fr))}.panel,.launcher{right:16px}.panel{width:calc(100vw - 32px)}.view-footer{flex-direction:column;align-items:stretch;gap:8px}.footer-actions{width:100%;margin-left:0}.footer-actions button{flex:1}}
  `);
  const panel = el('section', { class: 'panel', hidden: true, 'aria-label': 'AutoDL 抢卡助手' });
  let openedOnce = false;
  const defaultTab = () => read().tasks.some(t => t.account === session().account && active(t))
    ? 'tasks'
    : (location.pathname.startsWith('/create') ? 'new' : 'existing');
  const setOpen = open => {
    panel.hidden = !open;
    launcher.classList.toggle('primary', !open);
    launcher.setAttribute('aria-expanded', String(open));
    if (open) {
      if (!openedOnce) { openedOnce = true; show(defaultTab()); }
      else renderTasks();
    }
  };
  const launcher = button('AutoDL 抢卡', () => setOpen(panel.hidden), 'launcher primary');
  launcher.setAttribute('aria-expanded', 'false');
  const noticeBox = el('div', { class: 'notice', hidden: true });
  function notice(text, tone = 'warn') {
    noticeBox.textContent = text;
    noticeBox.hidden = !text;
    noticeBox.className = tone === 'ok' ? 'notice notice-ok' : 'notice';
  }
  const statusLine = el('div', { class: 'status-line' });
  const views = {}, tabs = el('nav', { class: 'tabs' });
  function show(name) {
    notice('');
    for (const [key, view] of Object.entries(views)) view.hidden = key !== name;
    for (const b of tabs.children) b.classList.toggle('selected', b.dataset.name === name);
    renderTasks();
    if (name === 'existing') autoLoad('instances', loadInstances, 0);
    if (name === 'new' && !regionsLoaded) autoLoad('regions', loadRegions, 0);
  }
  for (const [name, title] of [['tasks', '任务'], ['existing', '抢开机'], ['new', '抢新实例'], ['settings', '设置'], ['logs', '日志']]) {
    const b = button(title, () => show(name)); b.dataset.name = name; tabs.append(b);
    views[name] = el('div', { class: 'view', hidden: name !== 'tasks' });
  }
  const panelBody = el('div', { class: 'panel-body' }, ...Object.values(views));
  panel.append(
    el('div', { class: 'top' },
      el('header', { class: 'head' }, el('strong', {}, 'AutoDL 抢卡助手'), button('收起', () => setOpen(false), 'btn-sm')),
      statusLine,
      tabs),
    noticeBox,
    panelBody);
  root.append(style, panel, launcher);
  let logFilter = 'all', lastLogSig = '';
  const LOG_LABELS = { info: '信息', action: '动作', success: '成功', limit: '限流', warn: '警告', error: '错误' };
  const LOG_FILTERS = [['all', '全部'], ['action', '动作'], ['limit', '限流'], ['error', '异常']];
  const matchLogFilter = (entry, filter) => filter === 'all' || (filter === 'action' ? ['action', 'success'].includes(entry.level) : filter === 'limit' ? entry.level === 'limit' : ['error', 'warn'].includes(entry.level));
  const logRunnerMeta = el('span', { class: 'section-meta' });
  const logSummaryBody = el('div');
  const logFilterButtons = Object.fromEntries(LOG_FILTERS.map(([key, labelText]) => [key, button(labelText, () => { logFilter = key; renderTasks(); })]));
  const logClearBtn = button('清空日志', safeAction(async () => { await update(st => { st.logs = []; }); }));
  const logList = el('div', { class: 'log-list' });
  views.logs.append(el('div', { class: 'view-scroll' },
    section(null, '运行状态', logRunnerMeta, logSummaryBody),
    el('div', { class: 'log-toolbar' }, el('div', { class: 'log-filters' }, ...Object.values(logFilterButtons)), logClearBtn),
    logList));
  function renderLogs(s, current) {
    const now = Date.now(), logs = Array.isArray(s.logs) ? s.logs : [];
    const activeTasks = current.filter(active);
    logRunnerMeta.textContent = !session().token ? '未登录，暂停监控' : !activeTasks.length ? '无待完成任务' : runner ? '此页面执行监控' : '等待轮次 / 其他页面监控';
    const summaryNodes = [el('div', { class: 'status-grid' },
      el('div', { class: 'status-cell' },
        el('div', { class: 'status-cell-label' }, '轮询轮次'),
        el('div', { class: 'status-cell-val' }, s.cycleCount ? `第 ${s.cycleCount} 轮` : '尚无轮次')),
      el('div', { class: 'status-cell' },
        el('div', { class: 'status-cell-label' }, '最近执行'),
        el('div', { class: 'status-cell-val status-cell-mono' }, s.cycleCount ? `${formatClock(s.lastCycleAt)} (${s.lastCycleDurationMs || 0}ms)` : '--:--:--')),
      el('div', { class: 'status-cell' },
        el('div', { class: 'status-cell-label' }, '下次轮询'),
        el('div', { class: 'status-cell-val status-cell-mono' }, s.nextCycleAt ? formatClock(s.nextCycleAt) : '--:--:--')))];
    const limited = activeTasks.filter(t => (t.rateLimitedUntil || 0) > now);
    const errored = activeTasks.filter(t => (t.errors || 0) > 0 && (t.rateLimitedUntil || 0) <= now);
    if (limited.length) {
      const nextUntil = Math.max(...limited.map(t => t.rateLimitedUntil));
      summaryNodes.push(el('div', { class: 'log-alert log-limit' }, `限流退避中：${limited.map(t => `${t.name}（${t.lastErrorCode || '限流'}）`).join('、')} · 预计 ${formatClock(nextUntil)} 恢复（剩 ${Math.max(1, Math.ceil((nextUntil - now) / 1000))}s）`));
    }
    if (errored.length) {
      summaryNodes.push(el('div', { class: 'log-alert log-error' }, `异常退避中：${errored.map(t => `${t.name}（${t.lastErrorCode || '错误'}，连续 ${t.errors} 次）`).join('、')}`));
    }
    if (s.lastCycleError) summaryNodes.push(el('div', { class: 'log-alert log-error' }, `轮询异常：${s.lastCycleError}`));
    if (activeTasks.length) {
      const taskNodes = activeTasks.map(t => {
        const isLimited = (t.rateLimitedUntil || 0) > now;
        const isErrored = !isLimited && (t.errors || 0) > 0;
        const badgeCls = isLimited ? 'log-limit' : isErrored ? 'log-error' : t.intent ? 'log-warn' : 'log-action';
        const badgeText = isLimited ? '限流退避' : isErrored ? '错误退避' : t.intent ? '等待核对' : '监控中';
        const waitText = (t.nextAt || 0) > now ? ` · 下次 ${formatClock(t.nextAt)}（剩 ${Math.max(1, Math.ceil((t.nextAt - now) / 1000))}s）` : '';
        const limitText = t.rateLimitCount ? ` · 限流 ${t.rateLimitCount} 次` : '';
        return el('div', { class: 'log-task' },
          el('div', { class: 'bar' }, el('strong', {}, t.name), el('span', { class: `log-badge ${badgeCls}` }, badgeText)),
          el('div', { class: 'muted tabular' }, `检查 ${t.checks || 0} 次 · 动作 ${t.actions || 0} 次 · 最近 ${formatClock(t.lastCheckAt)}${waitText}${limitText}`),
          el('div', { class: 'log-task-msg' }, t.message || '等待首次检查'));
      });
      summaryNodes.push(el('div', { class: 'log-task-list' }, ...taskNodes));
    }
    logSummaryBody.replaceChildren(...summaryNodes);
    for (const [key, labelText] of LOG_FILTERS) {
      const n = logs.filter(l => matchLogFilter(l, key)).length;
      const btn = logFilterButtons[key];
      btn.textContent = `${labelText} (${n})`;
      btn.classList.toggle('selected', logFilter === key);
    }
    logClearBtn.disabled = !logs.length;
    const sig = `${logFilter}|${logs.length}|${logs[0]?.at || 0}|${logs[0]?.task || ''}|${logs[0]?.code || ''}|${logs[0]?.text || ''}`;
    if (sig === lastLogSig) return;
    lastLogSig = sig;
    const filtered = logs.filter(l => matchLogFilter(l, logFilter));
    const items = [];
    if (!filtered.length) items.push(el('p', { class: 'empty-row' }, logs.length ? '当前筛选无日志' : '暂无日志'));
    for (const l of filtered) {
      const level = LOG_LABELS[l.level] ? l.level : 'info';
      const itemCls = level === 'limit' ? 'log-item log-item-limit' : level === 'error' ? 'log-item log-item-error' : 'log-item';
      const levelCls = ['limit', 'warn', 'error'].includes(level) ? `log-badge log-${level}` : `log-level log-${level}`;
      items.push(el('div', { class: itemCls },
        el('div', { class: 'log-head' },
          el('span', { class: levelCls }, LOG_LABELS[level]),
          l.code ? el('span', { class: 'log-code' }, `[${l.code}]`) : null,
          l.task ? el('span', { class: 'log-task-name' }, l.task) : null,
          el('span', { class: 'log-time' }, formatDateTime(l.at))),
        el('div', { class: 'log-text' }, l.text)));
    }
    logList.replaceChildren(...items);
  }
  const tasksScroll = el('div', { class: 'view-scroll' });
  views.tasks.append(tasksScroll);
  function kvRow(k, v, mono = false) {
    return [el('span', { class: 'kv-key' }, k), el('span', { class: mono ? 'kv-val kv-mono' : 'kv-val' }, v)];
  }
  function renderTasks() {
    const s = read(), account = session().account;
    const current = s.tasks.filter(t => t.account === account);
    const count = current.filter(active).length;
    launcher.textContent = `AutoDL 抢卡 · ${count} 待完成`;
    statusLine.textContent = !session().token ? '等待登录 · 已保存任务继续保留' :
      `${count} 个待完成 · ${runner ? '本页执行监控' : '等待轮次 / 其他页面监控'} · ${s.settings.intervalSeconds} 秒间隔`;
    const listNodes = [el('p', { class: 'task-note' }, '取消任务不会撤回已发送请求或关闭实例。')];
    if (!current.length) listNodes.push(el('p', { class: 'empty-row' }, '暂无任务'));
    else {
      const list = el('div', { class: 'task-list' });
      for (const t of current) {
        const item = el('article', { class: 'task-item' });
        const statusCls = t.status === 'active' ? 'status status-active' : t.status === 'success' ? 'status status-success' : 'status status-cancelled';
        const statusLabel = { active: '监控中', success: '已成功', cancelled: '已取消' }[t.status];
        const actionBtn = active(t)
          ? button('取消任务', safeAction(async () => {
              await update(s => { const task = s.tasks.find(x => x.id === t.id); if (active(task)) {
                task.status = 'cancelled'; task.message = task.intent ? '已取消，已发送创建请求请核对控制台' : '已由你取消';
                pushLog(s, 'warn', task.intent ? '任务已取消；创建请求已发出，请核对控制台' : '任务已由用户取消', { task: task.name });
              } });
            }), 'btn-sm danger')
          : button('移除记录', safeAction(async () => {
              await update(s => { s.tasks = s.tasks.filter(x => x.id !== t.id); s.events = s.events.filter(x => x.id !== t.id); });
            }), 'btn-sm');
        item.append(
          el('div', { class: 'task-head' },
            el('div', { class: 'task-title-group' },
              el('span', { class: 'task-name' }, t.name),
              el('span', { class: statusCls }, statusLabel)),
            actionBtn),
          el('div', { class: 'task-msg' }, t.message || '等待首次检查'));
        const kv = [];
        if (t.kind === 'new') {
          kv.push(...kvRow('目标配置', `${formatGpuTarget(t.config.gpus, t.config.gpuPrices)} × ${t.config.gpuCount} 卡 · ${t.config.regions.map(r => r.name).join(' → ')}${t.config.minMemoryGb ? ` · 内存≥${t.config.minMemoryGb}GB` : ''}`));
          kv.push(...kvRow('使用镜像', t.config.image.name));
        }
        if (t.kind === 'clone') {
          kv.push(...kvRow('原实例', `${t.sourceUuid}${t.completedVia === 'original' ? '（已直接开机，未克隆）' : ''}`, !t.completedVia));
          kv.push(...kvRow('备用克隆', `${t.targetFilters ? `${formatGpuTarget(t.targetFilters.gpus, t.targetFilters.gpuPrices)} × ${t.targetFilters.gpuCount} 卡${t.targetFilters.minMemoryGb ? ` · 内存≥${t.targetFilters.minMemoryGb}GB` : ''}` : '沿用原配置'} · 同地区含数据盘`));
        }
        if (t.instanceUuid) kv.push(...kvRow('实例 ID', t.instanceUuid, true));
        if (kv.length) item.append(el('div', { class: 'kv-list' }, ...kv));
        const confirms = [];
        if (active(t) && t.intent && Date.now() - t.intent.at > 120000) confirms.push(button('已核对未创建，重新尝试', safeAction(async () => {
          if (!window.confirm(`请先到控制台核对不存在名称为 ${t.marker} 的实例和正在创建的实例。确认后重新发送创建请求？`)) return;
          await update(s => { const task = s.tasks.find(x => x.id === t.id); if (active(task)) {
            task.intent = null; task.nextAt = 0; task.message = '你已核对未创建，继续抢卡';
          } });
        }), 'btn-sm'));
        if (active(t) && t.sourceStartIntent && Date.now() - t.sourceStartIntent.at > 120000) confirms.push(button('已核对原实例未启动，允许转克隆', safeAction(async () => {
          if (!window.confirm(`请先到控制台核对原实例 ${t.sourceUuid} 处于关机状态且未在启动中。确认后允许转入备用克隆？`)) return;
          await update(s => { const task = s.tasks.find(x => x.id === t.id); if (active(task)) {
            task.sourceStartIntent = null; task.sourceRetryAfter = Date.now() + s.settings.intervalSeconds * 1000;
            task.nextAt = 0; task.message = '你已核对原实例未启动，允许转入备用克隆';
            pushLog(s, 'warn', '用户已核对原实例未启动，解除等待并允许转入备用克隆', { task: task.name });
          } });
        }), 'btn-sm'));
        if (confirms.length) item.append(el('div', { class: 'card-actions' }, ...confirms));
        const event = s.events.find(e => e.id === t.id);
        if (event?.error) item.append(el('div', { class: 'log-alert log-warn' }, `${event.error}；通知稍后重试`));
        list.append(item);
      }
      listNodes.push(list);
    }
    const foreign = s.tasks.filter(t => t.account !== account && active(t)).length;
    if (foreign) listNodes.push(el('p', { class: 'muted' }, `其他账号有 ${foreign} 个待完成任务；切回对应账号后自动继续。`));
    tasksScroll.replaceChildren(...listNodes);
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
        if (error instanceof ApiError && session().token && !['AccountChanged', 'SchemaChanged', 'AuthorizeFailed'].includes(error.code)) {
          autoLoad(key, fn, Math.max(10000, error.retryAfterMs || 0));
        }
      }
    }, delay));
  }
  let regionsLoaded = false, instancesGeneration = 0, loadedInstanceCount = 0;
  const instanceCountMeta = el('span', { class: 'section-meta' }, '加载中…');
  const existingFooterMeta = el('span', { class: 'footer-meta' }, '未选择实例');
  const instanceList = el('div', { class: 'instance-list' }, el('p', { class: 'empty-row' }, '正在加载实例…')), selectedInstances = new Map();
  let syncExistingForm = () => {};
  function updateExistingMeta() {
    const n = selectedInstances.size;
    instanceCountMeta.textContent = loadedInstanceCount ? (n ? `已选 ${n} / ${loadedInstanceCount}` : `共 ${loadedInstanceCount} 个实例`) : '0 个实例';
    existingFooterMeta.textContent = n ? `已选 ${n} 个实例 · 原实例优先` : '请先勾选目标实例';
    syncExistingForm();
  }
  async function loadInstances() {
    const generation = ++instancesGeneration, account = session().account;
    const rows = await api.instances(account);
    if (generation !== instancesGeneration || account !== session().account) return;
    loadedInstanceCount = rows.length;
    const previouslySelected = new Set(selectedInstances.keys());
    instanceList.replaceChildren(); selectedInstances.clear();
    for (const r of rows) {
      if (previouslySelected.has(r.uuid)) selectedInstances.set(r.uuid, r);
      const cb = input('checkbox', '', { checked: previouslySelected.has(r.uuid), onchange: () => {
        if (cb.checked) selectedInstances.set(r.uuid, r); else selectedInstances.delete(r.uuid);
        updateExistingMeta();
        refreshCloneEditor();
      } });
      const display = instanceDisplay(r);
      instanceList.append(el('label', { class: 'check instance-option' }, cb, el('span', { class: 'instance-detail' },
        el('span', { class: 'instance-top' },
          el('span', { class: 'instance-name' }, r.name || r.uuid),
          el('span', { class: `state-badge state-${display.tone}` }, display.status)),
        el('span', { class: 'instance-meta' },
          el('span', {}, `${display.gpu} · ${display.count} 卡`),
          display.mode ? el('span', {}, `· ${display.mode}`) : null))));
    }
    if (!rows.length) instanceList.append(el('p', { class: 'empty-row' }, '当前账号没有普通容器实例'));
    updateExistingMeta();
    refreshCloneEditor();
  }
  const clonePanel = el('div', { class: 'clone-filter-editor' });
  const startExistingButton = button('启动所选实例抢卡', safeAction(async () => {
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
  }), 'primary btn-lg');
  views.existing.append(
    el('div', { class: 'view-scroll' }, section(1, '选择已有实例', instanceCountMeta, instanceList), clonePanel),
    el('div', { class: 'view-footer' }, existingFooterMeta, el('div', { class: 'footer-actions' }, startExistingButton)));

  const gpuPriceCache = new Map();
  async function fetchGpuPrices(regions, account, memberLevel) {
    const signs = [...new Set(regions.flatMap(r => r.signs))].sort();
    const key = `${account}|${memberLevel}|${signs.join(',')}`;
    if (gpuPriceCache.has(key)) return gpuPriceCache.get(key);
    const rows = await api.machines({ gpus: [], regions, gpuCount: 1 }, account, true, 2000);
    const tiers = extractGpuPriceTiers(rows, memberLevel);
    if (Object.keys(tiers).length) gpuPriceCache.set(key, tiers);
    return tiers;
  }
  function createGpuPriceFilter() {
    const node = el('div', { class: 'picker-block', hidden: true });
    let tiers = {}, selectedGpus = [];
    const chosen = new Map();
    function render() {
      const multi = selectedGpus.filter(name => (tiers[name]?.length || 0) >= 2);
      node.hidden = !multi.length;
      node.replaceChildren(...multi.map(name => {
        const list = tiers[name];
        const cur = chosen.get(name) || new Set();
        const picks = el('div', { class: 'picks' },
          button('不限', () => { chosen.delete(name); render(); }, cur.size ? '' : 'selected'),
          ...list.map(c => button(formatPriceCents(c), () => {
            const next = new Set(cur);
            if (next.has(c)) next.delete(c); else next.add(c);
            if (!next.size || next.size === list.length) chosen.delete(name); else chosen.set(name, next);
            render();
          }, cur.has(c) ? 'selected' : '')));
        return el('div', { class: 'picker-block' }, el('div', { class: 'picker-title' }, `${name} 价格`), picks);
      }));
    }
    return {
      node,
      setTiers(map) { tiers = map || {}; for (const [name, set] of chosen) if ((tiers[name]?.length || 0) < 2) chosen.delete(name); else { for (const c of set) if (!tiers[name].includes(c)) set.delete(c); if (!set.size) chosen.delete(name); } render(); },
      sync(names) { selectedGpus = [...names]; for (const name of [...chosen.keys()]) if (!selectedGpus.includes(name)) chosen.delete(name); render(); },
      read() {
        const out = {};
        for (const name of selectedGpus) {
          const list = tiers[name], set = chosen.get(name);
          if (list?.length >= 2 && set?.size && set.size < list.length) out[name] = [...set].sort((a, b) => a - b);
        }
        return out;
      }
    };
  }
  function orderedPicker(title, onChange = () => {}, showPrice = false) {
    const selected = [], available = el('div', { class: 'picks' }), ordered = el('div', { class: 'ordered-list' });
    let options = [], prices = {}, priceStatus = 'idle';
    const node = el('div', { class: 'picker-block', hidden: true }, title ? el('div', { class: 'picker-title' }, title) : null, available, ordered);
    const priceLabel = name => showPrice ? (formatPriceRange(prices[name]) || (priceStatus === 'loading' ? '加载中…' : '暂无报价')) : '';
    function render() {
      node.hidden = !options.length;
      available.replaceChildren(...options.map(o => {
        const isSelected = selected.some(x => x.id === o.id);
        const price = priceLabel(o.name);
        const cls = [showPrice ? 'pick-priced' : '', isSelected ? 'selected' : ''].filter(Boolean).join(' ');
        const b = showPrice
          ? el('button', { type: 'button', onclick: () => toggle(o), class: cls, 'aria-label': o.name },
              el('span', { class: 'pick-name' }, o.name),
              el('span', { class: 'pick-price' }, price))
          : button(o.name, () => toggle(o), cls);
        b.title = price ? `${o.name} · ${price}` : o.name;
        return b;
      }));
      ordered.replaceChildren(...selected.map((o, i) => {
        const up = button('↑', () => { if (i > 0) { [selected[i - 1], selected[i]] = [selected[i], selected[i - 1]]; render(); } }, 'ordered-btn');
        const down = button('↓', () => { if (i < selected.length - 1) { [selected[i + 1], selected[i]] = [selected[i], selected[i + 1]]; render(); } }, 'ordered-btn');
        up.disabled = i === 0; down.disabled = i === selected.length - 1;
        up.setAttribute('aria-label', '上移'); down.setAttribute('aria-label', '下移');
        const price = priceLabel(o.name);
        return el('div', { class: 'ordered' },
          el('span', { class: 'ordered-idx' }, `${i + 1}.`),
          el('span', { class: 'ordered-name' }, o.name),
          showPrice ? el('span', { class: 'ordered-price' }, price) : null,
          up, down);
      }));
    }
    function toggle(o) {
      const i = selected.findIndex(x => x.id === o.id);
      if (i >= 0) selected.splice(i, 1); else selected.push(o);
      render(); onChange();
    }
    return { node, get: () => clone(selected),
      setPrices(map, status = 'ready') { prices = map || {}; priceStatus = status; render(); },
      setOptions(list, defaultIds = null) {
        options = list;
        const refreshed = defaultIds
          ? defaultIds.map(id => list.find(o => o.id === id)).filter(Boolean)
          : selected.map(s => list.find(o => o.id === s.id)).filter(Boolean);
        selected.splice(0, selected.length, ...refreshed); render(); onChange();
      } };
  }
  function createDriverFilter(modeLabel, minLabel, idleHint, onRefresh = () => {}) {
    const mode = el('select', {}, el('option', { value: 'any' }, '不限制'),
      el('option', { value: 'minimum' }, '最低版本'), el('option', { value: 'exact' }, '指定版本'));
    const minimum = el('select', {}, el('option', { value: '' }, '选择 GPU 后自动加载'));
    const exact = el('div', { class: 'driver-choices', hidden: true });
    const hint = el('span', { class: 'field-hint' }, idleHint);
    const minField = label(minLabel, minimum);
    const exactVersions = new Set();
    let versions = [], generation = 0;
    function sync() {
      minField.hidden = mode.value !== 'minimum';
      exact.hidden = mode.value !== 'exact';
      minimum.disabled = mode.value !== 'minimum' || !versions.length;
      onRefresh();
    }
    function renderExact() {
      exact.replaceChildren(...versions.map(v => {
        const cb = input('checkbox', '', { checked: exactVersions.has(v), onchange: () => {
          if (cb.checked) exactVersions.add(v); else exactVersions.delete(v);
        } });
        return el('label', { class: 'check' }, cb, el('span', {}, v));
      }));
    }
    function reset(text = idleHint) {
      generation++; versions = []; exactVersions.clear();
      minimum.replaceChildren(el('option', { value: '' }, '等待自动加载驱动版本'));
      renderExact(); hint.textContent = text; sync();
    }
    async function load(gpus, regions) {
      if (!gpus.length) return;
      const currentGen = ++generation, account = session().account;
      hint.textContent = '正在加载驱动…';
      try {
        const rows = await api.machines({ gpus, regions, gpuCount: 1 }, account, true);
        if (currentGen !== generation || account !== session().account) return;
        versions = availableDrivers(rows.filter(r => gpus.includes(r.gpu_name) && regions.some(region => region.signs.includes(r.region_sign))));
        exactVersions.clear();
        minimum.replaceChildren(el('option', { value: '' }, versions.length ? '请选择最低驱动版本' : '没有可用的驱动版本'),
          ...versions.map(v => el('option', { value: v }, v)));
        renderExact();
        hint.textContent = versions.length ? `已加载 ${versions.length} 个版本（含无卡主机）` : '未读到有效驱动版本，可保持不限制';
      } catch (error) {
        if (currentGen !== generation || account !== session().account) return;
        hint.textContent = '驱动读取失败'; throw error;
      } finally { if (currentGen === generation) sync(); }
    }
    mode.addEventListener('change', sync);
    sync();
    return {
      node: el('div', { class: 'driver-block' }, label(modeLabel, mode, hint), minField, exact), reset, load, sync,
      read: () => ({ mode: mode.value, value: mode.value === 'minimum' ? minimum.value : mode.value === 'exact' ? [...exactVersions].join(',') : '' })
    };
  }
  function createTargetFields({ driverKey, labels, getRegions, isReady = () => true, onChange = () => {}, onRefresh = () => {} }) {
    const driver = createDriverFilter(labels.driverMode, labels.driverMin, labels.driverHint, onRefresh);
    const priceFilter = createGpuPriceFilter();
    const count = input('number', 1, { min: 1, step: 1 });
    const memory = input('number', 0, { min: 0, step: 'any' });
    const minExpand = input('number', 0, { min: 0, step: 1 });
    const expand = input('number', 0, { min: 0, step: 1 });
    const gpuPicker = orderedPicker(labels.pickerTitle || '', () => {
      const names = gpuPicker.get().map(g => g.name);
      priceFilter.sync(names);
      cancelAuto(driverKey); driver.reset(); onChange(names);
      if (names.length && isReady()) autoLoad(driverKey, () => driver.load(names, getRegions()));
    }, true);
    const filterNodes = [
      el('div', { class: 'grid' }, label(labels.count, count), label(labels.memory, memory)),
      ...(labels.memoryNote ? [el('p', { class: 'field-note' }, labels.memoryNote)] : []),
      driver.node,
      el('div', { class: 'grid' }, label(labels.minExpand, minExpand), label(labels.expand, expand)),
      ...(labels.expandNote ? [el('p', { class: 'field-note' }, labels.expandNote)] : [])
    ];
    return {
      gpuPicker, priceFilter, filterNodes,
      setExpand(minGb, gb) { minExpand.value = String(minGb); expand.value = String(gb); },
      clearOptions() { priceFilter.setTiers({}); gpuPicker.setPrices({}, 'unavailable'); gpuPicker.setOptions([]); },
      applyOptions(options, regions, account, isCurrent, defaultIds = null) {
        priceFilter.setTiers({});
        gpuPicker.setPrices({}, options.length ? 'loading' : 'unavailable');
        gpuPicker.setOptions(options, defaultIds);
        if (!options.length) return;
        fetchGpuPrices(regions, account, session().memberLevel).then(
          tiers => {
            if (!isCurrent()) return;
            gpuPicker.setPrices(tiers, 'ready');
            priceFilter.setTiers(tiers);
          },
          () => { if (isCurrent()) gpuPicker.setPrices({}, 'unavailable'); }
        );
      },
      read: () => ({
        gpus: gpuPicker.get().map(g => g.name), gpuPrices: priceFilter.read(), memberLevel: session().memberLevel,
        gpuCount: Number(count.value), driver: driver.read(),
        minExpandGb: Number(minExpand.value), expandGb: Number(expand.value), minMemoryGb: Number(memory.value)
      })
    };
  }
  let refreshNewForm = () => {};
  const newTarget = createTargetFields({
    driverKey: 'drivers',
    labels: {
      count: '每个实例 GPU 数量', memory: '实例最低内存（GB，0 不限制）',
      driverMode: '显卡驱动筛选', driverMin: '最低驱动版本', driverHint: '选 GPU 后加载',
      minExpand: '主机可扩容容量至少（GB）', expand: '实际额外扩容（GB，0 使用基础盘）'
    },
    getRegions: () => regionPicker.get(),
    onChange(names) {
      resetImages('选择 GPU 后自动加载镜像'); refreshNewForm();
      if (names.length) autoLoad('images', loadImages);
    },
    onRefresh: () => refreshNewForm()
  });
  const regionPicker = orderedPicker('', () => {
    gpuQueryGeneration++; newTarget.clearOptions();
    cancelAuto('gpus');
    gpuHint.textContent = regionPicker.get().length ? '正在加载 GPU…' : '请先选择地区';
    refreshNewForm();
    if (regionPicker.get().length) autoLoad('gpus', loadRegionGpus);
  });
  const taskName = input('text', '', { placeholder: '例如：训练任务 A' });
  const imageType = el('select', {}, el('option', { value: 'base' }, '官方基础镜像'), el('option', { value: 'private' }, '我的私有镜像'));
  const imageSelect = el('select', {}, el('option', { value: '' }, '选择 GPU 后自动加载镜像'));
  let images = [], imageQueryGeneration = 0, gpuQueryGeneration = 0;
  const gpuHint = el('span', { class: 'section-meta' }, '请先选择地区');
  const newFooterMeta = el('span', { class: 'footer-meta' }, '请先选择地区和 GPU');
  function resetImages(text) {
    cancelAuto('images');
    imageQueryGeneration++; images = [];
    imageSelect.replaceChildren(el('option', { value: '' }, text));
  }
  imageType.addEventListener('change', () => { resetImages('正在自动加载镜像…'); refreshNewForm(); if (newTarget.gpuPicker.get().length) autoLoad('images', loadImages); });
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
    gpuHint.textContent = '正在加载 GPU…';
    try {
      const [regional, catalog] = await Promise.all([
        api.call('/api/v1/machine/region/gpu_type', { region_sign_list: [...new Set(regions.flatMap(r => r.signs))] }, account),
        api.call('/api/v1/machine/gpu_type', undefined, account)
      ]);
      if (generation !== gpuQueryGeneration || account !== session().account) return;
      const options = regionalGpuOptions(regional, catalog);
      newTarget.applyOptions(options, regions, account, () => generation === gpuQueryGeneration && account === session().account);
      gpuHint.textContent = options.length ? `可选 ${options.length} 种（含无卡型号）` : '所选地区无可用 GPU';
    } catch (error) {
      if (generation !== gpuQueryGeneration || account !== session().account) return;
      gpuHint.textContent = 'GPU 读取失败'; throw error;
    } finally { if (generation === gpuQueryGeneration) refreshNewForm(); }
  }
  async function loadImages() {
    const gpus = newTarget.gpuPicker.get(); if (!gpus.length) throw new Error('先选择 GPU 型号');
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
  const filtersFields = el('fieldset', {}, ...newTarget.filterNodes);
  const imageFields = el('fieldset', {},
    el('div', { class: 'grid-image' }, label('镜像来源', imageType), label('使用的镜像', imageSelect)));
  const startNewButton = button('添加并启动新实例任务', safeAction(async () => {
      const image = images.find(i => i.uuid === imageSelect.value && i.type === imageType.value);
      const selectedGpus = newTarget.gpuPicker.get();
      if (image && selectedGpus.some(g => g.chip_corp !== image.chip_corp || g.cpu_arch !== image.cpu_arch)) throw new Error('GPU 架构已更改，请重新读取镜像');
      const c = { ...newTarget.read(), regions: regionPicker.get(), image };
      validateNew(c);
      const account = session().account; if (!account) throw new Error('请先登录 AutoDL');
      const id = uid();
      await update(s => {
        const name = taskName.value.trim() || `新实例任务 ${s.tasks.length + 1}`;
        s.tasks.push({ id, marker: `ADLH-${id}`, kind: 'new', name,
          account, config: c, status: 'active', createdAt: Date.now(), nextAt: 0, message: '等待空闲 GPU' });
        pushLog(s, 'info', `已创建任务，目标 ${formatGpuTarget(c.gpus, c.gpuPrices)} × ${c.gpuCount}（${c.regions.map(r => r.name).join(' → ')}）`, { task: name });
      });
      enableSound().catch(() => {}); show('tasks'); loop();
    }), 'primary btn-lg');
  refreshNewForm = () => {
    const regions = regionPicker.get(), gpus = newTarget.gpuPicker.get(), hasGpu = gpus.length > 0;
    filtersFields.disabled = !hasGpu; imageFields.disabled = !hasGpu;
    startNewButton.disabled = !hasGpu || !imageSelect.value;
    if (!regions.length) newFooterMeta.textContent = '请先选择地区';
    else if (!hasGpu) newFooterMeta.textContent = `已选 ${regions.length} 个地区，请选择 GPU`;
    else if (!imageSelect.value) newFooterMeta.textContent = `${gpus.length} 种 GPU · 请选择镜像`;
    else newFooterMeta.textContent = `${gpus[0].name}${gpus.length > 1 ? ` 等 ${gpus.length} 种` : ''} · ${regions.length} 地区`;
  };
  views.new.append(
    el('div', { class: 'view-scroll' },
      section(1, '选择地区', '优先 GPU 型号，其次地区（↑↓ 调序）', regionPicker.node),
      section(2, '选择 GPU', gpuHint, newTarget.gpuPicker.node, newTarget.priceFilter.node),
      section(3, '设置筛选条件', '内存按每卡内存 × 卡数计算', filtersFields),
      section(4, '选择镜像', null, imageFields),
      section(5, '创建监控任务', null, label('任务名称', taskName))),
    el('div', { class: 'view-footer' }, newFooterMeta, el('div', { class: 'footer-actions' }, startNewButton)));
  refreshNewForm();

  // 克隆目标与新实例共用筛选组件；地区和镜像固定由源实例提供。
  let cloneScopeKey = '', cloneScopeGeneration = 0, cloneRegions = [], cloneScopeReady = false;
  const cloneScopeHint = el('span', { class: 'section-meta' }, '请先选择实例');
  const cloneTarget = createTargetFields({
    driverKey: 'clone-drivers',
    labels: {
      count: '克隆 GPU 数量', memory: '克隆实例最低内存（GB，0 不限制）',
      driverMode: '克隆显卡驱动筛选', driverMin: '克隆最低驱动版本', driverHint: '选目标 GPU 后加载',
      minExpand: '克隆主机可扩容容量至少（GB）', expand: '克隆实际额外扩容（GB）', expandNote: '扩容不足源盘时自动补足。'
    },
    getRegions: () => cloneRegions,
    isReady: () => cloneScopeReady,
    onChange: () => syncExistingForm(),
    onRefresh: () => syncExistingForm()
  });
  const cloneFiltersFields = el('fieldset', {}, ...cloneTarget.filterNodes);
  syncExistingForm = () => {
    const hasSource = selectedInstances.size > 0;
    const hasGpu = cloneTarget.gpuPicker.get().length > 0;
    cloneFiltersFields.disabled = !hasSource || !cloneScopeReady || !hasGpu;
    startExistingButton.disabled = !hasSource || !cloneScopeReady || !hasGpu;
  };
  function refreshCloneEditor() {
    const rows = [...selectedInstances.values()];
    const key = `${session().account}|${rows.map(r => `${r.uuid}:${r.region_sign}`).sort().join('|')}`;
    if (key === cloneScopeKey) return;
    cloneScopeKey = key; cloneScopeGeneration++; cloneScopeReady = false;
    cancelAuto('clone-gpus'); cloneTarget.clearOptions(); cloneRegions = [];
    cloneTarget.setExpand(0, 0);
    if (!rows.length) { cloneScopeHint.textContent = '请先选择实例'; syncExistingForm(); return; }
    cloneScopeHint.textContent = '正在加载源地区 GPU…';
    syncExistingForm();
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
    const options = sortByName(catalog.filter(g => common.every(set => set.has(g.gpu_name))).map(g => ({ ...g, id: g.gpu_name, name: g.gpu_name })));
    const snapMap = Object.fromEntries(sources.map((source, i) => [source.uuid, snapshots[i]]));
    const defaults = cloneDefaults(sources, snapMap, options);
    cloneRegions = uniqueRegions; cloneScopeReady = true;
    cloneTarget.setExpand(defaults.minExpandGb, defaults.expandGb);
    cloneTarget.applyOptions(options, uniqueRegions, account, () => generation === cloneScopeGeneration && account === session().account, defaults.gpuIds);
    cloneScopeHint.textContent = `固定地区：${uniqueRegions.map(r => r.name).join('、')}${common.length > 1 ? '（仅列共同卡型）' : ''}`;
    syncExistingForm();
  }
  function readCloneFilters() {
    if (!cloneScopeReady) throw new Error('请等待克隆目标卡型加载完成');
    const c = cloneTarget.read();
    validateNew({ ...c, regions: cloneRegions, image: { uuid: 'source-instance' } }); return c;
  }
  clonePanel.append(
    section(2, '选择备用克隆 GPU', cloneScopeHint,
      el('p', { class: 'section-desc' }, '优先原实例；无卡或失败时同地区克隆（含数据盘），原实例保留。'),
      cloneTarget.gpuPicker.node,
      cloneTarget.priceFilter.node),
    section(3, '设置筛选条件', '内存按每卡内存 × 卡数计算', cloneFiltersFields));
  syncExistingForm();

  const settings = read().settings;
  const interval = input('number', settings.intervalSeconds, { min: 1, step: 1 });
  const sound = input('checkbox', '', { checked: settings.sound });
  const desktop = input('checkbox', '', { checked: settings.desktop });
  const server = input('checkbox', '', { checked: settings.serverChan });
  const sendKey = input('password', settings.sendKey, { placeholder: '可选，填写 Server酱 SendKey', autocomplete: 'off' });
  views.settings.append(
    el('div', { class: 'view-scroll' },
      section(null, '监控频率', null, label('全局检查间隔（秒，最小 1，默认 10）', interval)),
      section(null, '本地提醒', '首次点击“测试提醒”解锁声音',
        el('div', { class: 'check-list' },
          el('label', { class: 'check-row' }, sound, el('span', {}, '提示音')),
          el('label', { class: 'check-row' }, desktop, el('span', {}, '浏览器桌面通知')))),
      section(null, '微信通知（可选）', 'SendKey 仅存本地油猴存储',
        el('label', { class: 'check-standalone' }, server, el('span', {}, '启用 Server酱微信通知（可选）')),
        label('Server酱 SendKey', sendKey))),
    el('div', { class: 'view-footer' },
      el('div', { class: 'footer-actions' },
        button('测试提醒', safeAction(async () => {
          if (sound.checked) await beep();
          if (desktop.checked) GM_notification({ title: 'AutoDL 抢卡助手', text: '测试提醒：通知已启用', timeout: 8000 });
          if (server.checked) await sendServer(sendKey.value.trim(), 'AutoDL 抢卡助手测试', 'Server酱可选通知已连接');
          notice('测试提醒已发送', 'ok');
        }), 'btn-lg'),
        button('保存设置', safeAction(async () => {
          const n = Number(interval.value); if (!Number.isInteger(n) || n < 1) throw new Error('检查间隔应为至少 1 秒的整数');
          if (server.checked) serverChanUrl(sendKey.value.trim());
          await update(s => { s.settings = { intervalSeconds: n, sound: sound.checked, desktop: desktop.checked,
            serverChan: server.checked, sendKey: sendKey.value.trim() }; }); notice('设置已保存', 'ok');
        }), 'primary btn-lg'))));
  renderTasks(); loop();
  if (session().token) { autoLoad('regions', loadRegions, 0); autoLoad('instances', loadInstances, 0); }
})();
