import { Module,Controller,Post,Get,Put,Patch,Body,Req,Param,HttpException,HttpStatus,Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { IdentityService,type Actor } from './identity.js';
import { controlDb } from './database.js';
import { OwnershipController,OwnershipService } from './ownership.js';
import { UploadsController,UploadService } from './uploads.js';
import { StorageGateway } from './storage.js';

const bad=()=>new HttpException('Invalid request',HttpStatus.BAD_REQUEST);
const denied=()=>new HttpException('Access denied',HttpStatus.FORBIDDEN);
const uuid=z.uuid();
const label=z.string().trim().min(1).max(120);
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');

@Injectable()
export class ScopeService {
  async company(actor:Actor,raw:unknown){const input=z.object({name:label,timezone:label}).safeParse(raw);if(!input.success) throw bad();
    const db=await controlDb().connect();try {await db.query('begin');
      const w=await db.query<{id:string}>(`insert into app.workspaces(kind,name,timezone) values('company',$1,$2) returning id`,
        [input.data.name,input.data.timezone]);const id=w.rows[0].id;
      const c=await db.query<{id:string}>('insert into app.companies(workspace_id,legal_name) values($1,$2) returning id',
        [id,input.data.name]);
      await db.query('insert into app.wallets(workspace_id,created_by) values($1,$2)',
        [id,actor.userId]);
      await db.query(`insert into app.workspace_activity(workspace_id,created_by,action,record_type,record_id)
        values($1,$2,'company_created','workspace',$1)`,[id,actor.userId]);
      await db.query(`insert into app.audit_events(actor_id,action,target_id,reason) values($1,'create_company',$2,'staff setup')`,
        [actor.userId,id]);
      await db.query('commit');return {workspaceId:id,companyId:c.rows[0].id};
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}}
  async branch(actor:Actor,raw:unknown){const input=z.object({workspaceId:uuid,name:label}).safeParse(raw);
    if(!input.success) throw bad();
    const db=await controlDb().connect();try {await db.query('begin');
      const row=await db.query<{id:string}>(`insert into app.branches(company_id,workspace_id,name)
        select id,workspace_id,$2 from app.companies where workspace_id=$1 returning id`,
        [input.data.workspaceId,input.data.name]);if(!row.rows.length) throw bad();
      await db.query(`insert into app.audit_events(actor_id,action,target_id,reason) values($1,'create_branch',$2,'staff setup')`,
        [actor.userId,row.rows[0].id]);await db.query('commit');return {branchId:row.rows[0].id};
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}}
  async plant(actor:Actor,raw:unknown){const input=z.object({workspaceId:uuid,branchId:uuid,name:label}).safeParse(raw);
    if(!input.success) throw bad();
    const db=await controlDb().connect();try {await db.query('begin');
      const row=await db.query<{id:string}>(`insert into app.plants(workspace_id,branch_id,name)
        select workspace_id,id,$3 from app.branches where workspace_id=$1 and id=$2 returning id`,
        [input.data.workspaceId,input.data.branchId,input.data.name]);if(!row.rows.length) throw bad();
      await db.query(`insert into app.audit_events(actor_id,action,target_id,reason) values($1,'create_plant',$2,'staff setup')`,
        [actor.userId,row.rows[0].id]);await db.query('commit');return {plantId:row.rows[0].id};
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}}
  async invite(actor:Actor,raw:unknown,identity:IdentityService){
    const input=z.object({workspaceId:uuid,email:z.email(),role:z.enum(['company_member','plant_lead','company_admin']),
      plantIds:z.array(uuid).max(100),expiresInHours:z.number().int().min(1).max(720)}).safeParse(raw);
    if(!input.success) throw bad();const v=input.data;
    const workspace=await controlDb().query("select 1 from app.workspaces where id=$1 and kind='company'",[v.workspaceId]);
    if(!workspace.rows.length) throw bad();
    if(v.role!=='company_admin'&&!v.plantIds.length) throw bad();
    const unique=[...new Set(v.plantIds)];
    const found=await controlDb().query<{id:string}>('select id from app.plants where workspace_id=$1 and id=any($2::uuid[])',
      [v.workspaceId,unique]);if(found.rows.length!==unique.length) throw bad();
    const secret=await identity.inviteSecret();
    const db=await controlDb().connect();try {await db.query('begin');
      await db.query('select pg_advisory_xact_lock(hashtext($1))',[`${v.workspaceId}:${v.email.toLowerCase()}`]);
      await db.query(`update app.invitations set consumed_at=now() where workspace_id=$1 and recipient_email=$2 and consumed_at is null`,
        [v.workspaceId,v.email.toLowerCase()]);
      const row=await db.query<{id:string}>(`insert into app.invitations(workspace_id,recipient_email,role,plant_ids,secret_hash,expires_at,created_by)
        values($1,$2,$3,$4,$5,now()+make_interval(hours=>$6),$7) returning id`,
        [v.workspaceId,v.email.toLowerCase(),v.role,unique,hash(secret),v.expiresInHours,actor.userId]);
      await db.query(`insert into app.audit_events(actor_id,action,target_id,reason,details)
        values($1,'issue_invitation',$2,'staff assignment',$3)`,
        [actor.userId,row.rows[0].id,JSON.stringify({workspaceId:v.workspaceId,role:v.role,plantIds:unique})]);
      await db.query('commit');return {invitationId:row.rows[0].id,invitationToken:secret};
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}
  }
  async accept(actor:Actor,raw:unknown){const input=z.object({token:z.string().min(30)}).safeParse(raw);if(!input.success) throw bad();
    const db=await controlDb().connect();try {await db.query('begin');
      const row=await db.query<{id:string;workspace_id:string;role:string;plant_ids:string[];recipient_email:string}>(
        `select id,workspace_id,role,plant_ids,recipient_email from app.invitations
          where secret_hash=$1 and consumed_at is null and expires_at>now() for update`,[hash(input.data.token)]);
      const invite=row.rows[0];if(!invite||invite.recipient_email!==actor.email) throw denied();
      await db.query(`insert into app.memberships(workspace_id,user_id,role,active) values($1,$2,$3,true)
        on conflict(workspace_id,user_id) do update set role=excluded.role,active=true`,
        [invite.workspace_id,actor.userId,invite.role]);
      await db.query('delete from app.plant_assignments where workspace_id=$1 and user_id=$2',[invite.workspace_id,actor.userId]);
      for(const plantId of invite.plant_ids) await db.query(
        'insert into app.plant_assignments(workspace_id,plant_id,user_id) values($1,$2,$3)',
        [invite.workspace_id,plantId,actor.userId]);
      await db.query('update app.invitations set consumed_at=now() where id=$1',[invite.id]);
      await db.query(`insert into app.audit_events(actor_id,action,target_id,reason,details)
        values($1,'accept_invitation',$2,'user accepted',$3)`,
        [actor.userId,invite.id,JSON.stringify({workspaceId:invite.workspace_id,role:invite.role,plantIds:invite.plant_ids})]);
      await db.query('commit');return {workspaceId:invite.workspace_id};
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}}
  async members(workspaceId:string){if(!uuid.safeParse(workspaceId).success) throw bad();
    const company=await controlDb().query("select 1 from app.workspaces where id=$1 and kind='company'",[workspaceId]);
    if(!company.rows.length) throw bad();
    const result=await controlDb().query(`select m.user_id,p.username,p.email,m.role,m.active,m.created_at,
      coalesce(array_agg(a.plant_id) filter(where a.plant_id is not null),'{}'::uuid[]) as plant_ids
      from app.memberships m join app.profiles p on p.user_id=m.user_id
      left join app.plant_assignments a on a.workspace_id=m.workspace_id and a.user_id=m.user_id
      where m.workspace_id=$1 group by m.user_id,p.username,p.email,m.role,m.active,m.created_at
      order by p.username`,[workspaceId]);return {members:result.rows};}
  async setMember(actor:Actor,workspaceId:string,userId:string,raw:unknown){
    if(!uuid.safeParse(workspaceId).success||!uuid.safeParse(userId).success) throw bad();
    const input=z.object({role:z.enum(['company_member','plant_lead','company_admin']),
      plantIds:z.array(uuid).max(100),reason:z.string().trim().min(1).max(500)}).safeParse(raw);
    if(!input.success) throw bad();const v=input.data;const plantIds=[...new Set(v.plantIds)];
    if(v.role==='company_admin'?plantIds.length!==0:plantIds.length===0) throw bad();
    const db=await controlDb().connect();try {await db.query('begin');
      const profile=await db.query<{email:string}>('select email from app.profiles where user_id=$1',[userId]);
      if(!profile.rows.length) throw bad();
      await db.query(`update app.invitations set consumed_at=now() where workspace_id=$1
        and recipient_email=$2 and consumed_at is null`,[workspaceId,profile.rows[0].email]);
      const member=await db.query<{email:string}>(`select p.email from app.memberships m
        join app.profiles p on p.user_id=m.user_id join app.workspaces w on w.id=m.workspace_id
        where m.workspace_id=$1 and m.user_id=$2 and w.kind='company' for update of m`,
        [workspaceId,userId]);if(!member.rows.length) throw bad();
      const plants=await db.query('select id from app.plants where workspace_id=$1 and id=any($2::uuid[])',
        [workspaceId,plantIds]);if(plants.rows.length!==plantIds.length) throw bad();
      await db.query('delete from app.plant_assignments where workspace_id=$1 and user_id=$2',[workspaceId,userId]);
      await db.query('update app.memberships set role=$3,active=true where workspace_id=$1 and user_id=$2',
        [workspaceId,userId,v.role]);
      for(const plantId of plantIds) await db.query(
        'insert into app.plant_assignments(workspace_id,plant_id,user_id) values($1,$2,$3)',
        [workspaceId,plantId,userId]);
      await db.query(`insert into app.audit_events(actor_id,action,target_id,reason,details)
        values($1,'set_company_member',$2,$3,$4)`,
        [actor.userId,userId,v.reason,JSON.stringify({workspaceId,role:v.role,plantIds})]);
      await db.query('commit');return {workspaceId,userId,role:v.role,plantIds,active:true};
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}}
  async removeMember(actor:Actor,workspaceId:string,userId:string){
    if(!uuid.safeParse(workspaceId).success||!uuid.safeParse(userId).success) throw bad();
    if(actor.userId===userId) throw bad();
    const db=await controlDb().connect();try {await db.query('begin');
      const workspace=await db.query("select 1 from app.workspaces where id=$1 and kind='company'",[workspaceId]);
      if(!workspace.rows.length) throw bad();
      const profile=await db.query<{email:string}>('select email from app.profiles where user_id=$1',[userId]);
      if(!profile.rows.length) throw bad();
      await db.query(`update app.invitations set consumed_at=now() where workspace_id=$1 and consumed_at is null
        and recipient_email=$2`,[workspaceId,profile.rows[0].email]);
      const member=await db.query(`select 1 from app.memberships where workspace_id=$1 and user_id=$2
        and role<>'personal_owner' for update`,[workspaceId,userId]);
      if(!member.rows.length) throw bad();
      await db.query('delete from app.plant_assignments where workspace_id=$1 and user_id=$2',[workspaceId,userId]);
      const updated=await db.query(`update app.memberships set active=false where workspace_id=$1 and user_id=$2 and role<>'personal_owner' returning user_id`,
        [workspaceId,userId]);
      if(!updated.rows.length) throw bad();
      await db.query(`update app.sessions set active_workspace_id=null,active_workspace_selected_at=null
        where user_id=$2 and active_workspace_id=$1`,[workspaceId,userId]);
      await db.query(`insert into app.audit_events(actor_id,action,target_id,reason,details)
        values($1,'remove_member',$2,'staff access change',$3)`,
        [actor.userId,userId,JSON.stringify({workspaceId})]);
      await db.query('commit');return {status:'removed'};
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}}
}

@Controller('v1')
class ApiController {
  constructor(private readonly identity:IdentityService,private readonly scopes:ScopeService){}
  private async internalAdmin(req:FastifyRequest){const actor=await this.identity.actor(req);
    if(await this.identity.requireStaff(actor)!=='admin') throw denied();return actor;}
  @Get('health') health(){return {status:'ok'};}
  @Post('auth/register') register(@Body() body:unknown,@Req() req:FastifyRequest){return this.identity.register(body,req);}
  @Post('auth/verify') verify(@Body() body:unknown,@Req() req:FastifyRequest){return this.identity.verify(body,req);}
  @Post('auth/verification/resend') resendVerification(@Body() body:unknown,@Req() req:FastifyRequest){return this.identity.resendVerification(body,req);}
  @Post('auth/login') login(@Body() body:unknown,@Req() req:FastifyRequest){return this.identity.login(body,req);}
  @Post('auth/refresh') refresh(@Body() body:unknown,@Req() req:FastifyRequest){return this.identity.refresh(body,req);}
  @Post('auth/mfa/enroll') async mfaEnroll(@Req() req:FastifyRequest,@Body() raw:unknown){
    const actor=await this.identity.actor(req);const data=z.object({refreshToken:z.string().min(1)}).safeParse(raw);
    if(!data.success) throw bad();return this.identity.mfaEnroll(actor,req.headers.authorization!.slice(7),data.data.refreshToken);}
  @Post('auth/mfa/challenge') async mfaChallenge(@Req() req:FastifyRequest,@Body() raw:unknown){
    const actor=await this.identity.actor(req);const data=z.object({refreshToken:z.string().min(1),factorId:uuid}).safeParse(raw);
    if(!data.success) throw bad();return this.identity.mfaChallenge(actor,req.headers.authorization!.slice(7),data.data.refreshToken,data.data.factorId);}
  @Post('auth/mfa/verify') async mfaVerify(@Req() req:FastifyRequest,@Body() raw:unknown){
    const actor=await this.identity.actor(req);const data=z.object({refreshToken:z.string().min(1),factorId:uuid,
      challengeId:uuid,code:z.string().regex(/^[0-9]{6}$/)}).safeParse(raw);
    if(!data.success) throw bad();return this.identity.mfaVerify(actor,req.headers.authorization!.slice(7),
      data.data.refreshToken,data.data.factorId,data.data.challengeId,data.data.code);}
  @Post('auth/reset/request') resetRequest(@Body() body:unknown,@Req() req:FastifyRequest){return this.identity.requestReset(body,req);}
  @Post('auth/reset/complete') resetComplete(@Body() body:unknown,@Req() req:FastifyRequest){return this.identity.completeReset(body,req);}
  @Post('auth/logout') async logout(@Req() req:FastifyRequest,@Body() raw:unknown){
    const data=z.object({refreshToken:z.string().min(1)}).safeParse(raw);if(!data.success) throw bad();
    return this.identity.logout(await this.identity.actor(req),req.headers.authorization!.slice(7),data.data.refreshToken);}
  @Get('me') async me(@Req() req:FastifyRequest){return this.identity.context(await this.identity.actor(req));}
  @Post('me/active-workspace') async activeWorkspace(@Req() req:FastifyRequest,@Body() raw:unknown){
    const data=z.object({workspaceId:uuid}).safeParse(raw);if(!data.success) throw bad();
    return this.identity.switchWorkspace(await this.identity.actor(req),data.data.workspaceId);}
  @Patch('me/preferences') async preferences(@Req() req:FastifyRequest,@Body() body:unknown){
    return this.identity.updatePreferences(await this.identity.actor(req),body);}
  @Get('me/sessions') async sessions(@Req() req:FastifyRequest){const actor=await this.identity.actor(req);
    const rows=await controlDb().query(`select session_id,first_seen_at,last_seen_at,revoked_at from app.sessions
      where user_id=$1 order by first_seen_at desc`,[actor.userId]);return {sessions:rows.rows};}
  @Post('me/sessions/:id/revoke') async revoke(@Req() req:FastifyRequest,@Param('id') id:string){
    if(!uuid.safeParse(id).success) throw bad();const actor=await this.identity.actor(req);
    await controlDb().query(`update app.sessions set revoked_at=coalesce(revoked_at,now()),revoked_reason='user_revoked'
      where session_id=$1 and user_id=$2`,[id,actor.userId]);return {status:'revoked'};}
  @Post('me/sessions/revoke-all') async revokeAll(@Req() req:FastifyRequest){const actor=await this.identity.actor(req);
    await this.identity.revokeAll(actor.userId,'user_revoked_all');return {status:'revoked'};}
  @Post('companies') async company(@Req() req:FastifyRequest,@Body() body:unknown){return this.scopes.company(await this.internalAdmin(req),body);}
  @Post('branches') async branch(@Req() req:FastifyRequest,@Body() body:unknown){return this.scopes.branch(await this.internalAdmin(req),body);}
  @Post('plants') async plant(@Req() req:FastifyRequest,@Body() body:unknown){return this.scopes.plant(await this.internalAdmin(req),body);}
  @Post('invitations') async invite(@Req() req:FastifyRequest,@Body() body:unknown){return this.scopes.invite(await this.internalAdmin(req),body,this.identity);}
  @Post('invitations/accept') async accept(@Req() req:FastifyRequest,@Body() body:unknown){return this.scopes.accept(await this.identity.actor(req),body);}
  @Get('companies/:workspaceId/members') async members(@Req() req:FastifyRequest,@Param('workspaceId') workspaceId:string){
    await this.internalAdmin(req);return this.scopes.members(workspaceId);}
  @Put('companies/:workspaceId/members/:userId') async setMember(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Param('userId') userId:string,@Body() body:unknown){
    return this.scopes.setMember(await this.internalAdmin(req),workspaceId,userId,body);}
  @Post('companies/:workspaceId/members/:userId/remove') async remove(@Req() req:FastifyRequest,
    @Param('workspaceId') workspaceId:string,@Param('userId') userId:string){return this.scopes.removeMember(await this.internalAdmin(req),workspaceId,userId);}
  @Get('staff/me') async staff(@Req() req:FastifyRequest){const actor=await this.identity.actor(req);
    return {role:await this.identity.requireStaff(actor)};}
  @Post('staff/users/:id/suspend') async suspend(@Req() req:FastifyRequest,@Param('id') id:string,@Body() raw:unknown){
    if(!uuid.safeParse(id).success) throw bad();const actor=await this.identity.actor(req);
    if(await this.identity.requireStaff(actor)!=='admin') throw denied();
    const data=z.object({reason:z.string().trim().min(1).max(500)}).safeParse(raw);if(!data.success) throw bad();
    const db=await controlDb().connect();try {await db.query('begin');
      const updated=await db.query('update app.profiles set suspended_at=coalesce(suspended_at,now()) where user_id=$1 returning user_id',[id]);
      if(!updated.rows.length) throw bad();
      await db.query(`update app.sessions set revoked_at=coalesce(revoked_at,now()),revoked_reason='suspended' where user_id=$1`,[id]);
      await db.query(`insert into app.audit_events(actor_id,action,target_id,reason) values($1,'suspend_user',$2,$3)`,
        [actor.userId,id,data.data.reason]);await db.query('commit');
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}
    return {status:'suspended'};}
  @Post('staff/users/:id/restore') async restore(@Req() req:FastifyRequest,@Param('id') id:string,@Body() raw:unknown){
    if(!uuid.safeParse(id).success) throw bad();const actor=await this.identity.actor(req);
    if(await this.identity.requireStaff(actor)!=='admin') throw denied();
    const data=z.object({reason:z.string().trim().min(1).max(500)}).safeParse(raw);if(!data.success) throw bad();
    const db=await controlDb().connect();try {await db.query('begin');
      const updated=await db.query('update app.profiles set suspended_at=null where user_id=$1 returning user_id',[id]);
      if(!updated.rows.length) throw bad();
      await db.query(`insert into app.audit_events(actor_id,action,target_id,reason) values($1,'restore_user',$2,$3)`,
        [actor.userId,id,data.data.reason]);await db.query('commit');return {status:'restored'};
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}}
  @Post('staff/users/:id/revoke-sessions') async staffRevoke(@Req() req:FastifyRequest,@Param('id') id:string,@Body() raw:unknown){
    if(!uuid.safeParse(id).success) throw bad();const actor=await this.internalAdmin(req);
    const data=z.object({reason:z.string().trim().min(1).max(500)}).safeParse(raw);if(!data.success) throw bad();
    const db=await controlDb().connect();try {await db.query('begin');
      const updated=await db.query('update app.profiles set sessions_revoked_after=now() where user_id=$1 returning user_id',[id]);
      if(!updated.rows.length) throw bad();
      await db.query(`update app.sessions set revoked_at=coalesce(revoked_at,now()),revoked_reason='staff_revoked' where user_id=$1`,[id]);
      await db.query(`insert into app.audit_events(actor_id,action,target_id,reason) values($1,'revoke_sessions',$2,$3)`,
        [actor.userId,id,data.data.reason]);await db.query('commit');return {status:'revoked'};
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}}
  @Post('staff/roles') async setStaffRole(@Req() req:FastifyRequest,@Body() raw:unknown){
    const actor=await this.internalAdmin(req);
    const data=z.object({userId:uuid,role:z.enum(['admin','support']),active:z.boolean(),
      reason:z.string().trim().min(1).max(500)}).safeParse(raw);if(!data.success) throw bad();
    const v=data.data;if(v.userId===actor.userId&&(!v.active||v.role!=='admin')) throw bad();
    const db=await controlDb().connect();try {await db.query('begin');
      await db.query(`insert into app.staff_roles(user_id,role,active) values($1,$2,$3)
        on conflict(user_id) do update set role=excluded.role,active=excluded.active`,[v.userId,v.role,v.active]);
      await db.query(`insert into app.audit_events(actor_id,action,target_id,reason,details)
        values($1,'set_staff_role',$2,$3,$4)`,[actor.userId,v.userId,v.reason,JSON.stringify({role:v.role,active:v.active})]);
      await db.query('commit');return {status:'updated'};
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}}
  @Get('staff/auth-limits') async authLimits(@Req() req:FastifyRequest){await this.internalAdmin(req);
    const result=await controlDb().query('select action,allowance,window_seconds,updated_at from app.auth_limit_policies order by action');
    return {policies:result.rows};}
  @Post('staff/auth-limits/:action') async setAuthLimit(@Req() req:FastifyRequest,@Param('action') action:string,@Body() raw:unknown){
    const actor=await this.internalAdmin(req);
    if(!z.enum(['signup','login','verification','reset','reset_complete']).safeParse(action).success) throw bad();
    const data=z.object({allowance:z.number().int().min(1).max(1000),windowSeconds:z.number().int().min(1).max(86400),
      reason:z.string().trim().min(1).max(500)}).safeParse(raw);if(!data.success) throw bad();
    const v=data.data;const db=await controlDb().connect();try {await db.query('begin');
      await db.query(`update app.auth_limit_policies set allowance=$2,window_seconds=$3,updated_at=now(),updated_by=$4 where action=$1`,
        [action,v.allowance,v.windowSeconds,actor.userId]);
      await db.query(`insert into app.audit_events(actor_id,action,reason,details) values($1,'set_auth_limit',$2,$3)`,
        [actor.userId,v.reason,JSON.stringify({action,allowance:v.allowance,windowSeconds:v.windowSeconds})]);
      await db.query('commit');return {status:'updated'};
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}}
  @Get('staff/signup-grants') async grants(@Req() req:FastifyRequest){await this.internalAdmin(req);
    const result=await controlDb().query('select revision,quantity,effective_at,recorded_by,reason from app.signup_grant_policies order by revision desc');
    return {policies:result.rows};}
  @Post('staff/signup-grants') async setGrant(@Req() req:FastifyRequest,@Body() raw:unknown){
    const actor=await this.internalAdmin(req);
    const data=z.object({quantity:z.number().int().min(0),effectiveAt:z.iso.datetime({offset:true}),
      reason:z.string().trim().min(1).max(500)}).safeParse(raw);if(!data.success) throw bad();
    const v=data.data;const db=await controlDb().connect();try {await db.query('begin');
      await db.query('select pg_advisory_xact_lock(83001)');
      const inserted=await db.query<{revision:number}>(`insert into app.signup_grant_policies(revision,quantity,effective_at,recorded_by,reason)
        select coalesce(max(revision),0)+1,$1,$2,$3,$4 from app.signup_grant_policies returning revision`,
        [v.quantity,v.effectiveAt,actor.userId,v.reason]);
      await db.query(`insert into app.audit_events(actor_id,action,reason,details) values($1,'set_signup_grant',$2,$3)`,
        [actor.userId,v.reason,JSON.stringify({revision:inserted.rows[0].revision,quantity:v.quantity,effectiveAt:v.effectiveAt})]);
      await db.query('commit');return {revision:inserted.rows[0].revision};
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}}
}

@Module({controllers:[ApiController,OwnershipController,UploadsController],
  providers:[IdentityService,ScopeService,OwnershipService,UploadService,StorageGateway]})
export class AppModule {}
