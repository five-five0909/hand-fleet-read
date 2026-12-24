#!/usr/bin/env node
// Small distinct papers for test/e2e/taskQueue.js; the middle page of each has a drawing and no text. Usage: node build-task-pdfs.mjs DIR [bigPages]
import fs from "node:fs";
import path from "node:path";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
const [dir, big] = [process.argv[2], Number(process.argv[3]) || 0];
const topics = ["federated averaging", "gradient compression", "robust aggregation", "client sampling", "secure summation"];
async function make(name, topic, pages, picture = true) {
  const pdf = await PDFDocument.create(), font = await pdf.embedFont(StandardFonts.TimesRoman);
  for (let p = 0; p < pages; p++) {
    const page = pdf.addPage([612, 792]);
    if (picture && p === 1) { page.drawRectangle({ x: 150, y: 300, width: 300, height: 200, color: rgb(0.7, 0.8, 0.9) }); continue; }
    for (let k = 0; k < 6; k++) {
      const text = [`Part ${"ABCDEF"[k]} of section ${p + 1} studies ${topic} when the participating clients hold`, `very different data. The proposed method keeps the final accuracy close to the`, `centralized baseline, while the cost of every training round becomes much lower than`, `the cost of the earlier approaches in all of the reported experiments with ${topic}.`];
      text.forEach((line, i) => page.drawText(line, { x: 72, y: 720 - k * 105 - i * 14, size: 11, font }));
    }
  }
  fs.writeFileSync(path.join(dir, name), await pdf.save());
}
fs.mkdirSync(dir, { recursive: true });
for (const [i, topic] of topics.entries()) await make(`paper${i + 1}.pdf`, topic, 4);
await make("long.pdf", "model personalization", 30, false);
if (big) await make("big.pdf", "very long documents", big, false);
