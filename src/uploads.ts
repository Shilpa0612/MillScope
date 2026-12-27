import { createHash,randomUUID } from 'node:crypto';
import { Body,Controller,Get,Header,HttpException,HttpStatus,Injectable,Param,Post,Req,Res } from '@nestjs/common';
import type { FastifyReply,FastifyRequest } from 'fastify';
import sharp from 'sharp';
import { z } from 'zod';
import { scoped,controlDb } from './database.js';
import { IdentityService,type Actor } from './identity.js';
import { requireScope } from './scope.js';
import { StorageGateway } from './storage.js';

const uuid=z.uuid();
const mime=z.enum(['image/jpeg','image/png','image/webp']);
const bad=()=>new HttpException('Invalid request',HttpStatus.BAD_REQUEST);
const denied=()=>new HttpException('Access denied',HttpStatus.FORBIDDEN);
const missing=()=>new HttpException('Upload not found',HttpStatus.NOT_FOUND);
type Policy={intent_ttl_seconds:number;download_ttl_seconds:number;max_bytes:number;
  min_dimension:number;max_pixels:number};
type UploadRow={id:string;workspace_id:string;plant_id:string|null;inspection_id:string|null;
  created_by:string;storage_key:string;state:string;expected_mime:string|null;expected_bytes:number|null;
  intent_expires_at:Date;download_requires_mediation:boolean;actual_mime:string|null;
  actual_bytes:number|null;content_sha256:string|null;width:number|null;height:number|null};

export async function inspectImage(bytes:Buffer,expectedMime:string,expectedBytes:number,policy:Policy){
  if(bytes.length!==expectedBytes||bytes.length<1||bytes.length>policy.max_bytes)
    throw new HttpException('Uploaded file size does not match the intent',HttpStatus.UNPROCESSABLE_ENTITY);
  let metadata:sharp.Metadata;
  try {metadata=await sharp(bytes,{limitInputPixels:policy.max_pixels,failOn:'error'}).metadata();}
  catch {throw new HttpException('Unsupported or damaged image',HttpStatus.UNPROCESSABLE_ENTITY);}
  const actualMime=metadata.format==='jpeg'?'image/jpeg':metadata.format==='png'?'image/png':
    metadata.format==='webp'?'image/webp':null;
  if(!actualMime||actualMime!==expectedMime||!metadata.width||!metadata.height||
    metadata.width<policy.min_dimension||metadata.height<policy.min_dimension||
    metadata.width*metadata.height>policy.max_pixels||(metadata.pages??1)>1)
    throw new HttpException('Image type or dimensions are unsupported',HttpStatus.UNPROCESSABLE_ENTITY);
  try {await sharp(bytes,{limitInputPixels:policy.max_pixels,failOn:'error'}).resize(1,1).toBuffer();}
  catch {throw new HttpException('Damaged image',HttpStatus.UNPROCESSABLE_ENTITY);}
  return {actualMime,actualBytes:bytes.length,width:metadata.width,height:metadata.height};
}

