import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, basename, parse } from 'node:path';
import { createHash } from 'node:crypto';
import { extractPdfGeometry } from '../src/core/pdf-extract.ts';
import { detectFormFieldsGeometry } from '../src/core/geometry-detector.ts';
import {
  applyFieldsToPdf,
  renderDebugOverlayPdf,
} from '../src/core/acroform-writer.ts';

async function main() {
  const inputArg = process.argv[2] ?? 'samples/kashiwara/r3zyuukaizizenn.pdf';
  const includeOfficePages = process.argv.includes('--include-office');
  const absPath = resolve(process.cwd(), inputArg);
  const stem = parse(absPath).name;
  const rawBytes = new Uint8Array(await readFile(absPath));
  const sha256 = createHash('sha256').update(rawBytes).digest('hex');

  const tExtract = performance.now();
  const extracted = await extractPdfGeometry(rawBytes);
  const extractMs = Math.round((performance.now() - tExtract) * 100) / 100;

  const schema = detectFormFieldsGeometry(
    extracted,
    {
      fileName: basename(absPath),
      sha256,
    },
    { includeOfficePages },
  );

  const outDir = resolve(process.cwd(), 'out', stem);
  await mkdir(outDir, { recursive: true });

  await writeFile(
    resolve(outDir, 'fields.json'),
    JSON.stringify(schema, null, 2),
    'utf8',
  );

  const overlayBytes = await renderDebugOverlayPdf(rawBytes, schema);
  await writeFile(resolve(outDir, 'detected-overlay.pdf'), overlayBytes);

  const acroformBytes = await applyFieldsToPdf(rawBytes, schema, {
    useJapaneseCidFont: true,
    defaultFontSize: 0,
    highlightFields: false,
  });
  await writeFile(resolve(outDir, 'detected-acroform.pdf'), acroformBytes);

  const byType: Record<string, number> = {};
  for (const f of schema.fields) {
    byType[f.type] = (byType[f.type] ?? 0) + 1;
  }

  console.log(`=== Geometry Detection Report: ${basename(absPath)} ===`);
  console.log(`Extract: ${extractMs} ms | Detect: ${schema.detector.elapsedMs} ms`);
  console.log(
    `Pages: ${schema.pages.map((p) => `p${p.pageIndex + 1}${p.skipped ? `(SKIP:${p.skipReason})` : ''}`).join(', ')}`,
  );
  console.log(`Total fields: ${schema.fields.length}`, byType);
  console.log(`\nOutputs written to: out/${stem}/`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
