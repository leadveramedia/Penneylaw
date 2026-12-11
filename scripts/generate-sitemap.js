/**
 * Sitemap Generator for Frank Penney Injury Law
 *
 * Scans root HTML files and fetches blog post slugs from Storyblok CMS
 * to auto-generate sitemap.xml during the build process.
 *
 * Usage: node scripts/generate-sitemap.js
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const fetch = require('node-fetch');

const SITE_URL = 'https://penneylaw.com';
const ROOT_DIR = path.resolve(__dirname, '..');
const OUTPUT_FILE = path.join(ROOT_DIR, 'sitemap.xml');
const SLUG_HISTORY_FILE = path.join(ROOT_DIR, 'config/city-slug-history.json');

// Storyblok config (public read-only token, same as blog.js)
const STORYBLOK_TOKEN = 'yDLol9DLwFeUUgsyYx3rcQtt';
const STORYBLOK_API = 'https://api.storyblok.com/v2/cdn';

// Files that should never appear in the sitemap
const EXCLUDED_FILES = new Set([
    '404.html',
    'thank-you.html',
    'thank-you-confidential.html', // Page B's confirmation; noindex, same as thank-you.html
    'style-guide.html',
    'netlify-form-template.html',
    'blog-post.html',          // Shell for /blog/{slug}
    'accident-news-post.html', // Shell for /accident-news/{slug}
    'city-post.html',          // Shell for /{city}/{slug}
]);

// Page classification for priority and changefreq
const PAGE_CONFIG = {
    'index.html':           { priority: '1.0', changefreq: 'weekly' },
    'contact.html':         { priority: '0.9', changefreq: 'monthly' },
    'practice-areas.html':  { priority: '0.9', changefreq: 'monthly' },
    'about-us.html':        { priority: '0.8', changefreq: 'monthly' },
    'attorney-referrals.html': { priority: '0.6', changefreq: 'monthly' },
    'locations.html':       { priority: '0.8', changefreq: 'monthly' },
    'blog.html':            { priority: '0.7', changefreq: 'weekly' },
    'resources.html':       { priority: '0.6', changefreq: 'monthly' },
    'privacy-policy.html':  { priority: '0.3', changefreq: 'yearly' },
    'terms-of-service.html':{ priority: '0.3', changefreq: 'yearly' },
    'disclaimer.html':      { priority: '0.3', changefreq: 'yearly' },
};

// Practice area pages get priority 0.8
const PRACTICE_AREA_FILES = new Set([
    'personal-injury.html',
    'car-accidents.html',
    'truck-accidents.html',
    'motorcycle-accidents.html',
    'wrongful-death.html',
    'dog-bite.html',
    'slip-and-fall.html',
    'bicycle-accidents.html',
    'bus-accidents.html',
    'traumatic-brain-injuries.html',
]);

// Location pages get priority 0.7
const LOCATION_FILES = new Set([
    'sacramento.html',
    'roseville.html',
    'fairfield.html',
    'stockton.html',
    'modesto.html',
    'chico.html',
    'redding.html',
    'oakland.html',
    'san-francisco.html',
    'los-angeles.html',
    'san-diego.html',
]);

// Cities with Storyblok-backed content (mirrors CITY_FOLDERS in netlify/edge-functions/blog-meta.js)
const CITY_SLUGS = [
    'sacramento', 'roseville', 'stockton', 'modesto',
    'oakland', 'redding', 'chico', 'fairfield',
];

// Attorney bio pages live at /{slug}/index.html; not picked up by root-only scan.
const ATTORNEY_SLUGS = [
    'frank-d-penney',
    'mark-mccauley',
    'joshua-boyce',
    'jacob-stoeltzing',
    'liam-conley',
    'marissa-hauck',
];

// Pages that have hreflang alternates. Keyed by absolute URL (no host) for the EN
// canonical; value is the full alternate set (including self). Every URL in this map
// emits identical <xhtml:link rel="alternate" hreflang="..."/> children so that
// Google sees reciprocal hreflang on all variants.
const TRANSLATED_PAGES = {
    '/car-accidents': [
        { hreflang: 'en',        loc: '/car-accidents' },
        { hreflang: 'es',        loc: '/es/car-accidents' },
        { hreflang: 'ru',        loc: '/ru/car-accidents' },
        { hreflang: 'x-default', loc: '/car-accidents' },
    ],
};
// Build a reverse lookup: any URL that should emit hreflang -> its alternate set.
const HREFLANG_BY_PATH = (function () {
    const map = {};
    for (const enPath of Object.keys(TRANSLATED_PAGES)) {
        const alts = TRANSLATED_PAGES[enPath];
        for (const a of alts) {
            map[a.loc] = alts;
        }
    }
    return map;
})();

function getPageConfig(filename) {
    if (PAGE_CONFIG[filename]) {
        return PAGE_CONFIG[filename];
    }
    if (PRACTICE_AREA_FILES.has(filename)) {
        return { priority: '0.8', changefreq: 'monthly' };
    }
    if (LOCATION_FILES.has(filename)) {
        return { priority: '0.7', changefreq: 'monthly' };
    }
    // Default for any new pages
    return { priority: '0.5', changefreq: 'monthly' };
}

// lastmod values already in the committed sitemap, for the fallback below.
function previousLastmods() {
    const out = {};
    if (!fs.existsSync(OUTPUT_FILE)) return out;
    const xml = fs.readFileSync(OUTPUT_FILE, 'utf8');
    for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/g)) out[m[1]] = m[2];
    return out;
}
const PREVIOUS_LASTMOD = previousLastmods();
const TODAY = new Date().toISOString().split('T')[0];

/**
 * Date of the last commit touching a page. File mtimes were useless: a Netlify
 * checkout stamps every file with the clone time, so all static URLs claimed a
 * change on every deploy and Google learns to ignore lastmod. Falls back to the
 * committed sitemap's value (no git / shallow history), then to today.
 */
