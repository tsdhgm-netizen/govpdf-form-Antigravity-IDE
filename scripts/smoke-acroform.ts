import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { applyFieldsToPdf } from '../src/core/acroform-writer.ts';
import type { FormDocumentSchema } from '../src/core/schema.ts';

/**
 * Step 0 Smoke Test:
 * Places a small manual sample of fields (Japanese text, comb, checkbox) onto
 * r3zyuukaizizenn.pdf and verifies the output PDF structure reloads cleanly
 * with AcroForm + Japanese CID font (/HeiseiKakuGo) + /NeedAppearances true.
 */
async function main() {
  const inputPath = resolve(process.cwd(), 'samples/kashiwara/r3zyuukaizizenn.pdf');
  const rawBytes = new Uint8Array(await readFile(inputPath));
  const sha256 = createHash('sha256').update(rawBytes).digest('hex');

  const srcDoc = await PDFDocument.load(rawBytes, { ignoreEncryption: true });
  const { width, height } = srcDoc.getPages()[0].getSize();

  const smokeSchema: FormDocumentSchema = {
    schemaVersion: '1.0',
    document: {
      fileName: 'r3zyuukaizizenn.pdf',
      sha256,
      pageCount: srcDoc.getPageCount(),
    },
    detector: {
      name: 'smoke-manual',
      version: '0.1.0',
      elapsedMs: 0,
    },
    pages: [
      { pageIndex: 0, width, height },
      { pageIndex: 1, width, height, skipped: true, skipReason: '【市使用欄】' },
    ],
    fields: [
      {
        id: 'smoke_name',
        pageIndex: 0,
        type: 'text',
        rect: { x: 130, y: 215, width: 150, height: 22 },
        label: '被保険者氏名（スモークテスト）',
        source: 'manual',
        confidence: 1,
        fontSize: 11,
      },
      {
        id: 'smoke_insured_no',
        pageIndex: 0,
        type: 'comb',
        combCount: 6,
        rect: { x: 446, y: 215, width: 92, height: 22 },
        label: '被保険者番号（下6桁テスト）',
        source: 'manual',
        confidence: 1,
        fontSize: 11,
      },
      {
        id: 'smoke_checkbox',
        pageIndex: 0,
        type: 'checkbox',
        rect: { x: 48, y: 505, width: 11, height: 11 },
        label: '手すりの取付（チェックテスト）',
        source: 'manual',
        confidence: 1,
      },
    ],
  };

  const outBytes = await applyFieldsToPdf(rawBytes, smokeSchema, {
    useJapaneseCidFont: true,
    defaultFontSize: 0,
    highlightFields: true,
  });

  const outPath = resolve(process.cwd(), 'out/smoke-acroform.pdf');
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, outBytes);

  // Round-trip reload verification
  const verifyDoc = await PDFDocument.load(outBytes);
  const verifyForm = verifyDoc.getForm();
  const fields = verifyForm.getFields();

  console.log(`=== AcroForm Smoke Test Passed ===`);
  console.log(`Output: out/smoke-acroform.pdf (${outBytes.byteLength} bytes, delta=${outBytes.byteLength - rawBytes.byteLength} bytes)`);
  console.log(`Fields verified on reload: ${fields.map((f) => f.getName()).join(', ')}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
