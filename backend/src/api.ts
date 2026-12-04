import express from 'express';
import cors from 'cors';
import multer from 'multer';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {prisma,lockDocument,versionMeta} from './db.js';
import {normalizeValue,type FieldType} from './fields.js';
const documentType=z.enum(['invoice','lease','market_report']);
const app=express();
app.use(cors({origin:process.env.FRONTEND_ORIGIN||'http://localhost:3000'}));
app.use(express.json({limit:'32kb'}));
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1,fields:5}}).single('file');
class HttpError extends Error {constructor(public status:number,message:string){super(message);}}
function pdfFile(file:Express.Multer.File|undefined){
 if(!file||file.buffer.subarray(0,5).toString()!=='%PDF-')throw new HttpError(400,'A PDF file is required');
 return new Uint8Array(file.buffer);
}
type ReviewSummary={status:string;carried_from:string|null};
function progress(values:{review:ReviewSummary|null}[]){
 const p={pending:0,approved:0,corrected:0,carried_over:0,total:values.length};
 for(const {review} of values){if(!review)p.pending++;else if(review.carried_from)p.carried_over++;else if(review.status==='approved')p.approved++;else p.corrected++;}
 return p;
}
const reviewSelect={status:true,carried_from:true} as const;
app.get('/documents',async(_req,res)=>{
 const docs=await prisma.document.findMany({orderBy:{created_at:'desc'},include:{versions:{orderBy:{version:'desc'},take:1,select:{...versionMeta,values:{select:{review:{select:reviewSelect}}}}}}});
 res.json(docs.flatMap(({versions,...doc})=>{const v=versions[0];return v?[{...doc,version_id:v.id,version:v.version,status:v.status,error:v.error,...progress(v.values)}]:[];}));
});
app.post('/documents',upload,async(req,res)=>{
 const pdf=pdfFile(req.file);const type=documentType.parse(req.body.type);const title=z.string().trim().min(1).max(200).parse(req.body.title||req.file!.originalname);const id=randomUUID();
 const version=await prisma.$transaction(async c=>{
  await c.document.create({data:{id,type,title}});
  return c.documentVersion.create({data:{document_id:id,version:1,pdf},select:versionMeta});
 });res.status(202).json({id,version});
});
app.post('/documents/:id/versions', upload, async (req, res) => {

    const pdf = pdfFile(req.file);

    const id = z.string().min(1).parse(req.params.id);

    const version = await prisma.$transaction(async (c) => {

        if (!await lockDocument(c, id)) {
            throw new HttpError(404, 'Document not found');
        }

        const old = await c.documentVersion.findFirstOrThrow({
            where: {
                document_id: id
            },
            orderBy: {
                version: 'desc'
            },
            select: versionMeta
        });

        if (['queued', 'extracting'].includes(old.status)) {
            throw new HttpError(
                409,
                'Wait for current extraction to finish'
            );
        }

        return c.documentVersion.create({
            data: {
                document_id: id,
                version: old.version + 1,
                pdf
            },
            select: versionMeta
        });
    });

    res.status(202).json({ id, version });
});
app.get('/documents/:id',async(req,res)=>{
 const detail=await prisma.$transaction(async c=>{
  const doc=await c.document.findUnique({where:{id:req.params.id}});if(!doc)throw new HttpError(404,'Document not found');
  const versions=await c.documentVersion.findMany({where:{document_id:doc.id},orderBy:{version:'desc'},select:versionMeta});
  const requested=req.query.version===undefined?versions[0]:versions.find(v=>String(v.version)===req.query.version);if(!requested)throw new HttpError(404,'Version not found');
  const version=await c.documentVersion.findUniqueOrThrow({where:{id:requested.id},select:{...versionMeta,parsed_text:true}});
  const rows=await c.extractedValue.findMany({where:{version_id:version.id},orderBy:{field:'asc'},include:{review:true,previous_value:{include:{review:true,version:{select:{version:true}}}}}});
  const values=rows.map(({review,previous_value:p,...value})=>({...value,review_status:review?.status??null,reviewed_value:review?.reviewed_value??null,note:review?.note??null,carried_from:review?.carried_from??null,revision:review?.revision??0,previous:p?{id:p.id,version:p.version.version,extracted_value:p.extracted_value,evidence:p.evidence,gap_reason:p.gap_reason,review_status:p.review?.status??null,reviewed_value:p.review?.reviewed_value??null,note:p.review?.note??null}:null}));
  return {document:doc,current_version:versions[0].version,version,versions,values,progress:progress(rows)};
 },{isolationLevel:'RepeatableRead'});res.json(detail);
});
app.get('/documents/:id/progress',async(req,res)=>{
 const v=await prisma.documentVersion.findFirst({where:{document_id:req.params.id},orderBy:{version:'desc'},select:{version:true,status:true,values:{select:{review:{select:reviewSelect}}}}});
 if(!v)throw new HttpError(404,'Document not found');res.json({version:v.version,status:v.status,...progress(v.values)});
});
app.post('/documents/:id/retry',async(req,res)=>{
 const version=await prisma.$transaction(async c=>{
  if(!await lockDocument(c,req.params.id))throw new HttpError(404,'Document not found');
  const v=await c.documentVersion.findFirstOrThrow({where:{document_id:req.params.id},orderBy:{version:'desc'},select:versionMeta});
  if(v.status!=='failed')throw new HttpError(409,'Only failed versions can be retried');
  return c.documentVersion.update({where:{id:v.id},data:{status:'queued',generation:{increment:1},run_token:null,lease_until:null,error:null},select:versionMeta});
 });res.status(202).json({version});
});
const reviewInput=z.object({action:z.enum(['approve','correct']),value:z.string().max(500).optional(),note:z.string().max(2000).optional(),revision:z.number().int().nonnegative()});
app.post('/values/:id/review',async(req,res)=>{
 const body=reviewInput.parse(req.body);
 if(!z.string().uuid().safeParse(req.params.id).success)throw new HttpError(404,'Value not found');
 const review=await prisma.$transaction(async c=>{
  const parent=await c.extractedValue.findUnique({where:{id:req.params.id},select:{version:{select:{document_id:true}}}});if(!parent)throw new HttpError(404,'Value not found');
  const id=parent.version.document_id;
  await lockDocument(c,id);
  const value=await c.extractedValue.findUniqueOrThrow({where:{id:req.params.id},include:{review:true,version:{select:versionMeta}}});
  const latest=await c.documentVersion.findFirstOrThrow({where:{document_id:id},orderBy:{version:'desc'},select:{id:true}});
  if(value.version.id!==latest.id||value.version.status!=='extracted')throw new HttpError(409,'Historical versions are read-only');
  if((value.review?.revision??0)!==body.revision)throw new HttpError(409,'Review changed; refresh and retry');
  const reviewed=body.action==='approve'?value.extracted_value:normalizeValue(value.field_type as FieldType,body.value||'');
  if(reviewed===null)throw new HttpError(400,'A valid value is required; gaps cannot be approved');
  const data={status:body.action==='approve'?'approved':'corrected',reviewed_value:reviewed,note:body.note||null};
  return c.review.upsert({where:{value_id:value.id},create:{value_id:value.id,...data},update:{...data,carried_from:null,revision:{increment:1},reviewed_at:new Date()}});
 });res.json(review);
});
app.use((err:unknown,_req:express.Request,res:express.Response,_next:express.NextFunction)=>{
 if(err instanceof HttpError){res.status(err.status).json({error:err.message});return;}
 if(err instanceof z.ZodError||err instanceof multer.MulterError){res.status(400).json({error:err.message});return;}
 console.error(err);res.status(500).json({error:'Internal server error'});
});
const server=app.listen(Number(process.env.PORT||4000),()=>console.log('API listening'));
function shutdown(){server.close(()=>void prisma.$disconnect());}
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
