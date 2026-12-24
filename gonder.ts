// Onaylanmış paylaşımları Instagram'ın resmî API'siyle saatinde yayımlar. Yayın deposunda (GitHub Actions) tek başına çalışır:
// yalnız Node'un kendi modüllerini kullanır, bu depodan bir şey almaz. Onay ve kopyalama onayla.ts içindedir.
// Belge: https://developers.facebook.com/documentation/instagram-platform/content-publishing (24 Aralık 2026'da okundu)
// Kullanım: node gonder.ts [--deneme]   Ortam: IG_ANAHTAR (gizli), MEDYA_KOKU (dosyaların herkese açık adresi)
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export interface Item { time: string; kind: 'gönderi' | 'reels'; files: string[]; alt: string[]; caption: string; ai: boolean }
export interface Day { date: string; items: Item[] }
export interface Deps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}
const API = 'https://graph.instagram.com/v27.0', MINUTE = 60_000;
/** Zamanlayıcı geç kalabildiği için iş erken başlar ve saati bekler; bu kadardan geç kalan paylaşım atılmaz. */
export const EARLY = 75 * MINUTE, LATE = 120 * MINUTE;

/** İstanbul saati yıl boyunca UTC+3'tür. */
export const dueAt = (date: string, time: string): number => Date.parse(`${date}T${time}:00+03:00`);
export const today = (now: number): string => new Date(now + 3 * 60 * MINUTE).toISOString().slice(0, 10);
export const due = (day: Day, now: number): Item[] => day.items.filter((i) => { const t = dueAt(day.date, i.time); return t - now <= EARLY && now - t <= LATE; }).sort((a, b) => a.time.localeCompare(b.time));

export class Instagram {
  #token: string;
  #deps: Deps;
  #id = '';
  constructor(token: string, deps: Deps) { this.#token = token; this.#deps = deps; }

  /** Anahtar yalnız başlıkta gider; adrese ve hata metnine girmez. */
  async #call<T>(route: string, body?: object): Promise<T> {
    const r = await this.#deps.fetch(`${API}/${route}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${this.#token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    if (!r.ok) throw new Error(`Instagram ${r.status} (${route.split('?')[0]}): ${text.replaceAll(this.#token, '***').slice(0, 400)}`);
    return JSON.parse(text) as T;
  }

  async account(): Promise<string> {
    const r = await this.#call<{ user_id?: string; username?: string; data?: { user_id: string; username: string }[] }>('me?fields=user_id,username'), me = r.data?.[0] ?? r;
    if (!me.user_id || !me.username) throw new Error('Hesap bilgisi okunamadı');
    this.#id = me.user_id;
    return me.username;
  }

  /** Aynı metinle bugün çıkmış gönderi var mı? Elle atılan da sayılır. */
  async published(caption: string, date: string): Promise<boolean> {
    const flat = (t: string): string => t.replace(/\s+/gu, ' ').trim();
    const { data } = await this.#call<{ data: { caption?: string; timestamp: string }[] }>(`${this.#id}/media?fields=caption,timestamp&limit=25`);
    return data.some((m) => flat(m.caption ?? '') === flat(caption) && today(Date.parse(m.timestamp)) === date);
  }

  async #container(body: object): Promise<string> { return (await this.#call<{ id: string }>(`${this.#id}/media`, body)).id; }

