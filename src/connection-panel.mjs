import { uiMessage } from './ui-messages.mjs';

const providers = [
  ['openai','OpenAI · Responses'],
  ['anthropic','Anthropic · Claude'],
  ['google','Google · Gemini'],
  ['custom','Chat Completions'],
];

export function createConnectionPanel(React) {
  const h=React.createElement;
  return function Connections({rows,persistent,change,busy,error}) {
    const [provider,setProvider]=React.useState('openai');
    const [saved,setSaved]=React.useState('');
    const custom=provider==='custom';
    async function submit(event){
      event.preventDefault();
      const form=event.currentTarget, fields=new FormData(form);
      const model=fields.get('model').trim();
      const input={provider,model,apiKey:fields.get('key').trim()};
      form.elements.namedItem('key').value='';
      if(custom)input.baseUrl=fields.get('url').trim();
      setSaved('');
      await change('add',input,()=>{
        setSaved(model+' is ready. Choose it from the model menu.');
        form.reset();
      });
    }
    return h('div',{className:'notch-direct'},
      h('form',{key:provider,onSubmit:submit},
        h('label',null,'Provider',h('select',{value:provider,onChange:e=>{setProvider(e.target.value);setSaved('');},disabled:busy},
          ...providers.map(([id,label])=>h('option',{key:id,value:id},label)))),
        custom&&h('label',null,'API base URL',h('input',{name:'url',type:'url',required:true,autoComplete:'off',spellCheck:false,
          maxLength:2048,placeholder:'http://127.0.0.1:8080/v1'})),
        h('label',null,'Model ID',h('input',{name:'model',required:true,spellCheck:false,autoComplete:'off',maxLength:256,placeholder:'Exact ID from your provider'})),
        h('label',null,custom?'API key (if required)':'API key',h('input',{type:'password',name:'key',autoComplete:'off',required:!custom,maxLength:4096})),
        h('p',null,(persistent?'Keys are encrypted on this device. ':'Keys are kept for this session only. ')+
          (custom?'Use a tool-capable endpoint with /models. Verify where it sends project data.':'Your API provider receives model requests and may charge for usage.')),
        h('button',{type:'submit',disabled:busy},busy?'Checking…':'Check and connect')),
      error?h('p',{role:'alert',className:'notch-model-error'},uiMessage(error)):saved?h('p',{role:'status'},saved):null,
      ...rows.map(row=>h('div',{key:row.key,className:'notch-provider-status'},
        h('span',null,row.displayName,h('small',null,row.description+(row.endpoint?' · '+row.endpoint:''))),
        h('button',{type:'button',disabled:busy,'aria-label':'Remove '+row.key,onClick:()=>change('remove',row.key,()=>setSaved('Connection removed.'))},'Remove'))));
  };
}
