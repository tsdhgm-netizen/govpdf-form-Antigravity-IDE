import type {
  ExtractedPage,
  ExtractedPdfDocument,
  ExtractedSegment,
  ExtractedTextItem,
} from './pdf-extract.ts';
import type {
  CircleOption,
  DetectedField,
  FormDocumentSchema,
  PageMeta,
  Rect,
} from './schema.ts';

export interface GeometryDetectorOptions {
  /** Include municipal/office-use pages such as 【市使用欄】 (default: false) */
  includeOfficePages?: boolean;
}

interface GridCell {
  id: number;
  rect: Rect;
  texts: ExtractedTextItem[];
  nonSpaceTexts: ExtractedTextItem[];
  joinedText: string;
  slashed: boolean;
  excluded: boolean;
  excludeReason?: string;
  consumed: boolean;
}

interface TextLine {
  y: number;
  height: number;
  items: ExtractedTextItem[];
  cellId: number | null;
}

const OFFICE_PAGE_PATTERN =
  /【?(市|区|町|村|県|府|都|庁|事務局|役所|行政|保険者|公印)?使用欄】?|※?(市|区|町|村|庁|事務局)記入欄/;

const OFFICE_SECTION_CUTOFF_PATTERN =
  /(市|区|町|村|県|府|都|庁|事務局|保険者)?(記入|使用)欄[（(]?(以下|から下).*(記入不要|不要)/;

const OFFICE_CELL_KEYWORDS = [
  '受付印',
  '受付番号',
  '整理番号',
  '決裁',
  '起案',
  '処理欄',
  '確認印',
  '収受印',
  '市使用欄',
  '市記入欄',
  '事務局記入欄',
  '記入不要',
];

// Includes U+56D7 (囗, Kunigamae radical) frequently used as a checkbox in older Japanese Excel/Word forms
const CHECKBOX_CHARS = /[□☐❏❐❑❒囗▢◻⬜]/g;

const UNIT_ONLY_PATTERN = /^(円|万円|千円|人|名|件|回|日|月|年|歳|%|％|㎡|m2|m|cm|mm|kg|割)$/;

const AMOUNT_PLACE_CHARS = /^[億万千百十円]$/;

const SUB_LABEL_PATTERN =
  /^(氏名等?|ふりがな|フリガナ|住所|所在地|電話番号|連絡先|TEL|FAX|名称|事業所名|担当者名?|続柄|関係)$/;

const BORDERLESS_LINE_LABEL_PATTERN =
  /(住所|所在地|氏名等?|電話番号|連絡先|フリガナ|ふりがな|名称|事業所名)$/;

const KNOWN_TWO_OPTION_PAIRS: Array<[string, string]> = [
  ['男', '女'],
  ['有', '無'],
  ['無', '有'],
  ['はい', 'いいえ'],
  ['可', '否'],
  ['承認', '却下'],
  ['要支援', '要介護'],
  ['あり', 'なし'],
  ['なし', 'あり'],
  ['新規', '更新'],
  ['変更', '廃止'],
];

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clampRect(r: Rect, pageW: number, pageH: number): Rect {
  const x = Math.max(0, Math.min(pageW - 1, r.x));
  const y = Math.max(0, Math.min(pageH - 1, r.y));
  const x2 = Math.max(x + 1, Math.min(pageW, r.x + r.width));
  const y2 = Math.max(y + 1, Math.min(pageH, r.y + r.height));
  return {
    x: round2(x),
    y: round2(y),
    width: round2(x2 - x),
    height: round2(y2 - y),
  };
}

function rectIntersectionArea(a: Rect, b: Rect): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return 0;
  return (x2 - x1) * (y2 - y1);
}

function rectContainsCenter(outer: Rect, inner: Rect, pad = 1.5): boolean {
  const cx = inner.x + inner.width / 2;
  const cy = inner.y + inner.height / 2;
  return (
    cx >= outer.x - pad &&
    cx <= outer.x + outer.width + pad &&
    cy >= outer.y - pad &&
    cy <= outer.y + outer.height + pad
  );
}

/**
 * Estimate character advance weight (full-width CJK = 1.0, half-width ASCII = 0.5)
 * to accurately locate substrings or glyphs inside a multi-character PDF text item.
 */
function charWeight(ch: string): number {
  const code = ch.charCodeAt(0);
  if (code <= 0x007f || (code >= 0xff61 && code <= 0xff9f)) return 0.5;
  // Japanese proportional fonts (MS P Gothic / Yu Gothic) render brackets/dots at ~0.5em
  if ('（）「」『』【】〔〕・、。'.includes(ch)) return 0.5;
  return 1.0;
}

function substringRect(item: ExtractedTextItem, startIdx: number, endIdx: number): Rect {
  const str = item.str;
  let totalW = 0;
  let prefixW = 0;
  let subW = 0;
  for (let i = 0; i < str.length; i++) {
    const w = charWeight(str[i]);
    totalW += w;
    if (i < startIdx) prefixW += w;
    else if (i < endIdx) subW += w;
  }
  const ratioStart = totalW > 0 ? prefixW / totalW : 0;
  const ratioLen = totalW > 0 ? subW / totalW : 1;
  return {
    x: round2(item.x + item.width * ratioStart),
    y: round2(item.y),
    width: round2(Math.max(4, item.width * ratioLen)),
    height: round2(item.height),
  };
}

/** Merge colinear touching/overlapping horizontal or vertical segments */
function mergeSegments(segments: ExtractedSegment[], tol = 2.2) {
  const horizRaw = segments
    .filter((s) => s.orientation === 'h')
    .sort((a, b) => a.y1 - b.y1 || a.x1 - b.x1);
  const vertRaw = segments
    .filter((s) => s.orientation === 'v')
    .sort((a, b) => a.x1 - b.x1 || a.y1 - b.y1);
  const diags = segments.filter((s) => s.orientation === 'diag');

  // Cluster horizontal segments by y
  const hLines: Array<{ y: number; x1: number; x2: number; dashed: boolean }> = [];
  for (const s of horizRaw) {
    let merged = false;
    for (const h of hLines) {
      if (Math.abs(h.y - s.y1) <= tol && s.x1 <= h.x2 + tol && s.x2 >= h.x1 - tol) {
        h.x1 = Math.min(h.x1, s.x1);
        h.x2 = Math.max(h.x2, s.x2);
        h.dashed = h.dashed && s.dashed;
        merged = true;
        break;
      }
    }
    if (!merged) {
      hLines.push({ y: s.y1, x1: s.x1, x2: s.x2, dashed: s.dashed });
    }
  }

  // Second pass to merge chains that joined
  hLines.sort((a, b) => a.y - b.y || a.x1 - b.x1);
  const mergedH: typeof hLines = [];
  for (const h of hLines) {
    const prev = mergedH.find(
      (p) => Math.abs(p.y - h.y) <= tol && h.x1 <= p.x2 + tol && h.x2 >= p.x1 - tol,
    );
    if (prev) {
      prev.x1 = Math.min(prev.x1, h.x1);
      prev.x2 = Math.max(prev.x2, h.x2);
      prev.dashed = prev.dashed && h.dashed;
    } else {
      mergedH.push({ ...h });
    }
  }

  const vLines: Array<{ x: number; y1: number; y2: number; dashed: boolean }> = [];
  for (const s of vertRaw) {
    let merged = false;
    for (const v of vLines) {
      if (Math.abs(v.x - s.x1) <= tol && s.y1 <= v.y2 + tol && s.y2 >= v.y1 - tol) {
        v.y1 = Math.min(v.y1, s.y1);
        v.y2 = Math.max(v.y2, s.y2);
        v.dashed = v.dashed && s.dashed;
        merged = true;
        break;
      }
    }
    if (!merged) {
      vLines.push({ x: s.x1, y1: s.y1, y2: s.y2, dashed: s.dashed });
    }
  }

  vLines.sort((a, b) => a.x - b.x || a.y1 - b.y1);
  const mergedV: typeof vLines = [];
  for (const v of vLines) {
    const prev = mergedV.find(
      (p) => Math.abs(p.x - v.x) <= tol && v.y1 <= p.y2 + tol && v.y2 >= p.y1 - tol,
    );
    if (prev) {
      prev.y1 = Math.min(prev.y1, v.y1);
      prev.y2 = Math.max(prev.y2, v.y2);
      prev.dashed = prev.dashed && v.dashed;
    } else {
      mergedV.push({ ...v });
    }
  }

  return { hLines: mergedH, vLines: mergedV, diags };
}

