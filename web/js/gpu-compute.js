/**
 * TurnixVeloxField WebGPU Compute Engine — Threshold-Gated GPU Sorting
 *
 * Uses WebGPU shared-memory bitonic sort for large single-column numeric/date
 * sorts (>= GPU_SORT_ROW_THRESHOLD rows). Below threshold, CPU multicore workers
 * are faster because there is zero PCIe upload/readback overhead.
 *
 * Automatically returns null when WebGPU is unavailable, limits are exceeded,
 * or a compute error occurs, so callers fall back seamlessly to CPU workers.
 */

export const GPU_SORT_ROW_THRESHOLD = 100_000;

const ENTRY_U32S = 4; // [keyHi, keyLo, rowId, flags]
const ENTRY_BYTES = ENTRY_U32S * 4; // 16 bytes
const LOCAL_WG_SIZE = 256; // 2 elements per thread -> 512 elements per workgroup
const LOCAL_BLOCK_SIZE = LOCAL_WG_SIZE * 2; // 512

const WGSL_LOCAL_BITONIC = /* wgsl */ `
struct Entry {
  keyHi: u32,
  keyLo: u32,
  rowId: u32,
  flags: u32, // 0 = valid key, 1 = non-numeric text, 2 = blank/empty, 3 = power-of-2 padding
};

struct Params {
  k: u32,
  j: u32,
  asc: u32,
  count: u32,
};

@group(0) @binding(0) var<storage, read_write> data: array<Entry>;
@group(0) @binding(1) var<uniform> params: Params;

var<workgroup> sdata: array<Entry, 512>;

fn shouldSwap(a: Entry, b: Entry, asc: u32) -> bool {
  if (a.flags != b.flags) {
    return a.flags > b.flags;
  }
  if (a.flags == 0u || a.flags == 1u) {
    if (a.keyHi != b.keyHi) {
      return select((a.keyHi < b.keyHi), (a.keyHi > b.keyHi), asc == 1u);
    }
    if (a.keyLo != b.keyLo) {
      return select((a.keyLo < b.keyLo), (a.keyLo > b.keyLo), asc == 1u);
    }
  }
  // Stable tie-break on rowId ascending for valid & blank entries.
  return a.rowId > b.rowId;
}

@compute @workgroup_size(256)
fn main(
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>
) {
  let tid = lid.x;
  let base = wid.x * 512u;
  sdata[tid] = data[base + tid];
  sdata[tid + 256u] = data[base + tid + 256u];
  workgroupBarrier();

  // Sort each 512-element block into alternating ascending/descending bitonic runs
  // so subsequent global merge stages k = 1024..pow2 are valid bitonic merges!
  let globalAscending = ((wid.x & 1u) == 0u);

  var k: u32 = 2u;
  loop {
    if (k > 512u) { break; }
    var j: u32 = k >> 1u;
    loop {
      if (j == 0u) { break; }
      let lowMask = j - 1u;
      let i0 = ((tid & ~lowMask) << 1u) | (tid & lowMask);
      let i1 = i0 | j;
      let localAsc = ((i0 & k) == 0u);
      // Flip desired direction for odd workgroups so adjacent 512-blocks form a bitonic sequence.
      let wantFirstSmaller = (localAsc == globalAscending);
      let a = sdata[i0];
      let b = sdata[i1];
      let swapNeeded = select(shouldSwap(b, a, params.asc), shouldSwap(a, b, params.asc), wantFirstSmaller);
      if (swapNeeded) {
        sdata[i0] = b;
        sdata[i1] = a;
      }
      workgroupBarrier();
      j = j >> 1u;
    }
    k = k << 1u;
  }

  data[base + tid] = sdata[tid];
  data[base + tid + 256u] = sdata[tid + 256u];
}
`;

const WGSL_GLOBAL_STEP = /* wgsl */ `
struct Entry {
  keyHi: u32,
  keyLo: u32,
  rowId: u32,
  flags: u32,
};

struct Params {
  k: u32,
  j: u32,
  asc: u32,
  count: u32,
};

@group(0) @binding(0) var<storage, read_write> data: array<Entry>;
@group(0) @binding(1) var<uniform> params: Params;

fn shouldSwap(a: Entry, b: Entry, asc: u32) -> bool {
  if (a.flags != b.flags) {
    return a.flags > b.flags;
  }
  if (a.flags == 0u || a.flags == 1u) {
    if (a.keyHi != b.keyHi) {
      return select((a.keyHi < b.keyHi), (a.keyHi > b.keyHi), asc == 1u);
    }
    if (a.keyLo != b.keyLo) {
      return select((a.keyLo < b.keyLo), (a.keyLo > b.keyLo), asc == 1u);
    }
  }
  return a.rowId > b.rowId;
}

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let tid = gid.x;
  let pairCount = params.count >> 1u;
  if (tid >= pairCount) {
    return;
  }
  let j = params.j;
  let k = params.k;
  let lowMask = j - 1u;
  let i0 = ((tid & ~lowMask) << 1u) | (tid & lowMask);
  let i1 = i0 | j;
  let wantFirstSmaller = ((i0 & k) == 0u);

  let a = data[i0];
  let b = data[i1];
  let swapNeeded = select(shouldSwap(b, a, params.asc), shouldSwap(a, b, params.asc), wantFirstSmaller);
  if (swapNeeded) {
    data[i0] = b;
    data[i1] = a;
  }
}
`;

