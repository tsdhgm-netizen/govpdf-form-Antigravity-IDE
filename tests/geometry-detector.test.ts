import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { PDFDocument, rgb } from 'pdf-lib';
import { extractPdfGeometry } from '../src/core/pdf-extract.ts';
import { detectFormFieldsGeometry } from '../src/core/geometry-detector.ts';
import { applyFieldsToPdf } from '../src/core/acroform-writer.ts';

const SAMPLE_DIR = resolve(process.cwd(), 'samples/kashiwara');
const SAMPLE_PDF = resolve(SAMPLE_DIR, 'r3zyuukaizizenn.pdf');
const HAS_SAMPLES = existsSync(SAMPLE_PDF);

describe('Synthetic PDF Geometry + AcroForm end-to-end (always runs in CI)', () => {
  it('detects empty table cells and comb grid on a generated vector PDF and writes AcroForm', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([595, 842]);

    // Draw a 1-row, 2-column table + a 4-cell comb row using pdf-lib stroked rectangles
    page.drawRectangle({ x: 50, y: 700, width: 100, height: 30, borderColor: rgb(0, 0, 0), borderWidth: 1 });
    page.drawRectangle({ x: 150, y: 700, width: 220, height: 30, borderColor: rgb(0, 0, 0), borderWidth: 1 });

    // 4-cell comb row
    for (let i = 0; i < 4; i++) {
      page.drawRectangle({
        x: 50 + i * 20,
        y: 640,
        width: 20,
        height: 24,
        borderColor: rgb(0, 0, 0),
        borderWidth: 1,
      });
    }

    const pdfBytes = new Uint8Array(await doc.save());
    const extracted = await extractPdfGeometry(pdfBytes);
    const schema = detectFormFieldsGeometry(extracted, {
      fileName: 'synthetic.pdf',
      sha256: createHash('sha256').update(pdfBytes).digest('hex'),
    });

    expect(schema.pages).toHaveLength(1);
    expect(schema.fields.some((f) => f.type === 'comb' && f.combCount === 4)).toBe(true);
    expect(schema.fields.filter((f) => f.type === 'text').length).toBeGreaterThanOrEqual(2);

    const outPdf = await applyFieldsToPdf(pdfBytes, schema);
    const reloaded = await PDFDocument.load(outPdf);
    expect(reloaded.getForm().getFields().length).toBeGreaterThanOrEqual(3);
  });
});

describe.skipIf(!HAS_SAMPLES)('Geometry Detector on Kashiwara r3zyuukaizizenn.pdf', () => {
  it('skips page 2, validates invariants, detects comb/checkbox/circle, and writes valid AcroForm', async () => {
    const rawBytes = new Uint8Array(await readFile(SAMPLE_PDF));
    const sha256 = createHash('sha256').update(rawBytes).digest('hex');
    const extracted = await extractPdfGeometry(rawBytes);
    const schema = detectFormFieldsGeometry(extracted, {
      fileName: 'r3zyuukaizizenn.pdf',
      sha256,
    });

    // Page 2 skipped
    expect(schema.pages).toHaveLength(2);
    expect(schema.pages[0].skipped).toBeFalsy();
    expect(schema.pages[1].skipped).toBe(true);
    expect(schema.fields.every((f) => f.pageIndex === 0)).toBe(true);

    // Geometry invariants
    const p1 = schema.pages[0];
    expect(schema.fields.length).toBe(45);
    for (const f of schema.fields) {
      expect(Number.isFinite(f.rect.x)).toBe(true);
      expect(Number.isFinite(f.rect.y)).toBe(true);
      expect(f.rect.width).toBeGreaterThan(0);
      expect(f.rect.height).toBeGreaterThan(0);
      expect(f.rect.x).toBeGreaterThanOrEqual(0);
      expect(f.rect.y).toBeGreaterThanOrEqual(0);
      expect(f.rect.x + f.rect.width).toBeLessThanOrEqual(p1.width + 0.5);
      expect(f.rect.y + f.rect.height).toBeLessThanOrEqual(p1.height + 0.5);
    }

    // Key field types
    const combs = schema.fields.filter((f) => f.type === 'comb');
    expect(combs).toHaveLength(1);
    expect(combs[0].combCount).toBe(6);
    expect(schema.fields.filter((f) => f.type === 'checkbox')).toHaveLength(11);
    expect(schema.fields.filter((f) => f.type === 'circle_choice').length).toBeGreaterThanOrEqual(4);

    // Office stamp box & slashed cell excluded
    expect(schema.fields.filter((f) => f.rect.x >= 445 && f.rect.y <= 185)).toHaveLength(0);
    expect(
      schema.fields.filter(
        (f) => f.type === 'text' && f.rect.x >= 164 && f.rect.y >= 620 && f.rect.y <= 650,
      ),
    ).toHaveLength(0);

    // Round-trip AcroForm reload
    const outPdf = await applyFieldsToPdf(rawBytes, schema);
    const reloaded = await PDFDocument.load(outPdf);
    expect(reloaded.getForm().getFields().length).toBeGreaterThanOrEqual(schema.fields.length);
  });
});

