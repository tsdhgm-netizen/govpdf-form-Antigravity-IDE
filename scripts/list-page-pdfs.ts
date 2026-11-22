const url = process.argv[2] ?? 'https://www.city.kashiwara.lg.jp/docs/2021090600015/';

async function main() {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'govpdf-form-sample-fetcher/0.1' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const base = new URL(url);
  const seen = new Set<string>();
  const re = /<a\s+[^>]*href="([^"]+\.pdf)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const abs = new URL(m[1], base).toString();
    if (seen.has(abs)) continue;
    seen.add(abs);
    const text = m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    console.log(`${abs}  |  ${text}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
