// Network probe for the fleet snapshot pagination fault (2026-12-05).
// ONE-SHOT, READ-ONLY in game: it logs in with the bot's own login,
// opens the ROUTES panel, and records the XHR/fetch traffic behind
// the Routes list's pagination - specifically what request a "next
// page" click actually sends. It never clicks Depart / Buy / Sell /
// Repair / Check / Deliver; the only clicks are the panel tile, the
// Routes tab button and the Routes list's own pagination links (the
// exact clicks the snapshot collector already makes).
//
// Why this probe exists: the snapshot collector pages the Routes
// list by clicking elements whose onclick is
// Ajax('routes.php?start=N', ...). While it walks, the list can
// shift by one row across a page break (a boundary row is served
// twice, the row behind it never served), so the capture closes
// one row short (drift; v2 recovery unhealed 8 times) or a page
// signature repeats forever (loop; v2 unhealed 2 times, the second
// closing at 184/231 rows). Same-round re-walks cannot heal either
// shape. The v3 idea - re-walk at a half-page phase shift and union
// the two passes - needs to know whether the paging request can be
// replayed with an arbitrary start. The browser-side check already
// proved the page URL ignores ?start= (the game is an SPA; the
// visible Next link is javascript:void(0)). This probe goes one
// layer down: the network request the in-page Ajax() call fires.
//
// What it captures (netprobe-out/, committed back by the workflow):
//   requests.json  every XHR/fetch request+response from before
//                  login to the end: phase tag (which click it
//                  followed), method, URL, postData, status,
//                  content-type, and the first ~2000 chars of the
//                  response body. Headers are deliberately NOT
//                  recorded (they carry the session cookie). Any
//                  postData or URL parameter whose name smells like
//                  a credential is redacted before it hits disk.
//   ajax-source.txt  String(window.Ajax) from the live page - the
//                  function every pagination onclick calls; its
//                  source shows how the request is built.
//   summary.json   arrival/open facts, the page signature and the
//                  inventory of routes.php?start=N values present
//                  before/after each pagination click, entry counts.
//
// Decisive extra (the whole point of v3): after the two real clicks
// the probe replays ONE pagination call with its start rewritten
// from an offered value to start=10 - a half-page phase shift no
// link offers - by editing that element's own onclick attribute
// and clicking it, so the request goes out through the game's own
// Ajax() call with every other argument untouched. If the rendered
// page then starts at page 1's 11th row, the server honours
// arbitrary offsets and a phase-shifted union re-walk (v3) is
// viable; if it renders page 1 or page 2 again, it does not.
//
// Recon discipline (learned 2026-11-18): never throw on a missing
// panel - log everything with a [Netprobe] prefix, always write the
// output files, let the workflow commit whatever was captured.

import { test, type Request, type Response } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { GeneralUtils } from '../utils/general.utils';

test.setTimeout(600000);

const OUT = 'netprobe-out';
const MAX_ENTRIES = 300;
const BODY_SLICE = 2000;

function log(msg: string) {
    console.log('[Netprobe] ' + msg);
}

function writeFile(name: string, content: string) {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, name), content, 'utf8');
}

// Credentials must never reach disk: the login exchange itself may
// travel as XHR. Any field/parameter named like a credential has its
// value replaced; a postData body that even mentions a password
// field is dropped wholesale.
const SENSITIVE = /pass(word)?|pwd|token|secret|session|auth/i;

function redactUrl(url: string): string {
    try {
        const u = new URL(url);
        for (const k of Array.from(u.searchParams.keys()))
            if (SENSITIVE.test(k)) u.searchParams.set(k, 'REDACTED');
        return u.toString();
    } catch {
        return url;
    }
}

function redactPostData(data: string | null): string | null {
    if (data === null) return null;
    if (/pass(word)?|pwd/i.test(data)) return '[redacted: credential field present]';
    return data.slice(0, BODY_SLICE);
}

interface CapturedEntry {
    seq: number;
    phase: string;
    kind: 'request' | 'response';
    atMs: number;
    method?: string;
    url: string;
    resourceType?: string;
    postData?: string | null;
    status?: number;
    contentType?: string;
    bodyLength?: number;
    bodyExcerpt?: string;
    bodyError?: string;
}

