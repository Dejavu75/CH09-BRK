import type {IncomingMessage, ServerResponse} from "node:http";

type Config = {issuer:string; resource:string; scope?:string};
const discovery = "/.well-known/oauth-protected-resource";
const metadata = discovery + "/mcp";
const forbidden = new Set(["cookie","ages_user_token","ages_token","ages_refresh_token","ages_user","ages_pass",
  "x-ages-web-service-key","x-ch15-amg-key","proxy-authorization"]);
const apiKeyHeader = "x-ages-api-key";
const allowed = [apiKeyHeader,"authorization","content-type","accept","origin","mcp-protocol-version","mcp-session-id","last-event-id"];

async function bounded(response: Response, limit:number) {
  const reader=response.body?.getReader();
  const chunks: Buffer[]=[];
  let total=0;
  if(reader) {
    while(true) {
      const {done,value}=await reader.read();
      if(done) break;
      total+=value.length;
      if(total>limit) {
        await reader.cancel();
        throw new Error("MCP response too large");
      }
      chunks.push(Buffer.from(value));
    }
  }
  return Buffer.concat(chunks);
}

export function createMcpIngress(env:NodeJS.ProcessEnv, config:Config|undefined,
  expectedOrigin?:(req:IncomingMessage)=>string|undefined, acceptsBearer?:(value:string)=>boolean) {
  if(env.ENABLE_CH15_MCP!=="true") return;
  if(!config || !expectedOrigin || !acceptsBearer || !config.issuer.startsWith("https://") ||
      config.resource!==config.issuer+"/mcp") throw new Error("CH15 requires AGES OAuth with issuer + /mcp as resource");
  const base=env.CH15_MCP_URL??"http://ch15-amg:41045";
  if(!/^http:\/\/(?:ch15-amg(?:-[a-z0-9-]+)?|127\.0\.0\.1):[1-9]\d{0,4}$/.test(base) ||
      new URL(base).origin!==base) throw new Error("Invalid CH15_MCP_URL");
  const {issuer,resource,scope="ages:orders:read"}=config;
  const challenge='Bearer resource_metadata="'+issuer+metadata+'", scope="'+scope+'"';

  return (req:IncomingMessage,res:ServerResponse,next:()=>void):void=>{
    const path=req.url?.split("?",1)[0];
    if(path!=="/mcp" && path!==discovery && path!==metadata) return next();
    const controller=new AbortController();
    res.once("close",()=>controller.abort());
    function finish(status:number,body?:Buffer) {
      if(res.destroyed || res.writableEnded) return;
      res.setHeader("cache-control","no-store");
      if(status===401) res.setHeader("www-authenticate",challenge);
      if(body?.length) res.setHeader("content-type","application/json");
      res.writeHead(status).end(body);
    }
    async function forward() {
      if(expectedOrigin!(req)!==issuer) return finish(403);
      if(req.url!==path) return finish(400);
      const call=path==="/mcp";
      const method=call?"POST":"GET";
      // Codex probes with GET before its first authenticated POST; this is not an SSE endpoint.
      if(call && scope==="ages:access" && req.method==="GET" && !acceptsBearer!(req.headers.authorization??"")) return finish(401);
      if(req.method!==method) {
        res.setHeader("allow",method);
        return finish(405);
      }
      const headers=new Headers();
      const parts:Buffer[]=[];
      let keyMode=false;
      if(call) {
        const seen=new Set<string>();
        for(let i=0;i<req.rawHeaders.length;i+=2) {
          const key=req.rawHeaders[i].toLowerCase();
          if(forbidden.has(key) || key==="content-encoding") return finish(400);
          if(!allowed.includes(key)) continue;
          if(seen.has(key)) return finish(400);
          seen.add(key);
          headers.set(key,req.rawHeaders[i+1]);
        }
        keyMode=seen.has(apiKeyHeader);
        if(keyMode) {
          const value=headers.get(apiKeyHeader);
          if(scope!=="ages:access" || seen.has("authorization") || !value || /[,\s]/.test(value)) return finish(400);
        } else if(!acceptsBearer!(req.headers.authorization??"")) return finish(401);
        if(req.headers["content-type"]?.split(";")[0].trim()!=="application/json") return finish(415);
        let size=0;
        for await (const chunk of req.iterator({destroyOnReturn:false})) {
          size+=chunk.length;
          if(size>16384) {
            res.setHeader("connection","close");
            return finish(413);
          }
          parts.push(chunk);
        }
      }

      // Refuse a legacy (non-OAuth) gateway or a mismatched instance before sending either credential.
      const signal=(ms:number)=>AbortSignal.any([controller.signal,AbortSignal.timeout(ms)]);
      const check=await fetch(base+metadata,{redirect:"error",signal:signal(4000)});
      const bytes=await bounded(check,8192);
      const info=JSON.parse(bytes.toString("utf8"));
      const exactly=(values:unknown,value:string)=>Array.isArray(values)&&values.length===1&&values[0]===value;
      if(check.status!==200 || info.resource!==resource || !exactly(info.authorization_servers,issuer) ||
          !exactly(info.scopes_supported,scope) || !exactly(info.bearer_methods_supported,"header")) return finish(502);
      if(!call) return finish(200,bytes);
      if(!keyMode && !acceptsBearer!(req.headers.authorization??"")) return finish(401);
      // One POST only: do not follow redirects or retry ambiguous mutations.
      const reply=await fetch(base+"/mcp",{method,headers,body:Buffer.concat(parts),
        redirect:"error",signal:signal(135000)});
      const result=await bounded(reply,3*1024*1024);
      if(reply.status>=400) return finish(reply.status);
      if(result.length && reply.headers.get("content-type")?.split(";")[0]!=="application/json") return finish(502);
      finish(reply.status,result);
    }
    void forward().catch(()=>finish(502));
  };
}
