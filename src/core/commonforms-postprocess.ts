import type { DetectedField, FieldType, Rect } from './schema.ts';

export const COMMONFORMS_INPUT_SIZE = 1216;
export const COMMONFORMS_LETTERBOX_GRAY = 114;

/**
 * CommonForms FFDNet class order (from jbarrow/commonforms):
 * 0: TextBox, 1: ChoiceButton (checkbox/radio), 2: Signature
 */
export const COMMONFORMS_CLASS_MAP: Record<number, { type: FieldType; label: string }> = {
  0: { type: 'text', label: 'テキスト(CF)' },
  1: { type: 'checkbox', label: 'チェック(CF)' },
  2: { type: 'signature', label: '署名(CF)' },
};

export interface LetterboxTransform {
  inputSize: number;
  renderWidth: number;
  renderHeight: number;
  padX: number;
  padY: number;
  /** Scale factor from PDF points -> letterbox pixels */
  ptToPx: number;
}

export function computeLetterbox(
  pageWidth: number,
  pageHeight: number,
  inputSize = COMMONFORMS_INPUT_SIZE,
): LetterboxTransform {
  const ptToPx = inputSize / Math.max(pageWidth, pageHeight);
  const renderWidth = Math.round(pageWidth * ptToPx);
  const renderHeight = Math.round(pageHeight * ptToPx);
  const padX = Math.floor((inputSize - renderWidth) / 2);
  const padY = Math.floor((inputSize - renderHeight) / 2);
  return { inputSize, renderWidth, renderHeight, padX, padY, ptToPx };
}

/**
 * Converts a [size x size] RGBA pixel buffer into NCHW Float32Array [1, 3, size, size]
 * normalized to [0, 1] as expected by FFDNet-S.onnx.
 */
export function rgbaToNchwFloat32(
  rgba: Uint8ClampedArray | Uint8Array,
  size: number,
): Float32Array {
  const planeSize = size * size;
  const out = new Float32Array(3 * planeSize);
  for (let i = 0; i < planeSize; i++) {
    const base = i * 4;
    out[i] = rgba[base] / 255;
    out[planeSize + i] = rgba[base + 1] / 255;
    out[2 * planeSize + i] = rgba[base + 2] / 255;
  }
  return out;
}

interface RawDetection {
  classId: number;
  score: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function iou(a: RawDetection, b: RawDetection): number {
  const ix1 = Math.max(a.x1, b.x1);
  const iy1 = Math.max(a.y1, b.y1);
  const ix2 = Math.min(a.x2, b.x2);
  const iy2 = Math.min(a.y2, b.y2);
  if (ix2 <= ix1 || iy2 <= iy1) return 0;
  const inter = (ix2 - ix1) * (iy2 - iy1);
  const areaA = (a.x2 - a.x1) * (a.y2 - a.y1);
  const areaB = (b.x2 - b.x1) * (b.y2 - b.y1);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

function runNms(dets: RawDetection[], iouThreshold: number): RawDetection[] {
  const sorted = [...dets].sort((a, b) => b.score - a.score);
  const kept: RawDetection[] = [];
  for (const cand of sorted) {
    let suppressed = false;
    for (const k of kept) {
      if (iou(cand, k) >= iouThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) kept.push(cand);
  }
  return kept;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Parses Ultralytics YOLOv8/v11 ONNX output tensor of shape [1, 4 + numClasses, numBoxes]
 * (for FFDNet-S.onnx: [1, 7, 30324]), applies confidence filtering & NMS,
 * and un-letterboxes coordinates back to PDF points (top-left origin).
 */
export function parseYoloOutput(
  outputData: Float32Array,
  dims: readonly number[],
  params: {
    transform: LetterboxTransform;
    pageWidth: number;
    pageHeight: number;
    pageIndex: number;
    confThreshold?: number;
    iouThreshold?: number;
  },
): DetectedField[] {
  const {
    transform,
    pageWidth,
    pageHeight,
    pageIndex,
    confThreshold = 0.3,
    iouThreshold = 0.45,
  } = params;

  // dims is [1, channels, numBoxes], e.g. [1, 7, 30324]
  const channels = dims[1];
  const numBoxes = dims[2];
  const numClasses = channels - 4;
  if (numClasses <= 0 || numBoxes <= 0) return [];

  const rawDets: RawDetection[] = [];

  for (let i = 0; i < numBoxes; i++) {
    let bestClass = -1;
    let bestScore = confThreshold;
    for (let c = 0; c < numClasses; c++) {
      const score = outputData[(4 + c) * numBoxes + i];
      if (score > bestScore) {
        bestScore = score;
        bestClass = c;
      }
    }
    if (bestClass < 0) continue;

    const cx = outputData[0 * numBoxes + i];
    const cy = outputData[1 * numBoxes + i];
    const w = outputData[2 * numBoxes + i];
    const h = outputData[3 * numBoxes + i];

    const x1 = cx - w / 2;
    const y1 = cy - h / 2;
    const x2 = cx + w / 2;
    const y2 = cy + h / 2;
    if (x2 <= x1 || y2 <= y1) continue;

    rawDets.push({ classId: bestClass, score: bestScore, x1, y1, x2, y2 });
  }

  const kept = runNms(rawDets, iouThreshold);

  const fields: DetectedField[] = [];
  const counters: Record<string, number> = {};

  for (const d of kept) {
    const mapped = COMMONFORMS_CLASS_MAP[d.classId] ?? {
      type: 'text' as FieldType,
      label: `class_${d.classId}`,
    };

    // Un-letterbox from [0..1216] pixels back to PDF points
    const px1 = Math.max(0, Math.min(pageWidth, (d.x1 - transform.padX) / transform.ptToPx));
    const py1 = Math.max(0, Math.min(pageHeight, (d.y1 - transform.padY) / transform.ptToPx));
    const px2 = Math.max(0, Math.min(pageWidth, (d.x2 - transform.padX) / transform.ptToPx));
    const py2 = Math.max(0, Math.min(pageHeight, (d.y2 - transform.padY) / transform.ptToPx));

    const rw = px2 - px1;
    const rh = py2 - py1;
    if (rw < 4 || rh < 4) continue;

    const rect: Rect = {
      x: round2(px1),
      y: round2(py1),
      width: round2(rw),
      height: round2(rh),
    };

    const prefix = `p${pageIndex + 1}_cf_${mapped.type}`;
    counters[prefix] = (counters[prefix] ?? 0) + 1;

    fields.push({
      id: `${prefix}_${counters[prefix]}`,
      pageIndex,
      type: mapped.type,
      rect,
      label: mapped.label,
      source: 'commonforms',
      confidence: round2(d.score),
      rule: 'ffdnet_s_onnx',
      ...(mapped.type === 'text' ? { multiline: rh >= 36, fontSize: rh <= 20 ? 9.5 : 10.5 } : {}),
    });
  }

  fields.sort((a, b) =>
    Math.abs(a.rect.y - b.rect.y) <= 8 ? a.rect.x - b.rect.x : a.rect.y - b.rect.y,
  );
  return fields;
}
