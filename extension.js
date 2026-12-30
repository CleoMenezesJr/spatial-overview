// SPDX-License-Identifier: GPL-2.0-or-later
//
// Proof of concept. A pile of shitty monkey-patches whose only real purpose
// is to document possible upstream changes - see the `FIXME downstream`
// comments. Don't read the rest.

import GObject from 'gi://GObject';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import {FitMode, WorkspacesView} from 'resource:///org/gnome/shell/ui/workspacesView.js';
import {ControlsState, SMALL_WORKSPACE_RATIO} from 'resource:///org/gnome/shell/ui/overviewControls.js';
import {HotCorner, MonitorConstraint, PressureBarrier} from 'resource:///org/gnome/shell/ui/layout.js';
import {WindowPreview} from 'resource:///org/gnome/shell/ui/windowPreview.js';
import {Workspace, WorkspaceLayout} from 'resource:///org/gnome/shell/ui/workspace.js';

const TAG = '[SPATIAL-WS]';
const DEBUG = GLib.getenv('SPATIAL_WS_DEBUG') !== null;
const logTime = DEBUG
    ? (...a) => console.log(TAG, `t=${Date.now() % 100000}`, ...a)
    : () => {};
const ZOOM_OUT_DURATION = 210;
const ZOOM_IN_DURATION = 400;
// Shorter than ZOOM_IN_DURATION: this zoom-in has the overview's own leave
// animation queued behind it.
const ZOOM_IN_ACTIVATE_DURATION = 200;
const ZOOM_OUT_HOLD_DELAY = 150;
// The size the app grid draws the workspaces at: SMALL_WORKSPACE_RATIO of
// the overview's height (overviewControls.js:22, 104-106).
const MIN_WS_SCALE = SMALL_WORKSPACE_RATIO;
// Upstream emphasises the current workspace by shrinking every other one to
// WORKSPACE_INACTIVE_SCALE (0.94, workspacesView.js:25). Same 6% difference,
// anchored the other way round: the row sits at 1 and the current one grows,
// so the emphasis spends the gap instead of leaving a hole beside every panel.
const WORKSPACE_ACTIVE_SCALE = 1.06;
// The empty space left between fit-all workspaces, which is also exactly
// the zone that inserts a new one: upstream's own ALL-mode floor,
// WORKSPACE_MIN_SPACING (workspacesView.js:22,225). The row's spacing adds
// what the current workspace grows into on one side, so the gap beside it
// stays this wide too.
const WORKSPACE_REST_GAP = 24;
const ACCENT_OVERHANG = (WORKSPACE_ACTIVE_SCALE - 1) / 2;
const MIN_WORKSPACES = 3;
const WORKSPACE_DOT_DURATION = 500; // panel.js:114,125
// FIXME downstream: the active pill is one WorkspaceDot widened by
// widthMultiplier (panel.js:91-94), and upstream picks that multiplier in
// three flat steps - 3.625 up to 2 dots, 3.25 up to 5, 2.75 beyond
// (panel.js:182-189). The dot is 8px (.workspace-dot min-width 0.5455em,
// gnome-shell-dark.css:1879-1883), so two workspaces give a 29px pill in a
// 42px row, and the row only reaches 100px at seven dots.
//
// Measured in the mockup on issue #3: a 58px pill against that same 8px dot,
// i.e. multiplier 7.25, asked to "reach the current pill size when you get to
// e.g. 7 workspaces". A 0.9 step per dot joins 7.25 to upstream's 2.75 at
// seven dots, where the row is 100px either way.
//
// Ideal upstream fix: this ramp inside _updateExpansion, in place of the
// steps.
const WORKSPACE_DOT_WIDTH_MAX = 7.25;
const WORKSPACE_DOT_WIDTH_MIN = 2.75; // panel.js:188
const WORKSPACE_DOT_WIDTH_STEP = 0.9;
// Dots that still get the full width, before the step starts.
const WORKSPACE_DOT_WIDTH_PLATEAU = 2;
// Fraction of the monitor the centered hot zone spans. The size layout.js
// passes in (panelBox.height) no longer sets the width, only whether there is
// a barrier at all: HotCorner._onDestroy tears it down by calling
// setBarrierSize(0) (layout.js:1220-1221).
const HOT_EDGE_WIDTH_FRACTION = 1 / 3;
const PLACEHOLDER_WIDTH = 24;
const PLACEHOLDER_MARGIN = 12;
// The room an open gap gives the placeholder.
const ROW_GAP_OPEN = PLACEHOLDER_WIDTH + 2 * PLACEHOLDER_MARGIN;
// How far the row parts, on top of the resting gap, to reach that room.
const ROW_GAP_WIDTH = ROW_GAP_OPEN - WORKSPACE_REST_GAP;
const ROW_GAP_DURATION = 200;
// appDisplay.js:55 waits DELAYED_MOVE_TIMEOUT (200ms) before reflowing the
// grid. Here the gap's own ROW_GAP_DURATION follows the wait, and 200ms
// before it read as slow in testing; so did 100ms.
const ROW_GAP_DELAY = 80;
// Hovering a row arrow scrolls the row by one workspace and repeats while it
// stays there - the app grid's page switch (appDisplay.js:850-899), with the
// page's scroll time (iconGrid.js:13).
// The app grid repeats every DRAG_PAGE_SWITCH_REPEAT_TIMEOUT (1000ms,
// appDisplay.js:53); a workspace is a much smaller step than a page, and
// held on an arrow that read as a long wait between scrolls in testing.
const ROW_BUMP_REPEAT_TIMEOUT = 400;
// HotCorner's push (layout.js:24-25), for the top edge a moved window is
// pushed against.
const WINDOW_EDGE_PRESSURE_THRESHOLD = 100;
const WINDOW_EDGE_PRESSURE_TIMEOUT = 1000;
const ROW_SCROLL_DURATION = 300;
// PAGE_INDICATOR_FADE_TIME (appDisplay.js:47).
const ROW_ARROW_FADE_DURATION = 200;
// The arrows sit over the row's peek, so they let it show through.
const ROW_ARROW_OPACITY = 153;
// How long a dragged file rests on a window before it is activated
// (overview.js:22).
const DND_WINDOW_SWITCH_TIMEOUT = 750;
// The app grid keeps PAGE_PREVIEW_RATIO of its neighbouring pages in view
// (appDisplay.js:48).
const ROW_PREVIEW_RATIO = 0.20;

// How much of the neighbour peeks in at an edge the row can scroll to: half
// of PAGE_PREVIEW_RATIO per side, as _getIndicatorsWidth gives the app grid
// (appDisplay.js:221-236).
function rowPreviewWidth(width) {
    return Math.round(width * ROW_PREVIEW_RATIO / 2);
}

// The upstream reading of the reduced-motion setting: movement goes, fades
// stay (boxpointer.js:86-87,150-153; windowManager.js:1171-1174).
function useMotion() {
    return St.Settings.get().reducedMotion !== St.ReducedMotion.REDUCE;
}

// Room kept off the row, split between its two ends, so the drawn row ends
// WORKSPACE_REST_GAP from the monitor edge - the same empty space that
// separates two workspaces. The actor reaches inset further than what is
// drawn, so only the difference is reserved. The half of ROW_GAP_WIDTH the
// end workspace moves when a gap opens fits inside it.
function rowEndReserve(inset) {
    return 2 * Math.max(WORKSPACE_REST_GAP - inset, 0);
}

