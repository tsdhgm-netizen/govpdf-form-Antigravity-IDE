import { mkdir, writeFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const HF_REPOS = [
  'jbarrow/FFDNet-S-cpu',
  'jbarrow/FFDNet-L-cpu',
  'jbarrow/FFDetr',
];

async function listModels() {
  for (const repo of HF_REPOS) {
    const res = await fetch(`https://huggingface.co/api/models/${repo}`);
    if (!res.ok) {
      console.log(`[${repo}] HTTP ${res.status}`);
      continue;
    }
    const data = (await res.json()) as {
      id: string;
      cardData?: { license?: string };
      siblings?: Array<{ rfilename: string; size?: number }>;
    };
    console.log(`\n=== ${data.id} (license: ${data.cardData?.license ?? 'unknown'}) ===`);
    for (const s of data.siblings ?? []) {
      const mb = s.size ? `${(s.size / 1024 / 1024).toFixed(2)} MB` : '';
      console.log(`  - ${s.rfilename} ${mb}`);
    }
  }
}

async function downloadModel(repo: string, filename: string, outPath: string) {
  const absPath = resolve(process.cwd(), outPath);
  const force = process.argv.includes('--force');
  if (!force) {
    try {
      const st = await stat(absPath);
      if (st.size > 1024 * 1024) {
        console.log(`[skip] Model already exists at ${outPath} (${(st.size / 1024 / 1024).toFixed(2)} MB)`);
        return;
      }
    } catch {
      // not found, proceed
    }
  }

  const url = `https://huggingface.co/${repo}/resolve/main/${filename}`;
  console.log(`[fetch] ${url}`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await mkdir(dirname(absPath), { recursive: true });
  await writeFile(absPath, buf);
  console.log(`[saved] ${outPath} (${(buf.byteLength / 1024 / 1024).toFixed(2)} MB)`);
}

async function main() {
  if (process.argv.includes('--list')) {
    await listModels();
    return;
  }
  const repo = process.argv[2] ?? 'jbarrow/FFDNet-S-cpu';
  const filename = process.argv[3] ?? 'FFDNet-S.onnx';
  const outPath = process.argv[4] ?? `public/models/${filename}`;
  await downloadModel(repo, filename, outPath);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
