const states = ['matched', 'diverged', 'not-observed', 'untrusted'];
const matchedStages = ['drive', 'settle', 'level-at-settle', 'finish', 'completion'];

function stageCounts() {
  return Object.fromEntries(matchedStages.map(stage => [stage,
    Object.fromEntries(states.map(state => [state, 0]))]));
}

function untrustedLevels(decision) {
  const sample = decision.comparison.find(row => row.stage === 'level-at-settle');
  if (!sample || sample.state !== 'untrusted') return [];
  const entries = [];
  for (const name of ['baseline', 'candidate']) {
    const evidence = sample[`${name}Evidence`];
    if (evidence && evidence.trusted === false) {
      entries.push({
        side: name,
        seq: evidence.seq,
        device: evidence.device,
        reasons: evidence.reasons,
        deviceInfo: evidence.deviceInfo,
        calibration: evidence.calibration
      });
    }
  }
  return entries;
}

function knownDifferences(decision, result) {
  for (const row of decision.comparison) {
    result.stages[row.stage][row.state] += 1;
    if (row.stage === 'level-at-settle' &&
      (row.state === 'matched' || row.state === 'diverged') &&
      row.baselineMm !== null && row.candidateMm !== null) {
      result.maximumLevelDeltaMm = Math.max(result.maximumLevelDeltaMm,
        Math.abs(row.baselineMm - row.candidateMm));
    }
    if (row.baselineDelayNs == null || row.candidateDelayNs == null) {
      continue;
    }
    const skew = BigInt(row.candidateDelayNs) - BigInt(row.baselineDelayNs);
    const absolute = String(skew < 0n ? -skew : skew);
    if (BigInt(absolute) > BigInt(result.maximumStageDeltaNs)) {
      result.maximumStageDeltaNs = absolute;
      result.stageDeltaSource = {
        lane: decision.lane, cycle: decision.cycle, phase: row.stage,
        baselineSeq: row.baselineEvidence?.seq ?? null, candidateSeq: row.candidateEvidence?.seq ?? null
      };
    }
  }
}

function knownIssues(issues) {
  return issues.map(issue => ({ seq: issue.seq, reason: issue.reason }));
}

function container(lane) {
  return {
    lane,
    verdicts: { equivalent: 0, different: 0, inconclusive: 0 },
    envelope: { baseline: {}, candidate: {} },
    stages: stageCounts(),
    firstDifferences: [],
    maximumStageDeltaNs: '0',
    stageDeltaSource: null,
    maximumLevelDeltaMm: 0,
    handovers: [],
    unresolved: []
  };
}

function rangeId(item) {
  return `${item.lane}/${item.cycle}`;
}

export function summarizeLanes(comparison, baselineRaw, candidateRaw, baselineEnvelope, candidateEnvelope) {
  const raw = { baseline: baselineRaw, candidate: candidateRaw };
  const envelope = { baseline: baselineEnvelope, candidate: candidateEnvelope };
  const index = new Map(Object.entries(envelope).map(([name, data]) => [name,
    new Map(data.cycles.map(item => [rangeId(item), item]))]));
  const handovers = new Map(Object.entries(raw).map(([name, data]) => [name,
    new Map(data.cycles.map(item => [rangeId(item), item.levelEvidence.handovers]))]));
  const lanes = new Map();
  for (const cycle of comparison.cycles) {
    if (!lanes.has(cycle.lane)) lanes.set(cycle.lane, container(cycle.lane));
    const lane = lanes.get(cycle.lane);
    lane.verdicts[cycle.verdict] += 1;
    for (const sideName of ['baseline', 'candidate']) {
      const sideCycle = index.get(sideName).get(rangeId(cycle));
      lane.envelope[sideName][sideCycle.status] =
        (lane.envelope[sideName][sideCycle.status] ?? 0) + 1;
      for (const handover of handovers.get(sideName).get(rangeId(cycle))) {
        lane.handovers.push({ side: sideName, cycle: cycle.cycle, ...handover });
      }
    }
    if (cycle.verdict === 'inconclusive') {
      knownDifferences(cycle, lane);
      lane.unresolved.push({
        cycle: cycle.cycle,
        baseline: knownIssues(cycle.baselineIssues),
        candidate: knownIssues(cycle.candidateIssues),
        untrustedLevels: untrustedLevels(cycle)
      });
      continue;
    }
    knownDifferences(cycle, lane);
    if (cycle.firstDifference !== null) {
      lane.firstDifferences.push({ cycle: cycle.cycle, stage: cycle.firstDifference });
    }
  }
  return [...lanes.values()];
}
