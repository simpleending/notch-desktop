import { assertDirectEndpoint, chatBaseUrl, findByokProvider, localRoute, validateByokConfig } from '../vendor/notch-core/desktop-harness.js';

const names = new Map([['openai','OpenAI'], ['anthropic','Claude'], ['google','Gemini'], ['custom','Chat Completions']]);
export const isConnection = key => typeof key === 'string' && names.has(key.split('/')[0]);

// A profile, including the URL to which a credential belongs, is encrypted as a unit.
function profile(input) {
  const {provider, model, baseUrl, apiKey} = input ?? {};
  if (!names.has(provider) || typeof model !== 'string' || !/^[\w][\w./:~+-]{0,255}$/.test(model) ||
      model.endsWith('/') || model.split('/').some(part=>!part || part==='.' || part==='..')) throw Error('Enter the model ID from your provider.');
  const custom = provider === 'custom';
  if (!custom && baseUrl) throw Error('Choose Chat Completions for a custom endpoint.');
  const root = custom ? chatBaseUrl(baseUrl) : findByokProvider(provider).baseUrl;
  assertDirectEndpoint(root);
  if ((!custom || apiKey) && (typeof apiKey!=='string' || !/^[\x21-\x7e]{1,4096}$/.test(apiKey))) throw Error('Enter your provider API key.');
  return {key:provider+'/'+model,provider,model,baseUrl:root,apiKey:apiKey||''};
}

function spec(row) {
  return {provider:row.provider==='custom'?'__custom__':row.provider,model:row.model,baseUrl:row.baseUrl,
    apiKey:row.apiKey || 'not-needed'};
}

export function createConnections(keys, saveKeys, ready, validate=validateByokConfig) {
  function read(key) {
    const encoded=keys.get(key);
    if (!isConnection(key) || !encoded) throw Error('Reconnect this model in Manage models.');
    const saved=JSON.parse(encoded);
    const row=profile({...saved,baseUrl:saved.provider==='custom'?saved.baseUrl:undefined});
    if (key!==row.key) throw Error('The saved connection is invalid.');
    return row;
  }
  let saving=Promise.resolve();
  function change(key,value) {
    const next=saving.then(async()=>{
      const old=keys.get(key);
      if (old && value && read(key).baseUrl!==value.baseUrl) throw Error('Remove this connection before changing its endpoint.');
      if (value) keys.set(key,JSON.stringify(value)); else keys.delete(key);
      try {await saveKeys();}
      catch(error){if(old)keys.set(key,old);else keys.delete(key);throw error;}
    });
    saving=next.catch(()=>{});
    return next;
  }
  return {
    async add(input) {
      await ready;
      const row=profile(input);
      if (keys.has(row.key) && read(row.key).baseUrl!==row.baseUrl) throw Error('Remove this connection before changing its endpoint.');
      const selected=spec(row);
      // Pass an explicit empty credential when discovering an anonymous endpoint.
      const result=await validate({...selected,apiKey:row.apiKey});
      if(!result.ok)throw Error(result.error || 'Check the API key and model ID.');
      await change(row.key,row);
    },
    async remove(key) {
      await ready;
      read(key);
      await change(key);
    },
    get(key){return spec(read(key));},
    rows(context) {
      return [...keys.keys()].filter(isConnection).map(key=>{
        const row=read(key);
        const local=localRoute(spec(row));
        const windows=local?[2048,4096,8192,16384,32768]:[4096,8192,16384,32768];
        const title=names.get(row.provider);
        return {key,provider:row.provider,displayName:row.model,description:title,
          ...(row.provider==='custom'?{endpoint:row.baseUrl}:{}),connection:true,local,
          source:'system',enabled:true,tools:true,isDefault:false,isNew:false,priceFactor:1,
          tags:[local?'local':'cloud'],availableContextWindows:windows,
          defaultContextWindow:context(key,windows,local?8192:16384),maxOutputTokens:2048,
          efforts:[],defaultEffort:null,supportsDisabled:true};
      });
    },
  };
}
