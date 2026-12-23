// Depart probe v2 (2026-12-24). Follow-up to v1, which proved the
// routes-panel modal button (#departAll) only ever sends the ids
// rendered in the modal's Departure List (4 at probe time, exactly
// the 4 .listDepartable rows present; static over 20s and scroll).
//
// v2 tests the OTHER depart-all button: the main-screen flight-info
// panel's #listDepartAll button (span #listDepartAmount), which in
// two manual browser checks departed 8 and 14 aircraft in ONE click
// (all landed at those moments). Question: in the bot's own
// 1280x720 environment, does #listDepartAmount count ALL landed
// aircraft, and does one click send all their ids to
// route_depart.php?mode=all?
//
// Method: log in during the :44-:06 quiet gap when the landed
// backlog is still small, record BOTH buttons' numbers, then WAIT
// in-game while the backlog grows (re-dumping every ~3 min, one
// page reload midway), and when the left amount reaches ~18 (or at
// the time cap) click the left Depart button ONCE and count the ids
// in the outgoing request. Re-open the modal afterwards for a
// same-moment comparison of #departAll. Outputs are written
// incrementally to departprobe-out/ and committed by the workflow.
//
// Safety: the click target is located via the visible
// #listDepartAmount span's parent button - never the hidden decoy
// button next to it. Playwright clicks are trusted events, so the
// game's !isTrusted hook on this button stays silent. Recon
// discipline: never throw, log with [Departprobe2], always write.

import { test, type Request, type Response } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { GeneralUtils } from '../utils/general.utils';

test.setTimeout(1500000);

const OUT = 'departprobe-out';
const MAX_ENTRIES = 400;
const BODY_SLICE = 2000;

function log(msg: string) {
    console.log('[Departprobe2] ' + msg);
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

test('Depart probe v2 - left panel depart-all', async ({ page }) => {
    const startedAt = Date.now();
    const summary: Record<string, unknown> = { runStartedAt: new Date().toISOString(), probe: 'v2-left-panel' };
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
    const saveRequests = () => writeFile('requests.json', JSON.stringify(entries, null, 2));

    const leftFacts = async (tag: string) => {
        const facts = await page
            .evaluate(() => {
                const wrap = document.querySelector('#listDepartAll');
                const span = document.querySelector('#listDepartAmount');
                const cont = document.querySelector('#flightInfoSecContainerContent');
                const contText = cont ? (cont as HTMLElement).innerText : '';
                return {
                    wrapPresent: !!wrap,
                    wrapVisible: wrap ? !!(wrap as HTMLElement).offsetParent : false,
                    amount: span ? (span as HTMLElement).innerText : null,
                    flightRows: cont ? cont.querySelectorAll('[id^="flightStatus2"]').length : -1,
                    landedInContainer: (contText.match(/LANDED/g) || []).length,
                    containerExcerpt: contText.slice(0, 800),
                };
            })
            .catch((e) => ({ error: String(e).slice(0, 200) }));
        summary['left_' + tag] = facts;
        saveSummary();
        log(`Left facts [${tag}]: ` + JSON.stringify(facts).slice(0, 300));
        return facts as { amount?: string | null };
    };

    const modalFacts = async (tag: string) => {
        const facts = await page
            .evaluate(() => {
                const btn = document.querySelector('#departAll');
                return {
                    btnPresent: !!btn,
                    btnText: btn ? (btn as HTMLElement).innerText : null,
                    departableRows: document.querySelectorAll('.listDepartable').length,
                    routeRows: document.querySelectorAll('[id^="routeMainList"]').length,
                };
            })
            .catch((e) => ({ error: String(e).slice(0, 200) }));
        summary['modal_' + tag] = facts;
        saveSummary();
        log(`Modal facts [${tag}]: ` + JSON.stringify(facts).slice(0, 300));
        return facts;
    };

    const openModal = async (): Promise<boolean> => {
        const open = await page
            .locator('#departAll')
            .waitFor({ state: 'visible', timeout: 15000 })
            .then(() => true)
            .catch(() => false);
        if (open) return true;
        await page.mouse.click(400, 20).catch(() => {});
        await GeneralUtils.moveAndClick(page, page.locator('#mapRoutes').locator('img'), 30000).catch(() => {});
        return await page
            .locator('#departAll')
            .waitFor({ state: 'visible', timeout: 15000 })
            .then(() => true)
            .catch(() => false);
    };

    try {
        fs.rmSync(OUT, { recursive: true, force: true });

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

            // Baseline: left panel first (no panel opened yet).
            phase = 'baseline';
            await leftFacts('baseline');
            const modalOpenBaseline = await openModal();
            summary.modalOpenBaseline = modalOpenBaseline;
            if (modalOpenBaseline) await modalFacts('baseline');
            // Close the modal again so the main screen is usable.
            await page.mouse.click(400, 20).catch(() => {});
            await page.waitForTimeout(1500);

            // Growth wait: re-dump every ~3 min; one reload midway;
            // stop when amount >= 18 or ~14 minutes elapsed.
            phase = 'growth-wait';
            const waitStart = Date.now();
            let reloaded = false;
            let amount = -1;
            for (let i = 0; i < 6; i++) {
                await page.waitForTimeout(170000);
                if (!reloaded && Date.now() - waitStart > 400000) {
                    await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
                    await page.waitForTimeout(8000);
                    reloaded = true;
                    summary.reloadedMidway = true;
                }
                const f = await leftFacts('growth' + i);
                const a = parseInt(String(f.amount ?? ''), 10);
                if (!Number.isNaN(a)) amount = a;
                log(`Growth check ${i}: amount=${amount}`);
                if (amount >= 18) break;
                if (Date.now() - waitStart > 840000) break;
            }
            summary.amountBeforeClick = amount;
            saveSummary();

            // ONE click on the left Depart button (via the visible
            // amount span's parent button; never the hidden decoy).
            phase = 'left-click';
            const respPromise = page
                .waitForResponse((r) => r.url().includes('route_depart.php'), { timeout: 20000 })
                .catch(() => null);
            await page
                .locator('xpath=//span[@id="listDepartAmount"]/parent::button')
                .click({ timeout: 10000 })
                .catch((e) => log(`Left click failed: ${String(e).slice(0, 160)}`));
            const resp = await respPromise;
            if (resp) {
                const u = resp.url();
                const m = /[?&]ids=([^&]*)/.exec(u);
                const ids = m ? decodeURIComponent(m[1]).split(',').filter(Boolean) : [];
                summary.clickRequestUrl = u.slice(0, 400);
                summary.clickIdsCount = ids.length;
                summary.clickStatus = resp.status();
                log(`Left click request: ids=${ids.length}, status=${resp.status()}`);
            } else {
                summary.clickRequestUrl = null;
                log('No route_depart response captured for the left click.');
            }
            saveSummary();
            await page.waitForTimeout(5000);
            await leftFacts('afterClick');
            saveRequests();

            // Same-moment modal comparison.
            phase = 'modal-after';
            const modalOpenAfter = await openModal();
            summary.modalOpenAfter = modalOpenAfter;
            if (modalOpenAfter) await modalFacts('afterLeftClick');
            saveSummary();
        }
    } catch (e) {
        log('Probe aborted with: ' + String(e).slice(0, 300));
        summary.aborted = String(e).slice(0, 300);
        saveSummary();
    }

    await Promise.allSettled(bodyJobs);
    summary.entriesCaptured = entries.length;
    saveRequests();
    saveSummary();
    log(`Done: ${entries.length} XHR/fetch entries captured.`);
});
