import {
  PDFDocument,
  PDFName,
  PDFString,
  PDFDict,
  PDFArray,
  PDFNumber,
  StandardFonts,
  TextAlignment,
  rgb,
} from 'pdf-lib';
import {
  type DetectedField,
  type FormDocumentSchema,
  toPdfBottomLeftRect,
} from './schema.ts';

export interface AcroFormWriteOptions {
  /** Use Adobe-Japan1 CID font (HeiseiKakuGo-W5) for lightweight Japanese input */
  useJapaneseCidFont?: boolean;
  /** Default font size (0 = auto-fit in PDF viewers) */
  defaultFontSize?: number;
  /** Light translucent highlight on fields so users can see input areas */
  highlightFields?: boolean;
}

/**
 * Registers a standard non-embedded Adobe-Japan1 Type0 CID font (HeiseiKakuGo-W5)
 * in the AcroForm Default Resources (/DR /Font) so Acrobat, Edge, and Chrome PDFium
 * allow Japanese text entry cleanly without bloating the PDF with a full CJK TTF.
 */
function registerJapaneseCidFormFont(pdfDoc: PDFDocument): string {
  const ctx = pdfDoc.context;
  const form = pdfDoc.getForm();
  const acroFormDict = form.acroForm.dict;

  const fontAlias = 'HeiseiKakuGo';

  const cidSystemInfo = ctx.obj({
    Registry: PDFString.of('Adobe'),
    Ordering: PDFString.of('Japan1'),
    Supplement: PDFNumber.of(2),
  });

  const fontDescriptor = ctx.obj({
    Type: PDFName.of('FontDescriptor'),
    FontName: PDFName.of('HeiseiKakuGo-W5'),
    Flags: PDFNumber.of(4),
    FontBBox: ctx.obj([-92, -250, 1010, 922]),
    ItalicAngle: PDFNumber.of(0),
    Ascent: PDFNumber.of(752),
    Descent: PDFNumber.of(-221),
    CapHeight: PDFNumber.of(737),
    StemV: PDFNumber.of(114),
  });

  const descendantFont = ctx.obj({
    Type: PDFName.of('Font'),
    Subtype: PDFName.of('CIDFontType0'),
    BaseFont: PDFName.of('HeiseiKakuGo-W5'),
    CIDSystemInfo: cidSystemInfo,
    FontDescriptor: ctx.register(fontDescriptor),
    DW: PDFNumber.of(1000),
    // Half-width metrics for ASCII (CID 1..95) & half-width Katakana (CID 231..389)
    // Prevents PDFium (Chrome/Edge) from horizontally stretching ASCII digits to 1000em
    W: ctx.obj([
      PDFNumber.of(1),
      PDFNumber.of(95),
      PDFNumber.of(500),
      PDFNumber.of(231),
      PDFNumber.of(389),
      PDFNumber.of(500),
      PDFNumber.of(631),
      PDFNumber.of(631),
      PDFNumber.of(500),
    ]),
  });

  const type0Font = ctx.obj({
    Type: PDFName.of('Font'),
    Subtype: PDFName.of('Type0'),
    BaseFont: PDFName.of('HeiseiKakuGo-W5-UniJIS-UTF16-H'),
    Encoding: PDFName.of('UniJIS-UTF16-H'),
    DescendantFonts: ctx.obj([ctx.register(descendantFont)]),
  });

  const type0FontRef = ctx.register(type0Font);

  // Also ensure standard Helvetica (/Helv) is registered for numeric-only fields (comb/date/tel)
  const helvFont = ctx.obj({
    Type: PDFName.of('Font'),
    Subtype: PDFName.of('Type1'),
    BaseFont: PDFName.of('Helvetica'),
    Encoding: PDFName.of('WinAnsiEncoding'),
  });
  const helvFontRef = ctx.register(helvFont);

  let dr = acroFormDict.lookupMaybe(PDFName.of('DR'), PDFDict);
  if (!dr) {
    dr = ctx.obj({});
    acroFormDict.set(PDFName.of('DR'), dr);
  }

  let fontDict = dr.lookupMaybe(PDFName.of('Font'), PDFDict);
  if (!fontDict) {
    fontDict = ctx.obj({});
    dr.set(PDFName.of('Font'), fontDict);
  }

  fontDict.set(PDFName.of(fontAlias), type0FontRef);
  fontDict.set(PDFName.of('Helv'), helvFontRef);
  // IMPORTANT: Do NOT set /NeedAppearances true!
  // Setting /NeedAppearances true causes PDFium (Chrome/Edge) and Acrobat to ignore
  // our custom vector oval (○) and transparent checkmark (✓) /AP streams on buttons
  // and fall back to ZapfDingbats checkmark (4). Empty text fields still generate
  // appearances dynamically from /DA + /DR /Font when the user types into them.
  acroFormDict.delete(PDFName.of('NeedAppearances'));
  acroFormDict.set(PDFName.of('DA'), PDFString.of(`/${fontAlias} 0 Tf 0 g`));

  return fontAlias;
}

