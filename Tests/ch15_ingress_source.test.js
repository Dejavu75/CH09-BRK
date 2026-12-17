const test = require('node:test');
const assert = require('node:assert/strict');
const {createServer} = require('node:http');
const {once} = require('node:events');
const {createMcpIngress} = require('../src/routes/ch15_ingress.ts');
const issuer='https://example.test:44048', resource=issuer+'/mcp', scope='ages:tables:crud';
const metadata='/.well-known/oauth-protected-resource/mcp';
const info={resource,authorization_servers:[issuer],scopes_supported:[scope],bearer_methods_supported:['header']};
const bearer='Bearer '+'a'.repeat(64);
const env={ENABLE_CH15_MCP:'true'};
const config={issuer,resource,scope};
const payload='{"jsonrpc":"2.0","method":"tools/list","id":1}';
const post={method:'POST',headers:{authorization:bearer,'content-type':'application/json','mcp-protocol-version':'2025-06-18'},body:payload};

async function listen(t,handler) {
  const server=createServer(handler);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  return {server,url:'http://127.0.0.1:'+server.address().port};
}
async function fixture(t, profile=scope) {
  const hits=[];
  const state={info:{...info, scopes_supported:[profile]}};
  const target=await listen(t,async(req,res)=>{
    let body='';
    for await (const part of req) body+=part;
    hits.push({path:req.url,headers:req.headers,body});
    res.setHeader('content-type','application/json');
    if(req.url===metadata) return res.end(JSON.stringify(state.info));
    if(state.redirect) return res.writeHead(302,{location:'/ages'}).end();
    res.setHeader('set-cookie','never=forward');
    res.end(body);
  });
  const proxy=createMcpIngress({...env,CH15_MCP_URL:target.url},{...config,scope:profile},req=>req.headers.bad?undefined:issuer,v=>v===bearer);
  const front=await listen(t,(req,res)=>proxy(req,res,()=>res.writeHead(418).end()));
  return {state,hits,target,call:(path,opts)=>fetch(front.url+path,opts)};
}
test('disabled by default, rejects unsafe upstreams or inconsistent OAuth configuration',()=>{
  assert.equal(createMcpIngress({},undefined),undefined);
  assert.equal(createMcpIngress({ENABLE_CH15_MCP:'false'},undefined),undefined);
  assert.throws(()=>createMcpIngress(env,undefined));
  assert.throws(()=>createMcpIngress(env,{...config,resource:'http://localhost:41045/mcp'}));
  for(const url of [issuer,'http://ch15-amg:41045/ages','http://ch15-amg:41045?x','http://user@ch15-amg:41045','http://ch09-brk:41048'])
    assert.throws(()=>createMcpIngress({...env,CH15_MCP_URL:url},config,()=>issuer,()=>true));
});
test('only exact MCP paths; unauthenticated POST challenges without forwarding',async t=>{
  const {call,hits}=await fixture(t);
  for(const path of ['/ages/ping','/oauth/token','/ages-web/oauth/context','/mcp/heartbeat/beat','/health','/mcp/'])
    assert.equal((await call(path)).status,418);
  assert.equal((await call('/mcp?key=x',post)).status,400);
  assert.equal((await call('/mcp',{headers:{bad:'1'}})).status,403);
  const challenge=await call('/mcp',{method:'POST'});
  assert.equal(challenge.status,401);
  assert.ok(challenge.headers.get('www-authenticate').includes(issuer+metadata));
  for(const headers of [{authorization:'Bearer invalid'},{cookie:'x=1'},{ages_user_token:'x'},{'x-ch15-amg-key':'x'}])
    assert.ok([400,401].includes((await call('/mcp',{...post,headers:{...post.headers,...headers}})).status));
  assert.equal((await call('/mcp',{...post,body:'x'.repeat(16385)})).status,413);
  assert.equal(hits.length,0);
});
test('validates metadata, preserves protocol and bearer, never follows redirects or copies cookies',async t=>{
  const {call,hits,state}=await fixture(t);
  for (const path of [metadata,'/.well-known/oauth-protected-resource']) assert.deepEqual(await (await call(path)).json(),info);
  const reply=await call('/mcp',{...post,headers:{...post.headers,'x-unrelated':'ignored'}});
  assert.equal(reply.status,200);
  assert.equal(reply.headers.get('set-cookie'),null);
  assert.equal(await reply.text(),payload);
  const hit=hits.at(-1);
  assert.equal(hit.path,'/mcp');
  assert.equal(hit.body,payload);
  assert.equal(hit.headers.authorization,bearer);
  assert.equal(hit.headers['mcp-protocol-version'],'2025-06-18');
  assert.equal(hit.headers['x-unrelated'],undefined);
  assert.ok(hits.filter(h=>h.path===metadata).every(h=>!h.headers.authorization));
  state.redirect=true;
  assert.equal((await call('/mcp',post)).status,502);
  assert.equal(hits.filter(h=>h.path==='/mcp').length,2);
  state.info={...info,resource:'http://localhost:41045/mcp'};
  assert.equal((await call('/mcp',post)).status,502);
  assert.equal(hits.at(-1).path,metadata);
});
test('unavailable MCP leaves broker routing intact',async t=>{
  const {call,target}=await fixture(t);
  target.server.close();
  assert.equal((await call('/mcp',post)).status,502);
  assert.equal((await call('/ages/ping')).status,418);
});

test('ages:access forwards one API key without a bearer and refuses ambiguous identities',async t=>{
  const {call,hits}=await fixture(t,'ages:access');
  const headers={'content-type':'application/json','X-AGES-API-Key':'test-key'};
  for(const extra of [{authorization:bearer},{cookie:'session=x'},{'X-AGES-API-Key':'a,b'},{'X-AGES-API-Key':''}])
    assert.equal((await call('/mcp',{...post,headers:{...headers,...extra}})).status,400);
  assert.equal(hits.length,0);
  const legacy=await fixture(t);
  assert.equal((await legacy.call('/mcp',{...post,headers})).status,400);
  assert.equal((await call('/mcp',{...post,headers})).status,200);
  assert.equal(hits[0].headers['x-ages-api-key'],undefined);
  assert.equal(hits[1].headers['x-ages-api-key'],'test-key');
  assert.equal(hits[1].headers.authorization,undefined);
  assert.equal((await call('/mcp',post)).status,200);
  assert.equal(hits.at(-1).headers['x-ages-api-key'],undefined);
});
