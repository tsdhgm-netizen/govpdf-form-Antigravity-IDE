# govpdf-form

日本の行政機関・自治体が公開する「入力フォーム（AcroForm）のない申請書PDF」から、罫線・マス目・チェックボックス・丸囲み選択肢を自動検出し、目視で微調整してから **AcroForm付きPDF** として保存できる完全ローカル完結型のWebアプリ＆コアライブラリです。

## 主な特徴

- **完全ローカル処理（Zero-Upload）・個人情報入力欄なし**：PDF本体はブラウザ内のみで解析・合成され、外部サーバーへ送信されません。本ツールは「空の入力フォーム追加専用」として設計しており、申請内容の記入はダウンロード後に Edge / Chrome / Acrobat Reader 等でオフライン実行します。
- **PWA オフライン動作対応**：GitHub Pages 等で一度開いた後、ブラウザからアプリとしてインストールすれば、オフライン環境でもそのまま利用できます。
- **日本行政帳票特化の Geometry エンジン（高速・数ms）**：
  - Excel / Word 出力PDFのベクター罫線・点線・極細画像罫線を直接解析
  - 均等割り付けマス目（`comb`：印字済み `0 0 0 0` を除外して残り桁のみ検出、金額桁 `万・千・百・十・円` 対応）
  - チェックボックス（`□` / `☐` / 漢字 `囗` 対応、元の枠を消さない透明 `✓` 外観）
  - 丸囲み選択肢（`明・大・昭`、`男・女`、`１割・２割・３割`、縦並び選択など、クリックで透明楕円 `○` を描画）
  - 日付（`令和 年 月 日`）、電話番号、括弧内空白、下線欄、無罫線ラベル行の自動検出
  - `【市使用欄】` ページ、受付印枠、網掛け（グレー）セル、斜線セルの自動除外
- **検出エンジン差し替え設計（`FormDetector`）**：共通の `fields.json` スキーマ上で、将来的に CommonForms（ONNX）や Hybrid 検出器をそのまま同居・比較可能。
- **プレビュー＆枠微調整UI**：ドラッグ移動・8方向リサイズ・新規枠追加・種別変更・桁数編集・Undo/Redo・`fields.json` の保存／読込。

## 使い方（開発サーバー起動）

```bash
npm install
npm run dev
```

ブラウザで表示されたURL（既定：`http://localhost:5173`）を開き、申請書PDFをドラッグ＆ドロップしてください。

## CLI / テストコマンド

```bash
# 柏原市の公開サンプルPDFを取得（.gitignore対象）
npm run fetch-samples

# 任意のPDFをCLIで解析し out/<name>/ へ fields.json・確認用PDF・AcroForm PDF を出力
npm run detect -- samples/kashiwara/r3zyuukaizizenn.pdf

# 型チェック・自動テスト・本番ビルド
npm run typecheck
npm test
npm run build

# CommonForms (FFDNet-S.onnx) との比較検証（モデル本体は .gitignore 対象）
npm run fetch-model
npm run compare
```

## 検出方式の比較メモ（Geometry vs CommonForms）

柏原市・八尾市の公開申請書PDF（計5様式）で `Geometry` と `CommonForms (FFDNet-S.onnx)` を実測比較した結果：

- **Geometry（主軸・既定）**：モデル 0MB・検出 0.3〜10ms。日本の行政PDF（Excel/Word出力）特有の `comb` マス目・透明 `○` 丸囲み・日付・市使用欄除外を高精度に処理可能。
- **CommonForms（オプション・比較/スキャンPDF用）**：画像ベース推論（モデル約36.6MB＋ONNX Runtime）。日本特有の口座振込書・Word承諾書での検出漏れや漢字「口」のチェックボックス誤認が見られるため、通常PDFは Geometry を推奨し、CommonForms は遅延読み込みの切替オプションとして同居させています。

## ライセンス

MIT License
