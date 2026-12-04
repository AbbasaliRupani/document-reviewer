import {Queue,Worker} from 'bullmq';
import {randomUUID} from 'node:crypto';
import {prisma,lockDocument,type Tx} from './db.js';
import {fields,validateFields,sameEvidence,type DocumentType,type Candidate} from './fields.js';
import {parsePdf} from './pdf.js';
import {makePrompt,callLlm,decodeLlm} from './llm.js';
import {redisConnection} from './redis.js';
const connection=redisConnection();
const queue=new Queue('extraction',{connection:{...connection,maxRetriesPerRequest:1,enableOfflineQueue:false}});
queue.on('error',e=>console.error('Queue:',e.message));
type JobData={versionId:string;generation:number};
const LEASE_SECONDS=45;
async function claim(data:JobData,token:string){
 return prisma.$transaction(async c=>{
  // PostgreSQL clock and atomic conditional update prevent duplicate ownership.
  const count=await c.$executeRaw`UPDATE document_versions SET status='extracting',run_token=${token}::uuid,lease_until=now()+(${LEASE_SECONDS}*interval '1 second'),error=NULL WHERE id=${data.versionId}::uuid AND generation=${data.generation} AND status='queued'`;
  if(!count)return null;
  await c.extractionRun.create({data:{id:token,version_id:data.versionId,generation:data.generation,outcome:'extracting'}});
  return c.documentVersion.findUniqueOrThrow({where:{id:data.versionId},include:{document:{select:{type:true}}}});
 });
}
type Claimed=NonNullable<Awaited<ReturnType<typeof claim>>>;
async function previousValues(c:Tx,version:Claimed){
 const old=await c.documentVersion.findFirst({where:{document_id:version.document_id,version:{lt:version.version},status:'extracted'},orderBy:{version:'desc'},select:{values:{include:{review:true}}}});
 return old?.values??[];
}
async function persist(version:Claimed,token:string,items:Candidate[],text:string){
 await prisma.$transaction(async c=>{
  await lockDocument(c,version.document_id);
  const owned=await c.$queryRaw<{id:string}[]>`SELECT id FROM document_versions WHERE id=${version.id}::uuid AND status='extracting' AND run_token=${token}::uuid AND lease_until>now() FOR UPDATE`;
  if(!owned.length)return; // A stale worker must never publish its result.
  const previous=await previousValues(c,version);
  for(const item of items){
   const old=previous.find(p=>p.field===item.field);
   const inserted=await c.extractedValue.create({data:{version_id:version.id,...item,previous_value_id:old?.id??null}});
   if(old?.review&&sameEvidence(old.evidence,item.evidence)){
    await c.review.create({data:{value_id:inserted.id,status:old.review.status,reviewed_value:old.review.reviewed_value,note:old.review.note,carried_from:old.id}});
   }
  }
  await c.documentVersion.update({where:{id:version.id},data:{status:'extracted',parsed_text:text,lease_until:null,run_token:null,error:null}});
  await c.extractionRun.update({where:{id:token},data:{outcome:'extracted',finished_at:new Date()}});
 });
}
async function fail(versionId:string,token:string,error:unknown){
 const message=(error instanceof Error?error.message:String(error)).slice(0,2000);
 await prisma.$transaction(async c=>{
  const count=await c.$executeRaw`UPDATE document_versions SET status='failed',error=${message},lease_until=NULL,run_token=NULL WHERE id=${versionId}::uuid AND status='extracting' AND run_token=${token}::uuid AND lease_until>now()`;
  if(count)await c.extractionRun.update({where:{id:token},data:{outcome:'failed',error:message,finished_at:new Date()}});
 });
}
const worker=new Worker<JobData>('extraction',async job=>{
 const token=randomUUID();const version=await claim(job.data,token);if(!version)return;
 const heartbeat=setInterval(()=>{void prisma.$executeRaw`UPDATE document_versions SET lease_until=now()+(${LEASE_SECONDS}*interval '1 second') WHERE id=${version.id}::uuid AND run_token=${token}::uuid AND status='extracting' AND lease_until>now()`.catch(e=>console.error('Heartbeat:',e.message));},10000);
 try{
  const text=await parsePdf(Buffer.from(version.pdf));
  const previous=await prisma.$transaction(c=>previousValues(c,version));
  const expected=fields[version.document.type as DocumentType];
  const prompt=makePrompt(expected,text,previous.map(({field,evidence})=>({field,evidence})));
  await prisma.extractionRun.update({where:{id:token},data:{prompt}});
  const raw=await callLlm(prompt);
  await prisma.extractionRun.update({where:{id:token},data:{raw_response:raw}});
  const candidates=validateFields(expected,decodeLlm(raw),text);
  await persist(version,token,candidates,text);
 }catch(e){await fail(version.id,token,e);}
 finally{clearInterval(heartbeat);}
},{connection:{...connection,maxRetriesPerRequest:null},concurrency:1,drainDelay:30,stalledInterval:60000});
worker.on('error',e=>console.error('Worker:',e.message));
worker.on('failed',(job,e)=>console.error('Queue job failed',job?.id,e.message));
let stopping=false;
const timers=new Set<ReturnType<typeof setTimeout>>();
const active=new Set<Promise<void>>();
async function recoverExpired(){
 await prisma.$transaction(async c=>{
  const expired=await c.$queryRaw<{id:string;run_token:string}[]>`SELECT id,run_token FROM document_versions WHERE status='extracting' AND lease_until<=now() FOR UPDATE SKIP LOCKED`;
  for(const row of expired){
   await c.extractionRun.update({where:{id:row.run_token},data:{outcome:'abandoned',error:'Worker lease expired',finished_at:new Date()}});
   await c.documentVersion.update({where:{id:row.id},data:{status:'failed',error:'Worker interrupted; retry extraction',run_token:null,lease_until:null}});
  }
 });
}
async function dispatchQueued(){
 const rows=await prisma.documentVersion.findMany({where:{status:'queued'},orderBy:{created_at:'asc'},take:100,select:{id:true,generation:true}});
 for(const row of rows){
  await queue.add('extract',{versionId:row.id,generation:row.generation},{jobId:`${row.id}-${row.generation}`,removeOnComplete:true,removeOnFail:true});
 }
}
function loop(fn:()=>Promise<void>,delay:number){
 if(stopping)return;
 const running=fn().catch(e=>console.error('Reconciliation:',e.message)).finally(()=>{
  active.delete(running);
  if(!stopping){const timer=setTimeout(()=>{timers.delete(timer);loop(fn,delay);},delay);timers.add(timer);}
 });active.add(running);
}
// Independent loops: Redis outage cannot block lease recovery.
loop(recoverExpired,10000);loop(dispatchQueued,5000);
async function shutdown(){if(stopping)return;stopping=true;for(const timer of timers)clearTimeout(timer);await worker.close();await queue.close();await Promise.allSettled(active);await prisma.$disconnect();}
process.on('SIGINT',()=>void shutdown());process.on('SIGTERM',()=>void shutdown());
