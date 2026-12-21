const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {Connection} = require('@solana/web3.js');
const usage = require('../dist/rpc-usage');

test('concurrent reruns, nested cache reloads and retries count only outbound RPCs',async t=>{
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'lm-metrics-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  usage.startUsage(dir);
  const sent = [];
  const connection = new Connection('http://localhost:8899/?api-key=never-save-this',{
    fetchMiddleware: usage.observeRpc('Primary'),
    fetch: async (_url, init)=>{
      const {id,method} = JSON.parse(init.body);
      sent.push(method);
      return new Response(JSON.stringify({id,jsonrpc:'2.0',result:42}));
    },
  });
  const cache = new usage.CacheTrace();
  const fallback = usage.observeRpc('Fallback');
  const args = {body:JSON.stringify([{method:'getProgramAccounts',params:['private-param']},{method:'getBalance'}])};
  let forwarded = 0;
  await Promise.all([
    usage.autoBatch([['Iron',3]],()=>usage.assetRun('Iron',async()=>{
      assert.equal(await connection.getSlot(),42);
      cache.evict('Token balance','private-key','Apply settings');
      cache.evict('Status','','Apply settings',Date.now()+10000);
    })),
    usage.trace({trigger:'Trading cycle'},async()=>{
      await connection.getSlot();
      usage.trace({retry:true},()=>fallback('local',args,(url,opts)=>{
        assert.equal(opts,args);
        assert.equal(url,'local');
        forwarded++;
      }));
    }),
  ]);
  assert.equal(forwarded,1);
  assert.deepEqual(sent,['getSlot','getSlot']);
  await usage.trace({trigger:'Status poll'},()=>cache.load('Status','',()=>
    cache.load('Token balance','private-key',()=>connection.getSlot())));
  await usage.autoBatch([['Ore',4]],()=>usage.assetRun('Ore',async()=>usage.confirmedAction()));
  await assert.rejects(usage.autoBatch([],()=>usage.assetRun('Bad',async()=>{throw Error('test');})),/test/);
  const {RpcRequestRateLimiter} = require('../dist/bot');
  const sharedLimiter = {wait: async () => ({provider:'main'})};
  const limiter = new RpcRequestRateLimiter(()=>10,console,()=>true,'LM Market Bot','MUD',{sharedLimiter});
  await limiter.waitForProvider('slot','rpc:shared','getSlot');
  await limiter.wait('slot','rpc:shared','getSlot');
  usage.recordAttempt('getAssetProof',true,true);
  const result = await usage.readUsage();
  const get = (group,name)=>result.rows.find(r=>r.group===group && r.label.startsWith(name));
  assert.equal(get('Limiter','getSlot').admissions,2);
  assert.equal(get('Method','getAssetProof').credits,10);
  assert.equal(get('Method','getAssetProof').retries,1);
  assert.equal(get('Trigger','Trading cycle').credits,12);
  assert.equal(get('Trigger','Trading cycle').retries,2);
  assert.equal(get('Trigger','Trading cycle').fallback,2);
  assert.equal(get('Trigger','Automatic rerun').calls,1);
  assert.equal(get('Summary','After invalidation').calls,1);
  assert.equal(get('Summary','Later auto reloads').laterCalls,1);
  assert.equal(get('Reload','Status').calls,1);
  assert.equal(get('Reload','Token balance').calls,1);
  assert.equal(get('Rerun','Iron · Inventory + Remaining').idleCredits,1);
  assert.equal(get('Rerun','Ore').actions,1);
  assert.equal(get('Rerun','Bad').errors,1);
  assert.equal(get('Rerun','Bad').noAction,0);
  assert.equal(get('Method','getSlot').calls,3);
  assert.deepEqual(await usage.readUsage(result.day),result);
  const log = await fs.readFile(path.join(dir,'rpc-usage',result.day+'.jsonl'),'utf8');
  assert.doesNotMatch(log,/private-|never-save-this/);
});

test('independent LM installations keep distinct daily totals', async t=>{
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'lm-profiles-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const {execFile} = require('node:child_process');
  const execute = require('node:util').promisify(execFile);
  const script = `
    const u = require(process.argv[1]);
    u.startUsage(process.argv[2]);
    for (let i=0;i<Number(process.argv[3]);i++) u.recordAttempt('getBalance',false);
    u.readUsage().then(({rows})=>console.log(rows.find(x=>x.group==='Trigger').calls));
  `;
  const run = (profile,count)=>execute(process.execPath,['-e',script,require.resolve('../dist/rpc-usage'),path.join(dir,profile),String(count)]);
  const profiles = ['MUD','ONI','USTUR'];
  await Promise.all(profiles.map((profile,i)=>run(profile,i+1)));
  const reads = await Promise.all(profiles.map(profile=>run(profile,0)));
  assert.deepEqual(reads.map(r=>Number(r.stdout)),[1,2,3]);
});
