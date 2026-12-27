import { createHash,randomBytes } from 'node:crypto';
import { Injectable, HttpException, HttpStatus } from '@nestjs/common';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { decodeJwt } from 'jose';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from './config.js';
import { controlDb,scoped } from './database.js';

export const registerInput=z.object({username:z.string().trim().min(3).max(30),email:z.email(),
  password:z.string().min(12).max(256),professionalRole:z.string().trim().min(1).max(100),
  languageCode:z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/)});
export const loginInput=z.object({identifier:z.string().trim().min(1).max(320),password:z.string().min(1)});
export type Actor={userId:string;sessionId:string;email:string;aal:string};
const loginFailure=()=>new HttpException('Invalid credentials',HttpStatus.UNAUTHORIZED);
const forbidden=()=>new HttpException('Access denied',HttpStatus.FORBIDDEN);
const invalid=()=>new HttpException('Invalid request',HttpStatus.BAD_REQUEST);
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
const usernameFormat=/^[a-z][a-z0-9_]{2,29}$/;
const reserved=new Set(['admin','administrator','support','system','millscope']);

@Injectable()
export class IdentityService {
  private client?:SupabaseClient;
  auth(){const c=config();if(!c.supabaseUrl||!c.anonKey) throw new Error('Supabase is not configured');
    return this.client??=createClient(c.supabaseUrl,c.anonKey,{auth:{persistSession:false,autoRefreshToken:false}});}
  source(req:FastifyRequest){return (req.ip||'unknown').slice(0,128);}
  async limit(kind:string,account:string,source:string){
    const policy=await controlDb().query<{allowance:number;window_seconds:number}>(
      'select allowance,window_seconds from app.auth_limit_policies where action=$1',[kind]);
    if(!policy.rows.length) throw new Error('Auth limit policy missing');
    for(const part of [`source:${source}`,`account:${account.toLowerCase()}`]){
      const key=`${kind}:${digest(part)}`;
      const allowed=await controlDb().query<{allowed:boolean}>('select app.consume_limit($1,$2,$3) allowed',
        [key,policy.rows[0].allowance,policy.rows[0].window_seconds]);
      if(!allowed.rows[0]?.allowed) throw new HttpException('Too many attempts',HttpStatus.TOO_MANY_REQUESTS);
    }
  }
  async register(raw:unknown,req:FastifyRequest){
    const data=registerInput.safeParse(raw);if(!data.success) throw invalid();
    const {email,password,professionalRole,languageCode}=data.data;
    const username=data.data.username.toLowerCase();
    if(!usernameFormat.test(username)||reserved.has(username)) throw invalid();
    const normalized=email.toLowerCase();await this.limit('signup',normalized,this.source(req));
    const existing=await controlDb().query('select 1 from auth.users where lower(email)=$1',[normalized]);
    if(existing.rows.length) throw new HttpException('Username or email unavailable',HttpStatus.CONFLICT);
    try {
      await controlDb().query('insert into app.registration_reservations(email,username,professional_role,language_code) values($1,$2,$3,$4)',
        [normalized,username,professionalRole,languageCode]);
    } catch(error){
      if((error as {code?:string}).code==='23505') throw new HttpException('Username or email unavailable',HttpStatus.CONFLICT);
      throw error;
    }
    const result=await this.auth().auth.signUp({email:normalized,password});
    if(result.error){
      await controlDb().query('delete from app.registration_reservations where email=$1 and verified_at is null',[normalized]);
      throw new HttpException('Registration could not be completed',HttpStatus.BAD_REQUEST);
    }
    return {status:'verification_required'};
  }
  async provision(userId:string){return (await controlDb().query<{provision_verified:string}>(
    'select app.provision_verified($1) as provision_verified',[userId])).rows[0]?.provision_verified;}
  async verify(raw:unknown,req:FastifyRequest){
    const input=z.object({email:z.email(),tokenHash:z.string().min(1)}).safeParse(raw);
    if(!input.success) throw invalid();
    await this.limit('verification',input.data.email,this.source(req));
    const result=await this.auth().auth.verifyOtp({token_hash:input.data.tokenHash,type:'email'});
    if(result.error||!result.data.user?.email_confirmed_at||result.data.user.email?.toLowerCase()!==input.data.email.toLowerCase()) throw invalid();
    await this.provision(result.data.user.id);
    return {status:'verified'};
  }
  async resendVerification(raw:unknown,req:FastifyRequest){const input=z.object({email:z.email()}).safeParse(raw);
    if(!input.success) throw invalid();const email=input.data.email.toLowerCase();
    await this.limit('verification',email,this.source(req));
    await this.auth().auth.resend({type:'signup',email});
    return {status:'if_pending_email_sent'};}
  async login(raw:unknown,req:FastifyRequest){
    const data=loginInput.safeParse(raw);if(!data.success) throw loginFailure();
    const identifier=data.data.identifier.toLowerCase();
    await this.limit('login',identifier,this.source(req));
    let email=identifier;
    if(!identifier.includes('@')){
      const found=await controlDb().query<{email:string}>('select email from app.profiles where username=$1',[identifier]);
      email=found.rows[0]?.email??`unknown-${digest(identifier)}@invalid.local`;
    }
    const result=await this.auth().auth.signInWithPassword({email,password:data.data.password});
    if(result.error||!result.data.session||!result.data.user?.email_confirmed_at) throw loginFailure();
    const user=result.data.user;
    const profile=await controlDb().query<{suspended_at:Date|null}>('select suspended_at from app.profiles where user_id=$1',[user.id]);
    if(profile.rows[0]?.suspended_at) throw forbidden();
    if(!profile.rows.length) await this.provision(user.id);
    await this.recordSession(result.data.session.access_token,user.id);
    return {accessToken:result.data.session.access_token,refreshToken:result.data.session.refresh_token,
      expiresAt:result.data.session.expires_at,userId:user.id};
  }
  private claims(accessToken:string){
    try {const claim=decodeJwt(accessToken);if(typeof claim.sub!=='string'||typeof claim.session_id!=='string') throw invalid();
      return {userId:claim.sub,sessionId:claim.session_id,aal:String(claim.aal??'aal1')};}
    catch {throw invalid();}
  }
  async recordSession(token:string,userId:string){const claims=this.claims(token);
    if(claims.userId!==userId) throw invalid();
    await controlDb().query(`insert into app.sessions(session_id,user_id) values($1,$2)
      on conflict(session_id) do update set last_seen_at=now() where app.sessions.user_id=excluded.user_id`,
      [claims.sessionId,userId]);return claims;
  }
  async actor(req:FastifyRequest):Promise<Actor>{
    const header=req.headers.authorization;
    if(!header?.startsWith('Bearer ')) throw new HttpException('Authentication required',HttpStatus.UNAUTHORIZED);
    const token=header.slice(7);const claims=this.claims(token);
    const {data,error}=await this.auth().auth.getUser(token);
    if(error||!data.user||data.user.id!==claims.userId) throw new HttpException('Invalid session',HttpStatus.UNAUTHORIZED);
    const result=await controlDb().query<{email:string;suspended_at:Date|null;revoked_at:Date|null;first_seen_at:Date; sessions_revoked_after:Date|null}>(
      `select p.email,p.suspended_at,p.sessions_revoked_after,s.revoked_at,s.first_seen_at
       from app.profiles p join app.sessions s on s.user_id=p.user_id and s.session_id=$2 where p.user_id=$1`,
      [claims.userId,claims.sessionId]);
    const state=result.rows[0];
    if(!state||state.revoked_at||state.sessions_revoked_after&&state.first_seen_at<=state.sessions_revoked_after)
      throw new HttpException('Session revoked',HttpStatus.UNAUTHORIZED);
    if(state.suspended_at) throw forbidden();
    return {...claims,email:state.email};
  }
  async refresh(raw:unknown,req:FastifyRequest){
    const input=z.object({accessToken:z.string(),refreshToken:z.string()}).safeParse(raw);if(!input.success) throw invalid();
    const old=this.claims(input.data.accessToken);
    const row=await controlDb().query(`select 1 from app.sessions s join app.profiles p on p.user_id=s.user_id
      where s.session_id=$1 and s.user_id=$2 and s.revoked_at is null and p.suspended_at is null
      and (p.sessions_revoked_after is null or s.first_seen_at>p.sessions_revoked_after)`,[old.sessionId,old.userId]);
    if(!row.rows.length) throw new HttpException('Session revoked',HttpStatus.UNAUTHORIZED);
    const result=await this.auth().auth.refreshSession({refresh_token:input.data.refreshToken});
    if(result.error||!result.data.session||result.data.user?.id!==old.userId) throw new HttpException('Invalid session',HttpStatus.UNAUTHORIZED);
    const newer=this.claims(result.data.session.access_token);
    if(newer.sessionId!==old.sessionId) throw new HttpException('Session changed',HttpStatus.UNAUTHORIZED);
    await this.recordSession(result.data.session.access_token,old.userId);
    return {accessToken:result.data.session.access_token,refreshToken:result.data.session.refresh_token,
      expiresAt:result.data.session.expires_at};
  }
  async logout(actor:Actor,accessToken:string,refreshToken:string){
    const client=await this.mfaClient(accessToken,refreshToken);
    const session=await client.auth.getSession();
    if(!session.data.session||this.claims(session.data.session.access_token).sessionId!==actor.sessionId) throw invalid();
    const result=await client.auth.signOut({scope:'local'});
    if(result.error) throw new HttpException('Logout failed',HttpStatus.BAD_GATEWAY);
    await controlDb().query(`update app.sessions set revoked_at=coalesce(revoked_at,now()),revoked_reason='logout'
      where session_id=$1 and user_id=$2`,[actor.sessionId,actor.userId]);return {status:'logged_out'};}
  async requestReset(raw:unknown,req:FastifyRequest){const input=z.object({email:z.email()}).safeParse(raw);
    if(!input.success) throw invalid();const email=input.data.email.toLowerCase();
    await this.limit('reset',email,this.source(req));
    await this.auth().auth.resetPasswordForEmail(email);
    return {status:'if_account_exists_email_sent'};
  }
  async completeReset(raw:unknown,req:FastifyRequest){
    const input=z.object({email:z.email(),tokenHash:z.string().min(1),password:z.string().min(12).max(256)}).safeParse(raw);
    if(!input.success) throw invalid();await this.limit('reset_complete',input.data.email,this.source(req));
    const verified=await this.auth().auth.verifyOtp({token_hash:input.data.tokenHash,type:'recovery'});
    if(verified.error||!verified.data.session||!verified.data.user||
      verified.data.user.email?.toLowerCase()!==input.data.email.toLowerCase()) throw invalid();
    const client=createClient(config().supabaseUrl,config().anonKey,{auth:{persistSession:false,autoRefreshToken:false}});
    const set=await client.auth.setSession({access_token:verified.data.session.access_token,
      refresh_token:verified.data.session.refresh_token});
    if(set.error) throw invalid();
    await this.revokeAll(verified.data.user.id,'password_reset');
    const changed=await client.auth.updateUser({password:input.data.password});if(changed.error) throw invalid();
    return {status:'password_updated'};
  }
  async revokeAll(userId:string,reason:string){
    const db=await controlDb().connect();try {await db.query('begin');
      await db.query('update app.profiles set sessions_revoked_after=now() where user_id=$1',[userId]);
      await db.query('update app.sessions set revoked_at=coalesce(revoked_at,now()),revoked_reason=$2 where user_id=$1',[userId,reason]);
      await db.query('commit');} catch(e){await db.query('rollback');throw e;}finally{db.release();}}
  async requireStaff(actor:Actor){if(actor.aal!=='aal2') throw new HttpException('MFA required',HttpStatus.FORBIDDEN);
    const result=await controlDb().query<{role:string}>('select role from app.staff_roles where user_id=$1 and active',[actor.userId]);
    if(!result.rows.length) throw forbidden();return result.rows[0].role;}
  async mfaClient(accessToken:string,refreshToken:string){
    const client=createClient(config().supabaseUrl,config().anonKey,{auth:{persistSession:false,autoRefreshToken:false}});
    const session=await client.auth.setSession({access_token:accessToken,refresh_token:refreshToken});
    if(session.error||!session.data.user) throw new HttpException('Invalid session',HttpStatus.UNAUTHORIZED);
    return client;
  }
  async mfaEnroll(actor:Actor,token:string,refreshToken:string){
    const client=await this.mfaClient(token,refreshToken);
    const result=await client.auth.mfa.enroll({factorType:'totp'});
    if(result.error) throw invalid();return result.data;
  }
  async mfaChallenge(actor:Actor,token:string,refreshToken:string,factorId:string){
    const client=await this.mfaClient(token,refreshToken);
    const result=await client.auth.mfa.challenge({factorId});
    if(result.error) throw invalid();return result.data;
  }
  async mfaVerify(actor:Actor,token:string,refreshToken:string,factorId:string,challengeId:string,code:string){
    const client=await this.mfaClient(token,refreshToken);
    const result=await client.auth.mfa.verify({factorId,challengeId,code});
    if(result.error||!result.data.access_token||!result.data.refresh_token) throw invalid();
    await this.recordSession(result.data.access_token,actor.userId);
    return {accessToken:result.data.access_token,refreshToken:result.data.refresh_token};
  }
  async updatePreferences(actor:Actor,raw:unknown){const input=z.object({professionalRole:z.string().trim().min(1).max(100),
    languageCode:z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/)}).safeParse(raw);
    if(!input.success) throw invalid();await controlDb().query(
      'update app.profiles set professional_role=$2,language_code=$3 where user_id=$1',
      [actor.userId,input.data.professionalRole,input.data.languageCode]);return {status:'updated'};}
  async context(actor:Actor){return scoped(actor,async db=>{
    const profile=await db.query('select user_id,username,email,professional_role,language_code from app.profiles where user_id=$1',[actor.userId]);
    const workspaces=await db.query(`select w.id,w.kind,w.name,m.role from app.workspaces w join app.memberships m on m.workspace_id=w.id
      where m.user_id=$1 and m.active order by w.created_at`,[actor.userId]);
    const plants=await db.query(`select p.id,p.name,p.workspace_id,p.branch_id from app.plants p order by p.name`);
    const session=await db.query<{active_workspace_id:string|null;active_workspace_selected_at:Date|null}>(
      'select active_workspace_id,active_workspace_selected_at from app.sessions where session_id=$1 and user_id=$2',
      [actor.sessionId,actor.userId]);
    const activeWorkspaceId=session.rows[0]?.active_workspace_id??null;
    return {profile:profile.rows[0],workspaces:workspaces.rows,plants:plants.rows,sessionId:actor.sessionId,
      activeWorkspaceId,activeWorkspaceAvailable:activeWorkspaceId!==null&&
        workspaces.rows.some((w:{id:string})=>w.id===activeWorkspaceId),
      activeWorkspaceSelectedAt:session.rows[0]?.active_workspace_selected_at??null};
  });}
  async switchWorkspace(actor:Actor,workspaceId:string){
    if(!z.uuid().safeParse(workspaceId).success) throw invalid();
    const db=await controlDb().connect();try {await db.query('begin');
      const membership=await db.query(`select 1 from app.memberships m join app.profiles p on p.user_id=m.user_id
        where m.workspace_id=$1 and m.user_id=$2 and m.active and p.suspended_at is null for share of m`,
        [workspaceId,actor.userId]);
      if(!membership.rows.length) throw forbidden();
      const session=await db.query(`select 1 from app.sessions where session_id=$1 and user_id=$2
        and revoked_at is null for update`,[actor.sessionId,actor.userId]);
      if(!session.rows.length) throw forbidden();
      await db.query(`update app.sessions set active_workspace_id=$2,active_workspace_selected_at=now()
        where session_id=$1`,[actor.sessionId,workspaceId]);
      await db.query(`insert into app.audit_events(actor_id,action,target_id,reason)
        values($1,'switch_workspace',$2,'user selection')`,[actor.userId,workspaceId]);
      await db.query('commit');return {activeWorkspaceId:workspaceId};
    }catch(e){await db.query('rollback');throw e;}finally{db.release();}}
  async inviteSecret(){return randomBytes(32).toString('base64url');}
}
