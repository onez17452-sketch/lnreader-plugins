import { load as loadCheerio } from 'cheerio';
import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { NovelStatus } from '@libs/novelStatus';
import { Filters, FilterTypes } from '@libs/filterInputs';

type ChapterJSON = {
  id: number;
  position: number;
  number: string;
  label: string;
  title: string;
  url: string;
  content_api?: string;
  date_iso: string;
};

type ChaptersIndex = {
  novel_id: number;
  total: number;
  chapters: ChapterJSON[];
};

type ChaptersManifest = {
  novel_id: number;
  total: number;
  pack_url: string;
  live_tail: ChapterJSON[];
};

type ChaptersPack = {
  novel_id: number;
  total: number;
  chapters: ChapterJSON[];
};

class GalaxyNovels implements Plugin.PluginBase {
  id = 'galaxynovels';
  name = 'Galaxy Novels';
  version = '1.2.1';
  icon = 'src/ar/galaxynovels/icon.png';
  site = 'https://galaxynovels.com/';

  filters = {
    sort: {
      label: 'Sort By',
      value: 'popular',
      options: [
        { label: 'Most Popular', value: 'popular' },
        { label: 'Newest', value: 'new' },
        { label: 'Recently Updated', value: 'recent' },
      ],
      type: FilterTypes.Picker,
    },
    period: {
      label: 'Period',
      value: 'month',
      options: [
        { label: 'Month', value: 'month' },
        { label: 'Week', value: 'week' },
        { label: 'All Time', value: 'all' },
      ],
      type: FilterTypes.Picker,
    },
  } satisfies Filters;

  private baseUrl = 'https://galaxynovels.com';
  // Galaxy answers rapid chapter bursts with 403 and a human check.
  // Field test of 1.2.0: downloads died after ~5 chapters and every
  // blocked chapter burned 34s of retries. Two mistakes caused that:
  // content_api was tried first and, when blocked, the chapter page
  // was fetched too, so one chapter cost up to 8 requests; and the
  // spoofed User-Agent never matches the WebView agent the clearance
  // cookie is bound to, so solving the check in WebView did not help.
  // Now: one request per chapter, app default headers so WebView
  // cookies apply, a short spacing between chapter fetches, and a
  // 403 fails immediately instead of stalling the whole batch.
  private static readonly CHAPTER_INTERVAL_MS = 700;
  private static lastChapterRequestAt = 0;

  private toChapterPath(url: string | undefined): string {
    if (!url) return '';
    return url.startsWith('http') ? new URL(url).pathname : url;
  }

  private toChapterItem(
    ch: ChapterJSON,
    novelPath: string,
  ): Plugin.ChapterItem {
    return {
      name: ch.label + (ch.title ? `: ${ch.title}` : ''),
      path: this.toChapterPath(ch.url) || `${novelPath}chapter-${ch.id}/`,
      chapterNumber: ch.position,
      releaseTime: ch.date_iso?.split('T')[0] || '',
    };
  }

  // The novel page only renders the latest 30 chapters (data-per-page="30")
  // and the data-index-url endpoint is currently empty, so the full list is
  // read from the static chapter manifest instead: the manifest points at a
  // pack file holding every chapter, plus a live_tail with the newest ones.
  // The tail is merged over the pack the way the site's own reader does, so
  // chapters published after the pack was generated are included. Anything
  // missing or malformed here returns null so parseNovel falls back to the
  // page-derived list instead of an empty chapter list.
  private async fetchManifestChapters(
    manifestUrl: string | undefined,
    novelPath: string,
  ): Promise<Plugin.ChapterItem[] | null> {
    if (!manifestUrl) return null;
    try {
      const manifestEndpoint = manifestUrl.startsWith('http')
        ? manifestUrl
        : `${this.baseUrl}${manifestUrl}`;
      const manifest = await this.fetchJson<ChaptersManifest>(manifestEndpoint);
      if (!manifest?.pack_url) return null;

      const packEndpoint = manifest.pack_url.startsWith('http')
        ? manifest.pack_url
        : `${this.baseUrl}${manifest.pack_url}`;
      const pack = await this.fetchJson<ChaptersPack>(packEndpoint);
      if (!pack || !Array.isArray(pack.chapters)) return null;

      const byId = new Map<number, ChapterJSON>();
      for (const ch of pack.chapters) {
        if (ch && typeof ch.id === 'number' && ch.url) byId.set(ch.id, ch);
      }
      const liveTail = Array.isArray(manifest.live_tail)
        ? manifest.live_tail
        : [];
      for (const ch of liveTail) {
        if (ch && typeof ch.id === 'number' && ch.url) byId.set(ch.id, ch);
      }

      const merged = Array.from(byId.values())
        .filter(ch => typeof ch.position === 'number')
        .sort((a, b) => a.position - b.position);
      if (merged.length === 0) return null;

      return merged.map(ch => this.toChapterItem(ch, novelPath));
    } catch {
      return null;
    }
  }

