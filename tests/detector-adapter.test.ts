import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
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

  it('runs async detect with progress callbacks and WebCrypto sha256', async () => {
    const raw = new Uint8Array(
      await readFile(resolve(process.cwd(), 'samples/kashiwara/r3zyuukaizizenn.pdf')),
    );
    const stages: string[] = [];
    const schema = await geometryDetector.detect(raw, {
      fileName: 'r3zyuukaizizenn.pdf',
      onProgress: (p) => stages.push(p.stage),
    });

    const expectedHash = await sha256Hex(raw);
    expect(schema.document.sha256).toBe(expectedHash);
    expect(expectedHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stages).toEqual(['hash', 'extract', 'detect', 'done']);
    expect(schema.fields.length).toBe(45);
  });
});
