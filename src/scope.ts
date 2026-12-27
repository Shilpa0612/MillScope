import { HttpException,HttpStatus } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { Actor } from './identity.js';

export type ScopeAction='workspace_read'|'create_work'|'read_work';
export async function requireScope(db:PoolClient,actor:Actor,workspaceId:string,
  action:ScopeAction,plantId:string|null=null,creatorId:string=actor.userId){
  const session=await db.query<{selected:string|null;current:string|null}>(
    `select active_workspace_id as selected,app.current_workspace_id() as current
      from app.sessions where session_id=$1 and user_id=$2`,[actor.sessionId,actor.userId]);
  if(session.rows[0]?.selected!==workspaceId)
    throw new HttpException('Select the active workspace',HttpStatus.CONFLICT);
  if(session.rows[0]?.current!==workspaceId)
    throw new HttpException('Access denied',HttpStatus.FORBIDDEN);
  const membership=await db.query<{kind:string;role:string}>(`select w.kind,m.role from app.workspaces w
    join app.memberships m on m.workspace_id=w.id where w.id=$1 and m.user_id=$2 and m.active`,
    [workspaceId,actor.userId]);
  if(!membership.rows.length) throw new HttpException('Access denied',HttpStatus.FORBIDDEN);
  if(action!=='workspace_read'){
    const fn=action==='create_work'?'app.can_create_work($1,$2)':'app.can_read_work($1,$2,$3)';
    const result=await db.query<{allowed:boolean}>(`select ${fn} as allowed`,
      action==='create_work'?[workspaceId,plantId]:[workspaceId,plantId,creatorId]);
    if(!result.rows[0]?.allowed) throw new HttpException('Access denied',HttpStatus.FORBIDDEN);
  }
  return membership.rows[0];
}