  private async fetchWithRetry(url: string) {
    let res = await fetchApi(url);
    if ([408, 425, 429, 500, 502, 503, 504].includes(res.status)) {
      await new Promise(resolve => setTimeout(resolve, 3000));
      res = await fetchApi(url);
    }
    if (res.status === 403) {
      throw new Error(
        'Galaxy blocked the request (403). Open this source in WebView, solve the human check, then retry.',
      );
    }
    if (!res.ok) {
      throw new Error(`Could not reach site (${res.status})`);
    }
    return res;
  }

  private async fetchHtml(url: string): Promise<string> {
    return (await this.fetchWithRetry(url)).text();
  }

  private async fetchJson<T>(url: string): Promise<T> {
    return (await this.fetchWithRetry(url)).json() as Promise<T>;
  }

  /** Space chapter fetches out without queueing unrelated opens. */
  private async paceChapterFetch(): Promise<void> {
    const wait =
      GalaxyNovels.lastChapterRequestAt +
      GalaxyNovels.CHAPTER_INTERVAL_MS -
      Date.now();
    if (wait > 0) {
      await new Promise(resolve => setTimeout(resolve, wait));
    }
    GalaxyNovels.lastChapterRequestAt = Date.now();
  }

  async popularNovels(
    pageNo: number,
    {
      showLatestNovels,
      filters,
    }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const sort = showLatestNovels ? 'new' : filters.sort.value;
    const period = filters.period.value;

    let url: string;
    if (sort === 'new') {
      url = `${this.baseUrl}/novels/?sort=new&page=${pageNo}`;
    } else if (sort === 'recent') {
      url = `${this.baseUrl}/recent/?page=${pageNo}`;
    } else {
      url = `${this.baseUrl}/novels/?sort=popular&period=${period}&page=${pageNo}`;
    }

    const html = await this.fetchHtml(url);
    const $ = loadCheerio(html);

    const novels: Plugin.NovelItem[] = [];
    $('article.wor-novel-card').each((_, el) => {
      const $el = $(el);
      const coverLink = $el.find('a.wor-novel-card__cover');
      const href = coverLink.attr('href');
      const img = $el.find('img.wor-cover-img');
      const cover = img.attr('data-src') || img.attr('src') || undefined;
      const title = $el.find('h3 a').text().trim();

      if (!href || !title) return;

      const path = new URL(href, this.site).pathname;

      novels.push({
        name: title,
        path,
        cover,
      });
    });

    return novels;
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const url = `${this.baseUrl}${novelPath}`;
    const html = await this.fetchHtml(url);
    const $ = loadCheerio(html);

    const title = $('h1').first().text().trim();
    const img = $('img.wor-cover-img').first();
    const cover = img.attr('data-src') || img.attr('src');
    const author = $('p.wor-single-hero__meta-text span').text().trim();
    const summary = $('.wor-single-summary__text').text().trim();

    const genres: string[] = [];
    $('a.wor-tag-pill').each((_, el) => {
      genres.push($(el).text().trim());
    });

    const statusText = $('span.wor-cover-status').text().trim();
    const statusMap: Record<string, string> = {
      'مستمرة': NovelStatus.Ongoing,
      'مكتملة': NovelStatus.Completed,
      'متوقفة': NovelStatus.OnHiatus,
    };
    const status = statusMap[statusText] || NovelStatus.Unknown;

    const chaptersContainer = $('[data-wor-chapters-container]');
    const chaptersIndexUrl = chaptersContainer.attr('data-index-url');
    const chaptersManifestUrl = chaptersContainer.attr('data-manifest-url');

    let chapters: Plugin.ChapterItem[] = [];

    const manifestChapters = await this.fetchManifestChapters(
      chaptersManifestUrl,
      novelPath,
    );
    if (manifestChapters && manifestChapters.length > 0) {
      chapters = manifestChapters;
    }

    if (chapters.length === 0 && chaptersIndexUrl) {
      try {
        const indexUrl = chaptersIndexUrl.startsWith('http')
          ? chaptersIndexUrl
          : `${this.baseUrl}${chaptersIndexUrl}`;
        const index = await this.fetchJson<ChaptersIndex>(indexUrl);

        chapters = index.chapters.map(ch => this.toChapterItem(ch, novelPath));
      } catch {
        // fallback to HTML parsing
      }
    }

    if (chapters.length === 0) {
      $('article.wor-novel-chapter-item').each((_, el) => {
        const $el = $(el);
        const chapterLink =
          $el.find('h3 a').attr('href') ||
          $el.find('a.wor-novel-chapter-item__num').attr('href');
        const chapterName =
          $el.find('h3 a').text().trim() ||
          $el.find('a.wor-novel-chapter-item__num').text().trim();
        const timeEl = $el.find('time');
        const releaseTime = timeEl.attr('datetime')?.split('T')[0] || '';

        if (!chapterLink) return;

        // Only the full permalink resolves on the site; the data-chapter-id
        // attribute holds the WordPress post id, and …/chapter-<post-id>/
        // answers 404.
        const path = this.toChapterPath(chapterLink);
        const numMatch = path.match(/chapter-(\d+)/);
        const chapterNumber = numMatch ? parseInt(numMatch[1]) : 0;

        chapters.push({
          name: chapterName,
          path,
          chapterNumber,
          releaseTime,
        });
      });
      // The page lists the newest chapter first (data-order="desc"), but the
      // app expects the oldest first.
      if (chaptersContainer.attr('data-order') === 'desc') chapters.reverse();
    }

    return {
      path: novelPath,
      name: title,
      cover,
      author: author || 'Unknown',
      genres: genres.join(', '),
      summary,
      status,
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    await this.paceChapterFetch();
    // Strip any #content_api fragment stored by plugin 1.2.0.
    const path = chapterPath.split('#')[0];
    const url = `${this.baseUrl}${path}`;
    const html = await this.fetchHtml(url);
    const $ = loadCheerio(html);
    $('[data-wor-decoy], [hidden]').remove();
    for (const selector of [
      'article[itemtype*="Chapter"] [itemprop="text"]',
      '[itemprop="text"]',
      '[data-wor-reader-text]',
      '.wor-reader-text-surface',
    ]) {
      const candidate = $(selector);
      if (candidate.length && candidate.text().trim()) {
        return candidate.html() || '';
      }
    }
    throw new Error('Chapter text not found on the page, open it in WebView.');
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const manifestUrl =
      'https://galaxynovels.com/wp-content/uploads/wor-reader-cache/search/manifest.json';
    const manifest = await this.fetchJson<{
      index: string;
    }>(manifestUrl);

    const searchIndex = await this.fetchJson<{
      items: {
        t: string;
        u: string;
        c: string;
        s: string;
      }[];
    }>(manifest.index);

    const term = searchTerm.toLowerCase();
    const filtered = searchIndex.items.filter(
      n => n.t.toLowerCase().includes(term) || n.s.toLowerCase().includes(term),
    );

    const limit = 20;
    const offset = (pageNo - 1) * limit;

    return filtered.slice(offset, offset + limit).map(novel => ({
      name: novel.t,
      path: novel.u,
      cover: novel.c.startsWith('http') ? novel.c : `${this.baseUrl}${novel.c}`,
    }));
  }
}

export default new GalaxyNovels();
