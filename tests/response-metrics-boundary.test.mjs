import test from 'node:test';
import assert from 'node:assert/strict';
import {responseMeasurements,metricItems} from '../src/response-metrics.mjs';

test('reject model labels containing control characters consistently with terminal metrics', () => {
  for (const model of ['bad\u0085label', 'bad\u202elabel', 'bad\u0000label']) {
    assert.equal(responseMeasurements({model}), undefined);
  }
  assert.equal(responseMeasurements({model:'\u6771\u4eac / local'}).model, '\u6771\u4eac / local');
});

test('rendered historical metadata is revalidated before becoming visible', () => {
  const corrupted={version:1,model:'bad\u202elabel',outputTokens:-2,responseMs:Infinity,firstOutputMs:123,tokensPerSecond:-10};
  assert.deepEqual(metricItems(corrupted),[]);
  assert.deepEqual(metricItems({version:1,model:'served/test',outputTokens:0,responseMs:100,firstOutputMs:200,tokensPerSecond:9}).map(x=>x.label),['served/test','0 tokens','100 ms']);
  assert.deepEqual(metricItems({version:1,model:{name:'invalid'},outputTokens:1.5,responseMs:-2}),[]);
});

test('valid version-one historical metrics retain each measurement', () => {
  const data=responseMeasurements({model:'served/test',outputTokens:12,responseMs:600,firstOutputMs:100,tokensPerSecond:24,streamed:true});
  assert.deepEqual(metricItems(data).map(x=>x.kind),['model','tokens','first','time','speed']);
});
