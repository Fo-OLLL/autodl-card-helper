'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Api, ApiError, Engine, fresh, compareVersion, sortMachines, createPayload, groupRegions,
  flattenImages, regionalGpuOptions, formatPriceRange, extractGpuPriceTiers, availableDrivers, instanceDisplay, cloneSourceConfig, cloneDefaults, clonePayload, cloneDataReady, applyCloneFilters,
  isGpuRunning, hasEnoughGpu, parseRetryAfter, isRateLimit, pushLog, serverChanUrl, validateNew } = require('../autodl-helper.user.js');
const copy = x => JSON.parse(JSON.stringify(x));
const GB = 1024 ** 3;
const config = () => ({ gpus: ['RTX 4090D', 'RTX 4090'], regions: [{ name: '北京', signs: ['bj'] }, { name: '西北', signs: ['west'] }],
  gpuCount: 2, minExpandGb: 500, expandGb: 100, driver: { mode: 'minimum', value: '550' },
  image: { type: 'base', uuid: 'base-1', chip_corp: 'nvidia', cpu_arch: 'x86', cuda: '12.1' } });
const machine = (overrides = {}) => ({ machine_id: 'm1', gpu_name: 'RTX 4090D', gpu_idle_num: 2,
  region_sign: 'west', driver_version: '550.54.15', max_data_disk_expand_size: 500 * GB,
  max_instance_num: 10, binding_instance_num: 2, on_line: 1, chip_corp: 'nvidia', cpu_arch: 'x86', highest_cuda_version: '12.4', ...overrides });
const existing = (id, uuid = id) => ({ id, name: id, kind: 'existing', instanceUuid: uuid, account: 'account', status: 'active' });
const newTask = id => ({ id, name: id, marker: `ADLH-${id}`, kind: 'new', config: config(), account: 'account', status: 'active' });
function fixture(tasks, api = {}) {
  let state = { ...fresh(), tasks: copy(tasks) }, time = 100000;
  const calls = [], defaults = {
    instances: async () => [], machines: async () => [machine()],
    create: async () => 'created', clone: async () => 'cloned', snapshot: async () => sourceSnapshot(),
    regions: async () => [{ data_center: 'west', region_name: '西北', region_sign: 'west', visible: 'all', used_for: 'all' }],
    retryClone: async () => {}, machineDetail: async () => ({ gpu_idle_num: 0, on_line: 1 }), powerOn: async () => {}, powerOff: async () => {}, init: async () => {}
  };
  const wrapped = Object.fromEntries(Object.entries({ ...defaults, ...api }).map(([name, fn]) => [name, async (...args) => {
    calls.push([name, ...copy(args)]); return fn(...args);
  }]));
  const read = () => copy(state), update = async fn => { const s = copy(state), value = fn(s); state = s; return value; };
  return { engine: new Engine({ api: wrapped, read, update, now: () => time }), read, update, calls,
    advance(n) { time += n; }, restart() { return new Engine({ api: wrapped, read, update, now: () => time }); } };
}
const sourceRow = () => ({ uuid: 'src', name: '源实例', machine_id: 'original', region_sign: 'west',
  status: 'shutdown', req_gpu_amount: 2, snapshot_gpu_alias_name: 'RTX 4090D', expand_data_disk_size: 100 * GB });
const sourceSnapshot = () => ({ expand_data_disk_size: 100 * GB,
  machine_info_snapshot: { gpu_name: 'RTX 4090D', max_instance_disk_size: 100 * GB },
  image: { image_type: 'public', image_name: 'base', chip_corp: 'nvidia', cpu_arch: 'x86', cuda_version: '12.1' } });
