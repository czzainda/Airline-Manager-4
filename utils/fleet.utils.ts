import { Page } from "@playwright/test";
import { GeneralUtils } from "./general.utils";

export class FleetUtils {
    page : Page;
    maxTry : number;

    constructor(page : Page) {
        this.page = page;
        this.maxTry = 20;
    }

    /**
     * Menyimulasi pergerakan kursor mouse yang halus dari posisi saat ini ke koordinat target.
     * Mencegah kursor melompat instan dengan memberikan efek kurva/noise mikro.
     */
    private async humanMouseMove(targetX: number, targetY: number) {
        const steps = Math.floor(Math.random() * 5) + 5; // 5-10 langkah pergerakan kursor
        let currentX = targetX + (Math.random() * 200 - 100);
        let currentY = targetY + (Math.random() * 200 - 100);

        for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            const noiseX = (Math.random() - 0.5) * 5;
            const noiseY = (Math.random() - 0.5) * 5;
            
            const x = currentX + (targetX - currentX) * t + noiseX;
            const y = currentY + (targetY - currentY) * t + noiseY;

            await this.page.mouse.move(x, y);
            await this.page.waitForTimeout(Math.floor(Math.random() * 20) + 10);
        }
        await this.page.mouse.move(targetX, targetY);
    }

    /**
     * Helper privat untuk menggerakkan mouse ke elemen target secara acak di dalam area kotak,
     * lalu melakukan klik fisik manusiawi (tidak konstan di tengah box).
     */
    private async moveAndClick(locator: any) {
        const box = await locator.boundingBox();
        if (box) {
            const paddingX = box.width * 0.15;
            const paddingY = box.height * 0.15;

            // Mengacak titik tujuan di dalam area aman kotak tombol
            const randomX = box.x + paddingX + (Math.random() * (box.width - (paddingX * 2)));
            const randomY = box.y + paddingY + (Math.random() * (box.height - (paddingY * 2)));

            await this.humanMouseMove(randomX, randomY);
            await GeneralUtils.randomSleep(200, 500); // Jeda sesaat setelah mouse mendarat
        }
        await GeneralUtils.humanClick(this.page, locator);
    }

    /**
     * 2026-12-24: primary depart path is now the main-screen list
     * panel button (span #listDepartAmount inside #listDepartAll).
     * Probes on 2026-12-23/24 (departprobe v1/v2, run in this bot's
     * own 1280x720 environment) proved the routes-panel modal button
     * #departAll only ever sends the ids rendered in its Departure
     * List - 4 aircraft per click in production (17 clicks for 65
     * routes on 2026-12-23) - while the list panel button fires
     * route_depart.php?mode=all and departs EVERY landed aircraft in
     * one click (verified 8, 14 and 19 -> 0). The modal path is kept
     * below as fallback / straggler sweep with its original safety
     * semantics (absence must persist, stuck depart throws loudly).
     *
     * Click target for the list button is the visible amount span's
     * parent button - never the hidden decoy button next to it.
     * Playwright clicks are trusted events, so the game's
     * !isTrusted hook on this button stays silent.
     */
    private async readListAmount(): Promise<number | null> {
        return await this.page.evaluate(() => {
            const span = document.querySelector('#listDepartAmount');
            if (!span) return null;
            const t = (span as HTMLElement).innerText || span.textContent || '';
            const n = parseInt(t.replace(/[^0-9]/g, ''), 10);
            return Number.isNaN(n) ? null : n;
        }).catch(() => null);
    }

    /**
     * 'same' when the list button DOM node is the identical element
     * seen on the previous call, 'new' when it was (re)created since,
     * null when absent. A game re-render replaces the node, so node
     * identity is the settle signal (2026-12-24 fix v2.1).
     */
    private async listButtonNodeState(): Promise<'same' | 'new' | null> {
        return await this.page.evaluate(() => {
            const span = document.querySelector('#listDepartAmount');
            const btn = span ? span.parentElement : null;
            if (!btn) return null;
            const w = window as unknown as { __am4DepartBtn?: unknown };
            if (w.__am4DepartBtn !== btn) {
                w.__am4DepartBtn = btn;
                return 'new';
            }
            return 'same';
        }).catch(() => null);
    }

    public async departPlanes(reopenPanel?: () => Promise<void>) {
        console.log('Looking if there are any planes to be departed...');

        // Settle on the main screen first: close whatever panel the
        // previous module left open so the list panel is reachable.
        await this.page.mouse.click(400, 20).catch(() => null);
        await GeneralUtils.randomSleep(1200, 2000);

        let totalClicks = 0;
        let toastSeen = false;
        let listUsed = false;
        let listDeparted = 0;
        let listFinal: number | null = null;

        const listButton = this.page.locator('xpath=//span[@id="listDepartAmount"]/parent::button');
        const amount0 = await this.readListAmount();

        // 2026-12-24 fix v2 (after live rounds 51396384245 /
        // 51402519069 / 51408712063 / 51414713128): the list button's
        // behaviour in the bot's real flow is a race against the
        // flight-info section re-rendering. Observed, in order:
        // boundingBox() waiting the full 420s test timeout (element
        // without a box), a click resolving while the amount did not
        // move, then the button being detached from the DOM when the
        // retry came 8s later ("waiting for locator" for the whole
        // 10s click timeout) - and one round (51414713128) where it
        // simply worked: 17 departed, amount to 0. The list path
        // therefore waits for the panel to SETTLE before every click
        // (button visible AND the amount unchanged across two reads
        // 3s apart, up to ~45s), retries a bounded number of times,
        // and only then falls back to the modal path below.
        if (amount0 !== null && amount0 > 0) {
            let prev = amount0;
            let stalls = 0;
            let attempts = 0;
            while (attempts < 4 && prev > 0 && stalls < 2 && !toastSeen) {
                // Wait for the panel to settle. v2 used "amount
                // unchanged across two reads" as the settle signal;
                // round 51432553707 showed that misfiring at a busy
                // airport - landings keep the counter moving, the
                // wait gave up after ~1 minute and the modal had to
                // mop up. v2.1 settles on the signal that actually
                // matters: the button is the SAME DOM node across
                // two reads 3s apart (a re-render replaces the node)
                // and visible; the amount may move meanwhile.
                let settled = false;
                let cur = prev;
                for (let w = 0; w < 8 && !settled; w++) {
                    const vis = await listButton.waitFor({ state: 'visible', timeout: 5000 })
                        .then(() => true)
                        .catch(() => false);
                    const node1 = await this.listButtonNodeState();
                    const a1 = await this.readListAmount();
                    await this.page.waitForTimeout(3000);
                    const node2 = await this.listButtonNodeState();
                    const a2 = await this.readListAmount();
                    if (a2 !== null)
                        cur = a2;
                    if (vis && node1 === 'same' && node2 === 'same' && a2 !== null)
                        settled = true;
                    else {
                        console.log(`[Depart] Settle check ${w + 1}: visible=${vis} node=${node1}/${node2} amount=${a1}->${a2}; waiting for the panel to settle.`);
                        await this.page.mouse.click(400, 20).catch(() => null);
                    }
                }
                if (!settled) {
                    console.log('[Depart] List panel never settled (visible + stable amount); falling back to the modal path.');
                    break;
                }
                if (cur === 0) {
                    prev = 0;
                    break;
                }
                if (cur !== prev) {
                    console.log(`[Depart] List amount moved while settling: ${prev} -> ${cur}.`);
                    prev = cur;
                }

                listUsed = true;
                console.log(`[Depart] List panel: ${prev} aircraft landed; departing all in one click...`);
                const clickOk = await Promise.all([
                    this.page.waitForResponse(response =>
                        response.url().includes('route_depart.php') && response.status() === 200,
                        { timeout: 15000 }
                    ).then(() => true).catch(() => {
                        console.log('[Depart] No route_depart response within 15s; verifying by amount recount.');
                        return false;
                    }),
                    (async () => {
                        const box = await listButton.boundingBox({ timeout: 3000 }).catch(() => null);
                        if (box)
                            await this.humanMouseMove(box.x + box.width / 2, box.y + box.height / 2);
                        await listButton.click({ timeout: 12000 });
                    })().then(() => true).catch((e) => {
                        console.log('[Depart] List panel click failed; will re-settle and retry or fall back: ' + String(e).slice(0, 160));
                        return false;
                    })
                ]).then(([, ok]) => ok);
                attempts++;
                if (clickOk)
                    totalClicks++;
                await GeneralUtils.randomSleep(2000, 3500);

                const cantDepartPlane = await this.page.getByText('\u00d7Unable to departSome A/C was').isVisible().catch(() => false);
                if (cantDepartPlane) {
                    toastSeen = true;
                    console.log('[Depart] Game showed the "Unable to depart" toast; stopping list-panel clicks.');
                    break;
                }

                // Recount with a settle loop: the amount updates
                // asynchronously after the depart response.
                let now: number | null = null;
                for (let i = 0; i < 8; i++) {
                    now = await this.readListAmount();
                    if (now !== null && now < prev) break;
                    await this.page.waitForTimeout(1000);
                }
                if (now === null) {
                    // Span gone: the panel hides itself when nothing
                    // is landed (probe v2/v3 evidence), treat as 0
                    // only if the button is also not visible.
                    const btnVisible = await listButton.isVisible().catch(() => false);
                    now = btnVisible ? prev : 0;
                }
                console.log(`[Depart] List panel amount after click: ${now} (was ${prev}).`);
                if (now < prev) {
                    listDeparted += prev - now;
                    stalls = 0;
                } else {
                    stalls++;
                }
                prev = now;
            }
            listFinal = prev;
        } else if (amount0 === 0) {
            // Positive zero: the counter exists and says no aircraft
            // are landed. The modal sweep below still runs as a
            // straggler check.
            listUsed = true;
            listFinal = 0;
        }

        // Modal path: primary when the list panel is unavailable,
        // straggler sweep otherwise (skipped after a toast - the
        // modal would hit the same undepartable aircraft).
        let modal = { clicks: 0, toastSeen: false, endVisible: false, everAppeared: false, cleanPass: false };
        if (!toastSeen) {
            const sweepOnly = listUsed && listFinal === 0;
            if (!sweepOnly && reopenPanel) {
                // The modal has real work to do (list panel missing or
                // left a remainder): open the routes panel first, as
                // the pre-2026-12-24 flow did. In sweep-only mode the
                // panel stays closed unless the modal loop's own
                // re-open branch finds a straggler.
                await reopenPanel().catch(() => null);
            }
            modal = await this.departViaModal(reopenPanel, sweepOnly ? 8000 : 30000);
            totalClicks += modal.clicks;
            toastSeen = toastSeen || modal.toastSeen;
        }

        console.log(`[Depart] Summary: ${totalClicks} batch(es) departed in total; departAll visible at end: ${modal.endVisible}; unable-to-depart toast seen: ${toastSeen}; list panel departed: ${listDeparted}; list amount at end: ${listFinal === null ? 'n/a' : listFinal}.`);
        console.log('Departed operations finished.');

        if (listDeparted === 0 && modal.clicks === 0 && !modal.everAppeared && amount0 === null)
            throw new Error('[Depart] departAll never appeared, even after re-opening the panel; failing loudly instead of passing with 0 departures.');

        if (listFinal !== null && listFinal > 0 && !toastSeen && !modal.everAppeared)
            throw new Error(`[Depart] List panel still shows ${listFinal} landed aircraft after all attempts; planes were likely left behind.`);

        if (modal.endVisible && !toastSeen && !modal.cleanPass)
            throw new Error('[Depart] departAll still visible after all passes; planes were likely left behind.');
    }

    /**
     * The original routes-panel modal depart loop (pre-2026-12-24
     * departPlanes body), kept as fallback / straggler sweep. It
     * clicks #departAll until the button stays gone; the game only
     * ever sends the ids rendered in the modal's Departure List, so
     * this needs many clicks for a full wave. Returns its stats;
     * the caller composes the summary and the throw decisions.
     */
    private async departViaModal(reopenPanel?: () => Promise<void>, firstWaitMs: number = 30000): Promise<{ clicks: number; toastSeen: boolean; endVisible: boolean; everAppeared: boolean; cleanPass: boolean }> {
        // 2026-10-25 fix: the old version sampled #departAll with a single
        // instant isVisible(). If the fleet list was still rendering, it saw
        // "no button" and finished with 0 departures in a green run
        // (run 40171570235: check and finish logged in the same millisecond,
        // 0 Departing lines). Now the button is waited for, absence must
        // persist across a window, a confirmation pass re-checks, and a
        // genuinely stuck depart throws so the run fails loudly.
        // 2026-10-28: if the button never appears at all, the panel is
        // closed and re-opened once via the caller's reopenPanel callback;
        // if it still never appears, the module throws (red run) instead
        // of passing green with 0 departures (run 40804442150).
        const departAll = this.page.locator('#departAll');
        const buttonAppears = async (timeoutMs: number): Promise<boolean> => {
            return await departAll.waitFor({ state: 'visible', timeout: timeoutMs })
                .then(() => true)
                .catch(() => false);
        };

        let totalClicks = 0;
        let buttonEverAppeared = false;
        let toastSeen = false;
        let cleanPass = false;
        let reopened = false;

        for (let pass = 1; pass <= 3 && !cleanPass; pass++) {
            let present = await buttonAppears(pass === 1 ? firstWaitMs : 15000);
            if (present)
                buttonEverAppeared = true;

            let passClicks = 0;
            while (present && passClicks < this.maxTry) {
                const btnText = await departAll.innerText().catch(() => '');
                console.log(`[Depart] Modal departing (${btnText.trim() || 'Depart ?'})...`);

                // Tunggu respons API rute penerbangan asli selesai diproses jaringan,
                // dikombinasikan dengan fungsi moveAndClick yang meluncur halus secara acak.
                await Promise.all([
                    this.page.waitForResponse(response =>
                        response.url().includes('route') && response.status() === 200,
                        { timeout: 10000 }
                    ).catch(() => console.log('Timeout waiting for API, doing fallback sleep')),
                    this.moveAndClick(departAll)
                ]);

                totalClicks++;
                passClicks++;

                // Tambahkan jeda santai manusia pasca-klik (proses berpikir/animasi)
                await GeneralUtils.randomSleep(1500, 3000);

                const cantDepartPlane = await this.page.getByText('\u00d7Unable to departSome A/C was').isVisible();
                if (cantDepartPlane) {
                    toastSeen = true;
                    console.log('[Depart] Game showed the "Unable to depart" toast; ending this pass.');
                    break;
                }

                // Absence must persist for a full 10s window before it counts;
                // a momentary flicker while the list refreshes is not "done".
                present = await buttonAppears(10000);
                if (present)
                    buttonEverAppeared = true;
            }
            console.log(`[Depart] Pass ${pass}: ${passClicks} batch(es) departed.`);

            if (toastSeen)
                break;

            if (!present && passClicks === 0 && totalClicks === 0 && !buttonEverAppeared) {
                // The button never showed up at all: the depart panel may
                // never have opened. Re-open it once and sweep again before
                // concluding anything.
                if (reopenPanel && !reopened) {
                    reopened = true;
                    console.log('[Depart] departAll never appeared; re-opening the depart panel and trying again...');
                    await reopenPanel().catch(() => null);
                    continue;
                }
                break;
            }

            if (!present && (passClicks === 0 || pass >= 2))
                cleanPass = true;

            if (!cleanPass && pass < 3)
                await GeneralUtils.randomSleep(3000, 5000);
        }

        const endVisible = await buttonAppears(3000);
        if (!buttonEverAppeared && totalClicks === 0)
            console.log('[Depart] WARNING: departAll never appeared in any pass (depart panel may not have opened, or no planes were ready).');

        return { clicks: totalClicks, toastSeen, endVisible, everAppeared: buttonEverAppeared, cleanPass };
    }
}
