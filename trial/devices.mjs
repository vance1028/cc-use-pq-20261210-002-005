import { array, check, decimal, integer, key, shape } from '../contracts.mjs';

const maxWindow = (1n << 64n) - 1n;
const i32Min = -0x80000000;
const i32Max = 0x7fffffff;

export function defaultDevices() {
  return [{
    device: 1,
    name: 'default-sensor',
    minMm: i32Min,
    maxMm: i32Max,
    unitMm: 1,
    calibration: [{ fromNs: '0', toNs: maxWindow.toString() }]
  }];
}

function parseWindow(input, path) {
  shape(input, ['fromNs', 'toNs'], path);
  const fromNs = decimal(input.fromNs, `${path} 起点`, maxWindow);
  const toNs = decimal(input.toNs, `${path} 终点`, maxWindow);
  check(fromNs < toNs, 'schema', `${path} 的标定起点须早于终点`);
  return Object.freeze({ fromNs: fromNs.toString(), toNs: toNs.toString() });
}

function parseDevice(input) {
  shape(input, ['device', 'name', 'minMm', 'maxMm', 'unitMm', 'calibration'], '设备登记');
  const device = integer(input.device, 1, 255, '设备编号');
  const name = key(input.name, '设备名称');
  const minMm = integer(input.minMm, i32Min, i32Max, '设备有效量程下限');
  const maxMm = integer(input.maxMm, i32Min, i32Max, '设备有效量程上限');
  check(minMm < maxMm, 'schema', `设备 ${device} 的量程下限须低于上限`);
  const unitMm = integer(input.unitMm, 1, 1_000_000, '设备单位精度');
  const calibration = array(input.calibration, 1, 16, `设备 ${device} 的标定窗口`)
    .map((window, windowIndex) => parseWindow(window, `设备 ${device} 标定窗口 ${windowIndex + 1}`));
  calibration.sort((a, b) => BigInt(a.fromNs) < BigInt(b.fromNs) ? -1 : 1);
  for (let windowIndex = 1; windowIndex < calibration.length; windowIndex += 1) {
    check(BigInt(calibration[windowIndex].fromNs) >= BigInt(calibration[windowIndex - 1].toNs),
      'schema', `设备 ${device} 的标定窗口相互重叠`);
  }
  return Object.freeze({ device, name, minMm, maxMm, unitMm, calibration });
}

export function parseDevices(input) {
  if (input === undefined) return defaultDevices();
  const devices = array(input, 1, 255, '设备登记').map(parseDevice);
  const ids = devices.map(item => item.device);
  check(new Set(ids).size === ids.length, 'schema', '设备编号不得重复');
  devices.sort((a, b) => a.device - b.device);
  return devices;
}

function coveringWindow(device, atNs) {
  const moment = BigInt(atNs);
  return device.calibration.find(window =>
    BigInt(window.fromNs) <= moment && moment < BigInt(window.toNs)) ?? null;
}

export function deviceRegistry(devices) {
  const byId = new Map(devices.map(device => [device.device, device]));
  return {
    devices,
    byId,
    describe(deviceId) {
      const device = byId.get(deviceId);
      if (!device) return null;
      return {
        device: device.device,
        name: device.name,
        rangeMm: [device.minMm, device.maxMm],
        unitMm: device.unitMm
      };
    },
    // 逐条水位样本给出可信判定：读数越界（饱和）、标定窗口未覆盖、
    // 设备未登记或时点无法校时，都不能作为有效量程内的物理水位。
    trust(row) {
      const atNs = row.atNs ?? row.ns;
      const timed = atNs !== null && atNs !== undefined;
      const reasons = [];
      if (!timed) reasons.push('untimed');
      const device = byId.get(row.device);
      if (!device) {
        return { trusted: false, reasons: [...new Set(['device-unknown', ...reasons])], device: null, calibration: null };
      }
      if (row.argument < device.minMm || row.argument > device.maxMm) {
        reasons.push('saturated');
      }
      let calibration = null;
      if (timed) {
        calibration = coveringWindow(device, atNs);
        if (!calibration) reasons.push('calibration-gap');
      }
      return {
        trusted: reasons.length === 0,
        reasons: [...new Set(reasons)],
        device: this.describe(device.device),
        calibration
      };
    }
  };
}
