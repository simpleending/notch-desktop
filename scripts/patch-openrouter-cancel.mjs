import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const original='    cancel(reason) {\n      reader.cancel(reason);\n    }';
const repaired='    cancel(reason) {\n      // Notch: observe cleanup rejection when an already aborted stream is cancelled.\n      return reader.cancel(reason).catch(() => {});\n    }';
export function patchProviderCancel(source) {
  if(source.includes(repaired))return source;
  if(source.split(original).length!==2)throw Error('Review changed OpenRouter stream cancellation implementation.');
  return source.replace(original,repaired);
}
export async function patchOpenRouterCancel(root) {
  const folder=path.join(root,'@openrouter','ai-sdk-provider');
  const manifest=JSON.parse(await fs.readFile(path.join(folder,'package.json'),'utf8'));
  if(manifest.version!=='3.1.0')throw Error('Review OpenRouter SDK cancellation fix for '+manifest.version);
  const file=path.join(folder,'dist','index.js');
  const before=await fs.readFile(file,'utf8'),after=patchProviderCancel(before);
  if(before!==after)await fs.writeFile(file,after);
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await patchOpenRouterCancel(path.resolve(process.argv[2]||'node_modules'));
