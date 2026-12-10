import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { BenchImage } from '../capture/elf-image.mjs';
import { encodeCapture } from '../capture/frames.mjs';

export const plan = {
  version: 1,
  campaign: 'indoor-canal',
  tickHz: 1000,
  maxDriftPpm: 250,
  maxAnchorSpanNs: '90000000',
  maxPhaseDeltaNs: '2000000',
  maxLevelDeltaMm: 5,
  cycles: [
    { lane: 1, cycle: 1, setpointMm: 180, direction: 'rise' },
    { lane: 2, cycle: 1, setpointMm: 120, direction: 'fall' }
  ],
  feedback: { drive: ['ls_drive'], settle: ['ls_settle'], finish: ['ls_finish', 'ls_cancel'] },
  envelope: {
    driveNs: '7000000',
    settleNs: '21000000',
    finishNs: '27000000',
    sampleGapNs: '12000000',
    settleErrorMm: 5
  }
};

// 换接计划：旧设备 1 满量程 200mm 且标定只覆盖周期前半段；
// 新设备 2 量程更宽、单位精度 5mm，标定覆盖接通后的窗口。
// 二线不换接，全部由设备 1 报告，沿用原口径。
export const handoverPlan = {
  ...plan,
  campaign: 'indoor-canal-handover',
  devices: [
    {
      device: 1,
      name: 'legacy-full-scale-200',
      minMm: 0,
      maxMm: 199,
      unitMm: 1,
      calibration: [
        { fromNs: '1000000000', toNs: '1030000000' },
        { fromNs: '1035000000', toNs: '1075000000' }
      ]
    },
    {
      device: 2,
      name: 'replacement-wide-range',
      minMm: 0,
      maxMm: 500,
      unitMm: 5,
      calibration: [{ fromNs: '1010000000', toNs: '1075000000' }]
    }
  ]
};

const bench = fileURLToPath(new URL('./bench.c', import.meta.url));
const entry = fileURLToPath(new URL('../bin/lockscope.mjs', import.meta.url));

export function checked(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} (exit ${result.status}): ${result.stderr}`);
  }
  return result.stdout;
}

export function compile(directory, shift) {
  const file = join(directory, `bench-${shift}.elf`);
  checked('clang', ['-Wall', '-Wextra', '-Werror', '-g', '-O1', '-fPIE', '-pie',
    '-Wl,--build-id=sha1', `-DBENCH_SHIFT=${shift}`, '-o', file, bench, '-ldl']);
  const bytes = readFileSync(file);
  const image = new BenchImage(bytes);
  const listing = checked('readelf', ['-n', file]);
  if (!listing.includes('Build ID: ' + image.buildId)) throw new Error('readelf build ID mismatch');
  return { file, bytes, image };
}

export function sample(build, mode = 'normal') {
  const observed = checked(build.file, [mode]);
  const version = mode === 'handover' ? 2 : 1;
  const records = observed.trimEnd().split('\n').map(line => {
    const columns = line.split(' ');
    const [src, type, lane, cycle, tick, pc, argument, reference, device] = columns;
    return {
      source: src === '1' ? 'sensor' : 'firmware', type, lane: Number(lane),
      cycle: Number(cycle), tick: BigInt(tick), pc: BigInt(pc),
      argument: Number(argument), reference: BigInt(reference),
      device: device === undefined ? 1 : Number(device)
    };
  });
  return {
    version, observed, records,
    packet: encodeCapture(build.image.buildId, plan.tickHz, records, version)
  };
}

export function populate(directory, buildA, buildB, mode = 'normal') {
  const files = [join(directory, 'plan.json'), join(directory, 'base.ltx'), join(directory, 'candidate.ltx')];
  writeFileSync(files[0], JSON.stringify(plan));
  writeFileSync(files[1], sample(buildA).packet);
  writeFileSync(files[2], sample(buildB, mode).packet);
  const [config, a, b] = files;
  return [config, a, buildA.file, b, buildB.file];
}

export function cli(...args) {
  return JSON.parse(checked(process.execPath, [entry, ...args], { maxBuffer: 8 * 1024 * 1024 }));
}
