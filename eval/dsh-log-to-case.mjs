import { readFile } from 'node:fs/promises'

const args=process.argv.slice(2)
const value=name=>{const index=args.indexOf(name);return index>=0?args[index+1]:undefined}
const log=value('--log'),goal=value('--goal')
if(!log||!goal){
  console.error('用法：node eval/dsh-log-to-case.mjs --log <DSH JSONL> --goal <原始任务> [--name 名称] [--model 模型] [--expected code1,code2]')
  process.exit(1)
}
const events=(await readFile(log,'utf8')).split(/\r?\n/).filter(line=>line.trim()).map(line=>{
  try{return JSON.parse(line)}catch{return {}}
})
const results=new Map(events.filter(event=>event.type==='tool_result').map(event=>[event.callId,event]))
const plans=events.filter(event=>event.type==='tool_call'&&event.tool==='flow_progress'&&event.input?.action==='plan'&&
  results.get(event.callId)?.status==='completed'&&!String(results.get(event.callId)?.result??'').startsWith('Error:'))
const selected=plans.at(-1)
if(!selected)throw Error('日志中没有成功的 flow_progress plan 调用。')
const session=events.find(event=>event.type==='session')?.sessionId
const usage=events.filter(event=>event.type==='status'&&event.usage).reduce((sum,event)=>sum+(event.usage.totalTokens??0),0)
const expected=value('--expected')?.split(',').filter(Boolean)
console.log(JSON.stringify({name:value('--name')??'recorded-session',model:value('--model')??'unknown',
  sessionId:session,totalTokens:usage,goal,plan:selected.input.items,...(expected?{expected}:{})}))
