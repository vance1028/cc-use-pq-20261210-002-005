import { difference } from '../contracts.mjs';

const markers = ['drive', 'settle', 'finish'];

function at(cycle, seq) {
  return cycle.observations.find(row => row.seq === seq);
}

function link(row) {
  return row ? { seq: row.seq, atNs: row.atNs, anchors: row.anchors, image: row.image } : null;
}

function levelLink(row) {
  if (!row) return null;
  return {
    seq: row.seq,
    atNs: row.atNs,
    anchors: row.anchors,
    image: row.image,
    device: row.device,
    readingMm: row.argument,
    trusted: row.levelTrust.trusted,
    reasons: row.levelTrust.reasons,
    deviceInfo: row.levelTrust.device,
    calibration: row.levelTrust.calibration
  };
}

function latency(cycle, stage) {
  const item = at(cycle, cycle.stages[stage]);
  if (!item) return null;
  const request = at(cycle, cycle.request);
  return BigInt(item.atNs) - BigInt(request.atNs);
}

function compareStage(plan, left, right, stage) {
  const baseline = latency(left, stage);
  const candidate = latency(right, stage);
  let state = 'matched';
  if (baseline === null || candidate === null) {
    state = baseline === candidate ? 'not-observed' : 'diverged';
  } else if (difference(baseline, candidate) > plan.maxPhaseDelta) {
    state = 'diverged';
  }
  return {
    stage,
    state,
    baselineDelayNs: baseline?.toString() ?? null,
    candidateDelayNs: candidate?.toString() ?? null,
    baselineEvidence: link(at(left, left.stages[stage])),
    candidateEvidence: link(at(right, right.stages[stage]))
  };
}

function compareSample(plan, left, right) {
  const a = at(left, left.sample);
  const b = at(right, right.sample);
  const base = {
    stage: 'level-at-settle',
    baselineMm: a?.argument ?? null,
    candidateMm: b?.argument ?? null,
    baselineEvidence: levelLink(a),
    candidateEvidence: levelLink(b),
    handover: Boolean(left.levelEvidence.handovers.length || right.levelEvidence.handovers.length),
    precisionChanged: false
  };
  if (!a || !b) {
    return { ...base, state: a === b ? 'not-observed' : 'diverged' };
  }
  if (a.levelTrust.device && b.levelTrust.device) {
    base.precisionChanged = a.levelTrust.device.unitMm !== b.levelTrust.device.unitMm;
  }
  // 任一侧的稳定读数落在饱和区、标定窗口外或来自无法证明的设备时，
  // 整数读数相同也不能推出物理水位等价：该结论暂时不能确认。
  if (!a.levelTrust.trusted || !b.levelTrust.trusted) {
    return { ...base, state: 'untrusted' };
  }
  // 两台设备都在各自有效量程和有效标定内时，载荷即同一口径的物理水位（mm）。
  const state = difference(a.argument, b.argument) > plan.maxLevelDelta ? 'diverged' : 'matched';
  return { ...base, state };
}

export function compareCycle(plan, baseline, candidate) {
  const result = {
    lane: baseline.lane, cycle: baseline.cycle, direction: baseline.direction,
    baselineState: baseline.state, candidateState: candidate.state
  };
  if (baseline.state === 'uncertain' || candidate.state === 'uncertain') {
    return {
      ...result, verdict: 'inconclusive', firstDifference: null, comparison: [],
      baselineIssues: baseline.issues, candidateIssues: candidate.issues
    };
  }
  const stages = markers.map(stage => compareStage(plan, baseline, candidate, stage));
  stages.splice(2, 0, compareSample(plan, baseline, candidate));
  if (baseline.state !== candidate.state) {
    stages.push({
      stage: 'completion', state: 'diverged',
      baselineEvidence: link(at(baseline, baseline.stages.finish)),
      candidateEvidence: link(at(candidate, candidate.stages.finish))
    });
  }
  const sampleStage = stages.find(row => row.stage === 'level-at-settle');
  const firstDifference = stages.find(row => row.state === 'diverged')?.stage ?? null;
  const levelInconclusive = sampleStage?.state === 'untrusted';
  return {
    ...result,
    verdict: levelInconclusive ? 'inconclusive' : firstDifference ? 'different' : 'equivalent',
    firstDifference: levelInconclusive ? null : firstDifference,
    comparison: stages, baselineIssues: [], candidateIssues: []
  };
}

export function compareTrials(plan, left, right) {
  const cycles = left.cycles.map((item, index) => compareCycle(plan, item, right.cycles[index]));
  const counts = { equivalent: 0, different: 0, inconclusive: 0 };
  for (const row of cycles) counts[row.verdict] += 1;
  return {
    verdict: left.unmanaged.length || right.unmanaged.length || counts.inconclusive ? 'inconclusive'
      : counts.different ? 'different' : 'equivalent',
    counts,
    unmanaged: { baseline: left.unmanaged.length, candidate: right.unmanaged.length },
    cycles
  };
}
