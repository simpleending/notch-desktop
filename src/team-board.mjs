import { uiMessage } from './ui-messages.mjs';

const active = new Set(['queued','running','pausing','stopping','applying']);
const finished = new Set(['completed','review','conflict']);
const layouts = [2,4,6,9,12];
const isLocal = row => row.local || (!row.connection && row.provider!=='openrouter');
const label = row => (isLocal(row) ? 'Local' : 'Cloud')+' · '+row.key;
const dollars = value => '$'+value.toFixed(3);

export function createTeamBoard(React) {
  const {createElement:h,useState,useEffect,useRef}=React;
  const button=(name,click,props={})=>h('button',{type:'button',onClick:click,...props},name);
  const field=(name,control)=>h('label',null,name,control);
  const number=(title,name,initial,max,required=true)=>field(title,h('input',{
    type:'number',min:max?1:0.000001,step:max?1:'any',max:max||1000000,required,name,defaultValue:initial}));
  const optional=(data,key)=>data.get(key)?Number(data.get(key)):undefined;
  const primary={className:'nt-primary'};

  function Setup({begin,busy}){
    return h('form',{className:'nt-setup',onSubmit:e=>{
      e.preventDefault();
      const data=new FormData(e.currentTarget);
      begin({parallel:Number(data.get('parallel')),calls:Number(data.get('calls')),dollars:optional(data,'budget')});
    }},
      h('h2',null,'Start a team'),
      h('p',null,'Give each worker a task in the same project. Local models take turns. Cloud workers can run in parallel.'),
      h('div',{className:'nt-fields'},number('Parallel workers','parallel',3,12),number('Cloud calls in total','calls',24,1000)),
      number('Team budget in USD (optional)','budget','',null,false),
      h('p',null,'Budgets use your estimated token price. Your provider controls actual billing.'),
      h('button',{type:'submit',disabled:busy,...primary},'Choose project folder…'));
  }

  function Composer({models,busy,start,parent,budget}){
    const [model,setModel]=useState(models[0]?.key||'');
    const [planning,setPlanning]=useState('none');
    const [planner,setPlanner]=useState('');
    const [priced,setPriced]=useState(false);
    const local=key=>{
      const row=models.find(item=>item.key===key);
      return row && isLocal(row);
    };
    const remotePlan=planning==='model' && planner && !local(planner);
    const cloud=!local(model)||remotePlan;
    const picker=(title,key,change)=>field(title,h('select',{required:true,value:key,onChange:e=>change(e.target.value)},
      h('option',{value:'',disabled:true},'Choose a model'),
      ...models.map(item=>h('option',{key:item.key,value:item.key},label(item)))));
    if(!models.length)return h('p',null,'Connect or load a model in Manage models, then reopen Teams.');
    return h('form',{className:'nt-compose',onSubmit:e=>{
      e.preventDefault();
      const data=new FormData(e.currentTarget);
      start({model,prompt:data.get('prompt'),edit:data.has('edit'),allowCloud:data.has('cloud'),
        plan:planning==='paste'?data.get('plan'):undefined,planner:planning==='model'?planner:undefined,
        calls:optional(data,'calls'),rate:optional(data,'rate'),dollars:optional(data,'budget')});
    }},
    h('h2',null,parent?'Delegate from #'+parent:'New worker'),
    parent?h('p',null,'Includes the first 1,500 characters of the selected answer.'):null,
    picker('Worker model',model,key=>{setModel(key);setPlanning('none');setPlanner('');setPriced(false);}),
    field('Task',h('textarea',{name:'prompt',required:true,rows:3,maxLength:parent?30000:32000,placeholder:'Find the tests for the quote calculator.'})),
    h('label',{className:'nt-check'},h('input',{name:'edit',type:'checkbox'}),'Prepare edits in a private Git checkout'),
    h('p',null,'Workers can inspect files. Edits need your review. Run tests in your main chat.'),
    local(model)&&field('Plan before execution',h('select',{value:planning,onChange:e=>setPlanning(e.target.value)},
      h('option',{value:'none'},'Start directly'),h('option',{value:'paste'},'Paste a plan'),h('option',{value:'model'},'Ask another model to plan'))),
    planning==='paste'&&field('Plan',h('textarea',{name:'plan',required:true,maxLength:12000,rows:4})),
    planning==='model'&&picker('Planner',planner,setPlanner),
    cloud&&h(React.Fragment,{key:model+':'+planner},
      h('label',{className:'nt-check'},h('input',{type:'checkbox',name:'cloud',required:true}),remotePlan?
        'Send the task'+(parent?' and excerpt':'')+' to the planner. I will review the plan before local execution.':
        'Allow this provider to receive the task, follow-ups'+(parent?', excerpt':'')+' and files the worker reads.'),
      number('Cloud calls for this worker','calls',6,100),
      field('Worker budget in USD (optional)',h('input',{name:'budget',type:'number',min:0.000001,step:'any',max:1000000,
        onChange:e=>setPriced(!!e.target.value)})),
      field('Higher input or output rate per 1M tokens (USD)',h('input',{name:'rate',type:'number',min:0.000001,step:'any',max:1000000,required:!!budget||priced,
        placeholder:budget?'Required for team budget':'Required for a budget'}))),
    h('button',{type:'submit',...primary,disabled:busy},planning==='none'?'Start worker':'Prepare plan'));
  }

  function controls(task,command,busy) {
    const {state,id}=task;
    const action=(verb,title)=>button(title,()=>command(id,verb),{disabled:busy,'aria-label':title+' worker '+id});
    return h('div',{className:'nt-row'},
      ['queued','running'].includes(state)&&action('pause','Pause'),
      state==='paused'&&action('resume','Resume'),
      ['paused','queued','running','pausing','plan-ready'].includes(state)&&action('stop','Stop'),
      ['stopped','failed'].includes(state)&&action('retry','Retry'));
  }

  function Detail({task,busy,command,delegate,readDiff}) {
    const [diff,setDiff]=useState('');
    const {id,state,conversation,checkout}=task;
    const [text,setText]=useState('');
    useEffect(()=>{setDiff('');},[state]);
    return h('div',{className:'nt-compose'},
      h('h2',null,'Worker #'+id+' · '+state),
      h('p',null,task.model,task.planner?' · Plan by '+task.planner:''),
      controls(task,command,busy),
      ...conversation.map(({role,text},index)=>h('div',{key:index},h('strong',null,role==='user'?'You':'Notch'),h('pre',null,text))),
      task.state==='plan-ready'?
        h('form',{onSubmit:e=>{e.preventDefault();command(id,'approve',new FormData(e.currentTarget).get('plan'));}},
          field('Review the plan',h('textarea',{name:'plan',required:true,maxLength:12000,rows:8,defaultValue:task.plan})),
          h('button',{type:'submit',disabled:busy,...primary},'Approve and run locally')):
        task.plan&&h('details',null,h('summary',null,'Plan'),h('pre',null,task.plan)),
      task.output && !finished.has(state) && h('pre',null,task.output),
      h('p',null,task.detail),
      checkout&&h('p',null,'Private checkout · ',h('code',null,checkout)),
      ['review','conflict'].includes(state)&&h(React.Fragment,null,
        button('Review changes ('+task.files.length+')',async()=>setDiff(await readDiff(id)),{disabled:busy}),
        diff&&h('pre',{className:'nt-diff',tabIndex:0},diff),
        diff&&state==='review'&&button('Apply reviewed changes',()=>command(id,'apply'),{...primary,disabled:busy})),
      finished.has(state)&&h(React.Fragment,null,
        h('form',{onSubmit:async e=>{e.preventDefault();if(await command(id,'reply',text))setText('');}},
          field('Follow up',h('textarea',{rows:3,required:true,maxLength:32000,value:text,onChange:e=>setText(e.target.value)})),
          h('div',{className:'nt-row'},h('button',{type:'submit',disabled:busy,...primary},'Send reply'),
            button('Delegate',()=>delegate(id),{disabled:busy||!task.output})))),
      !active.has(state)&&button(checkout?'Dismiss and keep checkout':'Dismiss worker',()=>command(id,'dismiss'),{disabled:busy}));
  }

  return function TeamBoard(){
    const api=window.notchModels;
    const dialog=useRef(null);
    const [open,setOpen]=useState(false);
    const [team,setTeam]=useState(null);
    const [models,setModels]=useState([]);
    const [layout,setLayout]=useState(4);
    const [side,setSide]=useState(null);
    const [page,setPage]=useState(0);
    const [busy,setBusy]=useState(false);
    const [error,setError]=useState('');
    const revision=useRef(0);
    const tasks=team?.tasks??[];
    const live=tasks.some(t=>active.has(t.state));
    const pages=Math.max(1,Math.ceil(tasks.length/layout));
    const current=Math.min(page,pages-1);
    const selected=tasks.find(row=>row.id===side?.id);
    const report=err=>setError(err.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/,''));
    async function call(action,value){
      ++revision.current;
      setBusy(true);
      setError('');
      try{
        const result=await api.teams(action,value);
        if(action!=='diff')setTeam(result);
        return result;
      }catch(err){report(err);}
      finally{setBusy(false);}
    }
    useEffect(()=>{
      if(!open)return;
      const box=dialog.current;
      box.showModal();
      let valid=true;
      api.state().then(({models})=>{
        if(valid)setModels(models.filter(row=>row.key!=='auto'&&row.enabled&&row.tools!==false));
      }).catch(report);
      void call('state');
      return ()=>{valid=false;};
    },[open]);
    useEffect(()=>{
      if(!open || !live || busy)return;
      const token=revision.current;
      let timer;
      let alive=true;
      async function poll(){
        if(!document.hidden){
          try {
            const next=await api.teams('state');
            if(!alive||token!==revision.current)return;
            setTeam(next);
          }catch(err){if(alive)report(err);return;}
        }
        if(alive)timer=setTimeout(poll,300);
      }
      timer=setTimeout(poll,250);
      return ()=>{alive=false;clearTimeout(timer);};
    },[open,live,busy]);
    if(!api?.teams)return null;
    const command=async(id,verb,text)=>{
      const result=await call('control',{id,verb,text});
      if(result&&verb==='dismiss')setSide(null);
      return result;
    };
    const begin=async limits=>{
      if(await call('open',limits)){setSide({add:true});setPage(0);}
    };
    const start=async task=>{
      const result=await call('add',{task,parent:side?.parent});
      if(result){setSide(null);setPage(Math.floor((result.tasks.length-1)/layout));}
    };
    const columns=layout<=4?2:layout<=9?3:4;
    return h(React.Fragment,null,
      button('Teams',()=>setOpen(true),{className:'notch-teams-button','aria-haspopup':'dialog',title:'Run and review coding workers'}),
      h('dialog',{ref:dialog,className:'notch-team','aria-label':'Teams',onClose:()=>{setOpen(false);setError('');}},
        open&&h(React.Fragment,null,
          h('header',null,h('strong',null,'Teams'),team&&h('span',{title:team.cwd},team.cwd),
            button('Hide',()=>dialog.current.close(),{title:'Hide Teams and leave workers running'})),
          error&&h('div',{role:'alert'},uiMessage(error)),
          !team?h(Setup,{begin,busy}):h(React.Fragment,null,
            h('nav',{'aria-label':'Team controls'},
              button('Add worker',()=>setSide({add:true}),{...primary,disabled:busy}),
              field('Panes',h('select',{value:layout,onChange:e=>{setLayout(Number(e.target.value));setPage(0);}},
                ...layouts.map(n=>h('option',{value:n,key:n},n)))),
              pages>1&&h('div',{className:'nt-row'},button('Previous',()=>setPage(current-1),{disabled:!current}),
                (current+1)+' / '+pages,button('Next',()=>setPage(current+1),{disabled:current>=pages-1})),
              h('span',null,'Up to '+team.capacity+' active · 1 local · '+team.calls+'/'+team.limits.calls+' cloud calls'+
                (team.reserved||team.limits.dollars?' · '+dollars(team.reserved)+' estimated'+(team.limits.dollars?' / '+dollars(team.limits.dollars):''):'')),
              button('End team',async()=>{
                if(tasks.length && !window.confirm('End these conversations? Unapplied files stay in their private checkouts.'))return;
                if(await call('close')===null)setSide(null);
              },{disabled:busy||live,title:live?'Stop active workers first':'End this team and change projects'})),
            h('div',{className:'nt-body','data-empty':!tasks.length && !!side?.add},
              h('div',{className:'nt-grid',style:{'--cols':columns}},
                !tasks.length?h('p',null,'Add a worker to inspect this project or prepare a change.'):null,
                ...tasks.slice(current*layout,(current+1)*layout).map(t=>
                  h('section',{key:t.id,'data-state':t.state,'data-selected':t.id===selected?.id},
                    button(h(React.Fragment,null,h('span',null,'#'+t.id+' · '+t.state),h('strong',null,t.prompt.split('\n')[0]),h('small',null,t.model),
                      h('pre',null,t.output?.slice(-1200)||t.plan||t.detail)),()=>setSide({id:t.id}),
                      {'aria-label':'Open worker '+t.id,className:'nt-open'}),
                    h('footer',null,h('small',{title:t.detail},t.toolCount+(t.toolCount===1?' tool':' tools')+' · '+t.tokens+' tokens'+(t.calls?' · '+t.calls+'/'+t.maxCalls+' calls':'')+
                      (t.reserved?' · '+dollars(t.reserved):'')),controls(t,command,busy))))),
              (side?.add||selected)&&h('aside',null,button('Back to board',()=>setSide(null),{className:'nt-back'}),
                selected?h(Detail,{key:selected.id,task:selected,command,busy,delegate:parent=>setSide({add:true,parent}),readDiff:id=>call('diff',id)}):
                  h(Composer,{key:side.parent??0,models,busy,start,parent:side.parent,budget:team.limits.dollars})))))));
  };
}
