const fs   = require('fs');
const path = require('path');

const TARGET_URL = 'https://www.drivenc.gov/cctv?start=0&length=50&filters%5B0%5D%5Bi%5D=3&filters%5B0%5D%5Bs%5D=I-26&order%5Bi%5D=1&order%5Bdir%5D=asc';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const MAX_WAIT_MS  = 20000;  // your original generous handshake window — but now exits as soon as the camera's stream shows up
const DEAD_ROW_MS  = 6000;   // if NOTHING fires after a click, give up on that attempt and try again
const MAX_ATTEMPTS = 3;      // 1st = simulated click, then real mouse clicks

// Runs INSIDE the page (must be self-contained — Puppeteer serializes it). Finds the row's
// "Show Video" control and either clicks it (mode 'dispatch') or returns its on-screen
// position so a real mouse click can be made (mode 'locate'). Picks the INNERMOST element
// whose text is "Show Video": parents come before children in document order, so taking
// the first match (what this used to do) clicks a wrapping <td>/<div> whenever the markup
// puts the same text on both, and the click never reaches the button's handler.
function showVideoInPage(rowIndex, mode) {
    const r = document.querySelectorAll('table tbody tr')[rowIndex];
    if (!r) return null;
    r.scrollIntoView({ block: 'center', behavior: 'instant' });
    const label = (el) => (el.textContent || el.value || '').trim().toLowerCase();
    const matches = [...r.querySelectorAll('button, a, span, td, div, input')].filter(el => label(el) === 'show video');
    if (!matches.length) return null;
    const inner = matches[matches.length - 1];
    const target = inner.closest('button, a, [role="button"]') || inner;
    if (mode === 'locate') {
        const b = target.getBoundingClientRect();
        return { x: b.left + b.width / 2, y: b.top + b.height / 2, tag: target.tagName };
    }
    const fire = (t) => target.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
    fire('mousedown'); fire('mouseup'); fire('click');
    fire('mousedown'); fire('mouseup'); fire('click');
    return { tag: target.tagName, cls: String(target.className || '').slice(0, 60) };
}

// Writes captured tokens/hosts into the tokenConfig + cameraChannels blocks of index.html.
function mergeTokens(htmlContent, liveChannelsData) {
    let count = 0;
    for (const [channelName, freshData] of Object.entries(liveChannelsData)) {
        const numMatch = channelName.match(/\d+/);
        if (!numMatch || !freshData.token) continue;   // never write a blank token over a good one
        const numId = numMatch[0];

        const looserTokenRegex = new RegExp(`(['"]chan-${numId}_[lL]['"]\\s*:\\s*['"])[^'"]*(['"])`, 'g');
        const looserHostRegex = new RegExp(`({\\s*host\\s*:\\s*['"])[^'"]*(['"]\\s*,\\s*chan\\s*:\\s*['"]chan-${numId}_[lL]['"])`, 'g');

        if (looserTokenRegex.test(htmlContent)) {
            htmlContent = htmlContent.replace(looserTokenRegex, `$1${freshData.token}$2`);
            console.log(`✅ Synced Token for Camera Number: ${numId} ➔ ${freshData.token}`);
            count++;
        }
        if (looserHostRegex.test(htmlContent)) {
            htmlContent = htmlContent.replace(looserHostRegex, `$1${freshData.host}$2`);
        }
    }
    const timestampStr = new Date().toISOString().replace('T', ' ').substring(0, 19) + ' UTC';
    htmlContent = htmlContent.replace(/"updated"\s*:\s*"[^"]*"/g, `"updated": "${timestampStr}"`);
    return { html: htmlContent, count };
}

