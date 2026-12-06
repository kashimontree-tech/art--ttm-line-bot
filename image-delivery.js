"use strict";
const sharp = require("sharp");
const path = require("node:path");

function wantsOriginal(text) {
  return /(?:ขอ|ส่ง|แสดง)(?:คืน|ดู)?\s*(?:ไฟล์)?(?:รูป|ภาพ)(?:เดิม|ต้นฉบับ|จริง|ล่าสุด|ที่ส่ง|ทั้งหมด|ทั้ง\s*\d+)|(?:ส่ง|ขอ).{0,30}\.(?:png|jpe?g|webp)(?:\s|$)/iu.test(text);
}
function needsSource(text) {
  return /จาก(?:รูป|ภาพ)|ตาม(?:รูป|ภาพ)|(?:รูป|ภาพ)(?:เดิม|นี้|จริง|ที่ส่ง)|ต้นฉบับ|พื้นที่จริง|หน้าร้านซักเลย/.test(text);
}
function countRequested(text) {
  return Number(String(text).match(/(\d+)\s*(?:รูป|ภาพ)/u)?.[1]) || null;
}
async function originals(job, deps) {
  const {text, quotedId} = job.payload;
  const names = [...new Set(text.match(/[\wก-๙.-]+\.(?:png|jpe?g|webp)\b/gi) || [])];
  const count = countRequested(text);
  const batch = count > 1 || /ทุกรูป|ทุกภาพ|รูปทั้งหมด|ภาพทั้งหมด|รูปทั้ง\s*\d+|ภาพทั้ง\s*\d+/.test(text);
  const cache = deps.liveFileCache?.get(job.scope_id) || [];
  const candidates = new Map();
  for (const row of cache) {
    if (row.lineMessageId && /^image\/(png|jpeg|webp)$/i.test(row.mime))
      candidates.set(String(row.lineMessageId), {name:row.fileName, bytes:row.bytes, time:row.savedAt});
  }
  // Archive lookup always uses the command's LINE scope and real inbound message IDs.
  let query = "line_memories?select=line_message_id,file_name,storage_bucket,storage_path,created_at&scope_id=eq."+
    encodeURIComponent(job.scope_id)+"&message_type=eq.file&line_message_id=not.is.null&mime_type=in.(image/png,image/jpeg,image/webp)";
  if (quotedId && !names.length && !batch) query += "&line_message_id=eq."+encodeURIComponent(quotedId);
  for (let offset=0;!(quotedId && !batch && !names.length && candidates.has(String(quotedId)));offset+=100) {
    const rows = await deps.supabaseRequest(query+"&order=created_at.desc,id.desc&limit=100&offset="+offset,{method:"GET"});
    if (!Array.isArray(rows)) throw Error("Image archive unavailable");
    for (const row of rows) {
      const id=String(row.line_message_id);
      if (row.storage_path && row.storage_bucket && !candidates.has(id))
        candidates.set(id,{name:row.file_name,bucket:row.storage_bucket,path:row.storage_path,time:Date.parse(row.created_at)});
    }
    if (rows.length<100 || (!names.length && !batch)) break;
  }
  const ordered=[...candidates.values()].sort((a,b)=>b.time-a.time);
  let chosen;
  if (names.length) chosen=names.map(n=>{ const matches=ordered.filter(r=>r.name?.toLowerCase()===n.toLowerCase()); return matches.length===1?matches[0]:undefined; });
  else if (quotedId && !batch) chosen=[candidates.get(String(quotedId))];
  else {
    const anchor=quotedId?candidates.get(String(quotedId)):ordered[0];
    const recent=anchor?ordered.filter(r=>Math.abs(anchor.time-r.time)<600000):[];
    // Older or project-specific references require a reliable identity.
    const explicitLatest=/(?:ล่าสุด|เมื่อกี้|ที่เพิ่งส่ง)/.test(text);
    if (!quotedId && !explicitLatest && (!anchor || Date.now()-anchor.time>600000 || /UNO|Siam Center|ซักเลย|สาขา/i.test(text)))
      return {issue:"กรุณาตอบกลับภาพต้นฉบับในห้องนี้ หรือระบุชื่อไฟล์เพื่อเลือกงานให้ตรงโครงการ"};
    // Never infer a multi-image set from timestamps alone. Require explicit file identities.\n    if (batch) return {issue:"เพื่อป้องกันภาพผิดหรือไม่ครบ กรุณาระบุชื่อไฟล์ต้นฉบับทุกภาพที่ต้องการ"};\n    chosen=[anchor];
  }
  if (!chosen.length || chosen.some(r=>!r) || (count && chosen.length!==count))
    return {issue:"จำนวนหรือชื่อภาพต้นฉบับในห้องนี้ไม่ตรงคำสั่ง กรุณาระบุชื่อไฟล์ที่ต้องใช้"};
  return {chosen};
}

async function renderLineImage(bytes, logoPath, text) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw Error("Missing original image bytes");
  const source = await sharp(bytes,{failOn:"warning"}).metadata();
  if (!source.width || !source.height || (source.pages || 1)>1) throw Error("Invalid or unsupported original image");
  let image=sharp(bytes,{failOn:"warning"}).rotate();
  if (logoPath) {
    const base=await image.png().toBuffer({resolveWithObject:true});
    const logo=await sharp(logoPath).resize({width:Math.max(1,Math.round(Math.min(base.info.width,base.info.height)*0.18))}).png().toBuffer();
    const side=/ซ้าย/.test(text)?"west":"east";
    const vertical=/ล่าง/.test(text)?"south":"north";
    image=sharp(base.data).composite([{input:logo,gravity:vertical+side}]);
  }
  const full=await image.png().toBuffer();
  if (full.length>10*1024*1024) throw Error("Image exceeds LINE original limit");
  const preview=await sharp(full).resize({width:360,height:360,fit:"inside",withoutEnlargement:true}).flatten({background:"#fff"}).jpeg({quality:75}).toBuffer();
  const [verifiedFull, verifiedPreview] = await Promise.all([sharp(full,{failOn:"warning"}).raw().toBuffer({resolveWithObject:true}),sharp(preview,{failOn:"warning"}).raw().toBuffer({resolveWithObject:true})]);
  if (!verifiedFull.info.width || !verifiedPreview.info.width || preview.length>1024*1024) throw Error("Image delivery validation failed");
  return {full,preview};
}
const companyLogo=path.join(__dirname,"ttm-logo.webp");
module.exports={wantsOriginal,needsSource,countRequested,originals,renderLineImage,companyLogo};
