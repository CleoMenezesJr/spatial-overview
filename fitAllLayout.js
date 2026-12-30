// SPDX-License-Identifier: GPL-2.0-or-later
//
// The arithmetic of the fit-all row and of the workspace floor. No shell
// imports, so test.js can run it under node.

// Upstream emphasises the current workspace by shrinking every other one to
// WORKSPACE_INACTIVE_SCALE (0.94, workspacesView.js:25). Same 6% difference,
// anchored the other way round: the row sits at 1 and the current one grows,
// so the emphasis spends the gap instead of leaving a hole beside every panel.
export const WORKSPACE_ACTIVE_SCALE = 1.06;
// The empty space left between fit-all workspaces, which is also exactly
// the zone that inserts a new one: upstream's own ALL-mode floor,
// WORKSPACE_MIN_SPACING (workspacesView.js:22,225). The row's spacing adds
// what the current workspace grows into on one side, so the gap beside it
// stays this wide too.
export const WORKSPACE_REST_GAP = 24;
const ACCENT_OVERHANG = (WORKSPACE_ACTIVE_SCALE - 1) / 2;
// The app grid keeps PAGE_PREVIEW_RATIO of its neighbouring pages in view
// (appDisplay.js:48).
const ROW_PREVIEW_RATIO = 0.20;

// How much of the neighbour peeks in at an edge the row can scroll to: half
// of PAGE_PREVIEW_RATIO per side, as _getIndicatorsWidth gives the app grid
// (appDisplay.js:221-236).
export function rowPreviewWidth(width) {
    return Math.round(width * ROW_PREVIEW_RATIO / 2);
}

// Room kept off the row, split between its two ends, so the drawn row ends
// WORKSPACE_REST_GAP from the monitor edge - the same empty space that
// separates two workspaces. The actor reaches inset further than what is
// drawn, so only the difference is reserved. The half of ROW_GAP_WIDTH the
// end workspace moves when a gap opens fits inside it.
export function rowEndReserve(inset) {
    return 2 * Math.max(WORKSPACE_REST_GAP - inset, 0);
}

// Scale and spacing of the fit-all row. wsSize is a workspace's width,
// margin the offset that centres a row that fits, and extent the row's
// length - more than avail once minScale no longer fits, which is when
// the row scrolls. rowEndReserve() is kept off the row's two ends.
//
// inset is how far the drawn background sits inside the Workspace actor on
// each side (_collectWorkspaceRects measures it): the gaps are counted
// between what is drawn, so the actors themselves may overlap.
export function computeFitAll(avail, n, portholeSize, spacing, minScale,
    inset = 0) {
    const fullAvail = avail;
    avail -= rowEndReserve(inset);
    // idealScale: the largest scale whose workspaces and gaps still fit,
    // from avail = n * wsSize + (n - 1) * gap(wsSize).
    const fixedGap = WORKSPACE_REST_GAP - 2 * inset * (1 + ACCENT_OVERHANG);
    const idealScale = (avail - (n - 1) * fixedGap) /
        (portholeSize * (n + (n - 1) * ACCENT_OVERHANG));

    const scale = Math.max(Math.min(idealScale, 1.0), minScale);

    // Rounded down: rounding up overran a row that fits by up to half a
    // pixel per workspace (seen: 2px with 5), enough to make it scroll.
    const wsSize = Math.floor(portholeSize * scale);

    // What the cap at 1.0 leaves over goes to the margins, not to the gaps,
    // so every gap is the same insert zone.
    const adjSpacing = n > 1
        ? WORKSPACE_REST_GAP - 2 * inset +
            ACCENT_OVERHANG * (wsSize - 2 * inset)
        : spacing;

    // vfunc_allocate steps by wsSize + adjSpacing (workspacesView.js:380-387),
    // so this is the row's real extent.
    const extent = wsSize * n + adjSpacing * (n - 1);
    const margin = Math.max((fullAvail - extent) / 2, 0);

    return {scale, wsSize, adjSpacing, margin, extent};
}

// Where a scroll in `direction` (screen order) lands. Like the app grid,
// which always keeps PAGE_PREVIEW_RATIO of the neighbouring pages in view
// (appDisplay.js:48, 221-236), the workspace brought fully on screen
// leaves the next one peeking in by rowPreviewWidth - unless it is the
// end of the row, which needs no peek.
export function alignedRowScroll(scroll, direction,
    {step, wsW, n, width, overflow, inset}) {
    const peek = rowPreviewWidth(width);
    const at = s => rowEndReserve(inset) / 2 + s * step - scroll;
    if (direction > 0) {
        let s = 0;
        while (s < n && at(s) + wsW <= width + 0.5)
            s++;
        if (s >= n - 1)
            return overflow;
        return scroll + at(s + 1) - (width - peek);
    }
    let s = n - 1;
    while (s >= 0 && at(s) >= -0.5)
        s--;
    if (s <= 0)
        return 0;
    return scroll + at(s - 1) + wsW - peek;
}

// Which workspaces to keep, by index: the occupied ones, the active one, and
// the trailing empty run, grown until it meets the floor of min. An index past
// the end of empty is a workspace to append.
export function workspacesToKeep(empty, activeIndex, min) {
    // Index the trailing empty run starts at. Read before the active
    // workspace is protected, as upstream does, so that being parked
    // on an empty workspace does not move it.
    const lastEmptyIndex = empty.lastIndexOf(false) + 1;
    const keep = empty.map((e, i) => !e || i === activeIndex);
    let kept = keep.filter(k => k).length;

    // The active workspace can sit inside the trailing run, so already-kept
    // indices are skipped rather than counted twice.
    for (let i = lastEmptyIndex; kept < min || i === lastEmptyIndex; i++) {
        if (!keep[i]) {
            keep[i] = true;
            kept++;
        }
    }
    return keep;
}
