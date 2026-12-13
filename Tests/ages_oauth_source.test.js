const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {createServer} = require('node:http');
const {once} = require('node:events');
const {createAgesOAuthHandler, readAgesOAuthConfig} = require('../src/auth/ages_oauth.ts');
const {createAgesWebHandler} = require('../src/auth/ages_web.ts');

const issuer = 'https://broker.example.test';
const resource = 'http://127.0.0.1:43123/mcp';
const redirectUri = 'http://127.0.0.1:43124/callback';
const peerKey = 'f'.repeat(64);
const verifier = 'a'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const config = {issuer, resource, redirectUri, clientId:'codex-local', peerKey};
const agesPair = c => ({status:200, body:JSON.stringify({login:'Autorizado',
  AGES_USER_TOKEN:'au1.'+'a'.repeat(64)+'.'+c.repeat(64),
  AGES_REFRESH_TOKEN:'ar1.'+'a'.repeat(64)+'.'+c.repeat(64), expires_in:900})});

async function fixture(t, scope = "ages:orders:read") {
  let clock = 0, rotations = 0, oauth;
  const web = createAgesWebHandler({expectedOrigin:()=>issuer, now:()=>clock,
    oauthReturn: id => oauth.isPending(id),
    invoke:async op=>{if(op==='refresh') rotations++; return agesPair(op==='login'?'b':'c');}});
  oauth = createAgesOAuthHandler({config:{...config, scope, ...(scope==='ages:vehicle-types:test-crud'?{allowTestVehicleWrites:true}:{}), ...(scope==='ages:customer-categories:test-crud'?{allowTestCustomerCategoryWrites:true}:{}), ...(scope==='ages:article-fixtures:test-crud'?{allowTestArticleFixtures:true}:{}), ...(scope==='ages:customer-reference:test-crud'?{allowTestCustomerReferences:true}:{}), ...(scope==='ages:cost-centers:test-crud'?{allowTestCostCenterFixtures:true}:{}), ...(scope==='ages:freight-carriers:test-crud'?{allowTestFreightCarriers:true}:{}), ...(scope==='ages:isolated-fixtures:test-crud'?{allowTestIsolatedFixtures:true}:{})}, expectedOrigin:()=>issuer, now:()=>clock,
    sessionId:web.oauthSessionId, access:web.oauthAccess});
  const server = createServer((req,res)=>{
    if(req.url.startsWith('/ages-web/') && !req.url.startsWith('/ages-web/oauth/')) {
      req.url = req.url.slice('/ages-web'.length); return web(req,res);
    }
    return oauth(req,res);
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>{server.closeAllConnections();return new Promise(r=>server.close(r));});
  const base='http://127.0.0.1:'+server.address().port;
  const req=(path,init={})=>fetch(base+path,{redirect:'manual',...init});
  const post=(path,form,headers={})=>req(path,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded',...headers},body:new URLSearchParams(form)});
  const authorize=(extra={},headers={})=>req('/oauth/authorize?'+new URLSearchParams({response_type:'code',client_id:config.clientId,
    redirect_uri:redirectUri,resource,scope,state:'original-state',code_challenge:challenge,code_challenge_method:'S256',...extra}),{headers});
  async function grant(){
    const initial=await authorize(); assert.equal(initial.status,200);
    const html=await initial.text(); const pending=/name="oauth_request" value="([a-f0-9]+)"/.exec(html)[1];
    const login=await post('/ages-web/login',{usuario:'synthetic',contrasena:'synthetic-pass',oauth_request:pending},{origin:issuer});
    assert.equal(login.status,303); assert.equal(login.headers.get('location'),'/oauth/authorize?request='+pending);
    const cookie=login.headers.get('set-cookie').split(';')[0];
    const consent=await req(login.headers.get('location'),{headers:{cookie}});
    const page=await consent.text(); assert.ok(page.includes(scope));
    const csrf=/name="csrf" value="([a-f0-9]+)"/.exec(page)[1];
    const approval=await post('/oauth/authorize',{request:pending,csrf,decision:'allow'},{origin:issuer,cookie});
    assert.equal(approval.status,303); const location=new URL(approval.headers.get('location'));
    assert.equal(location.origin+location.pathname,redirectUri); assert.equal(location.searchParams.get('state'),'original-state');
    assert.equal(location.searchParams.get('iss'),issuer);
    return {code:location.searchParams.get('code'),cookie,pending,csrf,page};
  }
  const exchange=(code,extra={})=>post('/oauth/token',{grant_type:'authorization_code',code,client_id:config.clientId,
    redirect_uri:redirectUri,resource,code_verifier:verifier,...extra});
  const context=(token,headers={})=>req('/ages-web/oauth/context',{method:'POST',headers:{authorization:'Bearer '+token,'X-CH15-AMG-Key':peerKey,...headers}});
  return {acceptsBearer:oauth.acceptsBearer,req,post,authorize,grant,exchange,context,advance:(ms=880000)=>clock+=ms,rotations:()=>rotations};
}

test('AGES MCP login and permission confirmation use the ecosystem style in Latin American Spanish', async t => {
  const f = await fixture(t);
  const initial = await f.authorize();
  const loginPage = await initial.text();
  function assertModulePage(response, html) {
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/html; charset=utf-8$/);
    assert.match(html, /<html lang="es-419">/);
    assert.match(html, /<h1 id="login-title">AGES MCP<\/h1>/);
    assert.match(html, /name="viewport"/);
    assert.match(html, /class="login-panel"/);
    const css = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1];
    assert.ok(css);
    assert.match(css, /width: min\(440px, 100%\)/);
    assert.match(css, /radial-gradient/);
    const hash = createHash('sha256').update(css).digest('base64');
    assert.equal(response.headers.get('content-security-policy'),
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' " +
      new URL(redirectUri).origin + "; style-src 'sha256-" + hash + "'");
    assert.doesNotMatch(html, />\s*(?:Allow|Cancel|Deny|Sign in|Password)\b/i);
  }
  assertModulePage(initial, loginPage);
  assert.match(loginPage, /<label>Usuario GES <input name="usuario" autocomplete="username" required>/);
  assert.match(loginPage, /<label>Contraseña <input name="contrasena" type="password" autocomplete="current-password" required>/);
  assert.match(loginPage, />Ingresar<\/button>/);
  const pending = /name="oauth_request" value="([a-f0-9]{64})"/.exec(loginPage)[1];
  const login = await f.post('/ages-web/login', {usuario:'synthetic',contrasena:'synthetic-pass',oauth_request:pending}, {origin:issuer});
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const consent = await f.req(login.headers.get('location'), {headers:{cookie}});
  const consentPage = await consent.text();
  assertModulePage(consent, consentPage);
  assert.match(consentPage, /Confirmar autorización/);
  assert.match(consentPage, /consultar pedidos/);
  assert.match(consentPage, /Permiso: <code>ages:orders:read<\/code>/);
  assert.match(consentPage, /name="decision" value="allow">Permitir<\/button>/);
  assert.match(consentPage, /name="decision" value="deny">Denegar<\/button>/);
  const standalone = await f.req('/ages-web/');
  assert.equal(standalone.status, 200);
  const standalonePage = await standalone.text();
  assert.match(standalonePage, /<h1 id="login-title">Conectar con AGES<\/h1>/);
  assert.doesNotMatch(standalonePage, /AGES MCP|oauth_request|name="decision"/);
});

