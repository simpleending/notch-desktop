import { realpath } from 'node:fs/promises';
import { AgentTeam } from '../vendor/notch-core/desktop-harness.js';

const active = new Set(['queued','running','pausing','stopping','applying']);

// A team belongs to the window that picked the project. Never accept a path from the renderer.
export function createTeams({choose, hardware, refresh, resolve, prepare, invalidate}) {
  const sessions = new Map();
  let shuttingDown = false;
  function state(session) {
    if (!session?.team) return null;
    return { cwd:session.cwd, ...session.team.snapshot() };
  }
  async function release(sender) {
    const session = sessions.get(sender);
    if (!session) return;
    sessions.delete(sender);
    sender.removeListener('destroyed', session.destroy);
    await session.team?.close();
  }
  async function open(sender, limits) {
    if (sessions.has(sender)) throw Error('Finish this team before starting another.');
    const session = {destroy:()=>void release(sender)};
    sessions.set(sender,session);
    sender.once('destroyed',session.destroy);
    try {
      const directory = await choose();
      if (!directory) return null;
      const [cwd, device] = await Promise.all([realpath(directory),hardware(),refresh()]);
      if (sessions.get(sender)!==session || shuttingDown) throw Error('Window closed.');
      session.cwd=cwd;
      session.team=new AgentTeam({cwd,hardware:device,limits,resolve,prepare});
      return state(session);
    } finally {
      if (!session.team && sessions.get(sender)===session) await release(sender);
    }
  }
  return {
    async command(sender, action, value) {
      if(shuttingDown)throw Error('Notch is closing.');
      if(action==='open')return open(sender,value);
      const session=sessions.get(sender);
      if(action==='state')return state(session);
      if(!session?.team)throw Error('Select a local project first.');
      const {team,cwd}=session;
      if(action==='close') {
        if(team.snapshot().tasks.some(task=>active.has(task.state)))throw Error('Stop active workers before ending the team.');
        await release(sender);
        return null;
      }
      if(action==='add') {
        if (value?.parent===undefined) team.add(value?.task);
        else team.delegate(value.parent,value.task);
      } else if(action==='diff')return team.review(value);
      else if(action==='control') {
        const {id,verb,text}=value??{};
        if(!Number.isSafeInteger(id) || !['pause','resume','retry','stop','reply','approve','apply','dismiss'].includes(verb)
          || (text!==undefined && typeof text!=='string'))throw Error('Invalid worker command.');
        await team.control(id,verb,text);
        if(verb==='apply')invalidate(cwd);
      } else throw Error('Choose a team action.');
      return state(session);
    },
    busy() {
      return [...sessions.values()].some(s=>s.team?.snapshot().tasks.some(t=>t.local && active.has(t.state)));
    },
    async shutdown(permanent) {
      if(permanent) {
        shuttingDown=true;
        await Promise.all([...sessions.keys()].map(release));
      } else {
        // Pause every queue before an interrupted worker can release its slot.
        const pauses=[];
        for(const {team} of sessions.values()) {
          if(!team)continue;
          for(const t of team.snapshot().tasks) {
            if(t.local && ['queued','running'].includes(t.state))pauses.push(team.control(t.id,'pause'));
          }
        }
        await Promise.all(pauses);
      }
    },
  };
}
