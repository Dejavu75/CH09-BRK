const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {createServer} = require('node:http');
const {once} = require('node:events');
const {createAgesOAuthHandler, readAgesOAuthConfig} = require('../src/auth/ages_oauth.ts');
const {createMcpIngress} = require('../src/routes/ch15_ingress.ts');

const issuer = 'https://broker.example.test';
const resource = issuer + '/mcp';
const peerKey = 'a'.repeat(64);
const env = {BROKER_AGES_OAUTH_ISSUER:issuer, BROKER_AGES_OAUTH_RESOURCE:resource,
  BROKER_AGES_OAUTH_PEER_KEY:peerKey, BROKER_AGES_OAUTH_SCOPE:'ages:access'};
const callback = 'http://127.0.0.1:43204/callback';
const otherCallback = 'http://127.0.0.1:54231/callback/13ed060c-c33a-462a-9fe5-36372c88bb19';
const verifier = 'b'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const agesToken = 'au1.' + 'b'.repeat(64) + '.' + 'c'.repeat(64);

async function fixture(t, config = {issuer,resource,peerKey,scope:'ages:access'}, persistent) {
  let clock = 1, accessCalls = 0;
  const {issuer,resource} = config;
  const opts = {config, now:()=>persistent ? persistent.clock : clock, expectedOrigin:()=>issuer};
  const server = createServer(persistent ? persistent.start(opts) : createAgesOAuthHandler({...opts,
    sessionId:req=>req.headers.cookie==='ages-test-session' ? 'session' : undefined,
    access:async session=>{assert.equal(session,'session'); accessCalls++; return agesToken;}}));
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>{server.closeAllConnections(); return new Promise(r=>server.close(r));});
  const req = (path, options={}) => fetch('http://127.0.0.1:'+server.address().port+path,{redirect:'manual',...options});
  const post = (path, fields, headers={}) => req(path,{method:'POST',headers,body:new URLSearchParams(fields)});
  const register = data => req('/oauth/register',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({redirect_uris:[callback],token_endpoint_auth_method:'none',
      grant_types:['authorization_code','refresh_token'],response_types:['code'],...data})});
  const authorize = (client, overrides={}, headers={cookie:'ages-test-session'}) => req('/oauth/authorize?'+new URLSearchParams({
    client_id:client.client_id,redirect_uri:client.redirect_uris[0],response_type:'code',state:'client-state',
    resource,code_challenge:challenge,code_challenge_method:'S256',...overrides}),{headers});
  const approve = async (client, decision='allow', headers={cookie:'ages-test-session',origin:issuer}) => {
    const consent = await authorize(client);
    assert.equal(consent.status,200);
    const page = await consent.text();
    const request = /name="request" value="([a-f0-9]{64})"/.exec(page)?.[1];
    const csrf = /name="csrf" value="([a-f0-9]{64})"/.exec(page)?.[1];
    assert.ok(request && csrf);
    const result = await post('/oauth/authorize',{request,csrf,decision},headers);
    return {result, page, consent};
  };
  const exchange = (client, code, overrides={}) => post('/oauth/token',{grant_type:'authorization_code',
    code,client_id:client.client_id,redirect_uri:client.redirect_uris[0],resource,code_verifier:verifier,...overrides});
  const refresh = (client, token, overrides={}) => post('/oauth/token',{grant_type:'refresh_token',
    refresh_token:token,client_id:client.client_id,...overrides});
  const context = token => req('/ages-web/oauth/context',{method:'POST',
    headers:{authorization:'Bearer '+token,'x-ch15-amg-key':peerKey}});
  return {req,register,authorize,approve,exchange,refresh,context,advance:ms=>clock+=ms,accessCalls:()=>accessCalls};
}