function nextPow2(n) {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

export class GpuComputeEngine {
  constructor() {
    this._device = null;
    this._localPipeline = null;
    this._globalPipeline = null;
    this._initPromise = null;
    this._unavailable = false;
    this._adapterLabel = '';
  }

  async _ensureInit() {
    if (this._device) return true;
    if (this._unavailable) return false;
    if (this._initPromise) return this._initPromise;

    this._initPromise = (async () => {
      try {
        if (typeof navigator === 'undefined' || !navigator.gpu || typeof navigator.gpu.requestAdapter !== 'function') {
          this._unavailable = true;
          return false;
        }
        let adapter = null;
        try {
          adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        } catch {
          adapter = null;
        }
        if (!adapter) {
          adapter = await navigator.gpu.requestAdapter();
        }
        if (!adapter) {
          this._unavailable = true;
          return false;
        }
        const reqLimits = {};
        if (adapter.limits) {
          const wantBind = Math.min(adapter.limits.maxStorageBufferBindingSize || 134217728, 512 * 1024 * 1024);
          const wantBuf = Math.min(adapter.limits.maxBufferSize || 268435456, 512 * 1024 * 1024);
          if (wantBind > 134217728) reqLimits.maxStorageBufferBindingSize = wantBind;
          if (wantBuf > 268435456) reqLimits.maxBufferSize = wantBuf;
        }
        const device = await adapter.requestDevice(
          Object.keys(reqLimits).length > 0 ? { requiredLimits: reqLimits } : undefined
        );
        if (!device) {
          this._unavailable = true;
          return false;
        }

        const hasErrScope = typeof device.pushErrorScope === 'function' && typeof device.popErrorScope === 'function';
        if (hasErrScope) {
          device.pushErrorScope('validation');
        }
        let localMod = null;
        let globalMod = null;
        let valErr = null;
        let initFailed = false;
        try {
          localMod = device.createShaderModule({ code: WGSL_LOCAL_BITONIC });
          globalMod = device.createShaderModule({ code: WGSL_GLOBAL_STEP });

          const bgl = device.createBindGroupLayout({
            entries: [
              { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
              { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true } },
            ],
          });
          const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });

          this._localPipeline = device.createComputePipeline({
            layout,
            compute: { module: localMod, entryPoint: 'main' },
          });
          this._globalPipeline = device.createComputePipeline({
            layout,
            compute: { module: globalMod, entryPoint: 'main' },
          });
          this._bindGroupLayout = bgl;
        } catch {
          initFailed = true;
        } finally {
          if (hasErrScope) {
            try { valErr = await device.popErrorScope(); } catch { valErr = new Error('validation scope failed'); }
          }
        }
        let compileFailed = false;
        for (const mod of [localMod, globalMod]) {
          if (mod && typeof mod.getCompilationInfo === 'function') {
            try {
              const info = await mod.getCompilationInfo();
              if (info && Array.isArray(info.messages) && info.messages.some((m) => m.type === 'error')) {
                compileFailed = true;
              }
            } catch {
              compileFailed = true;
            }
          }
        }
        if (initFailed || valErr || compileFailed || !this._localPipeline || !this._globalPipeline) {
          try { device.destroy(); } catch { /* noop */ }
          this._localPipeline = null;
          this._globalPipeline = null;
          this._bindGroupLayout = null;
          this._device = null;
          this._unavailable = true;
          return false;
        }
        this._device = device;

        this._adapterLabel = 'WebGPU';

        device.lost.then(() => {
          if (this._device === device) {
            this._device = null;
            this._localPipeline = null;
            this._globalPipeline = null;
            this._bindGroupLayout = null;
            this._initPromise = null;
          }
        }).catch(() => {});

        return true;
      } catch {
        this._unavailable = true;
        return false;
      }
    })();

    return this._initPromise;
  }

  async isAvailable() {
    return this._ensureInit();
  }

  destroy() {
    try { this._device?.destroy(); } catch { /* noop */ }
    this._device = null;
    this._localPipeline = null;
    this._globalPipeline = null;
    this._bindGroupLayout = null;
    this._initPromise = null;
  }

  /**
   * Sort an array of [keyHi, keyLo, rowId, flags] entries on the GPU using
   * shared-memory bitonic sort.
   *
   * @param {Uint32Array} entriesU32
   * @param {number} count
   * @param {'asc'|'desc'} dir
   * @returns {Promise<null | { rowIds: Uint32Array, gpuMs: number, adapter: string }>}
   */
  async sortKeyValuePairs(entriesU32, count, dir = 'asc') {
    if (!(await this._ensureInit()) || !this._device) return null;
    if (count <= 0) return { rowIds: new Uint32Array(0), gpuMs: 0, adapter: this._adapterLabel };

    const device = this._device;
    const pow2 = Math.max(LOCAL_BLOCK_SIZE, nextPow2(count));
    const byteSize = pow2 * ENTRY_BYTES;
    const workgroups = (pow2 / 2) / LOCAL_WG_SIZE;

    const maxBind = device.limits?.maxStorageBufferBindingSize || 134217728;
    const maxBuf = device.limits?.maxBufferSize || 268435456;
    const maxWg = device.limits?.maxComputeWorkgroupsPerDimension || 65535;
    const align = Math.max(256, device.limits?.minUniformBufferOffsetAlignment || 256);
    if (byteSize > maxBind || byteSize > maxBuf || workgroups > maxWg) {
      return null;
    }

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const ascFlag = dir === 'desc' ? 0 : 1;

    // Pad entries up to pow2 with flags=3 (0=valid, 1=text, 2=blank, 3=pow2 padding).
    const padded = new Uint32Array(pow2 * ENTRY_U32S);
    padded.set(entriesU32.subarray(0, count * ENTRY_U32S), 0);
    for (let i = count; i < pow2; i++) {
      const b = i * ENTRY_U32S;
      padded[b + 2] = i;
      padded[b + 3] = 3;
    }

    // Precompute all stage (k, j) pairs into a single dynamic-offset uniform buffer.
    const stages = [[512, 256]];
    for (let k = LOCAL_BLOCK_SIZE * 2; k <= pow2; k *= 2) {
      for (let j = k >> 1; j >= 1; j = j >> 1) {
        stages.push([k, j]);
      }
    }
    const strideU32 = align >> 2;
    const paramData = new Uint32Array(stages.length * strideU32);
    for (let s = 0; s < stages.length; s++) {
      const base = s * strideU32;
      paramData[base] = stages[s][0];
      paramData[base + 1] = stages[s][1];
      paramData[base + 2] = ascFlag;
      paramData[base + 3] = pow2;
    }

    let dataBuf = null;
    let readBuf = null;
    let paramBuf = null;

    const hasErrScope = typeof device.pushErrorScope === 'function' && typeof device.popErrorScope === 'function';
    let errScopeOpen = false;
    try {
      if (hasErrScope) {
        device.pushErrorScope('validation');
        errScopeOpen = true;
      }
      dataBuf = device.createBuffer({
        size: byteSize,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(dataBuf, 0, padded);

      readBuf = device.createBuffer({
        size: count * ENTRY_BYTES,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });

      paramBuf = device.createBuffer({
        size: paramData.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(paramBuf, 0, paramData);

      const bindGroup = device.createBindGroup({
        layout: this._bindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: dataBuf } },
          { binding: 1, resource: { buffer: paramBuf, size: 16 } },
        ],
      });

      const encoder = device.createCommandEncoder();

      // Phase 1: sort all 512-element blocks in shared memory.
      {
        const pass = encoder.beginComputePass();
        pass.setPipeline(this._localPipeline);
        pass.setBindGroup(0, bindGroup, [0]);
        pass.dispatchWorkgroups(workgroups);
        pass.end();
      }

      // Phase 2: global bitonic merge stages for k = 1024 .. pow2.
      for (let s = 1; s < stages.length; s++) {
        const pass = encoder.beginComputePass();
        pass.setPipeline(this._globalPipeline);
        pass.setBindGroup(0, bindGroup, [s * align]);
        pass.dispatchWorkgroups(workgroups);
        pass.end();
      }

      encoder.copyBufferToBuffer(dataBuf, 0, readBuf, 0, count * ENTRY_BYTES);
      device.queue.submit([encoder.finish()]);

      let valErrPromise = null;
      if (errScopeOpen) {
        errScopeOpen = false;
        valErrPromise = device.popErrorScope().catch((e) => e || new Error('validation scope failed'));
      }

      await readBuf.mapAsync(GPUMapMode.READ);
      if (valErrPromise) {
        const valErr = await valErrPromise;
        if (valErr) {
          try { readBuf.unmap(); } catch { /* noop */ }
          return null;
        }
      }
      const mapped = new Uint32Array(readBuf.getMappedRange());
      const rowIds = new Uint32Array(count);
      for (let i = 0; i < count; i++) {
        rowIds[i] = mapped[i * ENTRY_U32S + 2];
      }
      readBuf.unmap();

      const gpuMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
      return { rowIds, gpuMs, adapter: this._adapterLabel };
    } catch {
      return null;
    } finally {
      if (errScopeOpen) {
        try { device.popErrorScope().catch(() => {}); } catch { /* noop */ }
      }
      try { dataBuf?.destroy(); } catch { /* noop */ }
      try { readBuf?.destroy(); } catch { /* noop */ }
      try { paramBuf?.destroy(); } catch { /* noop */ }
    }
  }
}
