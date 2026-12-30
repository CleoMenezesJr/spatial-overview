// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    alignedRowScroll, computeFitAll, rowEndReserve, workspacesToKeep,
} from './fitAllLayout.js';

const MIN_SCALE = 0.15; // SMALL_WORKSPACE_RATIO, overviewControls.js:22

function forEachRow(callback) {
    for (const width of [1080, 1280, 1366, 1920, 2560, 3440]) {
        for (const inset of [0, 3, 6, 20]) {
            for (let n = 1; n <= 20; n++) {
                const fit = computeFitAll(width, n, width, 24, MIN_SCALE, inset);
                const overflow =
                    Math.max(fit.extent + rowEndReserve(inset) - width, 0);
                callback({width, inset, n, fit, overflow});
            }
        }
    }
}

test('the row only overflows once the scale is at its floor', () => {
    forEachRow(({fit, overflow, ...row}) => {
        if (fit.scale > MIN_SCALE)
            assert.ok(overflow < 1, JSON.stringify(row));
    });
});

test('a scroll always moves, and reaches both ends of the row', () => {
    forEachRow(({width, inset, n, fit, overflow}) => {
        if (overflow <= 0.5)
            return;
        const row = {
            step: fit.wsSize + fit.adjSpacing, wsW: fit.wsSize,
            n, width, overflow, inset,
        };
        let scroll = 0;
        while (scroll < overflow) {
            const next = Math.min(alignedRowScroll(scroll, 1, row), overflow);
            assert.ok(next > scroll, JSON.stringify({scroll, ...row}));
            scroll = next;
        }
        while (scroll > 0) {
            const next = Math.max(alignedRowScroll(scroll, -1, row), 0);
            assert.ok(next < scroll, JSON.stringify({scroll, ...row}));
            scroll = next;
        }
    });
});

test('occupied and active workspaces stay, with a spare one at the end', () => {
    for (let n = 1; n <= 7; n++) {
        for (let bits = 0; bits < 1 << n; bits++) {
            const empty = Array.from({length: n}, (_, i) => !(bits >> i & 1));
            for (let active = 0; active < n; active++) {
                const keep = workspacesToKeep(empty, active, 3);
                const row = JSON.stringify({empty, active, keep});
                empty.forEach((e, i) => assert.ok(e || keep[i], row));
                assert.ok(keep[active], row);
                assert.ok(keep.filter(k => k).length >= 3, row);
                assert.ok(
                    keep.lastIndexOf(true) > empty.lastIndexOf(false), row);
            }
        }
    }
});

test('an empty workspace in front of an occupied one is dropped', () => {
    assert.deepEqual(workspacesToKeep([true, false, true], 1, 3),
        [false, true, true, true]);
    assert.deepEqual(workspacesToKeep([false, false, false], 0, 3),
        [true, true, true, true]);
});
