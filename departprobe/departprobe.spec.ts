// Depart panel probe (2026-12-23). ONE-SHOT diagnostic for the
// "bot departs only 4 routes per click" fault. It replicates the
// main bot's exact environment (Desktop Chrome device, 1280x720
// viewport) and its exact panel-open path (click the #mapRoutes
// tile, wait for #departAll), then dumps the panel's real state
// over time: #departAll button text, full page HTML, screenshots,
// LANDED/#CL- counts, a scroll test, and ONE real depart click with
// full network capture - so the chunking layer (panel rendering vs
// server response) can be read off the evidence instead of guessed.
//
// Outputs (departprobe-out/, committed back by the workflow):
//   summary.json    timed panel facts + viewport facts
//   requests.json   redacted XHR/fetch capture (netprobe pattern)
//   a.html / a.png  page HTML + screenshot right after panel open
//   c.html / c.png  same after the scroll test
// Recon discipline: never throw on a missing panel, log everything
// with a [Departprobe] prefix, write outputs incrementally, always
// commit whatever was captured.

import { test, type Request, type Response } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { GeneralUtils } from '../utils/general.utils';

test.setTimeout(600000);

const OUT = 'departprobe-out';
const MAX_ENTRIES = 300;
const BODY_SLICE = 2000;

function log(msg: string) {
    console.log('[Departprobe] ' + msg);
}

function writeFile(name: string, content: string) {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, name), content, 'utf8');
}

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

test('Depart panel probe', async ({ page }) => {
    const startedAt = Date.now();
    const summary: Record<string, unknown> = { runStartedAt: new Date().toISOString() };
    const saveSummary = () => writeFile('summary.json', JSON.stringify(summary, null, 2));
    const entries: CapturedEntry[] = [];
    const bodyJobs: Promise<void>[] = [];
    let seq = 0;
    let phase = 'pre-login';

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

    const panelFacts = async (tag: string) => {
        const facts = await page
            .evaluate(() => {
                const btn = document.querySelector('#departAll');
                const bodyText = document.body ? document.body.innerText : '';
                let scrollableInfo: string | null = null;
                if (btn) {
                    let el: HTMLElement | null = btn as HTMLElement;
                    for (let i = 0; i < 8 && el; i++) {
                        if (el.scrollHeight > el.clientHeight + 10) {
                            scrollableInfo =
                                el.tagName + '#' + (el.id || '') +
                                ' clientHeight=' + el.clientHeight +
                                ' scrollHeight=' + el.scrollHeight;
                            break;
                        }
                        el = el.parentElement;
                    }
                }
                return {
                    btnPresent: !!btn,
                    btnText: btn ? (btn as HTMLElement).innerText : null,
                    btnVisible: btn ? !!(btn as HTMLElement).offsetParent : false,
                    innerWidth: window.innerWidth,
                    innerHeight: window.innerHeight,
                    devicePixelRatio: window.devicePixelRatio,
                    landedCount: (bodyText.match(/LANDED/g) || []).length,
                    clCount: (bodyText.match(/#CL-/g) || []).length,
                    bodyTextExcerpt: bodyText.slice(0, 2500),
                    scrollableAncestor: scrollableInfo,
                };
            })
            .catch((e) => ({ error: String(e).slice(0, 200) }));
        summary['panel_' + tag] = facts;
        saveSummary();
        log(`Panel facts [${tag}]: ` + JSON.stringify(facts).slice(0, 400));
        return facts;
    };

    try {
        fs.rmSync(OUT, { recursive: true, force: true });

        // --- Login + arrival (same path as snapshot/netprobe). ----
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
        saveSummary();
        if (!arrived) {
            log('Never arrived at the game map; dumping captured traffic.');
        } else {
            await page.waitForTimeout(3000);

            // --- Open the panel EXACTLY like the main bot: tile
            // click, then wait for #departAll to be visible. -------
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
                log(`Open attempt ${attempt}: ${open ? 'panel open' : 'not open'}`);
            }
            summary.panelOpen = open;
            saveSummary();

            if (open) {
                // Dump A: immediately after open.
                await panelFacts('A_immediate');
                writeFile('a.html', await page.content().catch(() => ''));
                await page.screenshot({ path: path.join(OUT, 'a.png') }).catch(() => {});

                // Dump B: after 20s idle - does the list grow alone?
                phase = 'idle-wait';
                await page.waitForTimeout(20000);
                await panelFacts('B_after20s');

                // Scroll test: wheel over the panel + force the
                // scrollable ancestor (if any) to its bottom.
                phase = 'scroll-test';
                const box = await page.locator('#departAll').boundingBox().catch(() => null);
                if (box) {
                    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
                    for (let i = 0; i < 6; i++) {
                        await page.mouse.wheel(0, 600).catch(() => {});
                        await page.waitForTimeout(400);
                    }
                }
                await page
                    .evaluate(() => {
                        const btn = document.querySelector('#departAll');
                        if (!btn) return;
                        let el: HTMLElement | null = btn as HTMLElement;
                        for (let i = 0; i < 8 && el; i++) {
                            if (el.scrollHeight > el.clientHeight + 10) {
                                el.scrollTop = el.scrollHeight;
                                return;
                            }
                            el = el.parentElement;
                        }
                    })
                    .catch(() => {});
                await page.waitForTimeout(2500);
                await panelFacts('C_afterScroll');
                writeFile('c.html', await page.content().catch(() => ''));
                await page.screenshot({ path: path.join(OUT, 'c.png') }).catch(() => {});

                // ONE real depart click, network captured.
                phase = 'depart-click';
                await page.locator('#departAll').click({ timeout: 10000 }).catch((e) =>
                    log(`Depart click failed: ${String(e).slice(0, 160)}`)
                );
                await page.waitForTimeout(5000);
                await panelFacts('D_afterClick');
                phase = 'idle-after-click';
                await page.waitForTimeout(2000);
            }
        }
    } catch (e) {
        log('Probe aborted with: ' + String(e).slice(0, 300));
        summary.aborted = String(e).slice(0, 300);
        saveSummary();
    }

    await Promise.allSettled(bodyJobs);
    summary.entriesCaptured = entries.length;
    summary.requests = entries.filter((e) => e.kind === 'request').length;
    summary.responses = entries.filter((e) => e.kind === 'response').length;
    writeFile('requests.json', JSON.stringify(entries, null, 2));
    saveSummary();
    log(`Done: ${entries.length} XHR/fetch entries captured.`);
});
