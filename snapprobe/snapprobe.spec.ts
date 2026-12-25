// Snapshot-open probe (2026-12-25). The fleet snapshot collector
// has failed 4 consecutive hourly runs (21:22Z, 22:22Z, 23:22Z,
// 00:22Z on 2026-12-24/25) with "open: ROUTES panel did not open
// after 2 tile clicks" while the page itself loads fine and the
// main bot's tile panels work. This probe replicates the
// snapshot's opening sequence VERBATIM (login -> #mapRoutes
// arrival -> 3s settle -> dismiss click (400,20) ->
// moveAndClick(#mapRoutes img) -> wait #departAll visible 15s,
// 2 attempts) and instruments every step: screenshots, tile
// geometry, elementFromPoint at the tile centre, #departAll
// ancestor visibility, and network requests after the click.
// If the verbatim sequence fails, variant B waits 60s and
// retries once (cold-page test); variant C clicks the tile
// element itself instead of its img child. Read-only: the only
// clicks are the panel tile and a dismiss click, exactly what
// the snapshot itself does. Incremental writes, never throws.

import { test } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { GeneralUtils } from '../utils/general.utils';

test.setTimeout(1200000);

const OUT = 'snapprobe-out';

function log(msg: string) {
    console.log('[Snapprobe] ' + msg);
}

function writeFile(name: string, content: string) {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, name), content, 'utf8');
}

test('Snapshot open probe - ROUTES panel opening diagnosis', async ({ page }) => {
    const summary: Record<string, unknown> = { runStartedAt: new Date().toISOString(), probe: 'snapopen-1' };
    const saveSummary = () => writeFile('summary.json', JSON.stringify(summary, null, 2));
    const requests: string[] = [];

    page.on('request', (req) => {
        const u = req.url();
        if (u.includes('routes') || u.includes('popup') || u.includes('depart')) {
            requests.push(u);
            summary.requests = requests.slice(-40);
            saveSummary();
        }
    });

    const panelOpen = async (timeoutMs: number): Promise<boolean> =>
        await page
            .locator('#departAll')
            .waitFor({ state: 'visible', timeout: timeoutMs })
            .then(() => true)
            .catch(() => false);

    const facts = async (tag: string) => {
        const f = await page
            .evaluate(() => {
                const vis = (el: Element | null): boolean => {
                    if (!el) return false;
                    const h = el as HTMLElement;
                    const cs = window.getComputedStyle(h);
                    return cs.display !== 'none' && cs.visibility !== 'hidden' && !!h.offsetParent;
                };
                const tile = document.querySelector('#mapRoutes');
                const img = tile ? tile.querySelector('img') : null;
                const r = (img || tile)?.getBoundingClientRect();
                let atPoint = 'n/a';
                if (r) {
                    const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
                    if (el) atPoint = el.tagName + (el.id ? '#' + el.id : '') + ((el as HTMLElement).className ? '.' + String((el as HTMLElement).className).slice(0, 40) : '');
                }
                const da = document.querySelector('#departAll');
                let daChain = 'absent';
                if (da) {
                    const parts: string[] = [];
                    let cur: Element | null = da;
                    for (let i = 0; i < 5 && cur; i++) {
                        const cs = window.getComputedStyle(cur);
                        parts.push(`${cur.tagName}${cur.id ? '#' + cur.id : ''}[display=${cs.display},vis=${cs.visibility}]`);
                        cur = cur.parentElement;
                    }
                    daChain = parts.join(' < ');
                }
                return {
                    tileRect: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null,
                    atPoint,
                    tileVisible: vis(tile),
                    departAllCount: document.querySelectorAll('#departAll').length,
                    departAllVisible: vis(da),
                    departAllChain: daChain,
                    bodyTextStart: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 220),
                };
            })
            .catch((e) => ({ error: String(e).slice(0, 160) }));
        summary['facts_' + tag] = f;
        saveSummary();
        log(`Facts [${tag}]: ` + JSON.stringify(f).slice(0, 600));
        await page.screenshot({ path: path.join(OUT, tag + '.png') }).catch(() => {});
        return f;
    };

    try {
        fs.rmSync(OUT, { recursive: true, force: true });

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
        saveSummary();
        if (!arrived) {
            log('Never arrived at the game map.');
        } else {
            await page.waitForTimeout(3000);
            await facts('t0_arrived');

            // --- Verbatim snapshot opening, 2 attempts. ---------
            let open = false;
            for (let attempt = 1; attempt <= 2 && !open; attempt++) {
                await page.mouse.click(400, 20).catch(() => {});
                await GeneralUtils.moveAndClick(page, page.locator('#mapRoutes').locator('img'), 30000).catch((e) => log('moveAndClick error: ' + String(e).slice(0, 140)));
                open = await panelOpen(15000);
                log(`Verbatim attempt ${attempt}: ${open ? 'OPEN' : 'not open'}`);
                summary['verbatimAttempt' + attempt] = open;
                saveSummary();
                await facts('t1_attempt' + attempt);
            }
            summary.verbatimOpen = open;
            saveSummary();

            if (!open) {
                // --- Variant B: warm page, wait 60s, retry. -----
                log('Variant B: waiting 60s for a warm page, then retrying verbatim.');
                await page.waitForTimeout(60000);
                await page.mouse.click(400, 20).catch(() => {});
                await GeneralUtils.moveAndClick(page, page.locator('#mapRoutes').locator('img'), 30000).catch(() => {});
                const openB = await panelOpen(15000);
                summary.variantB_warmRetry = openB;
                saveSummary();
                log(`Variant B: ${openB ? 'OPEN' : 'not open'}`);
                await facts('t2_variantB');
                open = openB;
            }

            if (!open) {
                // --- Variant C: click the tile, not the img. ----
                log('Variant C: clicking #mapRoutes itself.');
                await page.mouse.click(400, 20).catch(() => {});
                await GeneralUtils.moveAndClick(page, page.locator('#mapRoutes'), 30000).catch(() => {});
                const openC = await panelOpen(15000);
                summary.variantC_tileClick = openC;
                saveSummary();
                log(`Variant C: ${openC ? 'OPEN' : 'not open'}`);
                await facts('t3_variantC');
                open = openC;
            }

            summary.finalOpen = open;
            saveSummary();
        }
    } catch (e) {
        log('Probe aborted with: ' + String(e).slice(0, 300));
        summary.aborted = String(e).slice(0, 300);
        saveSummary();
    }
    saveSummary();
    log('Done.');
});
