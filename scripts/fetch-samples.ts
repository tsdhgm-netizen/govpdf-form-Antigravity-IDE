import { createHash } from 'node:crypto';
import { mkdir, writeFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

interface SampleSpec {
  id: string;
  url: string;
  outputPath: string;
  description: string;
}

const SAMPLES: SampleSpec[] = [
  {
    id: 'kashiwara-r3zyuukaizizenn',
    url: 'https://www.city.kashiwara.lg.jp/_files/00457194/r3zyuukaizizenn.pdf',
    outputPath: 'samples/kashiwara/r3zyuukaizizenn.pdf',
    description: '様式1 柏原市 住宅改修事前申請書',
  },
  {
    id: 'kashiwara-r511-jukaisyokan',
    url: 'https://www.city.kashiwara.lg.jp/_files/00508513/r511_jukaisyokan.pdf',
    outputPath: 'samples/kashiwara/r511_jukaisyokan.pdf',
    description: '様式4 柏原市 住宅改修費支給請求書及び口座振込依頼書',
  },
  {
    id: 'kashiwara-rsyodaku',
    url: 'https://www.city.kashiwara.lg.jp/_files/00401357/rsyodaku.pdf',
    outputPath: 'samples/kashiwara/rsyodaku.pdf',
    description: '参考様式1 住宅改修施工承諾書',
  },
  {
    id: 'kashiwara-zyuukairiyuusyor3',
    url: 'https://www.city.kashiwara.lg.jp/_files/00441063/zyuukairiyuusyor3.pdf',
    outputPath: 'samples/kashiwara/zyuukairiyuusyor3.pdf',
    description: '住宅改修理由書',
  },
  {
    id: 'yao-zizennsinnseisyo',
    url: 'https://www.city.yao.osaka.jp/_res/projects/default_project/_page_/001/008/043/zizennsinnseisyo.pdf',
    outputPath: 'samples/yao/zizennsinnseisyo.pdf',
    description: '八尾市 住宅改修事前申請書',
  },
  {
    id: 'yao-syoudakusyo',
    url: 'https://www.city.yao.osaka.jp/_res/projects/default_project/_page_/001/008/043/syoudakusyo.pdf',
    outputPath: 'samples/yao/syoudakusyo.pdf',
    description: '八尾市 住宅改修実施承諾書',
  },
  {
    id: 'yao-shoukanbarai',
    url: 'https://www.city.yao.osaka.jp/_res/projects/default_project/_page_/001/008/043/shoukanbarai.pdf',
    outputPath: 'samples/yao/shoukanbarai.pdf',
    description: '八尾市 住宅改修支給申請書（償還払い）',
  },
];

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const force = process.argv.includes('--force');

  for (const sample of SAMPLES) {
    const absPath = resolve(process.cwd(), sample.outputPath);
    if (!force && (await fileExists(absPath))) {
      console.log(`[skip] ${sample.id} already exists at ${sample.outputPath}`);
      continue;
    }

    console.log(`[fetch] ${sample.id} <- ${sample.url}`);
    const res = await fetch(sample.url, {
      headers: { 'User-Agent': 'govpdf-form-sample-fetcher/0.1' },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch ${sample.url}: HTTP ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const sha256 = createHash('sha256').update(buf).digest('hex');

    await mkdir(dirname(absPath), { recursive: true });
    await writeFile(absPath, buf);
    console.log(
      `[saved] ${sample.outputPath} (${buf.byteLength} bytes, sha256=${sha256.slice(0, 16)}...)`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
