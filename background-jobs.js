"use strict";
const {splitLineText} = require("./assistant-context");

const crypto=require("node:crypto");
function retryKey(id,offset) {
  if (!offset && /^[a-f0-9-]{36}$/i.test(id)) return id;
  const bytes=crypto.createHash("sha256").update(id+":"+offset).digest().subarray(0,16);
  bytes[6]=(bytes[6]&15)|64;
  bytes[8]=(bytes[8]&63)|128;
  const h=bytes.toString("hex");
  return [h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20)].join("-");
}
async function pushBatches(scope,id,messages,token,fetchImpl) {
  for(let offset=0;offset<messages.length;offset+=5) {
    const response=await fetchImpl("https://api.line.me/v2/bot/message/push",{
      method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token,"X-Line-Retry-Key":retryKey(id,offset)},
      body:JSON.stringify({to:lineTarget(scope),messages:messages.slice(offset,offset+5)}),signal:AbortSignal.timeout(20000)
    });
    if (!response.ok && !(response.status===409 && response.headers.get("x-line-accepted-request-id"))) return response;
  }
  return null;
}
function wantsJobFollowup(text) {
  return /งานล่าสุด|สถานะงาน|เช็คงาน|ตรวจงาน|เสร็จ(?:หรือ)?ยัง|เสร็จแล้ว(?:หรือ|รึ)?ยัง|(?:ทำ)?เสร็จ(?:แล้ว)?ส่ง|ส่ง(?:ไฟล์)?มาเลย|ส่ง(?:ไฟล์)?ให้(?:พี่|ผม)?เลย|ขอ(?:ไฟล์|ผลลัพธ์)?งานล่าสุด/u.test(String(text||""));
}

function lineTarget(scope) {
  const match=String(scope).match(/^(?:group:(C[a-f0-9]{32})|room:(R[a-f0-9]{32})|user:(U[a-f0-9]{32}))$/i);
  if(!match)throw Error("Invalid LINE job scope");
  return match[1]||match[2]||match[3];
}