function setWidgetDefaultAppearance(
  field: { acroField: { dict: PDFDict; getWidgets: () => Array<{ dict: PDFDict }> } },
  fontAlias: string,
  fontSize: number,
) {
  const da = PDFString.of(`/${fontAlias} ${fontSize} Tf 0 g`);
  field.acroField.dict.set(PDFName.of('DA'), da);
  for (const widget of field.acroField.getWidgets()) {
    widget.dict.set(PDFName.of('DA'), da);
  }
}

/**
 * Replaces a checkbox widget's appearance streams (/AP /N) with transparent
 * vector streams (no opaque white fill, no box border) so underlying PDF glyphs
 * (such as printed □ or Japanese choice text like 男・女 / 1割・2割・3割) stay visible.
 */
function applyTransparentButtonAppearance(
  pdfDoc: PDFDocument,
  field: { acroField: { dict: PDFDict; getWidgets: () => Array<{ dict: PDFDict }> } },
  width: number,
  height: number,
  style: 'checkmark' | 'circle',
) {
  const ctx = pdfDoc.context;
  const w = Math.max(1, width);
  const h = Math.max(1, height);

  const makeStream = (ops: string) => {
    const stream = ctx.flateStream(ops, {
      Type: PDFName.of('XObject'),
      Subtype: PDFName.of('Form'),
      FormType: PDFNumber.of(1),
      Matrix: ctx.obj([1, 0, 0, 1, 0, 0]),
      BBox: ctx.obj([0, 0, w, h]),
      Resources: ctx.obj({}),
    });
    return ctx.register(stream);
  };

  // Transparent Off state (draws nothing)
  const offRef = makeStream('');

  let yesOps: string;
  if (style === 'checkmark') {
    const lw = Math.max(1.1, Math.min(2.0, Math.min(w, h) * 0.14));
    const x1 = (w * 0.16).toFixed(2);
    const y1 = (h * 0.48).toFixed(2);
    const x2 = (w * 0.42).toFixed(2);
    const y2 = (h * 0.20).toFixed(2);
    const x3 = (w * 0.86).toFixed(2);
    const y3 = (h * 0.82).toFixed(2);
    yesOps = `q 0 0 0 RG ${lw.toFixed(2)} w 1 J 1 j ${x1} ${y1} m ${x2} ${y2} l ${x3} ${y3} l S Q`;
  } else {
    // Smooth 4-segment cubic Bezier oval (○) around the Japanese choice text
    const pad = 0.9;
    const cx = w / 2;
    const cy = h / 2;
    const rx = Math.max(2, w / 2 - pad);
    const ry = Math.max(2, h / 2 - pad);
    const k = 0.55228475;
    const kx = rx * k;
    const ky = ry * k;
    const f = (n: number) => n.toFixed(2);
    yesOps = [
      'q 0 0 0 RG 1.35 w',
      `${f(cx + rx)} ${f(cy)} m`,
      `${f(cx + rx)} ${f(cy + ky)} ${f(cx + kx)} ${f(cy + ry)} ${f(cx)} ${f(cy + ry)} c`,
      `${f(cx - kx)} ${f(cy + ry)} ${f(cx - rx)} ${f(cy + ky)} ${f(cx - rx)} ${f(cy)} c`,
      `${f(cx - rx)} ${f(cy - ky)} ${f(cx - kx)} ${f(cy - ry)} ${f(cx)} ${f(cy - ry)} c`,
      `${f(cx + kx)} ${f(cy - ry)} ${f(cx + rx)} ${f(cy - ky)} ${f(cx + rx)} ${f(cy)} c`,
      'S Q',
    ].join(' ');
  }

  const yesRef = makeStream(yesOps);

  const normalDict = ctx.obj({
    Off: offRef,
    Yes: yesRef,
  });
  const apDict = ctx.obj({
    N: normalDict,
  });

  field.acroField.dict.set(PDFName.of('V'), PDFName.of('Off'));
  field.acroField.dict.delete(PDFName.of('DA'));
  for (const widget of field.acroField.getWidgets()) {
    widget.dict.set(PDFName.of('AP'), apDict);
    widget.dict.set(PDFName.of('AS'), PDFName.of('Off'));
    widget.dict.delete(PDFName.of('DA'));
    // Remove opaque background (/BG), border (/BC), and ZapfDingbats caption (/CA)
    const mk = widget.dict.lookupMaybe(PDFName.of('MK'), PDFDict);
    if (mk) {
      mk.delete(PDFName.of('BG'));
      mk.delete(PDFName.of('BC'));
      mk.delete(PDFName.of('CA'));
    }
    widget.dict.set(PDFName.of('Border'), ctx.obj([0, 0, 0]));
  }
}