test('Pagination network probe (read-only)', async ({ page }) => {
    const startedAt = Date.now();
    const summary: Record<string, unknown> = { runStartedAt: new Date().toISOString() };
    const entries: CapturedEntry[] = [];
    const bodyJobs: Promise<void>[] = [];
    let seq = 0;
    let phase = 'pre-login';

    // Listeners go on BEFORE login so the panel-open and tab-load
    // requests are captured too, not just the pagination clicks.
    page.on('request', (req: Request) => {
        const type = req.resourceType();
        if (type !== 'xhr' && type !== 'fetch') return;
        if (entries.length >= MAX_ENTRIES) return;
        entries.push({
            seq: seq++,
            phase,
            kind: 'request',
            atMs: Date.now() - startedAt,
            method: req.method(),
            url: redactUrl(req.url()),
            resourceType: type,
            postData: redactPostData(req.postData()),
        });
    });
    page.on('response', (res: Response) => {
        const type = res.request().resourceType();
        if (type !== 'xhr' && type !== 'fetch') return;
        if (entries.length >= MAX_ENTRIES) return;
        const entry: CapturedEntry = {
            seq: seq++,
            phase,
            kind: 'response',
            atMs: Date.now() - startedAt,
            method: res.request().method(),
            url: redactUrl(res.url()),
            resourceType: type,
            status: res.status(),
            contentType: (res.headers()['content-type'] || '').slice(0, 120),
        };
        entries.push(entry);
        // Body capture is async; the job mutates the entry in place
        // and is awaited before anything is written to disk.
        bodyJobs.push(
            res
                .text()
                .then((body) => {
                    entry.bodyLength = body.length;
                    entry.bodyExcerpt = body.slice(0, BODY_SLICE);
                })
                .catch((e) => {
                    entry.bodyError = String(e).slice(0, 200);
                })
        );
    });

    // Same row-shape signature the snapshot collector uses: first
    // #CL- route number + number of #CL- blocks in #routesContainer.
    const containerText = async (): Promise<string> =>
        await page
            .evaluate(() => {
                const el = document.querySelector('#routesContainer');
                return el ? (el as HTMLElement).innerText : '';
            })
            .catch(() => '');
    const rowShape = (text: string): string => {
        const first = /#(CL-\S+)/.exec(text);
        const count = (text.match(/#CL-/g) || []).length;
        return (first ? first[1] : '') + '|' + count;
    };
    // Signature + the page's #CL- numbers in display order. The
    // ordered list is what the phase-shift verdict is read from:
    // the shifted page must open with page 1's 11th number.
    const pageFacts = (text: string) => ({
        signature: rowShape(text),
        cls: Array.from(text.matchAll(/#(CL-\S+)/g)).map((m) => m[1]),
    });
    const waitSettled = async (): Promise<string> => {
        let lastShape = '';
        let stable = 0;
        let text = '';
        for (let s = 0; s < 40 && stable < 3; s++) {
            await page.waitForTimeout(300);
            text = await containerText();
            const shape = rowShape(text);
            if (shape === lastShape) stable++;
            else stable = 0;
            lastShape = shape;
        }
        return text;
    };
    const awaitPageChange = async (fromShape: string): Promise<boolean> => {
        for (let s = 0; s < 30; s++) {
            await page.waitForTimeout(300);
            if (rowShape(await containerText()) !== fromShape) return true;
        }
        return false;
    };
    // All routes.php?start=N values the current page offers.
    const startsInventory = async (): Promise<number[]> =>
        await page
            .evaluate(() => {
                const root = document.querySelector('#routesContainer');
                if (!root) return [];
                const out = new Set<number>();
                for (const e of Array.from(root.querySelectorAll('[onclick]'))) {
                    const m = /routes\.php\?start=(\d+)/.exec(e.getAttribute('onclick') || '');
                    if (m) out.add(parseInt(m[1], 10));
                }
                return Array.from(out).sort((a, b) => a - b);
            })
            .catch(() => []);
    // The exact click the snapshot collector makes: the pagination
    // element carrying the smallest start GREATER than the current
    // page's start. Returns that start, or -1 when there is none.
    const clickNextStart = async (cur: number): Promise<number> =>
        await page.evaluate((c: number) => {
            const root = document.querySelector('#routesContainer');
            if (!root) return -1;
            const starts: number[] = [];
            for (const e of Array.from(root.querySelectorAll('[onclick]'))) {
                const m = /routes\.php\?start=(\d+)/.exec(e.getAttribute('onclick') || '');
                if (m) starts.push(parseInt(m[1], 10));
            }
            const next = starts.filter((s) => s > c).sort((a, b) => a - b)[0];
            if (next === undefined) return -1;
            const el = Array.from(root.querySelectorAll('[onclick]')).find((e) =>
                (e.getAttribute('onclick') || '').includes('routes.php?start=' + next)
            );
            if (!el) return -1;
            (el as HTMLElement).click();
            return next;
        }, cur);

    try {
        // Clear last run's outputs so stale files can never pose as
        // this run's products.
        fs.rmSync(OUT, { recursive: true, force: true });

        // --- Login + arrival (snapshot collector's verified path). -
        phase = 'login';
        const generalUtils = new GeneralUtils(page);
        await generalUtils.login(page);
        let arrived = false;
        for (let s = 0; s < 180; s += 5) {
            const n = await page.locator('#mapRoutes').count().catch(() => 0);
            if (n > 0) {
                arrived = true;
                log(`Arrived at game map after ~${s}s.`);
                break;
            }
            await page.waitForTimeout(5000);
        }
        summary.arrived = arrived;
        summary.finalUrl = page.url();
        if (!arrived) {
            log('Never arrived at the game map; dumping whatever traffic was captured.');
        } else {
            await page.waitForTimeout(3000);

            // --- Open the ROUTES panel (snapshot's sequence; proof
            // of open is #departAll visible, never the click). ------
            phase = 'panel-open';
            const panelOpen = async (): Promise<boolean> =>
                await page
                    .locator('#departAll')
                    .waitFor({ state: 'visible', timeout: 15000 })
                    .then(() => true)
                    .catch(() => false);
            let open = false;
            for (let attempt = 1; attempt <= 2 && !open; attempt++) {
                await page.mouse.click(400, 20).catch(() => {});
                await GeneralUtils.moveAndClick(
                    page,
                    page.locator('#mapRoutes').locator('img'),
                    30000
                ).catch(() => {});
                open = await panelOpen();
                log(`Open attempt ${attempt}: ${open ? 'panel open (#departAll visible)' : 'not open'}`);
            }
            summary.panelOpen = open;

            if (open) {
                // --- Routes tab, settle, baseline page facts. ------
                phase = 'routes-tab';
                const btn = page.locator('.listBtns', { hasText: 'Routes' }).first();
                await btn.click({ timeout: 10000 }).catch((e) =>
                    log(`Routes tab click failed: ${String(e).slice(0, 120)}`)
                );
                const text1 = await waitSettled();
                const page1 = {
                    ...pageFacts(text1),
                    startsOffered: await startsInventory(),
                };
                summary.page1 = page1;
                log(`Page 1: signature ${page1.signature}, starts offered ${JSON.stringify(page1.startsOffered)}`);

                // The Ajax() function every pagination onclick calls:
                // its source shows how the request is constructed.
                const ajaxSource = await page
                    .evaluate(() => {
                        const w = window as unknown as Record<string, unknown>;
                        try {
                            return typeof w['Ajax'] === 'function'
                                ? String(w['Ajax']).slice(0, 4000)
                                : 'typeof window.Ajax = ' + typeof w['Ajax'];
                        } catch (e) {
                            return 'error reading window.Ajax: ' + String(e);
                        }
                    })
                    .catch(() => '');
                writeFile('ajax-source.txt', ajaxSource);
                summary.ajaxSourceLength = ajaxSource.length;
                log(`window.Ajax source captured (${ajaxSource.length} chars).`);

                // --- Pagination click 1: page 1 -> page 2. ---------
                phase = 'click-next-1';
                const fromShape1 = rowShape(text1);
                const clicked1 = await clickNextStart(0);
                summary.clicked1 = clicked1;
                log(`Pagination click 1: start=${clicked1}`);
                const changed1 = clicked1 >= 0 ? await awaitPageChange(fromShape1) : false;
                summary.pageChanged1 = changed1;
                if (changed1) {
                    const text2 = await waitSettled();
                    const page2 = {
                        ...pageFacts(text2),
                        startsOffered: await startsInventory(),
                    };
                    summary.page2 = page2;
                    log(`Page 2: signature ${page2.signature}, starts offered ${JSON.stringify(page2.startsOffered)}`);

                    // --- Pagination click 2: page 2 -> page 3. -----
                    phase = 'click-next-2';
                    const clicked2 = await clickNextStart(clicked1);
                    summary.clicked2 = clicked2;
                    log(`Pagination click 2: start=${clicked2}`);
                    const changed2 = clicked2 >= 0 ? await awaitPageChange(rowShape(text2)) : false;
                    summary.pageChanged2 = changed2;
                    if (changed2) {
                        const text3 = await waitSettled();
                        const page3 = {
                            ...pageFacts(text3),
                            startsOffered: await startsInventory(),
                        };
                        summary.page3 = page3;
                        log(`Page 3: signature ${page3.signature}, starts offered ${JSON.stringify(page3.startsOffered)}`);
                    }
                }
                // --- Phase-shift test: replay one pagination call
                // with start rewritten to 10 (half a page), through
                // the game's own onclick/Ajax path. The element's
                // onclick attribute is edited in place and the
                // element clicked, so every other argument of the
                // real call is preserved byte for byte. -----------
                phase = 'phase-shift-test';
                const shapeBeforeShift = rowShape(await containerText());
                const rewritten = await page
                    .evaluate(() => {
                        const root = document.querySelector('#routesContainer');
                        if (!root) return null;
                        const el = Array.from(root.querySelectorAll('[onclick]')).find((e) =>
                            /routes\.php\?start=\d+/.test(e.getAttribute('onclick') || '')
                        );
                        if (!el) return null;
                        const oc = el.getAttribute('onclick') || '';
                        el.setAttribute('onclick', oc.replace(/routes\.php\?start=\d+/, 'routes.php?start=10'));
                        (el as HTMLElement).click();
                        return oc.slice(0, 200);
                    })
                    .catch(() => null);
                summary.phaseShiftOnclickOriginal = rewritten;
                log(`Phase-shift test: original onclick ${JSON.stringify(rewritten)}`);
                if (rewritten) {
                    const changedShift = await awaitPageChange(shapeBeforeShift);
                    summary.phaseShiftChanged = changedShift;
                    if (changedShift) {
                        const textShift = await waitSettled();
                        const shiftPage = {
                            ...pageFacts(textShift),
                            startsOffered: await startsInventory(),
                        };
                        summary.phaseShiftPage = shiftPage;
                        log(
                            `Phase-shift page: signature ${shiftPage.signature}; ` +
                                `opens with ${shiftPage.cls[0]} ` +
                                `(page 1's 11th row is ${page1.cls[10]}).`
                        );
                    }
                }
                phase = 'idle-after-clicks';
                await page.waitForTimeout(2000);
            }
        }
    } catch (e) {
        log('Probe aborted with: ' + String(e).slice(0, 300));
        summary.aborted = String(e).slice(0, 300);
    }

    await Promise.allSettled(bodyJobs);
    summary.entriesCaptured = entries.length;
    summary.requests = entries.filter((e) => e.kind === 'request').length;
    summary.responses = entries.filter((e) => e.kind === 'response').length;
    writeFile('requests.json', JSON.stringify(entries, null, 2));
    writeFile('summary.json', JSON.stringify(summary, null, 2));
    log(`Done: ${entries.length} XHR/fetch entries written to ${OUT}/requests.json.`);
});
