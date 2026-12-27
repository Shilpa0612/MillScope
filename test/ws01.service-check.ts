import assert from 'node:assert/strict';
import { OwnershipService } from '../src/ownership.js';
import { IdentityService,type Actor } from '../src/identity.js';

const actor:Actor={userId:'00000000-0000-4000-8000-000000000003',
  sessionId:'90000000-0000-4000-8000-000000000003',email:'unverified@example.com',aal:'aal1'};
async function main(){
  const service=new OwnershipService();
  const workspaceId='10000000-0000-4000-8000-000000000001';
  const plantId='40000000-0000-4000-8000-000000000001';
  const saved=await service.save(actor,workspaceId,{plantId,title:'Service check',calculatorKey:'weight',
    inputs:{length:2},result:{weight:4}});
  assert.equal(saved.workspaceId,workspaceId);
  const record=await service.record(actor,workspaceId,'calculations',saved.id);
  assert.equal(record.title,'Service check');
  const list=await service.list(actor,workspaceId);
  assert.ok(list.calculations.some((item:{id:string})=>item.id===saved.id));
  await service.removeCalculation(actor,workspaceId,saved.id);
  const after=await service.list(actor,workspaceId);
  assert.ok(!after.calculations.some((item:{id:string})=>item.id===saved.id));
  const context=await new IdentityService().context(actor);
  const personal=context.workspaces.find((item:{kind:string})=>item.kind==='personal');
  assert.ok(personal);
  const initial=await service.researchPermission(actor,personal.id);
  assert.equal(initial.allowed,false);
  const changed=await service.setResearchPermission(actor,personal.id,{allowed:true});
  assert.equal(changed.allowed,true);
  const request=await service.requestDeletion(actor,personal.id,{reason:'service check'});
  const requests=await service.deletionRequests(actor,personal.id);
  assert.ok(requests.requests.some((item:{id:string})=>item.id===request.id));
  console.log('WS-01 service round trip passed');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
