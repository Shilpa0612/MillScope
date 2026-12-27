import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { inspectImage } from '../src/uploads.js';
import { rejectEmbeddedResourceIds } from '../src/ownership.js';

const policy={intent_ttl_seconds:900,download_ttl_seconds:60,max_bytes:16777216,
  min_dimension:64,max_pixels:36000000};
test('decodes a permitted image and rejects declared type or byte mismatch',async()=>{
  const image=await sharp({create:{width:96,height:96,channels:3,background:'#204060'}}).png().toBuffer();
  const actual=await inspectImage(image,'image/png',image.length,policy);
  assert.equal(actual.width,96);assert.equal(actual.actualMime,'image/png');
  await assert.rejects(()=>inspectImage(image,'image/jpeg',image.length,policy));
  await assert.rejects(()=>inspectImage(image,'image/png',image.length+1,policy));
});
test('rejects undersized dimensions and damaged bytes',async()=>{
  const small=await sharp({create:{width:32,height:96,channels:3,background:'#204060'}}).png().toBuffer();
  await assert.rejects(()=>inspectImage(small,'image/png',small.length,policy));
  const damaged=Buffer.from('not an image');
  await assert.rejects(()=>inspectImage(damaged,'image/png',damaged.length,policy));
});
test('rejects nested resource identifiers in untyped calculation data',()=>{
  assert.throws(()=>rejectEmbeddedResourceIds({nested:[{assetId:'50000000-0000-4000-8000-000000000004'}]}));
  assert.doesNotThrow(()=>rejectEmbeddedResourceIds({thickness:2,grade:'A36'}));
});
