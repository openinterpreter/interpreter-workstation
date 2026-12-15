import { Wllama, type WllamaLogger } from '@wllama/wllama';
import { WLLAMA_EMSCRIPTEN_CODE } from '@wllama/wllama/src/workers-code/generated.ts';

// The adapter returned on the page need not be the one selected by ggml.
// Guard the dedicated inference worker's *own* request and observe its device.
// Fixed source only; no project data or adapter details cross this channel.
export const gpuWorkerGuard = String.raw`
(() => {
  const report = state => self.postMessage({ verb: 'console.debug', args: [{ inferenceDevice: state }] });
  const failed = () => report('lost');
  try {
    const gpu = navigator.gpu;
    const request = gpu.requestAdapter.bind(gpu);
    Object.defineProperty(gpu, 'requestAdapter', { value: async options => {
      try {
        const adapter = await request(options);
        const info = adapter?.info;
        const identity = [info?.vendor, info?.architecture, info?.device, info?.description].join(' ');
        if ((info?.isFallbackAdapter ?? adapter?.isFallbackAdapter) !== false ||
            adapter.isFallbackAdapter === true ||
            !/^(amd|nvidia|intel|apple|qualcomm|arm|samsung|imagination|mediatek)$/i.test(info?.vendor) ||
            /swiftshader|llvmpipe|lavapipe|software|warp|basic render|\bcpu\b/i.test(identity)) {
          failed();
          return null;
        }
        const acquire = adapter.requestDevice.bind(adapter);
        Object.defineProperty(adapter, 'requestDevice', { value: async descriptor => {
          try {
            const device = await acquire(descriptor);
            device.lost.then(failed, failed);
            device.addEventListener('uncapturederror', failed);
            report('hardware');
            return device;
          } catch (error) { failed(); throw error; }
        } });
        return adapter;
      } catch (error) { failed(); throw error; }
    } });
  } catch (error) { failed(); throw error; }
})();
`;

export function localResources(resources: ReturnType<Wllama['getWorkerResources']>, gpu: boolean) {
  // The library's automatic compatibility bundle is hosted on a third-party CDN.
  if (resources.compat) throw new Error('Local browser WASM unavailable in compatibility mode');
  return gpu ? { ...resources, jsPath: { code: gpuWorkerGuard + WLLAMA_EMSCRIPTEN_CODE } } : resources;
}

export class LocalWllama extends Wllama {
  private retired = false;

  constructor(wasmUrl: string, logger: WllamaLogger, private readonly gpu: boolean) {
    super({ default: wasmUrl }, { logger });
  }

  override getWorkerResources() {
    // loadModel awaits feature detection before constructing its worker.
    if (this.retired) throw new Error('Browser model worker stopped');
    return localResources(super.getWorkerResources(), this.gpu);
  }

  override exit() {
    this.retired = true;
    return super.exit();
  }
}

// wllama 3.13.0 forwards native INFO via debug. A device alone does not
// establish that even one layer was offloaded. Never forward native logs.
export function observeGpu(fail: () => void) {
  let hardware = false;
  let layers: { offloadedLayers: number; totalLayers: number } | undefined;
  const observe = (value: unknown) => {
    if (value && typeof value === 'object' && 'inferenceDevice' in value) {
      if (value.inferenceDevice === 'hardware') hardware = true;
      else fail();
    }
    if (typeof value !== 'string') return;
    if (/ggml_webgpu: Device (?:lost|error!)/i.test(value)) return fail();
    const found = /^(?:llama_model_load_tensors|load_tensors): offloaded (\d+)\/(\d+) layers to GPU$/.exec(value.trim());
    if (!found) return;
    const offloadedLayers = Number(found[1]);
    const totalLayers = Number(found[2]);
    if (!hardware || layers || !Number.isSafeInteger(totalLayers) ||
        offloadedLayers < 1 || offloadedLayers > totalLayers) return fail();
    layers = { offloadedLayers, totalLayers };
  };
  const logger: WllamaLogger = { debug: observe, log: observe, warn: observe,
    error: value => typeof value === 'string' ? observe(value) : fail() };
  return { logger, proof: () => layers };
}
