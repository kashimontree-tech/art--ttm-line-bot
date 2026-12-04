"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const sharp=require("sharp");
const XLSX=require("xlsx");
const {createGenerationHandlers}=require("./generation-handlers");
const {createJobQueue,pushBatches}=require("./background-jobs");
const {checkBytes,validateQuantities}=require("./document-checks");
const {originals}=require("./image-delivery");
const {renderDocument}=require("./document-tools");
const scope="group:C"+"a".repeat(32);
const job={scope_id:scope,id:"14ad1789-9ae3-4cf7-8676-88ea45bef02d",requester_id:"user",payload:{}};
test("quoted photo is used, authentic company logo composited and native preview delivered without AI",async()=>{
  const photo=await sharp({create:{width:320,height:200,channels:3,background:"white"}}).png().toBuffer();
  const files=new Map();
  const handlers=createGenerationHandlers({
    liveFileCache:new Map([[scope,[{lineMessageId:"other",fileName:"different.png",mime:"image/png",bytes:Buffer.from("invalid"),savedAt:Date.now()},
      {lineMessageId:"source",fileName:"original.png",mime:"image/png",bytes:photo,savedAt:Date.now()}]]]),
    supabaseRequest:async()=>{throw Error("unneeded archive read")},fetchImpl:async()=>{throw Error("unneeded image generation")},
    uploadSupabaseFile:async(bytes,s,id,name)=>{assert.equal(s,scope);files.set(name,bytes);return {bucket:"test",storagePath:name}},
    saveFileMemory:async()=>{},createSupabaseSignedUrl:async(b,n)=>"https://example.test/"+n
  });
  const r=await handlers.image({...job,payload:{text:"ใส่โลโก้ TTM มุมขวาบน",edit:true,quotedId:"source"}});
  assert.deepEqual(r.messages.map(m=>m.type),["image"]);
  const output=files.get(r.fileName);
  const raw=await sharp(output).removeAlpha().raw().toBuffer();
  assert.deepEqual([...raw.subarray(0,3)],[255,255,255]);
  const logo=await sharp(require("./image-delivery").companyLogo).resize({width:36}).png().toBuffer();
  const expected=await sharp(photo).composite([{input:logo,gravity:"northeast"}]).removeAlpha().raw().toBuffer();
  assert.deepEqual(raw,expected);
  assert.equal((await sharp(files.get(r.messages[0].previewImageUrl.split("/").pop())).metadata()).format,"jpeg");
});
test("missing named image prevents partial output and restricts data to this chat",async()=>{
  const r=await originals({...job,payload:{text:"ส่งรูป a.png b.png"}},{supabaseRequest:async q=>{
    assert.ok(q.includes("scope_id=eq."+encodeURIComponent(scope)));return [{line_message_id:"1",file_name:"a.png",storage_bucket:"b",storage_path:"1",created_at:new Date().toISOString()}];
  }});
  assert.ok(r.issue);assert.equal(r.chosen,undefined);
});
test("eight ordered images survive the five-message limit and retries use stable distinct keys",async()=>{
  const messages=Array.from({length:8},(_,i)=>({type:"image",originalContentUrl:"https://example.test/"+i,previewImageUrl:"https://example.test/p"+i}));
  const batches=[],keys=[];
  const send=async(_,o)=>{keys.push(o.headers["X-Line-Retry-Key"]);batches.push(JSON.parse(o.body));return {ok:true}};
  await pushBatches(scope,job.id,messages,"unused",send);
  await pushBatches(scope,job.id,messages,"unused",send);
  assert.deepEqual(batches.slice(0,2).flatMap(b=>b.messages),messages);
  assert.notEqual(keys[0],keys[1]);assert.deepEqual(keys.slice(0,2),keys.slice(2));assert.equal(batches[1].to,scope.slice(6));
});
test("duration estimate comes only from matching completed jobs in scope",async()=>{
  const queue=createJobQueue({handlers:{},supabaseRequest:async q=>{
    assert.ok(q.includes("scope_id=eq."+encodeURIComponent(scope)));assert.match(q,/format=eq.xlsx/);
    return [60000,120000,180000].map(n=>({created_at:new Date(0).toISOString(),finished_at:new Date(n).toISOString()}));
  }});
  assert.match(await queue.estimate(scope,"document","xlsx"),/1–3 นาที/);
});
test("spreadsheet round-trip and monetary and corrected-area checks",async()=>{
  const spec={title:"ตัวอย่าง",sheets:[{name:"BOQ",rows:[["รายการ","จำนวน","หน่วย","ราคาต่อหน่วย","จำนวนเงิน"],["กระเบื้อง",30,"ตร.ม.",2000,60000]]}]};
  const request="ปรับจาก 27 ตร.ม. เป็น 30 ตร.ม.";
  validateQuantities(spec,request);
  const doc=await renderDocument(spec,"xlsx");const wb=await checkBytes(doc.bytes,"test.xlsx");
  assert.deepEqual(XLSX.utils.sheet_to_json(wb.Sheets.BOQ,{header:1}),spec.sheets[0].rows);
  spec.sheets[0].rows[1][4]=54000;assert.throws(()=>validateQuantities(spec,request),/ยอดรวม/);
  spec.sheets[0].rows[1][1]=27;assert.throws(()=>validateQuantities(spec,request),/พื้นที่/);
  await assert.rejects(checkBytes(Buffer.from("not a workbook"),"test.xlsx"));
  await assert.rejects(checkBytes(Buffer.from("%PDF-1.7"),"test.pdf"));
});