const cloneTask = () => ({ id: 'clone', marker: 'ADLH-clone', name: '克隆任务', kind: 'clone', sourceUuid: 'src', account: 'account', status: 'active' });
test('克隆默认值自动提取所选实例卡型和最大额外扩容，快照缺失时回退列表字段', () => {
  const options = ['RTX 4090D', 'RTX 4090'].map(id => ({ id, name: id }));
  const sources = [
    { uuid: 's1', snapshot_gpu_alias_name: 'RTX 4090D', expand_data_disk_size: 50 * GB },
    { uuid: 's2', snapshot_gpu_alias_name: 'RTX 5090', expand_data_disk_size: 120 * GB }
  ];
  const d = cloneDefaults(sources, {
    s1: { machine_info_snapshot: { gpu_name: 'RTX 4090D' }, expand_data_disk_size: 80 * GB },
    s2: null
  }, options);
  assert.deepEqual(d.gpuIds, ['RTX 4090D']);
  assert.equal(d.minExpandGb, 120);
  assert.equal(d.expandGb, 120);
  const zero = cloneDefaults([{ uuid: 's0', snapshot_gpu_alias_name: 'RTX 4090', expand_data_disk_size: 0 }], { s0: { expand_data_disk_size: 0 } }, options);
  assert.deepEqual(zero, { gpuIds: ['RTX 4090'], minExpandGb: 0, expandGb: 0 });
});
test('克隆请求强制复制数据盘，目标盘至少与源盘同大，源 UUID 不被替换', () => {
  const t = cloneTask();
  t.config = cloneSourceConfig(sourceRow(), sourceSnapshot(), [{ data_center: 'west', region_name: '西北', region_sign: 'west', visible: 'all', used_for: 'all' }]);
  const p = clonePayload(t, machine({ max_instance_disk_size: 50 * GB }));
  assert.equal(p.instance_uuid, 'src'); assert.equal(p.instance_info.copy_data_disk_after_clone, true);
  assert.equal(p.instance_info.expand_data_disk, 150 * GB); assert.equal(p.price_info.expand_data_disk, 150 * GB);
  assert.equal(p.instance_info.instance_name, 'ADLH-clone'); assert.equal(p.instance_info.keep_src_user_service_address_after_clone, false);
});
test('克隆任务的原实例 GPU 已运行时直接完成，不再克隆', async () => {
  const f = fixture([cloneTask()], { instances: async () => [{ ...sourceRow(), status: 'running', start_mode: 'gpu' }],
    machines: async () => [machine({ max_instance_disk_size: 100 * GB })] });
  await f.engine.tick();
  assert.equal(f.calls.filter(c => c[0] === 'powerOff').length, 0);
  assert.equal(f.calls.filter(c => c[0] === 'clone').length, 0); assert.equal(f.read().tasks[0].status, 'success');
  assert.equal(f.read().tasks[0].completedVia, 'original');
});
test('本机与克隆目标均有卡时优先原实例，并等待结果防止双开', async () => {
  let source = sourceRow();
  const f = fixture([cloneTask()], { instances: async () => [source], machineDetail: async () => ({ gpu_idle_num: 2 }) });
  await f.engine.tick();
  assert.equal(f.calls.filter(c => c[0] === 'powerOn').length, 1);
  assert.equal(f.calls.filter(c => c[0] === 'machines').length, 0);
  f.advance(120000); await f.restart().tick();
  assert.equal(f.calls.filter(c => c[0] === 'clone').length, 0);
  assert.equal(f.calls.filter(c => c[0] === 'powerOn').length, 1);
  source = { ...source, status: 'running', start_mode: 'gpu' };
  await f.engine.tick(); assert.equal(f.read().tasks[0].status, 'success');
  assert.equal(f.read().tasks[0].instanceUuid, 'src');
});
test('无卡源实例原主机有卡时优先关机再原地开机，不查克隆库存', async () => {
  let source = { ...sourceRow(), status: 'running', start_mode: 'non_gpu' };
  const f = fixture([cloneTask()], { instances: async () => [source], machineDetail: async () => ({ gpu_idle_num: 2 }) });
  await f.engine.tick(); assert.equal(f.calls.filter(c => c[0] === 'powerOff').length, 1);
  source.status = 'shutdown'; await f.engine.tick();
  assert.equal(f.calls.filter(c => c[0] === 'powerOn').length, 1);
  assert.equal(f.calls.filter(c => c[0] === 'machines').length, 0);
});
test('查克隆目标时本机刚释放卡，提交前再次优先原地开机', async () => {
  let idle = 0;
  const f = fixture([cloneTask()], { instances: async () => [sourceRow()], machineDetail: async () => ({ gpu_idle_num: idle }),
    machines: async () => { idle = 2; return [machine({ max_instance_disk_size: 100 * GB })]; } });
  await f.engine.tick(); assert.equal(f.calls.filter(c => c[0] === 'powerOn').length, 1);
  assert.equal(f.calls.filter(c => c[0] === 'clone').length, 0);
});
test('原地开机明确失败才克隆，超时不确定时不能克隆', async () => {
  for (const uncertain of [false, true]) {
    const f = fixture([cloneTask()], { instances: async () => [sourceRow()], machineDetail: async () => ({ gpu_idle_num: 2 }),
      machines: async () => [machine({ max_instance_disk_size: 100 * GB })],
      powerOn: async () => { throw new ApiError('开机失败', 'GpuUnavailable', uncertain); } });
    await f.engine.tick(); assert.equal(f.calls.filter(c => c[0] === 'clone').length, uncertain ? 0 : 1);
    assert.equal(f.calls.filter(c => c[0] === 'powerOn').length, 1);
    if (uncertain) { f.advance(120000); await f.restart().tick(); assert.equal(f.calls.filter(c => c[0] === 'clone').length, 0); }
  }
});
test('原实例启动后再次关机才解除等待并转克隆，不重复发送开机请求', async () => {
  let source = sourceRow();
  const f = fixture([cloneTask()], { instances: async () => [source], machineDetail: async () => ({ gpu_idle_num: 2 }),
    machines: async () => [machine({ max_instance_disk_size: 100 * GB })] });
  await f.engine.tick();
  source.status = 'starting'; await f.engine.tick();
  assert.equal(f.read().tasks[0].sourceStartIntent.observedStarting, true);
  source.status = 'shutdown_by_starting_error'; await f.engine.tick();
  assert.equal(f.calls.filter(c => c[0] === 'powerOn').length, 1);
  assert.equal(f.calls.filter(c => c[0] === 'clone').length, 1);
});
test('克隆可更换 GPU/卡数及筛选条件，但不能覆盖源地区和镜像', () => {
  const base = cloneSourceConfig(sourceRow(), sourceSnapshot(), [{ data_center: 'west', region_name: '西北', region_sign: 'west', visible: 'all', used_for: 'all' }]);
  const c = applyCloneFilters(base, { gpus: ['RTX 4090'], gpuCount: 3, minExpandGb: 500, expandGb: 20,
    driver: { mode: 'minimum', value: '570.10' }, regions: [{ signs: ['bj'] }], image: { uuid: 'wrong' } });
  assert.deepEqual(c.gpus, ['RTX 4090']); assert.equal(c.gpuCount, 3); assert.equal(c.expandGb, 100);
  assert.deepEqual(c.regions, base.regions); assert.deepEqual(c.image, base.image);
  assert.equal(c.driver.value, '570.10'); assert.equal(c.minExpandGb, 500);
});
test('克隆目标按自选卡型优先级筛选，忽略跨地区及不符驱动主机', async () => {
  const task = cloneTask(); task.targetFilters = { gpus: ['RTX 4090', 'RTX 4090D'], gpuCount: 3,
    driver: { mode: 'exact', value: '570.10' }, minExpandGb: 500, expandGb: 100 };
  const candidate = overrides => machine({ max_instance_disk_size: 100 * GB, gpu_idle_num: 4, driver_version: '570.10', ...overrides });
  const f = fixture([task], { instances: async () => [sourceRow()], machines: async () => [
    candidate({ machine_id: 'wrong-region', gpu_name: 'RTX 4090', region_sign: 'bj' }),
    candidate({ machine_id: 'wrong-driver', gpu_name: 'RTX 4090', driver_version: '550.54.15' }),
    candidate({ machine_id: 'fallback' }), candidate({ machine_id: 'preferred', gpu_name: 'RTX 4090' })] });
  await f.engine.tick(); assert.equal(f.calls.find(c => c[0] === 'clone')[2].machine_id, 'preferred');
  assert.equal(f.read().tasks[0].config.gpuCount, 3);
});
test('克隆仅选择同型号同地区的其他主机，等待数据盘完成后通知', async () => {
  let rows = [sourceRow()];
  const f = fixture([cloneTask()], { instances: async () => rows,
    machines: async () => [machine({ machine_id: 'original', max_instance_disk_size: 100 * GB }),
      machine({ machine_id: 'too-small', max_instance_disk_size: 50 * GB, max_data_disk_expand_size: 149 * GB }),
      machine({ machine_id: 'target', max_instance_disk_size: 50 * GB })] });
  await f.engine.tick();
  assert.equal(f.calls.find(c => c[0] === 'clone')[2].machine_id, 'target');
  rows.push({ uuid: 'cloned', name: 'ADLH-clone', status: 'running', start_mode: 'gpu',
    additional_info: { copy_data_disk_after_clone_status: 'Running' } });
  await f.restart().tick(); assert.equal(f.read().tasks[0].status, 'active'); assert.equal(f.read().events.length, 0);
  rows[1].additional_info.copy_data_disk_after_clone_status = 'Succeed';
  await f.engine.tick(); assert.equal(f.read().tasks[0].status, 'success'); assert.equal(f.read().events.length, 1);
  assert.equal(f.read().tasks[0].sourceUuid, 'src'); assert.equal(f.calls.filter(c => c[0] === 'clone').length, 1);
});
test('克隆结果不确定时刷新不重复下单，通过名称认领原克隆实例', async () => {
  let rows = [sourceRow()];
  const f = fixture([cloneTask()], { instances: async () => rows,
    machines: async () => [machine({ max_instance_disk_size: 100 * GB })],
    clone: async () => { throw new ApiError('超时', 'NetworkError', true); } });
  await f.engine.tick(); f.advance(300000); await f.restart().tick();
  assert.equal(f.calls.filter(c => c[0] === 'clone').length, 1);
  rows.push({ uuid: 'recovered', name: 'ADLH-clone', status: 'running', start_mode: 'gpu',
    additional_info: { copy_data_disk_after_clone_status: 'Succeed' } });
  await f.restart().tick(); assert.equal(f.read().tasks[0].instanceUuid, 'recovered');
});
test('缺少容量或复制完成状态时不冒报克隆完成；克隆失败重试原目标', async () => {
  assert.throws(() => cloneSourceConfig(sourceRow(), { image: {} }, []));
  assert.equal(cloneDataReady({ additional_info: { copy_data_disk_after_clone_status: 'Failed' } }), false);
  assert.equal(cloneDataReady({}), false);
  const t = cloneTask(); t.instanceUuid = 'target';
  const f = fixture([t], { instances: async () => [{ uuid: 'target', status: 'created_clone_failed' }] });
  await f.engine.tick(); assert.equal(f.calls.filter(c => c[0] === 'retryClone').length, 1);
  assert.equal(f.calls.filter(c => c[0] === 'clone').length, 0);
});

