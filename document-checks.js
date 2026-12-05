"use strict";
const XLSX=require("xlsx");
const {PDFDocument}=require("pdf-lib");

async function checkBytes(bytes,fileName) {
  if (/\.xlsx$/i.test(fileName)) {
    if (!bytes.subarray(0,4).equals(Buffer.from([0x50,0x4b,3,4]))) throw Error("Invalid XLSX container");
    const wb=XLSX.read(bytes,{type:"buffer"});
    if (!wb.SheetNames.length || !wb.SheetNames.some(n=>wb.Sheets[n]?.["!ref"])) throw Error("Workbook has no populated worksheet");
    return wb;
  }
  if (/\.pdf$/i.test(fileName)) {
    if (!bytes.subarray(0,5).equals(Buffer.from("%PDF-")) || !bytes.subarray(-1024).includes("%%EOF")) throw Error("Incomplete PDF");
    const doc=await PDFDocument.load(bytes,{throwOnInvalidObject:true});
    if (!doc.getPages().length || doc.getPages().some(p=>!p.node.Contents() || p.getWidth()<=0 || p.getHeight()<=0)) throw Error("Empty or invalid PDF page");
  }
}

function validateQuantities(spec,request) {
  const normalized=String(request).replace(/,/g,"");
  const numeric=cell=>typeof cell==="number"?cell:
    typeof cell==="string" && /^-?\d+(?:,\d{3})*(?:\.\d+)?$/.test(cell.trim())?Number(cell.replace(/,/g,"")):NaN;
  // Apply only an explicit same-unit replacement to the requested working area.
  const change=normalized.match(/(?:จาก\s*)?(\d+(?:\.\d+)?)\s*(?:ตร\.?\s*ม\.?|ตารางเมตร|m²)\s*(?:→|->|เปลี่ยนเป็น|แก้เป็น|ปรับเป็น|เป็น)\s*(\d+(?:\.\d+)?)\s*(?:ตร\.?\s*ม\.?|ตารางเมตร|m²)/iu) ||
    normalized.match(/พื้นที่\s*(?:จาก\s*)?(\d+(?:\.\d+)?)\s*(?:→|->|เปลี่ยนเป็น|แก้เป็น|ปรับเป็น|เป็น)\s*(\d+(?:\.\d+)?)\s*(?:ตร\.?\s*ม\.?|ตารางเมตร|m²)/iu);
  for (const sheet of spec.sheets||[]) {
    const [heading,...rows]=sheet.rows||[];
    if (!Array.isArray(heading)) continue;
    const index=re=>heading.findIndex(h=>re.test(String(h).trim()));
    const qty=index(/^(?:จำนวน|ปริมาณ|quantity|qty)$/i);
    const rate=index(/^(?:ราคาต่อหน่วย|ราคา\/หน่วย|unit price)$/i);
    const total=index(/^(?:รวมเงิน|จำนวนเงิน|ราคารวม|ยอดรวม|amount)$/i);
    const area=index(/^พื้นที่(?:\s*\(?(?:ตร\.?\s*ม\.?|ตารางเมตร|m²)\)?)?$/iu);
    const unit=index(/^(?:หน่วย|unit)$/i);
    for (const row of rows) {
      const [q,r,t]=[qty,rate,total].map(i=>numeric(row[i]));
      if ([q,r,t].every(Number.isFinite) && Math.abs(q*r-t)>0.010001) throw Error("ยอดรวมไม่ตรงกับจำนวนคูณราคาต่อหน่วย");
      const sqm=/^(?:ตร\.?\s*ม\.?|ตารางเมตร|m²)$/iu.test(String(row[unit]||"").trim());
      if (change && Number(change[1])!==Number(change[2]) &&
          ((area>=0 && numeric(row[area])===Number(change[1])) || (sqm && q===Number(change[1]))))
        throw Error("ตารางยังใช้พื้นที่ก่อนแก้ไข");
    }
  }
}
module.exports={checkBytes,validateQuantities};
