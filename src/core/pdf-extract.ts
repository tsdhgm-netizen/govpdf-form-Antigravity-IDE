import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

const OPS = pdfjsLib.OPS;

export interface ExtractedTextItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  fontName: string;
}

export interface ExtractedSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  orientation: 'h' | 'v' | 'diag';
  kind: 'stroke' | 'fill-rect';
  lineWidth: number;
  dashed: boolean;
}

export interface ExtractedPage {
  pageIndex: number;
  width: number;
  height: number;
  texts: ExtractedTextItem[];
  segments: ExtractedSegment[];
  /** Non-white filled rectangular areas (e.g. grayed-out / non-fillable table cells) */
  shadedRects: Array<{ x: number; y: number; width: number; height: number }>;
  imageCount: number;
}

export interface ExtractedPdfDocument {
  pageCount: number;
  pages: ExtractedPage[];
}

type Matrix = [number, number, number, number, number, number];

function mulMatrix(m1: Matrix, m2: Matrix): Matrix {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyMatrix(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function makeSegment(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  kind: 'stroke' | 'fill-rect',
  lineWidth: number,
  dashed: boolean,
): ExtractedSegment | null {
  const dx = Math.abs(x2 - x1);
  const dy = Math.abs(y2 - y1);
  if (dx < 0.5 && dy < 0.5) return null;

  let orientation: 'h' | 'v' | 'diag';
  let nx1 = x1;
  let ny1 = y1;
  let nx2 = x2;
  let ny2 = y2;

  if (dy <= 1.0 && dx > 1.0) {
    orientation = 'h';
    if (nx1 > nx2) [nx1, nx2] = [nx2, nx1];
    const cy = (ny1 + ny2) / 2;
    ny1 = cy;
    ny2 = cy;
  } else if (dx <= 1.0 && dy > 1.0) {
    orientation = 'v';
    if (ny1 > ny2) [ny1, ny2] = [ny2, ny1];
    const cx = (nx1 + nx2) / 2;
    nx1 = cx;
    nx2 = cx;
  } else {
    orientation = 'diag';
  }

  return {
    x1: round2(nx1),
    y1: round2(ny1),
    x2: round2(nx2),
    y2: round2(ny2),
    orientation,
    kind,
    lineWidth: round2(lineWidth),
    dashed,
  };
}

export async function extractPdfGeometry(
  data: Uint8Array,
): Promise<ExtractedPdfDocument> {
  const loadingTask = pdfjsLib.getDocument({
    data: data.slice(),
    useSystemFonts: true,
  });
  const pdfDoc = await loadingTask.promise;

  const pages: ExtractedPage[] = [];

  for (let p = 1; p <= pdfDoc.numPages; p++) {
    const page = await pdfDoc.getPage(p);
    const viewport = page.getViewport({ scale: 1.0 });
    const pageWidth = viewport.width;
    const pageHeight = viewport.height;

    const textContent = await page.getTextContent();
    const texts: ExtractedTextItem[] = [];

    for (const item of textContent.items) {
      if (!('str' in item) || item.str.length === 0) continue;
      const tx = item.transform as number[];
      const fontSize =
        Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || item.height || 10;
      const x = tx[4];
      const yBottom = tx[5];
      const h = item.height > 0 ? item.height : fontSize;
      const yTop = pageHeight - (yBottom + h);
      texts.push({
        str: item.str,
        x: round2(x),
        y: round2(yTop),
        width: round2(item.width),
        height: round2(h),
        fontSize: round2(fontSize),
        fontName: item.fontName,
      });
    }

    const opList = await page.getOperatorList();
    let ctm: Matrix = [1, 0, 0, 1, 0, 0];
    const ctmStack: Matrix[] = [];
    let lineWidth = 1;
    const lwStack: number[] = [];
    let dashed = false;
    const dashStack: boolean[] = [];
    let fillIsWhite = false;
    const fillWhiteStack: boolean[] = [];

    const parseColorIsWhite = (args: unknown[]): boolean => {
      if (args.length === 1 && typeof args[0] === 'string') {
        const hex = args[0].toLowerCase().trim();
        if (hex === '#ffffff' || hex === '#fff') return true;
        const m = hex.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/);
        if (m) {
          const r = parseInt(m[1], 16);
          const g = parseInt(m[2], 16);
          const b = parseInt(m[3], 16);
          return r >= 245 && g >= 245 && b >= 245;
        }
      }
      if (args.length === 1 && typeof args[0] === 'number') {
        return args[0] >= 0.96 || args[0] >= 245;
      }
      if (args.length >= 3 && args.every((v) => typeof v === 'number')) {
        const [r, g, b] = args as number[];
        const maxVal = Math.max(r, g, b) > 1 ? 255 : 1;
        return r / maxVal >= 0.96 && g / maxVal >= 0.96 && b / maxVal >= 0.96;
      }
      return false;
    };

    type PathPrim =
      | { kind: 'line'; x1: number; y1: number; x2: number; y2: number }
      | { kind: 'rect'; x: number; y: number; w: number; h: number };

    let curPath: PathPrim[] = [];
    let curX = 0;
    let curY = 0;
    let startX = 0;
    let startY = 0;
    let imageCount = 0;
    const segments: ExtractedSegment[] = [];
    const shadedRects: Array<{ x: number; y: number; width: number; height: number }> = [];
    const tinyDots: Array<{ cx: number; cy: number; w: number; h: number }> = [];

    const toTopY = (pdfY: number) => pageHeight - pdfY;

    const pushSeg = (
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      kind: 'stroke' | 'fill-rect',
      lw: number,
      isDashed: boolean,
    ) => {
      const s = makeSegment(x1, y1, x2, y2, kind, lw, isDashed);
      if (s) segments.push(s);
    };

    const flushStroke = () => {
      const scaleX = Math.hypot(ctm[0], ctm[1]) || 1;
      const effLw = lineWidth * scaleX;
      for (const seg of curPath) {
        if (seg.kind === 'line') {
          const [x1, y1] = applyMatrix(ctm, seg.x1, seg.y1);
          const [x2, y2] = applyMatrix(ctm, seg.x2, seg.y2);
          pushSeg(x1, toTopY(y1), x2, toTopY(y2), 'stroke', effLw, dashed);
        } else {
          const [x1, y1] = applyMatrix(ctm, seg.x, seg.y);
          const [x2, y2] = applyMatrix(ctm, seg.x + seg.w, seg.y + seg.h);
          const minX = Math.min(x1, x2);
          const maxX = Math.max(x1, x2);
          const minY = Math.min(toTopY(y1), toTopY(y2));
          const maxY = Math.max(toTopY(y1), toTopY(y2));
          pushSeg(minX, minY, maxX, minY, 'stroke', effLw, dashed);
          pushSeg(minX, maxY, maxX, maxY, 'stroke', effLw, dashed);
          pushSeg(minX, minY, minX, maxY, 'stroke', effLw, dashed);
          pushSeg(maxX, minY, maxX, maxY, 'stroke', effLw, dashed);
        }
      }
    };

    const flushFill = () => {
      // Handle explicit rect primitives
      const lineSubPaths: Array<Array<[number, number]>> = [];
      let currentPts: Array<[number, number]> = [];

      for (const seg of curPath) {
        if (seg.kind === 'rect') {
          const [x1, y1] = applyMatrix(ctm, seg.x, seg.y);
          const [x2, y2] = applyMatrix(ctm, seg.x + seg.w, seg.y + seg.h);
          const minX = Math.min(x1, x2);
          const maxX = Math.max(x1, x2);
          const minY = Math.min(toTopY(y1), toTopY(y2));
          const maxY = Math.max(toTopY(y1), toTopY(y2));
          const w = maxX - minX;
          const h = maxY - minY;
          if (h <= 4 && w > 2) {
            const cy = (minY + maxY) / 2;
            pushSeg(minX, cy, maxX, cy, 'fill-rect', h, false);
          } else if (w <= 4 && h > 2) {
            const cx = (minX + maxX) / 2;
            pushSeg(cx, minY, cx, maxY, 'fill-rect', w, false);
          } else if (!fillIsWhite && w >= 8 && h >= 8 && w < pageWidth * 0.95 && h < pageHeight * 0.95) {
            shadedRects.push({
              x: round2(minX),
              y: round2(minY),
              width: round2(w),
              height: round2(h),
            });
          }
        } else {
          // Group contiguous line segments into closed/open polygons
          if (
            currentPts.length === 0 ||
            Math.abs(currentPts[currentPts.length - 1][0] - seg.x1) > 0.01 ||
            Math.abs(currentPts[currentPts.length - 1][1] - seg.y1) > 0.01
          ) {
            if (currentPts.length >= 3) lineSubPaths.push(currentPts);
            currentPts = [[seg.x1, seg.y1]];
          }
          currentPts.push([seg.x2, seg.y2]);
        }
      }
      if (currentPts.length >= 3) lineSubPaths.push(currentPts);

      // Excel/Word PDFs emit borders as thin filled 4-vertex polygons (moveTo + 3 lineTo + closePath)
      for (const poly of lineSubPaths) {
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (const [px, py] of poly) {
          const [tx, ty] = applyMatrix(ctm, px, py);
          const topY = toTopY(ty);
          if (tx < minX) minX = tx;
          if (tx > maxX) maxX = tx;
          if (topY < minY) minY = topY;
          if (topY > maxY) maxY = topY;
        }
        const w = maxX - minX;
        const h = maxY - minY;
        if (w <= 2.5 && h <= 2.5 && w >= 0.2 && h >= 0.2) {
          tinyDots.push({ cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, w, h });
        } else if (h <= 4 && w > 1.5) {
          const cy = (minY + maxY) / 2;
          pushSeg(minX, cy, maxX, cy, 'fill-rect', h, false);
        } else if (w <= 4 && h > 1.5) {
          const cx = (minX + maxX) / 2;
          pushSeg(cx, minY, cx, maxY, 'fill-rect', w, false);
        } else if (!fillIsWhite && w >= 8 && h >= 8 && w < pageWidth * 0.95 && h < pageHeight * 0.95) {
          shadedRects.push({
            x: round2(minX),
            y: round2(minY),
            width: round2(w),
            height: round2(h),
          });
        }
      }
    };

    const parsePathOps = (opsArr: number[], coordsArr: ArrayLike<number>) => {
      let ci = 0;
      for (const sop of opsArr) {
        if (sop === OPS.moveTo) {
          curX = coordsArr[ci++];
          curY = coordsArr[ci++];
          startX = curX;
          startY = curY;
        } else if (sop === OPS.lineTo) {
          const nx = coordsArr[ci++];
          const ny = coordsArr[ci++];
          curPath.push({ kind: 'line', x1: curX, y1: curY, x2: nx, y2: ny });
          curX = nx;
          curY = ny;
        } else if (sop === OPS.curveTo) {
          ci += 4;
          curX = coordsArr[ci++];
          curY = coordsArr[ci++];
        } else if (sop === OPS.curveTo2 || sop === OPS.curveTo3) {
          ci += 2;
          curX = coordsArr[ci++];
          curY = coordsArr[ci++];
        } else if (sop === OPS.closePath) {
          if (curX !== startX || curY !== startY) {
            curPath.push({
              kind: 'line',
              x1: curX,
              y1: curY,
              x2: startX,
              y2: startY,
            });
            curX = startX;
            curY = startY;
          }
        } else if (sop === OPS.rectangle) {
          const rx = coordsArr[ci++];
          const ry = coordsArr[ci++];
          const rw = coordsArr[ci++];
          const rh = coordsArr[ci++];
          curPath.push({ kind: 'rect', x: rx, y: ry, w: rw, h: rh });
        }
      }
    };

    // pdfjs-dist v5 encodes constructPath as [paintOp, [Float32Array(DrawOPS + coords)], minMax]
    // DrawOPS: 0 = moveTo(x,y), 1 = lineTo(x,y), 2 = curveTo(x1,y1,x2,y2,x3,y3),
    //          3 = quadraticCurveTo(x1,y1,x2,y2), 4 = closePath()
    const parseV5InterleavedPath = (buf: ArrayLike<number>) => {
      let i = 0;
      while (i < buf.length) {
        const sop = buf[i++];
        if (sop === 0) {
          curX = buf[i++];
          curY = buf[i++];
          startX = curX;
          startY = curY;
        } else if (sop === 1) {
          const nx = buf[i++];
          const ny = buf[i++];
          curPath.push({ kind: 'line', x1: curX, y1: curY, x2: nx, y2: ny });
          curX = nx;
          curY = ny;
        } else if (sop === 2) {
          i += 4;
          curX = buf[i++];
          curY = buf[i++];
        } else if (sop === 3) {
          i += 2;
          curX = buf[i++];
          curY = buf[i++];
        } else if (sop === 4) {
          if (curX !== startX || curY !== startY) {
            curPath.push({
              kind: 'line',
              x1: curX,
              y1: curY,
              x2: startX,
              y2: startY,
            });
            curX = startX;
            curY = startY;
          }
        } else {
          break;
        }
      }
    };

    const applyPaintOp = (paintOp: number) => {
      if (paintOp === OPS.stroke || paintOp === OPS.closeStroke) {
        flushStroke();
        curPath = [];
      } else if (paintOp === OPS.fill || paintOp === OPS.eoFill) {
        flushFill();
        curPath = [];
      } else if (
        paintOp === OPS.fillStroke ||
        paintOp === OPS.eoFillStroke ||
        paintOp === OPS.closeFillStroke ||
        paintOp === OPS.closeEOFillStroke
      ) {
        flushFill();
        flushStroke();
        curPath = [];
      } else if (paintOp === OPS.endPath) {
        curPath = [];
      }
    };

    for (let i = 0; i < opList.fnArray.length; i++) {
      const fn = opList.fnArray[i];
      const args = opList.argsArray[i];

      if (fn === OPS.save) {
        ctmStack.push([...ctm]);
        lwStack.push(lineWidth);
        dashStack.push(dashed);
        fillWhiteStack.push(fillIsWhite);
      } else if (fn === OPS.restore) {
        ctm = ctmStack.pop() ?? [1, 0, 0, 1, 0, 0];
        lineWidth = lwStack.pop() ?? 1;
        dashed = dashStack.pop() ?? false;
        fillIsWhite = fillWhiteStack.pop() ?? false;
      } else if (fn === OPS.transform) {
        ctm = mulMatrix(ctm, args as Matrix);
      } else if (fn === OPS.setLineWidth) {
        lineWidth = args[0];
      } else if (fn === OPS.setDash) {
        dashed = Array.isArray(args[0]) && args[0].length > 0;
      } else if (fn === OPS.setFillRGBColor || fn === OPS.setFillGray) {
        fillIsWhite = parseColorIsWhite(args);
      } else if (fn === OPS.setFillCMYKColor) {
        fillIsWhite =
          args.length >= 4 &&
          args.every((v: unknown) => typeof v === 'number' && v <= 0.04);
      } else if (fn === OPS.constructPath) {
        if (typeof args[0] === 'number') {
          // pdfjs-dist v5 format: args = [paintOp, [Float32Array | null], minMax]
          const paintOp = args[0] as number;
          const packed = args[1]?.[0];
          if (packed && packed.length > 0) {
            parseV5InterleavedPath(packed);
          }
          applyPaintOp(paintOp);
        } else if (Array.isArray(args[0])) {
          // pdfjs-dist v3/v4 format: args = [ops[], coords[]]
          parsePathOps(args[0], args[1]);
        }
      } else if (
        fn === OPS.stroke ||
        fn === OPS.closeStroke ||
        fn === OPS.fill ||
        fn === OPS.eoFill ||
        fn === OPS.fillStroke ||
        fn === OPS.eoFillStroke ||
        fn === OPS.closeFillStroke ||
        fn === OPS.closeEOFillStroke ||
        fn === OPS.endPath
      ) {
        applyPaintOp(fn);
      } else if (
        fn === OPS.paintImageXObject ||
        fn === OPS.paintInlineImageXObject
      ) {
        // Excel/PDF printers sometimes rasterize hairline table borders as thin 1x1 image strips
        const [ix1, iy1] = applyMatrix(ctm, 0, 0);
        const [ix2, iy2] = applyMatrix(ctm, 1, 1);
        const minX = Math.min(ix1, ix2);
        const maxX = Math.max(ix1, ix2);
        const minY = Math.min(toTopY(iy1), toTopY(iy2));
        const maxY = Math.max(toTopY(iy1), toTopY(iy2));
        const iw = maxX - minX;
        const ih = maxY - minY;
        if (iw <= 4 && ih > 2) {
          const cx = (minX + maxX) / 2;
          pushSeg(cx, minY, cx, maxY, 'fill-rect', iw, false);
        } else if (ih <= 4 && iw > 2) {
          const cy = (minY + maxY) / 2;
          pushSeg(minX, cy, maxX, cy, 'fill-rect', ih, false);
        } else {
          imageCount++;
        }
      }
    }

    // Merge colinear tiny dot runs (Excel dotted borders) into dashed segments
    if (tinyDots.length >= 6) {
      // Horizontal dot runs
      const byY = new Map<number, typeof tinyDots>();
      for (const d of tinyDots) {
        const key = Math.round(d.cy);
        const list = byY.get(key) ?? [];
        list.push(d);
        byY.set(key, list);
      }
      for (const list of byY.values()) {
        if (list.length < 6) continue;
        list.sort((a, b) => a.cx - b.cx);
        let runStart = list[0];
        let prev = list[0];
        let count = 1;
        for (let idx = 1; idx < list.length; idx++) {
          const cur = list[idx];
          if (cur.cx - prev.cx <= 5.0) {
            prev = cur;
            count++;
          } else {
            if (count >= 6 && prev.cx - runStart.cx >= 12) {
              pushSeg(runStart.cx, runStart.cy, prev.cx, prev.cy, 'fill-rect', runStart.h, true);
            }
            runStart = cur;
            prev = cur;
            count = 1;
          }
        }
        if (count >= 6 && prev.cx - runStart.cx >= 12) {
          pushSeg(runStart.cx, runStart.cy, prev.cx, prev.cy, 'fill-rect', runStart.h, true);
        }
      }

      // Vertical dot runs
      const byX = new Map<number, typeof tinyDots>();
      for (const d of tinyDots) {
        const key = Math.round(d.cx);
        const list = byX.get(key) ?? [];
        list.push(d);
        byX.set(key, list);
      }
      for (const list of byX.values()) {
        if (list.length < 6) continue;
        list.sort((a, b) => a.cy - b.cy);
        let runStart = list[0];
        let prev = list[0];
        let count = 1;
        for (let idx = 1; idx < list.length; idx++) {
          const cur = list[idx];
          if (cur.cy - prev.cy <= 5.0) {
            prev = cur;
            count++;
          } else {
            if (count >= 6 && prev.cy - runStart.cy >= 12) {
              pushSeg(runStart.cx, runStart.cy, prev.cx, prev.cy, 'fill-rect', runStart.w, true);
            }
            runStart = cur;
            prev = cur;
            count = 1;
          }
        }
        if (count >= 6 && prev.cy - runStart.cy >= 12) {
          pushSeg(runStart.cx, runStart.cy, prev.cx, prev.cy, 'fill-rect', runStart.w, true);
        }
      }
    }

    pages.push({
      pageIndex: p - 1,
      width: round2(pageWidth),
      height: round2(pageHeight),
      texts,
      segments,
      shadedRects,
      imageCount,
    });
  }

  await pdfDoc.destroy();
  return {
    pageCount: pages.length,
    pages,
  };
}
