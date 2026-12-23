const test=require('node:test');
const assert=require('node:assert/strict');
const request=require('supertest');
const jwt=require('jsonwebtoken');
const {randomUUID}=require('node:crypto');
process.env.JWT_SECRET=randomUUID();
const app=require('../../src/usageServer');
const url='/api/ops/app-usage';
test('no access for guests, wallet sessions and demo accounts',async()=>{
 await request(app).get(url).expect(401);
 for (const p of [{id:'test'},{type:'ops_admin',role:'demo'}]) {
  await request(app).get(url).set('Authorization','Bearer '+jwt.sign(p,process.env.JWT_SECRET)).expect(403);
 }
});
test('only bounded admin dimensions reach storage',async()=>{
 const token=jwt.sign({type:'ops_admin',role:'admin',sub:'qa'},process.env.JWT_SECRET);
 for(const q of ['?days=31','?platform=bad','?platform=ios&platform=web']){
  await request(app).get(url+q).set('Authorization','Bearer '+token).expect('Cache-Control',/no-store/).expect(400);
 }
});
