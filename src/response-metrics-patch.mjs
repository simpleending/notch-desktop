import {readFile,writeFile,readdir} from 'node:fs/promises';
import path from 'node:path';
function once(source,from,to) {
  if(source.split(from).length!==2) throw Error('Notch response-metric integration no longer matches the inspected workbench.');
  return source.replace(from,to);
}
export function patchResultCodec(source) {
  if(source.includes('notch_response_metrics')) return source;
  source=once(source,'duration_ms:t.result.durationMs,','duration_ms:t.result.durationMs,...t.result.notchResponseMetrics?{notch_response_metrics:t.result.notchResponseMetrics}:{},');
  return once(source,'...typeof t.num_turns=="number"?{turnCount:t.num_turns}:{},','...typeof t.num_turns=="number"?{turnCount:t.num_turns}:{},...t.notch_response_metrics?{notchResponseMetrics:t.notch_response_metrics}:{},');
}
export function patchResultProjection(source) {
  if(source.includes('notch_response_metrics')) return source;
  return once(source,'this.turnMetrics={durationMs:s,turnCount:Math.floor(i)}','this.turnMetrics={durationMs:s,turnCount:Math.floor(i),...(t.notchResponseMetrics??t.notch_response_metrics)?{notchResponse:t.notchResponseMetrics??t.notch_response_metrics}:{}}');
}
export async function installResponseMetricsMain(application) {
  const directory=path.join(application,'out/main/chunks'), files=await readdir(directory);
  for(const [prefix,patch] of [['notchSdkExecutionEvents-',patchResultCodec],['liveAssistantProjection-',patchResultProjection]]) {
    const names=files.filter(n=>n.startsWith(prefix)&&n.endsWith('.js'));
    if(names.length!==1) throw Error('Expected one response projection module: '+prefix);
    const p=path.join(directory,names[0]), before=await readFile(p,'utf8'), after=patch(before);
    if(before!==after) await writeFile(p,after);
  }
}
export function patchResponseMetricsRenderer(source) {
  if(source.includes('/* notch response metrics */')) return source;
  if(!source.includes('function AssistantResponseTextPart(')) return source; // Narrow test fixtures may omit chat.
  const needle='jsxRuntimeExports.jsx(AssistantResponseFooter,{';
  if(!source.includes(needle)) throw Error('Expected a native assistant response footer.');
  return '/* notch response metrics */\nimport {createResponseMetricsRow as notchMetricsRow} from "./response-metrics.mjs";\nfunction NotchMeasuredFooter(props){return reactExports.createElement(reactExports.Fragment,null,notchMetricsRow(reactExports,props.turnMetrics?.notchResponse,props.turnMetrics?.durationMs),reactExports.createElement(AssistantResponseFooter,props))}\n'+source.replaceAll(needle,'jsxRuntimeExports.jsx(NotchMeasuredFooter,{');
}