@Injectable()
export class UploadService {
  constructor(private readonly storage:StorageGateway){}
  private async policy(){const row=await controlDb().query<Policy>(`select intent_ttl_seconds,download_ttl_seconds,
    max_bytes,min_dimension,max_pixels from app.storage_policies where id=1`);
    if(!row.rows.length) throw new Error('Storage policy missing');return row.rows[0];}
  private async ownPending(actor:Actor,workspaceId:string,id:string){
    return scoped(actor,async db=>{
      await requireScope(db,actor,workspaceId,'workspace_read');
      const found=await db.query<UploadRow>(`select id,workspace_id,plant_id,inspection_id,created_by,
        storage_key,state,expected_mime,expected_bytes,intent_expires_at,
        download_requires_mediation,actual_mime,actual_bytes,content_sha256,width,height
        from app.uploads where workspace_id=$1 and id=$2`,[workspaceId,id]);
      const row=found.rows[0];if(!row) throw missing();
      if(row.created_by!==actor.userId) throw denied();
      await requireScope(db,actor,workspaceId,'create_work',row.plant_id);
      return row;
    });}
  private async visible(actor:Actor,workspaceId:string,id:string){
    return scoped(actor,async db=>{
      await requireScope(db,actor,workspaceId,'workspace_read');
      const found=await db.query<UploadRow>(`select id,workspace_id,plant_id,inspection_id,created_by,
        storage_key,state,expected_mime,expected_bytes,intent_expires_at,
        download_requires_mediation,actual_mime,actual_bytes,content_sha256,width,height
        from app.uploads where workspace_id=$1 and id=$2 and state='verified'`,[workspaceId,id]);
      const row=found.rows[0];if(!row) throw missing();
      await requireScope(db,actor,workspaceId,'read_work',row.plant_id,row.created_by);
      return row;
    });}
  async intent(actor:Actor,workspaceId:string,raw:unknown){
    if(!uuid.safeParse(workspaceId).success) throw bad();
    const data=z.object({plantId:uuid.nullable(),inspectionId:uuid,mime:mime,bytes:z.number().int().positive()}).strict().safeParse(raw);
    if(!data.success) throw bad();const v=data.data;const policy=await this.policy();
    if(v.bytes>policy.max_bytes) throw bad();
    const id=randomUUID();const path=`workspaces/${workspaceId}/uploads/${id}/original`;
    await scoped(actor,async db=>{
      await requireScope(db,actor,workspaceId,'create_work',v.plantId);
      const inspection=await db.query(`select 1 from app.inspections where workspace_id=$1 and id=$2
        and plant_id is not distinct from $3::uuid and created_by=$4 and state='draft'`,
        [workspaceId,v.inspectionId,v.plantId,actor.userId]);
      if(!inspection.rows.length) throw denied();
      await db.query(`insert into app.uploads(id,workspace_id,plant_id,created_by,inspection_id,
        storage_key,expected_mime,expected_bytes,intent_expires_at)
        values($1,$2,$3,$4,$5,$6,$7,$8,now()+make_interval(secs=>$9))`,
        [id,workspaceId,v.plantId,actor.userId,v.inspectionId,path,v.mime,v.bytes,policy.intent_ttl_seconds]);
    });
    return this.uploadLink(actor,workspaceId,id);
  }
  async uploadLink(actor:Actor,workspaceId:string,id:string){
    if(!uuid.safeParse(workspaceId).success||!uuid.safeParse(id).success) throw bad();
    const row=await this.ownPending(actor,workspaceId,id);
    if(row.state!=='pending'||row.intent_expires_at<=new Date()) throw new HttpException('Upload intent expired',HttpStatus.CONFLICT);
    const uploadUrl=await this.storage.signedUpload(row.storage_key);
    await scoped(actor,async db=>{
      await requireScope(db,actor,workspaceId,'create_work',row.plant_id);
      const updated=await db.query(`update app.uploads set signed_upload_expires_at=now()+interval '2 hours'
        where workspace_id=$1 and id=$2 and created_by=$3 and state='pending' and intent_expires_at>now()`,
        [workspaceId,id,actor.userId]);
      if(updated.rowCount!==1) throw new HttpException('Upload intent expired',HttpStatus.CONFLICT);
    });
    return {uploadId:id,workspaceId,uploadUrl,intentExpiresAt:row.intent_expires_at,
      signedUploadValidForSeconds:7200};
  }
  async complete(actor:Actor,workspaceId:string,id:string){
    if(!uuid.safeParse(workspaceId).success||!uuid.safeParse(id).success) throw bad();
    const row=await this.ownPending(actor,workspaceId,id);
    if(row.state==='verified') return {uploadId:id,state:'verified'};
    if(row.state!=='pending'||row.intent_expires_at<=new Date()) throw new HttpException('Upload intent expired',HttpStatus.CONFLICT);
    if(!row.expected_mime||!row.expected_bytes) throw bad();
    const bytes=await this.storage.download(row.storage_key);
    if(!bytes) throw new HttpException('Upload has not reached storage',HttpStatus.CONFLICT);
    const policy=await this.policy();
    let checked:Awaited<ReturnType<typeof inspectImage>>;
    try {checked=await inspectImage(bytes,row.expected_mime,row.expected_bytes,policy);}
    catch(error){
      const rejected=await scoped(actor,async db=>{
        await requireScope(db,actor,workspaceId,'create_work',row.plant_id);
        const changed=await db.query(`update app.uploads set state='rejected',rejected_at=now(),rejection_reason='invalid_image'
          where workspace_id=$1 and id=$2 and created_by=$3 and state='pending'`,[workspaceId,id,actor.userId]);
        return changed.rowCount===1;
      });
      if(rejected) await this.storage.remove(row.storage_key).catch(()=>undefined);
      throw error;
    }
    await scoped(actor,async db=>{
      await requireScope(db,actor,workspaceId,'create_work',row.plant_id);
      const changed=await db.query(`update app.uploads set state='verified',actual_mime=$4,
        actual_bytes=$5,width=$6,height=$7,content_sha256=$8,verified_at=now()
        where workspace_id=$1 and id=$2 and created_by=$3 and state='pending' and intent_expires_at>now()`,
        [workspaceId,id,actor.userId,checked.actualMime,checked.actualBytes,checked.width,checked.height,
          createHash('sha256').update(bytes).digest('hex')]);
      if(changed.rowCount!==1) throw new HttpException('Upload intent expired',HttpStatus.CONFLICT);
      await db.query(`insert into app.workspace_activity
        (workspace_id,plant_id,created_by,action,record_type,record_id)
        values($1,$2,$3,'upload_verified','upload',$4)`,[workspaceId,row.plant_id,actor.userId,id]);
    });
    return {uploadId:id,state:'verified',mime:checked.actualMime,bytes:checked.actualBytes,
      width:checked.width,height:checked.height};
  }
  async mediatedDownload(actor:Actor,workspaceId:string,id:string){
    if(!uuid.safeParse(workspaceId).success||!uuid.safeParse(id).success) throw bad();
    const row=await this.visible(actor,workspaceId,id);
    const bytes=await this.storage.download(row.storage_key);if(!bytes) throw missing();
    if(bytes.length!==row.actual_bytes||createHash('sha256').update(bytes).digest('hex')!==row.content_sha256)
      throw new HttpException('Stored file failed integrity check',HttpStatus.BAD_GATEWAY);
    await this.visible(actor,workspaceId,id);
    return {bytes,mime:row.actual_mime??'application/octet-stream'};
  }
  async signedDownload(actor:Actor,workspaceId:string,id:string){
    if(!uuid.safeParse(workspaceId).success||!uuid.safeParse(id).success) throw bad();
    const row=await this.visible(actor,workspaceId,id);
    if(row.download_requires_mediation) throw new HttpException('Use mediated download',HttpStatus.FORBIDDEN);
    const policy=await this.policy();
    const url=await this.storage.signedDownload(row.storage_key,policy.download_ttl_seconds);
    await this.visible(actor,workspaceId,id);
    return {url,expiresInSeconds:policy.download_ttl_seconds};
  }
  async staffDownload(actor:Actor,workspaceId:string,id:string,reason:string){
    if(!uuid.safeParse(workspaceId).success||!uuid.safeParse(id).success||!reason.trim()||reason.length>500) throw bad();
    const db=await controlDb().connect();let row:UploadRow;
    try {await db.query('begin');
      const result=await db.query<UploadRow>(`select * from app.uploads where workspace_id=$1 and id=$2 and state='verified'`,
        [workspaceId,id]);if(!result.rows.length) throw missing();row=result.rows[0];
      await db.query(`insert into app.audit_events(actor_id,action,target_id,reason,details)
        values($1,'download_original',$2,$3,$4)`,
        [actor.userId,id,reason.trim(),JSON.stringify({workspaceId})]);await db.query('commit');
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}
    const bytes=await this.storage.download(row.storage_key);if(!bytes) throw missing();
    if(bytes.length!==row.actual_bytes||createHash('sha256').update(bytes).digest('hex')!==row.content_sha256)
      throw new HttpException('Stored file failed integrity check',HttpStatus.BAD_GATEWAY);
    return {bytes,mime:row.actual_mime??'application/octet-stream'};
  }
  async cleanupExpired(actor:Actor,reason:string){
    if(!reason.trim()||reason.length>500) throw bad();
    const candidates=await controlDb().query<{id:string;storage_key:string}>(`select id,storage_key
      from app.uploads where state='pending' and intent_expires_at<now()-interval '5 minutes'
        and (signed_upload_expires_at is null or signed_upload_expires_at<now()-interval '5 minutes')
      order by intent_expires_at limit 100`);
    let removed=0;const failed:string[]=[];
    for(const candidate of candidates.rows){
      const db=await controlDb().connect();try {await db.query('begin');
        const locked=await db.query<{storage_key:string}>(`select storage_key from app.uploads where id=$1
          and state='pending' and intent_expires_at<now()-interval '5 minutes'
          and (signed_upload_expires_at is null or signed_upload_expires_at<now()-interval '5 minutes')
          for update`,[candidate.id]);
        if(!locked.rows.length){await db.query('commit');continue;}
        await this.storage.remove(locked.rows[0].storage_key);
        await db.query(`update app.uploads set state='rejected',rejected_at=now(),
          rejection_reason='intent_expired' where id=$1`,[candidate.id]);
        await db.query(`insert into app.audit_events(actor_id,action,target_id,reason)
          values($1,'cleanup_expired_upload',$2,$3)`,[actor.userId,candidate.id,reason.trim()]);
        await db.query('commit');removed++;
      }catch{await db.query('rollback');failed.push(candidate.id);}finally{db.release();}
    }
    return {removed,failed};
  }
  async getPolicy(){return this.policy();}
  async setPolicy(actor:Actor,raw:unknown){
    const data=z.object({intentTtlSeconds:z.number().int().min(60).max(3600),
      downloadTtlSeconds:z.number().int().min(1).max(300),maxBytes:z.number().int().min(1).max(16777216),
      minDimension:z.number().int().min(1).max(4096),maxPixels:z.number().int().min(1).max(36000000),
      reason:z.string().trim().min(1).max(500)}).safeParse(raw);
    if(!data.success) throw bad();const v=data.data;
    if(v.minDimension*v.minDimension>v.maxPixels) throw bad();
    const db=await controlDb().connect();
    try {await db.query('begin');
      await db.query(`update app.storage_policies set intent_ttl_seconds=$1,download_ttl_seconds=$2,
        max_bytes=$3,min_dimension=$4,max_pixels=$5,updated_by=$6,updated_at=now() where id=1`,
        [v.intentTtlSeconds,v.downloadTtlSeconds,v.maxBytes,v.minDimension,v.maxPixels,actor.userId]);
      await db.query(`insert into app.audit_events(actor_id,action,reason,details)
        values($1,'set_storage_policy',$2,$3)`,[actor.userId,v.reason,JSON.stringify(v)]);
      await db.query('commit');return {status:'updated'};
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}
  }
}

