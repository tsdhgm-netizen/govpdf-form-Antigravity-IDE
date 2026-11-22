import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { DetectedField, FieldType, Rect } from '../../core/schema.ts';

export type ToolMode =
  | 'select'
  | 'add_text'
  | 'add_comb'
  | 'add_checkbox'
  | 'add_circle';

export const FIELD_COLORS: Record<FieldType, { stroke: string; fill: string; label: string }> = {
  text: { stroke: '#1a66db', fill: 'rgba(26, 102, 219, 0.14)', label: 'テキスト' },
  comb: { stroke: '#7c3aed', fill: 'rgba(124, 58, 237, 0.14)', label: 'マス目(Comb)' },
  checkbox: { stroke: '#15803d', fill: 'rgba(21, 128, 61, 0.18)', label: 'チェック' },
  circle_choice: { stroke: '#ea580c', fill: 'rgba(234, 88, 12, 0.14)', label: '丸囲み選択' },
  signature: { stroke: '#dc2626', fill: 'rgba(220, 38, 38, 0.14)', label: '署名' },
};

type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

interface InteractionState {
  kind: 'move' | 'resize' | 'draw';
  fieldId?: string;
  handle?: ResizeHandle;
  startPt: { x: number; y: number };
  origField?: DetectedField;
  draftRect?: Rect;
}

interface PdfPageCanvasProps {
  pdfDoc: PDFDocumentProxy;
  pageIndex: number;
  pageWidth: number;
  pageHeight: number;
  zoom: number;
  fields: DetectedField[];
  selectedId: string | null;
  toolMode: ToolMode;
  onSelect: (id: string | null) => void;
  onUpdateField: (field: DetectedField, commitHistory: boolean) => void;
  onCreateField: (type: FieldType, rect: Rect) => void;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function scaleFieldWithRect(orig: DetectedField, nextRect: Rect): DetectedField {
  if (orig.type !== 'circle_choice' || !orig.options || orig.options.length === 0) {
    return { ...orig, rect: nextRect, source: 'manual' };
  }
  const sx = orig.rect.width > 0 ? nextRect.width / orig.rect.width : 1;
  const sy = orig.rect.height > 0 ? nextRect.height / orig.rect.height : 1;
  const options = orig.options.map((opt) => ({
    ...opt,
    rect: {
      x: round2(nextRect.x + (opt.rect.x - orig.rect.x) * sx),
      y: round2(nextRect.y + (opt.rect.y - orig.rect.y) * sy),
      width: round2(Math.max(6, opt.rect.width * sx)),
      height: round2(Math.max(6, opt.rect.height * sy)),
    },
  }));
  return { ...orig, rect: nextRect, options, source: 'manual' };
}

export function PdfPageCanvas({
  pdfDoc,
  pageIndex,
  pageWidth,
  pageHeight,
  zoom,
  fields,
  selectedId,
  toolMode,
  onSelect,
  onUpdateField,
  onCreateField,
}: PdfPageCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [interaction, setInteraction] = useState<InteractionState | null>(null);

  const displayW = Math.round(pageWidth * zoom);
  const displayH = Math.round(pageHeight * zoom);

  // Render PDF page onto <canvas> at HiDPI resolution
  useEffect(() => {
    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<void> } | null = null;

    async function render() {
      const page = await pdfDoc.getPage(pageIndex + 1);
      if (cancelled || !canvasRef.current) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      const viewport = page.getViewport({ scale: zoom * dpr });
      const canvas = canvasRef.current;
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      canvas.style.width = `${displayW}px`;
      canvas.style.height = `${displayH}px`;

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      renderTask = page.render({
        canvasContext: ctx,
        canvas,
        viewport,
      });

      try {
        await renderTask.promise;
      } catch (err: unknown) {
        if (
          err &&
          typeof err === 'object' &&
          'name' in err &&
          err.name === 'RenderingCancelledException'
        ) {
          return;
        }
        throw err;
      }
    }

    render();

    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [pdfDoc, pageIndex, zoom, displayW, displayH]);

  const toPdfPoint = (clientX: number, clientY: number) => {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const r = svg.getBoundingClientRect();
    const x = ((clientX - r.left) / r.width) * pageWidth;
    const y = ((clientY - r.top) / r.height) * pageHeight;
    return {
      x: clamp(x, 0, pageWidth),
      y: clamp(y, 0, pageHeight),
    };
  };

  const handleSvgPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    const pt = toPdfPoint(e.clientX, e.clientY);

    if (toolMode === 'select') {
      onSelect(null);
      return;
    }

    e.currentTarget.setPointerCapture(e.pointerId);
    setInteraction({
      kind: 'draw',
      startPt: pt,
      draftRect: { x: round2(pt.x), y: round2(pt.y), width: 0, height: 0 },
    });
  };

  const startMove = (e: React.PointerEvent, field: DetectedField) => {
    if (e.button !== 0 || toolMode !== 'select') return;
    e.stopPropagation();
    onSelect(field.id);
    svgRef.current?.setPointerCapture(e.pointerId);
    setInteraction({
      kind: 'move',
      fieldId: field.id,
      startPt: toPdfPoint(e.clientX, e.clientY),
      origField: structuredClone(field),
    });
  };

