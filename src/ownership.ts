import { Body,Controller,Delete,Get,Patch,HttpException,HttpStatus,Injectable,Param,Post,Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { scoped,controlDb } from './database.js';
import { IdentityService,type Actor } from './identity.js';
import { requireScope } from './scope.js';

const uuid=z.uuid();
const bad=()=>new HttpException('Invalid request',HttpStatus.BAD_REQUEST);
const denied=()=>new HttpException('Access denied',HttpStatus.FORBIDDEN);
const missing=()=>new HttpException('Record not found',HttpStatus.NOT_FOUND);
const calculatorInput=z.object({plantId:uuid.nullable(),title:z.string().trim().min(1).max(120),
  calculatorKey:z.string().regex(/^[a-z][a-z0-9_]{1,63}$/),
  inputs:z.record(z.string(),z.unknown()),result:z.record(z.string(),z.unknown())}).strict();
const embeddedUuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function rejectEmbeddedResourceIds(...values:unknown[]){
  const pending=[...values];let examined=0;
  while(pending.length){
    if(++examined>10000) throw bad();
    const value=pending.pop();
    if(typeof value==='string'&&embeddedUuid.test(value)) throw bad();
    if(Array.isArray(value)) pending.push(...value);
    else if(value&&typeof value==='object'){
      for(const [key,item] of Object.entries(value)){pending.push(key,item);}
    }
  }
}
const tables={inspections:'app.inspections',uploads:'app.uploads',jobs:'app.jobs',
  calculations:'app.saved_calculations',activity:'app.workspace_activity'} as const;
const staffTables={...tables,wallets:'app.wallets',credit_ledger:'app.credit_ledger',
  deletion_requests:'app.deletion_requests'} as const;

@Injectable()
export class OwnershipService {
  private async selected(db:PoolClient,actor:Actor,workspaceId:string){
    await requireScope(db,actor,workspaceId,'workspace_read');
  }
  async workspace(actor:Actor,workspaceId:string){if(!uuid.safeParse(workspaceId).success) throw bad();
    return scoped(actor,async db=>{
      await this.selected(db,actor,workspaceId);
      const workspace=await db.query(`select w.id,w.kind,w.name,w.timezone,m.role
        from app.workspaces w join app.memberships m on m.workspace_id=w.id
        where w.id=$1 and m.user_id=$2 and m.active`,[workspaceId,actor.userId]);
      if(!workspace.rows.length) throw denied();
      const plants=await db.query(`select id,branch_id,name from app.plants where workspace_id=$1 order by name`,[workspaceId]);
      const wallet=await db.query('select id from app.wallets where workspace_id=$1',[workspaceId]);
      return {workspace:workspace.rows[0],plants:plants.rows,walletId:wallet.rows[0]?.id??null};
    });}
  async list(actor:Actor,workspaceId:string){if(!uuid.safeParse(workspaceId).success) throw bad();
    return scoped(actor,async db=>{
      await this.selected(db,actor,workspaceId);
      const workspace=await db.query('select id from app.workspaces where id=$1',[workspaceId]);
      if(!workspace.rows.length) throw denied();
      const inspections=await db.query(`select id,workspace_id,plant_id,created_by,state,created_at
        from app.inspections where workspace_id=$1 order by created_at desc,id desc limit 100`,[workspaceId]);
      const uploads=await db.query(`select id,workspace_id,plant_id,created_by,inspection_id,state,created_at
        from app.uploads where workspace_id=$1 order by created_at desc,id desc limit 100`,[workspaceId]);
      const jobs=await db.query(`select id,workspace_id,plant_id,created_by,inspection_id,state,created_at
        from app.jobs where workspace_id=$1 order by created_at desc,id desc limit 100`,[workspaceId]);
      const calculations=await db.query(`select id,workspace_id,plant_id,created_by,title,calculator_key,result_source,created_at
        from app.saved_calculations where workspace_id=$1 and deleted_at is null
        order by created_at desc,id desc limit 100`,[workspaceId]);
      const activity=await db.query(`select id,workspace_id,plant_id,created_by,action,record_type,record_id,created_at
        from app.workspace_activity where workspace_id=$1 order by created_at desc,id desc limit 100`,[workspaceId]);
      return {inspections:inspections.rows,uploads:uploads.rows,jobs:jobs.rows,
        calculations:calculations.rows,activity:activity.rows};
    });}
  async record(actor:Actor,workspaceId:string,kind:string,id:string){
    if(!uuid.safeParse(workspaceId).success||!uuid.safeParse(id).success||!(kind in tables)) throw bad();
    const table=tables[kind as keyof typeof tables];
    return scoped(actor,async db=>{
      await this.selected(db,actor,workspaceId);
      const active=kind==='calculations'?' and deleted_at is null':'';
      const columns=kind==='uploads'?'id,workspace_id,plant_id,inspection_id,created_by,state,expected_mime,expected_bytes,actual_mime,actual_bytes,width,height,created_at,verified_at':'*';
      const row=await db.query(`select ${columns} from ${table} where workspace_id=$1 and id=$2${active}`,[workspaceId,id]);
      if(!row.rows.length) throw missing();return row.rows[0];
    });}
  async save(actor:Actor,workspaceId:string,raw:unknown){
    if(!uuid.safeParse(workspaceId).success) throw bad();const parsed=calculatorInput.safeParse(raw);
    if(!parsed.success) throw bad();const v=parsed.data;
    rejectEmbeddedResourceIds(v.inputs,v.result);
    if(JSON.stringify(v.inputs).length>65536||JSON.stringify(v.result).length>65536) throw bad();
    return scoped(actor,async db=>{
      await this.selected(db,actor,workspaceId);
      const allowed=await db.query<{allowed:boolean}>('select app.can_create_work($1,$2) as allowed',
        [workspaceId,v.plantId]);if(!allowed.rows[0]?.allowed) throw denied();
      const saved=await db.query<{id:string}>(`insert into app.saved_calculations
        (workspace_id,plant_id,created_by,title,calculator_key,inputs,result)
        values($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) returning id`,
        [workspaceId,v.plantId,actor.userId,v.title,v.calculatorKey,JSON.stringify(v.inputs),JSON.stringify(v.result)]);
      await db.query(`insert into app.workspace_activity
        (workspace_id,plant_id,created_by,action,record_type,record_id)
        values($1,$2,$3,'calculation_saved','saved_calculation',$4)`,
        [workspaceId,v.plantId,actor.userId,saved.rows[0].id]);
      return {id:saved.rows[0].id,workspaceId,plantId:v.plantId};
    });}
  async createDraft(actor:Actor,workspaceId:string,raw:unknown){
    if(!uuid.safeParse(workspaceId).success) throw bad();
    const data=z.object({plantId:uuid.nullable()}).strict().safeParse(raw);if(!data.success) throw bad();
    return scoped(actor,async db=>{
      await this.selected(db,actor,workspaceId);
      const allowed=await db.query<{allowed:boolean}>('select app.can_create_work($1,$2) allowed',
        [workspaceId,data.data.plantId]);if(!allowed.rows[0]?.allowed) throw denied();
      const draft=await db.query<{id:string}>(`insert into app.inspections(workspace_id,plant_id,created_by)
        values($1,$2,$3) returning id`,[workspaceId,data.data.plantId,actor.userId]);
      await db.query(`insert into app.workspace_activity
        (workspace_id,plant_id,created_by,action,record_type,record_id)
        values($1,$2,$3,'inspection_draft_created','inspection',$4)`,
        [workspaceId,data.data.plantId,actor.userId,draft.rows[0].id]);
      return {id:draft.rows[0].id,workspaceId,plantId:data.data.plantId,state:'draft'};
    });}
  async removeCalculation(actor:Actor,workspaceId:string,id:string){
    if(!uuid.safeParse(workspaceId).success||!uuid.safeParse(id).success) throw bad();
    return scoped(actor,async db=>{
      await this.selected(db,actor,workspaceId);
      const old=await db.query<{plant_id:string|null}>(`select plant_id from app.saved_calculations
        where workspace_id=$1 and id=$2 and created_by=$3 and deleted_at is null for update`,
        [workspaceId,id,actor.userId]);if(!old.rows.length) throw missing();
      const changed=await db.query(`update app.saved_calculations set deleted_at=now()
        where workspace_id=$1 and id=$2 and created_by=$3 and deleted_at is null`,[workspaceId,id,actor.userId]);
      if(changed.rowCount!==1) throw missing();
      await db.query(`insert into app.workspace_activity
        (workspace_id,plant_id,created_by,action,record_type,record_id)
        values($1,$2,$3,'calculation_removed','saved_calculation',$4)`,
        [workspaceId,old.rows[0].plant_id,actor.userId,id]);
      return {status:'removed'};
    });}
  async researchPermission(actor:Actor,workspaceId:string){if(!uuid.safeParse(workspaceId).success) throw bad();
    return scoped(actor,async db=>{
      await this.selected(db,actor,workspaceId);
      const owner=await db.query<{allowed:boolean}>('select app.is_personal_owner($1) allowed',[workspaceId]);
      if(!owner.rows[0]?.allowed) throw denied();
      const row=await db.query<{allowed:boolean}>('select allowed from app.personal_research_permissions where workspace_id=$1',[workspaceId]);
      return {workspaceId,allowed:row.rows[0]?.allowed??false};
    });}
  async setResearchPermission(actor:Actor,workspaceId:string,raw:unknown){
    if(!uuid.safeParse(workspaceId).success) throw bad();const data=z.object({allowed:z.boolean()}).safeParse(raw);
    if(!data.success) throw bad();return scoped(actor,async db=>{
      await this.selected(db,actor,workspaceId);
      const owner=await db.query<{allowed:boolean}>('select app.is_personal_owner($1) allowed',[workspaceId]);
      if(!owner.rows[0]?.allowed) throw denied();
      await db.query(`insert into app.personal_research_permissions(workspace_id,allowed,changed_by)
        values($1,$2,$3) on conflict(workspace_id) do update set
        allowed=excluded.allowed,changed_by=excluded.changed_by,changed_at=now()`,
        [workspaceId,data.data.allowed,actor.userId]);
      await db.query(`insert into app.workspace_activity
        (workspace_id,created_by,action,record_type,record_id,details)
        values($1,$2,'research_permission_updated','workspace',$1,$3::jsonb)`,
        [workspaceId,actor.userId,JSON.stringify({allowed:data.data.allowed})]);
      return {workspaceId,allowed:data.data.allowed};
    });}
  async deletionRequests(actor:Actor,workspaceId:string){if(!uuid.safeParse(workspaceId).success) throw bad();
    return scoped(actor,async db=>{
      await this.selected(db,actor,workspaceId);
      const owner=await db.query<{allowed:boolean}>('select app.is_personal_owner($1) allowed',[workspaceId]);
      if(!owner.rows[0]?.allowed) throw denied();
      const result=await db.query(`select id,workspace_id,reason,state,created_at from app.deletion_requests
        where workspace_id=$1 order by created_at desc limit 100`,[workspaceId]);return {requests:result.rows};
    });}
  async requestDeletion(actor:Actor,workspaceId:string,raw:unknown){
    if(!uuid.safeParse(workspaceId).success) throw bad();const data=z.object({reason:z.string().trim().min(1).max(500)}).safeParse(raw);
    if(!data.success) throw bad();return scoped(actor,async db=>{
      await this.selected(db,actor,workspaceId);
      const owner=await db.query<{allowed:boolean}>('select app.is_personal_owner($1) allowed',[workspaceId]);
      if(!owner.rows[0]?.allowed) throw denied();
      const row=await db.query<{id:string}>(`insert into app.deletion_requests(workspace_id,created_by,reason)
        values($1,$2,$3) returning id`,[workspaceId,actor.userId,data.data.reason]);
      await db.query(`insert into app.workspace_activity
        (workspace_id,created_by,action,record_type,record_id)
        values($1,$2,'deletion_requested','deletion_request',$3)`,[workspaceId,actor.userId,row.rows[0].id]);
      return {id:row.rows[0].id,state:'requested'};
    });}
  async staffRecords(actor:Actor,workspaceId:string,reason:string){
    if(!uuid.safeParse(workspaceId).success||!reason.trim()||reason.length>500) throw bad();
    const db=await controlDb().connect();try {await db.query('begin');
      const exists=await db.query('select id from app.workspaces where id=$1',[workspaceId]);if(!exists.rows.length) throw missing();
      await db.query(`insert into app.audit_events(actor_id,action,target_id,reason)
        values($1,'access_workspace_records',$2,$3)`,[actor.userId,workspaceId,reason.trim()]);
      const records=await db.query(`select 'inspection' as record_type,id,workspace_id,plant_id,created_by,created_at
        from app.inspections where workspace_id=$1
        union all select 'upload',id,workspace_id,plant_id,created_by,created_at
        from app.uploads where workspace_id=$1
        union all select 'job',id,workspace_id,plant_id,created_by,created_at
        from app.jobs where workspace_id=$1
        union all select 'saved_calculation',id,workspace_id,plant_id,created_by,created_at
        from app.saved_calculations where workspace_id=$1
        union all select 'activity',id,workspace_id,plant_id,created_by,created_at
        from app.workspace_activity where workspace_id=$1
        union all select 'deletion_request',id,workspace_id,null::uuid,created_by,created_at
        from app.deletion_requests where workspace_id=$1
        order by created_at desc limit 200`,[workspaceId]);
      await db.query('commit');return {records:records.rows};
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}}
  async staffRecord(actor:Actor,workspaceId:string,kind:string,id:string,reason:string){
    if(!uuid.safeParse(workspaceId).success||!uuid.safeParse(id).success||!(kind in staffTables)
      ||!reason.trim()||reason.length>500) throw bad();
    const table=staffTables[kind as keyof typeof staffTables];
    const db=await controlDb().connect();try {await db.query('begin');
      const row=await db.query(`select * from ${table} where workspace_id=$1 and id=$2`,[workspaceId,id]);
      if(!row.rows.length) throw missing();
      await db.query(`insert into app.audit_events(actor_id,action,target_id,reason,details)
        values($1,'access_workspace_record',$2,$3,$4)`,
        [actor.userId,id,reason.trim(),JSON.stringify({workspaceId,kind})]);
      await db.query('commit');return row.rows[0];
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}}
}

@Controller('v1')
export class OwnershipController {
  constructor(private readonly identity:IdentityService,private readonly ownership:OwnershipService){}
  @Get('workspaces/:workspaceId') async workspace(@Req() req:FastifyRequest,@Param('workspaceId') workspaceId:string){
    return this.ownership.workspace(await this.identity.actor(req),workspaceId);}
  @Get('workspaces/:workspaceId/records') async list(@Req() req:FastifyRequest,@Param('workspaceId') workspaceId:string){
    return this.ownership.list(await this.identity.actor(req),workspaceId);}
  @Get('workspaces/:workspaceId/records/:kind/:id') async record(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Param('kind') kind:string,@Param('id') id:string){
    return this.ownership.record(await this.identity.actor(req),workspaceId,kind,id);}
  @Post('workspaces/:workspaceId/calculations') async save(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Body() body:unknown){
    return this.ownership.save(await this.identity.actor(req),workspaceId,body);}
  @Post('workspaces/:workspaceId/drafts') async createDraft(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Body() body:unknown){
    return this.ownership.createDraft(await this.identity.actor(req),workspaceId,body);}
  @Delete('workspaces/:workspaceId/calculations/:id') async remove(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Param('id') id:string){
    return this.ownership.removeCalculation(await this.identity.actor(req),workspaceId,id);}
  @Get('workspaces/:workspaceId/research-permission') async researchPermission(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string){return this.ownership.researchPermission(await this.identity.actor(req),workspaceId);}
  @Patch('workspaces/:workspaceId/research-permission') async setResearchPermission(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Body() body:unknown){
    return this.ownership.setResearchPermission(await this.identity.actor(req),workspaceId,body);}
  @Get('workspaces/:workspaceId/deletion-requests') async deletionRequests(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string){return this.ownership.deletionRequests(await this.identity.actor(req),workspaceId);}
  @Post('workspaces/:workspaceId/deletion-requests') async requestDeletion(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Body() body:unknown){
    return this.ownership.requestDeletion(await this.identity.actor(req),workspaceId,body);}
  @Post('staff/workspaces/:workspaceId/records/access') async staffRecords(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Body() body:unknown){
    const actor=await this.identity.actor(req);
    if(await this.identity.requireStaff(actor)!=='admin') throw denied();
    const parsed=z.object({reason:z.string().trim().min(1).max(500)}).safeParse(body);if(!parsed.success) throw bad();
    return this.ownership.staffRecords(actor,workspaceId,parsed.data.reason);}
  @Post('staff/workspaces/:workspaceId/records/:kind/:id/access') async staffRecord(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Param('kind') kind:string,@Param('id') id:string,@Body() body:unknown){
    const actor=await this.identity.actor(req);
    if(await this.identity.requireStaff(actor)!=='admin') throw denied();
    const parsed=z.object({reason:z.string().trim().min(1).max(500)}).safeParse(body);if(!parsed.success) throw bad();
    return this.ownership.staffRecord(actor,workspaceId,kind,id,parsed.data.reason);}
}
