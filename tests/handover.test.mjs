import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeCapture, encodeCapture } from '../capture/frames.mjs';
import { comparePair, explain } from '../vault/paired-trial.mjs';
import { reviewWindow } from '../trial/window.mjs';
import { compile, handoverPlan, plan, sample } from '../fixtures/bench-fixture.mjs';

let dir;
let stable;
let handover;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'trial-handover-'));
  stable = compile(dir, 0);
  handover = sample(stable, 'handover');
});

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function pair(capture, options = handoverPlan, image = stable) {
  return comparePair(options, capture, image.bytes, capture, image.bytes);
}

function reencode(records, version = 2) {
  return encodeCapture(stable.image.buildId, plan.tickHz, records, version);
}

test('第二版采集在周期字段高位携带设备编号，第一版保持单一默认设备', () => {
  const v2 = decodeCapture(handover.packet);
  assert.equal(v2.version, 2);
  const laneOne = v2.records.filter(row => row.lane === 1 && row.type === 'level');
  assert.deepEqual(laneOne.map(row => [row.device, row.argument]),
    [[1, 150], [1, 200], [1, 200], [2, 172], [2, 180]]);
  assert.equal(v2.records.filter(row => row.source === 'firmware').every(row => row.device === 0), true);
  const v1 = decodeCapture(sample(stable).packet);
  assert.equal(v1.version, 1);
  assert.equal(v1.records.filter(row => row.source === 'sensor').every(row => row.device === 1), true);
  assert.equal(v1.records.filter(row => row.source === 'firmware').every(row => row.device === 0), true);
  assert.equal(encodeCapture(stable.image.buildId, 1000, handover.records, 2).equals(handover.packet), true);
});

test('换接周期的满量程读数不能证明稳定水位，整体结论为暂不能确认', () => {
  const report = pair(handover.packet);
  assert.equal(report.decision.verdict, 'inconclusive');
  const laneOne = report.decision.cycles.find(row => row.lane === 1);
  const sampleStage = laneOne.comparison.find(row => row.stage === 'level-at-settle');
  assert.equal(sampleStage.state, 'untrusted');
  assert.equal(sampleStage.handover, true);
  assert.deepEqual(sampleStage.baselineEvidence.reasons, ['saturated']);
  assert.equal(laneOne.verdict, 'inconclusive');
  assert.equal(laneOne.firstDifference, null);
  // 阶段反馈本身没有异常，仍照常给出可比较的阶段时差。
  assert.deepEqual(laneOne.comparison.map(row => row.stage),
    ['drive', 'settle', 'level-at-settle', 'finish']);
  assert.equal(laneOne.comparison.every(row => row.stage === 'level-at-settle' || row.state === 'matched'), true);
});

test('没有换接的二线按原口径给出等价且在验收范围内的结论', () => {
  const report = pair(handover.packet);
  const laneTwo = report.decision.cycles.find(row => row.lane === 2);
  assert.equal(laneTwo.verdict, 'equivalent');
  const sampleStage = laneTwo.comparison.find(row => row.stage === 'level-at-settle');
  assert.equal(sampleStage.state, 'matched');
  assert.equal(sampleStage.handover, false);
  assert.equal(report.envelope.baseline.cycles.find(row => row.lane === 2).status, 'within-envelope');
  assert.deepEqual(report.lanes.find(row => row.lane === 2).handovers, []);
});

test('绝对验收不采信落在旧设备失效范围的稳定样本，独立复验同样不通过', () => {
  const report = pair(handover.packet);
  const envelope = report.envelope.baseline.cycles.find(row => row.lane === 1);
  assert.equal(envelope.status, 'insufficient-evidence');
  const settle = envelope.checks.settle;
  assert.equal(settle.trusted, false);
  assert.equal(settle.within, null);
  assert.deepEqual(settle.trustReasons, ['saturated']);
  assert.equal(settle.evidence.device, 1);
  assert.equal(report.envelope.baseline.status, 'insufficient-evidence');
  const lane = report.lanes.find(row => row.lane === 1);
  assert.equal(lane.stages['level-at-settle'].untrusted, 1);
  assert.equal(lane.unresolved[0].untrustedLevels[0].reasons[0], 'saturated');
});

test('两台设备在各自有效量程和标定内报告同一物理水位时仍可比较', () => {
  const records = structuredClone(handover.records);
  for (const row of records) {
    if (row.type === 'level' && row.argument === 200) {
      row.device = 2;
      row.argument = 180;
    }
  }
  const report = pair(reencode(records));
  const laneOne = report.decision.cycles.find(row => row.lane === 1);
  const sampleStage = laneOne.comparison.find(row => row.stage === 'level-at-settle');
  assert.equal(sampleStage.state, 'matched');
  assert.equal(laneOne.verdict, 'equivalent');
  assert.equal(report.envelope.baseline.cycles.find(row => row.lane === 1).status, 'within-envelope');
});

