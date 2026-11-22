import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, basename, parse } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import * as ort from 'onnxruntime-node';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { geometryDetector, sha256Hex } from '../src/core/detector.ts';
import {
  COMMONFORMS_INPUT_SIZE,
  COMMONFORMS_LETTERBOX_GRAY,
  computeLetterbox,
  parseYoloOutput,
  rgbaToNchwFloat32,
} from '../src/core/commonforms-postprocess.ts';
import { renderDebugOverlayPdf } from '../src/core/acroform-writer.ts';
import type {
  DetectedField,
  FormDocumentSchema,
  PageMeta,
  Rect,
} from '../src/core/schema.ts';

const DEFAULT_PDFS = [
  'samples/kashiwara/r3zyuukaizizenn.pdf',
  'samples/kashiwara/r511_jukaisyokan.pdf',
  'samples/kashiwara/rsyodaku.pdf',
  'samples/yao/zizennsinnseisyo.pdf',
  'samples/yao/shoukanbarai.pdf',
];

const MODEL_PATH = resolve(process.cwd(), 'public/models/FFDNet-S.onnx');

function rectIou(a: Rect, b: Rect): number {
  const ix1 = Math.max(a.x, b.x);
  const iy1 = Math.max(a.y, b.y);
  const ix2 = Math.min(a.x + a.width, b.x + b.width);
  const iy2 = Math.min(a.y + a.height, b.y + b.height);
  if (ix2 <= ix1 || iy2 <= iy1) return 0;
  const inter = (ix2 - ix1) * (iy2 - iy1);
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

async function runCommonFormsNode(
  session: ort.InferenceSession,
  pdfBytes: Uint8Array,
  fileName: string,
): Promise<FormDocumentSchema> {
  const t0 = performance.now();
  const sha256 = await sha256Hex(pdfBytes);

  const pdfDoc = await pdfjsLib.getDocument({
    data: pdfBytes.slice(),
    useSystemFonts: true,
  }).promise;

  const pages: PageMeta[] = [];
  const allFields: DetectedField[] = [];

  for (let p = 1; p <= pdfDoc.numPages; p++) {
    const page = await pdfDoc.getPage(p);
    const vp1 = page.getViewport({ scale: 1.0 });
    const transform = computeLetterbox(vp1.width, vp1.height, COMMONFORMS_INPUT_SIZE);

    const pageCanvas = createCanvas(transform.renderWidth, transform.renderHeight);
    const pageCtx = pageCanvas.getContext('2d');
    pageCtx.fillStyle = '#ffffff';
    pageCtx.fillRect(0, 0, transform.renderWidth, transform.renderHeight);

    const renderVp = page.getViewport({ scale: transform.ptToPx });
    await page.render({
      canvasContext: pageCtx as unknown as CanvasRenderingContext2D,
      canvas: pageCanvas as unknown as HTMLCanvasElement,
      viewport: renderVp,
    }).promise;

    const lbCanvas = createCanvas(COMMONFORMS_INPUT_SIZE, COMMONFORMS_INPUT_SIZE);
    const lbCtx = lbCanvas.getContext('2d');
    const g = COMMONFORMS_LETTERBOX_GRAY;
    lbCtx.fillStyle = `rgb(${g}, ${g}, ${g})`;
    lbCtx.fillRect(0, 0, COMMONFORMS_INPUT_SIZE, COMMONFORMS_INPUT_SIZE);
    lbCtx.drawImage(
      pageCanvas,
      transform.padX,
      transform.padY,
      transform.renderWidth,
      transform.renderHeight,
    );

    const imgData = lbCtx.getImageData(
      0,
      0,
      COMMONFORMS_INPUT_SIZE,
      COMMONFORMS_INPUT_SIZE,
    );
    const tensorData = rgbaToNchwFloat32(imgData.data, COMMONFORMS_INPUT_SIZE);
    const inputTensor = new ort.Tensor('float32', tensorData, [
      1,
      3,
      COMMONFORMS_INPUT_SIZE,
      COMMONFORMS_INPUT_SIZE,
    ]);

    const inputName = session.inputNames[0] ?? 'images';
    const outputs = await session.run({ [inputName]: inputTensor });
    const outTensor = outputs[session.outputNames[0] ?? 'output0'];

    const pageFields = parseYoloOutput(
      outTensor.data as Float32Array,
      outTensor.dims,
      {
        transform,
        pageWidth: vp1.width,
        pageHeight: vp1.height,
        pageIndex: p - 1,
      },
    );

    pages.push({
      pageIndex: p - 1,
      width: Math.round(vp1.width * 100) / 100,
      height: Math.round(vp1.height * 100) / 100,
    });
    allFields.push(...pageFields);
  }

  await pdfDoc.destroy();
  const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;

  return {
    schemaVersion: '1.0',
    document: { fileName, sha256, pageCount: pages.length },
    detector: { name: 'commonforms-ffdnet-s', version: '0.1.0', elapsedMs },
    pages,
    fields: allFields,
  };
}

function summarizeByType(fields: DetectedField[]): string {
  const counts: Record<string, number> = {};
  for (const f of fields) counts[f.type] = (counts[f.type] ?? 0) + 1;
  return Object.entries(counts)
    .map(([k, v]) => `${k}:${v}`)
    .join(', ');
}

async function main() {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const targets = args.length > 0 ? args : DEFAULT_PDFS;

  const tLoad = performance.now();
  const session = await ort.InferenceSession.create(MODEL_PATH);
  const modelLoadMs = Math.round(performance.now() - tLoad);
  console.log(`Loaded CommonForms FFDNet-S.onnx in ${modelLoadMs} ms\n`);

  const rows: Array<{
    file: string;
    geomCount: number;
    geomMs: number;
    cfCount: number;
    cfP1Count: number;
    cfMs: number;
    overlap: number;
    geomTypes: string;
    cfTypes: string;
  }> = [];

  for (const relPath of targets) {
    const absPath = resolve(process.cwd(), relPath);
    const stem = parse(absPath).name;
    const fileName = basename(absPath);
    const pdfBytes = new Uint8Array(await readFile(absPath));

    const tG = performance.now();
    const geom = await geometryDetector.detect(pdfBytes, { fileName });
    const geomTotalMs = Math.round(performance.now() - tG);

    const cf = await runCommonFormsNode(session, pdfBytes, fileName);

    // Measure overlap on page 0 (primary application page)
    const gP0 = geom.fields.filter((f) => f.pageIndex === 0);
    const cfP0 = cf.fields.filter((f) => f.pageIndex === 0);
    let overlap = 0;
    for (const gf of gP0) {
      const matched = cfP0.some((cff) => rectIou(gf.rect, cff.rect) >= 0.25);
      if (matched) overlap++;
    }

    const outDir = resolve(process.cwd(), 'out/compare', stem);
    await mkdir(outDir, { recursive: true });
    await writeFile(resolve(outDir, 'geometry-fields.json'), JSON.stringify(geom, null, 2));
    await writeFile(resolve(outDir, 'commonforms-fields.json'), JSON.stringify(cf, null, 2));
    await writeFile(
      resolve(outDir, 'geometry-overlay.pdf'),
      await renderDebugOverlayPdf(pdfBytes, geom),
    );
    await writeFile(
      resolve(outDir, 'commonforms-overlay.pdf'),
      await renderDebugOverlayPdf(pdfBytes, cf),
    );

    rows.push({
      file: fileName,
      geomCount: geom.fields.length,
      geomMs: geomTotalMs,
      cfCount: cf.fields.length,
      cfP1Count: cfP0.length,
      cfMs: Math.round(cf.detector.elapsedMs),
      overlap,
      geomTypes: summarizeByType(geom.fields),
      cfTypes: summarizeByType(cf.fields),
    });

    console.log(`[${fileName}]`);
    console.log(`  Geometry   : ${geom.fields.length} fields (${geomTotalMs} ms total / ${geom.detector.elapsedMs} ms detect) [${summarizeByType(geom.fields)}]`);
    console.log(`  CommonForms: ${cf.fields.length} fields (P1: ${cfP0.length}, ${Math.round(cf.detector.elapsedMs)} ms) [${summarizeByType(cf.fields)}]`);
    console.log(`  P1 overlap : ${overlap} / ${gP0.length} Geometry fields matched by CommonForms (IoU>=0.25)`);
    console.log(`  Overlays   : out/compare/${stem}/{geometry,commonforms}-overlay.pdf\n`);
  }

  console.log('=== Summary JSON ===');
  console.log(JSON.stringify({ modelLoadMs, results: rows }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
