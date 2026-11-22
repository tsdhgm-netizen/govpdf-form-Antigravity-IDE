import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  COMMONFORMS_INPUT_SIZE,
  COMMONFORMS_LETTERBOX_GRAY,
  computeLetterbox,
  parseYoloOutput,
  rgbaToNchwFloat32,
} from './commonforms-postprocess.ts';
import type { DetectOptions, FormDetector } from './detector.ts';
import { sha256Hex } from './detector.ts';
import type { DetectedField, FormDocumentSchema, PageMeta } from './schema.ts';

const DEFAULT_MODEL_URL = '/models/FFDNet-S.onnx';

type OrtModule = typeof import('onnxruntime-web');
type OrtSession = import('onnxruntime-web').InferenceSession;

let cachedOrt: OrtModule | null = null;
let cachedSession: OrtSession | null = null;
let cachedModelUrl: string | null = null;

async function getBrowserSession(
  modelUrl: string,
  onProgress?: DetectOptions['onProgress'],
): Promise<{ ort: OrtModule; session: OrtSession }> {
  if (!cachedOrt) {
    cachedOrt = await import('onnxruntime-web');
    // Use single-threaded WASM by default to avoid Cross-Origin-Isolation header requirement
    cachedOrt.env.wasm.numThreads = 1;
  }

  if (cachedSession && cachedModelUrl === modelUrl) {
    return { ort: cachedOrt, session: cachedSession };
  }

  onProgress?.({
    stage: 'model',
    progress: 0.15,
    message: `CommonForms モデル (${modelUrl}) を読込中...`,
  });

  const res = await fetch(modelUrl);
  if (!res.ok) {
    throw new Error(
      `CommonForms モデル (${modelUrl}) が見つかりません (HTTP ${res.status})。` +
        `ターミナルで "npm run fetch-model" を実行して public/models/FFDNet-S.onnx を配置してください。`,
    );
  }
  const modelBytes = new Uint8Array(await res.arrayBuffer());

  onProgress?.({
    stage: 'model',
    progress: 0.35,
    message: 'ONNX 推論セッションを初期化中（初回のみ数秒）...',
  });

  cachedSession = await cachedOrt.InferenceSession.create(modelBytes, {
    executionProviders: ['wasm'],
  });
  cachedModelUrl = modelUrl;

  return { ort: cachedOrt, session: cachedSession };
}

export function createBrowserCommonFormsDetector(
  modelUrl = DEFAULT_MODEL_URL,
): FormDetector {
  return {
    id: 'commonforms',
    label: 'CommonForms（ONNX・FFDNet-S 比較用）',
    description:
      '画像ベースの学習済みモデル（FFDNet-S.onnx）で入力欄・チェック・署名を推論します。スキャンPDFにも対応。',
    available: typeof document !== 'undefined',
    async detect(pdfBytes, options = {}): Promise<FormDocumentSchema> {
      const { fileName, sourceUrl, onProgress } = options;
      const t0 = performance.now();

      onProgress?.({ stage: 'hash', progress: 0.05, message: 'PDFハッシュ計算中...' });
      const sha256 = await sha256Hex(pdfBytes);

      const { ort, session } = await getBrowserSession(modelUrl, onProgress);

      const pdfDoc = await pdfjsLib.getDocument({
        data: pdfBytes.slice(),
        useSystemFonts: true,
      }).promise;

      const pages: PageMeta[] = [];
      const allFields: DetectedField[] = [];

      const letterboxCanvas = document.createElement('canvas');
      letterboxCanvas.width = COMMONFORMS_INPUT_SIZE;
      letterboxCanvas.height = COMMONFORMS_INPUT_SIZE;
      const lbCtx = letterboxCanvas.getContext('2d', { willReadFrequently: true });
      if (!lbCtx) throw new Error('2D Canvas context unavailable');

      const pageCanvas = document.createElement('canvas');
      const pageCtx = pageCanvas.getContext('2d');
      if (!pageCtx) throw new Error('2D Canvas context unavailable');

      for (let p = 1; p <= pdfDoc.numPages; p++) {
        onProgress?.({
          stage: 'detect',
          progress: 0.4 + (0.55 * (p - 1)) / pdfDoc.numPages,
          message: `CommonForms 推論中 (P${p}/${pdfDoc.numPages})...`,
        });

        const page = await pdfDoc.getPage(p);
        const vp1 = page.getViewport({ scale: 1.0 });
        const transform = computeLetterbox(vp1.width, vp1.height, COMMONFORMS_INPUT_SIZE);

        pageCanvas.width = transform.renderWidth;
        pageCanvas.height = transform.renderHeight;
        pageCtx.fillStyle = '#ffffff';
        pageCtx.fillRect(0, 0, pageCanvas.width, pageCanvas.height);

        const renderVp = page.getViewport({ scale: transform.ptToPx });
        await page.render({
          canvasContext: pageCtx,
          canvas: pageCanvas,
          viewport: renderVp,
        }).promise;

        // Draw onto gray-letterboxed 1216x1216 square canvas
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

      onProgress?.({
        stage: 'done',
        progress: 1,
        message: `CommonForms 完了: ${allFields.length}件検出（${elapsedMs}ms）`,
      });

      return {
        schemaVersion: '1.0',
        document: {
          fileName,
          sourceUrl,
          sha256,
          pageCount: pages.length,
        },
        detector: {
          name: 'commonforms-ffdnet-s',
          version: '0.1.0',
          elapsedMs,
        },
        pages,
        fields: allFields,
      };
    },
  };
}