@Controller('v1')
export class UploadsController {
  constructor(private readonly identity:IdentityService,private readonly uploads:UploadService){}
  @Header('Cache-Control','private, no-store')
  @Post('workspaces/:workspaceId/uploads') async intent(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Body() body:unknown){
    return this.uploads.intent(await this.identity.actor(req),workspaceId,body);}
  @Header('Cache-Control','private, no-store')
  @Post('workspaces/:workspaceId/uploads/:id/link') async link(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Param('id') id:string){
    return this.uploads.uploadLink(await this.identity.actor(req),workspaceId,id);}
  @Post('workspaces/:workspaceId/uploads/:id/complete') async complete(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Param('id') id:string){
    return this.uploads.complete(await this.identity.actor(req),workspaceId,id);}
  @Get('workspaces/:workspaceId/uploads/:id/content') async content(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Param('id') id:string,@Res() reply:FastifyReply){
    const result=await this.uploads.mediatedDownload(await this.identity.actor(req),workspaceId,id);
    reply.header('content-type',result.mime).header('cache-control','private, no-store')
      .header('content-disposition','inline; filename="asset"').send(result.bytes);}
  @Header('Cache-Control','private, no-store')
  @Post('workspaces/:workspaceId/uploads/:id/signed-download') async signedDownload(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Param('id') id:string){
    return this.uploads.signedDownload(await this.identity.actor(req),workspaceId,id);}
  @Post('staff/workspaces/:workspaceId/uploads/:id/content') async staffContent(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Param('id') id:string,@Body() raw:unknown,@Res() reply:FastifyReply){
    const actor=await this.identity.actor(req);if(await this.identity.requireStaff(actor)!=='admin') throw denied();
    const data=z.object({reason:z.string().trim().min(1).max(500)}).safeParse(raw);if(!data.success) throw bad();
    const result=await this.uploads.staffDownload(actor,workspaceId,id,data.data.reason);
    reply.header('content-type',result.mime).header('cache-control','private, no-store')
      .header('content-disposition','inline; filename="asset"').send(result.bytes);}
  @Get('staff/storage-policy') async policy(@Req() req:FastifyRequest){
    const actor=await this.identity.actor(req);if(await this.identity.requireStaff(actor)!=='admin') throw denied();
    return this.uploads.getPolicy();}
  @Post('staff/storage-policy') async setPolicy(@Req() req:FastifyRequest,@Body() raw:unknown){
    const actor=await this.identity.actor(req);if(await this.identity.requireStaff(actor)!=='admin') throw denied();
    return this.uploads.setPolicy(actor,raw);}
  @Post('staff/storage/cleanup-expired') async cleanup(@Req() req:FastifyRequest,@Body() raw:unknown){
    const actor=await this.identity.actor(req);if(await this.identity.requireStaff(actor)!=='admin') throw denied();
    const data=z.object({reason:z.string().trim().min(1).max(500)}).safeParse(raw);if(!data.success) throw bad();
    return this.uploads.cleanupExpired(actor,data.data.reason);}
}
