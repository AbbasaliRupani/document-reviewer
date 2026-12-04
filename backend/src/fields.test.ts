import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fields,validateFields,sameEvidence,normalizeValue} from './fields.js';
import {parsePdf} from './pdf.js';
const f=(file:string)=>readFile(new URL('../../fixtures/documents/'+file,import.meta.url));
test('missing fields and invented evidence become gaps',()=>{
 const result=validateFields(fields.invoice,{fields:[{field:'invoice_number',value:'123',evidence:'made up',reason:null}]},'Invoice number: 123');
 assert.equal(result.length,5);assert(result.every(x=>x.extracted_value===null));assert.match(result[0].gap_reason!,/verbatim/);
});
test('exact quote accepted; whitespace only relaxed when comparing versions',()=>{
 assert(sameEvidence('Total Due:  $5','Total Due:\n$5'));assert(!sameEvidence('Total Due: $5','Total Due: $6'));assert(!sameEvidence(null,null));
 const [r]=validateFields([{field:'total',type:'money'}],{fields:[{field:'total',value:'USD 5.00',evidence:'Total Due: $5',reason:null}]},'Total Due:  $5');assert.equal(r.extracted_value,null);
});
test('date and money validation',()=>{assert.equal(normalizeValue('date','2025-02-30'),null);assert.equal(normalizeValue('money','USD 5230.29'),'USD 5230.29');assert.equal(normalizeValue('money','5230.29'),null);});
test('actual revised invoice: exactly three quotes unchanged',async()=>{
 const a=await parsePdf(await f('invoice-001.pdf'));const b=await parsePdf(await f('invoice-001.v2.pdf'));
 const quotes=['Invoice Number: INV-2025-0847','Issue Date: 2025-09-14','MERIDIAN OFFICE SUPPLIES LLC','Due Date: 2025-10-14',a.match(/Total Due:[^\n]+/)![0]];
 assert(quotes.every(q=>a.includes(q)));assert.equal(quotes.filter(q=>b.includes(q)).length,3);
});
test('report has no household income evidence',async()=>{const text=await parsePdf(await f('market-report-excerpt-001.pdf'));assert(!/household income/i.test(text));});

test('duplicate fields are rejected and reported gaps retain their reason',()=>{
 const result=validateFields(fields.invoice,{fields:[{field:'invoice_number',value:'A',evidence:'Invoice A',reason:null},{field:'invoice_number',value:'A',evidence:'Invoice A',reason:null},{field:'due_date',value:null,evidence:null,reason:'Not stated'}]},'Invoice A');
 assert.match(result[0].gap_reason!,/Duplicate/);assert.equal(result.find(x=>x.field==='due_date')?.gap_reason,'Not stated');
});

test('Upstash TCP TLS URL is parsed and HTTPS REST URL is rejected',async()=>{
 const {redisConnection}=await import('./redis.js');
 const original=process.env.REDIS_URL;
 try{
  process.env.REDIS_URL='rediss://default:pass%40word@sample.upstash.io:6379';
  const connection=redisConnection();
  assert.equal(connection.host,'sample.upstash.io');
  assert.equal(connection.password,'pass@word');
  assert.equal(connection.tls?.servername,'sample.upstash.io');
  process.env.REDIS_URL='https://sample.upstash.io';
  assert.throws(redisConnection,/TCP URL/);
 }finally{if(original===undefined)delete process.env.REDIS_URL;else process.env.REDIS_URL=original;}
});
