/**
 * Common intermediate representation (fields.json) shared across
 * Geometry Detector, CommonForms (ONNX), Hybrid merger, and Manual UI editor.
 *
 * Coordinate system:
 * - Unit: PDF points (1 pt = 1/72 inch)
 * - Origin: Top-left of the page (x right, y down), matching Canvas/SVG/CV bboxes.
 * - Convert to PDF bottom-left via `toPdfBottomLeftRect(rect, page.height)`.
 */

export type FieldType =
  | 'text'
  | 'comb'
  | 'checkbox'
  | 'circle_choice'
  | 'signature';

export type DetectorSource = 'geometry' | 'commonforms' | 'hybrid' | 'manual';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CircleOption {
  label: string;
  rect: Rect;
}

export interface DetectedField {
  id: string;
  pageIndex: number;
  type: FieldType;
  rect: Rect;
  label?: string;
  source: DetectorSource;
  confidence: number;
  rule?: string;
  multiline?: boolean;
  combCount?: number;
  maxLength?: number;
  align?: 'left' | 'center' | 'right';
  fontSize?: number;
  options?: CircleOption[];
  /** Optional metadata for debugging or future mapping */
  meta?: Record<string, string | number | boolean>;
}

export interface PageMeta {
  pageIndex: number;
  width: number;
  height: number;
  skipped?: boolean;
  skipReason?: string;
}

export interface FormDocumentSchema {
  schemaVersion: '1.0';
  document: {
    fileName?: string;
    sourceUrl?: string;
    sha256: string;
    pageCount: number;
  };
  detector: {
    name: string;
    version: string;
    elapsedMs: number;
  };
  pages: PageMeta[];
  fields: DetectedField[];
}

export function toPdfBottomLeftRect(
  rect: Rect,
  pageHeight: number,
): { x: number; y: number; width: number; height: number } {
  return {
    x: rect.x,
    y: pageHeight - (rect.y + rect.height),
    width: rect.width,
    height: rect.height,
  };
}

export function fromPdfBottomLeftRect(
  x: number,
  yBottom: number,
  width: number,
  height: number,
  pageHeight: number,
): Rect {
  return {
    x,
    y: pageHeight - (yBottom + height),
    width,
    height,
  };
}