function clusterValues(vals: number[], tol = 2.5): number[] {
  const sorted = [...vals].sort((a, b) => a - b);
  const clusters: number[][] = [];
  for (const v of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && Math.abs(last[last.length - 1] - v) <= tol) {
      last.push(v);
    } else {
      clusters.push([v]);
    }
  }
  return clusters.map((c) => round2(c.reduce((a, b) => a + b, 0) / c.length));
}

/**
 * Extracts minimal closed rectangular cells formed by horizontal and vertical segments.
 */
function extractClosedCells(
  hLines: Array<{ y: number; x1: number; x2: number }>,
  vLines: Array<{ x: number; y1: number; y2: number }>,
  diags: ExtractedSegment[],
  shadedRects: Rect[],
  texts: ExtractedTextItem[],
): { cells: GridCell[]; usedHIndices: Set<number> } {
  const tol = 3.0;
  const xs = clusterValues(vLines.map((v) => v.x), 2.5);
  const ys = clusterValues(hLines.map((h) => h.y), 2.5);

  const hasH = (y: number, x1: number, x2: number): number => {
    for (let i = 0; i < hLines.length; i++) {
      const h = hLines[i];
      if (Math.abs(h.y - y) <= tol && h.x1 <= x1 + tol && h.x2 >= x2 - tol) {
        return i;
      }
    }
    return -1;
  };

  const hasV = (x: number, y1: number, y2: number): boolean => {
    return vLines.some(
      (v) => Math.abs(v.x - x) <= tol && v.y1 <= y1 + tol && v.y2 >= y2 - tol,
    );
  };

  const cells: GridCell[] = [];
  const usedHIndices = new Set<number>();

  // For every candidate top-left grid corner (xs[ix], ys[iy]), find the smallest
  // closing right edge and bottom edge to obtain minimal atomic cells.
  for (let iy = 0; iy < ys.length - 1; iy++) {
    const yTop = ys[iy];
    for (let ix = 0; ix < xs.length - 1; ix++) {
      const xLeft = xs[ix];

      // Find nearest vertical right wall connected by a top horizontal segment
      let foundCell: { x2: number; y2: number; topIdx: number; botIdx: number } | null = null;

      for (let jx = ix + 1; jx < xs.length; jx++) {
        const xRight = xs[jx];
        const topIdx = hasH(yTop, xLeft, xRight);
        if (topIdx < 0) break; // No continuous top edge further right

        // Find nearest bottom edge that completes a closed rectangle
        for (let jy = iy + 1; jy < ys.length; jy++) {
          const yBot = ys[jy];
          if (!hasV(xLeft, yTop, yBot)) break;
          if (!hasV(xRight, yTop, yBot)) continue;
          const botIdx = hasH(yBot, xLeft, xRight);
          if (botIdx >= 0) {
            foundCell = { x2: xRight, y2: yBot, topIdx, botIdx };
            break;
          }
        }
        if (foundCell) break;
      }

      if (!foundCell) continue;

      const w = foundCell.x2 - xLeft;
      const h = foundCell.y2 - yTop;
      if (w < 8 || h < 8) continue;

      const rect: Rect = {
        x: round2(xLeft),
        y: round2(yTop),
        width: round2(w),
        height: round2(h),
      };

      // Skip if this cell strictly contains an already-found smaller cell
      // (handled below as a clean post-filter so order never matters)
      usedHIndices.add(foundCell.topIdx);
      usedHIndices.add(foundCell.botIdx);

      cells.push({
        id: cells.length,
        rect,
        texts: [],
        nonSpaceTexts: [],
        joinedText: '',
        slashed: false,
        excluded: false,
        consumed: false,
      });
    }
  }

  // Keep only truly atomic cells (filter out any cell that strictly encloses another cell)
  const atomicCells = cells.filter((c, i) => {
    for (let j = 0; j < cells.length; j++) {
      if (i === j) continue;
      const o = cells[j];
      const oInsideC =
        o.rect.x >= c.rect.x - 1.5 &&
        o.rect.y >= c.rect.y - 1.5 &&
        o.rect.x + o.rect.width <= c.rect.x + c.rect.width + 1.5 &&
        o.rect.y + o.rect.height <= c.rect.y + c.rect.height + 1.5;
      const oStrictlySmaller =
        o.rect.width * o.rect.height < c.rect.width * c.rect.height * 0.95;
      if (oInsideC && oStrictlySmaller) return false;
    }
    return true;
  });

  // Re-index and populate texts & slash detection
  atomicCells.forEach((cell, idx) => {
    cell.id = idx;
    cell.texts = texts
      .filter((t) => rectContainsCenter(cell.rect, t, 1.0))
      .sort((a, b) => (Math.abs(a.y - b.y) <= 4 ? a.x - b.x : a.y - b.y));
    cell.nonSpaceTexts = cell.texts.filter((t) => t.str.trim().length > 0);
    cell.joinedText = cell.nonSpaceTexts
      .map((t) => t.str.trim())
      .join('')
      .replace(/\s+/g, '');

    // Check for diagonal slash crossing this cell
    for (const d of diags) {
      const minX = Math.min(d.x1, d.x2);
      const maxX = Math.max(d.x1, d.x2);
      const minY = Math.min(d.y1, d.y2);
      const maxY = Math.max(d.y1, d.y2);
      const overlapW = Math.min(maxX, cell.rect.x + cell.rect.width) - Math.max(minX, cell.rect.x);
      const overlapH = Math.min(maxY, cell.rect.y + cell.rect.height) - Math.max(minY, cell.rect.y);
      if (overlapW >= cell.rect.width * 0.6 && overlapH >= cell.rect.height * 0.6) {
        cell.slashed = true;
        break;
      }
    }
  });

  // Mark shaded (grayed-out / non-fillable) cells and office-use / stamp boxes
  for (const cell of atomicCells) {
    const cellArea = cell.rect.width * cell.rect.height;
    if (cellArea > 0) {
      const shadedArea = shadedRects.reduce(
        (acc, sr) => Math.max(acc, rectIntersectionArea(cell.rect, sr)),
        0,
      );
      if (shadedArea / cellArea >= 0.55 && cell.nonSpaceTexts.length === 0) {
        cell.excluded = true;
        cell.excludeReason = 'shaded_cell';
        continue;
      }
    }
    if (OFFICE_CELL_KEYWORDS.some((kw) => cell.joinedText.includes(kw))) {
      cell.excluded = true;
      cell.excludeReason = `office_keyword:${cell.joinedText}`;
    }
  }
  // If a narrow cell directly below an excluded header cell (same x/width) is empty, exclude it too (e.g. 受付番号 value box)
  for (const cell of atomicCells) {
    if (cell.excluded || cell.nonSpaceTexts.length > 0) continue;
    const aboveOffice = atomicCells.find(
      (o) =>
        o.excluded &&
        Math.abs(o.rect.x - cell.rect.x) <= 3 &&
        Math.abs(o.rect.width - cell.rect.width) <= 3 &&
        Math.abs(o.rect.y + o.rect.height - cell.rect.y) <= 3,
    );
    if (aboveOffice) {
      cell.excluded = true;
      cell.excludeReason = `below_office:${aboveOffice.joinedText}`;
    }
  }

  return { cells: atomicCells, usedHIndices };
}

