// Depart probe v5 (2026-12-24). Readiness test for the list-panel
// Depart button. Production evidence so far: in bot rounds the
// list click sometimes departs everything (17, 18, 19 in probes /
// lucky rounds), sometimes a part (10 of 20), sometimes ZERO with
// a 200 response - after which the panel hides for a minute+.
// Hypothesis: freshly landed aircraft are not immediately
// departable (post-landing turnaround); mode=all departs only
// the ready subset. A :44-gap probe sees mostly FRESH landings
// (the :37 bot round just swept), so: click once, record how
// many depart; wait 5 minutes; click again - if the remainder
// now departs, readiness is confirmed and the production fix is
// patient re-clicking. If the second click also departs 0,
// readiness is refuted.
// Read-mostly: the only game actions are the two Depart clicks
// (the bot's own routine action). Incremental writes, never throws.

import { test } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { GeneralUtils } from '../utils/general.utils';

test.setTimeout(1200000);

const OUT = 'departprobe-out';

function log(msg: string) {
    console.log('[Departprobe5] ' + msg);
}

function writeFile(name: string, content: string) {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, name), content, 'utf8');
}

test('Depart probe v5 - list depart readiness', async ({ page }) => {
    const summary: Record<string, unknown> = { runStartedAt: new Date().toISOString(), probe: 'v5-readiness' };
    const saveSummary = () => writeFile('summary.json', JSON.stringify(summary, null, 2));
    const departRequests: string[] = [];

    page.on('request', (req) => {
        if (req.url().includes('route_depart.php')) {
            departRequests.push(req.url());
            summary.departRequests = departRequests;
            saveSummary();
        }
    });

    const amount = async (): Promise<number | null> => {
        return await page
            .evaluate(() => {
                const span = document.querySelector('#listDepartAmount');
                if (!span) return null;
                const n = parseInt(((span as HTMLElement).innerText || '').replace(/[^0-9]/g, ''), 10);
                return Number.isNaN(n) ? null : n;
            })
            .catch(() => null);
    };

    const facts = async (tag: string) => {
        const f = await page
            .evaluate(() => {
                const span = document.querySelector('#listDepartAmount');
                const btn = span ? (span as HTMLElement).parentElement : null;
                const wrap = document.querySelector('#listDepartAll');
                const vis = (el: Element | null): boolean => {
                    if (!el) return false;
                    const h = el as HTMLElement;
                    if (!h.offsetParent && h.style.position !== 'fixed') return false;
                    const cs = window.getComputedStyle(h);
                    return cs.display !== 'none' && cs.visibility !== 'hidden';
                };
                return {
                    amount: span ? (span as HTMLElement).innerText : null,
                    btnVisible: vis(btn),
                    wrapVisible: vis(wrap),
                };
            })
            .catch((e) => ({ error: String(e).slice(0, 160) }));
        summary['facts_' + tag] = f;
        saveSummary();
        log(`Facts [${tag}]: ` + JSON.stringify(f));
        await page.screenshot({ path: path.join(OUT, tag + '.png') }).catch(() => {});
        return f;
    };

    const clickList = async (tag: string) => {
        const before = await amount();
        await page
            .locator('xpath=//span[@id="listDepartAmount"]/parent::button')
            .click({ timeout: 12000 })
            .then(() => log(`Click [${tag}] resolved.`))
            .catch((e) => log(`Click [${tag}] failed: ` + String(e).slice(0, 140)));
        await page.waitForTimeout(6000);
        const after = await amount();
        summary['click_' + tag] = { before, after };
        saveSummary();
        log(`Click [${tag}]: amount ${before} -> ${after}`);
        return { before, after };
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
            // Wait until at least 6 aircraft are landed (fresh ones
            // accumulate after the :37 bot sweep), max ~6 minutes.
            let a = await amount();
            for (let w = 0; w < 12 && (a === null || a < 6); w++) {
                log(`Waiting for landings: amount=${a}`);
                await page.waitForTimeout(30000);
                a = await amount();
            }
            summary.amountAtTest = a;
            saveSummary();
            await facts('t0_before');

            const c1 = await clickList('first');
            await facts('t1_after_first');

            // The readiness question: does time alone unlock the rest?
            log('Waiting 5 minutes before the second click...');
            await page.waitForTimeout(300000);
            await facts('t2_after_wait');
            const mid = await amount();

            const c2 = await clickList('second');
            await facts('t3_after_second');

            summary.verdict = {
                firstClickDeparted: c1.before !== null && c1.after !== null ? c1.before - c1.after : null,
                waitingAmount: mid,
                secondClickDeparted: c2.before !== null && c2.after !== null ? c2.before - c2.after : null,
            };
            saveSummary();
            log('Verdict: ' + JSON.stringify(summary.verdict));
        }
    } catch (e) {
        log('Probe aborted with: ' + String(e).slice(0, 300));
        summary.aborted = String(e).slice(0, 300);
        saveSummary();
    }
    saveSummary();
    log('Done.');
});
