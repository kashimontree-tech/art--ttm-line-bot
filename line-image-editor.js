"use strict";
const {originals,renderLineImage,companyLogo}=require("./image-delivery");
const sharp=require("sharp");

module.exports=async function editLineImages(job,deps,publish) {
  const p=job.payload;
  const {chosen,issue}=await originals(job,deps);
  if (issue) return {messages:[{type:"text",text:issue}]};
  const logo=/โลโก้|logo/i.test(p.text) && !/(?:ลบ|ตัด|เอาออก|ไม่(?:ต้อง)?ใส่)\s*(?:โลโก้|logo)/i.test(p.text);
  if (logo && /ซักเลย|suk\s*loei/i.test(p.text))
    return {messages:[{type:"text",text:"ระงับการแก้ภาพ: ยังไม่มีไฟล์โลโก้ร้านซักเลยต้นฉบับที่ยืนยันแล้ว ห้ามใช้โลโก้ TTM หรือสร้างโลโก้ทดแทน"}]};
  if (logo && !/TTM|ทีทีเอ็ม|โลโก้(?:บริษัท|ทอง|วงกลม)/i.test(p.text))
    return {messages:[{type:"text",text:"กรุณาระบุแบรนด์ของโลโก้ที่ต้องการ เพื่อใช้ไฟล์ต้นฉบับให้ตรงงาน"}]};
  const logoOnly=logo && /(?:ใส่|เพิ่ม|วาง|ติด)\s*(?:เฉพาะ|แค่)?\s*(?:โลโก้|logo)/i.test(p.text)
    && !/(?:เปลี่ยน|แก้ข้อความ|ตัด|จัดหน้า|ออกแบบ|ปรับ|ลบ|แต่ง|โปสเตอร์|ใส่ข้อความ|เพิ่มข้อความ|เขียน|และ|แล้วก็)/u.test(p.text);
  const results=[];
  for (const source of chosen) {
    let bytes=source.bytes||await deps.downloadSupabaseFile(source.bucket,source.path);
    if (!p.resend && !logoOnly) {
      if (bytes.length>20*1024*1024) throw Error("Source image exceeds editing limit");
      const fd=new FormData();
      fd.append("model",process.env.OPENAI_IMAGE_EDIT_MODEL||"gpt-image-1.5");
      fd.append("prompt","Edit only the requested elements of this supplied photograph. Preserve its subject and text. Never draw, imitate or regenerate any official logo, including TTM and Sukloei (ซักเลย); requested logos must be composited separately from original files. Request: "+p.text);
      fd.append("image[]",new Blob([await sharp(bytes).png().toBuffer()],{type:"image/png"}),"source.png");
      const response=await (deps.fetchImpl||fetch)("https://api.openai.com/v1/images/edits",{method:"POST",headers:{Authorization:"Bearer "+deps.key},body:fd,signal:AbortSignal.timeout(180000)});
      if (!response.ok) throw Error("Image edit failed: "+response.status);
      const data=await response.json();
      if (!data.data?.[0]?.b64_json) throw Error("Edited image missing");
      bytes=Buffer.from(data.data[0].b64_json,"base64");
    }
    const pair=await renderLineImage(bytes,!p.resend && logo?companyLogo:null,p.text);
    results.push(await publish(pair,results.length+1,"ต้นฉบับ "+source.name));
  }
  return {fileName:results[0].fileName,url:results[0].url,messages:results.map(r=>r.message)};
};
