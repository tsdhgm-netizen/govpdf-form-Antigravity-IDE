import type { DetectedField, FieldType, FormDocumentSchema } from '../../core/schema.ts';
import { FIELD_COLORS } from './PdfPageCanvas.tsx';

interface FieldInspectorProps {
  schema: FormDocumentSchema;
  pageIndex: number;
  pageFields: DetectedField[];
  selectedField: DetectedField | null;
  onSelect: (id: string | null) => void;
  onUpdateField: (field: DetectedField, commitHistory: boolean) => void;
  onDeleteField: (id: string) => void;
  onDuplicateField: (id: string) => void;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function FieldInspector({
  schema,
  pageIndex,
  pageFields,
  selectedField,
  onSelect,
  onUpdateField,
  onDeleteField,
  onDuplicateField,
}: FieldInspectorProps) {
  const counts: Record<FieldType, number> = {
    text: 0,
    comb: 0,
    checkbox: 0,
    circle_choice: 0,
    signature: 0,
  };
  for (const f of schema.fields) counts[f.type]++;

  const updateSelected = (patch: Partial<DetectedField>) => {
    if (!selectedField) return;
    onUpdateField({ ...selectedField, ...patch, source: 'manual' }, true);
  };

  const updateRectCoord = (key: 'x' | 'y' | 'width' | 'height', value: number) => {
    if (!selectedField || !Number.isFinite(value)) return;
    const nextVal = key === 'width' || key === 'height' ? Math.max(6, value) : Math.max(0, value);
    onUpdateField(
      {
        ...selectedField,
        rect: { ...selectedField.rect, [key]: round2(nextVal) },
        source: 'manual',
      },
      true,
    );
  };

  const changeFieldType = (nextType: FieldType) => {
    if (!selectedField) return;
    const next: DetectedField = {
      ...selectedField,
      type: nextType,
      source: 'manual',
    };
    if (nextType === 'comb' && !next.combCount) {
      next.combCount = 6;
    }
    if (nextType === 'circle_choice' && (!next.options || next.options.length === 0)) {
      next.options = [{ label: selectedField.label || '選択肢1', rect: { ...selectedField.rect } }];
    }
    onUpdateField(next, true);
  };

  return (
    <aside className="sidebar">
      {/* Summary */}
      <div className="sidebar-section">
        <div className="sidebar-title">
          <span>検出サマリー</span>
          <span style={{ fontWeight: 500, textTransform: 'none' }}>
            {schema.detector.name} / {schema.detector.elapsedMs}ms
          </span>
        </div>
        <div className="stat-grid">
          <div className="stat-card">
            <div className="stat-label">全フィールド</div>
            <div className="stat-value">{schema.fields.length}</div>
          </div>
          <div className="stat-card">
            <div className="stat-label">表示ページ (P{pageIndex + 1})</div>
            <div className="stat-value">{pageFields.length}</div>
          </div>
        </div>
        <div className="legend" style={{ marginTop: 8, flexWrap: 'wrap' }}>
          {(Object.keys(FIELD_COLORS) as FieldType[])
            .filter((t) => counts[t] > 0 || t !== 'signature')
            .map((t) => (
              <span key={t} className="legend-item">
                <span className="type-dot" style={{ background: FIELD_COLORS[t].stroke }} />
                {FIELD_COLORS[t].label}: {counts[t]}
              </span>
            ))}
        </div>
        <div style={{ marginTop: 6, fontSize: 11, color: 'var(--text-muted)' }}>
          SHA-256: <code>{schema.document.sha256.slice(0, 12)}…</code>
        </div>
      </div>

      {/* Selected field properties */}
      <div className="sidebar-section" style={{ maxHeight: '46%', overflowY: 'auto' }}>
        <div className="sidebar-title">
          <span>選択フィールド編集</span>
          {selectedField && (
            <span style={{ fontSize: 11, fontWeight: 500, textTransform: 'none' }}>
              {selectedField.source}
            </span>
          )}
        </div>

        {!selectedField ? (
          <div style={{ color: 'var(--text-muted)', fontSize: 12, lineHeight: 1.5 }}>
            キャンバス上の枠をクリックして選択・ドラッグ移動・四隅リサイズできます。
            <br />
            <kbd>↑↓←→</kbd> 1pt微調整 / <kbd>Del</kbd> 削除 / <kbd>Ctrl+Z</kbd> 元に戻す
          </div>
        ) : (
          <div className="form-grid">
            <div className="form-row">
              <label>ラベル / 項目名</label>
              <input
                className="input"
                type="text"
                value={selectedField.label ?? ''}
                onChange={(e) => updateSelected({ label: e.target.value })}
              />
            </div>

            <div className="form-row">
              <label>種別</label>
              <select
                className="select"
                value={selectedField.type}
                onChange={(e) => changeFieldType(e.target.value as FieldType)}
              >
                <option value="text">テキスト入力 (text)</option>
                <option value="comb">均等マス目 (comb)</option>
                <option value="checkbox">チェックボックス (checkbox)</option>
                <option value="circle_choice">丸囲み選択 (circle_choice)</option>
                <option value="signature">署名 (signature)</option>
              </select>
            </div>

            <div className="form-row">
              <label>位置・サイズ (pt)</label>
              <div className="coords-grid">
                <div>
                  <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>X</span>
                  <input
                    className="input"
                    type="number"
                    step={0.5}
                    value={selectedField.rect.x}
                    onChange={(e) => updateRectCoord('x', Number(e.target.value))}
                  />
                </div>
                <div>
                  <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>Y</span>
                  <input
                    className="input"
                    type="number"
                    step={0.5}
                    value={selectedField.rect.y}
                    onChange={(e) => updateRectCoord('y', Number(e.target.value))}
                  />
                </div>
                <div>
                  <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>幅</span>
                  <input
                    className="input"
                    type="number"
                    step={0.5}
                    value={selectedField.rect.width}
                    onChange={(e) => updateRectCoord('width', Number(e.target.value))}
                  />
                </div>
                <div>
                  <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>高</span>
                  <input
                    className="input"
                    type="number"
                    step={0.5}
                    value={selectedField.rect.height}
                    onChange={(e) => updateRectCoord('height', Number(e.target.value))}
                  />
                </div>
              </div>
            </div>

            {selectedField.type === 'text' && (
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={Boolean(selectedField.multiline)}
                    onChange={(e) => updateSelected({ multiline: e.target.checked })}
                  />
                  複数行
                </label>
                <select
                  className="select"
                  value={selectedField.align ?? 'left'}
                  onChange={(e) =>
                    updateSelected({ align: e.target.value as 'left' | 'center' | 'right' })
                  }
                >
                  <option value="left">左寄せ</option>
                  <option value="center">中央寄せ</option>
                  <option value="right">右寄せ</option>
                </select>
                <input
                  className="input"
                  style={{ width: 68 }}
                  type="number"
                  min={0}
                  max={36}
                  step={0.5}
                  placeholder="pt"
                  title="フォントサイズ (0=自動)"
                  value={selectedField.fontSize ?? 0}
                  onChange={(e) => updateSelected({ fontSize: Number(e.target.value) })}
                />
              </div>
            )}

            {selectedField.type === 'comb' && (
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <div className="form-row" style={{ flex: 1 }}>
                  <label>桁数 (combCount)</label>
                  <input
                    className="input"
                    type="number"
                    min={2}
                    max={30}
                    value={selectedField.combCount ?? 6}
                    onChange={(e) =>
                      updateSelected({ combCount: Math.max(2, Number(e.target.value) || 2) })
                    }
                  />
                </div>
                <div className="form-row" style={{ width: 84 }}>
                  <label>文字サイズ</label>
                  <input
                    className="input"
                    type="number"
                    min={0}
                    max={36}
                    step={0.5}
                    value={selectedField.fontSize ?? 12}
                    onChange={(e) => updateSelected({ fontSize: Number(e.target.value) })}
                  />
                </div>
              </div>
            )}

            {selectedField.type === 'circle_choice' && selectedField.options && (
              <div className="form-row">
                <label>丸囲み選択肢 ({selectedField.options.length}件)</label>
                {selectedField.options.map((opt, idx) => (
                  <div key={idx} className="circle-opt-row">
                    <input
                      className="input"
                      type="text"
                      value={opt.label}
                      onChange={(e) => {
                        const nextOpts = selectedField.options!.map((o, i) =>
                          i === idx ? { ...o, label: e.target.value } : o,
                        );
                        updateSelected({
                          options: nextOpts,
                          label: nextOpts.map((o) => o.label).join('・'),
                        });
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={selectedField.options!.length <= 1}
                      onClick={() => {
                        const nextOpts = selectedField.options!.filter((_, i) => i !== idx);
                        updateSelected({
                          options: nextOpts,
                          label: nextOpts.map((o) => o.label).join('・'),
                        });
                      }}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
              <button
                type="button"
                className="btn btn-sm"
                style={{ flex: 1 }}
                onClick={() => onDuplicateField(selectedField.id)}
              >
                複製
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                style={{ flex: 1 }}
                onClick={() => onDeleteField(selectedField.id)}
              >
                削除 (Del)
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Field list */}
      <div className="sidebar-section" style={{ paddingBottom: 6, borderBottom: 'none' }}>
        <div className="sidebar-title" style={{ marginBottom: 0 }}>
          <span>P{pageIndex + 1} フィールド一覧</span>
          <span>{pageFields.length}件</span>
        </div>
      </div>
      <div className="field-list">
        {pageFields.map((f) => (
          <button
            key={f.id}
            type="button"
            className={`field-item ${f.id === selectedField?.id ? 'selected' : ''}`}
            onClick={() => onSelect(f.id)}
          >
            <span className="type-dot" style={{ background: FIELD_COLORS[f.type].stroke }} />
            <div className="field-item-main">
              <div className="field-item-label">
                {f.label || f.id}
                {f.combCount ? ` (${f.combCount}桁)` : ''}
              </div>
              <div className="field-item-meta">
                {FIELD_COLORS[f.type].label} · ({Math.round(f.rect.x)}, {Math.round(f.rect.y)})
              </div>
            </div>
          </button>
        ))}
      </div>
    </aside>
  );
}