test('驱动版本按数字比较，未知版本不能通过受限筛选', () => {
  assert.equal(compareVersion('550.9', '550.10'), -1);
  assert.equal(compareVersion('550', '550.0'), 0);
  assert.equal(compareVersion('', '550'), null);
  assert.equal(sortMachines([machine({ driver_version: 'unknown' })], config()).length, 0);
});
test('最低内存按每卡内存乘目标卡数计算，旧任务和零门槛不受影响', () => {
  const c = { ...config(), minMemoryGb: 128 };
  assert.equal(sortMachines([machine({ mem_per_gpu: 64 * GB })], c).length, 1);
  assert.equal(sortMachines([machine({ mem_per_gpu: 63 * GB })], c).length, 0);
  assert.equal(sortMachines([machine({})], c).length, 0);
  assert.equal(sortMachines([machine({ mem_per_gpu: 64 * GB })], { ...c, gpuCount: 1 }).length, 0);
  assert.equal(sortMachines([machine({})], { ...c, minMemoryGb: 0 }).length, 1);
  assert.throws(() => validateNew({ ...config(), minMemoryGb: -1 }));
  assert.throws(() => validateNew({ ...config(), minMemoryGb: NaN }));
});
test('克隆目标保留最低内存条件并用更改后的卡数计算', async () => {
  const task = cloneTask(); task.targetFilters = { gpus: ['RTX 4090D'], gpuCount: 3, minMemoryGb: 192,
    driver: { mode: 'any', value: '' }, minExpandGb: 0, expandGb: 100 };
  const candidate = overrides => machine({ gpu_idle_num: 3, max_instance_disk_size: 100 * GB, ...overrides });
  const f = fixture([task], { instances: async () => [sourceRow()], machines: async () => [
    candidate({ machine_id: 'small', mem_per_gpu: 32 * GB }), candidate({ machine_id: 'enough', mem_per_gpu: 64 * GB })] });
  await f.engine.tick(); assert.equal(f.calls.find(c => c[0] === 'clone')[2].machine_id, 'enough');
  assert.equal(f.read().tasks[0].config.minMemoryGb, 192);
});
test('GPU 优先于地区，多卡数量和 GB/字节转换参与筛选', () => {
  const c = config();
  const rows = [machine({ machine_id: 'lowerGpu', gpu_name: 'RTX 4090', region_sign: 'bj' }),
    machine({ machine_id: 'preferred' }), machine({ machine_id: 'best', region_sign: 'bj' }),
    machine({ machine_id: 'noCards', gpu_idle_num: 1 }), machine({ machine_id: 'diskSmall', max_data_disk_expand_size: 499 * GB })];
  assert.deepEqual(sortMachines(rows, c).map(m => m.machine_id), ['best', 'preferred', 'lowerGpu']);
});
test('指定驱动可多选，实际扩容也必须满足容量限制', () => {
  const c = config(); c.driver = { mode: 'exact', value: '550.54.15, 570.10' };
  assert.equal(sortMachines([machine()], c).length, 1);
  assert.equal(sortMachines([machine({ driver_version: '550.54.16' })], c).length, 0);
  c.expandGb = 501;
  assert.equal(sortMachines([machine()], c).length, 0);
});
test('维护、实例槽位耗尽、镜像架构或驱动不兼容的主机不会创建', () => {
  const rows = [machine({ on_line: 3 }), machine({ binding_instance_num: 10 }), machine({ cpu_arch: 'arm64' }),
    machine({ highest_cuda_version: '11.8' })];
  assert.equal(sortMachines(rows, config()).length, 0);
});
test('创建请求使用当前网页 base_image_uuid、按量计费、扩容字节和唯一名称', () => {
  const t = newTask('one'), p = createPayload(t, machine());
  assert.equal(p.instance_info.base_image_uuid, 'base-1');
  assert.equal(p.instance_info.instance_name, 'ADLH-one');
  assert.equal(p.instance_info.req_gpu_amount, 2);
  assert.equal(p.price_info.expand_data_disk, 100 * GB);
  assert.equal(p.instance_info.charge_type, 'payg');
  t.config.image = { type: 'private', uuid: 'mine' };
  assert.equal(createPayload(t, machine()).instance_info.private_image_uuid, 'mine');
  assert.equal(createPayload(t, machine()).instance_info.base_image_uuid, '');
});
test('实时地区分组保持接口原始顺序，基础镜像树展开', () => {
  assert.deepEqual(groupRegions([{ region_sign: 'w1', data_center: 'west', region_name: '西北B区', visible: 'all', used_for: 'all' },
    { region_sign: 'w2', data_center: 'west', region_name: '西北B区', visible: 'all', used_for: 'all' },
    { region_sign: 'b2', data_center: 'bj-b', region_name: '北京B区', visible: 'all', used_for: 'all' },
    { region_sign: 'b1', data_center: 'bj-a', region_name: '北京A区', visible: 'all', used_for: 'all' },
    { region_sign: 'vip', data_center: 'private', visible: 'enterprise', used_for: 'all' }]).map(r => [r.name, r.signs]),
    [['西北B区', ['w1', 'w2']], ['北京B区', ['b2']], ['北京A区', ['b1']]]);
  assert.equal(flattenImages([{ label_name: 'PyTorch', children: [{ label_name: '2.5', children: [
    { label_name: { uuid: 'image', v: '12.4', cpu_arch: 'x86', chip_corp: 'nvidia' } } ] }] }])[0].name, 'PyTorch / 2.5 / 12.4');
});
test('按会员等级提取按量 GPU 价位档位并支持分型号按价筛选', () => {
  const rows = [
    { gpu_name: 'vGPU-32GB', payg: true, payg_price: 1660, machine_sku_info: [{ type: 'payg', current_price: 1660, level_config: [{ level_name: 'normal_user', discounted_price: 1660 }, { level_name: 'member_user', discounted_price: 1577 }] }] },
    { gpu_name: 'RTX 4090', payg: true, payg_price: 1980, machine_sku_info: [{ type: 'payg', current_price: 1980, level_config: [{ level_name: 'member_user', discounted_price: 1881 }] }] },
    { gpu_name: 'RTX 4090', payg: true, payg_price: 2190, machine_sku_info: [{ type: 'payg', current_price: 2190, level_config: [{ level_name: 'member_user', discounted_price: 2080 }] }] },
    { gpu_name: 'RTX 3090', payg: true, payg_price: 1560 },
    { gpu_name: 'RTX 3080', payg: false, payg_price: 1140 },
    { gpu_name: 'H800', payg: true, payg_price: 10500, machine_sku_info: [{ type: 'payg', current_price: 10500, level_config: [{ level_name: 'member_user', discounted_price: 9975 }] }] },
    { gpu_name: 'L20', payg: true, payg_price: 0, machine_sku_info: [{ type: 'payg', current_price: 0, level_config: [{ level_name: 'member_user', discounted_price: 0 }] }] }
  ];
  assert.deepEqual(extractGpuPriceTiers(rows, 'member_user'), {
    'vGPU-32GB': [158],
    'RTX 4090': [188, 208],
    'RTX 3090': [156],
    'H800': [998]
  });
  assert.deepEqual(extractGpuPriceTiers(rows, 'normal_user'), {
    'vGPU-32GB': [166],
    'RTX 4090': [198, 219],
    'RTX 3090': [156],
    'H800': [1050]
  });
  assert.equal(formatPriceRange([188, 208]), '¥1.88–2.08/时');
  assert.equal(formatPriceRange([998]), '¥9.98/时');
  const cheap4090 = machine({ machine_id: 'cheap', gpu_name: 'RTX 4090', payg_price: 1980, machine_sku_info: [{ type: 'payg', current_price: 1980, level_config: [{ level_name: 'member_user', discounted_price: 1882 }] }] });
  const dear4090 = machine({ machine_id: 'dear', gpu_name: 'RTX 4090', payg_price: 2190, machine_sku_info: [{ type: 'payg', current_price: 2190, level_config: [{ level_name: 'member_user', discounted_price: 2080 }] }] });
  const noPrice4090 = machine({ machine_id: 'noprice', gpu_name: 'RTX 4090' });
  const otherGpu = machine({ machine_id: 'other', gpu_name: 'RTX 4090D' });
  const filtered = { ...config(), memberLevel: 'member_user', gpuPrices: { 'RTX 4090': [188] } };
  assert.deepEqual(sortMachines([cheap4090, dear4090, noPrice4090, otherGpu], filtered).map(m => m.machine_id), ['other', 'cheap']);
  assert.deepEqual(sortMachines([cheap4090, dear4090, noPrice4090, otherGpu], { ...config(), memberLevel: 'member_user', gpuPrices: {} }).map(m => m.machine_id), ['other', 'cheap', 'dear', 'noprice']);
  const cloneBase = cloneSourceConfig(sourceRow(), sourceSnapshot(), [{ data_center: 'west', region_name: '西北', region_sign: 'west', visible: 'all', used_for: 'all' }]);
  const applied = applyCloneFilters(cloneBase, { gpus: ['RTX 4090'], gpuCount: 1, minExpandGb: 0, expandGb: 0, driver: { mode: 'any', value: '' }, memberLevel: 'member_user', gpuPrices: { 'RTX 4090': [188] } });
  assert.deepEqual(applied.gpuPrices, { 'RTX 4090': [188] });
  assert.equal(applied.memberLevel, 'member_user');
});
test('地区 GPU 仅展示当地型号，保留零空闲型号并合并架构信息', () => {
  const catalog = ['vGPU-32GB', 'RTX 4090D', 'H800', 'H20-NVLink', 'RTX 4090', 'RTX 3090', 'RTX 5090', 'CPU'].map(gpu_name => ({
    gpu_name, chip_corp: gpu_name === 'CPU' ? 'cpu' : 'nvidia', cpu_arch: 'x86'
  }));
  const result = regionalGpuOptions([{ 'RTX 4090': { idle: 0 }, 'vGPU-32GB': { idle: 1 } }, { 'RTX 4090D': { idle: 2 }, H800: { idle: 0 } },
    { 'H20-NVLink': { idle: 1 }, 'RTX 3090': { idle: 1 }, 'RTX 4090': { idle: 1 }, CPU: {} }], catalog);
  assert.deepEqual(result.map(g => g.id), ['H20-NVLink', 'H800', 'RTX 3090', 'RTX 4090', 'RTX 4090D', 'vGPU-32GB']);
  assert.equal(result.find(g => g.id === 'RTX 4090').cpu_arch, 'x86');
  assert.equal(result.find(g => g.id === 'RTX 4090').chip_corp, 'nvidia');
  assert.deepEqual(regionalGpuOptions([], catalog), []);
  assert.throws(() => regionalGpuOptions({}, catalog));
});
test('驱动选项去重、忽略无效字段，按数值而非字符串排序', () => {
  assert.deepEqual(availableDrivers(['550.9', '550.10', '570.10', '550.9', '', 'unknown'].map(driver_version => ({ driver_version }))), ['570.10', '550.10', '550.9']);
});
test('实例展示显卡快照型号，运行/关机颜色区分，无卡模式保留型号', () => {
  const d = instanceDisplay({ snapshot_gpu_alias_name: 'RTX 4090D', start_mode: 'non_gpu', status: 'running', req_gpu_amount: 2 });
  assert.equal(d.gpu, 'RTX 4090D'); assert.equal(d.tone, 'running'); assert.equal(d.mode, '无卡模式');
  assert.equal(instanceDisplay({ status: 'shutdown' }).tone, 'shutdown');
  assert.equal(instanceDisplay({ status: 'shutdown_by_starting_error' }).tone, 'shutdown');
  assert.equal(instanceDisplay({ status: 'starting' }).tone, 'pending');
});
test('已选择多个实例全部完成，单个成功不终止其他任务', async () => {
  const f = fixture([existing('a'), existing('b')], { instances: async () => [
    { uuid: 'a', status: 'running', start_mode: 'gpu' }, { uuid: 'b', status: 'shutdown', start_mode: 'gpu' }] });
  await f.engine.tick();
  assert.equal(f.read().tasks[0].status, 'success');
  assert.equal(f.read().tasks[1].status, 'active');
  assert.equal(f.read().events.length, 1);
  assert.equal(f.calls.filter(c => c[0] === 'powerOn').length, 1);
  await f.engine.tick(); assert.equal(f.read().events.length, 1);
});
test('无卡模式保持运行，足够卡数时才关机并等待 GPU 开机成功', async () => {
  let row = { uuid: 'a', machine_id: 'original', req_gpu_amount: 2, status: 'running', start_mode: 'non_gpu' }, idle = 0;
  const f = fixture([existing('a')], { instances: async () => [row], machineDetail: async () => ({ gpu_idle_num: idle, on_line: 1 }) });
  await f.engine.tick(); assert.equal(f.calls.filter(c => c[0] === 'powerOff').length, 0);
  idle = 1; await f.restart().tick(); assert.equal(f.calls.filter(c => c[0] === 'powerOff').length, 0);
  idle = 2;
  await f.engine.tick(); assert.equal(f.calls.filter(c => c[0] === 'powerOff').length, 1);
  await f.engine.tick(); assert.equal(f.calls.filter(c => c[0] === 'powerOff').length, 1);
  assert.equal(f.calls.filter(c => c[0] === 'powerOn').length, 0);
  row.status = 'shutting_down'; await f.engine.tick();
  row.status = 'shutdown'; await f.engine.tick();
  assert.equal(f.calls.filter(c => c[0] === 'powerOn').length, 1);
  assert.equal(f.read().tasks[0].status, 'active');
  row = { ...row, status: 'running', start_mode: 'gpu' }; await f.engine.tick();
  assert.equal(f.read().tasks[0].status, 'success');
});
test('无法确认库存、维护中、卡数不足时不能关机', () => {
  assert.equal(hasEnoughGpu({}, 1), false);
  assert.equal(hasEnoughGpu({ gpu_idle_num: 1 }, 2), false);
  assert.equal(hasEnoughGpu({ gpu_idle_num: 4, on_line: 3 }, 2), false);
  assert.equal(hasEnoughGpu({ gpu_idle_num: 4 }, undefined), false);
  assert.equal(hasEnoughGpu({ gpu_idle_num: 2, on_line: 1 }, 2), true);
});
test('库存查询失败及查询期间取消任务都不关闭无卡实例', async () => {
  const row = { uuid: 'a', machine_id: 'original', req_gpu_amount: 1, status: 'running', start_mode: 'non_gpu' };
  const failed = fixture([existing('a')], { instances: async () => [row], machineDetail: async () => { throw new ApiError('网络异常'); } });
  await failed.engine.tick(); assert.equal(failed.calls.filter(c => c[0] === 'powerOff').length, 0);
  const cancelled = fixture([existing('a')], { instances: async () => [row], machineDetail: async () => {
    await cancelled.update(s => { s.tasks[0].status = 'cancelled'; }); return { gpu_idle_num: 1 };
  } });
  await cancelled.engine.tick(); assert.equal(cancelled.calls.filter(c => c[0] === 'powerOff').length, 0);
});
test('克隆等待合适库存期间保留无卡运行，目标满足条件后才关机', async () => {
  let inventory = [];
  const f = fixture([cloneTask()], { instances: async () => [{ ...sourceRow(), status: 'running', start_mode: 'non_gpu' }], machines: async () => inventory });
  await f.engine.tick(); assert.equal(f.calls.filter(c => c[0] === 'powerOff').length, 0);
  inventory = [machine({ gpu_idle_num: 1, max_instance_disk_size: 100 * GB })];
  await f.engine.tick(); assert.equal(f.calls.filter(c => c[0] === 'powerOff').length, 0);
  inventory[0].gpu_idle_num = 2;
  await f.engine.tick(); assert.equal(f.calls.filter(c => c[0] === 'powerOff').length, 1);
  assert.equal(f.calls.filter(c => c[0] === 'clone').length, 0);
});
test('未知开机模式和 starting 状态都不能冒报成功', () => {
  assert.equal(isGpuRunning({ status: 'running' }), false);
  assert.equal(isGpuRunning({ status: 'starting', start_mode: 'gpu' }), false);
  assert.equal(isGpuRunning({ status: 'running', start_mode: 'non_gpu' }), false);
});
test('两个新实例任务各创建一个，与已有实例任务独立', async () => {
  const f = fixture([existing('a'), newTask('b'), newTask('c')], {
    instances: async () => [{ uuid: 'a', status: 'running', start_mode: 'gpu' }], create: async t => `result-${t.id}` });
  await f.engine.tick();
  assert.equal(f.read().tasks[0].status, 'success');
  assert.equal(f.calls.filter(c => c[0] === 'create').length, 2);
  await f.engine.tick(); assert.equal(f.calls.filter(c => c[0] === 'create').length, 2);
});
test('创建超时保留 intent，刷新后通过唯一名称找到原实例，不重复创建', async () => {
  let rows = [];
  const f = fixture([newTask('b')], { instances: async () => rows, create: async () => { throw new ApiError('超时', 'NetworkError', true); } });
  await f.engine.tick(); assert.ok(f.read().tasks[0].intent);
  f.advance(300000); const restarted = f.restart();
  await restarted.tick(); assert.equal(f.calls.filter(c => c[0] === 'create').length, 1);
  rows = [{ uuid: 'new-id', name: 'ADLH-b', status: 'running', start_mode: 'gpu' }];
  await restarted.tick();
  assert.equal(f.read().tasks[0].status, 'success');
  assert.equal(f.read().tasks[0].instanceUuid, 'new-id');
});
test('明确库存不足时继续重试，不终止任务', async () => {
  const f = fixture([newTask('b')], { create: async () => { throw new ApiError('库存不足', 'MachineGpuNumUpdateFailed'); } });
  await f.engine.tick(); assert.equal(f.read().tasks[0].intent, null);
  assert.equal(f.read().tasks[0].status, 'active');
  f.advance(10000); await f.engine.tick(); assert.equal(f.calls.filter(c => c[0] === 'create').length, 2);
});
test('服务器已接受但返回未知结构，保留创建意图而非重复下单', async () => {
  const f = fixture([newTask('b')], { create: async () => ({ unknown: true }) });
  await f.engine.tick(); await f.restart().tick();
  assert.ok(f.read().tasks[0].intent);
  assert.equal(f.calls.filter(c => c[0] === 'create').length, 1);
});
test('读取库存期间取消任务，禁止发出创建请求', async () => {
  const f = fixture([newTask('b')], { machines: async () => {
    await f.update(s => { s.tasks[0].status = 'cancelled'; }); return [machine()];
  } });
  await f.engine.tick(); assert.equal(f.calls.filter(c => c[0] === 'create').length, 0);
});
test('已发出创建请求后取消，仍保存返回 UUID，取消不隐瞒已创建结果', async () => {
  const f = fixture([newTask('b')], { create: async () => {
    await f.update(s => { s.tasks[0].status = 'cancelled'; }); return 'already-created';
  } });
  await f.engine.tick();
  assert.equal(f.read().tasks[0].instanceUuid, 'already-created');
  assert.equal(f.read().tasks[0].status, 'cancelled');
});
test('登录失效不终止任务，退避后自动恢复', async () => {
  let loggedIn = false;
  const f = fixture([existing('a')], { instances: async () => {
    if (!loggedIn) throw new ApiError('请登录', 'AuthorizeFailed');
    return [{ uuid: 'a', status: 'running', start_mode: 'gpu' }];
  } });
  await f.engine.tick(); assert.equal(f.read().tasks[0].status, 'active');
  loggedIn = true; f.advance(10000); await f.restart().tick();
  assert.equal(f.read().tasks[0].status, 'success');
});
test('已创建但初始化失败，仅重试原实例，不再创建第二个', async () => {
  const t = newTask('b'); t.instanceUuid = 'created';
  const f = fixture([t], { instances: async () => [{ uuid: 'created', status: 'create_failed' }] });
  await f.engine.tick();
  assert.equal(f.calls.filter(c => c[0] === 'init').length, 1);
  assert.equal(f.calls.filter(c => c[0] === 'create').length, 0);
});
test('接口每次读取最新会话，不发送其他账号的任务，不持久化 token', async () => {
  let calls = 0;
  const api = new Api(() => ({ token: 'secret', account: 'other', appVersion: '1' }), async () => { calls++; });
  await assert.rejects(api.powerOn('a', 'account'), { code: 'AccountChanged' });
  assert.equal(calls, 0);
  assert.equal(JSON.stringify(fresh()).includes('token'), false);
});
test('实例列表和库存列表按返回分页大小完整翻页', async () => {
  const bodies = [];
  const api = new Api(() => ({ token: 'secret', account: 'account', appVersion: '1' }), async (path, req) => {
    const body = JSON.parse(req.body); bodies.push(body);
    return { ok: true, json: async () => ({ code: 'Success', data: { list: [{ uuid: `p${body.page_index}` }], page_size: 1, result_total: 2 } }) };
  });
  assert.deepEqual((await api.instances('account')).map(r => r.uuid), ['p1', 'p2']);
  assert.deepEqual(bodies.map(b => b.page_index), [1, 2]);
});
test('HTTP 500、解析失败和网络失败标记结果不确定', async () => {
  for (const fetcher of [async () => ({ ok: false, status: 500 }), async () => ({ ok: true, json: async () => { throw Error(); } }),
    async () => { throw Error('network'); }]) {
    const api = new Api(() => ({ token: 'secret', account: 'account', appVersion: '1' }), fetcher);
    await assert.rejects(api.powerOn('a', 'account'), error => error.uncertain === true);
  }
});
test('Server酱兼容 Turbo 和 SC3，拒绝任意 URL 或注入内容', () => {
  assert.equal(serverChanUrl('SCT123abc'), 'https://sctapi.ftqq.com/SCT123abc.send');
  assert.equal(serverChanUrl('sctp123tabc'), 'https://123.push.ft07.com/send/sctp123tabc.send');
  assert.throws(() => serverChanUrl('SCTabc/../../bad'));
});
test('任务配置拒绝空镜像、非法数量和驱动版本', () => {
  assert.doesNotThrow(() => validateNew(config()));
  for (const change of [{ gpuCount: 0 }, { expandGb: -1 }, { image: null }, { driver: { mode: 'minimum', value: 'oops' } }]) {
    assert.throws(() => validateNew({ ...config(), ...change }));
  }
});
test('限流响应解析 Retry-After、接口路径和响应体信息，超时与网络异常分开标识', async () => {
  assert.equal(parseRetryAfter('45', 1000), 45000);
  assert.equal(parseRetryAfter('9999', 1000), 600000);
  assert.equal(parseRetryAfter(new Date(31000).toUTCString(), 1000), 30000);
  assert.equal(isRateLimit('TooManyRequests', ''), true);
  assert.equal(isRateLimit('Error', '操作过于频繁，请稍后再试'), true);
  assert.equal(isRateLimit('GpuUnavailable', '库存不足'), false);
  const limited = new Api(() => ({ token: 't', account: 'a', appVersion: '1' }), async () => ({
    ok: false, status: 429, headers: { get: k => k === 'Retry-After' ? '45' : null },
    text: async () => JSON.stringify({ code: 'RateLimit', msg: '请求过于频繁' })
  }));
  await assert.rejects(limited.powerOn('u1', 'a'), e =>
    e.rateLimited === true && e.uncertain === false && e.retryAfterMs === 45000 &&
    e.code === 'HTTP429/RateLimit' && e.path === '/api/v1/instance/power_on' && e.message.includes('限流'));
  const timeoutApi = new Api(() => ({ token: 't', account: 'a', appVersion: '1' }), async () => {
    const err = new Error('aborted'); err.name = 'AbortError'; throw err;
  });
  await assert.rejects(timeoutApi.powerOn('u1', 'a'), e => e.code === 'Timeout' && e.uncertain === true);
});
test('日志记录动作、限流退避与恢复，高频重复等待按心跳节流避免刷屏', async () => {
  let fail = new ApiError('触发限流 HTTP 429', 'HTTP429', false, { path: '/api/v1/instance', rateLimited: true, retryAfterMs: 45000 });
  const f = fixture([newTask('log-1')], {
    machines: async () => { if (fail) throw fail; return [machine({ gpu_idle_num: 1 })]; }
  });
  await f.engine.tick();
  let t = f.read().tasks[0];
  assert.equal(t.checks, 1); assert.equal(t.errors, 1); assert.equal(t.rateLimitCount, 1);
  assert.equal(t.rateLimitedUntil, 100000 + 45000);
  assert.equal(f.read().logs[0].level, 'limit');
  assert.equal(f.read().logs[0].code, 'HTTP429');
  assert.match(f.read().logs[0].text, /\/api\/v1\/instance/);
  assert.match(f.read().logs[0].text, /45 秒后重试/);
  fail = null;
  f.advance(45000); await f.engine.tick();
  t = f.read().tasks[0];
  assert.equal(t.errors, 0); assert.equal(t.rateLimitedUntil, 0); assert.equal(t.checks, 2);
  assert.match(t.message, /目标库存返回 1 台，符合条件 0 台/);
  assert.ok(f.read().logs.some(l => l.text.includes('恢复正常')));
  const countBefore = f.read().logs.length;
  for (let i = 0; i < 5; i++) { f.advance(5000); await f.engine.tick(); }
  assert.equal(f.read().tasks[0].checks, 7);
  assert.equal(f.read().logs.length, countBefore);
  f.advance(60000); await f.engine.tick();
  assert.equal(f.read().logs.length, countBefore + 1);
  assert.match(f.read().logs[0].text, /已检查 8 次/);
  const cloneRateLimited = fixture([cloneTask()], {
    instances: async () => [sourceRow()],
    machineDetail: async () => ({ gpu_idle_num: 2 }),
    powerOn: async () => { throw new ApiError('触发限流 HTTP 429', 'HTTP429', false, { path: '/api/v1/instance/power_on', rateLimited: true, retryAfterMs: 30000 }); }
  });
  await cloneRateLimited.engine.tick();
  assert.equal(cloneRateLimited.calls.filter(c => c[0] === 'clone').length, 0);
  assert.equal(cloneRateLimited.read().tasks[0].sourceStartIntent, null);
  assert.equal(cloneRateLimited.read().logs[0].level, 'limit');
});
test('原实例开机未见 starting 就退回关机态时不擅自克隆，超 2 分钟提示核对', async () => {
  const f = fixture([cloneTask()], {
    instances: async () => [{ ...sourceRow(), status: 'shutdown_by_starting_error' }],
    machineDetail: async () => ({ gpu_idle_num: 2 }),
    machines: async () => [machine({ max_instance_disk_size: 100 * GB })]
  });
  await f.engine.tick();
  assert.equal(f.calls.filter(c => c[0] === 'powerOn').length, 1);
  f.advance(121000); await f.engine.tick();
  assert.equal(f.calls.filter(c => c[0] === 'clone').length, 0);
  assert.match(f.read().tasks[0].message, /已超 2 分钟/);
});
test('写动作明确拒绝时清除 lastAction 避免误冷却，结果不确定时保留', async () => {
  let failPowerOn = new ApiError('库存不足', 'GpuUnavailable', false);
  const f = fixture([existing('a')], {
    instances: async () => [{ uuid: 'a', status: 'shutdown' }],
    powerOn: async () => { if (failPowerOn) throw failPowerOn; }
  });
  await f.engine.tick();
  assert.equal(f.read().tasks[0].lastAction, null);
  failPowerOn = new ApiError('网络超时', 'Timeout', true);
  f.advance(10000); await f.engine.tick();
  assert.equal(f.read().tasks[0].lastAction?.type, 'on');
});
test('pushLog 截断上限为 200 条，空串扩容视作缺失，分页结构变更携带接口路径', async () => {
  const s = fresh();
  for (let i = 0; i < 205; i++) pushLog(s, 'info', `msg-${i}`, {}, i);
  assert.equal(s.logs.length, 200);
  assert.equal(s.logs[0].text, 'msg-204');
  assert.throws(() => cloneSourceConfig({ ...sourceRow(), expand_data_disk_size: '' }, { ...sourceSnapshot(), expand_data_disk_size: '' },
    [{ data_center: 'west', region_name: '西北', region_sign: 'west', visible: 'all', used_for: 'all' }]));
  const badApi = new Api(() => ({ token: 't', account: 'a', appVersion: '1' }), async () => ({
    ok: true, json: async () => ({ code: 'Success', data: {} })
  }));
  await assert.rejects(badApi.instances('a'), e => e.code === 'SchemaChanged' && e.path === '/api/v1/instance');
});