test('单位精度变化在可信跨设备比较中明确标出，不静默套用同一口径', () => {
  // 两侧稳定样本都可信但来自不同设备：基准侧为设备 1（1mm），候选侧为设备 2（5mm）。
  const baselineRecords = structuredClone(handover.records);
  const candidateRecords = structuredClone(handover.records);
  for (const row of baselineRecords) {
    if (row.type === 'level' && row.argument === 200) row.argument = 180;
  }
  for (const row of candidateRecords) {
    if (row.type === 'level' && row.argument === 200) {
      row.device = 2;
      row.argument = 180;
    }
  }
  const report = comparePair(handoverPlan,
    reencode(baselineRecords), stable.bytes, reencode(candidateRecords), stable.bytes);
  const stage = report.decision.cycles[0].comparison.find(row => row.stage === 'level-at-settle');
  assert.equal(stage.state, 'matched');
  assert.equal(stage.precisionChanged, true);
  assert.equal(stage.baselineEvidence.deviceInfo.unitMm, 1);
  assert.equal(stage.candidateEvidence.deviceInfo.unitMm, 5);
  // 同设备同精度时该标记为 false 而不是 null。
  const symmetric = pair(reencode(candidateRecords));
  const sameStage = symmetric.decision.cycles[0].comparison.find(row => row.stage === 'level-at-settle');
  assert.equal(sameStage.precisionChanged, false);
});

test('标定只覆盖部分采样时，窗口外读数标注标定缺口且不能用于结论', () => {
  const partial = structuredClone(handoverPlan);
  partial.devices[1].calibration = [{ fromNs: '1022000000', toNs: '1075000000' }];
  const report = pair(handover.packet, partial);
  const levels = report.baseline.cycles[0].observations.filter(row => row.type === 'level');
  const newDevice = levels.filter(row => row.device === 2);
  assert.deepEqual(newDevice.map(row => row.levelTrust.reasons),
    [['calibration-gap'], []]);
  const laneOne = report.decision.cycles.find(row => row.lane === 1);
  assert.equal(laneOne.verdict, 'inconclusive');
});

test('未登记设备的读数无法证明来源，按设备未知搁置而非当作同口径数据', () => {
  const records = structuredClone(handover.records);
  for (const row of records) {
    if (row.device === 2) row.device = 9;
  }
  const report = pair(reencode(records));
  const levels = report.baseline.cycles[0].observations.filter(row => row.type === 'level');
  assert.deepEqual(levels.filter(row => row.device === 9).map(row => row.levelTrust.reasons),
    [['device-unknown'], ['device-unknown']]);
  const laneOne = report.decision.cycles.find(row => row.lane === 1);
  assert.equal(laneOne.verdict, 'inconclusive');
  const stage = laneOne.comparison.find(row => row.stage === 'level-at-settle');
  assert.equal(stage.state, 'untrusted');
});

test('复核人可从原序号追到设备、量程、标定依据和单位精度', () => {
  const report = pair(handover.packet);
  const saturatedSeq = report.baseline.cycles[0].levelEvidence.chosen.seq;
  const found = explain(report, 'baseline', saturatedSeq);
  assert.equal(found.record.type, 'level');
  assert.equal(found.record.device, 1);
  assert.deepEqual(found.record.levelTrust.device.rangeMm, [0, 199]);
  assert.equal(found.record.levelTrust.device.unitMm, 1);
  assert.ok(found.record.levelTrust.calibration);
  assert.equal(found.levelBasis.latestTrusted.device, 1);
  assert.equal(found.levelBasis.latestTrusted.trust.trusted, true);
  const window = reviewWindow(report, 1, 1, 0n, 25000000n, 2000000n);
  const levelRows = window.chronology.filter(row => row.type === 'level');
  assert.ok(levelRows.every(row => row.levelTrust.device && 'unitMm' in row.levelTrust.device));
  const switched = levelRows.find(row => row.device === 2);
  assert.equal(switched.levelTrust.trusted, true);
});

test('换接事件按实际报告设备识别，稳定前真实数据与全周期换接分别留痕', () => {
  const report = pair(handover.packet);
  const evidence = report.baseline.cycles[0].levelEvidence;
  assert.equal(evidence.handoversBeforeSettle.length, 0);
  assert.deepEqual(evidence.handovers.map(row => [row.fromDevice, row.toDevice, row.firstSeq]),
    [[1, 2, 9]]);
  const lane = report.lanes.find(row => row.lane === 1);
  assert.deepEqual(lane.handovers.map(row => [row.side, row.fromDevice, row.toDevice]),
    [['baseline', 1, 2], ['candidate', 1, 2]]);
});

test('无设备登记的第一版计划沿用原口径，饱和与标定语义不改变既有结论', () => {
  const normal = sample(stable).packet;
  const report = comparePair(plan, normal, stable.bytes, normal, stable.bytes);
  assert.equal(report.decision.verdict, 'equivalent');
  assert.equal(report.baseline.cycles[0].levelEvidence.chosen.trust.trusted, true);
  assert.equal(report.envelope.baseline.status, 'within-envelope');
});