  const startResize = (
    e: React.PointerEvent,
    field: DetectedField,
    handle: ResizeHandle,
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    svgRef.current?.setPointerCapture(e.pointerId);
    setInteraction({
      kind: 'resize',
      fieldId: field.id,
      handle,
      startPt: toPdfPoint(e.clientX, e.clientY),
      origField: structuredClone(field),
    });
  };

  const handleSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!interaction) return;
    const pt = toPdfPoint(e.clientX, e.clientY);
    const dx = pt.x - interaction.startPt.x;
    const dy = pt.y - interaction.startPt.y;

    if (interaction.kind === 'move' && interaction.origField) {
      const orig = interaction.origField;
      const nx = clamp(orig.rect.x + dx, 0, pageWidth - orig.rect.width);
      const ny = clamp(orig.rect.y + dy, 0, pageHeight - orig.rect.height);
      const nextRect: Rect = {
        x: round2(nx),
        y: round2(ny),
        width: orig.rect.width,
        height: orig.rect.height,
      };
      onUpdateField(scaleFieldWithRect(orig, nextRect), false);
    } else if (
      interaction.kind === 'resize' &&
      interaction.origField &&
      interaction.handle
    ) {
      const orig = interaction.origField;
      const h = interaction.handle;
      let x1 = orig.rect.x;
      let y1 = orig.rect.y;
      let x2 = orig.rect.x + orig.rect.width;
      let y2 = orig.rect.y + orig.rect.height;
      const minSize = 8;

      if (h.includes('w')) x1 = clamp(orig.rect.x + dx, 0, x2 - minSize);
      if (h.includes('e')) x2 = clamp(orig.rect.x + orig.rect.width + dx, x1 + minSize, pageWidth);
      if (h.includes('n')) y1 = clamp(orig.rect.y + dy, 0, y2 - minSize);
      if (h.includes('s')) y2 = clamp(orig.rect.y + orig.rect.height + dy, y1 + minSize, pageHeight);

      const nextRect: Rect = {
        x: round2(x1),
        y: round2(y1),
        width: round2(x2 - x1),
        height: round2(y2 - y1),
      };
      onUpdateField(scaleFieldWithRect(orig, nextRect), false);
    } else if (interaction.kind === 'draw') {
      const x1 = Math.min(interaction.startPt.x, pt.x);
      const y1 = Math.min(interaction.startPt.y, pt.y);
      const x2 = Math.max(interaction.startPt.x, pt.x);
      const y2 = Math.max(interaction.startPt.y, pt.y);
      setInteraction({
        ...interaction,
        draftRect: {
          x: round2(x1),
          y: round2(y1),
          width: round2(x2 - x1),
          height: round2(y2 - y1),
        },
      });
    }
  };

  const handleSvgPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!interaction) return;
    if (svgRef.current?.hasPointerCapture(e.pointerId)) {
      svgRef.current.releasePointerCapture(e.pointerId);
    }

    if (interaction.kind === 'move' || interaction.kind === 'resize') {
      const current = fields.find((f) => f.id === interaction.fieldId);
      if (current) onUpdateField(current, true);
    } else if (interaction.kind === 'draw' && interaction.draftRect) {
      const r = interaction.draftRect;
      const typeMap: Record<Exclude<ToolMode, 'select'>, FieldType> = {
        add_text: 'text',
        add_comb: 'comb',
        add_checkbox: 'checkbox',
        add_circle: 'circle_choice',
      };
      if (toolMode !== 'select') {
        const fieldType = typeMap[toolMode];
        // Support click-to-place default size when user clicks without dragging
        if (r.width < 6 && r.height < 6) {
          if (fieldType === 'checkbox') {
            onCreateField('checkbox', {
              x: round2(clamp(r.x - 5.5, 0, pageWidth - 11)),
              y: round2(clamp(r.y - 5.5, 0, pageHeight - 11)),
              width: 11,
              height: 11,
            });
          } else if (fieldType === 'circle_choice') {
            onCreateField('circle_choice', {
              x: round2(clamp(r.x - 14, 0, pageWidth - 28)),
              y: round2(clamp(r.y - 7, 0, pageHeight - 14)),
              width: 28,
              height: 14,
            });
          } else if (fieldType === 'comb') {
            onCreateField('comb', {
              x: round2(clamp(r.x, 0, pageWidth - 96)),
              y: round2(clamp(r.y - 10, 0, pageHeight - 20)),
              width: 96,
              height: 20,
            });
          } else {
            onCreateField('text', {
              x: round2(clamp(r.x, 0, pageWidth - 120)),
              y: round2(clamp(r.y - 8, 0, pageHeight - 16)),
              width: 120,
              height: 16,
            });
          }
        } else if (r.width >= 6 && r.height >= 6) {
          onCreateField(fieldType, r);
        }
      }
    }

    setInteraction(null);
  };

  const handlePositions = (r: Rect): Array<{ key: ResizeHandle; x: number; y: number; cursor: string }> => [
    { key: 'nw', x: r.x, y: r.y, cursor: 'nwse-resize' },
    { key: 'n', x: r.x + r.width / 2, y: r.y, cursor: 'ns-resize' },
    { key: 'ne', x: r.x + r.width, y: r.y, cursor: 'nesw-resize' },
    { key: 'e', x: r.x + r.width, y: r.y + r.height / 2, cursor: 'ew-resize' },
    { key: 'se', x: r.x + r.width, y: r.y + r.height, cursor: 'nwse-resize' },
    { key: 's', x: r.x + r.width / 2, y: r.y + r.height, cursor: 'ns-resize' },
    { key: 'sw', x: r.x, y: r.y + r.height, cursor: 'nesw-resize' },
    { key: 'w', x: r.x, y: r.y + r.height / 2, cursor: 'ew-resize' },
  ];

  const handleSize = Math.max(4, 6 / zoom);

  return (
    <div
      className="pdf-stage-wrap"
      style={{ width: displayW, height: displayH }}
    >
      <canvas ref={canvasRef} className="pdf-stage-canvas" />
      <svg
        ref={svgRef}
        className="pdf-stage-svg"
        viewBox={`0 0 ${pageWidth} ${pageHeight}`}
        style={{ cursor: toolMode === 'select' ? 'default' : 'crosshair' }}
        onPointerDown={handleSvgPointerDown}
        onPointerMove={handleSvgPointerMove}
        onPointerUp={handleSvgPointerUp}
      >
        {fields.map((f) => {
          const style = FIELD_COLORS[f.type];
          const isSelected = f.id === selectedId;
          const sw = (isSelected ? 1.8 : 1.0) / zoom;

          return (
            <g
              key={f.id}
              onPointerDown={(e) => startMove(e, f)}
              style={{ cursor: toolMode === 'select' ? 'move' : 'crosshair' }}
            >
              {f.type === 'circle_choice' && f.options && f.options.length > 0 ? (
                <>
                  {/* Outer bounding hit area */}
                  <rect
                    x={f.rect.x}
                    y={f.rect.y}
                    width={f.rect.width}
                    height={f.rect.height}
                    fill="transparent"
                    stroke={isSelected ? style.stroke : 'none'}
                    strokeDasharray={`${3 / zoom} ${2 / zoom}`}
                    strokeWidth={sw}
                  />
                  {f.options.map((opt, idx) => (
                    <ellipse
                      key={`${f.id}_opt_${idx}`}
                      cx={opt.rect.x + opt.rect.width / 2}
                      cy={opt.rect.y + opt.rect.height / 2}
                      rx={opt.rect.width / 2}
                      ry={opt.rect.height / 2}
                      fill={style.fill}
                      stroke={style.stroke}
                      strokeWidth={sw}
                    />
                  ))}
                </>
              ) : (
                <>
                  <rect
                    x={f.rect.x}
                    y={f.rect.y}
                    width={f.rect.width}
                    height={f.rect.height}
                    fill={style.fill}
                    stroke={style.stroke}
                    strokeWidth={sw}
                  />
                  {/* Comb slot divider preview lines */}
                  {f.type === 'comb' && f.combCount && f.combCount > 1 && (
                    <>
                      {Array.from({ length: f.combCount - 1 }, (_, i) => {
                        const gx = f.rect.x + (f.rect.width * (i + 1)) / f.combCount!;
                        return (
                          <line
                            key={i}
                            x1={gx}
                            y1={f.rect.y}
                            x2={gx}
                            y2={f.rect.y + f.rect.height}
                            stroke={style.stroke}
                            strokeWidth={0.7 / zoom}
                            strokeDasharray={`${2 / zoom} ${2 / zoom}`}
                          />
                        );
                      })}
                    </>
                  )}
                </>
              )}

              {/* Resize handles on selected field */}
              {isSelected &&
                toolMode === 'select' &&
                handlePositions(f.rect).map((hp) => (
                  <rect
                    key={hp.key}
                    x={hp.x - handleSize / 2}
                    y={hp.y - handleSize / 2}
                    width={handleSize}
                    height={handleSize}
                    fill="#ffffff"
                    stroke={style.stroke}
                    strokeWidth={1.2 / zoom}
                    style={{ cursor: hp.cursor }}
                    onPointerDown={(e) => startResize(e, f, hp.key)}
                  />
                ))}
            </g>
          );
        })}

        {/* Draft rectangle while drawing a new field */}
        {interaction?.kind === 'draw' && interaction.draftRect && (
          <rect
            x={interaction.draftRect.x}
            y={interaction.draftRect.y}
            width={interaction.draftRect.width}
            height={interaction.draftRect.height}
            fill="rgba(26, 102, 219, 0.2)"
            stroke="#1a66db"
            strokeWidth={1.4 / zoom}
            strokeDasharray={`${4 / zoom} ${2 / zoom}`}
          />
        )}
      </svg>
    </div>
  );
}
