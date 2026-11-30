import { extractPdfGeometry } from './pdf-extract.ts';
import { detectFormFieldsGeometry } from './geometry-detector.ts';
import type { FormDocumentSchema } from './schema.ts';

export type DetectorId = 'geometry' | 'commonforms' | 'hybrid';

export interface DetectProgress {
  stage: 'hash' | 'extract' | 'model' | 'detect' | 'done';
  progress?: number;
  message: string;
}

export interface DetectOptions {
  fileName?: string;
  sourceUrl?: string;
  includeOfficePages?: boolean;
  onProgress?: (status: DetectProgress) => void;
}

/**
 * Unified detector plugin interface.
 * Both Geometry Detector and future CommonForms (ONNX) / Hybrid detectors
 * implement this contract so the UI and AcroForm exporter stay engine-agnostic.
 */
export interface FormDetector {
  readonly id: DetectorId;
  readonly label: string;
  readonly description: string;
  readonly available: boolean;
  detect(
    pdfBytes: Uint8Array,
    options?: DetectOptions,
  ): Promise<FormDocumentSchema>;
}

/** Browser & Node.js compatible SHA-256 hex digest using Web Crypto API */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export const geometryDetector: FormDetector = {
  id: 'geometry',
  label: 'Geometry（高速・日本帳票特化）',
  description:
    'PDF内部のベクター罫線・点線・テキスト座標を直接解析します（オフライン・数ミリ秒）。',
  available: true,
  async detect(pdfBytes, options = {}) {
    const { fileName, sourceUrl, includeOfficePages = false, onProgress } = options;

    onProgress?.({ stage: 'hash', progress: 0.1, message: 'PDFハッシュ計算中...' });
    const sha256 = await sha256Hex(pdfBytes);

    onProgress?.({ stage: 'extract', progress: 0.4, message: '罫線・テキスト座標を抽出中...' });
    const extracted = await extractPdfGeometry(pdfBytes);

    onProgress?.({ stage: 'detect', progress: 0.8, message: '入力フィールドを検出中...' });
    const schema = detectFormFieldsGeometry(
      extracted,
      { fileName, sourceUrl, sha256 },
      { includeOfficePages },
    );

    onProgress?.({
      stage: 'done',
      progress: 1,
      message: `${schema.fields.length}件のフィールドを検出（${schema.detector.elapsedMs}ms）`,
    });
    return schema;
  },
};

/**
 * Registry of form field detectors enabled in the Web app.
 * Production web builds ship with the lightweight, zero-weight Geometry detector
 * (~2.5 MB total, full offline PWA support). Optional adapters such as
 * `createBrowserCommonFormsDetector()` can be registered via `registerDetector()`.
 */
export const DETECTOR_REGISTRY: FormDetector[] = [geometryDetector];

export function registerDetector(detector: FormDetector): void {
  if (!DETECTOR_REGISTRY.some((d) => d.id === detector.id)) {
    DETECTOR_REGISTRY.push(detector);
  }
}

export function getDetectorById(id: DetectorId): FormDetector {
  return DETECTOR_REGISTRY.find((d) => d.id === id) ?? geometryDetector;
}
