// Depart probe v3 (2026-12-24). Why is the main-screen list-panel
// Depart button (#listDepartAll / #listDepartAmount) not VISIBLE
// in the bot's real module sequence, when probe v2 could click it?
// (Fix v1's live rounds 51396384245 / 51402519069: the button was
// in the DOM with the right count but boundingBox() waited the
// full 420s test timeout - the element was not visible, 0 departed,
// both rounds red. The hotfix gates the list path on visibility;
// this probe finds what makes it visible so the path can be used.)
//
// Method: log in (bot-identical environment), then step through
// candidate UI actions, dumping after each: the amount, whether
// the button/wrap are visible, and the ancestor chain of
// #listDepartAll with each ancestor's display/visibility - the
// chain names the exact container that is toggled. Steps:
//   S0 arrival baseline          S3 after page reload
//   S1 after blank click         S4 after clicking a flight row
//   S2 after modal open + close     (showFlightInfo)
// The first step that makes the button visible is the trigger.
// If it becomes visible, click it ONCE and verify amount -> 0.
// Screenshots s0..s4 committed alongside. Incremental writes,
// never throws.

import { test } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { GeneralUtils } from '../utils/general.utils';

test.setTimeout(900000);

const OUT = 'departprobe-out';

function log(msg: string) {
    console.log('[Departprobe3] ' + msg);
}

function writeFile(name: string, content: string) {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, name), content, 'utf8');
}

test('Depart probe v3 - list button visibility trigger', async ({ page }) => {
    const summary: Record<string, unknown> = { runStartedAt: new Date().toISOString(), probe: 'v3-visibility' };
    const saveSummary = () => writeFile('summary.json', JSON.stringify(summary, null, 2));

    const facts = async (tag: string) => {
        const f = await page
            .evaluate(() => {
                const span = document.querySelector('#listDepartAmount');
                const wrap = document.querySelector('#listDepartAll');
                const btn = span ? (span as HTMLElement).parentElement : null;
                const vis = (el: Element | null): boolean => {
                    if (!el) return false;
                    const h = el as HTMLElement;
                    if (!h.offsetParent && h.style.position !== 'fixed') return false;
                    const cs = window.getComputedStyle(h);
                    return cs.display !== 'none' && cs.visibility !== 'hidden';
                };
                const chain: string[] = [];
                let el: Element | null = wrap;
                for (let i = 0; i < 9 && el; i++) {
                    const h = el as HTMLElement;
                    const cs = window.getComputedStyle(h);
                    chain.push(
                        h.tagName + (h.id ? '#' + h.id : '') +
                        ' display=' + cs.display + ' vis=' + cs.visibility +
                        ' offParent=' + (h.offsetParent ? 'y' : 'n')
                    );
                    el = el.parentElement;
                }
                return {
                    amount: span ? (span as HTMLElement).innerText : null,
                    btnVisible: vis(btn),
                    wrapVisible: vis(wrap),
                    chain,
                };
            })
            .catch((e) => ({ error: String(e).slice(0, 200) }));
        summary['facts_' + tag] = f;
        saveSummary();
        log(`Facts [${tag}]: ` + JSON.stringify(f).slice(0, 500));
        await page.screenshot({ path: path.join(OUT, tag + '.png') }).catch(() => {});
        return f as { btnVisible?: boolean; amount?: string | null };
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
            let f = await facts('s0_arrival');
            let trigger = f.btnVisible ? 's0_arrival' : '';

            if (!trigger) {
                await page.mouse.click(400, 20).catch(() => {});
                await page.waitForTimeout(1500);
                f = await facts('s1_blankclick');
                if (f.btnVisible) trigger = 's1_blankclick';
            }

            if (!trigger) {
                // Open the routes modal (bot's old pre-open), then close it.
                await GeneralUtils.moveAndClick(page, page.locator('#mapRoutes').locator('img'), 30000).catch(() => {});
                await page.locator('#departAll').waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
                await page.waitForTimeout(1500);
                await page.mouse.click(400, 20).catch(() => {});
                await page.waitForTimeout(1500);
                f = await facts('s2_modal_open_close');
                if (f.btnVisible) trigger = 's2_modal_open_close';
            }

            if (!trigger) {
                await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
                await page.waitForTimeout(6000);
                f = await facts('s3_reload');
                if (f.btnVisible) trigger = 's3_reload';
            }

            if (!trigger) {
                // Click the first flight row (fires showFlightInfo).
                await page.locator('#flightInfoSecContainerContent .flight-list').first()
                    .click({ timeout: 6000 })
                    .catch((e) => log('Flight row click failed: ' + String(e).slice(0, 120)));
                await page.waitForTimeout(2500);
                f = await facts('s4_flightrow');
                if (f.btnVisible) trigger = 's4_flightrow';
            }

            summary.trigger = trigger || 'none';
            saveSummary();
            log(`Visibility trigger: ${trigger || 'none'}`);

            if (trigger) {
                // One real click on the now-visible button; verify.
                const before = await facts('s5_beforeClick');
                await page
                    .locator('xpath=//span[@id="listDepartAmount"]/parent::button')
                    .click({ timeout: 10000 })
                    .catch((e) => log('List click failed: ' + String(e).slice(0, 160)));
                await page.waitForTimeout(5000);
                const after = await facts('s6_afterClick');
                summary.clickBefore = before.amount ?? null;
                summary.clickAfter = after.amount ?? null;
                saveSummary();
            }
        }
    } catch (e) {
        log('Probe aborted with: ' + String(e).slice(0, 300));
        summary.aborted = String(e).slice(0, 300);
        saveSummary();
    }
    saveSummary();
    log('Done.');
});
