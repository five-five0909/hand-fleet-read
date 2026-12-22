/* The same paper as another download: new PDF ID, a cover page in front, a stamp on every page.
 *   node test/make-pdf-copy.mjs in.pdf out.pdf */
import { readFileSync, writeFileSync } from "node:fs";
import vm from "node:vm";
vm.runInThisContext("var self = globalThis;" + readFileSync(new URL("../addon/content/lib/pdf-lib/pdf-lib.min.js", import.meta.url), "utf8"));
const { PDFDocument, StandardFonts } = globalThis.PDFLib;
const [, , input, output] = process.argv;
const pdf = await PDFDocument.load(readFileSync(input));
const font = await pdf.embedFont(StandardFonts.Helvetica);
for (const page of pdf.getPages()) page.drawText("Downloaded by a university library on 1 May 2026", { x: 20, y: 6, size: 6, font });
const size = pdf.getPage(0).getSize(), cover = pdf.insertPage(0, [size.width, size.height]);
cover.drawText("This is a cover page added by the repository. The paper starts on the next page of this file.", { x: 40, y: 500, size: 9, font });
pdf.setProducer("another producer");
writeFileSync(output, await pdf.save());
