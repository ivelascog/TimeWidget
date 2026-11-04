import * as d3 from "d3";
import {throttle} from "throttle-debounce";
import BVH from "./BVH";
import brushTooltipEditable from "./BrushTooltipEditable.js";
import BrushContextMenu from "./BrushContextMenu.js";
import { isValidSnapInterval, snapCoordinate } from "./Snap.js";
import {
  finishSelectionMeasurement,
  PERFORMANCELOG,
  startPerformanceMeasurement,
} from "./PerformanceMonitor.js";

import {
  BrushAggregation,
  BrushModes,
  clampToDomain,
  compareSets,
  coordinateInverter,
  darken,
  isInsideDomain, isInsideExtent,
  log,
} from "./utils";

function brushInteraction({
  ts,
  data,
  element,
  extent = undefined, //Defines the area in which the brush can move ([[[x0, y0], [x1, y1]])
  tooltipTarget,
  contextMenuTarget,
  xPartitions,
  yPartitions,
  x,
  y,
  scaleX,
  scaleY,
  fmtX,
  fmtY,
  brushShadow,
  snapX,
  snapY,
  minBrushSize = 5, // Min size in pixels of brushes
  selectionCallback = () => {}, // (dataSelected, dataNotSelected, hasSelection) => {} Called when selected elements change
  groupsCallback = () => {}, // (groups) => {} Called when information of the groups changes (not the selection made by them)
  changeActiveCoordinatesCallback = () => {}, // (selection) => {} Called when the coordinates of the active brush change.
  activeBrushCallback = () => {}, // (brush) => {} Called when the active Brush changes.
  statusCallback = () => {}, // (status) => {}
}) {
  const hasSnapX = isValidSnapInterval(snapX, scaleX.domain());
  const hasSnapY = isValidSnapInterval(snapY, scaleY.domain());
  const invertX = coordinateInverter(scaleX);
  const invertY = coordinateInverter(scaleY);

  let me = {},
    brushSize,
    brushesGroup,
    brushCount = 0,
    gBrushes,
    tBrushed,
    tUpdateSelection,
      interactionFrame = null,
      pendingBrushUpdate = null,
      pendingSelectionUpdate = false,
    tShowTooltip,
    tSelectionCall,
    brushGroupSelected,
    activeBrush,
    dataSelected,
    dataNotSelected,
    BVH_,
    brushTooltip,
    brushContextMenu,
    brushWithTooltip;

  if (!data) return;

  gBrushes = d3.select(element);
  gBrushes.node().innerHTML = "";

  // A drag can emit many events before the browser has a chance to paint.
  // Keep only the latest state and calculate the selection immediately before
  // that paint. Its callback renders directly, so selection and drawing share
  // this same animation frame.
  tBrushed = scheduleBrushUpdate;
  tUpdateSelection = scheduleSelectionUpdate;
  tShowTooltip = throttle(50, showBrushTooltip);
  tSelectionCall = throttle(50, updateActiveCoordinates);

  dataSelected = new Map();
  dataNotSelected = data;
  brushesGroup = new Map();
  brushCount = 0;
  brushSize = 0;
  let BVHData = data.map((d) => {
    let polyline = d[1].map((d) => [scaleX(x(d)), scaleY(y(d))]);
    return [d[0], polyline];
  });

  BVH_ = BVH({
    data: BVHData,
    xPartitions,
    yPartitions,
  });

  brushTooltip = brushTooltipEditable({
    fmtX,
    fmtY,
    target: tooltipTarget,
    margin: { top: ts.margin.top, left: ts.margin.left },
    bounds: extent,
    callback: onTooltipChange,
  });

  brushContextMenu = BrushContextMenu({
    target: contextMenuTarget,
    callback: onContextMenuChange,
  });

  function onTooltipChange([[x0, y0], [x1, y1]]) {
    y0 = +y0;
    y1 = +y1;
    if (scaleX.domain()[0] instanceof Date) {
      let timeParse = d3.utcParse(fmtX);
      x0 = timeParse(x0);
      x1 = timeParse(x1);
      if (!x0 || !x1) return;
    } else {
      x0 = +x0;
      x1 = +x1;
    }
    me.moveBrush(brushWithTooltip, [
      [x0, y0],
      [x1, y1],
    ]);
  }

  function onContextMenuChange(mode, aggregation, not, brush) {
    brush[1].mode = mode;
    brush[1].aggregation = aggregation;
    brush[1].negate = not;
    updateBrush(brush);
    brushFilter();
    drawBrushes();
  }

  const onBrushStart = (e, brushObject) => {
    if (e.sourceEvent === undefined) return;
    log("💡  onBrushStart", brushObject, arguments.length);
    if (!brushObject || !brushObject.length) {
      // TODO
      log("🚫 ERRROR onBrushStart called with no or wrong brush", brushObject);
      return;
    }

    // if (!brushObject[1].selection) {
    //   log("👁️ brushStart, selection is null, not doing anything ");
    //   return;
    // }
    const [id, brush] = brushObject;

    // Geometry is needed for drag deltas even when collision updates are deferred.
    // Seed it from the start event before any movement reads the previous corners.
    if (e.selection) {
      brush.selection = snapSelectionPixels(e.selection);
      brush.selectionDomain = getSelectionDomain(brush.selection);
    }

    // call when the user starts interacting with a timeBox
    // If the user is creating a new TimeBox, modify the group to which the timeBox belongs.
    if (id === brushCount - 1) {
      brushSize++;
      changeBrushOfGroup([id, brush], brushGroupSelected);
      brushesGroup.get(brushGroupSelected).isEnable = true;
      activeBrush = [id, brush];
      activeBrushCallback(activeBrush);
      drawBrushes();
    }
    if (ts.autoUpdate) {
      tBrushed(e, [id, brush]);
    }
  };

  function onBrushEnd({ selection, sourceEvent }, brush) {
    if (sourceEvent === undefined) return;
    if (selection) {
      selection = snapSelectionPixels(selection);
      let [[x0, y0], [x1, y1]] = selection;
      if (
        Math.abs(x0 - x1) < minBrushSize &&
        Math.abs(y0 - y1) < minBrushSize
      ) {
        // Remove brush smaller than 5px
        cancelPendingInteraction();
        removeBrush(brush);
      } else if (!ts.autoUpdate) {
        // update manually if not autoupdate with brushed event.
        if (brush[1].isSelected) {
          updateSelection();
        } else {
          brushed({ selection, sourceEvent }, brush);
        }
      } else {
        // Do not leave the final pointer position waiting for another frame.
        flushBrushUpdate({selection, sourceEvent}, brush);
      }
    } else {
      cancelPendingInteraction();
      removeBrush(brush);
    }
    if (brush[0] === brushCount - 1) newBrush(); // If the user has just created a new TimeBox, prepare the next one so that it can be created.

    drawBrushes();
  }

  // Call newBrush with an initial Selection to create the brush on initial selection
  function newBrush(
    mode = BrushModes.Intersect,
    aggregation = BrushAggregation.And,
    brushGroup = brushGroupSelected,
    brushinitialSelection = undefined
  ) {
    // Create the brush
    let brush = d3.brush().on("start", onBrushStart);

    // Add the new brush to the group
    brushesGroup
      .get(brushGroup)
      .brushes.set(
        brushCount,
        generateBrush(
          brush,
          mode,
          aggregation,
          brushGroup,
          null,
          null,
          brushinitialSelection
        )
      );
    let brushObject = [
      brushCount,
      brushesGroup.get(brushGroupSelected).brushes.get(brushCount),
    ];
    brush.on("brush.move", (event) => {
      if (!canMoveSelectedBrushes(event)) {
        event = adjustSelectedBrushes(event);
      }

      moveSelectedBrushes(event, brushObject);
      tSelectionCall(event, brushObject);
      if (ts.autoUpdate) tBrushed(event, brushObject);
      if (ts.showBrushTooltip) tShowTooltip(event, brushObject);
    });
    brush.on("end", onBrushEnd);
    if (extent) brush.extent(extent);

    brushCount++;
  }

  function getSelectionDomain(selection) {
    // A scale/invert round trip can lose 1 ms at midnight. Restore the
    // exact snap coordinates before storing, displaying or querying them.
    return snapSelectionDomain(
      selection.map(([x, y]) => [invertX(x), invertY(y)])
    );
  }

  function getSelectionPixels(selectionDomain) {
    return selectionDomain.map(([x, y]) => [scaleX(x), scaleY(y)]);
  }

  function snapSelectionDomain(selection) {
    return selection.map(([xValue, yValue]) => [
      hasSnapX
          ? snapCoordinate(xValue, snapX, scaleX.domain())
          : xValue,
      hasSnapY
          ? snapCoordinate(yValue, snapY, scaleY.domain())
          : yValue,
    ]);
  }

  function snapSelectionPixels(selection) {
    return getSelectionPixels(getSelectionDomain(selection));
  }

  function scheduleInteractionFrame() {
    if (interactionFrame !== null) return;
    interactionFrame = window.requestAnimationFrame(() => {
      interactionFrame = null;

      const update = pendingBrushUpdate;
      pendingBrushUpdate = null;

      if (pendingSelectionUpdate) {
        pendingSelectionUpdate = false;
        updateSelection();
        // The group update already processes a Shift-selected trigger.
        if (update && update.brush[1].isSelected) return;
      }

      if (update) brushed(update.event, update.brush);
    });
  }

  function scheduleBrushUpdate(event, brush) {
    pendingBrushUpdate = {event, brush};
    scheduleInteractionFrame();
  }

  function scheduleSelectionUpdate() {
    pendingSelectionUpdate = true;
    scheduleInteractionFrame();
  }

  function flushBrushUpdate(event, brush) {
    pendingBrushUpdate = {event, brush};
    if (interactionFrame !== null) {
      window.cancelAnimationFrame(interactionFrame);
      interactionFrame = null;
    }
    pendingSelectionUpdate = false;
    const update = pendingBrushUpdate;
    pendingBrushUpdate = null;
    brushed(update.event, update.brush);
  }

  function cancelPendingInteraction() {
    pendingBrushUpdate = null;
    pendingSelectionUpdate = false;
    if (interactionFrame !== null) {
      window.cancelAnimationFrame(interactionFrame);
      interactionFrame = null;
    }
  }

  // Update brush intersections when moved
  function brushed({ selection, sourceEvent }, brush) {
    //log("brushed", brush, arguments);
    if (!brush[1]) {
      log("**🚫 ERROR brushed called without a brush[1]", brush);
      return;
    }

    // dont execute this method when move brushes programmatically (sourceEvent === null) or when there is no selection
    if (sourceEvent === undefined || !selection) return;
    selection = snapSelectionPixels(selection);
    const measurement = PERFORMANCELOG ? startPerformanceMeasurement() : null;
    //log("brushed", brush);
    brush[1].selection = selection;
    brush[1].selectionDomain = getSelectionDomain(selection); // Calculate the selection coordinates in data domain
    if (updateBrush(brush)) {
      //Update intersections with modified brush
      brushFilter(measurement);
    }
  }

  function brushFilter(measurement = null) {
    dataNotSelected = [];
    dataSelected = new Map();
    brushesGroup.forEach((d, key) => dataSelected.set(key, []));

    if (brushSize > 0) {
      for (let d of data) {
        let isSelected = false;
        for (let [groupId, brushGroup] of brushesGroup.entries()) {
          if (intersectGroup(d, brushGroup.brushes)) {
            dataSelected.get(groupId).push(d);
            isSelected = true;
          }
        }
        if (!isSelected) {
          dataNotSelected.push(d);
        }
      }
    } else {
      dataNotSelected = data;
    }

    finishSelectionMeasurement(measurement);
    selectionCallback(
        dataSelected,
        dataNotSelected,
        brushSize !== 0,
        measurement
    );
  }

  function removeBrush([id, brush]) {
    brushSize--;
    brushesGroup.get(brush.group).brushes.delete(id);
    if (activeBrush && activeBrush[0] === id) {
      activeBrush = null;
      activeBrushCallback(null);
    }

    drawBrushes();
    brushFilter();
    updateStatus();
    brushTooltip.__hide();
  }

  function updateStatus() {
    // TODO
    statusCallback();
  }

  function updateGroups() {
    groupsCallback(brushesGroup);
  }

  function updateActiveCoordinates({ selection }, brush = activeBrush) {
    if (!activeBrush || !brush || brush[0] !== activeBrush[0]) return;
    selection = snapSelectionPixels(selection);
    let selectionDomain = getSelectionDomain(selection);
    changeActiveCoordinatesCallback(selectionDomain);
  }

  // Calculates whether a line intersects a complete brushGroup.
  function intersectGroup(data, group) {
    if (group.size === 0) return false;

    // If the group only have a 1 uninitialized brush not have intersection
    if (group.size === 1 && !group.values().next().value.intersections)
      return false;

    let intersect = true;
    let anyAnd = false;
    for (const brush of group.values())
      if (brush.intersections) {
        //initialize brush only
        switch (brush.aggregation) {
          case BrushAggregation.And:
            intersect = intersect && brush.intersections.has(data[0]);
            anyAnd = true;
            break;
          case BrushAggregation.Or:
            if (brush.intersections.has(data[0])) return true;
        }
      }
    return intersect && anyAnd;
  }

  // Update the intersection of all selected brushes
  function updateSelection() {
    const measurement = PERFORMANCELOG ? startPerformanceMeasurement() : null;
    let someUpdate = false;
    for (const brushGroup of brushesGroup.values()) {
      for (const brush of brushGroup.brushes) {
        if (brush[1].isSelected) {
          let update = updateBrush(brush); //avoid lazy evaluation
          someUpdate = someUpdate || update;
        }
      }
    }
    if (someUpdate) {
      brushFilter(measurement);
    }
  }

  function moveBrush([brushId, brush], distX, distY) {
    let [[x0, y0], [x1, y1]] = brush.selection;
    x0 += distX;
    x1 += distX;
    y0 += distY;
    y1 += distY;
    let selection = [
      [x0, y0],
      [x1, y1],
    ];
    if (hasSnapX || hasSnapY) {
      selection = snapSelectionPixels(selection);
    }
    let d3Brush = gBrushes.selectAll("#brush-" + brushId);
    d3Brush.call(brush.brush.move, selection);
    brush.selection = selection;

    updateCirclesSelected(d3Brush,brush);
    brush.selectionDomain = getSelectionDomain(brush.selection);
  }

  function canMoveSelectedBrushes({ selection, sourceEvent, target }) {
    // Programmatic and empty events do not represent a user movement.
    if (sourceEvent === undefined || !selection || !extent) return true;

    let triggerId;
    let triggerBrush;
    const selectedBrushes = [];

    for (const brushGroup of brushesGroup.values()) {
      for (const brushEntry of brushGroup.brushes) {
        const [brushId, brush] = brushEntry;
        if (brush.brush === target) {
          triggerId = brushId;
          triggerBrush = brush;
        }
        if (brush.isSelected && brush.selection) {
          selectedBrushes.push(brushEntry);
        }
      }
    }

    if (!triggerBrush || !triggerBrush.isSelected) return true;

    if (hasSnapX || hasSnapY) selection = snapSelectionPixels(selection);

    const distX = selection[0][0] - triggerBrush.selection[0][0];
    const distY = selection[0][1] - triggerBrush.selection[0][1];

    return selectedBrushes.every(([brushId, brush]) =>
      isInsideExtent(
        brushId === triggerId
          ? selection
          : brush.selection.map(([x, y]) => [x + distX, y + distY]),
        extent
      )
    );
  }

  function adjustSelectedBrushes(event) {
    let {selection, sourceEvent, target} = event;
    if (sourceEvent === undefined || !selection || !extent) return event;

    let triggerId;
    let triggerBrush;
    const selectedBrushes = [];

    for (const brushGroup of brushesGroup.values()) {
      for (const brushEntry of brushGroup.brushes) {
        const [brushId, brush] = brushEntry;
        if (brush.brush === target) {
          triggerId = brushId;
          triggerBrush = brush;
        }
        if (brush.isSelected && brush.selection) {
          selectedBrushes.push(brushEntry);
        }
      }
    }

    if (hasSnapX || hasSnapY) selection = snapSelectionPixels(selection);

    const [[extentX0, extentY0], [extentX1, extentY1]] = extent;
    const minX = Math.min(extentX0, extentX1);
    const maxX = Math.max(extentX0, extentX1);
    const minY = Math.min(extentY0, extentY1);
    const maxY = Math.max(extentY0, extentY1);
    const distX = selection[0][0] - triggerBrush.selection[0][0];
    const distY = selection[0][1] - triggerBrush.selection[0][1];
    const candidateSelections = selectedBrushes.map(([brushId, brush]) =>
        brushId === triggerId
            ? selection
            : brush.selection.map(([x, y]) => [x + distX, y + distY])
    );
    const groupMinX = Math.min(...candidateSelections.flatMap(
        (candidate) => candidate.map(([x]) => x)
    ));
    const groupMaxX = Math.max(...candidateSelections.flatMap(
        (candidate) => candidate.map(([x]) => x)
    ));
    const groupMinY = Math.min(...candidateSelections.flatMap(
        (candidate) => candidate.map(([, y]) => y)
    ));
    const groupMaxY = Math.max(...candidateSelections.flatMap(
        (candidate) => candidate.map(([, y]) => y)
    ));

    let correctionX = 0;
    let correctionY = 0;
    if (groupMinX < minX) {
      correctionX = minX - groupMinX;
    } else if (groupMaxX > maxX) {
      correctionX = maxX - groupMaxX;
    }
    if (groupMinY < minY) {
      correctionY = minY - groupMinY;
    } else if (groupMaxY > maxY) {
      correctionY = maxY - groupMaxY;
    }

    const adjustedSelection = selection.map(([x, y]) => [
      x + correctionX,
      y + correctionY,
    ]);

    // Keep the current event and the rendered trigger brush in sync. The
    // programmatic brush.move emits an event without sourceEvent, so it does
    // not start another multi-selection movement.
    event.selection[0][0] = adjustedSelection[0][0];
    event.selection[0][1] = adjustedSelection[0][1];
    event.selection[1][0] = adjustedSelection[1][0];
    event.selection[1][1] = adjustedSelection[1][1];
    //Recoloca el Brush en la posicion adecauda.
    gBrushes
      .selectAll("#brush-" + triggerId)
      .call(triggerBrush.brush.move, adjustedSelection);

    return event;
  }

  // Move all selected brushes the same amount of the triggerBrush
  function moveSelectedBrushes({ selection, sourceEvent }, trigger) {
    // dont execute this method when move brushes programmatically
    if (sourceEvent === undefined) return;
    if (!Array.isArray(trigger) || trigger.length !== 2) {
      log(
        "👁️ moveSelectedBrushes called without array trigger returning",
        trigger
      );
      return;
    }
    const [triggerId, triggerBrush] = trigger;

    if (!selection) return;

    if (hasSnapX || hasSnapY) {
      selection = snapSelectionPixels(selection);
      gBrushes
        .selectAll("#brush-" + triggerId)
        .call(triggerBrush.brush.move, selection);
    }

    let [[x0, y0]] = selection;
    let distX = x0 - triggerBrush.selection[0][0];
    let distY = y0 - triggerBrush.selection[0][1];
    triggerBrush.selection = selection;
    triggerBrush.selectionDomain = getSelectionDomain(selection);
    updateCirclesSelected(
      gBrushes.selectAll("#brush-" + triggerId),
      triggerBrush
    );
    // Activation alone must not move or constrain the multiple selection.
    if (!triggerBrush.isSelected) return;

    for (const brushGroup of brushesGroup.values()) {
      for (const [brushId, brush] of brushGroup.brushes) {
        if (brush.isSelected && !(triggerId === brushId)) {
          moveBrush([brushId, brush], distX, distY, brushId);
        }
      }
    }

    if (ts.autoUpdate) {
      tUpdateSelection();
    }
  }

  // Calculate the intersection of one brush with all the lines. Returns true if any changes have been made
  function updateBrush([brushId, brush]) {
    let [[x0, y0], [x1, y1]] = brush.selection;
    let newIntersections = null;
    // TODO Another form to do that is to asing the brush the function to calculate the intersection. It would make the code shorter, but I think less readable.
    switch (brush.mode) {
      case BrushModes.Intersect:
        newIntersections = BVH_.intersect(x0, y0, x1, y1);
        break;
      case BrushModes.Contains:
        newIntersections = BVH_.contains(x0, y0, x1, y1);
        break;
      default:
        newIntersections = BVH_.intersect(x0, y0, x1, y1);
        log(
          "🚫 ERROR The method elected to compute the selection are not support, using default intersection instead "
        );
    }

    if (brush.negate) {
      let allKeys = new Set(data.map(d => d[0]));
      for (const key of newIntersections) {
        allKeys.delete(key);
      }
      newIntersections = allKeys;
    }

    let updated = !compareSets(newIntersections, brush.intersections);
    brush.intersections = newIntersections;

    return updated;
  }

  function selectBrush(brush) {
    brush[1].isSelected = !brush[1].isSelected;
    updateGroups();
    activeBrushCallback(activeBrush);
  }

  function deselectAllBrushes() {
    for (let brushGroup of brushesGroup.values()) {
      for (let brush of brushGroup.brushes) {
        brush[1].isSelected = false;
      }
    }
    activeBrush = null;
    activeBrushCallback(null);
  }

  function getUnusedIdBrushGroup() {
    let keys = Array.from(brushesGroup.keys()).sort();
    let lastKey = -1;

    for (let key of keys) {
      if (lastKey + 1 !== key) {
        break;
      }
      lastKey++;
    }

    lastKey++;
    return lastKey;
  }

  function brushShadowIfActive(d) {
    return activeBrush && d[0] === activeBrush[0] ? brushShadow : "";
  }

  function showBrushTooltip({ selection, sourceEvent }, brush) {
    if (!selection || sourceEvent === undefined) return;

    selection = snapSelectionPixels(selection);

    let selectionInverted = getSelectionDomain(selection);

    brushWithTooltip = brush;
    brushTooltip.__update({
      selection: selectionInverted,
      selectionPixels: selection,
    });
  }

  function updateCirclesSelected(d3Brush,brushValue) {
    let selectedCircles = [];
    if (brushValue.isSelected) {
      let padding = 10;
      selectedCircles = [{
        x: brushValue.selection[0][0] + padding,
        y: brushValue.selection[0][1] + padding
      },
        {
          x: brushValue.selection[1][0] - padding,
          y: brushValue.selection[1][1] - padding
        },
        {
          x: brushValue.selection[0][0] + padding,
          y: brushValue.selection[1][1] - padding
        },
        {
          x: brushValue.selection[1][0] - padding,
          y: brushValue.selection[0][1] + padding
        }];
    }

    d3Brush
        .selectAll(".circle")
        .data(selectedCircles)
        .join("circle")
        .attr("class", "circle")
        .attr("cx", (d) => d.x)
        .attr("cy", (d) => d.y)
        .attr("r", "4px")
        .attr("fill", darken(computeColor(brushValue.group)))
        .attr("fill-opacity", 0.5);
  }

// Called by drawBrushes
  function drawOneBrush(d) {
    const brushValue = d[1];
    const brushElement = d3.select(this);

    brushElement
      .selectAll(".selection")
      .style("outline", "-webkit-focus-ring-color solid 0px")
      .style("fill", computeColor(brushValue.group))
      .style(
        "stroke-width",
        brushValue.group === brushGroupSelected ? "2px" : "0.5px"
      )
      .style("stroke-dasharray", brushValue.mode === BrushModes.Intersect ? "4" : "")
      .style("stroke", darken(computeColor(brushValue.group)))
      .style("outline-color", darken(computeColor(brushValue.group)))
      .style("fill", computeColor(brushValue.group))
      .on("mousedown", (sourceEvent) => {
        if (
          sourceEvent.button !== 0 ||
          (activeBrush && activeBrush[0] === d[0])
        ) return;

        // A press activates an inactive TimeBox for both a click and a drag.
        // Pressing an already active TimeBox leaves its state unchanged.
        activeBrush = d;
        activeBrushCallback(activeBrush);
        updateActiveCoordinates(
          { selection: brushValue.selection },
          activeBrush
        );
        gBrushes
          .selectAll(".brush")
          .style("-webkit-filter", brushShadowIfActive)
          .style("filter", brushShadowIfActive);
      })
      .on("click", (sourceEvent) => {
        if (sourceEvent.button === 0 && sourceEvent.shiftKey) {
          selectBrush(d);
          drawBrushes();
        }
      })
      .on("contextmenu", (sourceEvent) => {
        sourceEvent.preventDefault();
        let px = brushValue.selection[0][0];
        let py = brushValue.selection[0][1];
        brushContextMenu.__show(
          brushValue.mode,
          brushValue.aggregation,
          brushValue.negate,
          px,
          py,
          d
        );
      });

    updateCirclesSelected(d3.select(this), brushValue);

    d3.select(this)
          .selectAll(".handle--w, .handle--e")
          .style(
              "fill",
              brushValue.aggregation === BrushAggregation.Or
                  ? darken(computeColor(brushValue.group))
                  : "none"
          )
          .style("opacity", 0.4);

    d3.select(this)
        .selectAll(".handle--n, .handle--s")
        .style("fill", brushValue.negate ? "red" : "none")
        .style("opacity", 0.4);

    d3.select(this)
        .selectAll("title")
        .data([0]) // hack to create the title only once used instead of .append("title")
        .join("title")
        .text(
            `Mode: ${
                brushValue.mode === BrushModes.Contains ? "Contains" : "Intersect"
            }\nAggregation: ${
                brushValue.aggregation === BrushAggregation.And ? "And" : "Or"
            }\nRight click for options`
        );

    if (ts.showBrushTooltip) {
      brushElement
        .selectAll(":not(.overlay)")
        .on("mouseenter.tooltip", brushTooltip.__cancelAutoHide)
        .on("mouseleave.tooltip", brushTooltip.__scheduleAutoHide)
        .on("mousemove", (sourceEvent) => {
          let selection = brushValue.selection;
          showBrushTooltip({ selection, sourceEvent }, d);
        });
    }
  }

  function selectBrushGroup(id) {
    if (brushGroupSelected === id) return;

    let oldBrushGroupSelected = brushesGroup.get(brushGroupSelected);
    oldBrushGroupSelected.isActive = false;
    deselectAllBrushes();

    brushesGroup.get();
    brushGroupSelected = id;
    brushesGroup.get(id).isActive = true;
    brushesGroup.get(id).isEnable = true;
    drawBrushes();
  }

  function computeColor(groupId) {
    return ts.brushesColorScale(groupId);
  }

  // Change one brush to a new BrushGroup
  function changeBrushOfGroup([brushId, brush], newBrushGroupId) {
    brushesGroup.get(brush.group).brushes.delete(brushId);
    brush.group = newBrushGroupId;
    brushesGroup.get(newBrushGroupId).brushes.set(brushId, brush);
  }

  function drawBrushes() {
    let brushes = [];
    brushesGroup.forEach(
      (d) => (brushes = brushes.concat(Array.from(d.brushes)))
    );
    brushes.sort((a, b) => d3.descending(a[0], b[0]));

    const brushesSelection = gBrushes
      .selectAll(".brush")
      .data(brushes, (d) => d[0])
      .join("g")
      .attr("class", "brush")
      .attr("id", ([id]) => "brush-" + id)
      .each(function ([, brush]) {
        // Actually create the d3 brush
        return d3.select(this).call(brush.brush);
      })
      .style("-webkit-filter", brushShadowIfActive)
      .style("filter", brushShadowIfActive)
      .style("display", (d) =>
        brushesGroup.get(d[1].group).isEnable ? "" : "none"
      ) // Hide brushes when their group is not enabled
      .style("pointer-events", (d) =>
        d[1].group === brushGroupSelected ? "all" : "none"
      ) // disable interaction with not active brushes.
      .each(drawOneBrush);

    brushesSelection.each(function (d) {
      d3.select(this)
        .selectAll(".overlay")
        .style("pointer-events", () => {
          return brushCount - 1 === d[0] ? "all" : "none";
        });
    });

    brushesSelection.each(function ([id, brush]) {
      // Are we creating a brush for a predefined filter?
      if (brush.initialSelection) {
        log("🎉 setting initial selection", brush.initialSelection);

        // Update brushColor
        d3.select(this)
          .selectAll(".selection")
          .style("stroke", darken(computeColor(brush.group)))
          .style("outline-color", darken(computeColor(brush.group)))
          .style("fill", computeColor(brush.group));

        // // if so set the new brush programmatically, and delete the initial selection
        me.moveBrush([id, brush], brush.initialSelection);
        // d3.select(this).call(
        //   brush.brush.move,
        //   // [[52, 254], [237, 320]]
        //   // convert to pixels
        //   brush.initialSelection.map(([px, py]) => [scaleX(px), scaleY(py)])
        // );
        brush.initialSelection = undefined;
      }
    });
  }

  me.updateBrushGroupName = function (id, name) {
    brushesGroup.get(id).name = name;
    updateGroups();
    updateStatus();
  };

  me.addBrushGroup = function () {
    let newId = getUnusedIdBrushGroup();
    let brushGroup = {
      isEnable: true,
      isActive: false,
      name: "Group " + (newId + 1),
      brushes: new Map(),
    };

    brushesGroup.set(newId, brushGroup);
    dataSelected.set(newId, []);
    selectBrushGroup(newId);

    selectionCallback(dataSelected, dataNotSelected, brushSize !== 0);
    updateStatus();
    updateGroups();
  };

  me.duplicateBrushGroup = function (sourceId = brushGroupSelected) {
    const source = brushesGroup.get(sourceId);
    if (!source) return;
    const payload = cloneBrushGroupPayload(source);
    if (payload.brushes.length === 0) {
      me.addBrushGroup(); // nothing committed → behave like Add Group
      return;
    }
    const before = new Set(brushesGroup.keys());
    me.addFilters([payload], false); // appends a new group, materializes copied brushes
    const newId = [...brushesGroup.keys()].find((k) => !before.has(k));
    if (newId !== undefined) selectBrushGroup(newId);
    updateStatus();
    updateGroups();
  };

  me.changeBrushGroupState = function (id, newState) {
    if (brushesGroup.get(id).isEnable === newState) return; //same state so no update needed

    brushesGroup.get(id).isEnable = newState;

    if (!newState) {
      // Hide tooltip if it was in a brush of that group.
      if (activeBrush && activeBrush[1].group === id) {
        brushTooltip.__hide();
        activeBrush = null;
        activeBrushCallback(null);
      }
    }

    drawBrushes();
    updateStatus();
    updateGroups();
  };

  me.selectBrushGroup = function (id) {
    selectBrushGroup(id);
    updateStatus();
    updateGroups();
  };

  me.getBrushesGroupSize = function () {
    return brushesGroup.size;
  };

  me.removeBrushGroup = function (id) {
    if (brushesGroup.size <= 1) return;

    let itKeys = brushesGroup.keys();
    let newId = itKeys.next().value;
    newId = newId === id ? itKeys.next().value : newId;

    let brushGroupToDelete = brushesGroup.get(id);

    for (let [id, brush] of brushGroupToDelete.brushes.entries()) {
      // delete all brushes of the group to be deleted, except the brush prepared to create a new timeBox
      if (brush.selection !== null) {
        removeBrush([id, brush]);
      } else {
        // Change the brush prepared to create a new timeBox to another group
        brush.group = newId;
        brushesGroup.get(newId).brushes.set(id, brush);
        brushGroupToDelete.brushes.delete(id);
      }
    }

    // Select new active group if needed
    if (brushGroupSelected === id) {
      brushesGroup.get(newId).isActive = true;
      brushGroupSelected = newId;
    }

    brushesGroup.delete(id);

    drawBrushes();
    updateStatus();
    updateGroups();
  };

  me.getEnableGroups = function () {
    let enable = new Set();
    brushesGroup.forEach((d, id) => {
      if (d.isEnable) {
        enable.add(id);
      }
    });
    return enable;
  };

  me.getBrushesGroup = function () {
    //return brushesGroup;

    // Return a copy of brushesGroups without the uninitialized brushes
    let filterBrushesGroup = new Map();

    // Deep copy
    brushesGroup.forEach((g, gId) => {
      let o = Object.assign({}, g);
      o.brushes = new Map(g.brushes);
      filterBrushesGroup.set(gId, o);
    });

    filterBrushesGroup.forEach((group) => {
      group.brushes.forEach((brush, brushId) => {
        if (brush.selection === null) group.brushes.delete(brushId);
      });
    });
    return filterBrushesGroup;
  };

  me.getBrushGroupSelected = function () {
    return brushGroupSelected;
  };

  me.removeActiveBrush = function () {
    if (activeBrush) removeBrush(activeBrush);
  };

  me.getActiveBrush = function () {
    return activeBrush;
  };

  me.hasSelection = function () {
    return brushSize !== 0;
  };

  me.deactivateBrush = function () {
    if (activeBrush) {
      activeBrush = null;
      drawBrushes();
      activeBrushCallback(activeBrush);
    }
  };

  me.changeActiveBrushMode = function (brushMode) {
    activeBrush.mode = brushMode;
    updateBrush(activeBrush);
  };

  me.changeActiveBrushAggregation = function (brushAggregation) {
    activeBrush.aggregation = brushAggregation;
    brushFilter();
  };

  me.moveBrush = function (
    [brushID, brushValue],
    selection,
    moveSelection = false
  ) {
    let [[x0, y0], [x1, y1]] = selection;
    //Domain coordinates
    let minX = scaleX.domain()[0];
    let maxX = scaleX.domain()[1];
    let minY = scaleY.domain()[0];
    let maxY = scaleY.domain()[1];

    x0 = Math.max(x0, minX);
    x1 = Math.min(x1, maxX);
    y0 = Math.min(y0, maxY);
    y1 = Math.max(y1, minY);

    // if the X axis is a Date return to Date after clamping
    if (minX instanceof Date) {
      x0 = new Date(x0);
      x1 = new Date(x1);
    }

    if (x0 > x1) {
      [x0, x1] = [x1, x0];
    }

    if (y0 < y1) {
      [y0, y1] = [y1, y0];
    }

    [[x0, y0], [x1, y1]] = snapSelectionDomain([
      [x0, y0],
      [x1, y1],
    ]);

    let x0p = scaleX(x0);
    let x1p = scaleX(x1);
    let y0p = scaleY(y0);
    let y1p = scaleY(y1);

    //log("moveBrush", brushID, brushValue, arguments[1]);
    gBrushes.selectAll("#brush-" + brushID).call(brushValue.brush.move, [
      [x0p, y0p],
      [x1p, y1p],
    ]);

    selection = [
      [x0p, y0p],
      [x1p, y1p],
    ];
    let selectionDomain = [
      [x0, y0],
      [x1, y1],
    ];

    let sourceEvent = new Event("move"); // fake event to be able to call brushed programmatically
    if (moveSelection && brushValue.isSelected) {
      moveSelectedBrushes({ selection, sourceEvent }, [brushID, brushValue]);
    } else {
      brushed({ selection, sourceEvent }, [brushID, brushValue]);
      updateCirclesSelected(
        gBrushes.selectAll("#brush-" + brushID),
        brushValue
      );
      brushTooltip.__update({
        selection: selectionDomain,
        selectionPixels: selection,
      });
    }
  };

  me.moveActiveBrush = function (
    [[x0, y0], [x1, y1]],
    moveSelection = false
  ) {
    //log("Move active brush", activeBrush);
    if (!activeBrush) {
      log(
        "🚫 ERROR moveActiveBrush called but activeBrush is falsy ",
        activeBrush
      );
      return;
    }

    me.moveBrush(
      activeBrush,
      [
        [x0, y0],
        [x1, y1],
      ],
      moveSelection
    );
  };

  function processFilters(filters) {
    let processedFilters = [];
    for (let i = 0; i < filters.length; ++i) {
      let filter = filters[i];
      let processedFilter = generateFilter({
        mode: Object.prototype.hasOwnProperty.call(filter, "mode") ? filter.mode : null,
        aggregation: Object.prototype.hasOwnProperty.call(filter, "aggregation")
          ? filter.aggregation
          : null,
        selectionPixels: Object.prototype.hasOwnProperty.call(filter, "selectionPixels")
          ? filter.selectionPixels
          : null,
        selectionDomain: Object.prototype.hasOwnProperty.call(filter, "selectionDomain")
          ? filter.selectionDomain
          : null,
      });
      processedFilters.push(processedFilter);
    }
    return processedFilters;
  }

  function generateFilter({
    groupId,
    selectionDomain,
    selectionPixels,
    mode,
    aggregation,
  }) {
    return {
      groupId: groupId,
      selectionDomain: selectionDomain,
      selectionPixels: selectionPixels,
      mode: mode ? mode : BrushModes.Intersect,
      aggregation: aggregation ? aggregation : BrushAggregation.And,
    };
  }

  function generateBrush(
    brush,
    mode,
    aggregation,
    group,
    selection,
    selectionDomain,
    initialSelection
  ) {
    return {
      brush: brush,
      intersections: null,
      mode: mode,
      aggregation: aggregation,
      negate: false,
      isSelected: false,
      group: group,
      selection: selection,
      selectionDomain: selectionDomain,
      initialSelection: initialSelection,
    };
  }
  me.invertQuery = function (brushGroup) {
    const groupBrushes = brushesGroup.get(brushGroup).brushes;
    const selectedBrushes = new Map(
      Array.from(groupBrushes).filter(([, brush]) =>
        brush.selection && brush.isSelected
      )
    );

    const brushes = selectedBrushes.size > 0 ? selectedBrushes : groupBrushes;
    const measurement = PERFORMANCELOG ? startPerformanceMeasurement() : null;
    let miny = Number.MAX_VALUE;
    let maxy = Number.MIN_VALUE;
    brushes.forEach((brush) => {
      if (!brush.selection) return;
      miny = Math.min(brush.selection[0][1], miny);
      maxy = Math.max(brush.selection[1][1], maxy);
    });
    let midPointQuery = (maxy - miny) / 2 + miny;
    brushes.forEach((brush, brushId) => {
      if (!brush.selection) return;
      let brushHeight = brush.selection[1][1] - brush.selection[0][1];
      let brushMidPoint = brushHeight / 2 + brush.selection[0][1];
      let distY = midPointQuery - brushMidPoint;
      moveBrush([brushId, brush], 0, distY * 2);
      updateBrush([brushId, brush]);
    });

    brushFilter(measurement);
  };

  me.invertQuerySelectedGroup = function () {
    me.invertQuery(brushGroupSelected);
  };

  me.addFilters = function (filters, wipeAll = false) {
    if (filters instanceof Map) {
      filters = Array.from(filters.values());
      filters.forEach((f) => (f.brushes = Array.from(f.brushes.values())));
    }

    if (filters.length === 0) return;

    if (wipeAll) {
      brushesGroup.clear();
    } else {
      // Remove the brush prepared to generate new TimeBox. Will be added later.
      brushesGroup.forEach((group) => {
        group.brushes.forEach((brush, id) => {
          if (!brush.selection) group.brushes.delete(id);
        });
      });
    }

    for (let group of filters) {
      let groupId = getUnusedIdBrushGroup();
      let brushGroup = {
        isEnable: group.isEnable ? group.isEnable : true,
        isActive: group.isActive ? group.isActive : false,
        name: group.name,
        brushes: new Map(),
      };
      brushesGroup.set(groupId, brushGroup);
      dataSelected.set(groupId, []);

      for (const brush of group.brushes) {
        if (!isInsideDomain(brush.selectionDomain, scaleX, scaleY)) {
          brush.selectionDomain = clampToDomain(brush.selectionDomain, scaleX.domain(), scaleY.domain());
        }
        // Clamping can squash a brush that only partly overlaps the new domain
        // down to (or below) the minimum interactive size. Grow it back off the
        // edge it is pinned against, so it stays grabbable.
        let [[x0, y0], [x1, y1]] = getSelectionPixels(brush.selectionDomain);
        let resized = false;
        if (Math.abs(x0 - x1) < minBrushSize) {
          if (x0 === 0) {
            x1 = x0 + minBrushSize;
          } else {
            x0 = x1 - minBrushSize;
          }
          resized = true;
        }
        if (Math.abs(y0 - y1) < minBrushSize) {
          if (y0 === 0) {
            y1 = y0 + minBrushSize;
          } else {
            y0 = y1 - minBrushSize;
          }
          resized = true;
        }
        if (resized) {
          brush.selectionDomain = getSelectionDomain([
            [x0, y0],
            [x1, y1],
          ]);
        }

        newBrush(brush.mode, brush.aggregation, groupId, brush.selectionDomain);
        brushSize++; // The brushSize will not be increased in onStartBrush
        // because the last brush added will be the one set for a new Brush.
      }
    }

    newBrush(); // Add another brush that handle the possible new TimeBox

    brushFilter();
    drawBrushes();
  };

  me.drawBrushes = function () {
    drawBrushes();
  };

  // add brush group without func to avoid callback
  let newId = getUnusedIdBrushGroup();
  let brushGroup = {
    isEnable: true,
    isActive: true,
    name: "Group " + (newId + 1),
    brushes: new Map(),
  };

  brushesGroup.set(newId, brushGroup);
  dataSelected.set(newId, []);
  brushGroupSelected = newId;
  brushesGroup.get(newId).isEnable = true;

  newBrush();
  drawBrushes();

  return me;
}

// Pure: build the payload that me.addFilters() consumes, from a brush group's
// committed brushes (those with a non-null selection). No d3/DOM references.
export function cloneBrushGroupPayload(group, { suffix = " (copy)" } = {}) {
  const brushes = [];
  if (group && group.brushes) {
    for (const brush of group.brushes.values()) {
      if (brush.selection !== null && brush.selectionDomain) {
        brushes.push({
          mode: brush.mode,
          aggregation: brush.aggregation,
          selectionDomain: brush.selectionDomain,
        });
      }
    }
  }
  return {
    isEnable: true,
    isActive: false,
    name: ((group && group.name) || "Group") + suffix,
    brushes,
  };
}

// Returns false when applying the trigger's displacement would place any
// selected brush outside the drawable extent. This keeps multi-selection
// movement atomic: either every brush can move, or none of them does.
export default brushInteraction;
