import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from '../src/config.js';
import { registerInput } from '../src/identity.js';

test('deployment refuses missing identity and database credentials',()=>{
  assert.throws(()=>config({APP_ENV:'production'}),/SUPABASE_URL is required/);
});

test('registration requires a sufficiently long password and valid email',()=>{
  const base={username:'Engineer_1',email:'person@example.com',password:'long-enough-password',
    professionalRole:'Engineer',languageCode:'en'};
  assert.equal(registerInput.safeParse(base).success,true);
  assert.equal(registerInput.safeParse({...base,password:'short'}).success,false);
  assert.equal(registerInput.safeParse({...base,email:'invalid'}).success,false);
});
