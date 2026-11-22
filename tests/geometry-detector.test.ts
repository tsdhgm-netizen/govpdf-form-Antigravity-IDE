import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { extractPdfGeometry } from '../src/core/pdf-extract.ts';
import { detectFormFieldsGeometry } from '../src/core/geometry-detector.ts';
import { applyFieldsToPdf } from '../src/core/acroform-writer.ts';

const SAMPLE_PDF = resolve(process.cwd(), 'samples/kashiwara/r3zyuukaizizenn.pdf');

describe('Geometry Detector on Kashiwara r3zyuukaizizenn.pdf', async () => {
  const rawBytes = new Uint8Array(await readFile(SAMPLE_PDF));
  const sha256 = createHash('sha256').update(rawBytes).digest('hex');
  const extracted = await extractPdfGeometry(rawBytes);
  const schema = detectFormFieldsGeometry(extracted, {
    fileName: 'r3zyuukaizizenn.pdf',
    sha256,
  });

  it('skips page 2 (【市使用欄】) by default', () => {
    expect(schema.pages).toHaveLength(2);
    expect(schema.pages[0].skipped).toBeFalsy();
    expect(schema.pages[1].skipped).toBe(true);
    expect(schema.fields.every((f) => f.pageIndex === 0)).toBe(true);
  });

  it('produces valid geometry invariants for all fields', () => {
    const p1 = schema.pages[0];
    expect(schema.fields.length).toBeGreaterThanOrEqual(25);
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
  });

  it('detects 6-digit comb for 被保険者番号 (excluding prefilled 0000)', () => {
    const combs = schema.fields.filter((f) => f.type === 'comb');
    expect(combs).toHaveLength(1);
    expect(combs[0].combCount).toBe(6);
  });

  it('detects all 11 checkboxes on page 1', () => {
    const checkboxes = schema.fields.filter((f) => f.type === 'checkbox');
    expect(checkboxes).toHaveLength(11);
  });

  it('detects Japanese circle choices (明・大・昭, 男・女, 1割・2割・3割, 本人との関係)', () => {
    const circles = schema.fields.filter((f) => f.type === 'circle_choice');
    expect(circles.length).toBeGreaterThanOrEqual(4);
  });

  it('excludes office stamp box (受付印 / 受付番号) and slashed cell', () => {
    // 受付印/受付番号 is at x >= 450, y <= 185
    const inStampBox = schema.fields.filter(
      (f) => f.rect.x >= 445 && f.rect.y <= 185,
    );
    expect(inStampBox).toHaveLength(0);

    // Row 5 slashed cell (洋式便器〜) is around x:166..545, y:621..653
    const inSlashedCell = schema.fields.filter(
      (f) => f.type === 'text' && f.rect.x >= 164 && f.rect.y >= 620 && f.rect.y <= 650,
    );
    expect(inSlashedCell).toHaveLength(0);
  });

  it('generates a valid AcroForm PDF that reloads cleanly', async () => {
    const outPdf = await applyFieldsToPdf(rawBytes, schema);
    const reloaded = await PDFDocument.load(outPdf);
    const acroFields = reloaded.getForm().getFields();
    expect(acroFields.length).toBeGreaterThanOrEqual(schema.fields.length);
  });
});

describe('Generalization tests across diverse Kashiwara municipal PDFs', () => {
  it('r511_jukaisyokan.pdf: detects amount/bank combs, vertical choices, excludes gray shaded cells', async () => {
    const raw = new Uint8Array(
      await readFile(resolve(process.cwd(), 'samples/kashiwara/r511_jukaisyokan.pdf')),
    );
    const extracted = await extractPdfGeometry(raw);
    const schema = detectFormFieldsGeometry(extracted, {
      fileName: 'r511_jukaisyokan.pdf',
      sha256: createHash('sha256').update(raw).digest('hex'),
    });

    const combs = schema.fields.filter((f) => f.type === 'comb').map((f) => f.combCount).sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(combs).toEqual([3, 4, 7, 7]); // 支店3, 金融機関4, 支払請求額7, 口座番号7
    const circles = schema.fields.filter((f) => f.type === 'circle_choice');
    expect(circles.length).toBeGreaterThanOrEqual(4);
  });

  it('rsyodaku.pdf: detects Word-style underlines and borderless labeled lines', async () => {
    const raw = new Uint8Array(
      await readFile(resolve(process.cwd(), 'samples/kashiwara/rsyodaku.pdf')),
    );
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
      await readFile(resolve(process.cwd(), 'samples/kashiwara/zyuukairiyuusyor3.pdf')),
    );
    const extracted = await extractPdfGeometry(raw);
    const schema = detectFormFieldsGeometry(extracted, {
      fileName: 'zyuukairiyuusyor3.pdf',
      sha256: createHash('sha256').update(raw).digest('hex'),
    });

    expect(schema.pages).toHaveLength(2);
    expect(schema.fields.filter((f) => f.type === 'checkbox').length).toBeGreaterThanOrEqual(85);
    expect(schema.fields.filter((f) => f.rule === 'inline_date').length).toBeGreaterThanOrEqual(12);
    expect(schema.fields.filter((f) => f.pageIndex === 1 && f.rule === 'empty_table_cell').length).toBeGreaterThanOrEqual(9);
  });
});