async function run() {
    const puppeteer = require('puppeteer');
    const browser = await puppeteer.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-web-security'],
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 4000 });
    await page.setUserAgent(UA);

    let liveChannelsData = {};
    let activity = false;       // did the current click make the page do anything at all?
    let clickToken = null;      // token minted by THIS click's GetSecureTokenUriBySourceId call
    let seenTokens = new Set(); // tokens of every playlist that loaded OK since the click
    let allReqs = [], consoleErrs = [], diagPrinted = false;
    const STATIC_RE = /\.(png|jpe?g|gif|svg|ico|css|woff2?|ttf|map)(\?|$)/i;

    page.on('request', (req) => {
        const u = req.url();
        if (u.includes('GetSecureTokenUriBySourceId') || u.includes('.m3u8') || u.includes('stream') || u.includes('.services.ncdot.gov')) activity = true;
        if (!STATIC_RE.test(u) && allReqs.length < 40) allReqs.push(req.method() + ' ' + u.split('?')[0]);
    });
    page.on('pageerror', (e) => { if (consoleErrs.length < 5) consoleErrs.push('pageerror: ' + String(e.message).slice(0, 160)); });
    page.on('console', (m) => { if (m.type() === 'error' && consoleErrs.length < 5) consoleErrs.push('console: ' + m.text().slice(0, 160)); });

    // Network Token Interceptor
    page.on('response', async (response) => {
        const url = response.url();

        // The click's own token (so we can tell which playlist belongs to the camera we clicked)
        const req = response.request();
        if (req.method() === 'POST' && url.includes('GetSecureTokenUriBySourceId') && !clickToken) {
            try { const m = (await response.text()).match(/token=([0-9a-fA-F]+)/); if (m) clickToken = m[1]; } catch (e) {}
        }

        // ANY playlist (index.m3u8, manifest.m3u8, xflow.m3u8, ...) that loaded OK.
        // Each URL carries its own chan + token, so recording by its own chan is always consistent.
        if (url.includes('.m3u8') && response.ok()) {
            const chanMatch = url.match(/(chan-[0-9a-zA-Z_]+)/i);
            if (chanMatch) {
                const detectedChan = chanMatch[1].toLowerCase();
                try {
                    const parsedUrl = new URL(url);
                    const hostPrefix = parsedUrl.hostname.split('.')[0];
                    const tokenVal = parsedUrl.searchParams.get('token') || '';
                    if (!tokenVal) return;   // tokenless URL — don't let it blank out a real token
                    liveChannelsData[detectedChan] = { host: hostPrefix, token: tokenVal };
                    seenTokens.add(tokenVal);
                    console.log(`[Captured] ${detectedChan}`);
                } catch (e) {}
            }
        }
    });

    console.log('Opening camera database list (length=50)...');
    await page.goto(TARGET_URL, { waitUntil: 'networkidle2', timeout: 90000 });
    await sleep(6000);
    await page.keyboard.press('Escape');

    console.log('Processing video rows...');

    const totalRows = await page.evaluate(() => document.querySelectorAll('table tbody tr').length);
    console.log(`Processing ${totalRows} data rows sequentially.`);

    let videoRows = 0, capturedRows = 0;

    for (let i = 0; i < totalRows; i++) {
        let got = false, hasButton = true;

        for (let attempt = 0; attempt < MAX_ATTEMPTS && !got && hasButton; attempt++) {
            await page.keyboard.press('Escape');   // clean slate: no leftover modal in the way
            await sleep(250);
            activity = false; clickToken = null; seenTokens = new Set(); allReqs = [];

            let info = null;
            if (attempt === 0) {
                info = await page.evaluate(showVideoInPage, i, 'dispatch');
            } else {
                // Trusted mouse click, twice — works even if the site ignores simulated clicks.
                const pos = await page.evaluate(showVideoInPage, i, 'locate');
                if (pos) { info = pos; await page.mouse.click(pos.x, pos.y); await sleep(120); await page.mouse.click(pos.x, pos.y); }
            }
            if (!info) { hasButton = false; break; }   // no "Show Video" on this row — skip it

            // Wait for THIS camera's playlist (the one carrying the token this click minted).
            const t0 = Date.now();
            while (Date.now() - t0 < MAX_WAIT_MS) {
                if (clickToken && seenTokens.has(clickToken)) { got = true; break; }
                if (!activity && Date.now() - t0 > DEAD_ROW_MS) break;   // nothing happened at all
                await sleep(150);
            }

            if (!got && !diagPrinted) {
                diagPrinted = true;   // print once, on the first miss, so a failing run explains itself
                const rowHtml = await page.evaluate((idx) => {
                    const r = document.querySelectorAll('table tbody tr')[idx];
                    return r ? r.outerHTML.replace(/\s+/g, ' ').replace(/(src|href)="[^"]{50,}"/g, '$1="..."').slice(0, 1200) : '(row gone)';
                }, i);
                console.log(`  [diag] attempt ${attempt + 1}, url=${page.url()} title=${await page.title()}`);
                console.log(`  [diag] clicked: ${JSON.stringify(info)} activity=${activity} clickToken=${clickToken ? 'yes' : 'no'}`);
                console.log(`  [diag] row: ${rowHtml}`);
                console.log(`  [diag] requests after click: ${allReqs.slice(0, 15).join(' | ') || '(none)'}`);
                console.log(`  [diag] page errors: ${consoleErrs.join(' | ') || '(none)'}`);
            }

            // Close the player modal immediately to reset network channels
            await page.evaluate(() => {
                const closeElements = [...document.querySelectorAll('button, a, span, .close, [data-dismiss="modal"]')];
                const closeBtn = closeElements.find(el => {
                    const txt = el.textContent?.trim() || '';
                    return txt.toLowerCase() === 'close' || txt === '×' || el.classList.contains('close');
                });
                if (closeBtn) closeBtn.click();
            });
            await page.keyboard.press('Escape');
            await sleep(got ? 500 : 800);   // settlement padding before the next click
        }

        if (hasButton) { videoRows++; if (got) capturedRows++; }
    }

    console.log(`Rows with a Show Video button: ${videoRows}, camera stream captured for: ${capturedRows}`);

    await sleep(4000);
    await browser.close();

    // Merge logic for index.html variable syncing
    const indexPath = path.join(__dirname, 'docs/index.html');
    if (!fs.existsSync(indexPath)) {
        console.error('❌ Missing target index.html layout file.');
        process.exit(1);
    }

    console.log('\nProcessing Captured Stream Values and merging to index.html...');
    const { html, count } = mergeTokens(fs.readFileSync(indexPath, 'utf8'), liveChannelsData);

    if (count > 0) {
        fs.writeFileSync(indexPath, html, 'utf8');
        console.log(`\n🎉 Success! Synchronized ${count} target camera tokens inside index.html variables.`);
    } else {
        // Fail the run (red X in Actions) instead of "succeeding" while the site quietly goes stale.
        console.error('\n❌ Synchronization loop concluded but no target markers were written.');
        process.exit(1);
    }
}

if (require.main === module) {
    run().catch(err => { console.error('⛔ Critical script exception:', err); process.exit(1); });
}
module.exports = { mergeTokens, showVideoInPage };
