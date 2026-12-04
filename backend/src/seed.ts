import {readFile} from 'node:fs/promises';
import {prisma} from './db.js';
const root=new URL('../../fixtures/',import.meta.url);
try{
 const documents=JSON.parse(await readFile(new URL('documents.json',root),'utf8'));
 for(const d of documents){
  const first=d.versions.find((v:{version:number})=>v.version===1);
  const pdf=await readFile(new URL(first.file,root));
  await prisma.$transaction(async c=>{
   await c.document.upsert({where:{id:d.id},create:{id:d.id,type:d.type,title:d.title},update:{}});
   await c.documentVersion.upsert({where:{document_id_version:{document_id:d.id,version:1}},create:{document_id:d.id,version:1,pdf:new Uint8Array(pdf)},update:{}});
  });
 }
 console.log('Seeded three version-1 documents');
}finally{await prisma.$disconnect();}