  async #ready(id: string): Promise<void> {
    for (let i = 0; i < 40; i++) {
      const { status_code: code } = await this.#call<{ status_code: string }>(`${id}?fields=status_code`);
      if (code === 'FINISHED') return;
      if (code !== 'IN_PROGRESS') throw new Error(`Instagram dosyayı işleyemedi: ${code}`);
      await this.#deps.sleep(15_000);
    }
    throw new Error('Instagram dosyayı 10 dakikada işlemedi');
  }

  /** Hazırlık üç kez denenir: kap görünmediği için yinelemek ikinci gönderi doğurmaz. */
  async prepareSafely(item: Item, url: (file: string) => string): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      try { return await this.prepare(item, url); } catch (error) {
        if (attempt === 3) throw error;
        this.#deps.log(`Hazırlanamadı, yeniden deneniyor: ${(error as Error).message}`);
        await this.#deps.sleep(MINUTE);
      }
    }
  }

  /** Yayına hazır kap; henüz hiçbir şey görünmez. Kap 24 saat geçerlidir. */
  async prepare(item: Item, url: (file: string) => string): Promise<string> {
    const ai = item.ai ? { is_ai_generated: true } : {};
    let id: string;
    if (item.kind === 'reels') id = await this.#container({ media_type: 'REELS', video_url: url(item.files[0]!), caption: item.caption, share_to_feed: true, ...ai });
    else if (item.files.length === 1) id = await this.#container({ image_url: url(item.files[0]!), caption: item.caption, ...(item.alt[0] ? { alt_text: item.alt[0] } : {}), ...ai });
    else {
      const children: string[] = [];
      for (const [i, file] of item.files.entries()) children.push(await this.#container({ image_url: url(file), is_carousel_item: true, ...(item.alt[i] ? { alt_text: item.alt[i] } : {}) }));
      for (const child of children) await this.#ready(child);
      id = await this.#container({ media_type: 'CAROUSEL', children: children.join(','), caption: item.caption, ...ai });
    }
    await this.#ready(id);
    return id;
  }

  /** Tek kez denenir: cevap kaybolursa gönderi çıkmış olabilir, tekrar denemek ikinci bir gönderi demektir. */
  async publish(container: string): Promise<string> { return (await this.#call<{ id: string }>(`${this.#id}/media_publish`, { creation_id: container })).id; }
}

export async function run(day: Day | null, token: string, root: string, deps: Deps, dry: boolean): Promise<string[]> {
  const ig = new Instagram(token, deps), done: string[] = [];
  deps.log(`Hesap: @${await ig.account()}`);
  if (!day) { deps.log('Bugün için onaylanmış paylaşım yok.'); return done; }
  const url = (file: string): string => `${root.replace(/\/$/u, '')}/${day.date}/${file}`;
  const errors: string[] = [];
  for (const item of dry ? day.items : due(day, deps.now())) {
    const name = `${day.date} ${item.time} ${item.kind}`;
    try {
      for (const file of item.files) {
        const r = await deps.fetch(url(file), { method: 'HEAD' }), type = r.headers.get('content-type') ?? '';
        if (!r.ok || !type.startsWith(file.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg')) throw new Error(`Dosya herkese açık değil ya da türü yanlış: ${file} (${r.status} ${type})`);
      }
      if (await ig.published(item.caption, day.date)) { deps.log(`${name}: zaten yayında, atlandı.`); continue; }
      if (dry) { deps.log(`${name}: hazır, yayımlanmadı (deneme).`); continue; }
      const container = await ig.prepareSafely(item, url), wait = dueAt(day.date, item.time) - deps.now();
      if (wait > 0) { deps.log(`${name}: saati bekliyor.`); await deps.sleep(wait); }
      // Beklerken elle atılmış olabilir.
      if (await ig.published(item.caption, day.date)) { deps.log(`${name}: bu arada yayımlanmış, atlandı.`); continue; }
      await ig.publish(container);
      done.push(name);
      deps.log(`${name}: yayımlandı.`);
    } catch (error) { errors.push(`${name}: ${(error as Error).message}`); }
  }
  if (errors.length) throw new Error(errors.join('\n'));
  if (!done.length && !dry) deps.log('Bu saatte yayımlanacak yeni paylaşım yok.');
  return done;
}

if (process.argv[1] && import.meta.filename === path.resolve(process.argv[1])) {
  const token = process.env.IG_ANAHTAR ?? '', root = process.env.MEDYA_KOKU ?? '';
  if (!token || !root) { console.error('IG_ANAHTAR ya da MEDYA_KOKU tanımlı değil.'); process.exit(1); }
  const file = path.join(import.meta.dirname, 'gunler', today(Date.now()), 'gonder.json');
  const day = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Day : null;
  run(day, token, `${root.replace(/\/$/u, '')}/gunler`, { fetch, now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log: console.log }, process.argv.includes('--deneme'))
    .catch((error: Error) => { console.error(error.message); process.exit(1); });
}
