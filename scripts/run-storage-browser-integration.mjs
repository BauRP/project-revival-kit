// Runs a single local-only Chromium scenario in CI with a fresh temporary
// profile. No external network requests, real account, device or new npm dependency.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
const temp=await mkdtemp(join(tmpdir(),"trivo-storage-ci-"));
let browser, server, timer;
try {
  const bundle=join(temp,"test.js");
  execFileSync("bun",["build","scripts/storage-browser-integration.ts","--target=browser","--outfile",bundle],{stdio:"inherit"});
  const js=await readFile(bundle);
  let finish;
  const result=new Promise((resolve,reject)=>{finish={resolve,reject};});
  server=createServer((req,res)=>{
    if(req.method==="POST" && req.url==="/result"){
      let body="";
      req.on("data",chunk=>{body+=chunk; if(body.length>16384)req.destroy();});
      req.on("end",()=>{res.end("ok");try{finish.resolve(JSON.parse(body));}catch(e){finish.reject(e);}});
      return;
    }
    if(req.url==="/test.js"){res.writeHead(200,{"content-type":"text/javascript"});res.end(js);return;}
    if(req.url==="/"){res.writeHead(200,{"content-type":"text/html"});res.end('<!doctype html><meta charset="utf-8"><script type="module" src="/test.js"></script>');return;}
    res.writeHead(404);res.end();
  });
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
  const url="http://127.0.0.1:"+server.address().port+"/";
  browser=spawn(process.env.CHROME_BIN||"google-chrome",["--headless=new","--no-sandbox","--disable-dev-shm-usage","--disable-background-networking","--no-first-run","--no-default-browser-check","--user-data-dir="+join(temp,"profile"),url],{stdio:["ignore","ignore","inherit"]});
  browser.once("error",finish.reject);
  browser.once("exit",code=>finish.reject(new Error("Chromium exited before storage result: "+code)));
  timer=setTimeout(()=>finish.reject(new Error("Storage integration timed out")),60000);
  const report=await result;
  if(report?.ok!==true)throw new Error("Storage integration: "+String(report?.error??"invalid response"));
  console.log("PASS: real IndexedDB upgrade, CAS, reaction migration, portable restore/export and transaction rollback");
} finally {
  if(timer)clearTimeout(timer);
  if(browser && browser.exitCode===null){const done=new Promise(resolve=>browser.once("exit",resolve));browser.kill("SIGKILL");await Promise.race([done,new Promise(resolve=>setTimeout(resolve,2000))]);}
  if(server)await new Promise(resolve=>server.close(resolve));
  await rm(temp,{recursive:true,force:true,maxRetries:3,retryDelay:100});
}
