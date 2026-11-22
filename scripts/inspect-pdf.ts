import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { extractPdfGeometry } from '../src/core/pdf-extract.ts';

async function main() {
  const inputArg = process.argv[2] ?? 'samples/kashiwara/r3zyuukaizizenn.pdf';
  const absPath = resolve(process.cwd(), inputArg);
  const rawBytes = await readFile(absPath);
  const sha256 = createHash('sha256').update(rawBytes).digest('hex');

  console.log(`=== PDF Inspection: ${inputArg} ===`);
  console.log(`Size: ${rawBytes.byteLength} bytes, SHA256: ${sha256}`);

  const pdfLibDoc = await PDFDocument.load(rawBytes, { ignoreEncryption: true });
  const form = pdfLibDoc.getForm();
  console.log(`Title: ${pdfLibDoc.getTitle() ?? '(none)'}`);
  console.log(`Producer: ${pdfLibDoc.getProducer() ?? '(none)'}`);
  console.log(`Creator: ${pdfLibDoc.getCreator() ?? '(none)'}`);
  console.log(`Pages: ${pdfLibDoc.getPageCount()}`);
  console.log(`Existing AcroForm fields: ${form.getFields().length}`);

  const extracted = await extractPdfGeometry(new Uint8Array(rawBytes));

  for (const page of extracted.pages) {
    const strokeCount = page.segments.filter((s) => s.kind === 'stroke').length;
    const fillRectCount = page.segments.filter((s) => s.kind === 'fill-rect').length;
    const hCount = page.segments.filter((s) => s.orientation === 'h').length;
    const vCount = page.segments.filter((s) => s.orientation === 'v').length;
    const dCount = page.segments.filter((s) => s.orientation === 'diag').length;
    const dashedCount = page.segments.filter((s) => s.dashed).length;
    const boxGlyphs = page.texts.filter((t) => /[□☐❏❐❑❒]/.test(t.str));

    console.log(`\n--- Page ${page.pageIndex + 1} (${page.width} x ${page.height} pt) ---`);
    console.log(
      `Text items: ${page.texts.length}, Checkbox glyphs (□/☐): ${boxGlyphs.length}, Images: ${page.imageCount}`,
    );
    console.log(
      `Vector segments: ${page.segments.length} (stroke=${strokeCount}, fill-rect=${fillRectCount}, dashed=${dashedCount})`,
    );
    console.log(`  horizontal=${hCount}, vertical=${vCount}, diagonal=${dCount}`);

    if (boxGlyphs.length > 0) {
      console.log(`  Checkbox glyph items:`);
      for (const b of boxGlyphs) {
        console.log(`    "${b.str}" @ (x=${b.x}, y=${b.y}, w=${b.width}, h=${b.height})`);
      }
    }

    console.log(`  Sample text items (first 25):`);
    for (const t of page.texts.slice(0, 25)) {
      console.log(`    "${t.str}" @ (x=${t.x}, y=${t.y}, w=${t.width}, h=${t.height}, fs=${t.fontSize})`);
    }
  }

  const outPath = resolve(process.cwd(), 'out/inspect-dump.json');
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(
    outPath,
    JSON.stringify({ file: inputArg, sha256, pages: extracted.pages }, null, 2),
    'utf8',
  );
  console.log(`\nWrote detailed dump to out/inspect-dump.json`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
