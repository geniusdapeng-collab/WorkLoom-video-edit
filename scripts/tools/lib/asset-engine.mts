/** The Python runtime receives bytes only. Never inherit credentials, proxies, user packages or platform configuration. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root=fileURLToPath(new URL("../../../vendor/workloom-asset-core/",import.meta.url));
const hash=(b:Buffer) => createHash("sha256").update(b).digest("hex");
interface Reply {
  upstream:string; operation:string; reviewRequired:true; inputSha256:string[];
  files:Array<{sha256:string;role:string;mime:string;encoded:string}>;
  results?: unknown[];
}

export function assetEngine(operation:unknown,params:unknown,files:Buffer[],output?:string) {
  if (typeof operation!=="string" || files.length>24 || files.reduce((total,b)=>total+b.length,0)>64*1024**2)
    throw new Error("ASSET_ENGINE_REQUEST");
  const home=mkdtempSync(join(tmpdir(),"edit-asset-core-"));
  try {
    const input=JSON.stringify({operation,params:params??{},inputs:files.map(b=>b.toString("base64"))});
    const runtime=join(root,".venv",...(process.platform==="win32"?["Scripts","python.exe"]:["bin","python"]));
    const result=spawnSync(runtime,["-I","-B",join(root,"worker.py")],{
      cwd:home,input,env:{PATH:process.env.PATH,HOME:home,TMPDIR:home,LANG:"en_US.UTF-8"},
      timeout:120000,killSignal:"SIGKILL",maxBuffer:96*1024**2,
    });
    if (result.error) throw new Error((result.error as NodeJS.ErrnoException).code==="ENOENT"?
      "ASSET_ENGINE_INSTALL_REQUIRED":"ASSET_ENGINE_EXECUTION");
    if (result.status!==0) throw new Error(result.stderr.toString().includes("ASSET_ENGINE_INSTALL_REQUIRED")?
      "ASSET_ENGINE_INSTALL_REQUIRED":"ASSET_ENGINE_CHECK_INPUT_OR_INSTALL");
    const response=JSON.parse(result.stdout.toString("utf8")) as Reply;
    if (response.operation!==operation || !response.reviewRequired || response.files.length>24 ||
      JSON.stringify(response.inputSha256)!==JSON.stringify(files.map(hash))) throw new Error("ASSET_ENGINE_OUTPUT");
    if (response.files.length && !output) throw new Error("ASSET_ENGINE_OUTPUT_REQUIRED");
    const validated=response.files.map(({encoded,...file},index)=>{
      const ext=file.mime==="image/png"?"png":file.mime==="image/jpeg"?"jpg":undefined;
      const data=Buffer.from(encoded,"base64");
      if (!ext || !data.length || hash(data)!==file.sha256) throw new Error("ASSET_ENGINE_BAD_FILE");
      return {data,record:{...file,file:String(index+1).padStart(2,"0")+"."+ext}};
    });
    const receipt={...response,params:params??{},files:validated.map(item=>item.record)};
    if (output) {
      mkdirSync(output,{mode:0o700});
      for (const {data,record} of validated) writeFileSync(join(output,record.file),data,{flag:"wx",mode:0o600});
      writeFileSync(join(output,"receipt.json"),JSON.stringify(receipt)+"\n",{flag:"wx",mode:0o600});
    }
    return receipt;
  } finally { rmSync(home,{recursive:true,force:true}); }
}
