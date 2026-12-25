import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { GpuTile } from "../src/client/tiles/GpuTile";
import type { GpuReading, MachineState, SystemSample } from "../src/shared/types";

// The tile reads nothing from the store, so it renders here as it is, without a page.

const RTX: GpuReading = {
  name: "NVIDIA GeForce RTX 3060",
  usage: 37,
  memUsed: 2 * 1024 ** 3,
  memTotal: 12 * 1024 ** 3,
  temp: 48.4,
};

const SAMPLE: SystemSample = {
  t: 1_750_000_600_000,
  cpu: 12,
  cores: [10, 14],
  load: [0.1, 0.2, 0.3],
  memUsed: 4_000_000_000,
  memCache: 1_000_000_000,
  memTotal: 16_000_000_000,
  swapUsed: 0,
  swapTotal: 0,
  netRx: 0,
  netTx: 0,
  diskRead: 0,
  diskWrite: 0,
  temp: null,
  gpus: [RTX],
};

function machine(sample: SystemSample | null, gpu: number[]): MachineState {
  const t = [1_750_000_596_000, 1_750_000_598_000, 1_750_000_600_000];
  return {
    id: "atlas",
    name: "atlas",
    host: null,
    remote: false,
    online: true,
    error: null,
    info: null,
    sample,
    fs: [],
    history: {
      t,
      cpu: [10, 11, 12],
      mem: [25, 25, 25],
      netRx: [0, 0, 0],
      netTx: [0, 0, 0],
      diskRead: [0, 0, 0],
      diskWrite: [0, 0, 0],
      gpu,
    },
    docker: { available: false, error: null },
    containers: [],
  };
}

const render = (sample: SystemSample | null, gpu = [12, 71, 37]) =>
  renderToStaticMarkup(
    <GpuTile
      spec={{ type: "gpu", col: 3, row: 1, w: 2, h: 3 }}
      machine={machine(sample, gpu)}
      from={1_750_000_000_000}
      to={1_750_000_600_000}
      range={600_000}
      order={1}
    />,
  );

describe("the GPU tile", () => {
  test("with one GPU shows its name, memory, temperature and peak, and no bars", () => {
    const html = render(SAMPLE);
    expect(html).toContain('aria-label="GPU"');
    expect(html).toContain("skin skin-amethyst");
    expect(html).toContain(">GPU</h2>");
    expect(html).toContain("<div>NVIDIA GeForce RTX 3060</div>");
    expect(html).toContain("<div>2 GB of 12 GB</div>");
    expect(html).toContain("<div>48 °C · peak 71%</div>");
    expect(html).toContain('aria-label="GPU over the last 10 minutes: now 37%, low 12%, high 71%"');
    expect(html).not.toContain("Load per core");
    expect(html).not.toContain("No GPU found");
  });

  test("with two, has a bar each and follows the busier", () => {
    const AMD: GpuReading = { name: "AMD", usage: 80, memUsed: null, memTotal: null, temp: null };
    const html = render({ ...SAMPLE, gpus: [RTX, AMD] }, [12, 71, 80]);
    // The bars are CoreBars', worded for cores.
    expect(html).toContain('aria-label="Load per core, 2 cores, busiest at 80%"');
    expect(html.match(/data-tip="Core \d · \d+%"/g)).toEqual([
      'data-tip="Core 0 · 37%"',
      'data-tip="Core 1 · 80%"',
    ]);
    // What the busier one does not say is left out, not guessed.
    expect(html).toContain("<div>AMD</div>");
    expect(html).not.toContain("RTX 3060");
    expect(html).not.toContain(" of ");
    expect(html).not.toContain("°C");
    expect(html).toContain("<div>peak 80%</div>");
    expect(html).toContain("now 80%, low 12%, high 80%");
  });

  test("on a machine without one says so, with no figure", () => {
    const html = render({ ...SAMPLE, gpus: [] });
    expect(html).toContain("<div>No GPU found</div>");
    expect(html).toContain('<div class="figure">–</div>');
    expect(html).not.toContain("Load per core");
    expect(html).toContain("now 0%, low 12%, high 71%");
  });

  test("before the machine is read, shows no figure and says nothing yet", () => {
    const html = render(null);
    expect(html).toContain('<div class="figure">–</div>');
    expect(html).not.toContain("No GPU found");
  });
});
