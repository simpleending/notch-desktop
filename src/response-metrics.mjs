// Small, allowlisted payload. Never store request contents or provider response headers.
const finite = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
export function responseMeasurements(step) {
  if (!step || typeof step !== 'object') return undefined;
  const { model, outputTokens, responseMs, firstOutputMs, tokensPerSecond, streamed } = step;
  const data = { version: 1 };
  if (typeof model === 'string' && model.trim() && model.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(model)) data.model = model.trim();
  if (Number.isSafeInteger(outputTokens) && outputTokens >= 0) data.outputTokens = outputTokens;
  if (finite(responseMs)) data.responseMs = responseMs;
  if (streamed === true && finite(firstOutputMs) && (responseMs === undefined || (finite(responseMs) && firstOutputMs <= responseMs))) data.firstOutputMs = firstOutputMs;
  if (streamed === true && data.outputTokens > 0 && finite(tokensPerSecond) && tokensPerSecond > 0
      && finite(firstOutputMs) && finite(responseMs) && responseMs > firstOutputMs) data.tokensPerSecond = tokensPerSecond;
  return Object.keys(data).length === 1 ? undefined : data;
}
const duration = n => n < 1000 ? Math.round(n) + ' ms' : (n / 1000).toLocaleString(undefined, {maximumFractionDigits: 2}) + ' s';
export function metricItems(data, elapsed) {
  if (!data || data.version !== 1) return [];
  // Revalidate versioned measurements when restoring a stored message.
  // Version one stores stream-only fields only when the runtime measured them.
  data = responseMeasurements({...data, streamed:true});
  if (!data) return [];
  const items = [], item = (kind,label,hint) => items.push({kind,label,hint});
  if (data.model) item('model',data.model,'Model reported by the runtime for the final generation request.');
  if (Number.isSafeInteger(data.outputTokens)) item('tokens',data.outputTokens.toLocaleString()+' tokens','Provider-reported output tokens for the final generation request; may include reasoning tokens.');
  if (finite(data.firstOutputMs)) item('first','TTFT '+duration(data.firstOutputMs),'Time to first token: from the final model request to its first observed output chunk, including reasoning if emitted first.');
  if (finite(data.responseMs)) item('time',duration(data.responseMs),'Model response time for the final generation request, including time to first token.'+(finite(elapsed)?' Whole turn including other requests, retries and tools: '+duration(elapsed)+'.':''));
  if (finite(data.tokensPerSecond)) item('speed',data.tokensPerSecond.toLocaleString(undefined,{maximumFractionDigits:2})+' tk/s','Provider output tokens per second after the first generated chunk, as measured by the inference SDK. Not network chunks per second.');
  return items;
}
const paths={model:'m8 1 6 3.5v7L8 15l-6-3.5v-7L8 1Zm-6 3.5L8 8l6-3.5M8 8v7',tokens:'M5 3h1.5v7H5zM9 5h1.5v5H9zM2 8v3.5A1.5 1.5 0 0 0 3.5 13h9a1.5 1.5 0 0 0 1.5-1.5V8',first:'M9 1 3 9h4l-1 6 7-9H9l1-5',time:'M8 1.5a6.5 6.5 0 1 0 .01 0M8 4v4l3 1.5',speed:'M2 12a6.5 6.5 0 1 1 12 0M8 9l3-4'};
export function createResponseMetricsRow(React, data, elapsed) {
  const h=React.createElement, items=metricItems(data,elapsed);
  if (!items.length) return null;
  return h('div',{className:'notch-response-metrics',role:'group','aria-label':'Response metrics. Unavailable measurements are omitted.'},
    ...items.map(({kind,label,hint})=>h('span',{key:kind,className:'notch-response-metric notch-response-metric--'+kind,title:hint,'aria-label':label+'. '+hint},
      h('svg',{viewBox:'0 0 16 16',width:14,height:14,fill:'none',stroke:'currentColor',strokeWidth:1.25,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},h('path',{d:paths[kind]})),h('span',null,label))));
}