describe.skipIf(!HAS_SAMPLES)('Generalization tests across diverse Kashiwara municipal PDFs', () => {
  it('r511_jukaisyokan.pdf: detects amount/bank combs, vertical choices, excludes gray shaded cells', async () => {
    const raw = new Uint8Array(
      await readFile(resolve(SAMPLE_DIR, 'r511_jukaisyokan.pdf')),
    );
    const extracted = await extractPdfGeometry(raw);
    const schema = detectFormFieldsGeometry(extracted, {
      fileName: 'r511_jukaisyokan.pdf',
      sha256: createHash('sha256').update(raw).digest('hex'),
    });

    const combs = schema.fields
      .filter((f) => f.type === 'comb')
      .map((f) => f.combCount)
      .sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(combs).toEqual([3, 4, 7, 7]);
    const circles = schema.fields.filter((f) => f.type === 'circle_choice');
    expect(circles.length).toBeGreaterThanOrEqual(4);
  });

  it('rsyodaku.pdf: detects Word-style underlines and borderless labeled lines', async () => {
    const raw = new Uint8Array(await readFile(resolve(SAMPLE_DIR, 'rsyodaku.pdf')));
    const extracted = await extractPdfGeometry(raw);
    const schema = detectFormFieldsGeometry(extracted, {
      fileName: 'rsyodaku.pdf',
      sha256: createHash('sha256').update(raw).digest('hex'),
    });

    expect(schema.fields.length).toBeGreaterThanOrEqual(12);
    expect(schema.fields.filter((f) => f.rule === 'borderless_labeled_line')).toHaveLength(3);
    expect(schema.fields.filter((f) => f.rule === 'open_underline')).toHaveLength(2);
  });

  it('zyuukairiyuusyor3.pdf: detects 囗 checkboxes, hairline-bordered cells, and inline dates across 2 landscape pages', async () => {
    const raw = new Uint8Array(
      await readFile(resolve(SAMPLE_DIR, 'zyuukairiyuusyor3.pdf')),
    );
    const extracted = await extractPdfGeometry(raw);
    const schema = detectFormFieldsGeometry(extracted, {
      fileName: 'zyuukairiyuusyor3.pdf',
      sha256: createHash('sha256').update(raw).digest('hex'),
    });

    expect(schema.pages).toHaveLength(2);
    expect(schema.fields.filter((f) => f.type === 'checkbox').length).toBeGreaterThanOrEqual(85);
    expect(schema.fields.filter((f) => f.rule === 'inline_date').length).toBeGreaterThanOrEqual(12);
    expect(
      schema.fields.filter((f) => f.pageIndex === 1 && f.rule === 'empty_table_cell').length,
    ).toBeGreaterThanOrEqual(9);
  });
});
