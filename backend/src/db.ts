import dotenv from 'dotenv';
import {fileURLToPath} from 'node:url';
import {PrismaPg} from '@prisma/adapter-pg';
import {PrismaClient} from './generated/prisma/client.js';
import type {Prisma} from './generated/prisma/client.js';
dotenv.config({path:fileURLToPath(new URL('../../.env',import.meta.url))});
if(!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not configured');
const adapter=new PrismaPg({connectionString:process.env.DATABASE_URL,max:5,connectionTimeoutMillis:15000});
export const prisma=new PrismaClient({adapter,transactionOptions:{maxWait:15000,timeout:20000}});
export type Tx=Prisma.TransactionClient;
// Lock the parent before any version/review mutation. Tagged SQL binds parameters safely.
export async function lockDocument(c:Tx,id:string){
  const rows=await c.$queryRaw<{id:string}[]>`SELECT id FROM documents WHERE id=${id} FOR UPDATE`;
  return rows.length>0;
}
export const versionMeta={id:true,document_id:true,version:true,status:true,error:true,created_at:true} as const;