function buildTextLines(texts: ExtractedTextItem[], cells: GridCell[]): TextLine[] {
  const findCellId = (t: ExtractedTextItem): number | null => {
    const c = cells.find((cell) => rectContainsCenter(cell.rect, t, 1.0));
    return c ? c.id : null;
  };

  // Group items by (cellId, y-baseline)
  const lines: TextLine[] = [];
  const sorted = [...texts].sort((a, b) => a.y - b.y || a.x - b.x);

  for (const item of sorted) {
    const cellId = findCellId(item);
    let target = lines.find(
      (l) => l.cellId === cellId && Math.abs(l.y - item.y) <= Math.max(4, item.height * 0.45),
    );
    if (!target) {
      target = { y: item.y, height: item.height, items: [], cellId };
      lines.push(target);
    }
    target.items.push(item);
    target.height = Math.max(target.height, item.height);
  }

  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
  }

  return lines;
}

/**
 * Rule 4: Detect Japanese middle-dot circle choices (e.g. 男・女, 明・大・昭, 1割・2割・3割,
 * or parenthetical lists like 本人との関係（本人・施工請負業者・ケアマネージャー・家族・その他）).
 */
function detectCircleChoicesOnLine(
  line: TextLine,
  cell: GridCell | null,
  pageIndex: number,
  nextId: (prefix: string) => string,
): DetectedField[] {
  const results: DetectedField[] = [];
  const items = line.items;
  if (items.length === 0) return results;

  // Case A: Single text item containing parenthetical middle-dot choices: e.g. （A・B・C）
  for (const item of items) {
    const parenRegex = /[（(]([^）)]+・[^）)]+)[）)]/g;
    let m: RegExpExecArray | null;
    while ((m = parenRegex.exec(item.str)) !== null) {
      const inner = m[1];
      const parts = inner.split(/[・･]/);
      if (parts.length < 2) continue;
      // Avoid headers/explanations: require >=3 parts or known 2-option pair
      const trimmedParts = parts.map((p) => p.trim());
      if (trimmedParts.some((p) => p.length === 0 || p.length > 14)) continue;
      if (
        trimmedParts.length === 2 &&
        !KNOWN_TWO_OPTION_PAIRS.some(([a, b]) => trimmedParts[0] === a && trimmedParts[1] === b)
      ) {
        continue;
      }

      const innerStart = m.index + 1;
      let cursor = innerStart;
      const options: CircleOption[] = [];
      for (const rawPart of parts) {
        const leadingSpaces = rawPart.length - rawPart.trimStart().length;
        const trimmed = rawPart.trim();
        const sIdx = cursor + leadingSpaces;
        const eIdx = sIdx + trimmed.length;
        const r = substringRect(item, sIdx, eIdx);
        options.push({
          label: trimmed,
          rect: {
            x: round2(r.x - 1.5),
            y: round2(r.y - 1.5),
            width: round2(r.width + 3),
            height: round2(r.height + 3),
          },
        });
        cursor += rawPart.length + 1; // +1 for '・'
      }

      const minX = Math.min(...options.map((o) => o.rect.x));
      const minY = Math.min(...options.map((o) => o.rect.y));
      const maxX = Math.max(...options.map((o) => o.rect.x + o.rect.width));
      const maxY = Math.max(...options.map((o) => o.rect.y + o.rect.height));

      results.push({
        id: nextId('circle'),
        pageIndex,
        type: 'circle_choice',
        rect: {
          x: round2(minX),
          y: round2(minY),
          width: round2(maxX - minX),
          height: round2(maxY - minY),
        },
        label: trimmedParts.join('・'),
        source: 'geometry',
        confidence: 0.92,
        rule: 'circle_choice_parenthetical',
        options,
      });
    }
  }

  // Case B: Sequence of tokens across items separated by middle dots (e.g. 明 ・大 ・昭, 男 ・ 女, １割 ・ ２割 ・ ３割)
  const nonEmpty = items.filter((t) => t.str.trim().length > 0);
  const fullJoined = nonEmpty.map((t) => t.str.trim()).join(' ');
  if (/[・･]/.test(fullJoined) && results.length === 0) {
    // Tokenize each non-empty item splitting on '・' while preserving exact character bounds
    const tokens: Array<{ text: string; isDot: boolean; rect: Rect }> = [];
    for (const item of nonEmpty) {
      let cur = 0;
      const str = item.str;
      while (cur < str.length) {
        if (str[cur] === '・' || str[cur] === '･') {
          tokens.push({ text: '・', isDot: true, rect: substringRect(item, cur, cur + 1) });
          cur++;
        } else {
          let nextDot = cur;
          while (nextDot < str.length && str[nextDot] !== '・' && str[nextDot] !== '･') {
            nextDot++;
          }
          const raw = str.slice(cur, nextDot);
          const trimmed = raw.trim().replace(/^[）)」』】]+|[（(「『【]+$/g, '');
          if (trimmed.length > 0 && !/^[（）()「」『』【】、。,:：]+$/.test(trimmed)) {
            const lead = raw.indexOf(trimmed);
            tokens.push({
              text: trimmed,
              isDot: false,
              rect: substringRect(item, cur + lead, cur + lead + trimmed.length),
            });
          }
          cur = nextDot;
        }
      }
    }

    // Merge adjacent non-dot tokens separated by a tiny gap (e.g. "1" + "割" -> "1割")
    const mergedTokens: typeof tokens = [];
    for (const tok of tokens) {
      const prev = mergedTokens[mergedTokens.length - 1];
      if (
        prev &&
        !prev.isDot &&
        !tok.isDot &&
        tok.rect.x - (prev.rect.x + prev.rect.width) <= 6 &&
        prev.text.length + tok.text.length <= 10
      ) {
        const x1 = Math.min(prev.rect.x, tok.rect.x);
        const y1 = Math.min(prev.rect.y, tok.rect.y);
        const x2 = Math.max(prev.rect.x + prev.rect.width, tok.rect.x + tok.rect.width);
        const y2 = Math.max(prev.rect.y + prev.rect.height, tok.rect.y + tok.rect.height);
        prev.text = `${prev.text}${tok.text}`;
        prev.rect = { x: round2(x1), y: round2(y1), width: round2(x2 - x1), height: round2(y2 - y1) };
      } else {
        mergedTokens.push({ ...tok, rect: { ...tok.rect } });
      }
    }

    // Find runs of [word, dot, word, (dot, word)*]
    let i = 0;
    while (i < mergedTokens.length) {
      if (
        !mergedTokens[i].isDot &&
        i + 2 < mergedTokens.length &&
        mergedTokens[i + 1].isDot &&
        !mergedTokens[i + 2].isDot
      ) {
        const opts: CircleOption[] = [{ label: mergedTokens[i].text, rect: mergedTokens[i].rect }];
        let j = i + 1;
        while (j + 1 < mergedTokens.length && mergedTokens[j].isDot && !mergedTokens[j + 1].isDot) {
          // Ensure spatial continuity (not spanning across unrelated columns)
          const prevRect = opts[opts.length - 1].rect;
          const nextRect = mergedTokens[j + 1].rect;
          if (nextRect.x - (prevRect.x + prevRect.width) > 90) break;
          opts.push({ label: mergedTokens[j + 1].text, rect: nextRect });
          j += 2;
        }

        const isKnownPair =
          opts.length === 2 &&
          KNOWN_TWO_OPTION_PAIRS.some(([a, b]) => opts[0].label === a && opts[1].label === b);
        const isShortDigitPair =
          opts.length === 2 &&
          opts.every((o) => /^[0-9０-９]{1,2}$/.test(o.label));
        const hasWideDotSpacing =
          opts.length === 2 &&
          mergedTokens[i + 1].rect.x - (opts[0].rect.x + opts[0].rect.width) >= 6;
        const looksLikeHeader =
          opts.length === 2 && opts.some((o) => /[等・内容箇所数量]/.test(o.label) && o.label.length >= 3);

        if ((opts.length >= 3 || isKnownPair || isShortDigitPair || hasWideDotSpacing) && !looksLikeHeader) {
          const padded = opts.map((o) => ({
            label: o.label,
            rect: {
              x: round2(o.rect.x - 2),
              y: round2(o.rect.y - 2),
              width: round2(o.rect.width + 4),
              height: round2(o.rect.height + 4),
            },
          }));
          const minX = Math.min(...padded.map((o) => o.rect.x));
          const minY = Math.min(...padded.map((o) => o.rect.y));
          const maxX = Math.max(...padded.map((o) => o.rect.x + o.rect.width));
          const maxY = Math.max(...padded.map((o) => o.rect.y + o.rect.height));

          results.push({
            id: nextId('circle'),
            pageIndex,
            type: 'circle_choice',
            rect: {
              x: round2(minX),
              y: round2(minY),
              width: round2(maxX - minX),
              height: round2(maxY - minY),
            },
            label: padded.map((o) => o.label).join('・'),
            source: 'geometry',
            confidence: 0.9,
            rule: 'circle_choice_tokens',
            options: padded,
          });
          if (cell && cell.nonSpaceTexts.length <= opts.length * 2 + 2) {
            // If this cell only holds circle choices (e.g. 性別, 負担割合), mark cell consumed
            const hasDate = cell.joinedText.includes('年') && cell.joinedText.includes('月');
            if (!hasDate) cell.consumed = true;
          }
          i = j;
          continue;
        }
      }
      i++;
    }
  }

  return results;
}

