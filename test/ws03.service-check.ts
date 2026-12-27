import assert from 'node:assert/strict';
import { createHash,randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { IdentityService,type Actor } from '../src/identity.js';
import { ScopeService } from '../src/module.js';
import { OwnershipService } from '../src/ownership.js';
import { UploadService } from '../src/uploads.js';
import { StorageGateway } from '../src/storage.js';
import { controlDb } from '../src/database.js';

const company='10000000-0000-4000-8000-000000000001';
const otherCompany='10000000-0000-4000-8000-000000000002';
const plant='40000000-0000-4000-8000-000000000001';
const otherPlant='40000000-0000-4000-8000-000000000003';
const actor:Actor={userId:'00000000-0000-4000-8000-000000000003',
  sessionId:'90000000-0000-4000-8000-000000000003',email:'unverified@example.com',aal:'aal1'};
const staff:Actor={userId:'00000000-0000-4000-8000-000000000002',
  sessionId:'90000000-0000-4000-8000-000000000002',email:'two@example.com',aal:'aal2'};

class FakeStorage extends StorageGateway {
  objects=new Map<string,Buffer>();removed:string[]=[];
  override async signedUpload(path:string){return `https://storage.invalid/upload/${path}`;}
  override async download(path:string){return this.objects.get(path)??null;}
  override async signedDownload(path:string,seconds:number){return `https://storage.invalid/read/${path}?ttl=${seconds}`;}
  override async remove(path:string){this.removed.push(path);this.objects.delete(path);}
  put(workspaceId:string,uploadId:string,bytes:Buffer){
    const path=`workspaces/${workspaceId}/uploads/${uploadId}/original`;this.objects.set(path,bytes);return path;}
}

async function main(){
  const identity=new IdentityService();const ownership=new OwnershipService();
  const storage=new FakeStorage();const uploads=new UploadService(storage);
  await identity.switchWorkspace(actor,company);
  const draft=await ownership.createDraft(actor,company,{plantId:plant});
  const image=await sharp({create:{width:96,height:96,channels:3,background:'#204060'}}).png().toBuffer();
  const intent=await uploads.intent(actor,company,{plantId:plant,inspectionId:draft.id,mime:'image/png',bytes:image.length});
  assert.ok(intent.uploadUrl.includes('/uploads/'));
  assert.ok(!intent.uploadUrl.includes('.png'));
  storage.put(company,intent.uploadId,image);
  const complete=await uploads.complete(actor,company,intent.uploadId);
  assert.equal(complete.state,'verified');assert.equal(complete.width,96);
  assert.deepEqual((await uploads.mediatedDownload(actor,company,intent.uploadId)).bytes,image);
  storage.put(company,intent.uploadId,Buffer.from('tampered'));
  await assert.rejects(()=>uploads.mediatedDownload(actor,company,intent.uploadId));
  storage.put(company,intent.uploadId,image);
  await assert.rejects(()=>uploads.signedDownload(actor,company,intent.uploadId));
  const nonSensitiveId=randomUUID();
  const nonSensitivePath=storage.put(company,nonSensitiveId,image);
  await controlDb().query(`insert into app.uploads(id,workspace_id,plant_id,created_by,inspection_id,
    storage_key,state,expected_mime,expected_bytes,actual_mime,actual_bytes,content_sha256,width,height,verified_at,
    download_requires_mediation) values($1,$2,$3,$4,$5,$6,'verified','image/png',$7,
    'image/png',$7,$8,96,96,now(),false)`,
    [nonSensitiveId,company,plant,actor.userId,draft.id,nonSensitivePath,image.length,
      createHash('sha256').update(image).digest('hex')]);
  const signed=await uploads.signedDownload(actor,company,nonSensitiveId);
  assert.equal(signed.expiresInSeconds,60);
  await assert.rejects(()=>uploads.intent(actor,company,{plantId:plant,
    inspectionId:'50000000-0000-4000-8000-000000000004',mime:'image/png',bytes:image.length}));
  await assert.rejects(()=>ownership.save(actor,company,{plantId:plant,title:'Cross scope',
    calculatorKey:'weight',inputs:{nested:{inspectionId:'50000000-0000-4000-8000-000000000004'}},result:{}}));

  await identity.switchWorkspace(actor,otherCompany);
  await assert.rejects(()=>uploads.mediatedDownload(actor,company,intent.uploadId));
  await assert.rejects(()=>uploads.signedDownload(actor,company,nonSensitiveId));
  const badDraft=await ownership.createDraft(actor,otherCompany,{plantId:otherPlant});
  const badBytes=Buffer.from('not an image');
  const badIntent=await uploads.intent(actor,otherCompany,{plantId:otherPlant,inspectionId:badDraft.id,
    mime:'image/png',bytes:badBytes.length});
  const badPath=storage.put(otherCompany,badIntent.uploadId,badBytes);
  await assert.rejects(()=>uploads.complete(actor,otherCompany,badIntent.uploadId));
  assert.ok(storage.removed.includes(badPath));
  const state=await controlDb().query<{state:string}>('select state from app.uploads where id=$1',[badIntent.uploadId]);
  assert.equal(state.rows[0].state,'rejected');
  const staleId=randomUUID();const stalePath=storage.put(otherCompany,staleId,image);
  await controlDb().query(`insert into app.uploads(id,workspace_id,plant_id,created_by,inspection_id,
    storage_key,expected_mime,expected_bytes,intent_expires_at,signed_upload_expires_at)
    values($1,$2,$3,$4,$5,$6,'image/png',$7,now()-interval '1 day',now()-interval '1 day')`,
    [staleId,otherCompany,otherPlant,actor.userId,badDraft.id,stalePath,image.length]);
  assert.ok((await uploads.cleanupExpired(staff,'test cleanup')).removed>=1);
  assert.ok(storage.removed.includes(stalePath));

  await identity.switchWorkspace(actor,company);
  await new ScopeService().removeMember(staff,company,actor.userId);
  await assert.rejects(()=>uploads.mediatedDownload(actor,company,intent.uploadId));
  assert.deepEqual((await uploads.staffDownload(staff,company,intent.uploadId,'test investigation')).bytes,image);
  console.log('WS-03 storage scope lifecycle passed');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