function gitLastmod(relPath, loc) {
    try {
        const out = execFileSync('git', ['log', '-1', '--format=%cs', '--', relPath], {
            cwd: ROOT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (out) return out;
    } catch (err) { /* no git available — fall through */ }
    return PREVIOUS_LASTMOD[loc] || TODAY;
}

function getStaticPages() {
    const files = fs.readdirSync(ROOT_DIR);
    const pages = [];

    for (const file of files) {
        if (!file.endsWith('.html')) continue;
        if (EXCLUDED_FILES.has(file)) continue;

        const fullPath = path.join(ROOT_DIR, file);
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;

        // Canonical URL form is non-www + clean (no .html). The `locations` page is no
        // longer handled here — it lives at locations/index.html and is added in main().
        const loc = file === 'index.html'
            ? SITE_URL + '/'
            : SITE_URL + '/' + file.replace(/\.html$/, '');

        const lastmod = gitLastmod(file, loc);
        const config = getPageConfig(file);

        pages.push({
            loc,
            lastmod,
            changefreq: config.changefreq,
            priority: config.priority,
        });
    }

    // Translated pages live in /es/ and /ru/ subdirectories. The root scan
    // doesn't recurse, so add each known alternate explicitly (skipping
    // entries whose loc matches the EN source already discovered above).
    const enLocs = new Set(pages.map((p) => p.loc));
    for (const altList of Object.values(TRANSLATED_PAGES)) {
        for (const alt of altList) {
            if (alt.hreflang === 'x-default') continue;
            // alt.loc is now the clean (extensionless) URL; the file on disk
            // still has the .html extension, so re-append it when probing.
            const fullPath = path.join(ROOT_DIR, alt.loc.replace(/^\//, '') + '.html');
            if (!fs.existsSync(fullPath)) continue;
            const fullUrl = SITE_URL + alt.loc;
            if (enLocs.has(fullUrl)) continue;
            pages.push({
                loc: fullUrl,
                lastmod: gitLastmod(path.relative(ROOT_DIR, fullPath), fullUrl),
                changefreq: 'monthly',
                priority: '0.8',
            });
        }
    }

    return pages;
}

// Blog posts use content.publish_date (format: "2026-02-02 00:00" or ISO)
function blogLastmod(story) {
    const d = story.content && story.content.publish_date;
    if (d) return d.split(' ')[0].split('T')[0];
    return story.published_at
        ? story.published_at.split('T')[0]
        : new Date().toISOString().split('T')[0];
}

// accident-news and city posts use content.Date (capital D)
function cmsDateLastmod(story) {
    const d = story.content && story.content.Date;
    if (d) return d.split(' ')[0].split('T')[0];
    return story.published_at
        ? story.published_at.split('T')[0]
        : new Date().toISOString().split('T')[0];
}

/**
 * Page through a Storyblok folder and map each story to whatever the caller needs.
 *
 * Throws on any Storyblok failure. It used to return [] — so one 429 mid-build
 * silently shipped a sitemap (and archive blocks) with every CMS URL missing.
 * Callers decide what "keep the last good version" means for them.
 *
 * `mapStory` is optional and exists so scripts/build-archives.js can ask for slugs +
 * titles instead of sitemap entries, without duplicating the pagination and 429
 * back-off below. Omit it and you get the sitemap entry shape.
 */
async function fetchStoriesFromFolder(prefix, opts) {
    const { buildUrl, getLastmod, priority, changefreq, mapStory } = opts;
    const toEntry = mapStory || ((story) => ({
        loc: buildUrl(story),
        lastmod: getLastmod(story),
        changefreq,
        priority,
    }));
    const posts = [];
    let page = 1;
    const perPage = 100;

    while (true) {
        const url = `${STORYBLOK_API}/stories?token=${STORYBLOK_TOKEN}&version=published` +
            `&starts_with=${encodeURIComponent(prefix)}&is_startpage=false` +
            `&per_page=${perPage}&page=${page}`;
        let response = await fetch(url);

        // Storyblok's CDN has a short-burst rate limit; back off once on 429.
        if (response.status === 429) {
            await new Promise((resolve) => setTimeout(resolve, 2000));
            response = await fetch(url);
        }

        if (!response.ok) {
            throw new Error(`Storyblok ${prefix} returned ${response.status}`);
        }

        const data = await response.json();
        if (!data.stories || data.stories.length === 0) break;

        for (const story of data.stories) {
            posts.push(toEntry(story));
        }

        const total = parseInt(response.headers.get('Total'), 10) || 0;
        if (page * perPage >= total) break;
        page++;
    }

    return posts;
}

function buildSitemapXml(entries) {
    let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
    xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"\n';
    xml += '        xmlns:xhtml="http://www.w3.org/1999/xhtml">\n';

    for (const entry of entries) {
        xml += '    <url>\n';
        xml += '        <loc>' + entry.loc + '</loc>\n';
        xml += '        <lastmod>' + entry.lastmod + '</lastmod>\n';
        xml += '        <changefreq>' + entry.changefreq + '</changefreq>\n';
        xml += '        <priority>' + entry.priority + '</priority>\n';

        // Emit reciprocal hreflang alternates if this URL has translated variants.
        const sitePath = entry.loc.startsWith(SITE_URL)
            ? entry.loc.slice(SITE_URL.length) || '/'
            : entry.loc;
        const alternates = HREFLANG_BY_PATH[sitePath];
        if (alternates) {
            for (const alt of alternates) {
                xml += '        <xhtml:link rel="alternate" hreflang="' + alt.hreflang +
                    '" href="' + SITE_URL + alt.loc + '"/>\n';
            }
        }

        xml += '    </url>\n';
    }

    xml += '</urlset>\n';
    return xml;
}

async function main() {
    console.log('Generating sitemap...');

    const staticPages = getStaticPages();


    // Note: bare /{city}/ URLs are intentionally excluded. Netlify pretty-URL handling
    // resolves them to the static /{city}.html landing page, so listing both forms in
    // the sitemap creates duplicate-URL warnings. City-post URLs (/{city}/{slug}) are
    // still indexed below since they're distinct content.
    const cityListings = [];

    // locations/ is a directory-index page (locations/index.html), so the root *.html
    // scan in getStaticPages() can't see it. The trailing-slash form is canonical here
    // because Netlify serves a directory index at the slash URL and 301s the bare form
    // to it — the same shape as the attorney bios below.
    const locationsPage = [{
        loc: `${SITE_URL}/locations/`,
        lastmod: gitLastmod('locations/index.html', `${SITE_URL}/locations/`),
        changefreq: 'monthly',
        priority: '0.8',
    }];

    // careers/ and each careers/{slug}/ (scripts/build-careers.js) are directory-index
    // pages too. Job URLs come from careers/jobs.json, so a closed job leaves the sitemap
    // in the same build that deletes its page.
    const jobs = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'careers/jobs.json'), 'utf8'));
    for (const rel of ['careers/', ...jobs.map((j) => `careers/${j.slug}/`)]) {
        locationsPage.push({
            loc: `${SITE_URL}/${rel}`,
            lastmod: gitLastmod(`${rel}index.html`, `${SITE_URL}/${rel}`),
            changefreq: 'weekly',
            priority: '0.5',
        });
    }

    const attorneyPages = ATTORNEY_SLUGS.map((slug) => ({
        loc: `${SITE_URL}/${slug}/`,
        lastmod: gitLastmod(`${slug}/index.html`, `${SITE_URL}/${slug}/`),
        changefreq: 'monthly',
        priority: '0.6',
    }));

    // Fetch serially to avoid tripping Storyblok's burst rate limit (429s).
    // Any Storyblok failure keeps the committed sitemap.xml as-is: a sitemap missing
    // all ~138 CMS URLs is far worse than one that's a deploy behind.
    try {
        await writeSitemap(staticPages, cityListings, locationsPage, attorneyPages);
    } catch (err) {
        console.warn(`::warning::Storyblok unavailable (${err.message}) — keeping the existing sitemap.xml unchanged.`);
    }
}

async function writeSitemap(staticPages, cityListings, locationsPage, attorneyPages) {
    const blogPosts = await fetchStoriesFromFolder('blog/', {
        buildUrl: (s) => `${SITE_URL}/blog/${s.slug}`,
        getLastmod: blogLastmod,
        priority: '0.6',
        changefreq: 'monthly',
    });
    const newsPosts = await fetchStoriesFromFolder('accident-news/', {
        buildUrl: (s) => `${SITE_URL}/accident-news/${s.slug}`,
        getLastmod: cmsDateLastmod,
        priority: '0.6',
        changefreq: 'monthly',
    });
    const cityPosts = [];
    const citySlugs = {}; // full_slug -> story uuid, for config/city-slug-history.json
    for (const city of CITY_SLUGS) {
        const posts = await fetchStoriesFromFolder(`${city}/`, {
            buildUrl: (s) => {
                citySlugs[s.full_slug] = s.uuid;
                return `${SITE_URL}/${city}/${s.slug}`;
            },
            getLastmod: cmsDateLastmod,
            priority: '0.6',
            changefreq: 'monthly',
        });
        cityPosts.push(...posts);
    }

    const allEntries = [
        ...staticPages,
        ...cityListings,
        ...locationsPage,
        ...attorneyPages,
        ...blogPosts,
        ...newsPosts,
        ...cityPosts,
    ];

    const xml = buildSitemapXml(allEntries);
    fs.writeFileSync(OUTPUT_FILE, xml, 'utf-8');

    console.log(
        `Generated sitemap.xml with ${allEntries.length} URLs ` +
        `(${staticPages.length} static pages + ${locationsPage.length} locations/careers pages + ` +
        `${attorneyPages.length} attorney pages + ` +
        `${blogPosts.length} blog + ${newsPosts.length} accident-news + ${cityPosts.length} city posts)`
    );

    await writeSlugHistory(citySlugs);
}

/**
 * Every slug a city story has ever been published under: full_slug -> story uuid.
 * netlify/edge-functions/blog-meta.js looks a missing /{city}/{slug} up here and 301s
 * to that story's current slug, so renaming a page in Storyblok never 404s its old URL.
 *
 * Entries are never dropped. Netlify builds don't commit back, so the live copy is
 * merged in too: a slug first seen on a Netlify build survives the next one.
 */
async function writeSlugHistory(current) {
    const committed = fs.existsSync(SLUG_HISTORY_FILE)
        ? JSON.parse(fs.readFileSync(SLUG_HISTORY_FILE, 'utf8'))
        : {};
    let live = {};
    try {
        const res = await fetch(`${SITE_URL}/config/city-slug-history.json`);
        if (res.ok) live = await res.json();
    } catch (err) {
        console.warn(`::warning::Live city-slug-history.json unreadable (${err.message}); merging committed + current only.`);
    }
    // Storyblok keeps capitals in slugs, and a capital makes a second, case-different URL.
    for (const slug of Object.keys(current).filter((k) => /[A-Z]/.test(k))) {
        console.warn(`::warning::City page slug "${slug}" has capital letters; rename it to lowercase in Storyblok (the old URL 301s automatically).`);
    }
    const merged = { ...live, ...committed, ...current };
    const sorted = Object.fromEntries(Object.keys(merged).sort().map((k) => [k, merged[k]]));
    fs.writeFileSync(SLUG_HISTORY_FILE, JSON.stringify(sorted, null, 2) + '\n', 'utf-8');
    console.log(`Wrote config/city-slug-history.json (${Object.keys(sorted).length} slugs, ${Object.keys(current).length} live now)`);
}

// Exported so scripts/build-archives.js can reuse the Storyblok fetcher instead of
// duplicating it. The guard below means requiring this file does NOT regenerate the
// sitemap as a side effect.
module.exports = { fetchStoriesFromFolder, CITY_SLUGS, SITE_URL };

if (require.main === module) {
    main().catch(function (err) {
        console.error('Sitemap generation failed:', err);
        process.exit(1);
    });
}
