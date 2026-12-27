import assert from 'node:assert/strict';
import { IdentityService,type Actor } from '../src/identity.js';
import { OwnershipService } from '../src/ownership.js';
import { ScopeService } from '../src/module.js';
import { controlDb } from '../src/database.js';

const company='10000000-0000-4000-8000-000000000001';
const plantA='40000000-0000-4000-8000-000000000001';
const plantB='40000000-0000-4000-8000-000000000002';
const member:Actor={userId:'00000000-0000-4000-8000-000000000003',
  sessionId:'90000000-0000-4000-8000-000000000003',email:'unverified@example.com',aal:'aal1'};
const removed:Actor={userId:'00000000-0000-4000-8000-000000000001',
  sessionId:'90000000-0000-4000-8000-000000000001',email:'one@example.com',aal:'aal1'};
const staff:Actor={userId:'00000000-0000-4000-8000-000000000002',
  sessionId:'90000000-0000-4000-8000-000000000002',email:'two@example.com',aal:'aal2'};

async function main(){
  const identity=new IdentityService();const ownership=new OwnershipService();const scopes=new ScopeService();
  const initial=await identity.context(removed);
  assert.equal(initial.activeWorkspaceId,company);
  assert.equal(initial.activeWorkspaceAvailable,false);
  await assert.rejects(()=>ownership.workspace(removed,company));
  await assert.rejects(()=>ownership.workspace(removed,
    initial.workspaces.find((w:{kind:string})=>w.kind==='personal')!.id));

  const personal=(await identity.context(member)).workspaces.find((w:{kind:string})=>w.kind==='personal')!.id;
  const secondCompany='10000000-0000-4000-8000-000000000002';
  await identity.switchWorkspace(member,secondCompany);
  assert.equal((await ownership.list(member,secondCompany)).inspections.length,1);
  await assert.rejects(()=>ownership.list(member,company));
  await identity.switchWorkspace(member,company);
  const draft=await ownership.createDraft(member,company,{plantId:plantA});
  assert.equal(draft.workspaceId,company);
  assert.equal((await ownership.record(member,company,'inspections',draft.id)).plant_id,plantA);
  assert.ok((await ownership.list(member,company)).jobs.length>=1);
  await identity.switchWorkspace(member,personal);
  await assert.rejects(()=>ownership.list(member,company));
  assert.equal((await ownership.workspace(member,personal)).workspace.kind,'personal');
  await identity.switchWorkspace(member,company);
  assert.equal((await ownership.record(member,company,'inspections',draft.id)).workspace_id,company);

  await scopes.setMember(staff,company,member.userId,{role:'company_member',plantIds:[plantB],reason:'scope test'});
  assert.equal((await ownership.list(member,company)).inspections.length,0);
  await scopes.setMember(staff,company,member.userId,{role:'company_member',plantIds:[plantA],reason:'restore test'});
  assert.ok((await ownership.list(member,company)).inspections.some((r:{id:string})=>r.id===draft.id));

  const invitation=await scopes.invite(staff,{workspaceId:company,email:member.email,
    role:'company_member',plantIds:[plantA],expiresInHours:24},identity);
  await scopes.removeMember(staff,company,member.userId);
  const afterRemoval=await identity.context(member);
  assert.equal(afterRemoval.activeWorkspaceId,null);
  assert.equal(afterRemoval.activeWorkspaceAvailable,false);
  await assert.rejects(()=>ownership.list(member,company));
  await assert.rejects(()=>scopes.accept(member,{token:invitation.invitationToken}));
  const replacement=await scopes.invite(staff,{workspaceId:company,email:member.email,
    role:'company_member',plantIds:[plantA],expiresInHours:24},identity);
  assert.equal((await scopes.accept(member,{token:replacement.invitationToken})).workspaceId,company);
  await assert.rejects(()=>scopes.accept(member,{token:replacement.invitationToken}));
  assert.equal((await identity.context(member)).activeWorkspaceId,null);
  await identity.switchWorkspace(member,company);
  assert.ok((await ownership.list(member,company)).inspections.some((r:{id:string})=>r.id===draft.id));
  await identity.switchWorkspace(member,personal);
  assert.equal((await ownership.workspace(member,personal)).workspace.kind,'personal');
  const otherInvite=await scopes.invite(staff,{workspaceId:company,email:removed.email,
    role:'company_member',plantIds:[plantA],expiresInHours:24},identity);
  await assert.rejects(()=>scopes.accept(member,{token:otherInvite.invitationToken}));
  assert.equal((await scopes.accept(removed,{token:otherInvite.invitationToken})).workspaceId,company);
  await assert.rejects(()=>scopes.accept(removed,{token:otherInvite.invitationToken}));
  const memberRow=(await scopes.members(company)).members.find((m:{user_id:string})=>m.user_id===removed.userId);
  assert.deepEqual(memberRow.plant_ids,[plantA]);
  const expiring=await scopes.invite(staff,{workspaceId:company,email:removed.email,
    role:'company_member',plantIds:[plantA],expiresInHours:1},identity);
  await controlDb().query('update app.invitations set expires_at=now()-interval \'1 second\' where id=$1',
    [expiring.invitationId]);
  await assert.rejects(()=>scopes.accept(removed,{token:expiring.invitationToken}));
  console.log('WS-02 service lifecycle passed');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