test('OAuth boundaries: exact registration, PKCE, resource and scope; no redirect on invalid request',async t=>{
  const f=await fixture(t);
  for(const extra of [{redirect_uri:'https://evil.test/callback'},{client_id:'other'},{resource:issuer},
    {scope:'admin'},{code_challenge_method:'plain'},{code_challenge:'short'},{response_type:'token'}]){
    const r=await f.authorize(extra);assert.equal(r.status,400);assert.equal(r.headers.get('location'),null);
  }
  const metadata=await (await f.req('/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.issuer,issuer);assert.deepEqual(metadata.code_challenge_methods_supported,['S256']);
  assert.equal(metadata.registration_endpoint,undefined);
  const g=await f.grant();
  assert.equal((await f.exchange(g.code,{code_verifier:'b'.repeat(43)})).status,400);
  const second=await f.grant();const r=await f.exchange(second.code);assert.equal(r.status,200);
  const tokens=await r.json();assert.equal(tokens.token_type,'Bearer');assert.equal(tokens.scope,'ages:orders:read');
  assert.doesNotMatch(JSON.stringify(tokens),/au1\.|ar1\.|synthetic/);
  assert.equal((await f.exchange(second.code)).status,400);
  assert.equal((await f.context(tokens.access_token)).status,200);
  assert.equal((await f.context(tokens.access_token,{'X-CH15-AMG-Key':'e'.repeat(64)})).status,401);
  assert.equal((await f.context(tokens.access_token,{cookie:second.cookie})).status,401);
});

test('OAuth refresh is single-owner and shares AGES rotation; logout invalidates grants',async t=>{
  const f=await fixture(t);const g=await f.grant();const tokens=await (await f.exchange(g.code)).json();
  f.advance();
  const refresh=()=>f.post('/oauth/token',{grant_type:'refresh_token',refresh_token:tokens.refresh_token,client_id:config.clientId,resource});
  const results=await Promise.all([refresh(),f.post('/ages-web/refresh',{}, {origin:issuer,cookie:g.cookie})]);
  assert.deepEqual(results.map(r=>r.status),[200,200]);
  const next=await results[0].json();assert.notEqual(next.refresh_token,tokens.refresh_token);
  assert.equal(f.rotations(),1);assert.equal((await f.context(tokens.access_token)).status,401);
  assert.equal((await f.context(next.access_token)).status,200);
  await f.post('/ages-web/logout',{}, {origin:issuer,cookie:g.cookie});
  assert.equal((await f.context(next.access_token)).status,401);
});

test('Replaying a consumed OAuth refresh revokes its OAuth family without repeating AGES',async t=>{
  const f=await fixture(t);const g=await f.grant();const tokens=await (await f.exchange(g.code)).json();
  const refresh=token=>f.post('/oauth/token',{grant_type:'refresh_token',refresh_token:token,client_id:config.clientId,resource});
  const next=await (await refresh(tokens.refresh_token)).json();
  assert.equal((await f.context(next.access_token)).status,200);
  assert.equal((await refresh(tokens.refresh_token)).status,400);
  assert.equal((await f.context(next.access_token)).status,401);
  assert.equal((await refresh(next.refresh_token)).status,400);
  assert.equal(f.rotations(),0);
});

test('Consent requires same-origin and bound session; callback cannot be chosen in form',async t=>{
  const f=await fixture(t);const g=await f.grant();
  const body={request:g.pending,csrf:g.csrf,decision:'allow'};
  assert.equal((await f.post('/oauth/authorize',body,{origin:'https://evil.test',cookie:g.cookie})).status,403);
  assert.equal((await f.post('/oauth/authorize',body,{origin:issuer})).status,400);
  assert.equal((await f.post('/ages-web/login',{usuario:'a',contrasena:'b',oauth_request:'x'.repeat(64)},{origin:issuer})).status,400);
  const grant=await f.grant();
  assert.equal((await f.exchange(grant.code,{resource:'https://evil.test/mcp'})).status,400);
});

test('Pending, codes and tokens expire; consent cannot be replayed or silently approved',async t=>{
  const f=await fixture(t);const login=await f.post('/ages-web/login',{usuario:'a',contrasena:'b'},{origin:issuer});
  const cookie=login.headers.get('set-cookie').split(';')[0];
  const page=await (await f.authorize({}, {cookie})).text();
  const pending=/name="request" value="([a-f0-9]+)"/.exec(page)[1];
  const csrf=/name="csrf" value="([a-f0-9]+)"/.exec(page)[1];
  const form={request:pending,csrf,decision:'allow'};
  assert.equal((await f.post('/oauth/authorize',{...form,csrf:'0'.repeat(64)},{origin:issuer,cookie})).status,400);
  assert.equal((await f.post('/oauth/authorize',form,{cookie})).status,403);
  const denied=await f.post('/oauth/authorize',{...form,decision:'deny'},{origin:issuer,cookie});
  assert.equal(new URL(denied.headers.get('location')).searchParams.get('error'),'access_denied');
  assert.equal((await f.post('/oauth/authorize',form,{origin:issuer,cookie})).status,400);
  const g=await f.grant();f.advance(120001);assert.equal((await f.exchange(g.code)).status,400);
  const fresh=await f.grant();const token=await (await f.exchange(fresh.code)).json();
  f.advance(300001);assert.equal((await f.context(token.access_token)).status,401);
  f.advance(7*86400000);assert.equal((await f.post('/oauth/token',{grant_type:'refresh_token',refresh_token:token.refresh_token,client_id:config.clientId,resource})).status,400);
});

test('OAuth config is absent by default and fails closed on partial or unsafe configuration',()=>{
  assert.equal(readAgesOAuthConfig({}),undefined);
  const env={BROKER_AGES_OAUTH_ISSUER:issuer,BROKER_AGES_OAUTH_RESOURCE:resource,
    BROKER_AGES_OAUTH_CLIENT_ID:config.clientId,BROKER_AGES_OAUTH_REDIRECT_URI:redirectUri,BROKER_AGES_OAUTH_PEER_KEY:peerKey};
  assert.deepEqual(readAgesOAuthConfig(env),config);
  for(const [key,value] of [['BROKER_AGES_OAUTH_ISSUER','http://broker.test'],['BROKER_AGES_OAUTH_REDIRECT_URI','http://evil.test/callback'],
    ['BROKER_AGES_OAUTH_RESOURCE','http://evil.test/mcp'],['BROKER_AGES_OAUTH_PEER_KEY','bad']])assert.throws(()=>readAgesOAuthConfig({...env,[key]:value}));
  assert.throws(()=>readAgesOAuthConfig({BROKER_AGES_OAUTH_ISSUER:issuer}));
});

test('Refresh without an explicit resource keeps the original CH15 audience',async t=>{
  const f=await fixture(t);const g=await f.grant();
  const initial={grant_type:'authorization_code',code:g.code,client_id:config.clientId,
    redirect_uri:redirectUri,code_verifier:verifier};
  assert.equal((await f.post('/oauth/token',initial)).status,400);
  const pair=await (await f.exchange(g.code)).json();f.advance();
  const renewal={grant_type:'refresh_token',client_id:config.clientId,refresh_token:pair.refresh_token};
  assert.equal((await f.post('/oauth/token',{...renewal,resource:issuer})).status,400);
  assert.equal((await f.post('/oauth/token',{...renewal,resource:''})).status,400);
  const ok=await f.post('/oauth/token',renewal);assert.equal(ok.status,200);
  const next=await ok.json();assert.equal((await f.context(next.access_token)).status,200);
  assert.equal(f.rotations(),1);
});

test('Articles OAuth profile binds consent, token and private context to articles', async t => {
  const scope = 'ages:articles:read';
  const f = await fixture(t,scope);
  const metadata = await (await f.req('/.well-known/oauth-authorization-server')).json();
  assert.deepEqual(metadata.scopes_supported, [scope]);
  assert.equal((await f.authorize({scope:'ages:orders:read'})).status,400);
  const g = await f.grant();
  const tokens = await (await f.exchange(g.code)).json();
  assert.equal(tokens.scope, scope);
  const context = await (await f.context(tokens.access_token)).json();
  assert.equal(context.scope, scope);
  assert.match(context.ages_user_token, /^au1\./);
  const refresh = await f.post('/oauth/token',{grant_type:'refresh_token',refresh_token:tokens.refresh_token,client_id:config.clientId,scope:'ages:orders:read'});
  assert.equal(refresh.status,400);
  const next = await (await f.post('/oauth/token',{grant_type:'refresh_token',refresh_token:tokens.refresh_token,client_id:config.clientId})).json();
  assert.equal(next.scope,scope);
});

test('Reports scope preserves consent and rejects article or order grants',async t=>{
 const scope='ages:reports:read',f=await fixture(t,scope);
 const metadata=await(await f.req('/.well-known/oauth-authorization-server')).json();
 assert.deepEqual(metadata.scopes_supported,[scope]);
 assert.equal((await f.authorize({scope:'ages:articles:read'})).status,400);
 assert.equal((await f.authorize({scope:'ages:orders:read'})).status,400);
 const grant=await f.grant(),tokens=await(await f.exchange(grant.code)).json();
 assert.equal(tokens.scope,scope);
 assert.equal((await(await f.context(tokens.access_token)).json()).scope,scope);
});

test('Tables scope is explicit in consent and private context',async t=>{
 const scope='ages:tables:read',f=await fixture(t,scope);
 assert.deepEqual((await(await f.req('/.well-known/oauth-authorization-server')).json()).scopes_supported,[scope]);
 assert.equal((await f.authorize({scope:'ages:reports:read'})).status,400);
 const g=await f.grant(),r=await f.exchange(g.code);
 assert.equal(r.status,200);
 const tokens=await r.json();assert.equal(tokens.scope,scope);
 assert.equal((await(await f.context(tokens.access_token)).json()).scope,scope);
});

test('Testing vehicle scope needs explicit enablement and cannot reuse table grants',async t=>{
 const scope='ages:vehicle-types:test-crud';
 assert.throws(()=>createAgesOAuthHandler({config:{...config,scope}}),/disabled/);
 const f=await fixture(t,scope);
 assert.equal((await f.authorize({scope:'ages:tables:read'})).status,400);
 const g=await f.grant(),r=await f.exchange(g.code);
 assert.equal(r.status,200);
 const pair=await r.json();
 assert.equal(pair.scope,scope);
 assert.equal((await(await f.context(pair.access_token)).json()).scope,scope);
});

test('Customer category write scope is opt-in and cannot reuse vehicle grants',async t=>{
 const scope='ages:customer-categories:test-crud';
 assert.throws(()=>createAgesOAuthHandler({config:{...config,scope}}),/disabled/);
 const f=await fixture(t,scope);
 assert.equal((await f.authorize({scope:'ages:vehicle-types:test-crud'})).status,400);
 const g=await f.grant(),r=await f.exchange(g.code);
 assert.equal(r.status,200);
 const pair=await r.json();
 assert.equal(pair.scope,scope);
 assert.equal((await(await f.context(pair.access_token)).json()).scope,scope);
});

test('Article fixture grants require explicit opt-in and scope binding',async t=>{
 const scope='ages:article-fixtures:test-crud';
 assert.throws(()=>createAgesOAuthHandler({config:{...config,scope}}),/disabled/);
 const f=await fixture(t,scope);
 assert.equal((await f.authorize({scope:'ages:articles:read'})).status,400);
 const g=await f.grant(),r=await f.exchange(g.code);
 assert.match(g.page, /registros descartables configurados explícitamente en el entorno de pruebas/);
 assert.equal(r.status,200);
 const pair=await r.json();
 assert.equal(pair.scope,scope);
 assert.equal((await(await f.context(pair.access_token)).json()).scope,scope);
});

test('customer reference OAuth scope requires a separate explicit grant',async t=>{
  const scope='ages:customer-reference:test-crud';
  const env={BROKER_AGES_OAUTH_ISSUER:issuer,BROKER_AGES_OAUTH_RESOURCE:resource,
    BROKER_AGES_OAUTH_CLIENT_ID:config.clientId,BROKER_AGES_OAUTH_REDIRECT_URI:redirectUri,
    BROKER_AGES_OAUTH_PEER_KEY:peerKey,BROKER_AGES_OAUTH_SCOPE:scope};
  assert.throws(()=>readAgesOAuthConfig({...env,BROKER_ENABLE_TEST_ARTICLE_FIXTURES:'true'}),/Customer reference fixtures are disabled/);
  assert.equal(readAgesOAuthConfig({...env,BROKER_ENABLE_TEST_CUSTOMER_REFERENCES:'true'}).scope,scope);
  const f=await fixture(t,scope);
  assert.equal((await f.authorize({scope:'ages:article-fixtures:test-crud'})).status,400);
  const g=await f.grant();const reply=await f.exchange(g.code);
  assert.match(g.page, /registros descartables de referencia de clientes configurados para pruebas/);
  assert.equal(reply.status,200);assert.equal((await reply.json()).scope,scope);
});

test('cost-center OAuth grants are explicitly enabled and isolated',async t=>{
  const scope='ages:cost-centers:test-crud';
  const env={BROKER_AGES_OAUTH_ISSUER:issuer,BROKER_AGES_OAUTH_RESOURCE:resource,
    BROKER_AGES_OAUTH_CLIENT_ID:config.clientId,BROKER_AGES_OAUTH_REDIRECT_URI:redirectUri,
    BROKER_AGES_OAUTH_PEER_KEY:peerKey,BROKER_AGES_OAUTH_SCOPE:scope};
  assert.throws(()=>readAgesOAuthConfig({...env,BROKER_ENABLE_TEST_CUSTOMER_REFERENCES:'true'}),/Cost center fixtures are disabled/);
  assert.equal(readAgesOAuthConfig({...env,BROKER_ENABLE_TEST_COST_CENTER_FIXTURES:'true'}).scope,scope);
  const f=await fixture(t,scope);
  assert.equal((await f.authorize({scope:'ages:customer-reference:test-crud'})).status,400);
  const g=await f.grant();const reply=await f.exchange(g.code);
  assert.match(g.page, /centros y subcentros de costo descartables configurados para pruebas/);
  assert.equal(reply.status,200);assert.equal((await reply.json()).scope,scope);
});

test('freight OAuth grants require their own explicitly enabled profile',async t=>{
  const scope='ages:freight-carriers:test-crud';
  const env={BROKER_AGES_OAUTH_ISSUER:issuer,BROKER_AGES_OAUTH_RESOURCE:resource,
    BROKER_AGES_OAUTH_CLIENT_ID:config.clientId,BROKER_AGES_OAUTH_REDIRECT_URI:redirectUri,
    BROKER_AGES_OAUTH_PEER_KEY:peerKey,BROKER_AGES_OAUTH_SCOPE:scope};
  assert.throws(()=>readAgesOAuthConfig({...env,BROKER_ENABLE_TEST_VEHICLE_WRITES:'true'}),/Freight carrier fixtures are disabled/);
  assert.equal(readAgesOAuthConfig({...env,BROKER_ENABLE_TEST_FREIGHT_CARRIERS:'true'}).scope,scope);
  const f=await fixture(t,scope);
  assert.equal((await f.authorize({scope:'ages:vehicle-types:test-crud'})).status,400);
  const g=await f.grant();const reply=await f.exchange(g.code);
  assert.equal(reply.status,200);assert.equal((await reply.json()).scope,scope);
});

test('isolated fixtures require a distinct explicit testing grant',async t=>{
  const scope='ages:isolated-fixtures:test-crud';
  const env={BROKER_AGES_OAUTH_ISSUER:issuer,BROKER_AGES_OAUTH_RESOURCE:resource,
    BROKER_AGES_OAUTH_CLIENT_ID:config.clientId,BROKER_AGES_OAUTH_REDIRECT_URI:redirectUri,
    BROKER_AGES_OAUTH_PEER_KEY:peerKey,BROKER_AGES_OAUTH_SCOPE:scope};
  assert.throws(()=>readAgesOAuthConfig({...env,BROKER_ENABLE_TEST_ARTICLE_FIXTURES:'true'}),/Isolated fixtures are disabled/);
  assert.equal(readAgesOAuthConfig({...env,BROKER_ENABLE_TEST_ISOLATED_FIXTURES:'true'}).scope,scope);
  const f=await fixture(t,scope);
  assert.equal((await f.authorize({scope:'ages:article-fixtures:test-crud'})).status,400);
  const g=await f.grant();const reply=await f.exchange(g.code);
  assert.equal(reply.status,200);assert.equal((await reply.json()).scope,scope);
});

test('User CRUD consent and context cannot be obtained with a read-only grant', async t=>{
 const scope='ages:tables:crud', f=await fixture(t,scope);
 assert.equal((await f.authorize({scope:'ages:tables:read'})).status,400);
 const grant=await f.grant(), tokens=await (await f.exchange(grant.code)).json();
 assert.equal(tokens.scope,scope);
 assert.equal((await (await f.context(tokens.access_token)).json()).scope,scope);
 const read=await fixture(t,'ages:tables:read');
 assert.equal((await read.authorize({scope})).status,400);
});

test('public AGES operations require separate consent and stay bound across refresh', async t => {
  const scope = 'ages:public:operate';
  const f = await fixture(t, scope);
  const tables = await fixture(t, 'ages:tables:crud');
  assert.equal((await tables.authorize({scope})).status, 400);
  assert.equal((await f.authorize({scope:'ages:tables:crud'})).status, 400);
  const grant = await f.grant();
  assert.match(grant.page, /operaciones comerciales/);
  assert.match(grant.page, /eliminar cuentas de usuario/);
  const tokens = await (await f.exchange(grant.code)).json();
  assert.equal(tokens.scope, scope);
  const renew = () => f.post('/oauth/token', {grant_type:'refresh_token',
    refresh_token:tokens.refresh_token, client_id:config.clientId, resource});
  const renewed = await (await renew()).json();
  assert.equal(renewed.scope, scope);
  assert.notEqual(renewed.refresh_token, tokens.refresh_token);
  assert.equal((await (await f.context(renewed.access_token)).json()).scope, scope);
  assert.equal((await renew()).status, 400);
});

test('account creation and password replacement are explicitly consented and isolated',async t=>{
  const scope='ages:public:accounts';
  const f=await fixture(t,scope);
  const old=await fixture(t,'ages:public:operate');
  assert.equal((await old.authorize({scope})).status,400);
  assert.equal((await f.authorize({scope:'ages:public:operate'})).status,400);
  const g=await f.grant();
  assert.match(g.page,/crear cuentas de usuario y reemplazar sus claves/);
  const tokens=await (await f.exchange(g.code)).json();
  assert.equal(tokens.scope,scope);
  const renewed=await (await f.post('/oauth/token',{grant_type:'refresh_token',
    refresh_token:tokens.refresh_token,client_id:config.clientId,resource})).json();
  assert.equal(renewed.scope,scope);
  assert.equal((await (await f.context(renewed.access_token)).json()).scope,scope);
});

for(const oldScope of ['ages:orders:read','ages:articles:read','ages:reports:read','ages:tables:read','ages:tables:crud','ages:public:operate']) test('scope never elevates '+oldScope,async t=>{
 const old=await fixture(t,oldScope), fresh=await fixture(t,'ages:public:accounts');
 const g=await old.grant();
 const deny=await old.exchange(g.code,{scope:'ages:public:accounts'});
 // A token request may ignore scope per OAuth; it must never upgrade the grant.
 if(deny.status===200) assert.equal((await deny.json()).scope,oldScope); else assert.equal(deny.status,400);
 assert.equal((await fresh.authorize({scope:oldScope})).status,400);
 assert.equal((await old.authorize({scope:'ages:public:accounts'})).status,400);
});

test('MCP ingress accepts only live OAuth access tokens, never refresh tokens',async t=>{
  const f=await fixture(t,'ages:tables:crud');
  const grant=await f.grant();
  const pair=await (await f.exchange(grant.code)).json();
  assert.equal(f.acceptsBearer('Bearer '+pair.access_token),true);
  assert.equal(f.acceptsBearer('Bearer '+pair.refresh_token),false);
  assert.equal(f.acceptsBearer('Bearer '+'a'.repeat(64)),false);
  f.advance(300001);
  assert.equal(f.acceptsBearer('Bearer '+pair.access_token),false);
});