export async function applyFieldsToPdf(
  pdfBytes: Uint8Array,
  schema: FormDocumentSchema,
  options: AcroFormWriteOptions = {},
): Promise<Uint8Array> {
  const {
    useJapaneseCidFont = true,
    defaultFontSize = 0,
    highlightFields = false,
  } = options;

  const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const form = pdfDoc.getForm();
  const pages = pdfDoc.getPages();

  const jpFontAlias = useJapaneseCidFont
    ? registerJapaneseCidFormFont(pdfDoc)
    : 'Helv';

  const NUMERIC_RULES = new Set([
    'comb_grid_run',
    'inline_date',
    'inline_phone',
    'right_unit_cell',
  ]);

  const bgColor = highlightFields ? rgb(0.92, 0.96, 1.0) : undefined;
  const borderColor = highlightFields ? rgb(0.45, 0.65, 0.9) : undefined;
  const borderWidth = highlightFields ? 0.5 : 0;

  const stripWidgetBackgroundAndBorder = (
    field: { acroField: { getWidgets: () => Array<{ dict: PDFDict }> } },
  ) => {
    for (const widget of field.acroField.getWidgets()) {
      const mk = widget.dict.lookupMaybe(PDFName.of('MK'), PDFDict);
      if (mk) {
        mk.delete(PDFName.of('BG'));
        mk.delete(PDFName.of('BC'));
      }
      widget.dict.set(PDFName.of('Border'), pdfDoc.context.obj([0, 0, 0]));
    }
  };

  const usedNames = new Set<string>();
  const uniqueName = (base: string) => {
    let name = base.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (!name) name = 'field';
    if (!usedNames.has(name)) {
      usedNames.add(name);
      return name;
    }
    let idx = 2;
    while (usedNames.has(`${name}_${idx}`)) idx++;
    const finalName = `${name}_${idx}`;
    usedNames.add(finalName);
    return finalName;
  };

  for (const f of schema.fields) {
    const page = pages[f.pageIndex];
    if (!page) continue;
    const { height: pageHeight } = page.getSize();

    if (f.type === 'text' || f.type === 'comb' || f.type === 'signature') {
      const box = toPdfBottomLeftRect(f.rect, pageHeight);
      const tf = form.createTextField(uniqueName(f.id));
      if (f.multiline) tf.enableMultiline();
      if (f.type === 'comb' && f.combCount && f.combCount > 0) {
        tf.setMaxLength(f.combCount);
        tf.enableCombing();
      } else if (f.maxLength && f.maxLength > 0) {
        tf.setMaxLength(f.maxLength);
      }
      if (f.align === 'center') tf.setAlignment(TextAlignment.Center);
      else if (f.align === 'right') tf.setAlignment(TextAlignment.Right);

      const isComb = f.type === 'comb';
      tf.addToPage(page, {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        borderWidth: isComb ? 0 : borderWidth,
        borderColor: isComb ? undefined : borderColor,
        backgroundColor: isComb ? undefined : bgColor,
      });

      // Keep comb & transparent fields completely free of opaque /BG or /BC
      // so underlying printed grid lines stay crisp and printing has no blue boxes
      if (isComb || !highlightFields) {
        stripWidgetBackgroundAndBorder(tf);
      }

      const useNumericFont =
        isComb || (f.rule !== undefined && NUMERIC_RULES.has(f.rule));
      const fieldFont = useNumericFont ? 'Helv' : jpFontAlias;
      const fs = f.fontSize ?? defaultFontSize;
      setWidgetDefaultAppearance(tf, fieldFont, fs);
    } else if (f.type === 'checkbox') {
      const box = toPdfBottomLeftRect(f.rect, pageHeight);
      const cb = form.createCheckBox(uniqueName(f.id));
      cb.addToPage(page, {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        borderWidth: 0,
      });
      applyTransparentButtonAppearance(pdfDoc, cb, box.width, box.height, 'checkmark');
    } else if (f.type === 'circle_choice') {
      // Transparent vector-oval (○) toggle placed right over each Japanese choice word
      const opts = f.options && f.options.length > 0 ? f.options : [{ label: f.label ?? 'opt', rect: f.rect }];
      for (let i = 0; i < opts.length; i++) {
        const opt = opts[i];
        const box = toPdfBottomLeftRect(opt.rect, pageHeight);
        const cb = form.createCheckBox(uniqueName(`${f.id}_opt${i + 1}`));
        cb.addToPage(page, {
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
          borderWidth: 0,
        });
        applyTransparentButtonAppearance(pdfDoc, cb, box.width, box.height, 'circle');
      }
    }
  }

  // Ensure /NeedAppearances is omitted so viewers strictly honor our custom ○ / ✓ /AP streams
  form.acroForm.dict.delete(PDFName.of('NeedAppearances'));

  // Verify /Fields array exists
  const fieldsArr = form.acroForm.dict.lookupMaybe(PDFName.of('Fields'), PDFArray);
  if (!fieldsArr) {
    form.acroForm.dict.set(PDFName.of('Fields'), pdfDoc.context.obj([]));
  }

  return pdfDoc.save({ updateFieldAppearances: false });
}

