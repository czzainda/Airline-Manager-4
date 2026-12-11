// Fleet snapshot collector (2026-11-18; capture layer rewritten the
// same evening on the Fleet Recon v1-v4 map; pagination + drift fixes
// added after the first live run, 44453619523). READ-ONLY in game: it
// logs in with the bot's own login, opens the ROUTES panel, reads the
// Routes / Pending / Fleet / Parked sub-tabs, validates the parse with
// the built-in self-check (utils/snapshot.utils.ts) and only then
// updates snapshots/latest.json. It never clicks Depart / Buy / Sell /
// Repair / Check / Deliver; the only clicks are the panel tile, the
// panel's own view tabs and the Routes list's own pagination links.
//
// What the recon map established (all effect-verified live):
//   - login() prints "Logged in successfully!" unconditionally, so
//     arrival at the game map is verified separately: poll for
//     #mapRoutes (recon arrived in 10s; 180s budget here).
//   - The panel opens with ONE moveAndClick on the #mapRoutes tile's
//     img once the page has settled; "open" is proven by #departAll
//     existing and visible inside the popup, never by the click.
//   - Header counts live on the .listBtns tab buttons themselves
//     ("Routes(217)" etc.) plus #hPending / #hParked spans.
//   - Every tab's list is Ajax-loaded into #routesContainer; the old
//     "smallest container holding Routes+Pending" was the header bar
//     and never contained a single row.
//   - The Routes list PAGINATES at 20 rows/page via links whose
//     onclick is Ajax('routes.php?start=N', ...). Page >= 2 also
//     carries a start=0 link back to page 1, so "the first start=
//     link" bounces 1 <-> 2 forever (first live run did exactly that
//     for 40 pages). Pagination must follow the smallest start
//     GREATER than the current page's start.
//
// Drift discipline (first live run, second lesson): aircraft finish
// maintenance and move between tabs while a capture runs, so each
// tab's header count is re-read immediately before that tab is
// captured, the fast tabs go first, and the slow Routes capture goes
// last. A page is only accepted once its "#CL-" row count is stable
// across 3 consecutive polls (length alone plateaus mid-render).
//
// Self-healing (added 2026-11-18 20:05 at the user's direction -
// "recognise the problem during collection and fix it on the spot"):
// every tab is verified the moment it is captured (parsed count vs
// its own fresh header, unparsed blocks == 0); a mismatch re-captures
// THAT tab on the spot, max 3 attempts. Two pagination failures
// inside the Routes tab get targeted in-loop recoveries before
// anything stops (added 2026-11-30 per the repair-log E entries of
// 2026-11-28 and 2026-11-29): a pagination click that does not
// change the page is retried once after a short wait, then
// recovered by re-opening the tab and resuming from the breakpoint
// start; a revisited page signature (pagination loop) is recovered
// once the same way, and a loop even the resume cannot break sends
// the next whole-tab re-capture in through a panel reopen. Only
// when those are spent does pagination stop as before. (Loop
// recovery v2, 2026-11-30: the resume backs off one page - it
// resumes from one page BEFORE the breakpoint - and the whole-tab
// re-capture after an unhealed loop waits 30s before its panel
// reopen; the did-not-change recovery is unchanged.) After all
// four tabs, the header is read once more and any
// tab whose count moved during the run is re-captured (drift sweep,
// max 2 attempts). A fourth healing shape sits between the per-tab
// recapture and the sweeps: pagination drift WITHIN the Routes tab
// (the list shifts across a page break; a boundary row is read
// twice, the row behind it skipped - raw rows >= header, distinct
// registrations < header, a registration duplicated). It is named
// by analyzeRouteDrift (utils) and recovered by a short wait plus a
// Routes-only re-capture, max 2 rounds (added 2026-11-27 per the
// repair-log E entry of 2026-11-26; v2 2026-11-30: the wait
// escalates 30s then 90s and each round re-enters the panel through
// reopenPanel() before the re-capture).
//
// Phase-shift union (v3, 2026-12-05): a Routes click walk that ends
// short of its header - drift-shaped, or stopped on a pagination
// loop the resume could not break - first gets an immediate second
// pass at a half-page phase shift INSIDE collectTab: pages are
// loaded at start=10,30,50,... by calling the game's own Ajax()
// (the pagination links' own request, issued directly instead of
// via a click), and the two passes are merged by registration. The
// row the first pass skipped sits behind one of its page
// boundaries and mid-page in the shifted pass, so the union can
// close where same-phase re-capture provably could not; the
// wait-and-reopen recovery above stays on as the fallback for a
// union that does not close. The netprobe of 2026-12-05 verified
// live that the server honours arbitrary start offsets (start=10
// returned its own page, whose next link offered start=30) and
// that the Ajax call needs no headers beyond jQuery defaults.
//
// Counts can sit still while an aircraft crosses
// tabs mid-run, so an identity sweep follows: a registration found
// in two tabs at once re-captures the earlier-captured tab (max 2
// sweeps; added 2026-11-20, run 44794576556). Every correction is
// recorded in a healing log
// that ships with the snapshot (or the invalid record). Healing may
// ONLY re-collect data: it never edits a number and never relaxes
// the final self-check - a tab that will not heal fails the run
// exactly as before.
//
// ROOT CAUSE of the 2026-11-18 collector failures (found that
// night from run 44461007086's committed raw text, confirmed on
// the next run's): the captures were COMPLETE all along - 217
// rows against a header of 217, five full passes of 213 against
// 213. What discarded ~30 routes per run was the PARSER: it
// deduped by the #CL- route number, but that number is not
// unique - #CL-0076 alone labels ten different routes.
// Registrations are the unique key (217 rows = 217 distinct
// regs). parseRoutes now dedupes by reg (see snapshot.utils.ts),
// and the pagination stop condition below counts distinct regs.
// An earlier "the list moves while paging" theory - and the
// batch-fetch / union machinery briefly built on it - was wrong
// and has been removed; the identical shortfall on every
// re-capture was the dedupe eating the same rows, not drift.
//
// Outputs (committed back by the workflow):
//   snapshots/latest.json          last VALID snapshot
//   snapshots/history/<ts>.json    every valid snapshot
//   snapshots/invalid/<ts>.json    rejected snapshots + reasons
//   snapshots/raw/<ts>/*.txt       raw list text of every attempt
//   snapshots/state.json           consecutiveInvalid counter / halt flag
//
// Halt rule: 2 consecutive invalid snapshots set state.halted; later
// runs then no-op until a human clears the flag.

