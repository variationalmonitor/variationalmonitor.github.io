import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { Relay, forgetSecret } from '../relay/worker.js';
import { signIn, cookieOf, privateState } from './rehearsal-session.mjs';

function setup() {
  const records = new Map(), sockets = [], received = [];
  const control = { rehearsal: 'first-test-fixture-key'.padEnd(32, 'x') };
  const storage = { get: async k => records.get(k), put: async (k,v) => records.set(k,structuredClone(v)),
    delete: async k => records.delete(k), getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {} };
  const ctx = { id: {name:'rehearsal'}, storage, getWebSockets: () => sockets, blockConcurrencyWhile: fn => fn() };
  const env = { OPS: { get: async name => control[name] ?? null }, TREASURY: 'off' };
  const object = new Relay(ctx,env);
  env.RELAY = { idFromName:n=>n, get:name=>({fetch:req=>{
    received.push({name,path:new URL(req.url).pathname,cookie:req.headers.has('Cookie'),auth:req.headers.has('Authorization')});
    return object.fetch(req);
  }}) };
  const open = cookie => worker.fetch(new Request(privateState,{headers:{Cookie:cookie}}),env,{waitUntil(){}});
  return {sockets,records,control,env,object,received,open};
}

test('sessions are distinct, short-lived and read-only; internal requests contain no browser credentials',async t=>{
  const f=setup(); await f.object.ready;
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  forgetSecret();t.after(forgetSecret);
  const a=await signIn(f.env,f.control.rehearsal), b=await signIn(f.env,f.control.rehearsal);
  assert.equal(a.status,204);assert.notEqual(cookieOf(a),cookieOf(b));
  assert.equal(a.headers.get('Cache-Control'),'no-store');
  assert.equal(a.headers.get('Location'),null);assert.equal(await a.text(),'');
  assert.equal((await f.open(cookieOf(a))).status,200);
  assert.deepEqual(f.received,[{name:'rehearsal',path:'/state',cookie:false,auth:false}]);
  now+=31*60000;assert.equal((await f.open(cookieOf(a))).status,404);
  assert.equal(f.received.length,1);
  const c=await signIn(f.env,f.control.rehearsal);assert.equal((await f.open(cookieOf(c))).status,200);
});

test('rotating the operator key retires the existing reader when the new session arrives before the next alarm',async t=>{
  const f=setup(); await f.object.ready;
  forgetSecret();t.after(forgetSecret);
  const a=cookieOf(await signIn(f.env,f.control.rehearsal));assert.equal((await f.open(a)).status,200);
  const existing={closed:[],send(){},close(code){this.closed.push(code);}};f.sockets.push(existing);
  f.control.rehearsal='second-test-fixture-key'.padEnd(32,'y');forgetSecret();
  const b=cookieOf(await signIn(f.env,f.control.rehearsal));assert.equal((await f.open(b)).status,200);
  assert.deepEqual(existing.closed,[4001]);
  assert.equal((await f.open(a)).status,404);
  assert.equal((await f.open(b)).status,200);
  delete f.control.rehearsal; await f.object.readOperator(Date.now());
  assert.equal(f.object.dormant,true);
  assert.equal((await f.open(b)).status,404);
});

test('a private websocket whose own session has ended receives no further financial frames',async t=>{
  const f=setup(); await f.object.ready;
  forgetSecret();t.after(forgetSecret);
  const c=cookieOf(await signIn(f.env,f.control.rehearsal));assert.equal((await f.open(c)).status,200);
  const socket=expires=>({closed:null,sent:0,deserializeAttachment:()=>({gen:f.object.secretGen,expires}),
    close(code){this.closed=code;},send(){this.sent++;}});
  const expired=socket(Date.now()-1000), current=socket(Date.now()+120000);
  f.sockets.push(expired,current);
  f.object.broadcast(['heartbeat']);
  assert.equal(expired.closed,4001);assert.equal(expired.sent,0);assert.equal(current.sent,1);
});