/**
 * Draws colored debug bounding boxes and field IDs onto a copy of the PDF
 * for zero-dependency visual verification.
 */
export async function renderDebugOverlayPdf(
  pdfBytes: Uint8Array,
  schema: FormDocumentSchema,
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const pages = pdfDoc.getPages();

  const colorFor = (type: DetectedField['type']) => {
    switch (type) {
      case 'text':
        return rgb(0.1, 0.45, 0.9); // Blue
      case 'comb':
        return rgb(0.55, 0.15, 0.85); // Purple
      case 'checkbox':
        return rgb(0.1, 0.65, 0.25); // Green
      case 'circle_choice':
        return rgb(0.9, 0.4, 0.05); // Orange
      case 'signature':
        return rgb(0.85, 0.15, 0.2); // Red
    }
  };

  for (const f of schema.fields) {
    const page = pages[f.pageIndex];
    if (!page) continue;
    const { height: pageHeight } = page.getSize();
    const color = colorFor(f.type);

    if (f.type === 'circle_choice' && f.options && f.options.length > 0) {
      for (const opt of f.options) {
        const box = toPdfBottomLeftRect(opt.rect, pageHeight);
        page.drawRectangle({
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
          borderColor: color,
          borderWidth: 1.0,
          color,
          opacity: 0.12,
          borderOpacity: 0.9,
        });
      }
      const outer = toPdfBottomLeftRect(f.rect, pageHeight);
      page.drawText(f.id, {
        x: outer.x,
        y: outer.y + outer.height + 1.5,
        size: 6,
        font,
        color,
      });
    } else {
      const box = toPdfBottomLeftRect(f.rect, pageHeight);
      page.drawRectangle({
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        borderColor: color,
        borderWidth: 1.0,
        color,
        opacity: 0.14,
        borderOpacity: 0.9,
      });
      page.drawText(`${f.id}${f.combCount ? `[${f.combCount}]` : ''}`, {
        x: box.x + 1,
        y: box.y + box.height - 6.5,
        size: 5.5,
        font,
        color,
      });
    }
  }

  return pdfDoc.save();
}
