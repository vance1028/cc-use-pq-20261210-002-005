import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, compile, handoverPlan, populate, sample } from '../fixtures/bench-fixture.mjs';

const directory = mkdtempSync(join(tmpdir(), 'lockscope-'));
try {
  const stable = compile(directory, 0);
  const shifted = compile(directory, 5);
  assert.notEqual(stable.image.buildId, shifted.image.buildId);
  console.log(JSON.stringify({
    elf: stable.image.machine,
    baselineBuild: stable.image.buildId,
    candidateBuild: shifted.image.buildId
  }));

  const text = join(directory, 'raw.txt');
  const binary = join(directory, 'normalized.ltx');
  writeFileSync(text, sample(stable).observed);
  assert.equal(cli('record', text, stable.file, '1000', binary).unresolved, 0);
  const sets = [
    { name: 'same', elf: stable, mode: 'normal', verdict: 'equivalent', first: null },
    { name: 'late', elf: shifted, mode: 'normal', verdict: 'different', first: 'drive' },
    { name: 'loss', elf: stable, mode: 'loss', verdict: 'inconclusive', first: null }
  ];
  for (const row of sets) {
    const inputs = populate(directory, stable, row.elf, row.mode);
    const output = join(directory, row.name + '.lockproof');
    const current = cli('compare', ...inputs, output);
    assert.equal(current.state, 'created');
    assert.equal(current.decision.verdict, row.verdict);
    assert.equal(current.decision.cycles[0].firstDifference, row.first);
    assert.equal(current.decision.cycles[1].verdict, 'equivalent');
    assert.equal(cli('compare', ...inputs, output).state, 'duplicate');
    const verified = cli('verify', output, current.digest);
    assert.deepEqual(verified.decision, current.decision);
    assert.equal(cli('summary', output, current.digest, '2').lanes[0].verdicts.equivalent, 1);
    assert.equal(verified.verified, true);
    assert.equal(cli('manifest', output, current.digest).candidate.build, row.elf.image.buildId);
    const window = cli('window', output, current.digest, '1', '1', '0', '22000000', '2000000');
    const drive = window.milestones.find(marker => marker.stage === 'drive');
    const where = cli('explain', output, current.digest, 'candidate', String(drive.candidate[0]));
    assert.equal(where.record.image.name, 'ls_drive');
    const envelope = current.envelope.candidate.status;
    if (row.name === 'late') assert.equal(envelope, 'outside-envelope');
    if (row.name === 'loss') assert.equal(envelope, 'insufficient-evidence');
    if (row.name === 'same') assert.equal(envelope, 'within-envelope');
    console.log(JSON.stringify({
      run: row.name, digest: verified.digest, verdict: row.verdict,
      firstDifference: row.first, envelope, drive, verified: true,
      losses: current.decision.cycles[0].candidateIssues,
      evidence: { pc: where.record.image.pc, symbol: where.record.image.name, anchors: where.record.anchors }
    }));
  }

  // 换接场景：同一周期内水位传感器从旧设备切到新设备。旧设备的满量程读数
  // 整数上与目标水位接近，但落在它的失效范围，不能据此给出稳定水位结论。
  const handoverCapture = sample(stable, 'handover').packet;
  const handoverFiles = [
    join(directory, 'handover-plan.json'),
    join(directory, 'handover-a.ltx'),
    join(directory, 'handover-b.ltx')
  ];
  writeFileSync(handoverFiles[0], JSON.stringify(handoverPlan));
  writeFileSync(handoverFiles[1], handoverCapture);
  writeFileSync(handoverFiles[2], handoverCapture);
  const handoverOutput = join(directory, 'handover.lockproof');
  const handoverProof = cli('compare', handoverFiles[0], handoverFiles[1], stable.file,
    handoverFiles[2], stable.file, handoverOutput);
  const handoverReport = handoverProof.decision.cycles;
  assert.equal(handoverProof.decision.verdict, 'inconclusive');
  assert.equal(handoverReport[0].verdict, 'inconclusive');
  const handoverStage = handoverReport[0].comparison.find(part => part.stage === 'level-at-settle');
  assert.equal(handoverStage.state, 'untrusted');
  assert.equal(handoverStage.handover, true);
  assert.deepEqual(handoverStage.baselineEvidence.reasons, ['saturated']);
  // 没有换接的二线仍按原口径给出等价结论。
  assert.equal(handoverReport[1].verdict, 'equivalent');
  assert.equal(handoverProof.envelope.baseline.cycles[0].status, 'insufficient-evidence');
  assert.equal(handoverProof.envelope.baseline.cycles[1].status, 'within-envelope');
  const handoverVerify = cli('verify', handoverOutput, handoverProof.digest);
  assert.equal(handoverVerify.decision.verdict, 'inconclusive');
  const basis = cli('explain', handoverOutput, handoverProof.digest, 'baseline',
    String(handoverStage.baselineEvidence.seq));
  assert.equal(basis.levelBasis.chosen.trust.trusted, false);
  assert.equal(basis.levelBasis.chosen.trust.device.rangeMm[1], 199);
  assert.ok(basis.levelBasis.latestTrusted.trust.trusted);
  console.log(JSON.stringify({
    run: 'handover', digest: handoverVerify.digest,
    verdict: handoverProof.decision.verdict,
    switchedLane: { verdict: handoverReport[0].verdict, levelState: handoverStage.state,
      reasons: handoverStage.baselineEvidence.reasons,
      handovers: handoverProof.lanes[0].handovers.map(item => [item.fromDevice, item.toDevice]) },
    steadyLane: { verdict: handoverReport[1].verdict,
      envelope: handoverProof.envelope.baseline.cycles[1].status },
    reviewerBasis: { device: basis.record.device, unitMm: basis.record.levelTrust.device.unitMm,
      calibration: basis.record.levelTrust.calibration, verified: true }
  }));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