import { test, Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { GeneralUtils } from '../utils/general.utils';
import {
    parseHeaderCounts,
    parseRoutes,
    parsePending,
    parseParked,
    parseFleetByType,
    countUnparsedRouteLines,
    countUnparsedPendingLines,
    analyzeRouteDrift,
    selfCheck,
    SnapshotData,
    HeaderCounts,
} from '../utils/snapshot.utils';

const SNAP_DIR = path.join(process.cwd(), 'snapshots');

interface SnapState {
    consecutiveInvalid: number;
    halted: boolean;
    lastValidAt: string | null;
    lastInvalidAt: string | null;
}

function readJson<T>(file: string): T | null {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
    } catch {
        return null;
    }
}

function writeJson(file: string, data: unknown) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

function log(msg: string) {
    console.log('[Snapshot] ' + msg);
}

test('Fleet snapshot (read-only)', async ({ page }) => {
    // 30 min: the delayed re-capture below (v4, 2026-12-11) can add
    // a 600s wait plus a full Routes re-capture on top of a bad
    // round's ~7 min of in-round healing; the snapshot job's own
    // timeout in snapshot.yml is 40 min to hold the same envelope.
    test.setTimeout(1800000);

    const state: SnapState =
        readJson<SnapState>(path.join(SNAP_DIR, 'state.json')) ?? {
            consecutiveInvalid: 0,
            halted: false,
            lastValidAt: null,
            lastInvalidAt: null,
        };

    if (state.halted) {
        log('HALTED after consecutive invalid snapshots; skipping collection until the flag is cleared by a human.');
        return;
    }

    const takenAt = new Date().toISOString();
    const stamp = takenAt.replace(/[:.]/g, '-');
    const rawDir = path.join(SNAP_DIR, 'raw', stamp);

    // Every failure path funnels here: record the invalid attempt,
    // advance the halt counter, and fail the run (red is the signal;
    // latest.json is never touched by an invalid attempt).
    const failInvalid = (reasons: string[], extra?: Record<string, unknown>): never => {
        writeJson(path.join(SNAP_DIR, 'invalid', stamp + '.json'), {
            takenAt,
            reasons,
            ...(extra || {}),
        });
        state.consecutiveInvalid += 1;
        state.lastInvalidAt = takenAt;
        if (state.consecutiveInvalid >= 2)
            state.halted = true;
        writeJson(path.join(SNAP_DIR, 'state.json'), state);
        throw new Error('[Snapshot] INVALID: ' + reasons.join('; '));
    };

    // In-run correction log; shipped with the snapshot / invalid
    // record so every act of self-healing leaves evidence.
    const heal: Record<string, unknown>[] = [];

    const generalUtils = new GeneralUtils(page);
    await generalUtils.login(page);

    // --- Arrival: verify the game map actually loaded. --------------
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
    if (!arrived) {
        const head = await page
            .evaluate(() => (document.body.innerText || '').slice(0, 500))
            .catch(() => '');
        failInvalid(['arrival: #mapRoutes never appeared after login (login() does not verify success)'], {
            pageHead: head.replace(/\s+/g, ' '),
            finalUrl: page.url(),
        });
    }
    // Let the map finish settling; recon v3/v4 showed the tile click
    // only lands reliably once the page is quiet.
    await page.waitForTimeout(3000);

    // --- Open the ROUTES panel (A method, effect-verified). ----------
    const panelOpen = async (timeoutMs: number): Promise<boolean> =>
        await page
            .locator('#departAll')
            .waitFor({ state: 'visible', timeout: timeoutMs })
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
        open = await panelOpen(15000);
        log(`Open attempt ${attempt}: ${open ? 'panel open (#departAll visible)' : 'not open'}`);
    }
    if (!open) {
        const head = await page
            .evaluate(() => (document.body.innerText || '').slice(0, 500))
            .catch(() => '');
        failInvalid(['open: ROUTES panel did not open after 2 tile clicks'], {
            pageHead: head.replace(/\s+/g, ' '),
        });
    }

    // Re-open the ROUTES panel through the exact sequence that
    // opened it above (dismiss click, tile click, #departAll as the
    // proof of "open"). Used by the pagination-loop recovery: a
    // whole-tab Routes re-capture after a loop the in-loop resume
    // could not break goes in through a fresh panel instead of
    // re-walking the stuck one (repair-log E entry, 2026-11-29).
    // Also used by the page-drift recovery (v2, 2026-11-30), which
    // re-enters the panel before each of its Routes-only
    // re-captures.
    // Best effort by design - if the panel will not re-open, the
    // capture still proceeds and the self-check remains the judge.
    const reopenPanel = async (): Promise<boolean> => {
        for (let attempt = 1; attempt <= 2; attempt++) {
            await page.mouse.click(400, 20).catch(() => {});
            await GeneralUtils.moveAndClick(
                page,
                page.locator('#mapRoutes').locator('img'),
                30000
            ).catch(() => {});
            if (await panelOpen(15000)) {
                log(`Panel reopen attempt ${attempt}: panel open (#departAll visible).`);
                return true;
            }
            log(`Panel reopen attempt ${attempt}: not open.`);
        }
        return false;
    };

    // --- Header counts from the tab buttons themselves. -------------
    const readHeader = async (): Promise<HeaderCounts | null> => {
        const headerText = await page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('.listBtns')).map(
                (e) => (e.textContent || '').replace(/\s+/g, ' ').trim()
            );
            const spans: string[] = [];
            for (const id of ['hPending', 'hParked']) {
                const el = document.getElementById(id);
                if (el)
                    spans.push(id.replace('h', '') + ' (' + (el.textContent || '').trim() + ')');
            }
            return btns.join(' ') + ' ' + spans.join(' ');
        });
        return parseHeaderCounts(headerText);
    };

    const firstHeader = await readHeader();
    if (!firstHeader) {
        failInvalid(['header: counts not readable from tab buttons']);
    }
    log(`Header at open: routes=${firstHeader!.routes} fleet=${firstHeader!.fleet} parked=${firstHeader!.parked} pending=${firstHeader!.pending}`);

    // --- Per-tab capture of #routesContainer, following pagination. --
    const containerText = async (): Promise<string> =>
        await page
            .evaluate(() => {
                const el = document.querySelector('#routesContainer');
                return el ? (el as HTMLElement).innerText : '';
            })
            .catch(() => '');

    const rowShape = (text: string): string => {
        // Change/settle signature that ignores ticking countdowns:
        // first route number + number of route blocks on the page.
        const first = /#(CL-\S+)/.exec(text);
        const count = (text.match(/#CL-/g) || []).length;
        return (first ? first[1] : '') + '|' + count;
    };

    const waitSettled = async (): Promise<string> => {
        // Accept the page only once its row shape is stable across 3
        // consecutive polls (text length plateaus mid-render). Polls
        // are 300ms: at 1s polls a full Routes pass took minutes and
        // the list moved underneath it (run 44461007086).
        let lastShape = '';
        let stable = 0;
        let text = '';
        for (let s = 0; s < 40 && stable < 3; s++) {
            await page.waitForTimeout(300);
            text = await containerText();
            const shape = rowShape(text);
            if (shape === lastShape)
                stable++;
            else
                stable = 0;
            lastShape = shape;
        }
        return text;
    };

    // Set by collectTab when a Routes capture stops on a pagination
    // loop that the in-loop resume could not break; read by
    // captureVerified, which then sends the next whole-tab Routes
    // re-capture in through a panel reopen (reopenPanel above).
    let routesLoopUnhealed = false;

    const collectTab = async (tab: string, expected: number): Promise<string[]> => {
        const shapeBefore = rowShape(await containerText());
        const btn = page.locator('.listBtns', { hasText: tab }).first();
        await btn.click({ timeout: 10000 }).catch((e) =>
            log(`Tab ${tab} button click failed: ${String(e).slice(0, 120)}`)
        );
        // Wait for the Ajax swap to show a different row shape.
        for (let s = 0; s < 30; s++) {
            await page.waitForTimeout(300);
            if (rowShape(await containerText()) !== shapeBefore)
                break;
        }
        const pages: string[] = [];
        // Progress is counted in distinct REGISTRATIONS: the #CL-
        // route number repeats across routes and undercounts (see
        // the root-cause note at the top of this file).
        const seenRegs = new Set<string>();
        const visitedSigs = new Set<string>();
        let currentStart = 0;

        // Click the pagination link for the smallest start GREATER
        // than cur and return that start (-1 when there is none).
        // Page >= 2 also links back to start=0, which is what
        // trapped the first live run in a 1<->2 loop - hence
        // "greater than". (This is the click the paging loop below
        // always used, factored out so the pagination recoveries
        // can re-issue the exact same click.)
        const clickNextStart = async (cur: number): Promise<number> =>
            await page.evaluate((c: number) => {
                const root = document.querySelector('#routesContainer');
                if (!root)
                    return -1;
                const starts: number[] = [];
                for (const e of Array.from(root.querySelectorAll('[onclick]'))) {
                    const m = /routes\.php\?start=(\d+)/.exec(e.getAttribute('onclick') || '');
                    if (m)
                        starts.push(parseInt(m[1], 10));
                }
                const next = starts.filter((s) => s > c).sort((a, b) => a - b)[0];
                if (next === undefined)
                    return -1;
                const el = Array.from(root.querySelectorAll('[onclick]')).find((e) =>
                    (e.getAttribute('onclick') || '').includes('routes.php?start=' + next)
                );
                if (!el)
                    return -1;
                (el as HTMLElement).click();
                return next;
            }, cur);

        // Wait (up to ~9s, the budget the paging loop always used)
        // for the container's row shape to move away from the given
        // one after a pagination click.
        const awaitPageChange = async (fromShape: string): Promise<boolean> => {
            for (let s = 0; s < 30; s++) {
                await page.waitForTimeout(300);
                if (rowShape(await containerText()) !== fromShape)
                    return true;
            }
            return false;
        };

        // Load one Routes page by calling the game's own Ajax()
        // directly (v3, 2026-12-05). The pagination links' onclick
        // is Ajax('routes.php?start=N&sort=','routeAction',this);
        // invoking the same function with the same arguments from
        // page.evaluate issues the identical request - same target,
        // same jQuery behaviour (default headers, cache-busting
        // parameter) - without depending on a click landing or on
        // a Next link being offered at all, and at ANY start
        // offset, including the half-page offsets no link offers.
        // The fifth argument (true) is used inside Ajax only to
        // bypass the game's intro guard; it changes nothing about
        // the request. The response lands in the panel exactly as
        // a click's would, so the usual signature wait + settle +
        // container read apply unchanged. Returns the settled page
        // text, or null when Ajax is unavailable, the page
        // signature never changes, or the loaded page parses to
        // zero route rows - the caller then falls back to the
        // click-based recoveries, never to a guessed page.
        const loadRoutesPageViaAjax = async (start: number): Promise<string | null> => {
            const fromShape = rowShape(await containerText());
            const fired = await page
                .evaluate((s: number) => {
                    const w = window as unknown as {
                        Ajax?: (
                            url: string,
                            target: string,
                            el: unknown,
                            fb: boolean,
                            a: boolean
                        ) => void;
                    };
                    if (typeof w.Ajax !== 'function')
                        return false;
                    w.Ajax('routes.php?start=' + s + '&sort=', 'routeAction', null, false, true);
                    return true;
                }, start)
                .catch(() => false);
            if (!fired)
                return null;
            if (!(await awaitPageChange(fromShape)))
                return null;
            const text = await waitSettled();
            if (parseRoutes(text).length === 0)
                return null;
            return text;
        };

        // Re-open this tab (its .listBtns button re-loads the list
        // at start=0) and walk the pagination links forward WITHOUT
        // collecting, until the list sits at targetStart again; the
        // caller then resumes collecting from that breakpoint with
        // pages / seenRegs / visitedSigs intact. Returns false when
        // the walk cannot reach the breakpoint. Shared by the two
        // Routes pagination recoveries below (did-not-change and
        // pagination loop; the did-not-change call passes its
        // breakpoint unchanged, the loop call passes one page
        // before its breakpoint - v2, 2026-11-30). The page-drift
        // recovery further down does NOT use this helper: that
        // layer waits (30s, then 90s - v2, 2026-11-30), re-enters
        // the panel via reopenPanel() and re-captures the whole
        // Routes tab via captureVerified.
        const reopenTabAndResume = async (targetStart: number): Promise<boolean> => {
            const shapeNow = rowShape(await containerText());
            const tabBtn = page.locator('.listBtns', { hasText: tab }).first();
            await tabBtn.click({ timeout: 10000 }).catch((e) =>
                log(`Tab ${tab} reopen click failed: ${String(e).slice(0, 120)}`)
            );
            for (let s = 0; s < 30; s++) {
                await page.waitForTimeout(300);
                if (rowShape(await containerText()) !== shapeNow)
                    break;
            }
            await waitSettled();
            let walkStart = 0;
            while (walkStart < targetStart) {
                const fromShape = rowShape(await containerText());
                const clicked = await clickNextStart(walkStart);
                if (clicked < 0 || clicked > targetStart)
                    return false;
                if (!(await awaitPageChange(fromShape)))
                    return false;
                walkStart = clicked;
            }
            return walkStart === targetStart;
        };

        // Did-not-change escalation, per start: stage 1 = the
        // same-start retry is spent, stage 2 = the reopen+resume is
        // spent; a start that still will not move after both stops
        // the tab exactly as before.
        const dncStage = new Map<number, number>();
        // The pagination-loop resume is spent once per capture.
        let loopResumed = false;
        // Set by the v2 loop resume when it backs off one page: the
        // first page collected after the resume is the backed-off
        // page itself, already collected once as the last page
        // before the loop, so the loop check below lets exactly
        // that one re-collection through (and only when the page
        // shown really is that last collected page). Its rows are
        // re-read, never double-counted: parseRoutes dedupes by
        // registration and seenRegs is a set, so the one-page
        // overlap changes no count; the row behind the boundary
        // cannot be skipped either, because paging then continues
        // forward from the backed-off page through the loop page.
        let loopRevisitOk = false;
        for (let p = 0; p < 30; p++) {
            const text = await waitSettled();
            const sig = rowShape(text);
            const toleratedRevisit =
                tab === 'Routes' &&
                loopRevisitOk &&
                pages.length > 0 &&
                sig === rowShape(pages[pages.length - 1]);
            if (pages.length > 0 && visitedSigs.has(sig) && !toleratedRevisit) {
                // A page signature we already collected: pagination
                // is looping.
                if (tab === 'Routes' && !loopResumed) {
                    // Routes loop recovery (repair-log E entry,
                    // 2026-11-29; v2 2026-11-30): wait a short
                    // interval, re-open the Routes tab and resume
                    // ONCE - from one page BEFORE the breakpoint
                    // (20 rows back, one page). Resuming from the
                    // loop page itself landed on the same signature
                    // again in both live tests (2026-11-30 08:39
                    // and 11:39 follow-ups); backing off re-walks
                    // the boundary page in the fresh tab session
                    // before stepping into the loop page.
                    // currentStart is the start of the page this
                    // loop kept us from reaching (it was set when
                    // that page's link was clicked), and the pages
                    // collected so far stay collected.
                    loopResumed = true;
                    const resumeStart = Math.max(0, currentStart - 20);
                    log(`Tab ${tab}: pagination loop at signature ${sig}; waiting 5s, then re-opening the tab and resuming from start=${resumeStart}.`);
                    heal.push({ tab, kind: 'pagination-loop-resume', signature: sig, loopStart: currentStart, resumeStart, atPage: p + 1 });
                    await page.waitForTimeout(5000);
                    if (await reopenTabAndResume(resumeStart)) {
                        loopRevisitOk = resumeStart < currentStart;
                        currentStart = resumeStart;
                        continue;
                    }
                    log(`Tab ${tab}: loop resume from start=${resumeStart} did not reach the breakpoint.`);
                }
                // Stop and let the caller's verify-and-recapture
                // layer deal with it. A Routes loop that even the
                // resume could not break flags the next whole-tab
                // re-capture to go in through a panel reopen.
                log(`Tab ${tab}: pagination loop detected (page signature ${sig} seen again); stopping.`);
                heal.push({ tab, kind: 'pagination-loop', signature: sig, atPage: p + 1 });
                if (tab === 'Routes')
                    routesLoopUnhealed = true;
                break;
            }
            // Collecting a page now (a fresh one, or the one
            // tolerated re-collection of the backed-off page): the
            // tolerance is spent - any later repeat is a real loop
            // again.
            loopRevisitOk = false;
            visitedSigs.add(sig);
            pages.push(text);
            for (const m of text.match(/^B-[0-9][0-9A-Za-z-]* - /gm) || [])
                seenRegs.add(m.replace(/ - $/, ''));
            if (expected > 0 && seenRegs.size >= expected)
                break;
            // Follow the smallest start GREATER than the current
            // page's start (clickNextStart above).
            const nextStart = await clickNextStart(currentStart);
            if (nextStart < 0)
                break;
            const prevShape = rowShape(text);
            if (await awaitPageChange(prevShape)) {
                currentStart = nextStart;
                continue;
            }
            // The pagination click did not move the page.
            if (tab !== 'Routes') {
                log(`Tab ${tab}: pagination to start=${nextStart} did not change the page; stopping.`);
                break;
            }
            // Routes did-not-change recovery (repair-log E entry,
            // 2026-11-28): retry the same start once after a short
            // wait; if it still will not move, re-open the Routes
            // tab and resume from the breakpoint start. Both spent
            // -> stopping, exactly as before.
            const stage = dncStage.get(nextStart) ?? 0;
            if (stage === 0) {
                dncStage.set(nextStart, 1);
                log(`Tab ${tab}: pagination to start=${nextStart} did not change the page; waiting 5s, then retrying that start once.`);
                heal.push({ tab, kind: 'pagination-did-not-change-retry', start: nextStart, atPage: p + 1 });
                await page.waitForTimeout(5000);
                const retryStart = await clickNextStart(currentStart);
                if (retryStart >= 0 && (await awaitPageChange(prevShape))) {
                    currentStart = retryStart;
                    continue;
                }
                log(`Tab ${tab}: retry of start=${nextStart} did not change the page either; escalating to tab reopen.`);
            }
            if (stage <= 1) {
                dncStage.set(nextStart, 2);
                log(`Tab ${tab}: re-opening the Routes tab and resuming from start=${nextStart}.`);
                heal.push({ tab, kind: 'pagination-did-not-change-resume', start: nextStart, atPage: p + 1 });
                if (await reopenTabAndResume(nextStart)) {
                    currentStart = nextStart;
                    continue;
                }
            }
            log(`Tab ${tab}: pagination to start=${nextStart} did not change the page; stopping.`);
            heal.push({ tab, kind: 'pagination-did-not-change', start: nextStart, atPage: p + 1 });
            break;
        }
        // Phase-shift union (v3, 2026-12-05): a Routes walk that
        // ends short of the header - pagination drift (a boundary
        // row read twice, the row behind it never served in this
        // pass) or a pagination loop the in-loop resume could not
        // break - gets ONE immediate second pass at a half-page
        // phase shift before any outer recovery runs. The second
        // pass loads start=10,30,50,... through the game's own
        // Ajax() (loadRoutesPageViaAjax above), so its page
        // boundaries sit 10 rows away from the click walk's: the
        // row the first pass skipped behind its boundary duplicate
        // is mid-page here and is served, and a signature loop
        // cannot recur because no Next link is followed. The two
        // passes are merged by REGISTRATION (the verified unique
        // key): when the union holds the header's full distinct
        // count with zero unparsed blocks across the merged text,
        // the offset pages join the capture and the walk is
        // accepted on the spot. If any offset page fails to load,
        // or the union still does not close, NOTHING is merged -
        // the capture returns exactly what the click walk
        // collected and the existing verify / recapture /
        // wait-and-reopen recoveries run unchanged. A walk that
        // collected nothing has no first pass to union with and
        // skips straight to those recoveries. Normal walks (the
        // distinct count reaches the header) never enter here and
        // issue no extra request.
        if (tab === 'Routes' && expected > 0 && pages.length > 0 && seenRegs.size < expected) {
            const firstRows = parseRoutes(pages.join('\n=== PAGE BREAK ===\n'));
            const unionRegs = new Set<string>(firstRows.map((r) => r.reg));
            const secondRegs = new Set<string>();
            const offsetPages: string[] = [];
            let ajaxFailed = false;
            for (let start = 10; start < expected && unionRegs.size < expected; start += 20) {
                const offsetText = await loadRoutesPageViaAjax(start);
                if (offsetText === null) {
                    ajaxFailed = true;
                    break;
                }
                offsetPages.push(offsetText);
                for (const r of parseRoutes(offsetText)) {
                    secondRegs.add(r.reg);
                    unionRegs.add(r.reg);
                }
            }
            const mergedUnparsed = countUnparsedRouteLines(
                pages.concat(offsetPages).join('\n=== PAGE BREAK ===\n')
            );
            if (!ajaxFailed && unionRegs.size === expected && mergedUnparsed === 0) {
                heal.push({
                    tab,
                    kind: 'page-drift-phase-union',
                    firstDistinct: firstRows.length,
                    secondDistinct: secondRegs.size,
                    unionDistinct: unionRegs.size,
                    expected,
                    offsetPages: offsetPages.length,
                });
                log(
                    `Tab ${tab}: phase-shift union closed the shortfall: first pass ${firstRows.length} distinct, ` +
                        `offset pass ${secondRegs.size} distinct, union ${unionRegs.size}/${expected}, unparsed 0.`
                );
                pages.push(...offsetPages);
                for (const reg of unionRegs)
                    seenRegs.add(reg);
                // Healed by the union, so a loop that stopped this
                // walk is no longer unhealed: the next whole-tab
                // re-capture (if the sweeps call for one) does not
                // need the wait + panel-reopen detour the flag
                // would otherwise impose on it.
                routesLoopUnhealed = false;
            } else {
                log(
                    `Tab ${tab}: phase-shift union did not close (union ${unionRegs.size}/${expected}, ` +
                        `unparsed ${mergedUnparsed}${ajaxFailed ? ', an offset page failed to load' : ''}); ` +
                        `leaving the capture to the standard recoveries.`
                );
            }
        }
        log(`Tab ${tab}: ${pages.length} page(s) collected, ${seenRegs.size} unique aircraft seen.`);
        return pages;
    };

    // --- Self-healing capture: verify each tab the moment it is
    // captured; re-capture on the spot when its parsed count disagrees
    // with its own fresh header or a block fails to parse. ----------
    const tabCount = (tab: string, text: string): { count: number; unparsed: number } => {
        if (tab === 'Routes')
            return { count: parseRoutes(text).length, unparsed: countUnparsedRouteLines(text) };
        if (tab === 'Pending')
            return { count: parsePending(text).length, unparsed: countUnparsedPendingLines(text) };
        if (tab === 'Fleet')
            return {
                count: Object.values(parseFleetByType(text)).reduce((a, b) => a + b, 0),
                unparsed: 0,
            };
        return { count: parseParked(text).length, unparsed: 0 };
    };

    const tabExpected = (tab: string, h: HeaderCounts): number =>
        tab === 'Routes' ? h.routes : tab === 'Pending' ? h.pending : tab === 'Parked' ? h.parked : h.fleet;

    interface TabResult {
        pages: string[];
        text: string;
        header: HeaderCounts;
        count: number;
        unparsed: number;
        ok: boolean;
    }

    const captureVerified = async (tab: string, maxAttempts: number): Promise<TabResult> => {
        let result: TabResult | null = null;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            // A Routes capture that stopped on a pagination loop
            // the in-loop resume could not break sends this
            // whole-tab re-capture in through a panel reopen
            // (repair-log E entry, 2026-11-29): re-walking the
            // stuck panel state would land on the same loop. v2
            // (2026-11-30): a 30s wait now precedes the reopen -
            // both live tests showed the immediate reopen reaching
            // the game while its paging state was still stuck, so
            // the wait lets that state settle first; the reopen
            // itself is the same sequence as before.
            if (tab === 'Routes' && routesLoopUnhealed) {
                routesLoopUnhealed = false;
                log('Routes re-capture after an unhealed pagination loop: waiting 30s, then re-opening the panel first.');
                heal.push({ tab, kind: 'panel-reopen', waitMs: 30000 });
                await page.waitForTimeout(30000);
                await reopenPanel();
            }
            const hdr = (await readHeader()) ?? firstHeader!;
            const expected = tabExpected(tab, hdr);
            const pages = await collectTab(tab, expected);
            const text = pages.join('\n=== PAGE BREAK ===\n');
            const { count, unparsed } = tabCount(tab, text);
            const ok = count === expected && unparsed === 0;
            result = { pages, text, header: hdr, count, unparsed, ok };
            log(`Tab ${tab} attempt ${attempt}: parsed ${count}/${expected}, unparsed ${unparsed} -> ${ok ? 'OK' : 'MISMATCH, re-capturing'}`);
            if (ok)
                return result;
            heal.push({ tab, kind: 'recapture', attempt, expected, count, unparsed });
        }
        return result!;
    };

    // Fast, drift-prone tabs first; the Routes capture last. Every
    // tab goes through the same verify-and-recapture path; with the
    // parser keyed by registration, a single complete pass closes.
    const results: Record<string, TabResult> = {};
    for (const tab of ['Pending', 'Parked', 'Fleet', 'Routes'])
        results[tab] = await captureVerified(tab, 3);

    // Page-drift recovery (2026-11-27; repair-log E entry of
    // 2026-11-26 - spec fixed there after the third same-shape
    // failure, implemented when the fourth hit at 09:22 PST the
    // next morning): while the Routes list is being paged it can
    // shift by one row, so a boundary row is read on both sides of
    // a page break and the row behind it is never seen. The raw
    // capture then holds the header's full count of rows with one
    // registration duplicated, but one distinct aircraft fewer
    // than the header (runs 45945373418 and 2026-11-27T17:22:48Z:
    // 227 raw / 226 distinct with B-063 duplicated, then 223 raw /
    // 222 distinct with B-143 duplicated). The generic recapture
    // above re-walks the same paging in the same breath and landed
    // on the identical shortfall three attempts in a row both
    // times, so recovery here first NAMES the shape
    // (analyzeRouteDrift), then waits to break the phase, then
    // re-captures ONLY the Routes tab - max 2 rounds. (v2,
    // 2026-11-30: the flat 30s same-session re-capture reproduced
    // the identical drift in both live tests - repair-log E
    // follow-ups of 2026-11-30 11:39 - so the wait now escalates
    // 30s then 90s and each round first re-enters the panel through
    // reopenPanel(), the opening sequence verified at the top of
    // this run, instead of re-capturing inside the same panel
    // session.) A re-capture that stops being drift-shaped (a row
    // genuinely left the tab, say) is not chased: it falls through
    // to the self-check and is rejected exactly as before. This
    // layer only re-collects; the self-check is never relaxed and
    // a still-short capture is invalidated, never written valid.
    if (!results['Routes'].ok) {
        for (let round = 1; round <= 2 && !results['Routes'].ok; round++) {
            const expectedRoutes = tabExpected('Routes', results['Routes'].header);
            const drift = analyzeRouteDrift(results['Routes'].text, expectedRoutes);
            if (!drift.isDrift)
                break;
            const waitMs = round === 1 ? 30000 : 90000;
            log(
                `Page-drift recovery round ${round}: raw ${drift.rawRows} rows vs header ${expectedRoutes}, ` +
                    `${drift.distinctRegs} distinct, duplicated: ${drift.duplicateRegs.join(', ')}; ` +
                    `waiting ${waitMs / 1000}s, then re-opening the panel and re-capturing Routes only.`
            );
            heal.push({
                tab: 'Routes',
                kind: 'page-drift',
                round,
                rawRows: drift.rawRows,
                distinctRegs: drift.distinctRegs,
                duplicateRegs: drift.duplicateRegs,
                expected: expectedRoutes,
                waitMs,
            });
            await page.waitForTimeout(waitMs);
            await reopenPanel();
            results['Routes'] = await captureVerified('Routes', 1);
        }
    }

    // Delayed re-capture (v4, 2026-12-11): the "phantom absence"
    // family - a block of route rows the server simply never emits
    // for the whole round, so no paging strategy can close the gap
    // (v3 phase-shift union reached 205/229 on 2026-12-09, 229/237
    // on 2026-12-10 and again 229/237 on 2026-12-11; the missing
    // rows were absent from every page and every offset). Five
    // occurrences in six days, each spanning at least the ~7 min a
    // bad round already spends on in-round healing, and the next
    // hourly round always closed - so the gap is time-bounded
    // somewhere between one round's healing span and one hour.
    // When Routes is STILL short after every in-round recovery,
    // wait 600s to let the episode pass, then re-capture Routes
    // once through the full verified path. One shot only: a capture
    // that is still short afterwards falls through to the sweeps
    // and the self-check exactly as before - this layer only
    // re-reads the game later, it never relaxes a check.
    if (!results['Routes'].ok) {
        const short = results['Routes'];
        const expectedNow = tabExpected('Routes', short.header);
        log(
            `Delayed re-capture: Routes still short (${short.count}/${expectedNow}) after all in-round healing; ` +
                `waiting 600s for the server-side gap to pass, then re-opening the panel and re-capturing Routes once.`
        );
        heal.push({
            tab: 'Routes',
            kind: 'delayed-recapture',
            waitMs: 600000,
            expected: expectedNow,
            count: short.count,
        });
        await page.waitForTimeout(600000);
        await reopenPanel();
        results['Routes'] = await captureVerified('Routes', 1);
    }

    // Drift sweep: one more header read; any tab whose count moved
    // since its verified capture is re-captured once more.
    const sweepHeader = await readHeader();
    if (sweepHeader) {
        for (const tab of ['Pending', 'Parked', 'Fleet', 'Routes']) {
            const now = tabExpected(tab, sweepHeader);
            const was = tabExpected(tab, results[tab].header);
            if (now !== was) {
                log(`Drift sweep: ${tab} header moved ${was} -> ${now} during the run; re-capturing.`);
                heal.push({ tab, kind: 'drift-sweep', was, now });
                results[tab] = await captureVerified(tab, 2);
            }
        }
    }

    // Identity sweep: counts can sit still while an aircraft crosses
    // tabs mid-run. Run 44794576556 (2026-11-20) captured B-020 in
    // Pending with 37 seconds of maintenance left, then in Routes
    // already departed - both captures true, the stitched snapshot
    // impossible, and the uniqueness check rightly rejected it. The
    // count-based drift sweep above cannot see identity moving under
    // stable counts. So: a registration found in two tabs at once
    // re-captures the earlier-captured tab (the later capture holds
    // the fresher truth), then the overlap is checked again. Two
    // sweeps at most; a still-overlapping snapshot falls through to
    // the self-check and is rejected - the sweep re-reads the game,
    // it never edits a row.
    const tabRegs = (tab: string): Set<string> => {
        const text = results[tab].text;
        const rows =
            tab === 'Routes'
                ? parseRoutes(text)
                : tab === 'Pending'
                  ? parsePending(text)
                  : parseParked(text);
        return new Set(rows.map((r) => r.reg));
    };
    for (let sweep = 1; sweep <= 2; sweep++) {
        const byTab: Record<string, Set<string>> = {
            Pending: tabRegs('Pending'),
            Parked: tabRegs('Parked'),
            Routes: tabRegs('Routes'),
        };
        const stale = new Set<string>();
        const pairs: [string, string][] = [
            ['Pending', 'Routes'],
            ['Parked', 'Routes'],
            ['Pending', 'Parked'],
        ];
        for (const [earlier, later] of pairs)
            for (const reg of byTab[earlier])
                if (byTab[later].has(reg)) stale.add(earlier);
        if (stale.size === 0) break;
        for (const tab of stale) {
            log(`Identity sweep ${sweep}: a registration appears in ${tab} and in a later tab; re-capturing ${tab}.`);
            heal.push({ tab, kind: 'identity-sweep', sweep });
            results[tab] = await captureVerified(tab, 2);
        }
    }

    // The self-check header assembles each tab's own verified count;
    // the fleet total comes from the last (Routes-time) header.
    const header: HeaderCounts = {
        routes: results['Routes'].header.routes,
        pending: results['Pending'].header.pending,
        parked: results['Parked'].header.parked,
        fleet: results['Routes'].header.fleet,
    };
    log(`Header for check: routes=${header.routes} fleet=${header.fleet} parked=${header.parked} pending=${header.pending}; healing events: ${heal.length}`);

    const routesText = results['Routes'].text;
    const pendingText = results['Pending'].text;
    const fleetText = results['Fleet'].text;
    const parkedText = results['Parked'].text;

    fs.mkdirSync(rawDir, { recursive: true });
    fs.writeFileSync(path.join(rawDir, 'routes.txt'), routesText);
    fs.writeFileSync(path.join(rawDir, 'pending.txt'), pendingText);
    fs.writeFileSync(path.join(rawDir, 'fleet.txt'), fleetText);
    fs.writeFileSync(path.join(rawDir, 'parked.txt'), parkedText);

    // Parked rows: real format verified 2026-11-19 from run
    // 44656179369's committed raw text (first capture with a parked
    // aircraft). parseParked in utils handles it; the provisional
    // pending-style regex that stood here before parsed 0 of 1 and
    // the closure check rejected that run - the net working as
    // designed, and the raw text it committed taught the format.
    const parked = parseParked(parkedText);

    const snap: SnapshotData = {
        takenAt,
        header,
        routes: parseRoutes(routesText),
        pending: parsePending(pendingText),
        parked,
        fleetByType: parseFleetByType(fleetText),
    };

    const previous = readJson<SnapshotData>(path.join(SNAP_DIR, 'latest.json'));
    const check = selfCheck(
        snap,
        countUnparsedRouteLines(routesText),
        countUnparsedPendingLines(pendingText),
        previous ? previous.header.fleet : null
    );

    if (!check.valid) {
        failInvalid(check.reasons, {
            header,
            healing: heal,
            parsedCounts: {
                routes: snap.routes.length,
                pending: snap.pending.length,
                parked: snap.parked.length,
            },
        });
    }

    writeJson(path.join(SNAP_DIR, 'history', stamp + '.json'), { ...snap, healing: heal });
    writeJson(path.join(SNAP_DIR, 'latest.json'), { ...snap, healing: heal });
    state.consecutiveInvalid = 0;
    state.lastValidAt = takenAt;
    writeJson(path.join(SNAP_DIR, 'state.json'), state);
    log(
        `VALID: fleet ${header.fleet} = routes ${snap.routes.length} + pending ${snap.pending.length} + parked ${snap.parked.length}; self-check passed.`
    );
});
