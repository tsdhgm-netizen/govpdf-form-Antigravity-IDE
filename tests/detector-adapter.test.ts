import { describe, it, expect } from 'vitest';
import { PDFDocument, rgb } from 'pdf-lib';
import {
  DETECTOR_REGISTRY,
  geometryDetector,
  getDetectorById,
  sha256Hex,
} from '../src/core/detector.ts';

describe('FormDetector plugin adapter', () => {
  it('registers geometryDetector as default engine', () => {
    expect(DETECTOR_REGISTRY.length).toBeGreaterThanOrEqual(1);
    expect(getDetectorById('geometry')).toBe(geometryDetector);
  });

  it('runs async detect with progress callbacks and WebCrypto sha256 on synthetic PDF', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([595, 842]);
    page.drawRectangle({
      x: 80,
      y: 700,
      width: 200,
      height: 28,
      borderColor: rgb(0, 0, 0),
      borderWidth: 1,
    });
    const raw = new Uint8Array(await doc.save());

    const stages: string[] = [];
    const schema = await geometryDetector.detect(raw, {
      fileName: 'synthetic.pdf',
      onProgress: (p) => stages.push(p.stage),
    });

    const expectedHash = await sha256Hex(raw);
    expect(schema.document.sha256).toBe(expectedHash);
    expect(expectedHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stages).toEqual(['hash', 'extract', 'detect', 'done']);
    expect(schema.fields.length).toBeGreaterThanOrEqual(1);
  });
});