// Scale and spacing of the fit-all row. wsSize is a workspace's width,
// margin the offset that centres a row that fits, and extent the row's
// length - more than avail once MIN_WS_SCALE no longer fits, which is when
// the row scrolls. rowEndReserve() is kept off the row's two ends.
//
// inset is how far the drawn background sits inside the Workspace actor on
// each side (_collectWorkspaceRects measures it): the gaps are counted
// between what is drawn, so the actors themselves may overlap.
function computeFitAll(avail, n, portholeSize, spacing, inset = 0) {
    const fullAvail = avail;
    avail -= rowEndReserve(inset);
    // idealScale: the largest scale whose workspaces and gaps still fit,
    // from avail = n * wsSize + (n - 1) * gap(wsSize).
    const fixedGap = WORKSPACE_REST_GAP - 2 * inset * (1 + ACCENT_OVERHANG);
    const idealScale = (avail - (n - 1) * fixedGap) /
        (portholeSize * (n + (n - 1) * ACCENT_OVERHANG));

    const scale = Math.max(Math.min(idealScale, 1.0), MIN_WS_SCALE);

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

const ZoomOutView = GObject.registerClass(
class ZoomOutView extends St.Widget {
    _init() {
        super._init({
            reactive: true,
            visible: false,
        });
        // Like OverviewActor (overview.js:37). overviewGroup is bound to
        // uiGroup (layout.js:253-260), so with a monitor left of or above the
        // primary, its origin is not the primary's.
        this.add_constraint(new MonitorConstraint({primary: true}));

        this._delegate = this;
        this._extension = null;

        this._hideTimeoutId = 0;
        this.connect('destroy', () => this._removeHideTimeout());

        // FIXME downstream: replica of the upstream ThumbnailsBox
        // _dropPlaceholder (workspaceThumbnail.js:616). Used to signal
        // "drop here creates a new workspace" in FitMode.ALL.
        //
        // Ours is an overlay; upstream allocates its placeholder into the row.
        // The room around it comes from _setRowGap.
        this._dropPlaceholder = new St.Bin({
            style_class: 'spatial-drop-placeholder',
            visible: false,
            reactive: false,
            x: 0,
            y: 0,
        });
        this._dropPlaceholder.set_pivot_point(0.5, 0.5);

        this._dropPlaceholderRect = null; // { index, x, y, w, h } in ZoomOutView local coords
        this.add_child(this._dropPlaceholder);

        // FIXME downstream: replica of the app grid's page arrows
        // (appDisplay.js:561-585), centred in the peek at each end of the
        // row the way BaseAppViewGridLayout centres them in the page
        // indicators (appDisplay.js:405-428). A drag hovering one scrolls
        // the row (_maybeScrollRow). Non-reactive, so DnD picks go through
        // them to this view. Ideal upstream fix: share the arrows with the
        // app grid as a scrolling-row widget.
        this._rowArrows = ['previous', 'next'].map(name => {
            const arrow = new St.Button({
                style_class: 'page-navigation-arrow',
                icon_name: `carousel-arrow-${name}-symbolic`,
                reactive: false,
            });
            this.add_child(arrow);
            return arrow;
        });
        this._resetRowArrows();
    }

    _resetRowArrows() {
        this._rowArrowY = -1;
        this._rowArrowShown = [false, false];
        for (const arrow of this._rowArrows) {
            arrow.remove_all_transitions();
            arrow.opacity = 0;
            arrow.remove_style_pseudo_class('hover');
        }
    }

    // y is the row's centre in local coordinates; shown is [left, right].
    setRowArrows(y, shown) {
        // Leaving fit-all: a scroll still easing must not bring them back.
        if (this._hideTimeoutId)
            shown = [false, false];
        if (y >= 0 && Math.abs(y - this._rowArrowY) > 0.5) {
            this._rowArrowY = y;
            this.queue_relayout();
        }
        this._rowArrows.forEach((arrow, i) => {
            if (this._rowArrowShown[i] === shown[i])
                return;
            this._rowArrowShown[i] = shown[i];
            if (!shown[i])
                arrow.remove_style_pseudo_class('hover');
            arrow.ease({
                opacity: shown[i] ? ROW_ARROW_OPACITY : 0,
                duration: ROW_ARROW_FADE_DURATION,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        });
    }

    // The screen-order direction of the shown arrow under the local point,
    // or 0.
    rowArrowAt(x, y) {
        const i = this._rowArrows.findIndex((arrow, j) =>
            this._rowArrowShown[j] && arrow.allocation.contains(x, y));
        return i < 0 ? 0 : 2 * i - 1;
    }

    // rowArrowAt for a stage point; the drag's grab keeps :hover off the
    // arrow, so it is set here.
    hoverRowArrow(x, y) {
        const [ok, lx, ly] = this.transform_stage_point(x, y);
        const direction = ok ? this.rowArrowAt(lx, ly) : 0;
        this._rowArrows.forEach((arrow, i) => {
            if (direction === 2 * i - 1)
                arrow.add_style_pseudo_class('hover');
            else
                arrow.remove_style_pseudo_class('hover');
        });
        return direction;
    }

    setDropPlaceholderRect(rect) {
        const ph = this._dropPlaceholder;
        if (rect) {
            const prev = this._dropPlaceholderRect;
            this._dropPlaceholderRect = rect;
            this.queue_relayout();
            if (ph.visible && !this._placeholderLeaving &&
                prev?.index === rect.index)
                return;

            this._placeholderLeaving = false;
            ph.remove_all_transitions();
            ph.set({visible: true, opacity: 0, scale_y: useMotion() ? 0 : 1});
            ph.ease({
                opacity: 255,
                scale_y: 1,
                duration: ROW_GAP_DURATION,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
            return;
        }

        if (!ph.visible || this._placeholderLeaving)
            return;
        this._placeholderLeaving = true;
        ph.ease({
            opacity: 0,
            scale_y: useMotion() ? 0 : 1,
            duration: ROW_GAP_DURATION,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onStopped: finished => {
                if (!finished || !this._placeholderLeaving)
                    return;
                this._placeholderLeaving = false;
                ph.hide();
                this._dropPlaceholderRect = null;
            },
        });
    }

    show() {
        logTime('VIEW.show start (zoom-out)');
        this._removeHideTimeout();
        this._resetDropPlaceholder();
        this._resetRowArrows();
        this.visible = true;
    }

    // Each engage starts without a placeholder, whatever the last drag's
    // fade left: one was seen in testing on a fresh engage, inside a
    // workspace, with no gap hovered.
    _resetDropPlaceholder() {
        const ph = this._dropPlaceholder;
        ph.remove_all_transitions();
        ph.set({visible: false, opacity: 255, scale_y: 1});
        this._placeholderLeaving = false;
        this._dropPlaceholderRect = null;
    }

    hide() {
        logTime('VIEW.hide start (zoom-in)');
        this._removeHideTimeout();
        this.setRowArrows(-1, [false, false]);
        this._hideTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, ZOOM_IN_DURATION, () => {
                this._hideTimeoutId = 0;
                logTime('VIEW.hide onComplete (zoom-in DONE)');
                this.visible = false;
                this._resetDropPlaceholder();
                return GLib.SOURCE_REMOVE;
            });
    }

    _removeHideTimeout() {
        if (this._hideTimeoutId) {
            GLib.source_remove(this._hideTimeoutId);
            this._hideTimeoutId = 0;
        }
    }

    vfunc_allocate(box) {
        this.set_allocation(box);

        if (this._dropPlaceholder && this._dropPlaceholder.visible &&
            this._dropPlaceholderRect) {
            const r = this._dropPlaceholderRect;
            const phBox = new Clutter.ActorBox();
            phBox.set_origin(Math.round(r.x), Math.round(r.y));
            phBox.set_size(Math.max(1, Math.round(r.w)),
                Math.max(1, Math.round(r.h)));
            this._dropPlaceholder.allocate(phBox);
        }

        const width = box.get_width();
        const peek = rowPreviewWidth(width);
        const cy = this._rowArrowY >= 0 ? this._rowArrowY : box.get_height() / 2;
        const [left, right] = this._rowArrows;
        left.allocate_align_fill(Clutter.ActorBox.new(0, 0, peek, 2 * cy),
            0.5, 0.5, false, false);
        right.allocate_align_fill(Clutter.ActorBox.new(width - peek, 0, width, 2 * cy),
            0.5, 0.5, false, false);
    }

    handleDragOver(source, _dragActor, x, y, _time) {
        if (!this._extension)
            return DND.DragMotionResult.CONTINUE;
        if (source === Main.xdndHandler)
            return this._extension._fileDragOver(x, y);


        // FIXME downstream: in GNOME upstream, only the ThumbnailsBox uses
        // _dropPlaceholder + insertWorkspace. We extend the same semantics
        // onto the main WorkspacesView in FitMode.ALL via this extension.
        //
        // Like ThumbnailsBox.handleDragOver (workspaceThumbnail.js:837), this
        // is where the drop target is decided; acceptDrop only consumes it.
        // The two can't be allowed to recompute independently: hover runs off
        // a coalesced idle over motion coordinates (dnd.js:364-370) and its
        // last queued pass is dropped unrun by _dragComplete (dnd.js:546-549),
        // while acceptDrop sees the button-release coordinates (dnd.js:386).
        const isWindow = !!source?.metaWindow;
        this._extension._dropWorkspaceIndex = -1;

        const insertIndex =
            this._extension._getInsertWorkspaceIndex(x, y);
        if (insertIndex >= 0) {
            const rect =
                this._extension._getInsertRect(insertIndex);
            if (rect) {
                const ext = this._extension;
                if (ext._dropInsertIndex !== insertIndex)
                    ext._clearDragPlaceholder();
                ext._dropInsertIndex = insertIndex;
                // Already open: the rects move with the zoom, so follow them.
                if (ext._rowGapIndex === insertIndex)
                    this.setDropPlaceholderRect(rect);
                else
                    ext._queueRowGap(insertIndex);
                logTime('VIEW.handleDragOver => INSERT',
                    {insertIndex, x, y, rect});
                return isWindow
                    ? DND.DragMotionResult.MOVE_DROP
                    : DND.DragMotionResult.COPY_DROP;
            }
        }

        // No insert zone: clear placeholder, then try existing-workspace drop.
        this._extension._clearDragPlaceholder();
        const wsIndex = this._extension._getWorkspaceIndexAt(x, y);
        this._extension._dropWorkspaceIndex = wsIndex;
        if (wsIndex < 0) {
            logTime('VIEW.handleDragOver => CONTINUE (wsIndex < 0)', x, y);
            return DND.DragMotionResult.CONTINUE;
        }
        logTime('VIEW.handleDragOver => MOVE_DROP', {wsIndex, x, y});
        return DND.DragMotionResult.MOVE_DROP;
    }

    acceptDrop(source, _dragActor, x, y, _time) {
        logTime('VIEW.acceptDrop REACHED', {x, y});
        if (!this._extension)
            return false;
        return this._extension._handleDrop(source, x, y) === true;
    }
});

export default class SpatialOverviewExtension extends Extension {
    enable() {
        this._dragActive = false;
        this._dragMonitor = null;
        this._draggedMetaWindow = null;
        this._dragBeginId = null;
        this._dragEndId = null;
        this._dragCancelledId = null;
        this._overviewHidingId = null;
        this._fitModeNotifyId = 0;
        this._fitModeNotifyAdj = null;
        this._restoreIdleId = 0;
        this._engageTimeoutId = 0;
        this._snapBackRetarget = null;
        this._spatialEngaged = false;
        this._dropInsertIndex = -1;
        this._dropWorkspaceIndex = -1;
        this._rowGapIndex = -1;
        this._rowGapTimeoutId = 0;
        this._rowGapPending = -1;
        this._rowScroll = null;
        this._rowOverflow = 0;
        this._rowStep = 0;
        this._rowScrollAdj = null;
        this._rowBumpTimeoutId = 0;
        this._rowBumpDirection = 0;
        this._rowWsW = 0;
        this._rowN = 0;
        this._rowWidth = 0;
        this._wsInset = 0;
        this._fileDragActive = false;
        this._fileDragMonitor = null;
        this._fileHoverKey = null;
        this._fileHoverTimeoutId = 0;
        this._overviewShownId = 0;
        this._overviewShowingId = 0;
        this._overviewHiddenId = 0;
        this._controlsUpdateOrig = null;
        this._fileEngageWatch = null;
        this._floatFromDesktop = false;
        this._sessionModeUpdatedId = 0;
        this._minWorkspacesProto = null;
        this._panelPatched = false;
        this._workspaceCollectionBlocked = false;
        this._activitiesCheckedPatched = false;
        this._clockIndicatorPad = null;
        this._workspaceDotProto = null;
        this._workspaceIndicatorsProto = null;
        this._dotBox = null;
        this._dotLayout = null;
        this._dotOrigSpacing = 0;
        this._dotHalfSpacing = 0;
        this._dotStyleChangedId = 0;
        this._hotCornerPatched = false;

        this._patchPanelLayout();
        this._patchActivitiesChecked();
        this._patchWorkspaceDots();
        this._patchWorkspaceDotWidth();
        this._watchWindowMoves();
        this._patchHotCorner();
        this._patchPreviewActivate();
        this._patchFitAllLayout();
        this._patchControlsFitMode();

        this._zoomOutView = new ZoomOutView();
        this._zoomOutView._extension = this;
        Main.layoutManager.overviewGroup.add_child(this._zoomOutView);

        this._overrideThumbnailsShouldShow();

        this._patchMinWorkspaces();

        this._dragBeginId = Main.overview.connect(
            'window-drag-begin', (_overview, metaWindow) => {
                this._onDragBegin(metaWindow);
            });
        this._dragEndId = Main.overview.connect(
            'window-drag-end', () => {
                logTime('SIGNAL window-drag-end from overview');
                this._onDragEnd(false);
            });
        this._dragCancelledId = Main.overview.connect(
            'window-drag-cancelled', () => {
                logTime('SIGNAL window-drag-cancelled from overview');
                this._onDragEnd(true);
            });
        // The zoom-in after a drag can outlive the overview: clicking a window
        // preview while it runs activates it (workspace.js:1394-1398) and
        // that hides the overview from under us. The leave animation reads the
        // workspace geometry, and in FitMode.ALL that geometry is the shrunken
        // one.
        this._overviewHidingId = Main.overview.connect('hiding', () => {
            logTime('overview hiding', {
                engaged: this._spatialEngaged,
                fileDrag: this._fileDragActive,
                fromDesktop: this._floatFromDesktop,
            });
            // Entered from the desktop, the overview's state carries the zoom
            // back down with it; 'hidden' hands the workspaces back.
            if (this._spatialEngaged && !this._floatFromDesktop)
                this._leaveFitAll({animate: false});
            if (this._fileDragActive)
                this._endFileFitAll();
        });

        Main.xdndHandler.connectObject(
            'drag-begin', () => this._onFileDragBegin(),
            'drag-end', () => this._onFileDragEnd(),
            this);
        this._overviewShowingId = Main.overview.connect('showing', () => {
            if (this._fileDragActive)
                this._queueFileEngage();
        });
        this._overviewHiddenId = Main.overview.connect('hidden', () => {
            if (this._spatialEngaged)
                this._leaveFitAll({animate: false});
        });
        this._overviewShownId = Main.overview.connect('shown', () => {
            if (this._fileDragActive)
                this._engageFileFitAll();
        });
    }

    // FIXME downstream: ControlsManager._update writes the fit mode on
    // every step of the overview's state, from its own map of states
    // (overviewControls.js:588-597), and both ends of entering the overview
    // map to FitMode.SINGLE (overviewControls.js:494-498). So nothing can ease
    // the fit mode while the overview animates; each frame puts it back.
    //
    // For a fit-all entered from the desktop, take the overview's progress
    // as the fit mode instead: the row arrives and leaves with the overview,
    // at its duration and on its curve, whichever way it is going.
    //
    // Ideal upstream fix: let the workspaces view ask for FitMode.ALL as the
    // window picker's fit mode.
    _patchControlsFitMode() {
        const controls = this._getControls();
        if (!controls || this._controlsUpdateOrig)
            return;
        const orig = controls._update;
        this._controlsUpdateOrig = orig;
        const self = this;
        controls._update = function () {
            orig.call(this);
            if (!self._floatFromDesktop || !self._spatialLayoutActive())
                return;
            this._workspacesDisplay.fitModeAdjustment.value = Math.clamp(
                this._stateAdjustment.value - ControlsState.HIDDEN, 0, 1);
        };
    }

    _restoreControlsFitMode() {
        const controls = this._getControls();
        if (controls && this._controlsUpdateOrig)
            controls._update = this._controlsUpdateOrig;
        this._controlsUpdateOrig = null;
    }

    // FIXME downstream: a file dragged from an application reaches the
    // overview through the Activities button (panel.js:248-255) and, once
    // there, can only travel by hovering: a window activates after
    // DND_WINDOW_SWITCH_TIMEOUT (overview.js:294-323) and a workspace
    // thumbnail activates its workspace (workspaceThumbnail.js:518-521). The
    // drop itself belongs to the application, so XdndHandler never calls
    // acceptDrop (xdndHandler.js:89-126). HotCorner also answers
    // handleDragOver for it (layout.js:1239-1245), but nothing adds the
    // corner to the stage or gives it a _delegate, so the picks never reach
    // it.
    //
    // This extension hides the thumbnails, so a file in the overview had
    // nowhere to go but the windows of the current workspace. Fit-all puts
    // every workspace on screen instead, for as long as a file drag is in
    // the overview - the overview being where a file goes only to leave the
    // workspace it came from, so a drag between two windows of one workspace
    // never sees it.
    //
    // Ideal upstream fix: let the main WorkspacesView take the thumbnails'
    // place during a file drag.
    _onFileDragBegin() {
        this._fileDragActive = true;
        this._fileDragMonitor = {
            dragMotion: dragEvent => {
                if (dragEvent.source === Main.xdndHandler)
                    this._maybeScrollRow(dragEvent.x, dragEvent.y);
                return DND.DragMotionResult.CONTINUE;
            },
        };
        DND.addDragMonitor(this._fileDragMonitor);
        if (Main.overview.visible && !Main.overview.animationInProgress)
            this._engageFileFitAll();
    }

    _onFileDragEnd() {
        // overview.js connects first (overview.js:179-180), so a drag that
        // ends in the overview has already sent it back to where it started
        // and hidden it, and 'hiding' has run _endFileFitAll.
        this._endFileFitAll();
        this._fileDragActive = false;
        if (this._fileDragMonitor) {
            DND.removeDragMonitor(this._fileDragMonitor);
            this._fileDragMonitor = null;
        }
    }

    // 'showing' comes after prepareToEnterOverview has built the workspaces
    // and before anything has laid them out (overview.js:517-519), so the
    // engage, whose pin reads the slots the layout last solved, waits for
    // the first allocation of the workspace being shown. From there the zoom
    // runs alongside the overview's own animation.
    _queueFileEngage() {
        this._cancelFileEngage();
        const index = global.workspace_manager.get_active_workspace_index();
        const container = this._getFitAllWorkspaces()
            .find(w => w?.metaWorkspace?.index() === index)?._container;
        if (!container)
            return;
        const id = container.connect('notify::allocation', () => {
            // Notified once before anything is laid out as well, with no
            // slots solved yet for the pin to read.
            if (!container.layout_manager?._windowSlotsBox)
                return;
            this._cancelFileEngage();
            this._engageFileFitAll();
        });
        this._fileEngageWatch = {container, id};
    }

    _cancelFileEngage() {
        const watch = this._fileEngageWatch;
        this._fileEngageWatch = null;
        watch?.container.disconnect(watch.id);
    }

    // Entered from the desktop rather than from the spread, so the windows
    // stay where they are on the desktop the whole way in: see
    // _floatFromDesktop in _floatWindowSlots.
    _engageFileFitAll() {
        this._cancelFileEngage();
        if (this._spatialEngaged || this._isInAppGrid())
            return;
        logTime('file drag in the overview: fit-all', {
            animating: Main.overview.animationInProgress,
        });
        this._floatFromDesktop = true;
        this._engageSpatialLayout();
    }

    _endFileFitAll() {
        this._cancelFileEngage();
        this._resetFileHover();
        this._resetRowBump();
        this._disconnectFitModeNotify();
        // A zoom-in already under way, or one the overview's own leave
        // animation is carrying, is not ours to start again.
        const leaving = this._getWsDisplay()?._fitModeAdjustment
            ?.get_transition('value');
        const carried = this._floatFromDesktop && Main.overview.animationInProgress;
        if (this._spatialLayoutActive() && !leaving && !carried)
            this._leaveFitAll();
        if (this._zoomOutView?.visible)
            this._zoomOutView.hide();
    }

    _resetFileHover() {
        if (this._fileHoverTimeoutId) {
            GLib.source_remove(this._fileHoverTimeoutId);
            this._fileHoverTimeoutId = 0;
        }
        this._fileHoverKey = null;
    }

    // Overview._onDragMotion's rule (overview.js:294-323), held for the
    // workspace too: resting DND_WINDOW_SWITCH_TIMEOUT on a window activates
    // it, and on the rest of a workspace activates the workspace, and either
    // leaves the overview so the file can be dropped there. Upstream's own
    // timer never sees a window here: the pick lands on ZoomOutView, which
    // is reactive and sits over the workspaces.
    _fileDragOver(x, y) {
        if (!this._spatialLayoutActive()) {
            this._resetFileHover();
            return DND.DragMotionResult.CONTINUE;
        }

        const wsIndex = this._getWorkspaceIndexAt(x, y, {spare: false});
        if (wsIndex < 0) {
            this._resetFileHover();
            return DND.DragMotionResult.CONTINUE;
        }

        const [vx, vy] = this._zoomOutView.get_transformed_position();
        const metaWindow = this._windowAt(wsIndex, vx + x, vy + y);
        const key = metaWindow ?? `ws${wsIndex}`;
        if (key === this._fileHoverKey)
            return DND.DragMotionResult.COPY_DROP;

        this._resetFileHover();
        this._fileHoverKey = key;
        const time = global.get_current_time();
        this._fileHoverTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, DND_WINDOW_SWITCH_TIMEOUT, () => {
                this._fileHoverTimeoutId = 0;
                this._fileHoverKey = null;
                if (metaWindow) {
                    logTime('file rested on a window', {wsIndex});
                    Main.activateWindow(metaWindow, time);
                } else {
                    logTime('file rested on a workspace', {wsIndex});
                    global.workspace_manager.get_workspace_by_index(wsIndex)
                        ?.activate(time);
                }
                Main.overview.hide();
                return GLib.SOURCE_REMOVE;
            });
        return DND.DragMotionResult.COPY_DROP;
    }

    // The topmost window preview of workspace wsIndex under the stage point,
    // by the window it draws rather than the preview's chrome.
    _windowAt(wsIndex, stageX, stageY) {
        const ws = this._getFitAllWorkspaces()
            .find(w => w?.metaWorkspace?.index() === wsIndex);
        const previews = ws?._container?.get_children() ?? [];
        for (let i = previews.length - 1; i >= 0; i--) {
            const preview = previews[i];
            const target = preview.windowContainer ?? preview;
            if (!preview.metaWindow || !target.visible)
                continue;
            const [px, py] = target.get_transformed_position();
            const [pw, ph] = target.get_transformed_size();
            if (stageX >= px && stageX <= px + pw &&
                stageY >= py && stageY <= py + ph)
                return preview.metaWindow;
        }
        return null;
    }

    // FIXME downstream: Upstream _getFirstFitAllWorkspaceBox divides available
    // width by nWorkspaces, so each workspace tries to fill the full monitor
    // width and spacing*(n+1) eats proportional space as n grows. We replace
    // it with a porthole-proportional scale (like ThumbnailsBox) with a
    // MIN_WS_SCALE floor, so spacing stays bounded. Ideal upstream fix: add
    // a min-scale property to WorkspacesView or share the ThumbnailsBox
    // scaling model.
    //
    // Past the floor the row runs off the monitor instead of shrinking
    // further, and _rowScroll says which part of it is on screen.
    //
    // Both _getSpacing AND _getFirstFitAllWorkspaceBox are patched: the former
    // controls the per-step advance in vfunc_allocate's loop, the latter
    // controls the initial box origin + size. They must agree on spacing.
    //
    // Horizontal rows only: a vertical one (workspacesView.js:337) is left to
    // upstream, and _engageSpatialLayout does not engage for it.
    _patchFitAllLayout() {
        if (this._fitAllPatched)
            return;
        const proto = WorkspacesView.prototype;
        this._origGetFirstFitAllWorkspaceBox = proto._getFirstFitAllWorkspaceBox;
        this._origGetSpacing = proto._getSpacing;
        const origGetSpacing = this._origGetSpacing;
        const self = this;

        // FIXME downstream: with workspaces-only-on-primary off, every
        // secondary monitor gets a WorkspacesView of its own on the same
        // fit-mode adjustment (workspacesView.js:742-754), so it goes to
        // FitMode.ALL with the primary. The row - its scroll, its gaps, its
        // drop targets - is the primary's alone: the views on other monitors
        // keep upstream's fit-all layout. Laid out through this patch they
        // overwrote the primary's scroll state with their own, which stopped
        // the primary row scrolling, and drew their workspaces overlapping.
        //
        // Ideal upstream fix: one row model the views on every monitor read.
        const isRowView = view =>
            view._monitorIndex === Main.layoutManager.primaryIndex;

        proto._getSpacing = function (box, fitMode, vertical) {
            if (fitMode !== FitMode.ALL || vertical ||
                !self._spatialLayoutActive() || !isRowView(this))
                return origGetSpacing.call(this, box, fitMode, vertical);

            const [width] = box.get_size();
            const workarea = Main.layoutManager.getWorkAreaForMonitor(
                this._monitorIndex);
            const {adjSpacing} = computeFitAll(width,
                global.workspaceManager.nWorkspaces,
                workarea?.width ?? width,
                origGetSpacing.call(this, box, fitMode, vertical),
                self._wsInset);
            return adjSpacing;
        };

        proto._getFirstFitAllWorkspaceBox = function (box, spacing, vertical) {
            if (vertical || !self._spatialLayoutActive() || !isRowView(this)) {
                return self._origGetFirstFitAllWorkspaceBox.call(
                    this, box, spacing, vertical);
            }

            const {nWorkspaces} = global.workspaceManager;
            const [width, height] = box.get_size();
            const [workspace] = this._workspaces;
            const workarea = Main.layoutManager.getWorkAreaForMonitor(
                this._monitorIndex);
            const portholeW = workarea?.width ?? width;

            const {wsSize: wsW, adjSpacing, margin, extent} =
                computeFitAll(width, nWorkspaces, portholeW, spacing,
                    self._wsInset);
            let x1 = margin;
            let rowW = wsW;
            const [, wsH] = workspace.get_preferred_height(wsW);
            if (wsH > height) {
                const [, realW] = workspace.get_preferred_width(height);
                rowW = realW;
                x1 = Math.max(
                    (width - (realW * nWorkspaces +
                        adjSpacing * (nWorkspaces - 1))) / 2, 0);
            }

            const overflow = Math.max(extent + rowEndReserve(self._wsInset) - width, 0);
            self._rowOverflow = overflow;
            self._rowStep = rowW + adjSpacing;
            self._rowWsW = rowW;
            self._rowN = nWorkspaces;
            self._rowWidth = width;
            if (overflow > 0) {
                // The first allocation of an engage centres the current
                // workspace; vfunc_allocate lays the row out reversed under
                // RTL (workspacesView.js:353-356).
                if (self._rowScroll === null) {
                    const active =
                        global.workspaceManager.get_active_workspace_index();
                    const slot = this.text_direction === Clutter.TextDirection.RTL
                        ? nWorkspaces - 1 - active
                        : active;
                    const centred = slot * self._rowStep + wsW / 2 +
                        rowEndReserve(self._wsInset) / 2 - width / 2;
                    // Centred, then brought to where a scroll to the left
                    // would land: the workspace cut by the left edge comes
                    // fully on screen and the one before it peeks in.
                    self._rowScroll = Math.clamp(
                        self._alignedRowScroll(centred, -1), 0, overflow);
                }
                self._rowScroll = Math.clamp(self._rowScroll, 0, overflow);
                x1 = rowEndReserve(self._wsInset) / 2 - self._rowScroll;
            }

            const fitAllBox = new Clutter.ActorBox();
            fitAllBox.set_origin(x1, box.get_origin()[1]);
            fitAllBox.set_size(wsW, height);

            logTime('fitAllLayout', JSON.stringify({
                n: nWorkspaces,
                scale: (wsW / portholeW).toFixed(3),
                wsW, gap: Math.round(adjSpacing),
                x1: Math.round(x1), portholeW,
                overflow: Math.round(overflow),
            }));

            return fitAllBox;
        };

        // FIXME downstream: LayoutStrategy gets the theme's spacing plus the
        // window chrome oversize in screen pixels (workspace.js:478-495) and
        // computeWindowSlots lays them out inside whatever box it is handed
        // (workspace.js:329,382). workspace.js:70 already admits the spacing
        // "is not scaled, it's constant", so a workspace re-solved at a third
        // of its size still holds the full ~30px between previews. Ideal
        // upstream fix: scale spacing and oversize by the allocation scale
        // the layout is being asked to fill.
        //
        // This covers the re-solved path only. While the per-instance pin
        // installed by _engageSpatialLayout holds, fit-all is the
        // FitMode.SINGLE answer scaled by slotsScale, so its gaps already
        // shrink with the workspace; the pin drops itself when a window comes
        // or goes and hands the box back to upstream, which is where the
        // constant spacing shows up.
        //
        // Only the slot pass is scaled. _createBestLayout picks the rows and
        // columns against the whole workarea and caches them until a window
        // comes or goes, so scaling there would let fit-all settle on a
        // different grid than the overview's and reshuffle the previews on
        // every zoom.
        this._origGetWindowSlots = WorkspaceLayout.prototype._getWindowSlots;
        const origGetWindowSlots = this._origGetWindowSlots;
        WorkspaceLayout.prototype._getWindowSlots = function (containerBox) {
            if (!self._spatialEngaged || !this._layoutStrategy ||
                !this._workarea)
                return origGetWindowSlots.call(this, containerBox);

            // A foreign strategy places by proportion, not by row and column,
            // so it has no spacing of ours to scale - only a box to be kept
            // inside. This is also the path of every workspace the engage
            // could not pin, having no slots solved yet (_engageSpatialLayout).
            if (self._strategyOwnsGeometry(this)) {
                return self._fitSlotsToBackground(this,
                    origGetWindowSlots.call(this, containerBox), containerBox);
            }

            const strategy = this._layoutStrategy;
            const scale = Math.min(
                containerBox.get_width() / this._workarea.width, 1);
            const rowSpacing = strategy._rowSpacing;
            const colSpacing = strategy._columnSpacing;
            strategy._rowSpacing = rowSpacing * scale;
            strategy._columnSpacing = colSpacing * scale;
            try {
                return origGetWindowSlots.call(this, containerBox);
            } finally {
                strategy._rowSpacing = rowSpacing;
                strategy._columnSpacing = colSpacing;
            }
        };

        // Both of these answer for a preview that may be born, or re-asked,
        // long after the zoom settled - a window opened while fit-all is up
        // builds its WindowPreview then, and its constructor calls
        // _updateIconScale on the spot (windowPreview.js:242). Pushing the
        // floating chrome from the zoom's own frames reaches neither.
        this._origUpdateIconScale = WindowPreview.prototype._updateIconScale;
        const origUpdateIconScale = this._origUpdateIconScale;
        WindowPreview.prototype._updateIconScale = function () {
            origUpdateIconScale.call(this);
            const fitMode = self._floatingFitMode();
            if (fitMode === FitMode.SINGLE)
                return;
            // Upstream's answer for the overview state, faded by the zoom:
            // it re-runs from here on the next call, so this cannot compound.
            const scale = this._icon.scale_x * (1 - fitMode);
            this._icon.set({scale_x: scale, scale_y: scale});
        };

        // FIXME downstream: the only geometry signal WorkspaceLayout takes is
        // the MetaWindow's size-changed (workspace.js:802). A window that only
        // moves never reaches _needsLayout, and nothing else re-reads where it
        // is - right for the spread, which places windows by its own strategy
        // and ignores where they really are, and wrong for a layout that draws
        // them where they really are.
        //
        // WindowPreview already emits what is needed: its size-changed fires
        // on every bounding-box change, move included (windowPreview.js:
        // 101-113). Nothing in workspace.js listens to it.
        //
        // Ideal upstream fix: let WorkspaceLayout follow the preview's
        // size-changed, so the floating layout is as live as the spread.
        this._origAddWindow = WorkspaceLayout.prototype.addWindow;
        const origAddWindow = this._origAddWindow;
        WorkspaceLayout.prototype.addWindow = function (window, metaWindow) {
            origAddWindow.call(this, window, metaWindow);
            if (self._spatialLayoutActive())
                self._trackFloatingGeometry(this, window);
        };

        this._origSyncOverlay = WorkspaceLayout.prototype._syncOverlay;
        const origSyncOverlay = this._origSyncOverlay;
        // FIXME downstream: overlayEnabled is not a plain flag. Its setter
        // calls showOverlay() on the spot whenever the pointer is on the
        // preview or it holds the key focus (windowPreview.js:520-523), so
        // letting the original answer first and correcting it afterwards puts
        // the caption and the close button on screen once per pass - and the
        // _updateWorkspacesState hook runs a pass on every frame of the zoom.
        //
        // Ideal upstream fix: let a WorkspaceLayout in FitMode.ALL say that
        // its previews take no overlay, instead of deriving it from the state
        // adjustment alone.
        WorkspaceLayout.prototype._syncOverlay = function (preview) {
            if (self._floatingFitMode() > FitMode.SINGLE)
                preview.overlayEnabled = false;
            else
                origSyncOverlay.call(this, preview);
        };

        // FIXME downstream: _doRemoveWindow freezes the layout and thaws it
        // only once the pointer has held still for 750ms away from the
        // workspace (workspace.js:1148-1184), because in the spread every
        // window left behind moves to close the gap and upstream will not do
        // that under the pointer. While the layout is frozen vfunc_allocate
        // skips the slot pass entirely (workspace.js:670), so nothing here
        // re-reads where the windows are.
        //
        // Dragging a window to another workspace is the ordinary way to use
        // fit-all, and it is exactly the gesture that leaves the pointer on
        // the workspace it just emptied - the freeze can outlast the whole
        // interaction. There is nothing for it to protect either: the
        // floating layout draws every window where it really is, so a window
        // leaving moves none of the others.
        //
        // Ideal upstream fix: freeze against the reshuffle, not against the
        // removal - a layout that does not reflow has nothing to defer.
        this._origDoRemoveWindow = Workspace.prototype._doRemoveWindow;
        const origDoRemoveWindow = this._origDoRemoveWindow;
        Workspace.prototype._doRemoveWindow = function (metaWin) {
            origDoRemoveWindow.call(this, metaWin);
            if (!self._spatialLayoutActive())
                return;

            if (this._layoutFrozenId > 0) {
                GLib.source_remove(this._layoutFrozenId);
                this._layoutFrozenId = 0;
            }
            // The setter calls layout_changed on the way down
            // (workspace.js:937), which is what re-reads the row.
            this._container.layout_manager.layout_frozen = false;
        };

        this._fitAllPatched = true;
    }

    _restoreFitAllLayout() {
        if (!this._fitAllPatched)
            return;
        const proto = WorkspacesView.prototype;
        if (this._origGetFirstFitAllWorkspaceBox)
            proto._getFirstFitAllWorkspaceBox = this._origGetFirstFitAllWorkspaceBox;
        if (this._origGetSpacing)
            proto._getSpacing = this._origGetSpacing;
        if (this._origGetWindowSlots)
            WorkspaceLayout.prototype._getWindowSlots = this._origGetWindowSlots;
        if (this._origUpdateIconScale)
            WindowPreview.prototype._updateIconScale = this._origUpdateIconScale;
        if (this._origSyncOverlay)
            WorkspaceLayout.prototype._syncOverlay = this._origSyncOverlay;
        if (this._origAddWindow)
            WorkspaceLayout.prototype.addWindow = this._origAddWindow;
        if (this._origDoRemoveWindow)
            Workspace.prototype._doRemoveWindow = this._origDoRemoveWindow;
        this._origGetFirstFitAllWorkspaceBox = null;
        this._origGetSpacing = null;
        this._origGetWindowSlots = null;
        this._origAddWindow = null;
        this._origUpdateIconScale = null;
        this._origSyncOverlay = null;
        this._origDoRemoveWindow = null;
        this._fitAllPatched = false;
    }

    disable() {
        this._restoreMinWorkspaces();

        if (this._dragActive)
            this._onDragEnd();

        if (this._dragMonitor) {
            DND.removeDragMonitor(this._dragMonitor);
            this._dragMonitor = null;
        }
        this._draggedMetaWindow = null;

        this._restoreThumbnailsShouldShow();

        if (this._dragBeginId) {
            Main.overview.disconnect(this._dragBeginId);
            this._dragBeginId = null;
        }
        if (this._dragEndId) {
            Main.overview.disconnect(this._dragEndId);
            this._dragEndId = null;
        }
        if (this._dragCancelledId) {
            Main.overview.disconnect(this._dragCancelledId);
            this._dragCancelledId = null;
        }
        if (this._overviewHidingId) {
            Main.overview.disconnect(this._overviewHidingId);
            this._overviewHidingId = null;
        }
        if (this._overviewShownId) {
            Main.overview.disconnect(this._overviewShownId);
            this._overviewShownId = 0;
        }
        if (this._overviewShowingId) {
            Main.overview.disconnect(this._overviewShowingId);
            this._overviewShowingId = 0;
        }
        if (this._overviewHiddenId) {
            Main.overview.disconnect(this._overviewHiddenId);
            this._overviewHiddenId = 0;
        }
        this._restoreControlsFitMode();
        this._cancelFileEngage();
        Main.xdndHandler.disconnectObject(this);
        this._resetFileHover();
        if (this._fileDragMonitor) {
            DND.removeDragMonitor(this._fileDragMonitor);
            this._fileDragMonitor = null;
        }
        this._fileDragActive = false;

        // The adjustment is the shell's own. Disabling while in fit-all
        // would leave it there with nothing left to ease it back.
        const fitAdj = this._getWsDisplay()?._fitModeAdjustment;
        if (this._spatialEngaged && fitAdj) {
            fitAdj.remove_transition('value');
            fitAdj.value = FitMode.SINGLE;
        }

        this._disconnectFitModeNotify();
        this._removeRestoreIdle();
        this._removeEngageTimeout();
        this._removeRowGapTimeout();
        this._resetRowBump();
        this._rowScrollAdj?.remove_transition('value');
        this._rowScrollAdj = null;
        this._stopSnapBackRetarget();
        this._spatialEngaged = false;
        this._restoreWorkspacesState();
        this._restorePreviewActivate();
        this._restoreFitAllLayout();
        this._restorePanelLayout();
        this._restoreActivitiesChecked();
        this._restoreWorkspaceDotWidth();
        this._restoreWorkspaceDots();
        this._unwatchWindowMoves();
        this._restoreHotCorner();
        this._dragActive = false;

        if (this._zoomOutView) {
            this._zoomOutView.destroy();
            this._zoomOutView = null;
        }
    }

    _onDragBegin(metaWindow) {
        logTime('_onDragBegin ENTER (zoom-out held back)');
        this._dragActive = true;
        this._draggedMetaWindow = metaWindow;

        this._dragMotionCount = 0;
        this._activeDraggable = null;
        this._dropInsertIndex = -1;
        this._dropWorkspaceIndex = -1;

        this._dragMonitor = {
            dragMotion: (dragEvent) => {
                this._draggedMetaWindow = dragEvent.source?.metaWindow || this._draggedMetaWindow;
                if (!this._activeDraggable && dragEvent.source?._draggable)
                    this._patchActiveDraggable(dragEvent.source._draggable);
                // As ThumbnailsBox._onDragMotion (workspaceThumbnail.js:759-763):
                // handleDragOver stops being asked once the pointer is off
                // the view, on another monitor for one.
                if (!this._zoomOutView?.contains(dragEvent.targetActor))
                    this._clearDragPlaceholder();
                this._maybeScrollRow(dragEvent.x, dragEvent.y);
                this._dragMotionCount++;
                if (this._dragMotionCount % 10 === 1)
                    logTime('dragMotion', {
                        n: this._dragMotionCount,
                        x: dragEvent.x, y: dragEvent.y,
                    });
                return DND.DragMotionResult.CONTINUE;
            },
            // No dragDrop: skip monitor's drop callback entirely, let
            // dnd.js's _dragActorDropped walk its target chain. Our ZoomOutView
            // has acceptDrop which will handle the workspace change.
            dragDrop: undefined,
        };
        DND.addDragMonitor(this._dragMonitor);

        // Deferring the monitor along with it would lose the capture: the
        // draggable and its restore location are read on the first motion
        // event. Until _engageSpatialLayout runs the ZoomOutView stays hidden,
        // so a drag released within the delay never reaches our acceptDrop and
        // the drop falls through to upstream.
        this._removeEngageTimeout();
        this._engageTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, ZOOM_OUT_HOLD_DELAY, () => {
                this._engageTimeoutId = 0;
                this._engageSpatialLayout();
                return GLib.SOURCE_REMOVE;
            });
    }

    // Read on the first motion of an overview drag; a drag handed over from a
    // window move is patched as it starts, see _startPreviewDragUnderPointer.
    _patchActiveDraggable(draggable) {
        this._activeDraggable = draggable;
        const self = this;

        // FIXME downstream: _getRestoreLocation returns
        // parentX + parentScale * _dragOrigX (dnd.js:465-470), but
        // _dragOrigX is the clone's allocation inside that parent as
        // it stood at gesture recognition (dnd.js:202) - a
        // FitMode.SINGLE container coordinate - and parentScale is
        // the actor's scale transform, which does not move when the
        // container's allocation does. So nothing in that sum
        // converts the 962px-wide container the drag began in into
        // the 423px-wide one it ends in; WorkspaceLayout does the
        // miniaturising through slotsScale (workspace.js:683), where
        // dnd cannot see it. The snap-back therefore aims at the
        // fit-single slot and _onAnimationComplete reparents the
        // clone onto the fit-all one (dnd.js:519-524). Their
        // difference is the jump.
        //
        // Ideal upstream fix: record the restore location as a
        // fraction of the parent rather than in pixels.
        const origParentWidth =
            draggable._dragOrigParent?.get_width() ?? 0;
        this._origGetRestoreLocation = draggable._getRestoreLocation;
        draggable._getRestoreLocation = function () {
            const [x, y, scale] =
                self._origGetRestoreLocation.call(this);
            const parent = this._dragOrigParent;
            if (this._dragActorSource || !parent?.get_stage() ||
                !(origParentWidth > 0))
                return [x, y, scale];

            const s = parent.get_width() / origParentWidth;
            if (s === 1)
                return [x, y, scale];

            // x is parentX + parentScale * _dragOrigX
            // (dnd.js:468), so rescaling about the parent's origin
            // needs no second reading of parentScale.
            const [parentX, parentY] =
                parent.get_transformed_position();
            logTime('restore location rescaled', {s});
            return [
                parentX + (x - parentX) * s,
                parentY + (y - parentY) * s,
                scale * s,
            ];
        };

        // FIXME downstream: the ratio above is only as good as the
        // moment it is read, and _animateDragEnd eases to a single
        // reading taken at the drop (dnd.js:494-505). Upstream can
        // afford that: nothing relayouts a workspace mid-drag. Here
        // every drag end runs the 400ms zoom-in, so the snap-back
        // starts against a container that is still growing and
        // would land on the size it had at the drop.
        //
        // Re-aim it instead, once per allocation of the container
        // it returns to: the tween keeps its progress and only its
        // end moves. notify::allocation and not a frame callback -
        // get_width() on an actor still owing an allocation answers
        // with its preferred width, which for WorkspaceLayout is the
        // whole workarea (workspace.js:607-609). The 250ms tween
        // ends inside the zoom; from there the container lays the
        // preview out itself.
        //
        // Ideal upstream fix: let a drag origin whose geometry is
        // animating have the snap-back follow it, the way a drop
        // target could invalidate a stale hover.
        this._origAnimateDragEnd = draggable._animateDragEnd;
        const origAnimateDragEnd = this._origAnimateDragEnd;
        draggable._animateDragEnd = function (eventTime, params) {
            const parent = this._dragOrigParent;
            const zooming = !!self._getWsDisplay()
                ?._fitModeAdjustment?.get_transition('value');
            // dnd holds its grab until _dragComplete (dnd.js:
            // 543-544), so a second Esc or the button release
            // reaches _cancelDrag again mid-tween (dnd.js:569-570,
            // 450). Its ease removes this one's transitions, which
            // stops them unfinished, and onStopped reparents the
            // clone where it stands (environment.js:193-195,
            // dnd.js:500-502). The tween running already goes to
            // the same place.
            if (self._snapBackRetarget) {
                logTime('snap-back already running');
                return;
            }

            origAnimateDragEnd.call(this, eventTime, params);
            if (!zooming || !parent || !this._dragActor)
                return;

            logTime('snap-back follows the zoom');
            const retarget = () => {
                const actor = this._dragActor;
                if (!actor || !parent.has_allocation())
                    return;
                const [x, y, scale] = this._getRestoreLocation();
                // _restoreDragActor fades in at the location and
                // eases opacity alone (dnd.js:481-491).
                if (!('x' in params)) {
                    actor.set_position(x, y);
                    actor.set_scale(scale, scale);
                    return;
                }
                actor.get_transition('x')?.set_to(x);
                actor.get_transition('y')?.set_to(y);
                actor.get_transition('scale-x')?.set_to(scale);
                actor.get_transition('scale-y')?.set_to(scale);
            };
            self._snapBackRetarget = {
                parent,
                id: parent.connect('notify::allocation', retarget),
            };
        };

        const restoreId = draggable.connect('drag-end', () => {
            // The tween ended, or the clone was destroyed under it
            // and dnd ended the drag without one.
            self._stopSnapBackRetarget();
            self._reattachDetachedSlots();
            draggable._getRestoreLocation =
                self._origGetRestoreLocation;
            self._origGetRestoreLocation = null;
            draggable._animateDragEnd = self._origAnimateDragEnd;
            self._origAnimateDragEnd = null;
            draggable.disconnect(restoreId);
        });
    }

    _engageSpatialLayout() {
        // The hit test, the gap and the scroll are laid along a horizontal
        // row; see _patchFitAllLayout.
        if (global.workspace_manager.layout_rows === -1) {
            logTime('_engageSpatialLayout: vertical layout, not engaging');
            return;
        }
        logTime('_engageSpatialLayout ENTER (zoom-out will start)');
        const self = this;
        this._rowScroll = null;
        this._measureWorkspaceInset();

        const controls = this._getControls();
        if (controls) {
            const ws = controls._workspacesDisplay;
            // The one place the app grid decides anything: whether we engage
            // at all. Everything downstream of here asks _spatialLayoutActive.
            if (ws?._fitModeAdjustment && !self._isInAppGrid()) {
                // Before the flag: stopping a zoom-in still running calls its
                // onStopped (_leaveFitAll), which clears the flag and queues a
                // restore.
                ws._fitModeAdjustment.remove_transition('value');
                this._removeRestoreIdle();
                this._spatialEngaged = true;
                this._blockWorkspaceCollection();

                // FIXME downstream: _updateDragPosition (dnd.js:373-382) is the
                // only thing that ever queues a re-pick, so dnd re-reads the
                // drop target when the pointer moves and at no other time. A
                // workspace that slides under a still cursor is therefore never
                // offered: the cursor keeps its NO_DROP, and _dropWorkspaceIndex
                // still holds the -1 from the last handleDragOver pass, so
                // acceptDrop refuses and dnd cancels the drag. Upstream never
                // sees it because nothing moves a drop target mid-drag; the zoom
                // moves every one of them, so re-pick on each of its frames.
                //
                // Re-testing acceptDrop's own x/y instead would break the
                // invariant handleDragOver documents - hover decides, acceptDrop
                // consumes - and it is the hover that is stale here anyway.
                //
                // Ideal upstream fix: let a drop target invalidate the hover
                // when its geometry changes under the pointer.
                this._fitModeNotifyAdj = ws._fitModeAdjustment;
                this._fitModeNotifyId = this._fitModeNotifyAdj.connect(
                    'notify::value', () => this._revalidateDragHover());

                // Entered from the desktop, the overview's own state carries
                // the zoom (_patchControlsFitMode).
                if (this._floatFromDesktop) {
                    controls._update();
                } else {
                    ws._fitModeAdjustment.ease(FitMode.ALL, {
                        duration: ZOOM_OUT_DURATION,
                        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    });
                }
            }

            // FIXME downstream: _updateWorkspacesState computes
            // workspaceMode = (1 - fitMode) * lerp(...), which is 0 in
            // FitMode.ALL, so WindowPreviews render in desktop mode
            // (overflowing the shrunken Workspace actor). We
            // force stateAdjustment.value = 1 so WindowPreviews rearrange
            // (overview layout) to fit the Workspace rect in FitMode.ALL.
            //
            // The scale two lines below it (workspacesView.js:264) needs the
            // same treatment and does not get it: every workspace further than
            // one step from the scroll position is drawn at
            // WORKSPACE_INACTIVE_SCALE, shrunk about its own centre. That is
            // emphasis for FitMode.SINGLE, where only the neighbours peek in
            // at the edges. In FitMode.ALL the whole row is on screen, so the
            // 6% each panel gives up becomes gap - 3% on its left, 3% on its
            // right, and 6% of a panel between two inactive neighbours, which
            // dwarfs the spacing the layout actually asks for.
            //
            // So the row stays at 1 and the current workspace grows
            // instead, reusing upstream's own scaleProgress
            // so the accent still hands over smoothly as the scroll position
            // moves. What it grows into is reserved in the row's spacing
            // (computeFitAll), and it is drawn above its neighbours.
            //
            // Ideal upstream fix: make the emphasis grow the current workspace
            // rather than shrink the rest, so a row that shows every workspace
            // at once does not have to reserve the difference beside each one.
            for (const view of ws._workspacesViews ?? []) {
                if (!view._workspaces || view._origUpdateWorkspacesState)
                    continue;
                view._origUpdateWorkspacesState = view._updateWorkspacesState;
                const origFn = view._origUpdateWorkspacesState;
                view._updateWorkspacesState = function () {
                    origFn?.call(this);
                    if (!self._spatialLayoutActive())
                        return;

                    const adj = this._scrollAdjustment;
                    // The accent belongs to the row, so it has to arrive and
                    // leave with it. Weighting by fitMode is upstream's own
                    // idiom for the same reason one line up
                    // (workspacesView.js:251).
                    const fitMode = this._fitModeAdjustment.value;
                    let top = null;
                    let topProgress = 0;
                    (this._workspaces ?? []).forEach((w, index) => {
                        w.stateAdjustment.value = 1;
                        self._syncFloatingChrome(w);

                        const progress =
                            1 - Math.clamp(Math.abs(adj.value - index), 0, 1);
                        const accent =
                            1 + (WORKSPACE_ACTIVE_SCALE - 1) * progress;
                        // origFn left upstream's own answer on the actor, so
                        // blending out of it is what makes FitMode.SINGLE agree
                        // with upstream to the pixel - and handing the state
                        // back at the end of a zoom-in changes nothing on screen.
                        const scale = w.scale_x + (accent - w.scale_x) * fitMode;
                        w.set_scale(scale, scale);

                        if (progress > topProgress) {
                            topProgress = progress;
                            top = w;
                        }
                    });
                    // This runs on every frame of the zoom; restacking an
                    // actor that is already on top still rebuilds the child
                    // list and queues a redraw.
                    if (top && this.get_last_child() !== top)
                        this.set_child_above_sibling(top, null);
                };
                view._updateWorkspacesState();
            }

            // FIXME downstream: WorkspaceLayout re-runs the layout for whatever
            // box it is given (workspace.js:677-680), so in FitMode.ALL it
            // solves the window arrangement inside the shrunken Workspace actor
            // instead of showing the FitMode.SINGLE arrangement smaller. The
            // two are not the same picture: computeWindowSlots only ever clamps
            // (its additionalScale is Math.min(1, ...), workspace.js:317/331),
            // and the layout it clamps was already solved against the workarea
            // by _createBestLayout (workspace.js:672), so shrinking the box
            // re-packs the row rather than scaling it.
            //
            // Freeze the FitMode.SINGLE answer instead: pin the box and the
            // slots upstream computed for it, then hand the same slots back for
            // the rest of the drag. slotsScale (=containerW/refW,
            // workspace.js:683) does the miniaturising, so FitMode.ALL is the
            // fit-single workspace scaled down and nothing re-flows at either
            // end of the zoom.
            //
            // Ideal upstream fix: let a WorkspacesView in FitMode.ALL ask for a
            // scaled workspace rather than a re-solved one.
            for (const view of ws._workspacesViews ?? []) {
                for (const w of view._workspaces ?? []) {
                    const container = w._container;
                    const lm = container?.layout_manager;
                    if (lm && lm._origGetWindowSlots === undefined) {
                        // Upstream already caches this pair for the geometry it
                        // last allocated, which is the FitMode.SINGLE one:
                        // _windowSlotsBox is the box it solved for and
                        // _windowSlots the answer (workspace.js:677-680). Pin
                        // them rather than recomputing, so the fit-all slots
                        // are the FitMode.SINGLE ones.
                        if (!lm._windowSlotsBox || !lm._windowSlots ||
                            !(lm._windowSlotsBox.get_width() > 0))
                            continue;
                        lm._origGetWindowSlots = lm._getWindowSlots;
                        lm._spatialRefBox = lm._windowSlotsBox.copy();
                        lm._spatialRefLayout = lm._layout;
                        lm._spatialDetached = [];
                        this._pinSpreadSlots(lm, lm._windowSlots);
                        for (const preview of container.get_children())
                            this._trackFloatingGeometry(lm, preview);

                        lm._getWindowSlots = function (containerBox) {
                            if (!self._spatialLayoutActive() ||
                                !this._spatialRefSlots)
                                return this._origGetWindowSlots.call(this, containerBox);
                            // Nothing to pin or morph towards: the strategy
                            // is already drawing the desktop, and it scales
                            // into whatever box it is handed rather than
                            // re-packing, so the shrunken fit-all box gives
                            // the same picture smaller. Ask it every pass so
                            // a retile lands here.
                            if (self._strategyOwnsGeometry(this)) {
                                return self._dropDetachedSlots(this,
                                    this._origGetWindowSlots.call(
                                        this, containerBox));
                            }
                            // The pin describes one layout, and a window
                            // arriving or leaving rebuilds it
                            // (workspace.js:672). Re-pin against the box the
                            // engage froze, not against the one being asked
                            // for: mid-zoom that box is a fraction of a
                            // workspace, and _adjustSpacingAndPadding reads
                            // the container's live transform to clamp it
                            // (workspace.js:497-510). A copy, because that
                            // clamp writes to the box it is handed.
                            //
                            // What the re-solve feeds is the spread end of the
                            // morph, which fitMode weighs at zero once the
                            // zoom has settled - where windows come and go.
                            if (this._layout !== this._spatialRefLayout) {
                                this._spatialRefLayout = this._layout;
                                this._spatialDetached = [];
                                self._pinSpreadSlots(this,
                                    this._origGetWindowSlots.call(
                                        this, this._spatialRefBox.copy()));
                                // The re-solve names every registered window,
                                // the dragged one included - dnd only
                                // reparents the actor, removeWindow is what
                                // unregisters it (workspace.js:841-871).
                                // Hand its slot back out before the allocate
                                // this answer feeds can reach it in
                                // Main.uiGroup.
                                self._detachDraggedSlots(this,
                                    this._container);
                                logTime('_getWindowSlots: re-pinned', {
                                    n: this._spatialRefSlots.length,
                                    fit: self._floatingFitMode().toFixed(2),
                                });
                            }
                            this._windowSlotsBox = this._spatialRefBox;
                            self._floatWindowSlots(this);
                            return this._spatialRefSlots;
                        };
                    }

                    // Every engage, not only the one that installs the pin: a
                    // pin already in place would keep the clone's slot.
                    if (lm?._spatialRefSlots)
                        this._detachDraggedSlots(lm, container);
                }
            }
        }

        if (this._zoomOutView)
            this._zoomOutView.show();
    }

    _handleDrop(source, x, y) {
        const metaWindow = source?.metaWindow ?? this._draggedMetaWindow;
        logTime('_handleDrop', {
            hasSource: !!source,
            hasMetaWindow: !!metaWindow,
            x, y,
            fromDraggedMW: source?.metaWindow == null,
            sourceKeys: source ? Object.keys(source).filter(k => k !== '_delegate') : [],
        });
        if (!metaWindow) {
            logTime('_handleDrop: NO metaWindow -> skip');
            this._clearDragPlaceholder();
            return false;
        }

        // FIXME downstream: create-new-workspace-via-drop replica of
        // ThumbnailsBox.acceptDrop (workspaceThumbnail.js:883-926).
        // Upstream WorkspacesView has no drop-to-create path.
        //
        // Consumes what handleDragOver decided, like upstream acceptDrop; x/y
        // are logged but never re-tested. See the note there.
        const {_dropInsertIndex: insertIndex, _dropWorkspaceIndex: wsIndex} = this;
        this._clearDragPlaceholder();

        if (insertIndex >= 0) {
            logTime('_handleDrop: insert workspace at', insertIndex);
            const follow = this._dropEmptiesActiveWorkspace(metaWindow);
            this._createWorkspaceAt(insertIndex, metaWindow);
            if (follow)
                this._followDroppedWindow(insertIndex);
            return true;
        }

        if (wsIndex < 0) {
            logTime('_handleDrop: outside any workspace -> skip (no anim)');
            return false;
        }
        const targetWs = global.workspace_manager.get_workspace_by_index(wsIndex);
        const currentWs = metaWindow.get_workspace();
        // A workspace spans every monitor, so a window dragged in from
        // another monitor can land on its own workspace and still have
        // somewhere to go: onto the monitor the row is on, as a thumbnail
        // drop moves it onto the thumbnail's (workspaceThumbnail.js:547-548).
        const monIndex = Main.layoutManager.primaryIndex;
        if (currentWs === targetWs && metaWindow.get_monitor() === monIndex) {
            logTime('_handleDrop: same workspace -> skip (no anim)');
            return false;
        }
        logTime('_handleDrop: change_workspace CALLED', {
            from: currentWs?.index?.() ?? -1,
            to: wsIndex,
            title: metaWindow.get_title?.() ?? '?',
        });
        const follow = currentWs !== targetWs &&
            this._dropEmptiesActiveWorkspace(metaWindow);
        Main.moveWindowToMonitorAndWorkspace(metaWindow, monIndex, wsIndex);
        if (follow)
            this._followDroppedWindow(wsIndex);
        // Don't snap fitModeAdjustment here - _onDragEnd (triggered
        // synchronously by the workspace change -> window-drag-end signal)
        // owns the zoom-in ease. Snapping here would remove_transition
        // and set value=FitMode.SINGLE mid-ease, skipping the animation.
        logTime('_handleDrop: change_workspace RETURNED');
        return true;
    }

    // A drop on a workspace thumbnail leaves the overview where it is
    // (workspaceThumbnail.js:883-926), and so does a drop here - except when
    // the window was the last one on the workspace being shown. Staying there
    // would show an empty workspace, which _checkWorkspaces collects once
    // it is no longer the active one (windowManager.js:280-281, 283-289).
    // "Empty" is counted the way _checkWorkspaces counts it
    // (windowManager.js:254-264).
    _dropEmptiesActiveWorkspace(metaWindow) {
        const origin = metaWindow.get_workspace();
        if (!origin || origin !== global.workspace_manager.get_active_workspace())
            return false;

        return !global.get_window_actors().some(actor => {
            const win = actor.get_meta_window();
            return win && win !== metaWindow && !win.is_on_all_workspaces() &&
                win.get_workspace() === origin;
        });
    }

    // The path a click on a workspace thumbnail takes in the overview
    // (workspaceThumbnail.js:505-514, windowManager.js:1883-1889); the view
    // follows through switch-workspace -> _scrollToActive
    // (workspacesView.js:407-420), alongside the zoom-in.
    _followDroppedWindow(index) {
        const ws = global.workspace_manager.get_workspace_by_index(index);
        if (!ws)
            return;
        logTime('_handleDrop: origin emptied, following to', index);
        Main.wm.actionMoveWorkspace(ws);
    }

    // FIXME downstream: replica of ThumbnailsBox.acceptDrop (workspaceThumbnail.js:896-926).
    // Creates a new workspace at `index` and moves the window there.
    _createWorkspaceAt(index, metaWindow) {
        if (!Meta.prefs_get_dynamic_workspaces()) {
            logTime('_createWorkspaceAt: dynamic workspaces disabled');
            return;
        }
        logTime('_createWorkspaceAt CALLED', {
            index,
            title: metaWindow?.get_title?.() ?? '?',
        });

        // Main.wm.insertWorkspace handles: append_new_workspace + slide
        // windows rightward to leave position `index` empty.
        // (windowManager.js:1020-1051)
        Main.wm.insertWorkspace(index);

        const monIdx = Main.layoutManager.primaryIndex;
        Main.moveWindowToMonitorAndWorkspace(
            metaWindow, monIdx, index, true);

        // Keep the workspace alive briefly so startup apps don't
        // immediately destroy it (workspaceThumbnail.js:924-926).
        Main.wm.keepWorkspaceAlive(
            global.workspace_manager.get_workspace_by_index(index), 100);

        logTime('_createWorkspaceAt DONE', {index});
    }

    // Mirrors ThumbnailsBox._clearDragPlaceholder
    // (workspaceThumbnail.js:770-776), early return included.
    _clearDragPlaceholder() {
        if (this._dropInsertIndex === -1)
            return;

        this._dropInsertIndex = -1;
        this._removeRowGapTimeout();
        this._zoomOutView?.setDropPlaceholderRect(null);
        this._setRowGap(-1);
    }

    // FIXME downstream: ThumbnailsBox opens its placeholder on the first
    // hover pass (workspaceThumbnail.js:870-873), so a pointer only passing
    // over a gap opens and closes it on the way. The app grid already holds
    // back the same kind of reflow: an icon dragged over the grid moves the
    // others only once the pointer has rested on one position for
    // DELAYED_MOVE_TIMEOUT, and moving on restarts the wait
    // (appDisplay.js:55, 764-806). Same rule here. As in the app grid, the
    // delay is only what is shown: a drop in the zone inserts either way,
    // because handleDragOver has already recorded it.
    //
    // Ideal upstream fix: the same delay in ThumbnailsBox.handleDragOver.
    _queueRowGap(insertIndex) {
        if (this._rowGapTimeoutId && this._rowGapPending === insertIndex)
            return;

        this._removeRowGapTimeout();
        this._rowGapPending = insertIndex;
        this._rowGapTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, ROW_GAP_DELAY, () => {
                this._rowGapTimeoutId = 0;
                if (this._dropInsertIndex === insertIndex) {
                    logTime('row gap opens', {insertIndex});
                    this._setRowGap(insertIndex);
                    this._zoomOutView?.setDropPlaceholderRect(
                        this._getInsertRect(insertIndex));
                }
                return GLib.SOURCE_REMOVE;
            });
    }

    _removeRowGapTimeout() {
        if (this._rowGapTimeoutId) {
            GLib.source_remove(this._rowGapTimeoutId);
            this._rowGapTimeoutId = 0;
        }
        this._rowGapPending = -1;
    }

    // FIXME downstream: ThumbnailsBox opens room for its placeholder by
    // allocating it into the row, which pushes every later thumbnail along by
    // the placeholder's width plus spacing (workspaceThumbnail.js:1373-1398).
    // WorkspacesView.vfunc_allocate steps every workspace by one uniform
    // spacing (workspacesView.js:373-388) and a vfunc cannot be replaced from
    // an extension, so the row parts by translation instead: the workspaces
    // before the gap move back by half of it and the ones after move on by
    // half. The layout keeps room off the row's ends (rowEndReserve), so
    // either half fits in the margin at its end - without it a row that fills
    // the monitor pushes its end workspaces off screen.
    //
    // The hit test reads the row without this translation and adds the
    // offset it is heading for (_collectWorkspaceRects, _rowGapOffset), so the
    // zones never move with the animation.
    //
    // Ideal upstream fix: let the fit-all loop in vfunc_allocate leave room
    // at a given index, the way ThumbnailsBox consults _dropPlaceholderPos.
    _setRowGap(insertIndex) {
        if (this._rowGapIndex === insertIndex)
            return;
        this._rowGapIndex = insertIndex;

        const forward = this._rowIsRtl() ? -1 : 1;
        const duration = useMotion() ? ROW_GAP_DURATION : 0;
        for (const w of this._getFitAllWorkspaces()) {
            const i = w.metaWorkspace?.index() ?? -1;
            const offset = insertIndex < 0
                ? 0
                : forward * (i >= insertIndex ? 1 : -1) * ROW_GAP_WIDTH / 2;
            w.ease({
                translation_x: offset,
                duration,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }
    }

    _ensureRowScrollAdjustment() {
        if (this._rowScrollAdj || !this._zoomOutView)
            return this._rowScrollAdj;

        this._rowScrollAdj = new St.Adjustment({
            actor: this._zoomOutView,
            lower: 0,
            upper: 1,
        });
        // Same reason as the fitMode re-pick in _engageSpatialLayout: the
        // scroll slides drop targets under a still pointer.
        this._rowScrollAdj.connect('notify::value', adj => {
            if (!this._spatialLayoutActive())
                return;
            this._rowScroll = adj.value;
            for (const view of this._getWsDisplay()?._workspacesViews ?? [])
                view.queue_relayout();
            this._syncRowArrows();
            this._revalidateDragHover();
        });
        return this._rowScrollAdj;
    }

    _scrollRowBy(direction) {
        const adj = this._ensureRowScrollAdjustment();
        if (!adj || !(this._rowOverflow > 0) || this._rowScroll === null)
            return;

        const target = Math.clamp(
            this._alignedRowScroll(this._rowScroll, direction),
            0, this._rowOverflow);
        if (target === this._rowScroll)
            return;

        logTime('row scroll', {from: Math.round(this._rowScroll),
            to: Math.round(target), overflow: Math.round(this._rowOverflow)});
        adj.remove_transition('value');
        adj.upper = this._rowOverflow;
        adj.value = this._rowScroll;
        adj.ease(target, {
            duration: ROW_SCROLL_DURATION,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    _resetRowBump() {
        if (this._rowBumpTimeoutId) {
            GLib.source_remove(this._rowBumpTimeoutId);
            this._rowBumpTimeoutId = 0;
        }
        this._rowBumpDirection = 0;
    }

    // AppDisplay's drag page switch (appDisplay.js:850-899) for the fit-all
    // row, scrolling by a workspace where it turns a page, and repeating
    // while the pointer stays.
    //
    // FIXME downstream: upstream switches on a bump against the grid's edge
    // and turns it off whenever there is more than one monitor, because that
    // push is the one that carries the drag onto the next monitor
    // (appDisplay.js:851-854). Here the trigger is hovering the row's arrows
    // (ZoomOutView._rowArrows), which sit in the peek, away from the edge, so
    // the edge stays free for the next monitor.
    //
    // Ideal upstream fix: the same hover targets in the app grid.
    _maybeScrollRow(x, y) {
        const view = this._zoomOutView;
        if (!view)
            return;
        if (!this._spatialLayoutActive() || !(this._rowOverflow > 0)) {
            this._resetRowBump();
            view.setRowArrows(-1, [false, false]);
            return;
        }
        this._syncRowArrows();
        const direction = view.hoverRowArrow(x, y);
        if (direction === this._rowBumpDirection)
            return;
        this._resetRowBump();
        if (direction)
            this._startRowScroll(direction);
    }

    // An arrow at each end the row can still scroll toward, level with it.
    _syncRowArrows() {
        const view = this._zoomOutView;
        if (!view || this._rowScroll === null)
            return;
        let y = -1;
        const [ws] = this._getFitAllWorkspaces();
        if (ws) {
            const [, wy] = ws.get_transformed_position();
            const [, wh] = ws.get_transformed_size();
            const [ok, , ly] = view.transform_stage_point(0, wy + wh / 2);
            if (ok)
                y = ly;
        }
        view.setRowArrows(y, [
            this._rowScroll > 0.5,
            this._rowScroll < this._rowOverflow - 0.5,
        ]);
    }

    _startRowScroll(direction) {
        this._scrollRowBy(direction);
        this._resetRowBump();
        this._rowBumpTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, ROW_BUMP_REPEAT_TIMEOUT, () => {
                this._scrollRowBy(direction);
                return GLib.SOURCE_CONTINUE;
            });
        this._rowBumpDirection = direction;
    }

    // Where a scroll in `direction` (screen order) lands. Like the app grid,
    // which always keeps PAGE_PREVIEW_RATIO of the neighbouring pages in view
    // (appDisplay.js:48, 221-236), the workspace brought fully on screen
    // leaves the next one peeking in by rowPreviewWidth - unless it is the
    // end of the row, which needs no peek.
    _alignedRowScroll(scroll, direction) {
        const {_rowStep: step, _rowWsW: wsW, _rowN: n, _rowWidth: width} = this;
        const peek = rowPreviewWidth(width);
        const at = s => rowEndReserve(this._wsInset) / 2 + s * step - scroll;
        if (direction > 0) {
            let s = 0;
            while (s < n && at(s) + wsW <= width + 0.5)
                s++;
            if (s >= n)
                return scroll;
            if (s === n - 1)
                return this._rowOverflow;
            return scroll + at(s + 1) - (width - peek);
        }
        let s = n - 1;
        while (s >= 0 && at(s) >= -0.5)
            s--;
        if (s < 0)
            return scroll;
        if (s === 0)
            return 0;
        return scroll + at(s - 1) + wsW - peek;
    }

    _resetRowGap() {
        this._rowGapIndex = -1;
        for (const view of this._getWsDisplay()?._workspacesViews ?? []) {
            for (const w of view._workspaces ?? []) {
                w.remove_transition('translation-x');
                w.translation_x = 0;
            }
        }
    }

    _getFitAllWorkspaces() {
        const display = this._getWsDisplay();
        for (const v of display?._workspacesViews ?? []) {
            if (v?._workspaces?.length > 0)
                return v._workspaces;
        }
        return display?._workspacesView?._workspaces ?? [];
    }

    // Where a drop past the last workspace goes: the first workspace of the
    // trailing empty run, the one _checkWorkspaces keeps as the spare
    // (windowManager.js:283-289). Counted the way it counts
    // (windowManager.js:254-264) except for the window being dragged: counted,
    // a window that is already the last one on the row moves one along and
    // is slid back once collection resumes.
    _firstTrailingEmptyIndex() {
        const {nWorkspaces} = global.workspace_manager;
        let lastOccupied = -1;
        for (const actor of global.get_window_actors()) {
            const win = actor.get_meta_window();
            if (!win || win === this._draggedMetaWindow ||
                win.is_on_all_workspaces())
                continue;
            lastOccupied = Math.max(lastOccupied,
                win.get_workspace()?.index() ?? -1);
        }
        return Math.min(lastOccupied + 1, nWorkspaces - 1);
    }

    // _queueUpdateDragHover coalesces onto a single idle (dnd.js:364-372), so
    // one call per frame of the zoom costs one pick.
    //
    // Both guards are needed. _dragActive is already false while the
    // snap-back runs - dnd emits drag-end from _onAnimationComplete and only
    // reaches _dragComplete afterwards (dnd.js:518-529) - so it is what keeps
    // the zoom-in from re-picking for a drag that is over. _dragActor is what
    // _pickTargetActor dereferences (dnd.js:302) and _dragComplete nulls it
    // (dnd.js:553), so queueing past that point throws on the idle.
    _revalidateDragHover() {
        if (!this._dragActive)
            return;
        const draggable = this._activeDraggable;
        if (draggable?._dragActor)
            draggable._queueUpdateDragHover();
    }

    _disconnectFitModeNotify() {
        if (!this._fitModeNotifyId)
            return;
        this._fitModeNotifyAdj?.disconnect(this._fitModeNotifyId);
        this._fitModeNotifyId = 0;
        this._fitModeNotifyAdj = null;
    }

    _onDragEnd(isCancel = false) {
        // Ahead of the guard, and on every pass: 'window-drag-cancelled' is
        // emitted at the top of _cancelDrag (dnd.js:592), with the clone still
        // in Main.uiGroup, so the hand-back has nothing to find that first
        // time. The pass that does is the 'window-drag-end' behind it, emitted
        // once _onAnimationComplete has made the clone a container child again
        // (dnd.js:518-535) - and by then this ran once already, so it arrives
        // with _dragActive cleared. The monitor's own reattach covers the same
        // moment, but only for a drag that got as far as patching the
        // draggable; this one every drag end reaches.
        this._reattachDetachedSlots();

        if (!this._dragActive) {
            logTime('_onDragEnd: not active (already ended?) -> skip');
            return;
        }
        this._dragActive = false;
        this._resetRowBump();
        // Connected per engage, so it has to go per drag: the adjustment is the
        // shell's own and outlives us, and the next engage would connect a
        // second handler onto it rather than replace this one.
        this._disconnectFitModeNotify();

        const heldBack = this._engageTimeoutId !== 0;
        this._removeEngageTimeout();

        logTime('_onDragEnd START', {
            dragMotionTotal: this._dragMotionCount,
            isCancel,
            heldBack,
        });

        if (this._dragMonitor) {
            DND.removeDragMonitor(this._dragMonitor);
            this._dragMonitor = null;
        }
        this._draggedMetaWindow = null;

        // Same point upstream clears it: _endDrag (workspaceThumbnail.js:755),
        // reached from _onDragEnd and _onDragCancelled.
        this._clearDragPlaceholder();

        const ws = this._getWsDisplay();

        // Fit-all lasts as long as the drag, cancelled ones included. A drag
        // handed over from a window move came from the desktop and goes back
        // there: the overview's leave animation carries the row out
        // (_finishWindowHandoff).
        if (this._handoffDrag && this._spatialLayoutActive()) {
            logTime('_onDragEnd: hand-off drag, the overview carries fit-all out',
                {isCancel});
        } else if (this._spatialLayoutActive()) {
            logTime('_onDragEnd: leaving fit-all', {isCancel});
            this._leaveFitAll();
        } else {
            logTime('_onDragEnd: not engaged, nothing to hold', {isCancel});
            this._spatialEngaged = false;
            this._restoreWorkspacesState();
        }

        if (ws) {
            for (const view of ws._workspacesViews ?? []) {
                for (const w of view._workspaces ?? [])
                    w.reactive = true;
            }
        }

        if (this._zoomOutView?.visible)
            this._zoomOutView.hide();
    }

    // FIXME downstream: in FitMode.ALL the first click on a preview two
    // workspaces over is spent selecting that workspace. _onCloneSelected only
    // activates the window when _shouldLeaveOverview() agrees, and for an
    // inactive workspace at WINDOW_PICKER it does not (workspace.js:1112-1118,
    // 1394-1400), so the window needs a second click. That reading fits
    // FitMode.SINGLE, where the neighbours only peek in from the edges; with
    // every workspace fully on screen the click already has a target.
    // Ideal upstream fix: let _shouldLeaveOverview account for the fit mode.
    //
    // The hook is _activate and not _onCloneSelected: the latter is bound per
    // clone at connect time (workspace.js:1340-1341), so replacing it on a
    // Workspace changes nothing. The click gesture reaches _activate through an
    // arrow (windowPreview.js:133-134), and the prototype also covers previews
    // built after the hold started - a cross-workspace drop rebuilds one.
    _patchPreviewActivate() {
        if (this._origPreviewActivate)
            return;

        const self = this;
        const orig = WindowPreview.prototype._activate;
        this._origPreviewActivate = orig;

        WindowPreview.prototype._activate = function () {
            if (!self._spatialLayoutActive()) {
                orig.call(this);
                return;
            }

            const metaWindow = this.metaWindow;
            const time = global.get_current_time();
            const wsIndex = metaWindow.get_workspace()?.index() ?? -1;
            logTime('click on preview: zoom in, then activate', {wsIndex});
            // The window comes after the zoom-in rather than with it:
            // Main.activateWindow hides the overview (main.js:857), and the
            // leave animation starts from whatever picture it finds.
            self._leaveFitAll({
                duration: ZOOM_IN_ACTIVATE_DURATION,
                scrollTo: wsIndex,
                onDone: () => Main.activateWindow(metaWindow, time),
            });
        };
    }

    _restorePreviewActivate() {
        if (!this._origPreviewActivate)
            return;

        WindowPreview.prototype._activate = this._origPreviewActivate;
        this._origPreviewActivate = null;
    }

    _leaveFitAll({animate = true, onDone = null, scrollTo = -1,
        duration = ZOOM_IN_DURATION} = {}) {
        // The overview is already going. prepareToLeaveOverview freezes each
        // WorkspaceLayout (workspace.js:1300) before 'hiding' is emitted
        // (overview.js:574-575), so the slots are fixed by the time we get here
        // and the pin makes them the FitMode.SINGLE ones. Only the workspace
        // transform is left, and easing it would run alongside the leave
        // animation rather than before it.
        if (!animate) {
            logTime('_leaveFitAll: snapping to FitMode.SINGLE');
            this._spatialEngaged = false;
            const adj = this._getWsDisplay()?._fitModeAdjustment;
            if (adj) {
                adj.remove_transition('value');
                adj.value = FitMode.SINGLE;
            }
            // remove_transition above stops any zoom-in ease, and its onStopped
            // queues a restore. Drop it: this one runs now.
            this._removeRestoreIdle();
            this._restoreWorkspacesState();
            onDone?.();
            return;
        }

        // Not value alone: a drop landing within a frame of _engageSpatialLayout
        // finds the ease to FitMode.ALL queued but not yet advanced, so the
        // value still reads exactly SINGLE while a zoom-out is in flight.
        // Taking the no-op branch there left that ease running with nothing to
        // undo it, stranding the overview in fit-all.
        const fitAdj = this._getWsDisplay()?._fitModeAdjustment;
        const alreadyChanged = fitAdj?.value === FitMode.SINGLE &&
            !fitAdj?.get_transition('value');
        if (alreadyChanged || !fitAdj || !this._spatialLayoutActive()) {
            logTime('_leaveFitAll: no zoom-in', {engaged: this._spatialEngaged});
            this._spatialEngaged = false;
            this._restoreWorkspacesState();
            onDone?.();
            return;
        }

        logTime('_leaveFitAll: starting zoom-in ease to FitMode.SINGLE',
            {duration, scrollTo});
        // The zoom-in resolves onto whichever workspace the scroll position
        // names, so a click two workspaces over has to carry it along.
        // activate_with_focus gets there on its own, but only afterwards -
        // _scrollToActive runs off the switch-workspace signal
        // (workspacesView.js:407-420), which is the slide across that shows up
        // between the zoom-in and the desktop.
        const scrollAdj = this._getWsDisplay()?._scrollAdjustment;
        if (scrollTo >= 0 && scrollAdj && scrollAdj.value !== scrollTo) {
            scrollAdj.remove_transition('value');
            scrollAdj.ease(scrollTo, {
                duration,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }

        fitAdj.remove_transition('value');
        fitAdj.ease(FitMode.SINGLE, {
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onStopped: () => {
                // Not earlier: the ease allocates on every frame, and each
                // allocation asks _spatialLayoutActive.
                this._spatialEngaged = false;
                this._removeRestoreIdle();
                this._restoreIdleId = GLib.idle_add(
                    GLib.PRIORITY_DEFAULT, () => {
                        this._restoreIdleId = 0;
                        this._restoreWorkspacesState();
                        return GLib.SOURCE_REMOVE;
                    });
                onDone?.();
            },
        });
    }

    // FIXME downstream: a preview being dragged keeps its slot - removeWindow
    // (workspace.js:854) says as much, "the window might have been reparented
    // by DND" - so vfunc_allocate keeps calling child.allocate() on an actor
    // that now lives in Main.uiGroup. The slot box is container-local, so it
    // lands somewhere else entirely, and the clone only snaps back under the
    // pointer on the next motion event, when dnd re-asserts its fixed position.
    // Upstream never sees this because nothing relayouts a workspace mid-drag;
    // the zoom does it every frame.
    // Ideal upstream fix: skip slots whose actor the container no longer parents.
    _detachDraggedSlots(lm, container) {
        // The pinned array, not _windowSlots: the two are the same reference
        // after the engage pins them (workspace.js:679), but a re-pin hands
        // _spatialRefSlots a fresh array while _windowSlots still holds the
        // old one until the allocate below returns (workspace.js:677).
        if (!lm._spatialRefSlots)
            return;
        const children = new Set(container.get_children());
        for (let i = lm._spatialRefSlots.length - 1; i >= 0; i--) {
            if (children.has(lm._spatialRefSlots[i][4]))
                continue;
            lm._spatialDetached.push([i, lm._spatialRefSlots[i]]);
            lm._spatialRefSlots.splice(i, 1);
        }
    }

    // The same rule as _detachDraggedSlots, for the path that re-solves. The
    // pin holds one array for the whole drag, so dropping the dragged slot
    // from it once, at the engage, holds; a strategy asked afresh every pass
    // hands the slot back every pass, and the clone flashes at whatever the
    // box means inside Main.uiGroup - the top of the screen - until the next
    // motion event puts it back under the pointer.
    // A foreign strategy lays its windows out over the whole container box
    // it is handed, while the background drawn for the workspace sits inside
    // that box by a margin (_backgroundInset). With mosaicwm's strategy two
    // maximized windows in neighbouring workspaces were seen covering the
    // gap between them. Map the container onto the background, the same
    // mapping _floatWindowSlots uses: the strategy's picture, shrunk into
    // what is drawn.
    _fitSlotsToBackground(lm, slots, containerBox) {
        const w = containerBox.get_width();
        const h = containerBox.get_height();
        if (!(w > 0) || !(h > 0))
            return slots;
        const [ix, iy] = this._backgroundInset(lm, w);
        if (!(ix > 0) && !(iy > 0))
            return slots;
        const sx = (w - 2 * ix) / w;
        const sy = (h - 2 * iy) / h;
        return slots.map(([x, y, sw, sh, child]) =>
            [ix + x * sx, iy + y * sy, sw * sx, sh * sy, child]);
    }

    _dropDetachedSlots(lm, slots) {
        const container = lm._container;
        if (!container)
            return slots;
        const children = new Set(container.get_children());
        return slots.filter(slot => children.has(slot[4]));
    }

    // Gives back the slots dropped at engagement, once the container owns the
    // actor again. dnd reparents in _onAnimationComplete (dnd.js:518-521) and
    // emits drag-end straight after, so the slot is back before the frame that
    // follows the handoff. Entries whose actor never came back - a
    // cross-workspace drop destroys the preview instead - are left for
    // _restoreWorkspacesState to discard.
    _reattachDetachedSlots() {
        for (const view of this._getWsDisplay()?._workspacesViews ?? []) {
            for (const w of view._workspaces ?? []) {
                const container = w._container;
                const lm = container?.layout_manager;
                if (!lm?._spatialDetached?.length)
                    continue;
                // Asked of the container, not of the actor: a cross-workspace
                // drop destroys the preview, and get_parent() on the disposed
                // wrapper is a Gjs-CRITICAL. Set membership never reaches C.
                const children = new Set(container.get_children());
                // Pin dropped: upstream is solving for the live box again and
                // _windowSlots is its array, not ours to splice into. But if
                // the pin went while the preview was still in Main.uiGroup,
                // that array is the pinned one, solved without it, and
                // vfunc_allocate keeps it until _needsLayout
                // (workspace.js:669-680). Ask for the re-solve once the
                // preview is back.
                if (!lm._spatialRefSlots) {
                    const pending = lm._spatialDetached.filter(
                        ([, slot]) => !children.has(slot[4]));
                    if (pending.length === lm._spatialDetached.length)
                        continue;
                    lm._spatialDetached = pending;
                    lm._needsLayout = true;
                    container.queue_relayout();
                    continue;
                }
                let reattached = false;
                lm._spatialDetached = lm._spatialDetached.filter(([i, slot]) => {
                    if (!children.has(slot[4]))
                        return true;
                    lm._spatialRefSlots.splice(
                        Math.min(i, lm._spatialRefSlots.length), 0, slot);
                    reattached = true;
                    return false;
                });
                if (!reattached)
                    continue;
                // The slot came back with the values it was detached with -
                // the spread's. vfunc_allocate only re-resolves _windowSlots
                // when _needsLayout or the container box changed
                // (workspace.js:669-680), so a relayout alone would leave the
                // returned preview out of them - allocated, still on, and
                // drawing nowhere until a scroll changed the box. Mark
                // _needsLayout the way addWindow/removeWindow do
                // (workspace.js:824, 858), then let the relayout deliver it.
                //
                // Morph the slot here first, and hand the chrome back by the
                // same pass the other previews get theirs from - the returning
                // one shows what the drag left behind (windowPreview.js:663-670).
                //
                // Not while the zoom runs: the box changes every frame, which
                // re-reads the slots anyway, and a _needsLayout pass counts as
                // layoutChanged, which eases every preview in the workspace
                // over 200ms from where it stood (workspace.js:671-675,
                // 759-760, 389-399) - the ones that never left lag the zoom.
                this._floatWindowSlots(lm);
                this._syncFloatingChrome(w);
                lm.layout_frozen = false;
                if (!this._getWsDisplay()?._fitModeAdjustment
                    ?.get_transition('value'))
                    lm._needsLayout = true;
                view.queue_relayout();
                container.queue_relayout();
            }
        }
    }

    // FIXME downstream: at stateAdjustment 0 WorkspaceLayout already draws the
    // picture this asks for - every window where it really is, at
    // (boundingBox - workarea) * allocationScale (workspace.js:704-736), which
    // is what the app grid shows. Two things keep FitMode.ALL from simply
    // asking for it. _updateWorkspacesState drives that adjustment from
    // workspaceMode, which is why the hook above pins it at 1; and
    // vfunc_allocate clamps the floating box up to the slot size for as long
    // as currentState <= WINDOW_PICKER (workspace.js:724-730), which holds for
    // this whole zoom - it never leaves the window picker. Under that clamp a
    // window smaller than the slot the spread handed it is drawn at the slot's
    // size, hanging off the shrunken workspace.
    //
    // So the floating layout goes into the slots, where the clamp cannot reach
    // it: upstream's own mapping, into the box the pin froze. fitMode carries
    // the morph, so the zoom starts on the spread and lands on the desktop
    // with upstream drawing every frame in between.
    //
    // Ideal upstream fix: let a WorkspacesView in FitMode.ALL ask for the
    // floating layout, and clamp against the session only when the session is
    // where the transition is going.
    // Keyed by actor, not by index: _detachDraggedSlots splices the pinned
    // array, and _floatWindowSlots writes the morph into the entries it holds.
    _pinSpreadSlots(lm, slots) {
        lm._spatialRefSlots = slots;
        lm._spatialSpreadSlots = new Map(slots.map(
            ([x, y, width, height, child]) => [child, [x, y, width, height]]));
    }

    // FIXME downstream: a window leaving the workspace it was the last one on
    // empties that workspace, and _checkWorkspaces collects an empty workspace
    // as soon as the later after the drop runs (windowManager.js:283-289).
    // Every workspace past it slides down one, so a window dropped on the
    // third workspace is on the second by the time the drop animation ends -
    // the row reindexes under a gesture that is still going.
    //
    // The tracker already knows how to hold still: the workspace switcher
    // popup and the workspace switch animation both hold it through
    // Main.wm.blockWorkspaceUpdates (windowManager.js:1070-1096, 1869-1878;
    // workspaceAnimation.js:425,433). Fit-all is the same kind of moment, only
    // longer - the whole row is on screen and being dragged across.
    // Collection resumes on the way out, which is where upstream would have
    // done it anyway.
    //
    // Ideal upstream fix: block updates for the duration of any overview drag,
    // not only for the switcher popup.
    //
    // Through Main.wm and not the tracker: the tracker's own flag is a plain
    // boolean (windowManager.js:213-219), so taking it directly would let the
    // first of us to unblock release the other's hold. Main.wm counts the
    // holders (windowManager.js:1070-1096).
    _blockWorkspaceCollection() {
        if (this._workspaceCollectionBlocked || !Main.wm?._workspaceTracker)
            return;

        Main.wm.blockWorkspaceUpdates();
        this._workspaceCollectionBlocked = true;
    }

    _unblockWorkspaceCollection() {
        if (!this._workspaceCollectionBlocked)
            return;

        this._workspaceCollectionBlocked = false;
        // The check the block deferred is still queued: _queueCheckWorkspaces
        // returns SOURCE_CONTINUE while paused (windowManager.js:231-233), so
        // it runs itself once this clears.
        Main.wm.unblockWorkspaceUpdates();
    }

    // Owned by the layout manager, so a preview that is destroyed or a
    // workspace that goes away takes the handler with it, and
    // _restoreWorkspacesState can hand back a whole workspace at once.
    //
    // Called from _floatWindowSlots as well as from the engage, because the
    // slot array is the only place that is guaranteed to name the previews
    // being drawn: a workspace rebuilt mid-drag brings previews that were
    // never handed to either the engage or addWindow, and a preview whose
    // geometry nothing re-reads is one that keeps drawing where it used to
    // be.
    _trackFloatingGeometry(lm, preview) {
        if (preview._spatialTrackedBy === lm)
            return;
        preview._spatialTrackedBy = lm;

        const refloat = () => {
            if (!lm._spatialRefSlots)
                return;
            // A strategy that answers from its own model re-reads nothing
            // from here; it announces its own changes (workspace.js:671-680,
            // via mosaicwm/mosaicRenderer.js:48-49) and the slot pass follows.
            if (this._strategyOwnsGeometry(lm))
                return;
            // The window set has not changed, only where one of them is, so
            // the spread reference still stands and only the floating end
            // needs re-reading.
            this._floatWindowSlots(lm);
            lm._container?.queue_relayout();
        };

        // The cache the floating layout reads is filled from this one
        // property (windowPreview.js:94-113), so this is the signal that says
        // "the number you are drawing from just changed". WindowPreview's own
        // size-changed is a filtered relay of it - it drops the notification
        // whenever the box is empty (windowPreview.js:111-112), which is
        // precisely the state a window being dragged passes through.
        preview.windowContainer?.layout_manager?.connectObject(
            'notify::bounding-box', refloat, lm);
        // Mutter's own pair, for the case where the actor's box has not
        // caught up yet: upstream only takes size-changed (workspace.js:802),
        // and a window that is moved without being resized never reaches it.
        preview.metaWindow?.connectObject(
            'position-changed', refloat,
            'size-changed', refloat,
            lm);
    }

    // Read while engaged, an unanswerable question is FitMode.ALL and not
    // FitMode.SINGLE: SINGLE is a real answer here - _floatWindowSlots reads
    // it as "draw the spread" - so falling back to it turns a lookup that
    // came up empty into a workspace that silently reverts, which is what a
    // drop used to do until the next relayout.
    _floatingFitMode() {
        if (!this._spatialLayoutActive())
            return FitMode.SINGLE;

        const adj = this._getWsDisplay()?._fitModeAdjustment;
        if (!adj) {
            logTime('_floatingFitMode: engaged with no adjustment');
            return FitMode.ALL;
        }
        return adj.value;
    }

    // Whether someone other than the shell answers for where a window goes.
    //
    // The shell's own strategy re-packs windows into rows and ignores where
    // they really are (workspace.js:145), so fit-all has to build the desktop
    // picture itself. A strategy installed by another extension already
    // answers in desktop geometry - and answers from its own model rather
    // than from the window, which is the only source that is current here:
    // with the overview up, Mutter drops the moves a tiling extension makes,
    // so it holds them until the overview hides and the real windows stay
    // where they were (mosaicwm/mosaicModel.js:32, mosaicwm/extension.js:533).
    // Floating over that draws a desktop that has not existed for a while.
    //
    // By class name because UnalignedLayoutStrategy is not exported.
    _strategyOwnsGeometry(lm) {
        const name = lm._layoutStrategy?.constructor?.name;
        return !!name && name !== 'UnalignedLayoutStrategy';
    }

    // Which box says where the window is: upstream's own answer for its
    // floating branch, WindowPreview.boundingBox (workspace.js:707-712) - the
    // union of the actors the preview draws, so it covers shadows and
    // attached dialogs, which the frame rect does not.
    //
    // It also covers the case the frame rect gets wrong. A window shrunk by
    // an extension that scales the actor keeps its full-size frame - measured
    // in the nested shell against a tiling extension's own log, a window it
    // had scaled to 256x205 at (586,314) still answered get_frame_rect with
    // 642x515 at (577,158), and that is the frame it will still answer with
    // after the scale is undone. The bounding box follows what is drawn.
    _floatWindowSlots(lm) {
        const workarea = lm._workarea;
        const spread = lm._spatialSpreadSlots;
        if (!workarea?.width || !spread)
            return;

        // A fit-all entered with the overview starts on the desktop, which
        // is the floating picture at full size; there is no spread to leave.
        const weight = this._floatFromDesktop ? 1 : this._floatingFitMode();

        // Into the drawn background, not the whole container: at the
        // window-picker state the hook pins, the background sits inside the
        // Workspace actor by a margin (measured: 20px a side, 12px top and
        // bottom), while the container fills it. Mapped onto the container,
        // a window the size of the workarea would reach that margin past
        // what is drawn.
        const refW = lm._spatialRefBox.get_width();
        const [ix, iy] = this._backgroundInset(lm);
        const scale = (refW - 2 * ix) / workarea.width;

        for (const slot of lm._spatialRefSlots) {
            this._trackFloatingGeometry(lm, slot[4]);

            const from = spread.get(slot[4]);
            const {x, y, width, height} = slot[4].boundingBox ?? {};
            // A window with nothing to show yet has no box to fly to.
            if (!from || !(width > 0))
                continue;

            const to = [
                ix + (x - workarea.x) * scale, iy + (y - workarea.y) * scale,
                width * scale, height * scale,
            ];
            for (let i = 0; i < 4; i++)
                slot[i] = from[i] + (to[i] - from[i]) * weight;
        }
    }

    // The background's margin inside the container, in the pixels of a box
    // boxWidth wide laid over the container.
    _backgroundInset(lm, boxWidth = lm._spatialRefBox.get_width()) {
        const container = lm._container;
        const bg = container?.get_parent()?._background;
        const c = container?.allocation;
        const g = bg?.allocation;
        if (!c || !g || !(g.get_width() > 1) || !(c.get_width() > 1))
            return [0, 0];
        const k = boxWidth / c.get_width();
        return [Math.max(g.x1 - c.x1, 0) * k, Math.max(g.y1 - c.y1, 0) * k];
    }

    // The app icon and the hover overlay are drawn for the spread and outlive
    // it: the icon's scale follows the overview state, which stays on
    // WINDOW_PICKER for the whole zoom (windowPreview.js:258-271), and
    // _syncOverlay keys off the state adjustment the hook pins at 1
    // (workspace.js:776-778). Both would sit over a layout that has no room
    // for them - the icons the issue calls distracting, on windows small
    // enough that the overlay covers what it labels.
    _syncFloatingChrome(workspace) {
        const lm = workspace._container?.layout_manager;

        // The registry, not the container's children: dnd reparents the
        // dragged preview into Main.uiGroup for the whole gesture
        // (dnd.js:220-227), so the child list stops naming the one preview
        // whose chrome the zoom still has to fade - the window being
        // carried. _windows keeps naming it until removeWindow runs
        // (workspace.js:841-871), and it is the set syncOverlays already
        // walks (workspace.js:784).
        //
        // Both are patched to read the zoom, so asking upstream's own
        // question again is what carries the fade - and what hands the answer
        // back whole once the zoom is over.
        const fitMode = this._floatingFitMode();
        for (const preview of lm?._windows?.keys() ?? []) {
            preview._updateIconScale?.();

            // FIXME downstream: hideOverlay clears _overlayShown before the
            // fade that takes the caption and the close button off, and its
            // own guard reads that flag (windowPreview.js:379-401). A fade
            // that never finishes therefore leaves both on screen with the
            // flag already saying they are down, and no later call reaches
            // them - measured with fit-all up: both actors visible,
            // _overlayShown false. Refusing the overlay is not enough; the
            // two actors have to be answered for, the way the icon is.
            if (fitMode > FitMode.SINGLE) {
                preview._title?.hide();
                preview._closeButton?.hide();
            }
        }
        lm?.syncOverlays();
    }

    _removeRestoreIdle() {
        if (this._restoreIdleId) {
            GLib.source_remove(this._restoreIdleId);
            this._restoreIdleId = 0;
        }
    }

    _removeEngageTimeout() {
        if (this._engageTimeoutId) {
            GLib.source_remove(this._engageTimeoutId);
            this._engageTimeoutId = 0;
        }
    }

    _stopSnapBackRetarget() {
        const retarget = this._snapBackRetarget;
        if (!retarget)
            return;

        this._snapBackRetarget = null;
        retarget.parent.disconnect(retarget.id);
    }

    // FIXME downstream: the upstream "new-workspace indicator via drop" lives
    // exclusively in ThumbnailsBox (workspaceThumbnail.js:_dropPlaceholder +
    // Main.wm.insertWorkspace). We replicate it on the main WorkspacesView in
    // FitMode.ALL, which has no drop-to-create support upstream.
    //
    // Both _getWorkspaceIndexAt and _getInsertWorkspaceIndex consume the same
    // sorted rect array built by _collectWorkspaceRects().
    //
    // Rects come out in ZoomOutView-local coordinates: dnd.js hands
    // handleDragOver/acceptDrop a point already run through
    // target.transform_stage_point (dnd.js:344, 419), and vfunc_allocate
    // places the placeholder in the same space.
    _collectWorkspaceRects() {
        const mon = Main.layoutManager.monitors[
            Main.layoutManager.primaryIndex];
        const view = this._zoomOutView;
        if (!mon || !view)
            return {rects: [], monitor: null};

        const workspaces = this._getFitAllWorkspaces();
        if (workspaces.length === 0)
            return {rects: [], monitor: mon};

        const rects = [];
        for (const wsActor of workspaces) {
            if (!wsActor || !wsActor.visible || !wsActor.metaWorkspace)
                continue;
            const [wx, wy] = wsActor.get_transformed_position();
            const [ww, wh] = wsActor.get_transformed_size();
            if (ww <= 1 || wh <= 1)
                continue;

            // Without the translation _setRowGap parts the row with: the
            // zones below add the gap's target offset themselves, so they
            // sit where the row is going rather than where the animation has
            // it this frame. x/w keep the accent's scale - they are what is
            // drawn - and bx/bw drop it (it grows the workspace about its
            // centre, workspace.js:1041), which is where the gaps are laid.
            const scale = wsActor.scale_x || 1;
            const ancestorScale = ww / (wsActor.width * scale) || 1;
            const cx = wx + ww / 2 - wsActor.translation_x * ancestorScale;
            const cy = wy + wh / 2;

            // The target is the thumbnail as drawn - the background, which
            // sits inside the actor by a fixed margin (measured: 20px on each
            // side and 12px top and bottom, at every size from 248px to 826px
            // wide), centred in it.
            const [gw, gh] = this._drawnSize(wsActor, ww, wh);
            this._wsInset = (ww - gw) / 2 / scale / ancestorScale;

            const local = (sx, sy) => view.transform_stage_point(sx, sy);
            const [ok1, x1] = local(cx - gw / 2, cy);
            const [ok2, x2] = local(cx + gw / 2, cy);
            const [ok3, bx1, by1] = local(cx - gw / scale / 2, cy - gh / scale / 2);
            const [ok4, bx2, by2] = local(cx + gw / scale / 2, cy + gh / scale / 2);
            if (!ok1 || !ok2 || !ok3 || !ok4)
                continue;
            rects.push({
                i: wsActor.metaWorkspace.index(),
                x: x1, w: x2 - x1,
                bx: bx1, bw: bx2 - bx1,
                y: by1, h: by2 - by1,
            });
        }

        // Under RTL vfunc_allocate lays the row out reversed
        // (workspacesView.js:353-356) and ThumbnailsBox mirrors every zone
        // (workspaceThumbnail.js:786-835). The rects are mirrored instead, so
        // the zones below are written once, in reading order; the callers
        // mirror the pointer on the way in and the placeholder on the way out.
        const rtl = this._rowIsRtl();
        if (rtl) {
            const width = view.width;
            for (const r of rects) {
                r.x = width - (r.x + r.w);
                r.bx = width - (r.bx + r.bw);
            }
        }
        rects.sort((a, b) => a.i - b.i);

        if (DEBUG) {
            const key = rects.map(r => `${Math.round(r.x)}:${Math.round(r.w)}`).join(',');
            if (this._rectProbeKey !== key) {
                this._rectProbeKey = key;
                // What is drawn against what is measured: the Workspace actor
                // is a BinLayout holding the background and the windows
                // (workspace.js:1038-1060).
                const extent = a => {
                    if (!a)
                        return null;
                    const [x, y] = a.get_transformed_position();
                    const [w, h] = a.get_transformed_size();
                    return [x, y, w, h].map(Math.round);
                };
                const w0 = workspaces.find(w => w?.metaWorkspace);
                logTime('wsGeom', JSON.stringify({
                    actor: extent(w0),
                    background: extent(w0?._background),
                    bgActor: extent(w0?._background?._bgManager?.backgroundActor),
                    container: extent(w0?._container),
                    scale: w0?.scale_x,
                }));
                logTime('wsRects', JSON.stringify({
                    n: rects.length,
                    panel: rects[0] ? [Math.round(rects[0].bw), Math.round(rects[0].h)] : null,
                    x: rects.map(r => Math.round(r.x)),
                    gaps: rects.slice(1).map(
                        (r, k) => Math.round(r.x - (rects[k].x + rects[k].w))),
                }));
            }
        }

        return {rects, monitor: mon, rtl};
    }

    _drawnSize(wsActor, ww, wh) {
        const [gw, gh] = wsActor._background?.get_transformed_size() ?? [];
        return gw > 1 && gh > 1 ? [gw, gh] : [ww, wh];
    }

    // Read before the zoom, so the first fit-all layout already counts the
    // gaps between what is drawn; afterwards _collectWorkspaceRects keeps it.
    //
    // Only from a workspace whose background has a size: the probe read 0x0
    // for the background of a workspace sitting off screen at FitMode.SINGLE.
    _measureWorkspaceInset() {
        for (const w of this._getFitAllWorkspaces()) {
            const [ww, wh] = w?.get_transformed_size() ?? [0, 0];
            const [gw, gh] = w?._background?.get_transformed_size() ?? [0, 0];
            if (!(ww > 1) || !(gw > 1) || !(gh > 1))
                continue;
            const scale = w.scale_x || 1;
            const ancestorScale = ww / (w.width * scale) || 1;
            this._wsInset = (ww - gw) / 2 / scale / ancestorScale;
            logTime('workspace inset', {inset: Math.round(this._wsInset), wh});
            return;
        }
        logTime('workspace inset: no drawn background to measure');
    }

    _rowIsRtl() {
        return Clutter.get_default_text_direction() ===
            Clutter.TextDirection.RTL;
    }

    // From ZoomOutView-local x to the reading-order x the rects are in.
    _readingX(x, rtl) {
        return rtl ? this._zoomOutView.width - x : x;
    }

    // Where _setRowGap is taking workspace i, in reading order.
    _rowGapOffset(i) {
        if (this._rowGapIndex < 0)
            return 0;
        return (i >= this._rowGapIndex ? 1 : -1) * ROW_GAP_WIDTH / 2;
    }

    // Horizontal extent of rect r as it is drawn once the gap has opened.
    _visibleSpan(r) {
        const x = r.x + this._rowGapOffset(r.i);
        return [x, x + r.w];
    }

    _withinRow(rects, y) {
        return rects.length > 0 && y >= rects[0].y && y <= rects[0].y + rects[0].h;
    }

    // A workspace takes a drop exactly where it is drawn. Upstream's
    // _withinWorkspace (workspaceThumbnail.js:819-834) cuts WORKSPACE_CUT_SIZE
    // off each thumbnail for the insert zone instead; here the insert zone is
    // the gap itself (_getInsertWorkspaceIndex), which computeFitAll keeps
    // wide enough to aim at. Past the last workspace the drop goes to the
    // spare one at the end of the row (_firstTrailingEmptyIndex).
    _getWorkspaceIndexAt(x, y, {spare = true} = {}) {
        const {rects, rtl} = this._collectWorkspaceRects();
        x = this._readingX(x, rtl);
        for (const r of rects) {
            const [x1, x2] = this._visibleSpan(r);
            if (x >= x1 && x <= x2 && y >= r.y && y <= r.y + r.h) {
                logTime('_getWorkspaceIndexAt: HIT', {wsIndex: r.i,
                    x: Math.round(x), y: Math.round(y)});
                return r.i;
            }
        }

        const last = rects[rects.length - 1];
        if (spare && last && Meta.prefs_get_dynamic_workspaces() &&
            this._withinRow(rects, y) && x > this._visibleSpan(last)[1]) {
            const spare = this._firstTrailingEmptyIndex();
            logTime('_getWorkspaceIndexAt: past the last -> spare', {spare});
            return spare;
        }

        logTime('_getWorkspaceIndexAt: MISS', {
            x: Math.round(x), y: Math.round(y),
        });
        return -1;
    }

    // Returns -1 if cursor is not in a "between workspaces" gap, otherwise
    // the workspace index that should be at the insertion position (i.e.,
    // Main.wm.insertWorkspace(index) will shift subsequent workspaces
    // rightward, matching upstream ThumbnailsBox semantics).
    //
    // Gated by Meta.prefs_get_dynamic_workspaces() - same condition the
    // upstream thumbnails check enforces (workspaceThumbnail.js:845).
    //
    // The zone is exactly the empty space before workspace k, as drawn: the
    // gap between it and the one before, or the whole margin in front of the
    // first. Once _setRowGap has opened it, that space is the opened gap.
    // Upstream's zone also reaches WORKSPACE_CUT_SIZE into both neighbours
    // (workspaceThumbnail.js:786-817); the gap here is wide enough not to.
    //
    // No insert-after-last zone, as upstream has none
    // (workspaceThumbnail.js:851-862): the spare workspace at the end already
    // is the new workspace, see _getWorkspaceIndexAt.
    _getInsertWorkspaceIndex(x, y) {
        if (!Meta.prefs_get_dynamic_workspaces())
            return -1;
        // A row arrow belongs to the scroll: where the row happens to stop, a
        // gap can fall right under it - seen in testing with the old edge
        // trigger, so pushing to scroll opened a new workspace instead.
        if (this._zoomOutView?.rowArrowAt(x, y))
            return -1;
        const {rects, rtl} = this._collectWorkspaceRects();
        if (!this._withinRow(rects, y))
            return -1;
        x = this._readingX(x, rtl);

        for (let k = 0; k < rects.length; k++) {
            const start = k === 0
                ? -Infinity
                : this._visibleSpan(rects[k - 1])[1];
            const [end] = this._visibleSpan(rects[k]);
            if (x > start && x < end)
                return rects[k].i;
        }
        return -1;
    }

    // Returns the rect for the placeholder when the insert cursor is at
    // `insertIndex`: centred in the gap _setRowGap opens, which is centred on
    // the resting gap between the two workspaces; before the first one,
    // PLACEHOLDER_MARGIN short of where the first workspace opens to.
    //
    // FIXME downstream: upstream sizes the placeholder from its theme node via
    // allocate_preferred_size (workspaceThumbnail.js:1348). That size is meant
    // for thumbnails; against full-size FitMode.ALL workspaces we pick the height
    // from the workspace instead.
    _getInsertRect(insertIndex) {
        const {rects, rtl} = this._collectWorkspaceRects();
        const rect = this._getReadingInsertRect(insertIndex, rects);
        if (rect && rtl)
            rect.x = this._zoomOutView.width - (rect.x + rect.w);
        return rect;
    }

    _getReadingInsertRect(insertIndex, rects) {
        if (rects.length === 0)
            return null;
        const PH_W = PLACEHOLDER_WIDTH;
        const PH_H = Math.round(rects[0].h / 3);
        const y = Math.round(rects[0].y + rects[0].h / 2 - PH_H / 2);

        if (insertIndex === rects[0].i) {
            return {
                index: insertIndex,
                x: Math.round(rects[0].bx + ROW_GAP_WIDTH / 2 -
                    PLACEHOLDER_MARGIN - PH_W),
                y, w: PH_W, h: PH_H,
            };
        }
        for (let k = 1; k < rects.length; k++) {
            if (insertIndex !== rects[k].i)
                continue;
            const left = rects[k - 1];
            const gapCenterX = (left.bx + left.bw + rects[k].bx) / 2;
            return {
                index: insertIndex,
                x: Math.round(gapCenterX - PH_W / 2),
                y, w: PH_W, h: PH_H,
            };
        }
        return null;
    }

    _overrideThumbnailsShouldShow() {
        const box = this._getThumbnailsBox();
        if (!box)
            return;

        this._originalShouldShow = box._updateShouldShow;
        box._updateShouldShow = () => {
            const shouldShow = false;
            if (box._shouldShow === shouldShow)
                return;
            box._shouldShow = shouldShow;
            box.notify('should-show');
        };
        box._updateShouldShow();
    }

    _restoreThumbnailsShouldShow() {
        const box = this._getThumbnailsBox();
        if (box && this._originalShouldShow) {
            box._updateShouldShow = this._originalShouldShow;
            box._updateShouldShow();
        }
        this._originalShouldShow = null;
    }

    _getThumbnailsBox() {
        return Main.overview?._overview?.controls?._thumbnailsBox ?? null;
    }

    // FIXME downstream: the dynamic-workspace floor is upstream's, spelled
    // MIN_NUM_WORKSPACES = 2 in windowManager.js:42 and read only inside
    // WorkspaceTracker._checkWorkspaces (windowManager.js:273,286). That
    // method is the single authority: it runs on a BEFORE_REDRAW later after
    // any workspace change and is what adds and deletes workspaces.
    //
    // Bumping that number does not raise the floor, because the deletion loop
    // only holds it with a break, walking backwards:
    //
    //     for (i = lastIndex; i >= 0; i--) {
    //         if (workspaceManager.n_workspaces === MIN_NUM_WORKSPACES)
    //             break;
    //         if (emptyWorkspaces[i] && i !== lastEmptyIndex)
    //             workspaceManager.remove_workspace(...);
    //     }
    //
    // Coming from the end, the break fires while still inside the trailing
    // run of empty workspaces and never reaches an empty one in front of an
    // occupied one. At 2 that is unreachable; at 3, [empty, occupied, empty]
    // keeps its first workspace forever.
    //
    // So state the rule instead of guarding it: keep the occupied workspaces,
    // the active one, and the trailing empty run - grown until it meets the
    // floor - and remove the rest. The policy stays upstream's, one spare at
    // the end, so the floor only shows up when the count would fall short:
    //
    //     occupied   0   1   2   3   4
    //     upstream   2   2   3   4   5
    //     here       3   3   3   4   5
    //
    // At MIN 2 it reproduces upstream exactly, which is what makes it a
    // generalisation rather than a different rule.
    //
    // Ideal upstream fix: this loop, with MIN_NUM_WORKSPACES from GSettings.
    _patchMinWorkspaces() {
        const tracker = Main.wm._workspaceTracker;
        const proto = tracker?.constructor.prototype;
        if (!proto || proto._spatialOrigCheckWorkspaces)
            return;

        let lastLine = '';

        proto._spatialOrigCheckWorkspaces = proto._checkWorkspaces;
        proto._checkWorkspaces = function () {
            const workspaceManager = global.workspace_manager;
            const time = global.get_current_time();
            let i;

            if (!Meta.prefs_get_dynamic_workspaces()) {
                this._checkWorkspacesId = 0;
                return GLib.SOURCE_REMOVE;
            }

            if (this._pauseWorkspaceCheck)
                return GLib.SOURCE_CONTINUE;

            // Verbatim from upstream (windowManager.js:235-264).
            const emptyWorkspaces = [];
            for (i = 0; i < this._workspaces.length; i++) {
                const lastRemoved = this._workspaces[i]._lastRemovedWindow;
                if ((lastRemoved &&
                     (lastRemoved.get_window_type() === Meta.WindowType.SPLASHSCREEN ||
                      lastRemoved.get_window_type() === Meta.WindowType.DIALOG ||
                      lastRemoved.get_window_type() === Meta.WindowType.MODAL_DIALOG)) ||
                    this._workspaces[i]._keepAliveId)
                    emptyWorkspaces[i] = false;
                else
                    emptyWorkspaces[i] = true;
            }

            const sequences = Shell.WindowTracker.get_default().get_startup_sequences();
            for (i = 0; i < sequences.length; i++) {
                const index = sequences[i].get_workspace();
                if (index >= 0 && index <= workspaceManager.n_workspaces)
                    emptyWorkspaces[index] = false;
            }

            const windows = global.get_window_actors();
            for (i = 0; i < windows.length; i++) {
                const actor = windows[i];
                const win = actor.get_meta_window();

                if (win.is_on_all_workspaces())
                    continue;

                const workspaceIndex = win.get_workspace().index();
                emptyWorkspaces[workspaceIndex] = false;
            }

            // Index the trailing empty run starts at. Read before the active
            // workspace is protected, as upstream does, so that being parked
            // on an empty workspace does not move it.
            const lastEmptyIndex = emptyWorkspaces.lastIndexOf(false) + 1;
            const activeIndex = workspaceManager.get_active_workspace_index();

            // X occupied, . empty, (parentheses) active. Read here because the
            // next line overwrites the active workspace's own reading.
            const before = DEBUG
                ? emptyWorkspaces
                    .map((empty, index) => {
                        const cell = empty ? '.' : 'X';
                        return index === activeIndex ? `(${cell})` : ` ${cell} `;
                    })
                    .join('')
                : '';

            emptyWorkspaces[activeIndex] = false;

            const keep = emptyWorkspaces.map(empty => !empty);
            let kept = keep.reduce((n, k) => n + (k ? 1 : 0), 0);

            // Grow the trailing run: one empty workspace at the end, plus
            // whatever the floor is still short of. The active workspace can
            // sit inside that run, so already-kept indices are skipped rather
            // than counted twice.
            for (i = lastEmptyIndex; kept < MIN_WORKSPACES || i === lastEmptyIndex; i++) {
                if (i === keep.length) {
                    workspaceManager.append_new_workspace(false, time);
                    keep.push(false);
                }
                if (!keep[i]) {
                    keep[i] = true;
                    kept++;
                }
            }

            const appended = keep.length - emptyWorkspaces.length;
            const removed = [];

            // From the end, so the indices still to visit stay valid.
            for (i = keep.length - 1; i >= 0; i--) {
                if (!keep[i]) {
                    removed.unshift(i);
                    workspaceManager.remove_workspace(this._workspaces[i], time);
                }
            }

            // Only when the reading changes - this runs several times a second.
            if (DEBUG) {
                const line = `${before} lastEmpty=${lastEmptyIndex}` +
                    ` +${appended} -[${removed.join(',')}]` +
                    ` => n=${keep.length - removed.length}`;
                if (line !== lastLine) {
                    lastLine = line;
                    logTime('_checkWorkspaces', line);
                }
            }

            this._checkWorkspacesId = 0;
            return GLib.SOURCE_REMOVE;
        };

        this._minWorkspacesProto = proto;
        this._rebindWorkspaceCheck(tracker);
        logTime('_patchMinWorkspaces', {min: MIN_WORKSPACES});
    }

    // FIXME downstream: _queueCheckWorkspaces binds the method at queue time
    // (`laters.add(BEFORE_REDRAW, this._checkWorkspaces.bind(this))`,
    // windowManager.js:337) and will not queue a second one while
    // _checkWorkspacesId is set. A check already in flight when we swap the
    // method therefore still runs the old one, and clears the id on its way
    // out, so nothing re-queues until the next window or workspace event.
    //
    // That only matters to a replacement, and it mattered to this one: the
    // floor first took effect on whatever event came next, so the third
    // workspace appeared only once the first had been used.
    //
    // Ideal upstream fix: bind once in the constructor, so replacing the
    // method is not a race.
    _rebindWorkspaceCheck(tracker) {
        if (!tracker)
            return;

        if (tracker._checkWorkspacesId !== 0) {
            global.compositor.get_laters().remove(tracker._checkWorkspacesId);
            tracker._checkWorkspacesId = 0;
            logTime('_rebindWorkspaceCheck: dropped a pending check');
        }
        tracker._queueCheckWorkspaces();
    }

    _restoreMinWorkspaces() {
        const proto = this._minWorkspacesProto;
        if (!proto)
            return;

        proto._checkWorkspaces = proto._spatialOrigCheckWorkspaces;
        delete proto._spatialOrigCheckWorkspaces;
        this._minWorkspacesProto = null;
        this._rebindWorkspaceCheck(Main.wm._workspaceTracker);
        logTime('_restoreMinWorkspaces');
    }

    _restoreWorkspacesState() {
        this._floatFromDesktop = false;
        this._unblockWorkspaceCollection();
        this._resetRowGap();
        this._reattachDetachedSlots();
        const ws = this._getWsDisplay();
        for (const view of ws?._workspacesViews ?? []) {
            if (view._origUpdateWorkspacesState) {
                view._updateWorkspacesState = view._origUpdateWorkspacesState;
                view._origUpdateWorkspacesState = null;
                // The accent raised one workspace above its siblings; put the
                // row back in workspace order, the way upstream restacks it
                // after a reorder (workspacesView.js:118-123).
                view._workspaces?.forEach(
                    (w, i) => view.set_child_at_index(w, i));
                view._updateWorkspacesState();
            }
            for (const w of view._workspaces ?? []) {
                const container = w._container;
                const lm = container?.layout_manager;
                // The hook stops running the moment _spatialLayoutActive turns
                // false, which can be a frame before the zoom-in ends, so the
                // icons and overlays are handed back from here rather than
                // from its last pass.
                this._syncFloatingChrome(w);
                for (const preview of container?.get_children() ?? []) {
                    preview._spatialTrackedBy = null;
                    preview.windowContainer?.layout_manager
                        ?.disconnectObject(lm);
                    preview.metaWindow?.disconnectObject(lm);
                }
                if (lm && lm._origGetWindowSlots !== undefined) {
                    lm._getWindowSlots = lm._origGetWindowSlots;
                    lm._origGetWindowSlots = undefined;
                    lm._spatialRefBox = undefined;
                    lm._spatialRefSlots = undefined;
                    lm._spatialRefLayout = undefined;
                    lm._spatialSpreadSlots = undefined;
                    // Not the entries still waiting on their preview:
                    // _reattachDetachedSlots needs them for the re-solve.
                    if (!lm._spatialDetached?.length)
                        lm._spatialDetached = undefined;
                }
            }
        }
    }

    // FIXME downstream: the hot corner is hardcoded to the monitor's top-left.
    // LayoutManager._updateHotCorners builds every HotCorner at
    // `cornerX = monitor.x` (layout.js:449-450), and HotCorner.setBarrierSize
    // welds an L of two barriers to that origin, growing +X and +Y
    // (layout.js:1203-1213). Nothing in between is configurable.
    //
    // With Activities moved to the panel's center by _patchPanelLayout, the
    // corner that opens the overview and the button that opens the overview
    // sat at opposite ends of the screen. This puts the trigger back under
    // the button.
    //
    // Only the horizontal barrier survives the move. Upstream's vertical leg
    // presses against the left screen edge; at mid-screen there is no edge
    // behind it, so it would just be a floating wall that traps the pointer
    // in the top band. A mid-edge trigger is an edge, not a corner.
    //
    // Barrier `directions` name the directions in which crossing is allowed,
    // so POSITIVE_Y (upstream's own value here) is what makes an upward push
    // build pressure against the top of the screen.
    //
    // The ripple moves with it - origin, pivot and shape. Upstream's wave is
    // corner-shaped in all three, and none of them survives the move alone.
    //
    // Ideal upstream fix: let the hot corner's position be chosen - a
    // GSettings key, or deriving it from wherever 'activities' sits in
    // sessionMode - instead of assuming the top-left corner.
    _patchHotCorner() {
        const proto = HotCorner.prototype;
        if (proto._spatialOrigSetBarrierSize)
            return;

        proto._spatialOrigSetBarrierSize = proto.setBarrierSize;
        proto.setBarrierSize = function (size) {
            if (this._verticalBarrier) {
                this._pressureBarrier.removeBarrier(this._verticalBarrier);
                this._verticalBarrier.destroy();
                this._verticalBarrier = null;
            }

            if (this._horizontalBarrier) {
                this._pressureBarrier.removeBarrier(this._horizontalBarrier);
                this._horizontalBarrier.destroy();
                this._horizontalBarrier = null;
            }

            if (size <= 0)
                return;

            const width = Math.round(this._monitor.width * HOT_EDGE_WIDTH_FRACTION);
            const centerX = Math.round(this._monitor.x + this._monitor.width / 2);
            const x = centerX - Math.round(width / 2);

            // _toggleOverview plays the ripple at this._x (layout.js:1235),
            // so move it too or the feedback stays in the old corner.
            this._x = centerX;

            // Ripples places the wave by pivot point plus a matching
            // translation (ripples.js:21-39,61). HotCorner pivots at (0, 0)
            // so a quarter disc blooms away from the screen corner; centered
            // on the top edge that same pivot drags the wave in from the
            // upper left. (0.5, 0) anchors it to the edge and centers it, and
            // .spatial-hot-edge-ripple swaps the quarter disc for a half one
            // so the shape matches the anchor.
            const ripples = this._ripples;
            if (ripples && ripples._px !== 0.5) {
                ripples._px = 0.5;
                ripples._py = 0.0;
                for (const r of
                    [ripples._ripple1, ripples._ripple2, ripples._ripple3]) {
                    r?.set_pivot_point(0.5, 0.0);
                    r?.add_style_class_name('spatial-hot-edge-ripple');
                }
            }

            this._horizontalBarrier = new Meta.Barrier({
                backend: global.backend,
                x1: x, x2: x + width,
                y1: this._monitor.y, y2: this._monitor.y,
                directions: Meta.BarrierDirection.POSITIVE_Y,
            });
            this._pressureBarrier.addBarrier(this._horizontalBarrier);
            logTime('hot zone', {x, width, centerX, y: this._monitor.y});
        };

        // The constructor binds _toggleOverview to the barrier's 'trigger'
        // (layout.js:1162), so this has to be in place before
        // _updateHotCorners rebuilds the corners below. See
        // _watchWindowMoves for why a window held against the edge needs a
        // way of its own in.
        const self = this;
        proto._spatialOrigToggleOverview = proto._toggleOverview;
        proto._toggleOverview = function () {
            if (self._windowMove && !this._monitor.inFullscreen) {
                this._ripples.playAnimation(this._x, this._y);
                self._handOffWindowMove('hot edge');
                return;
            }
            proto._spatialOrigToggleOverview.call(this);
        };

        this._hotCornerPatched = true;
        Main.layoutManager._updateHotCorners();
        logTime('_patchHotCorner: hot corner -> top center');
    }

    _restoreHotCorner() {
        if (!this._hotCornerPatched)
            return;

        const proto = HotCorner.prototype;
        proto.setBarrierSize = proto._spatialOrigSetBarrierSize;
        delete proto._spatialOrigSetBarrierSize;
        proto._toggleOverview = proto._spatialOrigToggleOverview;
        delete proto._spatialOrigToggleOverview;

        this._hotCornerPatched = false;
        Main.layoutManager._updateHotCorners();
        logTime('_restoreHotCorner');
    }

    // FIXME downstream: a window moved with the mouse belongs to Mutter's
    // MetaWindowDrag until the button comes up, and the overview cannot
    // take it from there. Three things stand in the way:
    //
    // - Keybindings are not processed while a window drag runs
    //   (mutter events.c:271-273), so Super never reaches 'overlay-key'.
    // - Overview.show() hides again when global.display.is_grabbed()
    //   (overview.js:458-464), which is true for the whole drag. That came
    //   with gnome-shell!2281 to keep the overview out of a window resize
    //   (gnome-shell#5181); the hot edge does fire against the barrier and
    //   is turned away there.
    // - Meta exposes meta_window_begin_grab_op but nothing that ends or
    //   hands over a drag in progress, and dnd starts a drag only from an
    //   StDndStartGesture that saw the press on its own actor (dnd.js:
    //   133-141).
    //
    // So for a mouse move (never a resize, which is what #5181 was about):
    // Super pressed during the move, or a push against the top edge
    // (_createWindowEdgeBarrier, and the hot edge when it is on), cancels
    // the move with Escape from a virtual keyboard - Mutter's own way out of
    // a mouse move, which puts the window back where it was
    // (meta-window-drag.c:571-612) - opens the overview once the drag has
    // ended, and starts the window's preview drag under the pointer that is
    // still held, by feeding _gestureRecognized the pointer instead of a
    // gesture. Super is read by polling the modifier state: during the drag
    // its key events go to the drag's grab (meta-window-drag.c:1946-1952)
    // and keybindings are skipped.
    //
    // Ideal upstream fix: a Mutter API to transfer a window drag to the
    // compositor's DnD, and Overview letting that one drag through
    // _syncGrab.
    _watchWindowMoves() {
        this._windowMove = null;
        this._windowHandoff = null;
        this._handoffDrag = null;
        this._handoffHidden = null;
        this._handoffTraceId = 0;
        this._handoffTraceTimeoutId = 0;
        this._handoffTraceWindow = null;
        this._virtualKeyboard = null;
        // Whatever became of the drag, what the hand-off hid or added is put
        // back once the overview has gone.
        Main.overview.connectObject('hidden', () => {
            const tracing = this._handoffTraceId !== 0;
            this._restoreHandoffWindow();
            if (tracing && this._handoffTraceWindow)
                this._startHandoffTrace(this._handoffTraceWindow, 1500);
        }, this);
        global.display.connectObject(
            'grab-op-begin', (_display, window, op) => {
                if (op !== Meta.GrabOp.MOVING &&
                    op !== Meta.GrabOp.MOVING_UNCONSTRAINED)
                    return;
                this._beginWindowMove(window);
            },
            'grab-op-end', (_display, window) => {
                if (this._windowMove?.window === window)
                    this._endWindowMove();
            },
            this);
    }

    _unwatchWindowMoves() {
        global.display.disconnectObject(this);
        Main.overview.disconnectObject(this);
        this._endWindowMove();
        this._cancelWindowHandoff();
        this._clearHandoffDrag();
        this._restoreHandoffWindow();
        this._virtualKeyboard = null;
    }

    _superHeld() {
        const [, , mods] = global.get_pointer();
        return (mods & (Clutter.ModifierType.MOD4_MASK |
            Clutter.ModifierType.SUPER_MASK)) !== 0;
    }

    _beginWindowMove(window) {
        this._endWindowMove();
        // Super+drag moves windows (mouse-button-modifier), so a Super held
        // when the move begins does not count; only a fresh press does.
        let held = this._superHeld();
        const move = {window, handingOff: false, pollId: 0, edge: null};
        move.pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 30, () => {
            const now = this._superHeld();
            const pressed = now && !held;
            held = now;
            if (pressed)
                this._handOffWindowMove('super');
            return GLib.SOURCE_CONTINUE;
        });
        move.edge = this._createWindowEdgeBarrier();
        this._windowMove = move;
        logTime('window move begin', {held});
    }

    _endWindowMove() {
        const move = this._windowMove;
        if (!move)
            return;
        this._windowMove = null;
        GLib.source_remove(move.pollId);
        this._destroyWindowEdgeBarrier(move.edge);
        logTime('window move end', {handingOff: move.handingOff});
        if (!move.handingOff)
            return;
        // grab-op-end is emitted before the drag's 'ended'
        // (meta-window-drag.c:385-426), and only 'ended' clears the drag that
        // is_grabbed() reads (compositor.c:1727-1734, display.c:1498-1501), so
        // here Overview.show() would still hide straight away.
        const handoff = {
            window: move.window,
            heldRect: move.heldRect,
            idleId: 0,
            watch: null,
        };
        handoff.idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            handoff.idleId = 0;
            this._openOverviewForHandoff(handoff);
            return GLib.SOURCE_REMOVE;
        });
        this._windowHandoff = handoff;
    }

    // The top edge of every monitor with nothing above it, while a window is
    // being moved. With hot corners on, the hot edge (_patchHotCorner) is on
    // the same line and a push there reaches both; whichever triggers first
    // hands the move over, and the other finds it handing off.
    _createWindowEdgeBarrier() {
        const pressure = new PressureBarrier(
            WINDOW_EDGE_PRESSURE_THRESHOLD,
            WINDOW_EDGE_PRESSURE_TIMEOUT,
            Shell.ActionMode.NORMAL);
        const monitors = Main.layoutManager.monitors;
        const barriers = [];
        for (const mon of monitors) {
            const covered = monitors.some(m => m !== mon &&
                m.y + m.height === mon.y &&
                m.x < mon.x + mon.width && m.x + m.width > mon.x);
            if (covered)
                continue;
            const barrier = new Meta.Barrier({
                backend: global.backend,
                x1: mon.x, x2: mon.x + mon.width,
                y1: mon.y, y2: mon.y,
                directions: Meta.BarrierDirection.POSITIVE_Y,
            });
            pressure.addBarrier(barrier);
            barriers.push(barrier);
        }
        pressure.connect('trigger', () => this._handOffWindowMove('top edge'));
        return {pressure, barriers};
    }

    _destroyWindowEdgeBarrier(edge) {
        if (!edge)
            return;
        edge.pressure.destroy();
        for (const barrier of edge.barriers)
            barrier.destroy();
    }

    _handOffWindowMove(reason) {
        const move = this._windowMove;
        if (!move || move.handingOff)
            return;
        move.handingOff = true;
        move.heldRect = move.window.get_frame_rect();
        logTime('window move hand-off', {reason});

        // Escape puts the window back where the move began
        // (meta-window-drag.c:595-610), and it would be painted there for
        // the frames before the overview covers it. Hide it, and hold a
        // clone where it was until the drag actor takes that place: a clone
        // paints its source at its own opacity (clutter-clone.c:139-148).
        const actor = move.window.get_compositor_private();
        if (actor) {
            const [x, y] = actor.get_transformed_position();
            const bridge = new Clutter.Clone({source: actor, x, y});
            Main.uiGroup.add_child(bridge);
            Main.uiGroup.set_child_above_sibling(bridge, null);
            this._handoffHidden = {
                actor,
                opacity: actor.opacity,
                bridge,
                preview: null,
            };
            actor.opacity = 0;
        }
        this._startHandoffTrace(move.window);
        if (!this._virtualKeyboard) {
            const seat = global.stage.get_context().get_backend()
                .get_default_seat();
            this._virtualKeyboard = seat.create_virtual_device(
                Clutter.InputDeviceType.KEYBOARD_DEVICE);
        }
        const time = GLib.get_monotonic_time();
        this._virtualKeyboard.notify_keyval(time, Clutter.KEY_Escape,
            Clutter.KeyState.PRESSED);
        this._virtualKeyboard.notify_keyval(time, Clutter.KEY_Escape,
            Clutter.KeyState.RELEASED);
    }

    _openOverviewForHandoff(handoff) {
        if (this._windowHandoff !== handoff)
            return;
        if (global.display.is_grabbed() || Main.overview.visible) {
            logTime('hand-off: overview unavailable', {
                grabbed: global.display.is_grabbed(),
                visible: Main.overview.visible,
            });
            this._windowHandoff = null;
            this._restoreHandoffWindow();
            return;
        }
        Main.overview.show();
        if (!Main.overview.visible) {
            logTime('hand-off: overview did not show');
            this._windowHandoff = null;
            this._restoreHandoffWindow();
            return;
        }
        // The overview hides window_group for as long as it is up
        // (layout.js:362-368, 992-996), so the window can have its opacity
        // back now: when the overview leaves, the window takes over from its
        // preview the way every other window does.
        this._restoreHandoffOpacity();

        // Same wait as _queueFileEngage: the previews have no allocation
        // until the workspace has been laid out once.
        const preview = this._getFitAllWorkspaces()
            .flatMap(w => w?._container?.get_children() ?? [])
            .find(p => p.metaWindow === handoff.window);
        const container = preview?.get_parent();
        if (!preview || !container) {
            logTime('hand-off: no preview for the window');
            this._windowHandoff = null;
            this._dropHandoffBridge();
            Main.overview.hide();
            return;
        }
        // Until the drag takes it, the preview stands where Escape put the
        // window; the bridge is already drawing it where it was held.
        if (this._handoffHidden) {
            this._handoffHidden.preview = preview;
            preview.opacity = 0;
        }
        const id = container.connect('notify::allocation', () => {
            if (!container.layout_manager?._windowSlotsBox ||
                !preview.has_allocation() || handoff.idleId)
                return;
            // notify::allocation comes from inside the allocation pass;
            // taking the preview out of its parent there leaves every
            // ancestor owing an allocation.
            handoff.idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                handoff.idleId = 0;
                this._cancelWindowHandoff();
                this._startPreviewDragUnderPointer(preview, handoff.heldRect);
                return GLib.SOURCE_REMOVE;
            });
        });
        handoff.watch = {container, id};
    }

    _cancelWindowHandoff() {
        const handoff = this._windowHandoff;
        this._windowHandoff = null;
        if (!handoff)
            return;
        if (handoff.idleId)
            GLib.source_remove(handoff.idleId);
        handoff.watch?.container.disconnect(handoff.watch.id);
    }

    // _gestureRecognized reads the press and the drag start from the
    // gesture and the sprite from the actor's backend (dnd.js:133-141).
    // Answer with the pointer, and with a press placed so the drag actor
    // comes up where the window was held when the move was handed over:
    // dnd puts it at pointer + (actor origin - press) (dnd.js:191-217,
    // 258-260), and its shrink to dragActorMaxSize keeps the held point
    // under the pointer (dnd.js:262-299).
    //
    // From there it runs the way a file does (_engageFileFitAll): the row
    // arrives with the overview, and once the drag is over the overview
    // leaves and takes the row with it.
    _startPreviewDragUnderPointer(preview, heldRect) {
        const draggable = preview._draggable;
        const [px, py, mods] = global.get_pointer();
        this._showHandoffPreview();
        if (!draggable || !(mods & Clutter.ModifierType.BUTTON1_MASK)) {
            logTime('hand-off: button already released, leaving the overview');
            this._dropHandoffBridge();
            Main.overview.hide();
            return;
        }
        const backend = global.stage.get_context().get_backend();
        const sprite = backend.get_pointer_sprite(global.stage);
        const [ax, ay] = preview.get_transformed_position();
        const [aw, ah] = preview.get_transformed_size();
        // windowContainer holds the window's clone (windowPreview.js:67-86),
        // at the overview's start the size of the window.
        const [wx, wy] = (preview.windowContainer ?? preview)
            .get_transformed_position();
        const begin = heldRect
            ? {get_coords: () => [px - (heldRect.x - wx), py - (heldRect.y - wy)]}
            : {get_coords: () => [ax + aw / 2, ay + ah / 2]};
        const trigger = {
            get_coords: () => [px, py],
            get_time: () => global.get_current_time(),
        };
        const gesture = draggable._dndGesture;
        draggable._dndGesture = {
            get_point_begin_event: () => begin,
            get_drag_triggering_event: () => trigger,
        };
        preview.get_context = () => ({get_backend: () => ({get_sprite: () => sprite})});
        try {
            draggable._gestureRecognized();
        } finally {
            draggable._dndGesture = gesture;
            delete preview.get_context;
        }
        this._dropHandoffBridge();
        if (!draggable._grab) {
            logTime('hand-off: drag did not start');
            Main.overview.hide();
            return;
        }
        logTime('hand-off: preview drag started', {
            px, py, aw, ah, wx, wy,
            held: heldRect ? [heldRect.x, heldRect.y] : null,
        });

        // _onDragBegin has run (window-drag-begin) and holds the zoom back;
        // this one does not zoom, the overview's progress does.
        this._removeEngageTimeout();
        // The restore-location fix measures the parent the drag left; on the
        // first motion that parent would already be the fit-all row.
        if (this._dragActive && !this._activeDraggable)
            this._patchActiveDraggable(draggable);
        this._floatFromDesktop = true;
        this._engageSpatialLayout();

        const handoffDrag = {draggable, endId: 0, pollId: 0, released: 0};
        handoffDrag.endId = draggable.connect('drag-end',
            () => this._finishWindowHandoff());
        // Seen once in testing: the window stayed on the pointer with the
        // button already up. Two polls in a row with the button up and no drop
        // underway, and the drop is made from here.
        handoffDrag.pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 30, () => {
            const [x, y, m] = global.get_pointer();
            const dragging = draggable._grab && !draggable._animationInProgress;
            handoffDrag.released =
                dragging && !(m & Clutter.ModifierType.BUTTON1_MASK)
                    ? handoffDrag.released + 1 : 0;
            if (handoffDrag.released < 2)
                return GLib.SOURCE_CONTINUE;
            logTime('hand-off: release missed by the drag, dropping', {x, y});
            handoffDrag.pollId = 0;
            draggable._dragActorDropped({
                get_coords: () => [x, y],
                get_time: () => global.get_current_time(),
            });
            return GLib.SOURCE_REMOVE;
        });
        this._handoffDrag = handoffDrag;
    }

    // 'drag-end' comes once the drop or the snap-back has finished animating
    // (dnd.js:518-535).
    _finishWindowHandoff() {
        logTime('hand-off: drag over, leaving the overview');
        this._clearHandoffDrag();
        Main.overview.hide();
    }

    _clearHandoffDrag() {
        const handoffDrag = this._handoffDrag;
        this._handoffDrag = null;
        if (!handoffDrag)
            return;
        if (handoffDrag.pollId)
            GLib.source_remove(handoffDrag.pollId);
        handoffDrag.draggable.disconnect(handoffDrag.endId);
    }

    _restoreHandoffWindow() {
        this._stopHandoffTrace();
        this._restoreHandoffOpacity();
        this._showHandoffPreview();
        this._dropHandoffBridge();
        this._handoffHidden = null;
    }

    _restoreHandoffOpacity() {
        const hidden = this._handoffHidden;
        if (hidden?.actor && hidden.actor.get_stage())
            hidden.actor.opacity = hidden.opacity;
        if (hidden)
            hidden.actor = null;
    }

    _showHandoffPreview() {
        const hidden = this._handoffHidden;
        if (hidden?.preview)
            hidden.preview.opacity = 255;
        if (hidden)
            hidden.preview = null;
    }

    _dropHandoffBridge() {
        const hidden = this._handoffHidden;
        hidden?.bridge?.destroy();
        if (hidden)
            hidden.bridge = null;
    }

    // Debug only: one line per painted frame from the hand-off until the
    // overview has gone.
    _startHandoffTrace(window, timeout = 0) {
        this._stopHandoffTrace();
        if (!DEBUG)
            return;
        this._handoffTraceWindow = window;
        const actor = window.get_compositor_private();
        let n = 0;
        if (timeout) {
            this._handoffTraceTimeoutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, timeout, () => {
                    this._handoffTraceTimeoutId = 0;
                    this._stopHandoffTrace();
                    this._handoffTraceWindow = null;
                    return GLib.SOURCE_REMOVE;
                });
        }
        const ws = global.workspace_manager.get_active_workspace();
        const r = v => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v);
        this._handoffTraceId = global.stage.connect('after-paint', () => {
            const drag = this._handoffDrag?.draggable?._dragActor;
            const [px, py] = global.get_pointer();
            logTime('frame', JSON.stringify({
                n: n++,
                ov: r(this._getControls()?._stateAdjustment?.value),
                fit: r(this._getWsDisplay()?._fitModeAdjustment?.value),
                ovVis: Main.overview.visible,
                win: actor?.get_stage()
                    ? [actor.x, actor.y, actor.opacity, actor.visible] : null,
                drag: drag
                    ? [r(drag.x), r(drag.y), r(drag.scale_x), drag.opacity]
                    : null,
                ptr: [px, py],
                wg: global.window_group.visible,
                wins: global.get_window_actors()
                    .filter(a => a.meta_window?.get_workspace() === ws &&
                        a !== actor)
                    .map(a => [Math.round(a.x), Math.round(a.y),
                        Math.round(a.translation_x), Math.round(a.translation_y)]),
            }));
        });
    }

    _stopHandoffTrace() {
        if (this._handoffTraceId)
            global.stage.disconnect(this._handoffTraceId);
        this._handoffTraceId = 0;
        if (this._handoffTraceTimeoutId)
            GLib.source_remove(this._handoffTraceTimeoutId);
        this._handoffTraceTimeoutId = 0;
    }

    _getWorkspaceIndicators() {
        // ActivitiesButton adds exactly one child, the WorkspaceIndicators box
        // (panel.js:229).
        return Main.panel?.statusArea?.activities?.get_first_child() ?? null;
    }

    // FIXME downstream: WorkspaceDot.scaleIn/scaleOutAndDestroy (panel.js:
    // 107-131) animate scale_x/scale_y only. Scale is a paint-time transform;
    // it never reaches vfunc_get_preferred_width (panel.js:91-94), which sizes
    // the dot purely from expansion * widthMultiplier. So the BoxLayout keeps
    // allocating a dying dot its full width for the whole 500ms and reclaims
    // it in one step inside destroy().
    //
    // Measured in the nested shell, removing a workspace (4 -> 3 dots):
    // scale_x runs 1.00 -> 0.00 while the dot's preferred width stays 8px, so
    // the row holds a hole the dot no longer paints into; at +540ms destroy()
    // fires and the row snaps 13px (8px dot + 5px BoxLayout spacing). With
    // Activities in _centerBox that snap is halved into a 6px sideways jump of
    // the whole row, because Panel.vfunc_allocate centers it (panel.js:540).
    //
    // The fix belongs in vfunc_get_preferred_width, but it cannot go there
    // from an extension: GJS wires vfuncs into the class vtable at
    // GObject.registerClass time, so replacing prototype.
    // vfunc_get_preferred_width afterwards is silently ignored. Verified in
    // the nested shell - the override never ran, preferred width stayed 8px
    // across a full scale_x 1.00 -> 0.00 sweep. So we drive set_width from
    // notify::scale-x instead, which reaches the same layout input by the only
    // route an extension has.
    //
    // Ideal upstream fix: multiply the scale factor into
    // WorkspaceDot.vfunc_get_preferred_width and queue_relayout on
    // notify::scale-x, so layout and paint read the same scale. That also
    // makes the set_width calls below unnecessary.
    _patchWorkspaceDots() {
        const box = this._getWorkspaceIndicators();
        const dot = box?.get_first_child();
        if (!dot)
            return;

        const proto = Object.getPrototypeOf(dot);
        if (proto._spatialOrigScaleIn)
            return;

        proto._spatialOrigScaleIn = proto.scaleIn;
        proto._spatialOrigScaleOutAndDestroy = proto.scaleOutAndDestroy;

        // The gap between dots is the box's, and one spacing serves every gap,
        // so nothing on a dying dot can shrink its own - Clutter clamps margins
        // at >= 0. Half on each child leaves every gap the same width (half +
        // half) and makes it a per-dot property, which syncWidth then drives
        // from the same scale as the width.
        //
        // Read from the theme node, not from the layout manager: we zero the
        // manager's copy, and St re-applies the CSS one on every style change.
        const readSpacing = () => box.get_theme_node().get_length('spacing');
        this._dotBox = box;
        this._dotHalfSpacing = readSpacing() / 2;
        this._dotLayout = box.layout_manager;
        this._dotOrigSpacing = this._dotLayout.spacing;
        this._dotLayout.spacing = 0;

        const syncMargin = dot => {
            const margin = this._dotHalfSpacing * dot.scale_x;
            dot.set({margin_start: margin, margin_end: margin});
        };
        // WorkspaceIndicators builds its first dots straight in the
        // constructor, without scaleIn (panel.js:149-150), so nothing else
        // ever hands them a margin.
        const syncAllMargins = () => box.get_children().forEach(syncMargin);

        // FIXME downstream: a dot the shell eased while these handlers were
        // absent stays wherever the ease stopped. Upstream's scaleIn
        // (panel.js:107-119) has no onStopped, so an ease a reparent cuts
        // holds the scale it reached; upstream's scaleOutAndDestroy
        // (panel.js:121-131) destroys from onComplete, which a cut ease never
        // reaches. The dot stays a child either way and nothing moves it
        // again.
        //
        // Measured on the running session: a dot sat at scale_x 0 with no
        // transition and _destroying false - invisible, still holding its 8px
        // slot - and its margins were 0, the value syncMargin computes from
        // scale 0, so it was already stranded when this adopted the row. The
        // window is any stretch with the shell alive and these handlers off:
        // metadata.json declares no session-modes, so extensionSystem.js:396
        // defaults us to ['user'] and the lock screen disables us mid-ease.
        //
        // Ideal upstream fix: onStopped instead of onComplete in both, so a
        // cut ease settles where its own handler decides.
        for (const dot of box.get_children()) {
            if (dot.get_transition('scale-x'))
                continue;
            if (dot._destroying)
                dot.destroy();
            else if (dot.scale_x !== 1)
                dot.set({scale_x: 1, scale_y: 1});
        }
        syncAllMargins();

        this._dotStyleChangedId = box.connect('style-changed', () => {
            this._dotHalfSpacing = readSpacing() / 2;
            this._dotLayout.spacing = 0;
            syncAllMargins();
        });

        // Re-derived every frame rather than pinned once: _recalculateDots
        // calls scaleIn/scaleOutAndDestroy before _updateExpansion
        // (panel.js:158-176), so the natural width at animation start is stale
        // - a dot born as the active one is 8px here and 26px a tick later.
        // Clearing the override first is what makes get_preferred_width report
        // the current expansion * widthMultiplier instead of our own value.
        const syncWidth = dot => {
            dot.set_width(-1);
            const [, natWidth] = dot.get_preferred_width(-1);
            dot.set_width(Math.round(natWidth * dot.scale_x));
            syncMargin(dot);
        };
        const trackWidth = dot =>
            dot.connect('notify::scale-x', () => syncWidth(dot));

        // FIXME downstream: a reparent drops the actor's in-flight
        // transitions. Measured in the nested shell, remove_child +
        // insert_child_at_index 60ms into a 500ms ease: get_transition
        // ('scale-x') is null in the same turn, 'stopped' arrives with
        // finished false, and the scale holds the value it was cut at for the
        // rest of the session.
        //
        // _addToPanelBox reparents the Activities container on every
        // sessionMode change (panel.js:711-718), _reapplyPanelLayout again
        // after it. Measured across one such reparent, upstream's scaleIn
        // (panel.js:107-131) left a dot at scale 0.27 and 8px wide, and its
        // scaleOutAndDestroy never reached onComplete: the dot stayed a child
        // with _destroying set, which _getActiveIndicators skips and
        // _updateExpansion still counts by index.
        //
        // Ideal upstream fix: these two handlers.
        proto.scaleIn = function () {
            this.set({scale_x: 0, scale_y: 0});
            const id = trackWidth(this);
            syncWidth(this);
            this.ease({
                duration: WORKSPACE_DOT_DURATION,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                scale_x: 1.0,
                scale_y: 1.0,
                // scaleOutAndDestroy sets _destroying before it eases, so the
                // ease it cuts here is not undone.
                onStopped: finished => {
                    this.disconnect(id);
                    if (!finished && !this._destroying)
                        this.set({scale_x: 1, scale_y: 1});
                    this.set_width(-1);
                },
            });
        };

        // EASE_IN_CUBIC, not upstream's EASE_OUT_CUBIC. The removal is the
        // reversal of scaleIn, so it wants the mirrored curve; sharing
        // EASE_OUT_CUBIC front-loads a shrink instead. Measured with upstream's
        // curve: width fell 8px -> 1px inside the first 300ms and held ~0 for
        // the remaining 200ms - motion, then a stall the eye reads as the row
        // having finished early.
        proto.scaleOutAndDestroy = function () {
            this._destroying = true;
            trackWidth(this);
            this.ease({
                duration: WORKSPACE_DOT_DURATION,
                mode: Clutter.AnimationMode.EASE_IN_CUBIC,
                scale_x: 0.0,
                scale_y: 0.0,
                // onStopped, not upstream's onComplete: _getActiveIndicators
                // hands out only dots without _destroying, so nothing else
                // eases this one.
                onStopped: () => this.destroy(),
            });
        };

        this._workspaceDotProto = proto;
        logTime('_patchWorkspaceDots: dot width follows scale');
    }

    _restoreWorkspaceDots() {
        const proto = this._workspaceDotProto;
        if (!proto)
            return;

        proto.scaleIn = proto._spatialOrigScaleIn;
        proto.scaleOutAndDestroy = proto._spatialOrigScaleOutAndDestroy;
        delete proto._spatialOrigScaleIn;
        delete proto._spatialOrigScaleOutAndDestroy;

        if (this._dotStyleChangedId) {
            this._dotBox.disconnect(this._dotStyleChangedId);
            this._dotStyleChangedId = 0;
        }
        // The layout manager is the shell's own and outlives us.
        if (this._dotLayout) {
            this._dotLayout.spacing = this._dotOrigSpacing;
            this._dotLayout = null;
        }
        this._dotBox = null;

        for (const dot of this._getWorkspaceIndicators()?.get_children() ?? [])
            dot.set({width: -1, margin_start: 0, margin_end: 0});

        this._workspaceDotProto = null;
        logTime('_restoreWorkspaceDots');
    }

    // The multiplier itself, unlike the width the dot derives from it, is
    // reachable from an extension: _updateExpansion is a plain prototype
    // method (panel.js:178-195), not a vfunc frozen into the vtable at
    // registerClass time like vfunc_get_preferred_width above.
    _patchWorkspaceDotWidth() {
        const box = this._getWorkspaceIndicators();
        if (!box)
            return;

        const proto = Object.getPrototypeOf(box);
        if (proto._spatialOrigUpdateExpansion)
            return;

        proto._spatialOrigUpdateExpansion = proto._updateExpansion;
        // Upstream's body (panel.js:178-195) apart from the multiplier.
        proto._updateExpansion = function () {
            const nIndicators = this._getActiveIndicators().length;
            const activeWorkspace = this._workspacesAdjustment.value;

            const extraDots =
                Math.max(nIndicators - WORKSPACE_DOT_WIDTH_PLATEAU, 0);
            const widthMultiplier = Math.max(
                WORKSPACE_DOT_WIDTH_MAX - WORKSPACE_DOT_WIDTH_STEP * extraDots,
                WORKSPACE_DOT_WIDTH_MIN);

            this.get_children().forEach((indicator, index) => {
                const distance = Math.abs(index - activeWorkspace);
                indicator.expansion = Math.clamp(1 - distance, 0, 1);
                indicator.widthMultiplier = widthMultiplier;
            });
        };

        this._workspaceIndicatorsProto = proto;
        // Nothing re-runs _updateExpansion until the adjustment moves: the box
        // connects it to notify::value and notify::upper only
        // (panel.js:143-147).
        box._updateExpansion();
        logTime('_patchWorkspaceDotWidth: pill width ramps with dot count');
    }

    _restoreWorkspaceDotWidth() {
        const proto = this._workspaceIndicatorsProto;
        if (!proto)
            return;

        proto._updateExpansion = proto._spatialOrigUpdateExpansion;
        delete proto._spatialOrigUpdateExpansion;
        this._workspaceIndicatorsProto = null;
        this._getWorkspaceIndicators()?._updateExpansion();
        logTime('_restoreWorkspaceDotWidth');
    }

    // FIXME downstream: panel item positions are hardcoded in sessionMode.js
    // ('user' mode: `left: ['activities'], center: ['dateMenu']`,
    // sessionMode.js:99-101). There is no GSettings key, no dconf knob, no
    // extension API to swap them, so this reparents the indicators' containers
    // between Panel._leftBox and Panel._centerBox (panel.js:474-479), neither
    // of which is exported on the Panel class.
    //
    // sessionMode.connect('updated') re-runs Panel._updatePanel on every mode
    // change (lock screen, initial setup, logout), which re-inserts each
    // container into the box sessionMode declares for it. _reapplyPanelLayout
    // moves them back from its own 'updated' handler, connected after the
    // panel's.
    //
    // Ideal upstream fix: make panel.left/center/right configurable via
    // GSettings, with sessionMode.js reading the position for each role
    // rather than hardcoding it.
    _patchPanelLayout() {
        if (this._panelPatched)
            return;

        const panel = Main.panel;
        if (!panel?._leftBox || !panel?._centerBox)
            return;

        const dateMenu = panel.statusArea.dateMenu;
        const activities = panel.statusArea.activities;

        // ActivitiesButton has no menu (panel.js:219, dontCreateMenu=true) and
        // DateMenuButton aligns at 0.5 (dateMenu.js:863), so neither carries a
        // position-dependent menu anchor. The geometry is not neutral though:
        // at the left edge the clock's ButtonBox hpadding becomes a visible
        // gap, which .spatial-clock-left cancels.
        if (dateMenu?.container) {
            const parent = dateMenu.container.get_parent();
            if (parent)
                parent.remove_child(dateMenu.container);
            panel._leftBox.insert_child_at_index(dateMenu.container, 0);
            dateMenu.add_style_class_name('spatial-clock-left');
            this._detachClockIndicatorPad(dateMenu);
        }

        if (activities?.container) {
            const parent = activities.container.get_parent();
            if (parent)
                parent.remove_child(activities.container);
            panel._centerBox.insert_child_at_index(activities.container, 0);
        }

        // Upstream _updatePanel sets this from
        // `panel.left.includes('dateMenu')` (panel.js:659-665). Follow the
        // same rule so notification banners line up under the new clock side.
        if (dateMenu?.container) {
            this._origBannerAlignment = Main.messageTray.bannerAlignment;
            Main.messageTray.bannerAlignment = Clutter.ActorAlign.START;
        }

        this._sessionModeUpdatedId = Main.sessionMode.connect(
            'updated', () => this._reapplyPanelLayout());

        this._panelPatched = true;
        logTime('_patchPanelLayout: clock -> left, activities -> center');
    }

    _reapplyPanelLayout() {
        const panel = Main.panel;
        if (!panel?._leftBox || !panel?._centerBox)
            return;

        const dateMenu = panel.statusArea.dateMenu;
        const activities = panel.statusArea.activities;

        if (dateMenu?.container) {
            const leftBox = panel._leftBox;
            const parent = dateMenu.container.get_parent();
            if (parent && parent !== leftBox) {
                parent.remove_child(dateMenu.container);
                leftBox.insert_child_at_index(dateMenu.container, 0);
            }
            dateMenu.add_style_class_name('spatial-clock-left');
            this._detachClockIndicatorPad(dateMenu);
        }

        if (activities?.container) {
            const centerBox = panel._centerBox;
            const parent = activities.container.get_parent();
            if (parent && parent !== centerBox) {
                parent.remove_child(activities.container);
                centerBox.insert_child_at_index(activities.container, 0);
            }
        }

        if (dateMenu?.container)
            Main.messageTray.bannerAlignment = Clutter.ActorAlign.START;
    }

    _restorePanelLayout() {
        if (!this._panelPatched)
            return;

        if (this._sessionModeUpdatedId) {
            Main.sessionMode.disconnect(this._sessionModeUpdatedId);
            this._sessionModeUpdatedId = 0;
        }

        const panel = Main.panel;
        const dateMenu = panel?.statusArea.dateMenu;
        const activities = panel?.statusArea.activities;

        if (dateMenu?.container) {
            this._reattachClockIndicatorPad(dateMenu);
            const parent = dateMenu.container.get_parent();
            if (parent)
                parent.remove_child(dateMenu.container);
            panel?._centerBox?.insert_child_at_index(dateMenu.container, 0);
            dateMenu.remove_style_class_name('spatial-clock-left');
        }

        if (activities?.container) {
            const parent = activities.container.get_parent();
            if (parent)
                parent.remove_child(activities.container);
            panel?._leftBox?.insert_child_at_index(activities.container, 0);
        }

        if (this._origBannerAlignment !== undefined) {
            Main.messageTray.bannerAlignment = this._origBannerAlignment;
            this._origBannerAlignment = undefined;
        } else {
            Main.messageTray.bannerAlignment = Clutter.ActorAlign.CENTER;
        }

        this._panelPatched = false;
        logTime('_restorePanelLayout: clock -> center, activities -> left');
    }

    // ActivitiesButton keeps a 'checked' pseudo class for as long as the
    // overview is up (panel.js:229-237), which the theme paints as a filled
    // pill behind the dots. Upstream that pill sits in the panel's left
    // corner; _patchPanelLayout centers it, directly above the overview's
    // search entry - two stacked pills of the same shape (issue #2).
    //
    // 'active' on a panel button means its menu is open (panelMenu.js:
    // 174-178) and this button is built without one (panel.js:218), so
    // dropping 'checked' leaves the theme painting hover and focus only -
    // the feedback the issue asks to keep.
    _patchActivitiesChecked() {
        const activities = Main.panel?.statusArea?.activities;
        if (!activities || this._activitiesCheckedPatched)
            return;

        // connectObject tracks both handlers under the button, and those two
        // are the only ones ActivitiesButton registers on Main.overview, so
        // disconnecting by owner takes exactly them.
        Main.overview.disconnectObject(activities);
        activities.remove_style_pseudo_class('checked');

        this._activitiesCheckedPatched = true;
        logTime('_patchActivitiesChecked: overview no longer checks the button');
    }

    _restoreActivitiesChecked() {
        if (!this._activitiesCheckedPatched)
            return;
        this._activitiesCheckedPatched = false;

        const activities = Main.panel?.statusArea?.activities;
        if (!activities)
            return;

        Main.overview.connectObject('showing',
            () => activities.add_style_pseudo_class('checked'),
            activities);
        Main.overview.connectObject('hiding',
            () => activities.remove_style_pseudo_class('checked'),
            activities);
        // The handlers only fire on a transition, and the overview can already
        // be up when this runs.
        if (Main.overview.visible)
            activities.add_style_pseudo_class('checked');

        logTime('_restoreActivitiesChecked');
    }

    // FIXME downstream: DateMenuButton balances the messages indicator with an
    // empty St.Widget (dateMenu.js:871-883). The pad copies the indicator's
    // size and visibility and goes into .clock-display-box on the side away
    // from it, so the dot appearing adds the same width to both ends and the
    // .clock label does not slide. Centered - where upstream puts the clock -
    // that is what the pad is for.
    //
    // _patchPanelLayout docks the clock in _leftBox, which Panel allocates
    // against the start edge of the screen (panel.js:546-551, mirrored under
    // RTL). There the pad has nothing left to balance: it sits between the
    // screen edge and the pill, and every notification pushes the pill inward
    // by the dot's width plus the box's 2px spacing until the dot clears.
    // Dropping the pad leaves the pill anchored and lets the box grow inward,
    // on the indicator's side. Which side that is follows the text direction,
    // so the pad is found by elimination rather than by child index.
    //
    // Ideal upstream fix: tie the pad to the clock actually being centered.
    _detachClockIndicatorPad(dateMenu) {
        if (this._clockIndicatorPad)
            return;

        const box = dateMenu?._clockDisplay?.get_parent();
        const pad = box?.get_children().find(child =>
            child !== dateMenu._clockDisplay && child !== dateMenu._indicator);
        if (!pad)
            return;

        box.remove_child(pad);
        this._clockIndicatorPad = pad;
        logTime('_detachClockIndicatorPad: clock indicator pad removed');
    }

    _reattachClockIndicatorPad(dateMenu) {
        const pad = this._clockIndicatorPad;
        this._clockIndicatorPad = null;
        if (!pad || pad.get_parent())
            return;

        // Index 0 is where _init put it; the pad keeps its size constraint and
        // visibility binding across the detach, so re-inserting is enough.
        dateMenu?._clockDisplay?.get_parent()?.insert_child_at_index(pad, 0);
    }

    _getControls() {
        return Main.overview?._overview?.controls ?? null;
    }

    _getWsDisplay() {
        return this._getControls()?._workspacesDisplay ?? null;
    }

    _isInAppGrid() {
        const controls = this._getControls();
        const params = controls?._stateAdjustment?.getStateTransitionParams?.();
        return params?.finalState === ControlsState.APP_GRID;
    }

    // _spatialEngaged alone is not enough: the overview can transition into the
    // app grid mid-drag, and the layout patches have to yield when it does.
    _spatialLayoutActive() {
        return this._spatialEngaged && !this._isInAppGrid();
    }
}
