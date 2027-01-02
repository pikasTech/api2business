import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isMap, isSeq, isScalar, parseDocument } from 'yaml';
import { loadConfig } from '../../../../src/config';

export function configureIdleProbes(path: string, changesFile: string, confirm: boolean) {
  const source = readFileSync(path, 'utf8');
  const doc = parseDocument(source);
  const changes = JSON.parse(readFileSync(changesFile, 'utf8'));
  if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length) throw new Error('expected scope-to-policy map');
  const edits: { start: number; end: number; text: string }[] = [];
  for (const [scope, value] of Object.entries(changes)) {
    const policy = value as {mode?: string; models?: string[]; enabled?: boolean; intervalSeconds?: number; candyMinimumPasses?: number; fingerprintBatchSize?: number; fingerprintHotEvery?: number; fingerprintStableEvery?: number; fingerprintIdleWindowSeconds?: number; fingerprintIdleIntervalSeconds?: number; fingerprintThresholdPercent?: number; hotAccountWindowSeconds?: number; hotAccountMinimumRequests?: number; hotAccountProbeSlots?: number; hotAccountRecoverySlots?: number; hotAccountRecoveryPasses?: number};
    if (!policy || typeof policy !== 'object' || Array.isArray(policy) || !Object.keys(policy).length
      || Object.keys(policy).some(key => !['mode','models','enabled','intervalSeconds','candyMinimumPasses','fingerprintBatchSize','fingerprintHotEvery','fingerprintStableEvery','fingerprintIdleWindowSeconds','fingerprintIdleIntervalSeconds','fingerprintThresholdPercent','hotAccountWindowSeconds','hotAccountMinimumRequests','hotAccountProbeSlots','hotAccountRecoverySlots','hotAccountRecoveryPasses'].includes(key))
      || [policy.fingerprintBatchSize,policy.fingerprintHotEvery,policy.fingerprintStableEvery,
          policy.fingerprintIdleWindowSeconds,policy.fingerprintIdleIntervalSeconds,policy.fingerprintThresholdPercent,policy.hotAccountWindowSeconds,
          policy.hotAccountMinimumRequests,policy.hotAccountProbeSlots,policy.hotAccountRecoverySlots,policy.hotAccountRecoveryPasses].some(n => n !== undefined && !Number.isInteger(n))
      || (policy.candyMinimumPasses !== undefined && !Number.isInteger(policy.candyMinimumPasses))
      || (policy.mode !== undefined && !['math','codex-custom','codex-candy','submit_sum'].includes(policy.mode))
      || (policy.intervalSeconds !== undefined && (!Number.isInteger(policy.intervalSeconds) || policy.intervalSeconds < 10 || policy.intervalSeconds > 3600))) {
      throw new Error('invalid probe policy');
    }
    const base = ['operations','upstreamSchedulingV2','scopes',scope];
    const node = doc.getIn(base, true);
    if (!isMap(node) || !node.range) throw new Error(`unknown scope ${scope}`);
    const missing: string[] = [];
    for (const [key, next] of [['idleProbeMode', policy.mode], ['idleProbeIntervalSeconds', policy.intervalSeconds],
      ['fingerprintIdleWindowSeconds',policy.fingerprintIdleWindowSeconds],
      ['fingerprintIdleIntervalSeconds',policy.fingerprintIdleIntervalSeconds],
      ['fingerprintHotEvery',policy.fingerprintHotEvery], ['fingerprintStableEvery',policy.fingerprintStableEvery],
      ['fingerprintBatchSize',policy.fingerprintBatchSize], ['fingerprintThresholdPercent',policy.fingerprintThresholdPercent],
      ['candyMinimumPasses', policy.candyMinimumPasses], ['hotAccountWindowSeconds', policy.hotAccountWindowSeconds],
      ['hotAccountMinimumRequests', policy.hotAccountMinimumRequests], ['hotAccountProbeSlots', policy.hotAccountProbeSlots],
      ['hotAccountRecoverySlots', policy.hotAccountRecoverySlots], ['hotAccountRecoveryPasses',policy.hotAccountRecoveryPasses]] as const) {
      if (next === undefined) continue;
      const selector = doc.getIn([...base,key], true);
      if (isScalar(selector) && selector.range) edits.push({start:selector.range[0],end:selector.range[1],text:String(next)});
      else if (selector === undefined) missing.push(`${key}: ${next}`);
      else throw new Error(`expected scalar ${key} for scope ${scope}`);
    }
    if (policy.models !== undefined) {
      if (!Array.isArray(policy.models) || !policy.models.length || policy.models.some(m => typeof m !== 'string' || !m.trim())) throw new Error('invalid models');
      const existing = doc.getIn([...base,'idleProbeModels'],true);
      const text = JSON.stringify(policy.models);
      if (existing === undefined) missing.push('idleProbeModels: ' + text);
      else if (isSeq(existing) && existing.range) edits.push({start:existing.range[0],end:existing.range[1],text:text + (source[existing.range[1]-1] === '\n' ? '\n' : '')});
      else throw new Error('invalid existing models');
    }
    if (missing.length) {
      const start = node.range[0];
      const indent = source.slice(source.lastIndexOf('\n',start-1)+1,start);
      if (!/^ +$/u.test(indent)) throw new Error('expected block-style scope');
      edits.push({start,end:start,text:`${missing.join(`\n${indent}`)}\n${indent}`});
    }
    if (policy.enabled !== undefined) {
      const flag = doc.getIn([...base,'features','idleProbe'],true);
      if (typeof policy.enabled !== 'boolean' || !isScalar(flag) || !flag.range) throw new Error('invalid idleProbe switch');
      edits.push({start:flag.range[0],end:flag.range[1],text:String(policy.enabled)});
    }
  }
  let next = source;
  for (const edit of edits.sort((left,right)=>right.start-left.start)) next = next.slice(0,edit.start)+edit.text+next.slice(edit.end);
  const temporary = `${path}.${randomUUID()}.validate`;
  writeFileSync(temporary,next,{mode:0o600,flag:'wx'});
  try { loadConfig(temporary); } finally { unlinkSync(temporary); }
  if (confirm && next !== source) {
    if (readFileSync(path,'utf8') !== source) throw new Error('configuration changed during validation');
    writeFileSync(path,next);
  }
  return {ok:true,applied:confirm,changed:next!==source,scopes:Object.keys(changes),valuesPrinted:false};
}
