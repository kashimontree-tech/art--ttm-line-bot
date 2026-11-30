"use strict";
const {spawn}=require("node:child_process");
const fs=require("node:fs/promises");
const os=require("node:os");
const path=require("node:path");
const ffmpeg=require("ffmpeg-static");
function run(args){return new Promise((resolve,reject)=>{const p=spawn(ffmpeg,["-nostdin","-hide_banner","-loglevel","error","-y",...args],{stdio:["ignore","ignore","pipe"]});let err="";p.stderr.on("data",b=>{err=(err+b).slice(-4000)});const timer=setTimeout(()=>p.kill("SIGKILL"),120000);p.on("error",e=>{clearTimeout(timer);reject(e)});p.on("close",code=>{clearTimeout(timer);code===0?resolve():reject(Error(err||"FFmpeg failed"))});});}
// Trusted local file paths only; do not expose directly as a public endpoint.
async function renderFilm({clips,output,audio}){
 if(!Array.isArray(clips)||!clips.length||clips.length>10)throw Error("1-10 clips required");
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),"ttm-film-"));
 try{
  for(let i=0;i<clips.length;i++){
   const c=clips[i];const start=Number(c.start??0),duration=Number(c.duration??10);
   if(!Number.isFinite(start)||start<0||!Number.isFinite(duration)||duration<=0||duration>60)throw Error("Invalid clip range");
   await run(["-ss",String(start),"-i",path.resolve(c.file),"-t",String(duration),"-map","0:v:0","-an","-vf","scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=25","-c:v","libx264","-preset","ultrafast","-pix_fmt","yuv420p","-threads","2",path.join(dir,i+".mp4")]);
  }
  const list=path.join(dir,"list.txt");await fs.writeFile(list,clips.map((_,i)=>"file '"+i+".mp4'").join("\n"));
  const merged=path.join(dir,"merged.mp4");await run(["-f","concat","-safe","1","-i",list,"-c","copy",merged]);
  const args=["-i",merged];if(audio)args.push("-i",path.resolve(audio),"-map","0:v:0","-map","1:a:0","-af","apad","-shortest","-c:a","aac");
  await run([...args,"-c:v","copy","-movflags","+faststart",path.resolve(output)]);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
}
module.exports={renderFilm};
