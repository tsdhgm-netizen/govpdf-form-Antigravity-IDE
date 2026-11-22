import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { pdfjsLib } from './pdfjs-setup.ts';
import {
  DETECTOR_REGISTRY,
  getDetectorById,
  type DetectorId,
} from '../core/detector.ts';
import { applyFieldsToPdf } from '../core/acroform-writer.ts';
import type {
  DetectedField,
  FieldType,
  FormDocumentSchema,
  Rect,
} from '../core/schema.ts';
import { PdfPageCanvas, type ToolMode } from './components/PdfPageCanvas.tsx';
import { FieldInspector } from './components/FieldInspector.tsx';

function downloadBlob(bytes: Uint8Array | string, fileName: string, mime: string) {
  const part =
    typeof bytes === 'string'
      ? bytes
      : new Uint8Array(bytes).buffer;
  const blob = new Blob([part], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function App() {
  const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(null);
  const [pdfFileName, setPdfFileName] = useState<string>('');
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [schema, setSchema] = useState<FormDocumentSchema | null>(null);
  const [historyPast, setHistoryPast] = useState<FormDocumentSchema[]>([]);
  const [historyFuture, setHistoryFuture] = useState<FormDocumentSchema[]>([]);

  const [detectorId, setDetectorId] = useState<DetectorId>('geometry');
  const [includeOfficePages, setIncludeOfficePages] = useState(false);
  const [pageIndex, setPageIndex] = useState(0);
  const [zoom, setZoom] = useState(1.25);
  const [toolMode, setToolMode] = useState<ToolMode>('select');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);

  const pdfInputRef = useRef<HTMLInputElement | null>(null);
  const jsonInputRef = useRef<HTMLInputElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  const runDetection = useCallback(
    async (
      bytes: Uint8Array,
      fileName: string,
      engineId: DetectorId,
      includeOffice: boolean,
    ) => {
      const detector = getDetectorById(engineId);
      setBusyMessage(`${detector.label} で解析中...`);
      try {
        const result = await detector.detect(bytes, {
          fileName,
          includeOfficePages: includeOffice,
          onProgress: (p) => setBusyMessage(p.message),
        });
        setSchema(result);
        setHistoryPast([]);
        setHistoryFuture([]);
        setSelectedId(null);
        showToast(
          `${result.fields.length}件の入力フィールドを自動検出しました（${result.detector.elapsedMs}ms）`,
        );
      } catch (err) {
        console.error(err);
        showToast(`解析エラー: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyMessage(null);
      }
    },
    [showToast],
  );

  const loadPdfFile = useCallback(
    async (file: File) => {
      if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
        showToast('PDFファイルを選択してください');
        return;
      }
      setBusyMessage('PDFを読み込み中...');
      try {
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const doc = await pdfjsLib.getDocument({
          data: bytes.slice(),
          useSystemFonts: true,
        }).promise;

        setPdfDoc((prev) => {
          prev?.destroy();
          return doc;
        });
        setPdfBytes(bytes);
        setPdfFileName(file.name);
        setPageIndex(0);
        setToolMode('select');

        // Auto-fit zoom for landscape vs portrait pages
        const firstPage = await doc.getPage(1);
        const vp = firstPage.getViewport({ scale: 1 });
        setZoom(vp.width > 700 ? 1.0 : 1.25);

        await runDetection(bytes, file.name, detectorId, includeOfficePages);
      } catch (err) {
        console.error(err);
        setBusyMessage(null);
        showToast(`PDF読み込み失敗: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [detectorId, includeOfficePages, runDetection, showToast],
  );

  const commitSchema = useCallback((next: FormDocumentSchema) => {
    setSchema((prev) => {
      if (prev) {
        setHistoryPast((past) => [...past.slice(-39), prev]);
        setHistoryFuture([]);
      }
      return next;
    });
  }, []);

  const handleUpdateField = useCallback(
    (updated: DetectedField, commitHistory: boolean) => {
      if (commitHistory) {
        setSchema((prev) => {
          if (!prev) return prev;
          setHistoryPast((past) => [...past.slice(-39), prev]);
          setHistoryFuture([]);
          return {
            ...prev,
            fields: prev.fields.map((f) => (f.id === updated.id ? updated : f)),
          };
        });
      } else {
        setSchema((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            fields: prev.fields.map((f) => (f.id === updated.id ? updated : f)),
          };
        });
      }
    },
    [],
  );

  const handleCreateField = useCallback(
    (type: FieldType, rect: Rect) => {
      if (!schema) return;
      const id = `p${pageIndex + 1}_manual_${Date.now().toString(36)}`;
      const newField: DetectedField = {
        id,
        pageIndex,
        type,
        rect,
        label:
          type === 'comb'
            ? 'マス目入力'
            : type === 'checkbox'
              ? 'チェック'
              : type === 'circle_choice'
                ? '選択肢'
                : '手動入力欄',
        source: 'manual',
        confidence: 1,
        rule: 'manual_draw',
        ...(type === 'comb' ? { combCount: 6, fontSize: 12 } : {}),
        ...(type === 'text' ? { multiline: rect.height >= 36, fontSize: 10.5 } : {}),
        ...(type === 'circle_choice'
          ? { options: [{ label: '選択肢', rect: { ...rect } }] }
          : {}),
      };
      commitSchema({
        ...schema,
        fields: [...schema.fields, newField],
      });
      setSelectedId(id);
      setToolMode('select');
    },
    [schema, pageIndex, commitSchema],
  );

  const handleDeleteField = useCallback(
    (id: string) => {
      if (!schema) return;
      commitSchema({
        ...schema,
        fields: schema.fields.filter((f) => f.id !== id),
      });
      if (selectedId === id) setSelectedId(null);
    },
    [schema, selectedId, commitSchema],
  );

  const handleDuplicateField = useCallback(
    (id: string) => {
      if (!schema) return;
      const orig = schema.fields.find((f) => f.id === id);
      if (!orig) return;
      const copy: DetectedField = structuredClone(orig);
      copy.id = `${orig.id}_copy_${Date.now().toString(36).slice(-3)}`;
      copy.source = 'manual';
      copy.rect.y = Math.round((copy.rect.y + 14) * 100) / 100;
      if (copy.options) {
        copy.options = copy.options.map((o) => ({
          ...o,
          rect: { ...o.rect, y: Math.round((o.rect.y + 14) * 100) / 100 },
        }));
      }
      commitSchema({
        ...schema,
        fields: [...schema.fields, copy],
      });
      setSelectedId(copy.id);
    },
    [schema, commitSchema],
  );

  const handleUndo = useCallback(() => {
    setHistoryPast((past) => {
      if (past.length === 0 || !schema) return past;
      const prev = past[past.length - 1];
      setHistoryFuture((fut) => [schema, ...fut.slice(0, 39)]);
      setSchema(prev);
      return past.slice(0, -1);
    });
  }, [schema]);

  const handleRedo = useCallback(() => {
    setHistoryFuture((fut) => {
      if (fut.length === 0 || !schema) return fut;
      const next = fut[0];
      setHistoryPast((past) => [...past.slice(-39), schema]);
      setSchema(next);
      return fut.slice(1);
    });
  }, [schema]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (e.key === 'Escape') {
        setToolMode('select');
        setSelectedId(null);
        return;
      }
      if (!selectedId || !schema) return;
      const sel = schema.fields.find((f) => f.id === selectedId);
      if (!sel) return;

      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        handleDeleteField(selectedId);
        return;
      }

      const step = e.shiftKey ? 5 : 1;
      let dx = 0;
      let dy = 0;
      if (e.key === 'ArrowLeft') dx = -step;
      else if (e.key === 'ArrowRight') dx = step;
      else if (e.key === 'ArrowUp') dy = -step;
      else if (e.key === 'ArrowDown') dy = step;
      else return;

      e.preventDefault();
      const moved: DetectedField = {
        ...sel,
        source: 'manual',
        rect: {
          ...sel.rect,
          x: Math.max(0, Math.round((sel.rect.x + dx) * 100) / 100),
          y: Math.max(0, Math.round((sel.rect.y + dy) * 100) / 100),
        },
        ...(sel.options
          ? {
              options: sel.options.map((o) => ({
                ...o,
                rect: {
                  ...o.rect,
                  x: Math.max(0, Math.round((o.rect.x + dx) * 100) / 100),
                  y: Math.max(0, Math.round((o.rect.y + dy) * 100) / 100),
                },
              })),
            }
          : {}),
      };
      handleUpdateField(moved, true);
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedId, schema, handleDeleteField, handleUpdateField, handleUndo, handleRedo]);

  const handleExportAcroForm = async () => {
    if (!pdfBytes || !schema) return;
    setBusyMessage('AcroForm PDF を生成中...');
    try {
      const outBytes = await applyFieldsToPdf(pdfBytes, schema, {
        useJapaneseCidFont: true,
        defaultFontSize: 0,
        highlightFields: false,
      });
      const base = pdfFileName.replace(/\.pdf$/i, '') || 'form';
      downloadBlob(outBytes, `${base}_acroform.pdf`, 'application/pdf');
      showToast(`${base}_acroform.pdf をダウンロードしました`);
    } catch (err) {
      console.error(err);
      showToast(`PDF出力失敗: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyMessage(null);
    }
  };

  const handleExportJson = () => {
    if (!schema) return;
    const base = pdfFileName.replace(/\.pdf$/i, '') || 'form';
    downloadBlob(
      JSON.stringify(schema, null, 2),
      `${base}_fields.json`,
      'application/json',
    );
    showToast(`${base}_fields.json を保存しました`);
  };

  const handleImportJson = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as FormDocumentSchema;
      if (parsed.schemaVersion !== '1.0' || !Array.isArray(parsed.fields)) {
        throw new Error('fields.json 形式ではありません');
      }
      if (schema && parsed.document?.sha256 && parsed.document.sha256 !== schema.document.sha256) {
        showToast('注意: 別のPDFから作成されたJSONです（座標を確認してください）');
      } else {
        showToast(`fields.json を読み込みました（${parsed.fields.length}件）`);
      }
      commitSchema({
        ...parsed,
        pages: schema ? schema.pages : parsed.pages,
      });
      setSelectedId(null);
    } catch (err) {
      showToast(`JSON読込エラー: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const currentPageMeta = schema?.pages[pageIndex] ?? null;
  const pageFields = useMemo(
    () => (schema ? schema.fields.filter((f) => f.pageIndex === pageIndex) : []),
    [schema, pageIndex],
  );
  const selectedField = useMemo(
    () => (schema && selectedId ? schema.fields.find((f) => f.id === selectedId) ?? null : null),
    [schema, selectedId],
  );

  return (
    <div
      className="app-shell"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDraggingFile(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDraggingFile(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDraggingFile(false);
        const file = e.dataTransfer.files?.[0];
        if (file) loadPdfFile(file);
      }}
    >
      {/* Hidden file inputs */}
      <input
        ref={pdfInputRef}
        type="file"
        accept="application/pdf,.pdf"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) loadPdfFile(f);
          e.target.value = '';
        }}
      />
      <input
        ref={jsonInputRef}
        type="file"
        accept="application/json,.json"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleImportJson(f);
          e.target.value = '';
        }}
      />

      {/* Top Toolbar */}
      <header className="topbar">
        <div className="brand">
          <span>govpdf-form</span>
          <span className="brand-badge">完全ローカル処理</span>
        </div>

        <button
          type="button"
          className="btn"
          onClick={() => pdfInputRef.current?.click()}
        >
          PDFを開く
        </button>

        <div className="toolbar-group">
          <select
            className="select"
            value={detectorId}
            onChange={(e) => {
              const nextId = e.target.value as DetectorId;
              setDetectorId(nextId);
              if (pdfBytes) {
                runDetection(pdfBytes, pdfFileName, nextId, includeOfficePages);
              }
            }}
            title="入力フィールド検出エンジン"
          >
            {DETECTOR_REGISTRY.map((d) => (
              <option key={d.id} value={d.id} disabled={!d.available}>
                {d.label}
              </option>
            ))}
          </select>

          <label className="checkbox-label" title="【市使用欄】などの自治体記入ページも検出対象に含める">
            <input
              type="checkbox"
              checked={includeOfficePages}
              onChange={(e) => {
                const next = e.target.checked;
                setIncludeOfficePages(next);
                if (pdfBytes) {
                  runDetection(pdfBytes, pdfFileName, detectorId, next);
                }
              }}
            />
            市使用欄も含める
          </label>

          <button
            type="button"
            className="btn btn-sm"
            disabled={!pdfBytes || Boolean(busyMessage)}
            onClick={() => {
              if (pdfBytes) runDetection(pdfBytes, pdfFileName, detectorId, includeOfficePages);
            }}
          >
            再検出
          </button>
        </div>

        <div className="toolbar-spacer" />

        <div className="toolbar-group">
          <button
            type="button"
            className="btn btn-sm"
            disabled={!schema}
            onClick={() => jsonInputRef.current?.click()}
          >
            JSON読込
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={!schema}
            onClick={handleExportJson}
          >
            JSON保存
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!pdfBytes || !schema || Boolean(busyMessage)}
            onClick={handleExportAcroForm}
          >
            AcroForm PDF 出力
          </button>
        </div>
      </header>

      {/* Secondary Tool & Page Bar */}
      {schema && (
        <div className="subbar">
          <div className="page-tabs">
            {schema.pages.map((p) => (
              <button
                key={p.pageIndex}
                type="button"
                className={`page-tab ${p.pageIndex === pageIndex ? 'active' : ''}`}
                onClick={() => {
                  setPageIndex(p.pageIndex);
                  setSelectedId(null);
                }}
              >
                P{p.pageIndex + 1}
                {p.skipped && <span className="page-tab-skip">スキップ</span>}
              </button>
            ))}
          </div>

          <div className="toolbar-group">
            {(
              [
                ['select', '選択・移動'],
                ['add_text', '+ テキスト'],
                ['add_comb', '+ マス目'],
                ['add_checkbox', '+ チェック'],
                ['add_circle', '+ 丸囲み'],
              ] as Array<[ToolMode, string]>
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className={`btn btn-sm ${toolMode === mode ? 'btn-active' : ''}`}
                onClick={() => setToolMode(mode)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="toolbar-group">
            <button
              type="button"
              className="btn btn-sm"
              disabled={historyPast.length === 0}
              onClick={handleUndo}
              title="元に戻す (Ctrl+Z)"
            >
              戻す
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={historyFuture.length === 0}
              onClick={handleRedo}
              title="やり直す (Ctrl+Y)"
            >
              進む
            </button>
          </div>

          <div className="toolbar-spacer" />

          <div className="toolbar-group">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setZoom((z) => Math.max(0.5, Math.round((z - 0.15) * 100) / 100))}
            >
              −
            </button>
            <span style={{ minWidth: 44, textAlign: 'center', fontWeight: 600 }}>
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setZoom((z) => Math.min(2.5, Math.round((z + 0.15) * 100) / 100))}
            >
              ＋
            </button>
          </div>
        </div>
      )}

      {/* Main Workspace */}
      <div className="workspace">
        <main className="canvas-pane">
          {!pdfDoc || !schema || !currentPageMeta ? (
            <div className={`dropzone ${isDraggingFile ? 'dragging' : ''}`}>
              <h2>行政PDFをここにドラッグ＆ドロップ</h2>
              <p>
                入力欄のない申請書PDFから、罫線・マス目・チェックボックス・丸囲み選択肢を自動検出し、
                <br />
                プレビュー上で微調整してから AcroForm 付きPDFとして保存できます。
              </p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => pdfInputRef.current?.click()}
              >
                PDFファイルを選択
              </button>
              <div>
                <span className="privacy-note">
                  PDF本体はブラウザ内のみで処理され、外部サーバーには一切送信されません
                </span>
              </div>
            </div>
          ) : (
            <>
              {currentPageMeta.skipped && (
                <div className="skipped-banner">
                  <span>
                    このページは「{currentPageMeta.skipReason ?? '市使用欄'}」として自動スキップされています。
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setIncludeOfficePages(true);
                      if (pdfBytes) runDetection(pdfBytes, pdfFileName, detectorId, true);
                    }}
                  >
                    このページも検出する
                  </button>
                </div>
              )}

              <PdfPageCanvas
                pdfDoc={pdfDoc}
                pageIndex={pageIndex}
                pageWidth={currentPageMeta.width}
                pageHeight={currentPageMeta.height}
                zoom={zoom}
                fields={pageFields}
                selectedId={selectedId}
                toolMode={toolMode}
                onSelect={setSelectedId}
                onUpdateField={handleUpdateField}
                onCreateField={handleCreateField}
              />
            </>
          )}
        </main>

        {schema && (
          <FieldInspector
            schema={schema}
            pageIndex={pageIndex}
            pageFields={pageFields}
            selectedField={selectedField}
            onSelect={setSelectedId}
            onUpdateField={handleUpdateField}
            onDeleteField={handleDeleteField}
            onDuplicateField={handleDuplicateField}
          />
        )}
      </div>

      {busyMessage && <div className="toast">{busyMessage}</div>}
      {!busyMessage && toast && <div className="toast">{toast}</div>}
    </div>
  );
}