/**
 * Rule 5: Detect inline blanks on a text line:
 * - Japanese date gaps: (令和 / 明・大・昭) [gap] 年 [gap] 月 [gap] 日
 * - Phone number gaps: -( [gap] )- [gap]
 * - Parenthetical / labeled wide blanks: （本人との関係 [gap] ）, ⑥その他（ [gap] ）
 */
function detectInlineBlanksOnLine(
  line: TextLine,
  cell: GridCell | null,
  pageIndex: number,
  pageWidth: number,
  nextId: (prefix: string) => string,
): DetectedField[] {
  const results: DetectedField[] = [];
  const items = line.items;
  const nonSpace = items.filter((t) => t.str.trim().length > 0);
  if (nonSpace.length === 0) return results;

  const rightBound = cell ? cell.rect.x + cell.rect.width - 3 : pageWidth - 30;
  const lineH = Math.max(14, Math.min(20, line.height + 5));
  const fieldY = round2(line.y - 2.5);

  // 5A. Japanese Date Pattern: (... / cell left) [gap] 年 [gap] 月 [gap] 日(付けで...)
  const nenIdx = nonSpace.findIndex((t) => t.str.trim() === '年');
  const getsuIdx =
    nenIdx >= 0
      ? nonSpace.findIndex((t, idx) => idx > nenIdx && t.str.trim() === '月')
      : -1;
  const nichiIdx =
    getsuIdx > nenIdx
      ? nonSpace.findIndex((t, idx) => idx > getsuIdx && /^日/.test(t.str.trim()))
      : -1;

  if (nenIdx >= 0 && getsuIdx > nenIdx && nichiIdx > getsuIdx) {
    const nen = nonSpace[nenIdx];
    const getsu = nonSpace[getsuIdx];
    const nichi = nonSpace[nichiIdx];

    const yGapStart =
      nenIdx > 0
        ? nonSpace[nenIdx - 1].x + nonSpace[nenIdx - 1].width + 1
        : cell
          ? cell.rect.x + 2
          : nen.x - 24;
    const yGapEnd = nen.x - 1;
    const mGapStart = nen.x + nen.width + 1;
    const mGapEnd = getsu.x - 1;
    const dGapStart = getsu.x + getsu.width + 1;
    const dGapEnd = nichi.x - 1;

    if (yGapEnd - yGapStart >= 8 && mGapEnd - mGapStart >= 8 && dGapEnd - dGapStart >= 8) {
      results.push(
        {
          id: nextId('date_year'),
          pageIndex,
          type: 'text',
          rect: { x: round2(yGapStart), y: fieldY, width: round2(yGapEnd - yGapStart), height: round2(lineH) },
          label: '年',
          source: 'geometry',
          confidence: 0.95,
          rule: 'inline_date',
          align: 'center',
          fontSize: 10,
        },
        {
          id: nextId('date_month'),
          pageIndex,
          type: 'text',
          rect: { x: round2(mGapStart), y: fieldY, width: round2(mGapEnd - mGapStart), height: round2(lineH) },
          label: '月',
          source: 'geometry',
          confidence: 0.95,
          rule: 'inline_date',
          align: 'center',
          fontSize: 10,
        },
        {
          id: nextId('date_day'),
          pageIndex,
          type: 'text',
          rect: { x: round2(dGapStart), y: fieldY, width: round2(dGapEnd - dGapStart), height: round2(lineH) },
          label: '日',
          source: 'geometry',
          confidence: 0.95,
          rule: 'inline_date',
          align: 'center',
          fontSize: 10,
        },
      );
      // Only consume compact single-purpose date cells; leave tall multi-line container cells open
      if (cell && cell.rect.height < 42) cell.consumed = true;
    }
  }

  // 5B. Phone number pattern: ... -( [gap] )- [gap]  OR  電話番号 ( [gap] ) - [gap]
  const openTelIdx = nonSpace.findIndex(
    (t, idx) =>
      /[-－ー―]\s*[（(]$/.test(t.str.trim()) ||
      (/^[（(]$/.test(t.str.trim()) &&
        idx > 0 &&
        /電話|TEL|FAX/i.test(nonSpace[idx - 1].str)),
  );
  const closeTelIdx =
    openTelIdx >= 0
      ? nonSpace.findIndex(
          (t, idx) => idx > openTelIdx && /^[）)]\s*[-－ー―]?$/.test(t.str.trim()),
        )
      : -1;
  if (openTelIdx >= 0 && closeTelIdx > openTelIdx) {
    const openT = nonSpace[openTelIdx];
    const closeT = nonSpace[closeTelIdx];
    const midX1 = openT.x + openT.width + 1.5;
    const midX2 = closeT.x - 1.5;
    if (midX2 - midX1 >= 18) {
      results.push({
        id: nextId('tel_mid'),
        pageIndex,
        type: 'text',
        rect: { x: round2(midX1), y: fieldY, width: round2(midX2 - midX1), height: round2(lineH) },
        label: '電話番号（市内局番）',
        source: 'geometry',
        confidence: 0.93,
        rule: 'inline_phone',
        align: 'center',
        fontSize: 10,
      });
    }
    // Check if there's a standalone dash item right after `）`
    const dashAfter =
      closeTelIdx + 1 < nonSpace.length && /^[-－ー―]$/.test(nonSpace[closeTelIdx + 1].str.trim())
        ? nonSpace[closeTelIdx + 1]
        : null;
    const hasDashInClose = /[-－ー―]$/.test(closeT.str.trim());
    if (dashAfter) {
      // Two gaps: between `）` and `-`, and after `-`
      const mid2X1 = closeT.x + closeT.width + 1.5;
      const mid2X2 = dashAfter.x - 1.5;
      if (mid2X2 - mid2X1 >= 18) {
        results.push({
          id: nextId('tel_mid2'),
          pageIndex,
          type: 'text',
          rect: { x: round2(mid2X1), y: fieldY, width: round2(mid2X2 - mid2X1), height: round2(lineH) },
          label: '電話番号（局番）',
          source: 'geometry',
          confidence: 0.92,
          rule: 'inline_phone',
          align: 'center',
          fontSize: 10,
        });
      }
      const tailX1 = dashAfter.x + dashAfter.width + 1.5;
      const tailX2 = Math.min(rightBound, tailX1 + 55);
      if (tailX2 - tailX1 >= 24) {
        results.push({
          id: nextId('tel_last'),
          pageIndex,
          type: 'text',
          rect: { x: round2(tailX1), y: fieldY, width: round2(tailX2 - tailX1), height: round2(lineH) },
          label: '電話番号（加入者番号）',
          source: 'geometry',
          confidence: 0.92,
          rule: 'inline_phone',
          align: 'center',
          fontSize: 10,
        });
      }
    } else if (hasDashInClose) {
      const tailX1 = closeT.x + closeT.width + 1.5;
      const tailX2 = Math.min(rightBound, tailX1 + 60);
      if (tailX2 - tailX1 >= 24) {
        results.push({
          id: nextId('tel_last'),
          pageIndex,
          type: 'text',
          rect: { x: round2(tailX1), y: fieldY, width: round2(tailX2 - tailX1), height: round2(lineH) },
          label: '電話番号（加入者番号）',
          source: 'geometry',
          confidence: 0.93,
          rule: 'inline_phone',
          align: 'center',
          fontSize: 10,
        });
      }
    }
  }

  // 5C. Parenthetical wide blank spaces: e.g. （本人との関係 [gap>=26pt] ）, ⑥その他（ [gap>=26pt] ）
  // Track open-parenthesis depth across nonSpace items on this line.
  let parenDepth = 0;
  for (let i = 0; i < nonSpace.length - 1; i++) {
    const cur = nonSpace[i];
    const next = nonSpace[i + 1];

    for (const ch of cur.str) {
      if (ch === '（' || ch === '(') parenDepth++;
      else if (ch === '）' || ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    }

    const gapX1 = cur.x + cur.width + 2;
    const gapX2 = next.x - 2;
    const gapW = gapX2 - gapX1;

    // Require we're inside an open parenthesis (not already handled by phone or date)
    if (parenDepth > 0 && gapW >= 26) {
      const isPhoneGap =
        /[-－ー]\s*[（(]$/.test(cur.str.trim()) && /^[）)]\s*[-－ー]$/.test(next.str.trim());
      if (!isPhoneGap) {
        const labelMatch = cur.str.match(/([^（(□☐\s]{1,12})$/);
        const label = labelMatch ? labelMatch[1] : '補足記入';
        results.push({
          id: nextId('inline'),
          pageIndex,
          type: 'text',
          rect: { x: round2(gapX1), y: fieldY, width: round2(gapW), height: round2(lineH) },
          label,
          source: 'geometry',
          confidence: 0.9,
          rule: 'inline_parenthetical_blank',
          fontSize: 9.5,
        });
        if (cell) {
          // Consume single-line checkbox+parenthetical rows (e.g. 住宅の所有者, 教示先)
          // but NOT large multi-item list cells like 添付関係書類
          if (cell.rect.height < 40) cell.consumed = true;
        }
      }
    }
  }

  return results;
}

export function detectFormFieldsGeometry(
  doc: ExtractedPdfDocument,
  meta: { fileName?: string; sourceUrl?: string; sha256: string },
  options: GeometryDetectorOptions = {},
): FormDocumentSchema {
  const t0 = performance.now();
  const { includeOfficePages = false } = options;

  const pageMetas: PageMeta[] = [];
  const allFields: DetectedField[] = [];
  const counters: Record<string, number> = {};

  const makeIdGenerator = (pageIndex: number) => (prefix: string) => {
    const key = `p${pageIndex + 1}_${prefix}`;
    counters[key] = (counters[key] ?? 0) + 1;
    return `${key}_${counters[key]}`;
  };

  for (const page of doc.pages) {
    // Rule 0: Detect office-use page (e.g., 【市使用欄】 at top of page)
    const topOfficeText = page.texts.find(
      (t) => t.y < 110 && OFFICE_PAGE_PATTERN.test(t.str.replace(/\s+/g, '')),
    );
    if (topOfficeText && !includeOfficePages) {
      pageMetas.push({
        pageIndex: page.pageIndex,
        width: page.width,
        height: page.height,
        skipped: true,
        skipReason: topOfficeText.str.trim(),
      });
      continue;
    }

    pageMetas.push({
      pageIndex: page.pageIndex,
      width: page.width,
      height: page.height,
    });

    // Detect mid-page office-use section header (e.g. "市記入欄（以下記入不要）")
    const sectionCutoffItem = !includeOfficePages
      ? page.texts.find(
          (t) =>
            t.y >= 110 &&
            OFFICE_SECTION_CUTOFF_PATTERN.test(t.str.replace(/\s+/g, '')),
        )
      : undefined;
    const officeCutoffY = sectionCutoffItem ? sectionCutoffItem.y - 4 : Infinity;

    const nextId = makeIdGenerator(page.pageIndex);
    const pageFields: DetectedField[] = [];

    // Rule 1: Merge segments & extract closed atomic cells
    const { hLines, vLines, diags } = mergeSegments(page.segments);
    const { cells, usedHIndices } = extractClosedCells(
      hLines,
      vLines,
      diags,
      page.shadedRects,
      page.texts,
    );

    // Exclude cells below a mid-page "市記入欄（以下記入不要）" cutoff
    if (Number.isFinite(officeCutoffY)) {
      for (const c of cells) {
        if (c.rect.y >= officeCutoffY) {
          c.excluded = true;
          c.excludeReason = 'below_office_section_cutoff';
        }
      }
    }

    // Rule 2: Detect Comb (horizontal run of >= 3 equal narrow cells)
    const combUsedCellIds = new Set<number>();
    const rowGroups = new Map<string, GridCell[]>();
    for (const c of cells) {
      if (c.excluded || c.slashed) continue;
      if (c.rect.width >= 10 && c.rect.width <= 36 && c.rect.height >= 14 && c.rect.height <= 68) {
        const key = `${Math.round(c.rect.y / 2)}_${Math.round(c.rect.height / 2)}`;
        const arr = rowGroups.get(key) ?? [];
        arr.push(c);
        rowGroups.set(key, arr);
      }
    }

    for (const group of rowGroups.values()) {
      if (group.length < 3) continue;
      group.sort((a, b) => a.rect.x - b.rect.x);

      // Partition into contiguous adjacent runs of equal width
      const runs: GridCell[][] = [];
      let curRun: GridCell[] = [group[0]];
      for (let i = 1; i < group.length; i++) {
        const prev = curRun[curRun.length - 1];
        const cur = group[i];
        const adjacent = Math.abs(prev.rect.x + prev.rect.width - cur.rect.x) <= 3.5;
        const maxW = Math.max(prev.rect.width, cur.rect.width);
        const minW = Math.min(prev.rect.width, cur.rect.width);
        const sameW = maxW - minW <= 3.5 || (minW > 0 && maxW / minW <= 1.55);
        if (adjacent && sameW) {
          curRun.push(cur);
        } else {
          if (curRun.length >= 3) runs.push(curRun);
          curRun = [cur];
        }
      }
      if (curRun.length >= 3) runs.push(curRun);

      for (const run of runs) {
        // Check if this is a Japanese amount-place comb row (e.g. [ ][ ][万][千][百][十][円])
        // where trailing boxes contain single place-value unit characters at the top.
        const isAmountPlaceRun =
          run.filter((c) => AMOUNT_PLACE_CHARS.test(c.joinedText)).length >= 3 &&
          run.every((c) => c.nonSpaceTexts.length === 0 || AMOUNT_PLACE_CHARS.test(c.joinedText));

        if (isAmountPlaceRun) {
          for (const c of run) {
            combUsedCellIds.add(c.id);
            c.consumed = true;
          }
          const x1 = run[0].rect.x;
          const x2 = run[run.length - 1].rect.x + run[run.length - 1].rect.width;
          const y1 = run[0].rect.y + 8; // leave top place-value kanji visible
          const h = Math.max(12, run[0].rect.height - 9);
          pageFields.push({
            id: nextId('comb'),
            pageIndex: page.pageIndex,
            type: 'comb',
            combCount: run.length,
            rect: { x: round2(x1), y: round2(y1), width: round2(x2 - x1), height: round2(h) },
            label: `金額マス目（${run.length}桁）`,
            source: 'geometry',
            confidence: 0.94,
            rule: 'comb_grid_run',
            fontSize: Math.min(13, Math.max(9, Math.round(h * 0.65))),
          });
          continue;
        }

        // Strip leading/trailing pre-filled cells (e.g. "0 0 0 0" in 被保険者番号)
        const emptySubRuns: GridCell[][] = [];
        let emptyCur: GridCell[] = [];
        for (const c of run) {
          combUsedCellIds.add(c.id);
          c.consumed = true;
          if (c.nonSpaceTexts.length === 0) {
            emptyCur.push(c);
          } else {
            if (emptyCur.length >= 2) emptySubRuns.push(emptyCur);
            emptyCur = [];
          }
        }
        if (emptyCur.length >= 2) emptySubRuns.push(emptyCur);

        for (const er of emptySubRuns) {
          // Match exact outer grid walls horizontally so each comb slot centers cleanly on its printed square
          const x1 = er[0].rect.x;
          const x2 = er[er.length - 1].rect.x + er[er.length - 1].rect.width;
          const y1 = er[0].rect.y + 1;
          const h = er[0].rect.height - 2;
          pageFields.push({
            id: nextId('comb'),
            pageIndex: page.pageIndex,
            type: 'comb',
            combCount: er.length,
            rect: { x: round2(x1), y: round2(y1), width: round2(x2 - x1), height: round2(h) },
            label: `マス目入力（${er.length}桁）`,
            source: 'geometry',
            confidence: 0.96,
            rule: 'comb_grid_run',
            fontSize: Math.min(15, Math.max(10, Math.round(h * 0.56))),
          });
        }
      }
    }

    // Rule 3: Checkbox (□ / ☐) glyph detection
    for (const t of page.texts) {
      const parentCell = cells.find((c) => rectContainsCenter(c.rect, t, 1.0));
      if (parentCell?.excluded) continue;

      let m: RegExpExecArray | null;
      CHECKBOX_CHARS.lastIndex = 0;
      while ((m = CHECKBOX_CHARS.exec(t.str)) !== null) {
        const r = substringRect(t, m.index, m.index + 1);
        const size = round2(Math.max(9, Math.min(14, t.fontSize + 0.5)));
        const afterText = t.str.slice(m.index + 1).trim();
        pageFields.push({
          id: nextId('checkbox'),
          pageIndex: page.pageIndex,
          type: 'checkbox',
          rect: {
            x: round2(r.x),
            y: round2(r.y + (r.height - size) / 2),
            width: size,
            height: size,
          },
          label: afterText.length > 0 ? afterText.slice(0, 16) : 'チェック',
          source: 'geometry',
          confidence: 0.97,
          rule: 'checkbox_glyph',
        });
      }
    }

    // Build baseline-grouped text lines for Rules 4 & 5
    const lines = buildTextLines(page.texts, cells);
    for (const line of lines) {
      const cell = line.cellId !== null ? cells[line.cellId] : null;
      if (cell?.excluded) continue;

      // Rule 4: Circle choices
      const circles = detectCircleChoicesOnLine(line, cell, page.pageIndex, nextId);
      pageFields.push(...circles);

      // Rule 5: Inline blanks (date, phone, parenthetical)
      const inlines = detectInlineBlanksOnLine(
        line,
        cell,
        page.pageIndex,
        page.width,
        nextId,
      );
      pageFields.push(...inlines);
    }

    // Rule 6: Open Underlines (horizontal segments NOT part of closed table borders)
    for (let hi = 0; hi < hLines.length; hi++) {
      if (usedHIndices.has(hi)) continue;
      const h = hLines[hi];
      const segLen = h.x2 - h.x1;
      // Skip full-width dashed section-divider / tear-off lines
      if (h.dashed && segLen >= page.width * 0.65) continue;
      if (segLen < 40) continue;

      // Find text items sitting immediately above this horizontal segment
      const aboveTexts = page.texts
        .filter(
          (t) =>
            t.str.trim().length > 0 &&
            t.y + t.height <= h.y + 4 &&
            t.y + t.height >= h.y - 16 &&
            t.x + t.width > h.x1 - 4 &&
            t.x < h.x2 + 4,
        )
        .sort((a, b) => a.x - b.x);

      // Compute uncovered horizontal gaps along [h.x1, h.x2]
      // (Handles BOTH "氏名 ________ ㊞" and "（被保険者）________氏が...")
      const occupied: Array<[number, number]> = [];
      for (const t of aboveTexts) {
        const ox1 = Math.max(h.x1, t.x - 1);
        const ox2 = Math.min(h.x2, t.x + t.width + 2);
        if (ox2 > ox1) {
          const last = occupied[occupied.length - 1];
          if (last && ox1 <= last[1] + 2) {
            last[1] = Math.max(last[1], ox2);
          } else {
            occupied.push([ox1, ox2]);
          }
        }
      }

      const textCoveredWidth = occupied.reduce((sum, [a, b]) => sum + (b - a), 0);
      // Skip decorative emphasis underlines under sentences (e.g. "（メーカーの商品を使用する場合...）")
      if (textCoveredWidth / segLen > 0.55) continue;

      const gaps: Array<[number, number]> = [];
      let cursorX = h.x1;
      for (const [a, b] of occupied) {
        if (a - cursorX >= 36) gaps.push([cursorX, a]);
        cursorX = Math.max(cursorX, b);
      }
      if (h.x2 - cursorX >= 36) gaps.push([cursorX, h.x2]);

      if (gaps.length === 0) continue;
      // Pick widest blank span along the underline
      gaps.sort((a, b) => b[1] - b[0] - (a[1] - a[0]));
      const [startX, endX] = gaps[0];
      const blankW = endX - startX;
      if (blankW < 40) continue;

      // Label is text immediately to the left of the blank span
      const leftLabelTexts = aboveTexts.filter((t) => t.x + t.width <= startX + 4);
      const labelText = leftLabelTexts
        .map((t) => t.str.trim())
        .join('')
        .slice(0, 16);

      // Also check text immediately to the left of the underline start (e.g. "受付番号 ______")
      const nearbyLeft = page.texts
        .filter(
          (t) =>
            t.str.trim().length > 0 &&
            Math.abs(t.y + t.height - h.y) <= 10 &&
            t.x + t.width <= h.x1 + 4 &&
            h.x1 - (t.x + t.width) <= 45,
        )
        .map((t) => t.str.trim())
        .join('');
      const combinedLeft = `${nearbyLeft}${labelText}`.replace(/\s+/g, '');
      if (
        !includeOfficePages &&
        OFFICE_CELL_KEYWORDS.some((kw) => combinedLeft.includes(kw))
      ) {
        continue;
      }

      pageFields.push({
        id: nextId('underline'),
        pageIndex: page.pageIndex,
        type: 'text',
        rect: {
          x: round2(startX + 1),
          y: round2(h.y - 16),
          width: round2(blankW - 2),
          height: 15,
        },
        label: labelText || '下線記入欄',
        source: 'geometry',
        confidence: 0.88,
        rule: 'open_underline',
        fontSize: 10.5,
      });
    }

    // Rule 7: Remaining closed table cells (empty cells, unit cells, prefix cells, sub-label cells)
    for (const cell of cells) {
      if (cell.excluded || cell.slashed || cell.consumed || combUsedCellIds.has(cell.id)) {
        continue;
      }

      const pad = 2.0;
      const cw = cell.rect.width;
      const ch = cell.rect.height;
      if (cw < 24 || ch < 12) continue;

      // Helper: look up the nearest label cell immediately to the left
      const leftCell = cells.find(
        (o) =>
          Math.abs(o.rect.x + o.rect.width - cell.rect.x) <= 3.5 &&
          Math.min(o.rect.y + o.rect.height, cell.rect.y + ch) - Math.max(o.rect.y, cell.rect.y) >=
            Math.min(o.rect.height, ch) * 0.5,
      );
      const leftLabel = leftCell?.joinedText.slice(0, 16) || '';

      // 7A. Completely empty table cell
      if (cell.nonSpaceTexts.length === 0) {
        pageFields.push({
          id: nextId('cell'),
          pageIndex: page.pageIndex,
          type: 'text',
          rect: {
            x: round2(cell.rect.x + pad),
            y: round2(cell.rect.y + pad),
            width: round2(cw - pad * 2),
            height: round2(ch - pad * 2),
          },
          label: leftLabel || '入力欄',
          source: 'geometry',
          confidence: 0.94,
          rule: 'empty_table_cell',
          multiline: ch >= 36,
          fontSize: ch <= 22 ? 9.5 : 10.5,
        });
        cell.consumed = true;
        continue;
      }

      // 7B. Single unit-only text near the right side of the cell (e.g. "[        円]", "[   歳]")
      if (
        cell.nonSpaceTexts.length === 1 &&
        UNIT_ONLY_PATTERN.test(cell.nonSpaceTexts[0].str.trim())
      ) {
        const unit = cell.nonSpaceTexts[0];
        const inputW = unit.x - (cell.rect.x + pad) - 2;
        if (inputW >= 18) {
          pageFields.push({
            id: nextId('unit_cell'),
            pageIndex: page.pageIndex,
            type: 'text',
            rect: {
              x: round2(cell.rect.x + pad),
              y: round2(cell.rect.y + pad),
              width: round2(inputW),
              height: round2(ch - pad * 2),
            },
            label: leftLabel ? `${leftLabel}（${unit.str.trim()}）` : unit.str.trim(),
            source: 'geometry',
            confidence: 0.94,
            rule: 'right_unit_cell',
            align: 'right',
            fontSize: 10.5,
          });
          cell.consumed = true;
          continue;
        }
      }

      // 7C. Cell with internal left-aligned sub-labels (e.g. 届出者: 氏名等 / 電話番号, or large申請者 box: 住所 / 氏名)
      const subLabels = cell.nonSpaceTexts.filter(
        (t) =>
          SUB_LABEL_PATTERN.test(t.str.trim().replace(/\s+/g, '')) &&
          t.x - cell.rect.x <= 90 &&
          t.width <= cw * 0.25,
      );
      if (ch >= 34 && subLabels.length > 0) {
        for (const sl of subLabels) {
          // Find non-space items to the right on the same baseline
          const sameLineRight = cell.nonSpaceTexts
            .filter(
              (o) =>
                o !== sl &&
                o.x > sl.x + sl.width + 2 &&
                Math.abs(o.y - sl.y) <= Math.max(8, sl.height),
            )
            .sort((a, b) => a.x - b.x);

          // Skip if this sub-label is `電話番号` already handled by inline_phone on the same baseline
          if (
            /電話|TEL/i.test(sl.str) &&
            pageFields.some(
              (f) => f.rule === 'inline_phone' && Math.abs(f.rect.y - sl.y) <= 8,
            )
          ) {
            continue;
          }

          // Handle short pre-filled municipality prefix right after 住所 (e.g. "住所 八尾市   ")
          let fx1 = sl.x + sl.width + 4;
          let rightBlocker = sameLineRight[0];
          if (
            /住所|所在地/.test(sl.str) &&
            rightBlocker &&
            rightBlocker.x - (sl.x + sl.width) <= 30 &&
            rightBlocker.width <= 80 &&
            /[都道府県市区町村]$/.test(rightBlocker.str.trim())
          ) {
            fx1 = rightBlocker.x + rightBlocker.width + 4;
            rightBlocker = sameLineRight[1];
          }

          const fx2 = rightBlocker ? rightBlocker.x - 6 : cell.rect.x + cw - pad;
          if (fx2 - fx1 >= 55) {
            const fh = Math.min(20, Math.max(15, sl.height + 6));
            pageFields.push({
              id: nextId('sublabel'),
              pageIndex: page.pageIndex,
              type: 'text',
              rect: {
                x: round2(fx1),
                y: round2(sl.y - 2.5),
                width: round2(fx2 - fx1),
                height: round2(fh),
              },
              label: leftLabel ? `${leftLabel}_${sl.str.trim()}` : sl.str.trim(),
              source: 'geometry',
              confidence: 0.86,
              rule: 'cell_sublabel',
              fontSize: 10,
            });
          }
        }
        cell.consumed = true;
        continue;
      }

      // 7D. Cell with a pre-filled prefix at upper-left (e.g. "大阪府柏原市" in 住所 cell)
      // Must have a label cell to its left, prefix on left half, and wide empty space to its right!
      if (leftLabel.length > 0) {
        const topLineY = Math.min(...cell.nonSpaceTexts.map((t) => t.y));
        const topLineItems = cell.nonSpaceTexts
          .filter((t) => Math.abs(t.y - topLineY) <= 5)
          .sort((a, b) => a.x - b.x);
        const hasCheckboxInCell = cell.nonSpaceTexts.some((t) => /[□☐]/.test(t.str));

        if (!hasCheckboxInCell && topLineItems.length === 1) {
          const prefix = topLineItems[0];
          const startsNearLeft = prefix.x - cell.rect.x <= 24;
          const isShortPrefix = prefix.width <= cw * 0.42;
          const rightSpace = cell.rect.x + cw - (prefix.x + prefix.width + 4);
          // Avoid pre-filled numeric code cells like "2 7 2 2 1 1" (which are centered!)
          const centerOffset = Math.abs(
            prefix.x + prefix.width / 2 - (cell.rect.x + cw / 2),
          );
          const isNotCentered = centerOffset > cw * 0.15;

          if (startsNearLeft && isShortPrefix && rightSpace >= 80 && isNotCentered) {
            const fx1 = prefix.x + prefix.width + 4;
            const fx2 = cell.rect.x + cw - pad;
            const fh = Math.min(20, Math.max(15, prefix.height + 6));
            pageFields.push({
              id: nextId('prefix_cell'),
              pageIndex: page.pageIndex,
              type: 'text',
              rect: {
                x: round2(fx1),
                y: round2(prefix.y - 2.5),
                width: round2(fx2 - fx1),
                height: round2(fh),
              },
              label: `${leftLabel}（${prefix.str.trim()}の続き）`,
              source: 'geometry',
              confidence: 0.87,
              rule: 'left_prefix_cell',
              fontSize: 10.5,
            });
            cell.consumed = true;
            continue;
          }
        }
      }

      // 7E. Right-side vertical suffix/choice list with wide left blank
      // (e.g. bank name + [銀行 / 信用金庫 / 信用組合 / 農協], branch + [本店 / 支店 / 出張所])
      const minTextX = Math.min(...cell.nonSpaceTexts.map((t) => t.x));
      const leftBlankW = minTextX - (cell.rect.x + pad) - 4;
      const cellLines = lines.filter((l) => l.cellId === cell.id && l.items.some((t) => t.str.trim().length > 0));
      if (
        cw >= 90 &&
        ch >= 36 &&
        leftBlankW >= cw * 0.4 &&
        leftBlankW >= 45 &&
        cellLines.length >= 2 &&
        cellLines.length <= 5 &&
        !cell.nonSpaceTexts.some((t) => CHECKBOX_CHARS.test(t.str))
      ) {
        const opts: CircleOption[] = cellLines.map((cl) => {
          const ns = cl.items.filter((t) => t.str.trim().length > 0);
          const ox1 = Math.min(...ns.map((t) => t.x)) - 2;
          const oy1 = Math.min(...ns.map((t) => t.y)) - 1.5;
          const ox2 = Math.max(...ns.map((t) => t.x + t.width)) + 2;
          const oy2 = Math.max(...ns.map((t) => t.y + t.height)) + 1.5;
          return {
            label: ns.map((t) => t.str.trim()).join(''),
            rect: { x: round2(ox1), y: round2(oy1), width: round2(ox2 - ox1), height: round2(oy2 - oy1) },
          };
        });
        if (opts.every((o) => o.label.length >= 1 && o.label.length <= 8)) {
          pageFields.push({
            id: nextId('left_blank'),
            pageIndex: page.pageIndex,
            type: 'text',
            rect: {
              x: round2(cell.rect.x + pad),
              y: round2(cell.rect.y + pad),
              width: round2(leftBlankW),
              height: round2(ch - pad * 2),
            },
            label: `${opts[0].label}名`,
            source: 'geometry',
            confidence: 0.88,
            rule: 'right_choices_left_blank',
            fontSize: 10.5,
          });
          pageFields.push({
            id: nextId('circle'),
            pageIndex: page.pageIndex,
            type: 'circle_choice',
            rect: {
              x: round2(Math.min(...opts.map((o) => o.rect.x))),
              y: round2(Math.min(...opts.map((o) => o.rect.y))),
              width: round2(Math.max(...opts.map((o) => o.rect.x + o.rect.width)) - Math.min(...opts.map((o) => o.rect.x))),
              height: round2(Math.max(...opts.map((o) => o.rect.y + o.rect.height)) - Math.min(...opts.map((o) => o.rect.y))),
            },
            label: opts.map((o) => o.label).join('・'),
            source: 'geometry',
            confidence: 0.88,
            rule: 'vertical_circle_choice',
            options: opts,
          });
          cell.consumed = true;
          continue;
        }
      }

      // 7F. Vertical numbered choice list inside a cell (e.g. "1 普通預金 / 2 当座預金 / 3 その他" or "１普通預金")
      if (
        cellLines.length >= 2 &&
        cellLines.length <= 6 &&
        cellLines.every((cl) => {
          const txt = cl.items.map((t) => t.str).join('').trim();
          return /^[1-9１-９]\s*[^\d０-９\s]\S{0,11}$/.test(txt);
        })
      ) {
        const opts: CircleOption[] = cellLines.map((cl) => {
          const ns = cl.items.filter((t) => t.str.trim().length > 0);
          const ox1 = Math.min(...ns.map((t) => t.x)) - 2;
          const oy1 = Math.min(...ns.map((t) => t.y)) - 1.5;
          const ox2 = Math.max(...ns.map((t) => t.x + t.width)) + 2;
          const oy2 = Math.max(...ns.map((t) => t.y + t.height)) + 1.5;
          return {
            label: ns.map((t) => t.str.trim()).join(' '),
            rect: { x: round2(ox1), y: round2(oy1), width: round2(ox2 - ox1), height: round2(oy2 - oy1) },
          };
        });
        pageFields.push({
          id: nextId('circle'),
          pageIndex: page.pageIndex,
          type: 'circle_choice',
          rect: {
            x: round2(Math.min(...opts.map((o) => o.rect.x))),
            y: round2(Math.min(...opts.map((o) => o.rect.y))),
            width: round2(Math.max(...opts.map((o) => o.rect.x + o.rect.width)) - Math.min(...opts.map((o) => o.rect.x))),
            height: round2(Math.max(...opts.map((o) => o.rect.y + o.rect.height)) - Math.min(...opts.map((o) => o.rect.y))),
          },
          label: opts.map((o) => o.label).join('・'),
          source: 'geometry',
          confidence: 0.9,
          rule: 'vertical_numbered_choice',
          options: opts,
        });
        cell.consumed = true;
        continue;
      }
    }

    // Rule 8: Borderless labeled form lines outside table cells
    // (e.g. Word-style "住宅所有者 住 所      ", "氏 名      ㊞", "電話番号      ")
    for (const line of lines) {
      if (line.cellId !== null) continue;
      const ns = line.items.filter((t) => t.str.trim().length > 0);
      if (ns.length === 0) continue;

      // Skip lines that already received an underline or inline field on the same baseline
      const alreadyHasField = pageFields.some(
        (f) => Math.abs(f.rect.y + f.rect.height / 2 - (line.y + line.height / 2)) <= 10,
      );
      if (alreadyHasField) continue;

      // Separate trailing seal mark (㊞ / 印) if present
      const lastItem = ns[ns.length - 1];
      const hasSeal = /^[㊞印]$/.test(lastItem.str.trim());
      const labelItems = hasSeal ? ns.slice(0, -1) : ns;
      if (labelItems.length === 0) continue;

      const labelJoined = labelItems.map((t) => t.str.trim()).join('').replace(/\s+/g, '');
      if (labelJoined.length > 16 || !BORDERLESS_LINE_LABEL_PATTERN.test(labelJoined)) {
        continue;
      }

      const labelEndX = Math.max(...labelItems.map((t) => t.x + t.width));
      const rightLimit = hasSeal ? lastItem.x - 10 : Math.min(page.width - 60, labelEndX + 240);
      const blankW = rightLimit - (labelEndX + 8);
      if (blankW < 90) continue;

      pageFields.push({
        id: nextId('borderless'),
        pageIndex: page.pageIndex,
        type: 'text',
        rect: {
          x: round2(labelEndX + 8),
          y: round2(line.y - 2.5),
          width: round2(blankW),
          height: round2(Math.max(15, line.height + 5)),
        },
        label: labelJoined,
        source: 'geometry',
        confidence: 0.84,
        rule: 'borderless_labeled_line',
        fontSize: 10.5,
      });
    }

    // Clamp, apply office section cutoff, & deduplicate overlapping fields of same type on this page
    const cleaned: DetectedField[] = [];
    for (const f of pageFields) {
      if (Number.isFinite(officeCutoffY) && f.rect.y >= officeCutoffY) continue;
      f.rect = clampRect(f.rect, page.width, page.height);
      if (f.options) {
        f.options = f.options.map((o) => ({
          ...o,
          rect: clampRect(o.rect, page.width, page.height),
        }));
      }
      const dup = cleaned.find((e) => {
        if (e.type !== f.type) return false;
        const inter = rectIntersectionArea(e.rect, f.rect);
        const minArea = Math.min(e.rect.width * e.rect.height, f.rect.width * f.rect.height);
        return minArea > 0 && inter / minArea > 0.7;
      });
      if (!dup) cleaned.push(f);
    }

    // Sort reading order: top-to-bottom, left-to-right
    cleaned.sort((a, b) =>
      Math.abs(a.rect.y - b.rect.y) <= 8 ? a.rect.x - b.rect.x : a.rect.y - b.rect.y,
    );

    allFields.push(...cleaned);
  }

  const elapsedMs = round2(performance.now() - t0);

  return {
    schemaVersion: '1.0',
    document: {
      fileName: meta.fileName,
      sourceUrl: meta.sourceUrl,
      sha256: meta.sha256,
      pageCount: doc.pageCount,
    },
    detector: {
      name: 'geometry-v1',
      version: '0.1.0',
      elapsedMs,
    },
    pages: pageMetas,
    fields: allFields,
  };
}
