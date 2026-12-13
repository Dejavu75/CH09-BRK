const {test}=require('node:test');
const a=require('node:assert/strict');
const {createServer}=require('node:http');
const {createHash}=require('node:crypto');
const {once}=require('node:events');
const {createAgesWebHandler,withoutAgesWebSession,isAgesWebCredentialEndpoint,readAgesWebReply}=require('../src/auth/ages_web.ts');
const origin='https://broker.test';
function pair(c='b', family='a') {return {status:200,body:JSON.stringify({login:'Autorizado',AGES_USER_TOKEN:'au1.'+family.repeat(64)+'.'+c.repeat(64),AGES_REFRESH_TOKEN:'ar1.'+family.repeat(64)+'.'+c.repeat(64),expires_in:900})};}
async function setup(t, invoke){let clock=0;const calls=[];const handler=createAgesWebHandler({expectedOrigin:r=>r.headers['x-insecure']?undefined:origin,now:()=>clock,invoke:async(op,h)=>{calls.push([op,{...h}]);return invoke(op,h);}});const server=createServer(handler);server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{server.closeAllConnections();return new Promise(r=>server.close(r));});const base='http://127.0.0.1:'+server.address().port;return {calls,advance:()=>{clock+=880000;},request:(path,method='GET',cookie='',body,extra={})=>fetch(base+path,{method,redirect:'manual',headers:{origin,cookie,...(body===undefined?{}:{'content-type':'application/x-www-form-urlencoded'}),...extra},body}),login:async function(){const r=await this.request('/login','POST','','usuario=user&contrasena=private');a.equal(r.status,303);const raw=r.headers.get('set-cookie');a.match(raw,/Secure; HttpOnly; SameSite=Strict/);a.doesNotMatch(raw,/au1\.|ar1\.|private/);return raw.split(';')[0];}};}
test('standalone AGES login uses the ecosystem style without sharing OAuth identity or changing the connected page', async t => {
 const h=await setup(t,()=>pair());
 const login=await h.request('/');
 a.equal(login.status,200);
 const html=await login.text();
 a.match(html,/<h1 id="login-title">Conectar con AGES<\/h1>/);
 a.match(html,/class="login-panel"/);
 a.match(html,/<form class="login-form" method="post" action="\/ages-web\/login">/);
 a.match(html,/name="usuario" autocomplete="username" required/);
 a.match(html,/name="contrasena" type="password" autocomplete="current-password" required/);
 a.match(html,/>Conectar<\/button>/);
 a.doesNotMatch(html,/AGES MCP|oauth_request/);
 a.equal(h.calls.length,0);
 const css=/<style>([\s\S]*?)<\/style>/.exec(html)?.[1];
 a.ok(css);
 a.match(css,/width: min\(440px, 100%\)/);
 a.match(css,/radial-gradient/);
 const basePolicy="default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
 a.equal(login.headers.get('content-security-policy'),basePolicy+"; style-src 'sha256-"+createHash('sha256').update(css).digest('base64')+"'");
 const cookie=await h.login();
 const connected=await h.request('/','GET',cookie);
 a.equal(connected.status,200);
 a.equal(connected.headers.get('content-security-policy'),basePolicy);
 const connectedHtml=await connected.text();
 a.match(connectedHtml,/<h1>Conectar con AGES<\/h1>/);
 a.match(connectedHtml,/Sesión de AGES iniciada/);
 a.doesNotMatch(connectedHtml,/login-panel|<style/);
});
test('S1: guards, malformed credentials and pair validation never establish a session',async t=>{
 const h=await setup(t,()=>pair());
 for(const [body,status] of [['usuario=a&contrasena=b&extra=x',400],['usuario=a&usuario=b&contrasena=c',400],['usuario=a&contrasena=%0D',400],['usuario=&contrasena=b',400]])a.equal((await h.request('/login','POST','',body)).status,status);
 a.equal((await h.request('/login','POST','','usuario=a&contrasena=b',{origin:'https://evil.test'})).status,403);
 a.equal((await h.request('/','GET','',undefined,{'x-insecure':'yes'})).status,403);a.equal(h.calls.length,0);
 const invalid=[{status:200,body:'not-json'},pair('b','g'),{status:200,body:pair().body.replace('ar1.aaa','ar1.ccc')},{status:500,body:pair().body},{status:200,body:pair().body.replace('900','901')}];
 for(const p of invalid){const x=await setup(t,()=>p);const r=await x.request('/login','POST','','usuario=a&contrasena=b');a.ok([401,503].includes(r.status));a.equal(r.headers.get('set-cookie'),null);a.doesNotMatch(await r.text(),/au1\.|ar1\.|not-json/);}
});
test('S1/S2: opaque session, successful concurrent rotation, logout race and auth separation',async t=>{
 let release;let rotations=0;const pending=new Promise(r=>release=r);const h=await setup(t,(op)=>op==='login'?pair(): (++rotations,pending));const cookie=await h.login();
 a.equal((await h.request('/session','GET','broker_session=x')).status,401);
 a.equal((await h.request('/session','GET',cookie+'; '+cookie)).status,401);
 a.deepEqual(await (await h.request('/session','GET',cookie)).json(),{expiresIn:900});
 h.advance();const runs=[h.request('/refresh','POST',cookie),h.request('/refresh','POST',cookie),h.request('/refresh','POST',cookie)];while(!rotations)await new Promise(r=>setTimeout(r,2));await new Promise(r=>setTimeout(r,30));release(pair('c'));
 for(const r of await Promise.all(runs)){a.equal(r.status,200);a.deepEqual(await r.json(),{expiresIn:900});}a.equal(rotations,1);a.deepEqual(h.calls[1][1],{AGES_REFRESH_TOKEN:'ar1.'+'a'.repeat(64)+'.'+'b'.repeat(64)});
 a.equal((await h.request('/logout','POST',cookie)).status,204);a.equal((await h.request('/session','GET',cookie)).status,401);
 let unblock;const next=new Promise(r=>unblock=r);let started=false;const x=await setup(t,op=>op==='login'?pair():(started=true,next));const c=await x.login();x.advance();const ongoing=x.request('/refresh','POST',c);while(!started)await new Promise(r=>setTimeout(r,2));await x.request('/logout','POST',c);unblock(pair('c'));a.equal((await ongoing).status,503);a.equal((await x.request('/session','GET',c)).status,401);
});
test('S1: ambiguous and invalid rotations are sanitized, invalidated, never retried',async t=>{
 for(const result of [()=>{throw Error('LEAK_PRIVATE');},()=>pair(),()=>pair('c','d'),()=>({status:401,body:'LEAK_PRIVATE'}),()=>({status:200,body:'LEAK_PRIVATE'})]){
 let tries=0;const h=await setup(t,op=>op==='login'?pair():(++tries,result()));const c=await h.login();h.advance();const responses=await Promise.all([h.request('/refresh','POST',c),h.request('/refresh','POST',c)]);for(const r of responses){a.ok([401,503].includes(r.status));a.doesNotMatch(await r.text(),/LEAK_PRIVATE|ar1\.|au1\./);}a.equal(tries,1);a.equal((await h.request('/refresh','POST',c)).status,401);a.equal(tries,1);
 }
});
test('S1: relay sanitization and response cap boundaries',async()=>{
 a.equal(withoutAgesWebSession('a=1; __Host-ages-web=opaque; ASP.NET_SessionId=slot; __Host-ages-web=other'),'a=1; ASP.NET_SessionId=slot');
 for(const x of ['ologin.autorizar_renovable','/OLOGIN.RENOVAR_SESION.ages','%6flogin.renovar_sesion.ages','ologin.renovar_sesion.ages.ages'])a.equal(isAgesWebCredentialEndpoint(x),true,x);
 a.equal(isAgesWebCredentialEndpoint('ologin.autorizar.ages'),false);
 a.equal((await readAgesWebReply(new Response('x'.repeat(8192)))).body.length,8192);await a.rejects(readAgesWebReply(new Response('x'.repeat(8193))),/size limit/);
});
