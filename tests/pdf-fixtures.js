"use strict";

/** Small hand-made PDF and ZIP files for the ZIP PDF → JPG tests (no sample files needed). */

const crypto = require("crypto");
const { Writable } = require("stream");
const { createZip } = require("../server/zipWriter");

function rc4(key, data) {
  const s = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[n] = data[n] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}
const md5 = (...parts) => crypto.createHash("md5").update(Buffer.concat(parts)).digest();

/** One A4 page per colour ("1 0 0" = red), filled completely. password → the PDF needs it to open. */
function makePdf(colours, { password = null, size = [595, 842] } = {}) {
  const objects = [null, "<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Count ${colours.length} /Kids [${colours.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}] >>`];
  colours.forEach((c, i) => {
    const stream = `${c} rg 0 0 ${size[0]} ${size[1]} re f`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${size.join(" ")}] /Contents ${4 + i * 2} 0 R >>`);
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  let encrypt = "";
  if (password) {
    // Standard security handler, revision 2 (40-bit RC4).
    const PAD = Buffer.from("28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A", "hex");
    const padded = Buffer.concat([Buffer.from(password, "latin1"), PAD]).slice(0, 32);
    const id = Buffer.alloc(16, 7);
    const P = Buffer.from([0xfc, 0xff, 0xff, 0xff]);
    const O = rc4(md5(padded).slice(0, 5), padded);
    const U = rc4(md5(padded, O, P, id).slice(0, 5), PAD);
    objects.push(`<< /Filter /Standard /V 1 /R 2 /O <${O.toString("hex")}> /U <${U.toString("hex")}> /P -4 >>`);
    encrypt = ` /Encrypt ${objects.length - 1} 0 R /ID [<${id.toString("hex")}> <${id.toString("hex")}>]`;
  }
  let out = "%PDF-1.4\n";
  const offsets = [];
  for (let i = 1; i < objects.length; i++) {
    offsets.push(out.length);
    out += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer << /Size ${objects.length} /Root 1 0 R${encrypt} >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, "latin1");
}

/** [["a/b.pdf", Buffer], …] → ZIP buffer. */
async function makeZip(files) {
  const chunks = [];
  const zip = createZip(new Writable({ write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); } }));
  for (const [name, data] of files) await zip.addFile(name, Buffer.from(data));
  await zip.finish();
  return Buffer.concat(chunks);
}

/** Same-length replacement everywhere in a buffer (to build names the writer refuses to write). */
function patch(buffer, from, to) {
  if (from.length !== to.length) throw new Error("lengths differ");
  return Buffer.from(buffer.toString("latin1").split(from).join(to), "latin1");
}

/** Marks every entry as encrypted (bit 0 of the flags) and deflated (its size then differs, as in a real one). */
function markEncrypted(buffer) {
  const out = Buffer.from(buffer);
  for (let i = 0; i < out.length - 4; i++) {
    const sig = out.readUInt32LE(i);
    if (sig === 0x04034b50) { out[i + 6] |= 1; out[i + 8] = 8; }
    if (sig === 0x02014b50) { out[i + 8] |= 1; out[i + 10] = 8; }
  }
  return out;
}

module.exports = { makePdf, makeZip, patch, markEncrypted };