test('ages:access opts in to URL-only discovery without static client configuration', async t => {
  const configured = readAgesOAuthConfig(env);
  assert.equal(configured.scope,'ages:access');
  assert.ok(!configured.clientId && !configured.redirectUri);
  assert.throws(()=>readAgesOAuthConfig({BROKER_AGES_OAUTH_SCOPE:'ages:access'}),/Incomplete/);
  assert.throws(()=>readAgesOAuthConfig({...env,BROKER_AGES_OAUTH_SCOPE:'ages:orders:read'}),/Incomplete/);
  assert.throws(()=>readAgesOAuthConfig({...env,BROKER_AGES_OAUTH_CLIENT_ID:'partial'}),/Incomplete/);
  const f = await fixture(t,configured);
  const metadata = await (await f.req('/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.registration_endpoint,issuer+'/oauth/register');
  assert.deepEqual(metadata.scopes_supported,['ages:access']);
  assert.deepEqual(metadata.code_challenge_methods_supported,['S256']);
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported,['none']);
});

const claudeCallback = 'https://claude.ai/api/mcp/auth_callback';

test('Claude web uses exact DCR callback, consent, PKCE and rotating refresh', async t => {
  const f = await fixture(t);
  const web = {redirect_uris:[claudeCallback],application_type:'web'};
  const registration = await f.register(web);
  assert.equal(registration.status,201);
  const client = await registration.json();
  assert.deepEqual(client.redirect_uris,[claudeCallback]);
  assert.equal(client.token_endpoint_auth_method,'none');
  assert.ok(!('client_secret' in client));
  assert.equal((await f.register({redirect_uris:[claudeCallback]})).status,201);
  assert.equal((await f.authorize(client,{redirect_uri:callback})).status,400);
  assert.equal((await f.authorize(client,{code_challenge_method:'plain'})).status,400);
  const {result,consent} = await f.approve(client);
  assert.equal(result.status,303);
  assert.ok(consent.headers.get('content-security-policy').includes("form-action 'self' https://claude.ai;"));
  const target = new URL(result.headers.get('location'));
  assert.equal(target.origin+target.pathname,claudeCallback);
  assert.equal(target.searchParams.get('state'),'client-state');
  const code = target.searchParams.get('code');
  assert.equal((await f.exchange(client,code,{redirect_uri:callback})).status,400);
  const issued = await (await f.exchange(client,code)).json();
  assert.equal(issued.scope,'ages:access');
  const next = await (await f.refresh(client,issued.refresh_token)).json();
  assert.notEqual(next.refresh_token,issued.refresh_token);
  assert.equal((await f.context(next.access_token)).status,200);
  assert.equal((await f.context(issued.access_token)).status,401);
});

test('Claude registration is not a generic web redirect or confidential client', async t => {
  const f = await fixture(t);
  for (const uri of [claudeCallback+'/',claudeCallback+'?x',claudeCallback+'#x',
    claudeCallback.replace('claude.ai','claude.ai.example'),claudeCallback.replace('https:','http:'),
    claudeCallback.replace('claude.ai','user@claude.ai'),claudeCallback.replace('claude.ai','claude.ai:443')]) {
    assert.equal((await f.register({redirect_uris:[uri]})).status,400);
  }
  for (const data of [{redirect_uris:[claudeCallback,callback]},{token_endpoint_auth_method:'client_secret_post'},
    {application_type:'native'},{scope:'other'}]) {
    assert.equal((await f.register({redirect_uris:[claudeCallback],...data})).status,400);
  }
});

test('Codex on 40433 retains native registration, authorization and refresh', async t => {
  const origin = issuer+':40433';
  const f = await fixture(t,{issuer:origin,resource:origin+'/mcp',peerKey,scope:'ages:access'});
  assert.equal((await f.register({redirect_uris:[claudeCallback]})).status,400);
  const client = await (await f.register({application_type:'native'})).json();
  const {result} = await f.approve(client);
  const target = new URL(result.headers.get('location'));
  assert.equal(target.searchParams.get('iss'),origin);
  assert.equal(target.origin+target.pathname,callback);
  const issued = await (await f.exchange(client,target.searchParams.get('code'))).json();
  assert.equal((await f.refresh(client,issued.refresh_token)).status,200);
});

test('registration creates only public client IDs for exact native loopback redirects', async t => {
  const f = await fixture(t);
  const registration = await f.register({scope:'ages:access',client_name:'Unverified name'});
  assert.equal(registration.status,201);
  assert.equal(registration.headers.get('cache-control'),'no-store');
  const first = await registration.json();
  assert.equal(first.token_endpoint_auth_method,'none');
  assert.equal(first.scope,'ages:access');
  assert.deepEqual(first.redirect_uris,[callback]);
  assert.deepEqual(first.grant_types,['authorization_code','refresh_token']);
  assert.deepEqual(first.response_types,['code']);
  assert.ok(first.client_id);
  assert.ok(!('client_secret' in first) && !('client_name' in first));
  const second = await (await f.register({redirect_uris:[otherCallback]})).json();
  assert.deepEqual(second.redirect_uris,[otherCallback]);
  assert.notEqual(second.client_id,first.client_id);
});

test('registration rejects unsafe or ambiguous redirects and incompatible public-client metadata', async t => {
  const f = await fixture(t);
  for (const invalid of ['http://localhost:43204/callback','http://[::1]:43204/callback','http://127.1:43204/callback',
    'https://127.0.0.1:43204/callback','http://127.0.0.1/callback','http://127.0.0.1:0/callback',
    'http://127.0.0.1:70000/callback','http://127.0.0.1:43204/callback?x=1','http://127.0.0.1:43204/callback#x',
    'http://u@127.0.0.1:43204/callback','http://127.0.0.1:43204/callback/%2f','http://127.0.0.1:43204/callback/../callback',
    'http://127.0.0.1:43204/elsewhere','http://127.0.0.1:43204/callback\n','http://198.51.100.1:43204/callback']) {
    const rejected = await f.register({redirect_uris:[invalid]});
    assert.equal(rejected.status,400,invalid);
    assert.equal((await rejected.json()).error,'invalid_redirect_uri',invalid);
  }
  for (const invalid of [{redirect_uris:[callback,otherCallback]}, {token_endpoint_auth_method:'client_secret_basic'},
    {grant_types:['authorization_code','client_credentials']},{response_types:['token']},
    {application_type:'web'},{scope:'ages:orders:read'}]) {
    assert.equal((await f.register(invalid)).status,400);
  }
});

test('registration rejects oversized and malformed bodies and limits repeated requests', async t => {
  const f = await fixture(t);
  const post = body => f.req('/oauth/register',{method:'POST',headers:{'content-type':'application/json'},body});
  assert.equal((await post('{')).status,400);
  assert.equal((await post(JSON.stringify({redirect_uris:[callback],client_name:'x'.repeat(8193)}))).status,413);
  let rateLimited = false;
  for (let i=0;i<122;i++) {
    const reply = await f.register({});
    if (reply.status===429) {rateLimited=true; break;}
    assert.equal(reply.status,201);
  }
  assert.ok(rateLimited);
  f.advance(60001);
  assert.equal((await f.register({})).status,201);
});

test('unused registration capacity is bounded and expiring registrations release it', async t => {
  const f = await fixture(t);
  const first = await (await f.register({})).json();
  for (let i=1;i<192;i++) {
    if (i%24===0) f.advance(60001);
    assert.equal((await f.register({})).status,201);
  }
  f.advance(60001);
  assert.equal((await f.register({})).status,503);
  f.advance(600001);
  assert.equal((await f.authorize(first)).status,400);
  assert.equal((await f.register({})).status,201);
});

test('single consent preserves creator, callback, PKCE, audience and AGES identity across renewal', async t => {
  const f = await fixture(t);
  const spoofedName = '<b>Trust this app!</b>';
  const client = await (await f.register({client_name:spoofedName,redirect_uris:[otherCallback]})).json();
  // A second client can independently register the same callback, but cannot exchange another client’s credentials.
  const other = await (await f.register({redirect_uris:[otherCallback]})).json();
  for (const parameters of [{client_id:'unknown'},{redirect_uri:callback},
    {scope:'ages:orders:read'},{scope:'ages:access ages:orders:read'},{resource:issuer+'/other'},
    {code_challenge_method:'plain'}]) {
    const rejected = await f.authorize(client,parameters);
    assert.equal(rejected.status,400);
    assert.equal(rejected.headers.get('location'),null);
  }
  const anonymous = await f.authorize(client,{},{}); assert.equal(anonymous.status,200);
  assert.doesNotMatch(await anonymous.text(),/name="decision"/);
  assert.equal((await f.authorize(client,{scope:'ages:access'})).status,200);
  const {result,page,consent} = await f.approve(client);
  assert.match(page,/Permitir/); assert.match(page,/Denegar/);
  assert.match(page,/permisos de tu usuario/);
  assert.match(page,/ages:access/);
  assert.ok(!page.includes('Trust this app!'));
  assert.match(consent.headers.get('content-security-policy'),/form-action 'self' http:\/\/127\.0\.0\.1:54231;/);
  assert.equal(result.status,303);
  const location = new URL(result.headers.get('location'));
  assert.equal(location.origin+location.pathname,otherCallback);
  assert.equal(location.searchParams.get('state'),'client-state');
  assert.equal(location.searchParams.get('iss'),issuer);
  const code = location.searchParams.get('code');
  for (const rejected of [await f.exchange(other,code),await f.exchange(client,code,{redirect_uri:callback}),
    await f.exchange(client,code,{resource:issuer+'/other'})]) assert.equal(rejected.status,400);
  assert.equal(f.accessCalls(),0);
  const response = await f.exchange(client,code);
  assert.equal(response.status,200);
  const issued = await response.json();
  assert.equal(issued.scope,'ages:access');
  assert.deepEqual(await (await f.context(issued.access_token)).json(),{ages_user_token:agesToken,scope:'ages:access'});
  assert.equal((await f.exchange(client,code)).status,400);
  assert.equal((await f.refresh(other,issued.refresh_token)).status,400);
  assert.equal((await f.refresh(client,issued.refresh_token,{resource:issuer+'/other'})).status,400);
  assert.equal((await f.refresh(client,issued.refresh_token,{scope:'ages:tables:read'})).status,400);
  f.advance(600001); // The ten-minute unauthenticated registration window is not a refresh deadline.
  const refreshed = await f.refresh(client,issued.refresh_token);
  assert.equal(refreshed.status,200);
  const next = await refreshed.json();
  assert.notEqual(next.refresh_token,issued.refresh_token);
  assert.equal((await f.refresh(other,issued.refresh_token)).status,400);
  assert.deepEqual(await (await f.context(next.access_token)).json(),{ages_user_token:agesToken,scope:'ages:access'});
  assert.equal((await f.context(issued.access_token)).status,401);
  const missingProof = await f.approve(client);
  assert.equal((await f.exchange(client,new URL(missingProof.result.headers.get('location')).searchParams.get('code'),
    {code_verifier:'c'.repeat(43)})).status,400);
  const denied = await f.approve(client,'deny');
  const deniedCallback = new URL(denied.result.headers.get('location'));
  assert.equal(deniedCallback.origin+deniedCallback.pathname,otherCallback);
  assert.equal(deniedCallback.searchParams.get('error'),'access_denied');
  assert.equal(deniedCallback.searchParams.get('code'),null);
});

test('legacy discovery stays static and requires its prior explicit scope and callback', async t => {
  const scope = 'ages:orders:read';
  const f = await fixture(t,{issuer,resource,peerKey,scope,clientId:'legacy-codex',redirectUri:callback});
  const metadata = await (await f.req('/.well-known/oauth-authorization-server')).json();
  assert.ok(!('registration_endpoint' in metadata));
  assert.deepEqual(metadata.scopes_supported,[scope]);
  assert.equal((await f.register({})).status,404);
  const client = {client_id:'legacy-codex',redirect_uris:[callback]};
  assert.equal((await f.authorize(client)).status,400);
  assert.equal((await f.authorize(client,{scope})).status,200);
  assert.equal((await f.authorize(client,{scope,redirect_uri:otherCallback})).status,400);
});

test('Codex GET probe starts access-mode discovery without forwarding or enabling SSE', async t => {
  const listen = async scope => {
    const config={issuer,resource,scope};
    const ingress=createMcpIngress({ENABLE_CH15_MCP:'true'},config,()=>issuer,bearer=>bearer==='Bearer known');
    const server=createServer((req,res)=>ingress(req,res,()=>res.writeHead(418).end()));
    server.listen(0,'127.0.0.1'); await once(server,'listening');
    t.after(()=>{server.closeAllConnections(); return new Promise(r=>server.close(r));});
    return (headers={}) => fetch('http://127.0.0.1:'+server.address().port+'/mcp',{headers});
  };
  const accessProbe=await listen('ages:access');
  for (const headers of [{},{authorization:'Bearer unknown'}]) {
    const reply=await accessProbe(headers);
    assert.equal(reply.status,401);
    assert.equal(reply.headers.get('www-authenticate'),
      'Bearer resource_metadata="'+issuer+'/.well-known/oauth-protected-resource/mcp", scope="ages:access"');
  }
  const authenticated=await accessProbe({authorization:'Bearer known'});
  assert.equal(authenticated.status,405);
  assert.equal(authenticated.headers.get('allow'),'POST');
  assert.equal((await (await listen('ages:orders:read'))()).status,405);
});

test('expired access renews and refresh replay invalidates successor access', async t => {
  const f = await fixture(t);
  const client = await (await f.register({})).json();
  const approved = await f.approve(client);
  const code = new URL(approved.result.headers.get('location')).searchParams.get('code');
  const issued = await (await f.exchange(client, code)).json();
  f.advance(300001);
  assert.equal((await f.context(issued.access_token)).status, 401);
  const renewed = await f.refresh(client, issued.refresh_token);
  assert.equal(renewed.status, 200);
  const next = await renewed.json();
  assert.deepEqual(await (await f.context(next.access_token)).json(),
    {ages_user_token: agesToken, scope: 'ages:access'});
  assert.equal((await f.refresh(client, issued.refresh_token)).status, 400);
  assert.equal((await f.context(next.access_token)).status, 401);
});

test('SQLite restores the same CH15 grant, AGES rotation and replay protection across restarts', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const {createAgesWebHandler} = require('../src/auth/ages_web.ts');
  const {openOAuthState} = require('../src/auth/oauth_state.ts');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'broker-oauth-'));
  const file = path.join(dir,'sessions.sqlite');
  let state, cookie, generation = 0;
  t.after(()=>{state?.close(); fs.rmSync(dir,{recursive:true,force:true});});
  const token = () => 'a'.repeat(64)+'.'+String(generation).repeat(64);
  const persistent = {clock:1000, start(opts) {
    state?.close();
    state = openOAuthState(file,opts.config,opts.now);
    const web = createAgesWebHandler({...opts,state,invoke:async (op,headers)=>{
      if (op==='refresh') assert.equal(headers.AGES_REFRESH_TOKEN,'ar1.'+token());
      else assert.equal(generation,0);
      generation++;
      return {status:200,body:JSON.stringify({login:'Autorizado',expires_in:900,
        AGES_USER_TOKEN:'au1.'+token(),AGES_REFRESH_TOKEN:'ar1.'+token()})};
    }});
    const oauth = createAgesOAuthHandler({...opts,state,sessionId:web.oauthSessionId,access:web.oauthAccess});
    return (req,res)=>{
      if (req.headers.cookie==='ages-test-session') req.headers.cookie=cookie;
      return req.url==='/login'||req.url==='/logout' ? web(req,res) : oauth(req,res);
    };
  }};
  const restart = () => fixture(t,undefined,persistent);
  let f = await restart();
  const login = await f.req('/login',{method:'POST',headers:{origin:issuer},
    body:new URLSearchParams({usuario:'example',contrasena:'synthetic'})});
  assert.equal(login.status,303);
  cookie = login.headers.get('set-cookie').split(';')[0];
  const client = await (await f.register()).json();
  async function issue() {
    const {result} = await f.approve(client);
    const code = new URL(result.headers.get('location')).searchParams.get('code');
    return (await f.exchange(client,code)).json();
  }
  const first = await issue();
  f = await restart();
  assert.equal((await f.context(first.access_token)).status,200);
  assert.equal(generation,1);
  for (const name of fs.readdirSync(dir)) {
    const data = fs.readFileSync(path.join(dir,name));
    for (const secret of [token(),first.refresh_token,first.access_token,cookie.split('=')[1]])
      assert.equal(data.includes(secret),false);
  }
  persistent.clock += 901000;
  assert.equal((await f.context(first.access_token)).status,401);
  const next = await (await f.refresh(client,first.refresh_token)).json();
  assert.equal(generation,2);
  f = await restart();
  assert.equal((await f.context(next.access_token)).status,200);
  const sibling = await issue();
  assert.equal((await f.refresh(client,first.refresh_token)).status,400);
  f = await restart();
  assert.equal((await f.context(next.access_token)).status,401);
  assert.equal((await f.refresh(client,next.refresh_token)).status,400);
  persistent.clock += 901000;
  const last = await (await f.refresh(client,sibling.refresh_token)).json();
  assert.equal(generation,3);
  f = await restart();
  assert.equal((await f.context(last.access_token)).status,200);
  assert.equal((await f.req('/logout',{method:'POST',headers:{origin:issuer,cookie}})).status,204);
  f = await restart();
  assert.equal((await f.context(last.access_token)).status,401);
  assert.equal((await f.refresh(client,last.refresh_token)).status,400);
});

test('SQLite refuses to reopen without its key and leaves the database intact', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const {openOAuthState} = require('../src/auth/oauth_state.ts');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'oauth-key-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,'sessions.sqlite');
  const db = path.join(dir,'ages-oauth.sqlite');
  const key = path.join(dir,'ages-oauth.key');
  const config = {issuer,resource,peerKey,scope:'ages:access'};
  openOAuthState(file,config).close();
  const before = fs.readFileSync(db);
  fs.renameSync(key,key+'.old');
  assert.throws(()=>openOAuthState(file,config),{code:'ENOENT'});
  assert.deepEqual(fs.readFileSync(db),before);
  assert.equal(fs.existsSync(key),false);
});