function createJobQueue({supabaseRequest,handlers,token,fetchImpl=fetch,log=console.error}) {
  let busy=false;
  let wakeRequested=false;
  const patch=(id,data)=>supabaseRequest("ttm_ai_jobs?id=eq."+encodeURIComponent(id),{method:"PATCH",prefer:"return=minimal",body:JSON.stringify(data)});
  async function enqueue({scopeId,requesterId,messageId,kind,payload}) {
    lineTarget(scopeId);
    if(!requesterId||!messageId||!handlers[kind])throw Error("Invalid job request");
    const rows=await supabaseRequest("ttm_ai_jobs?on_conflict=line_message_id",{method:"POST",prefer:"resolution=ignore-duplicates,return=representation",body:JSON.stringify([{scope_id:scopeId,requester_id:requesterId,line_message_id:String(messageId),kind,payload}])});
    if(rows?.[0]) { wakeRequested=true; setImmediate(()=>void tick()); }
    return rows?.[0]||null;
  }
  async function deliver(job) {
    if(job.result?.silent){await patch(job.id,{delivery_status:"sent"});return;}
    const messages=job.result?.messages;
    if(!Array.isArray(messages)||!messages.length)throw Error("Job result has no messages");
    const response=await pushBatches(job.scope_id,job.id,messages,token,fetchImpl);
    if (!response) {
      await patch(job.id,{delivery_status:"sent"});return;
    }
    const retryable=response.status>=500 || response.status===429;
    await patch(job.id,{delivery_status:retryable?"pending":"failed",delivery_attempts:(job.delivery_attempts||0)+1,
      delivery_next_at:new Date(Date.now()+60000*2**Math.min(job.delivery_attempts||0,4)).toISOString()});
    log("LINE job result delivery failed",job.id,response.status);
  }
  async function tick() {
    if(busy)return;
    busy=true;
    wakeRequested=false;
    let claimed=false;
    try {
      // Never rerun an interrupted paid operation automatically.
      await supabaseRequest("ttm_ai_jobs?status=eq.running&started_at=lt."+encodeURIComponent(new Date(Date.now()-20*60000).toISOString()),{
        method:"PATCH",prefer:"return=minimal",body:JSON.stringify({status:"needs_review",error_detail:"Worker interrupted; review before retrying",finished_at:new Date().toISOString()})});
      const pending=await supabaseRequest("ttm_ai_jobs?select=*&delivery_status=eq.pending&status=in.(completed,failed)&delivery_attempts=lt.5&delivery_next_at=lte."+encodeURIComponent(new Date().toISOString())+"&created_at=gt."+encodeURIComponent(new Date(Date.now()-23*3600000).toISOString())+"&order=created_at.asc&limit=3",{method:"GET"})||[];
      for(const job of pending){try{await deliver(job)}catch(e){log("LINE result transport unavailable",job.id,e.message);await patch(job.id,{delivery_attempts:(job.delivery_attempts||0)+1,delivery_next_at:new Date(Date.now()+60000*2**Math.min(job.delivery_attempts||0,4)).toISOString()});}}
      const rows=await supabaseRequest("rpc/ttm_claim_ai_job",{method:"POST",body:"{}"});
      const job=rows?.[0];if(!job)return;
      claimed=true;
      let result,status="completed",error_detail=null;
      try {
        lineTarget(job.scope_id);
        if(!handlers[job.kind])throw Error("Unsupported job kind");
        result=await handlers[job.kind](job);
        if(!Array.isArray(result?.messages)||!result.messages.length)throw Error("Empty job output");
        // Image artifacts must be delivered as native LINE image messages, never text links.
        if(job.kind==="image" && (result.url || result.fileName) && !result.messages.every(m=>m.type==="image" && /^https:\/\//i.test(m.originalContentUrl||"") && /^https:\/\//i.test(m.previewImageUrl||""))) throw Error("Image artifact requires native LINE image delivery");
        if(job.payload?.internalTest===true)result.silent=true;
      } catch(e) {
        log("AI job failed",job.id,e.message);
        status="failed";error_detail=String(e.message).slice(0,700);
        result={silent:Boolean(job.payload?.silent||job.payload?.internalTest),messages:splitLineText("งานของอาร์ตยังไม่สำเร็จครับ รหัสงาน "+job.id+"\nกรุณาพิมพ์ ‘อาร์ต งานล่าสุด’ เพื่อตรวจสถานะ ระบบจะไม่แจ้งว่าสร้างไฟล์สำเร็จเมื่อยังไม่มีผลลัพธ์ครับ")};
      }
      await patch(job.id,{status,result,error_detail,finished_at:new Date().toISOString()});
      // Output is committed before transport. A send failure must never regenerate a paid output.
      try{await deliver({...job,status,result})}catch(e){log("LINE job output retained for retry",job.id,e.message);await patch(job.id,{delivery_attempts:1,delivery_next_at:new Date(Date.now()+60000).toISOString()});}
    } catch(e){log("AI queue unavailable",e.message)} finally{busy=false;if(claimed||wakeRequested)setImmediate(()=>void tick());}
  }
  async function status(scopeId) {
    lineTarget(scopeId);
    const rows=await supabaseRequest("ttm_ai_jobs?select=id,kind,status,delivery_status,created_at,result&scope_id=eq."+encodeURIComponent(scopeId)+"&order=created_at.desc&limit=5",{method:"GET"})||[];
    const names={queued:"รอประมวลผล",running:"กำลังทำ",completed:"สร้างผลลัพธ์แล้ว",failed:"ไม่สำเร็จ",needs_review:"งานสะดุด ต้องตรวจสอบก่อนทำซ้ำ"};
    return rows.length?rows.map(x=>x.kind+" • "+names[x.status]+" • "+x.id+"\nสถานะส่ง LINE: "+x.delivery_status+
      (x.status==="completed"&&x.result?.fileName?"\nไฟล์: "+x.result.fileName+" — ขอไฟล์จากคลังด้วยชื่อนี้ได้ครับ":"")).join("\n\n"):"ยังไม่มีงานสร้างไฟล์หรือภาพในกลุ่มนี้ครับ";
  }
  async function followup(scopeId,requesterId,imageOnly=false) {
    lineTarget(scopeId);
    if(!requesterId)throw Error("Missing job requester");
    const rows=await supabaseRequest("ttm_ai_jobs?select=id,status,result,error_detail,created_at&scope_id=eq."+encodeURIComponent(scopeId)+
      "&requester_id=eq."+encodeURIComponent(requesterId)+(imageOnly?"&kind=eq.image":"")+"&order=created_at.desc&limit=1",{method:"GET"})||[];
    const job=rows[0];
    if(!job)return splitLineText("ยังไม่พบงานที่พี่สั่งไว้ในห้องนี้ครับ กรุณาระบุชนิดไฟล์และรายละเอียดที่ต้องการ");
    if(job.status==="completed"&&job.result?.messages?.length){
      if(job.result.url&&Date.now()-Date.parse(job.created_at)>23*3600000){
        return splitLineText("งานนี้สร้างเสร็จแล้วครับ ไฟล์: "+(job.result.fileName||"")+"\nลิงก์เดิมอาจหมดอายุ กรุณาขอไฟล์จากคลังด้วยชื่อไฟล์นี้ครับ");
      }
      return job.result.messages;
    }
    const state={queued:"งานยังอยู่ในคิวครับ",running:"อาร์ตกำลังทำงานนี้อยู่ครับ เมื่อเสร็จระบบจะส่งผลกลับห้องนี้",needs_review:"งานสะดุดระหว่างประมวลผล ต้องตรวจสอบก่อนทำซ้ำครับ",failed:/timeout|aborted/i.test(job.error_detail||"")?"งานหมดเวลาประมวลผล ยังไม่ได้สร้างไฟล์สำเร็จครับ กรุณาสั่งสร้างไฟล์อีกครั้งพร้อมรายละเอียดเดิม":"งานยังไม่สำเร็จครับ กรุณาสั่งใหม่พร้อมรายละเอียดเดิม"};
    return splitLineText((state[job.status]||"ยังตรวจผลลัพธ์งานนี้ไม่ได้ครับ")+"\nรหัสงาน "+job.id);
  }
  async function estimate(scopeId,kind,format) {
    try {
      const filter=format?"&payload->>format=eq."+encodeURIComponent(format):"";
      const rows=await supabaseRequest("ttm_ai_jobs?select=created_at,finished_at&scope_id=eq."+encodeURIComponent(scopeId)+
        "&kind=eq."+encodeURIComponent(kind)+filter+"&status=eq.completed&finished_at=not.is.null&order=finished_at.desc&limit=8",{method:"GET"});
      const times=rows.map(r=>Date.parse(r.finished_at)-Date.parse(r.created_at)).filter(n=>n>0);
      if (times.length>=3) {
        const minutes=n=>Math.max(1,Math.ceil(n/60000));
        return "งานประเภทนี้ "+times.length+" งานล่าสุดในห้องใช้เวลารวมคิว "+minutes(Math.min(...times))+"–"+minutes(Math.max(...times))+" นาที";
      }
    } catch(error) { log("Job duration history unavailable",error.message); }
    return "ยังมีประวัติงานประเภทนี้ไม่พอสำหรับประเมินเวลา";
  }
  return {enqueue,tick,status,followup,estimate};
}
module.exports={createJobQueue,lineTarget,wantsJobFollowup,pushBatches};