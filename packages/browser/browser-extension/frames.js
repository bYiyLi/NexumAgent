import { BrowserActionError, requireValue, text } from "./errors.js";
import { requireBudget } from "./deadline.js";
import { pageCommand } from "./page.js";

/** Let visible frame scrolls reach native input routing before reading the map. */
export function frameOwnerReadyForInput(budgetMs = 250, background = false) {
  if (!this.isConnected || !Number.isFinite(budgetMs) || budgetMs <= 0) return false;
  // Input focus emulation can expose visible document state while its
  // physically inactive page still has no animation frames. The input route
  // captured background state before applying that scoped override.
  if (background || document.visibilityState === "hidden") return true;
  return new Promise((resolve) => {
    let frame, timer;
    const finish = (ready) => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      resolve(ready && this.isConnected);
    };
    timer = setTimeout(() => finish(false), Math.max(1, Math.ceil(Math.min(250,budgetMs))));
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => finish(true));
    });
  });
}

function mappedPoint(point, owners) {
  let result = { x: point.x, y: point.y };
  for (const owner of [...owners].reverse())
    result = {
      x: owner.geometry.x + result.x * owner.geometry.scaleX,
      y: owner.geometry.y + result.y * owner.geometry.scaleY,
    };
  return result;
}
function mappedRect(rect, owners) {
  const start = mappedPoint(rect, owners),
    end = mappedPoint(
      { x: rect.x + rect.width, y: rect.y + rect.height },
      owners,
    );
  return { ...start, width: end.x - start.x, height: end.y - start.y };
}
export async function framePage(ctx, payload, selectors, execute) {
  requireValue(
    Array.isArray(selectors) && selectors.length > 0 && selectors.length <= 8,
  );
  selectors.forEach((selector) => text(selector, 8192));
  await ctx.router.enableFrameTargets(ctx);
  const tree = await ctx.router.send(ctx, "Page.getFrameTree", {});
  let frameId = tree.frameTree?.frame?.id;
  text(frameId, 512);
  const owners = [];
  const native = async (method, params, id = frameId) =>
    ctx.router.frameSend(ctx, id, method, params);
  const world = async () => {
    const result = await native("Page.createIsolatedWorld", {
      frameId,
      worldName: "nexum.browser.frame.v1",
      grantUniveralAccess: false,
    });
    requireValue(
      Number.isInteger(result.executionContextId),
      "STALE_REF",
      "The browser did not create the actual frame world.",
    );
    return result.executionContextId;
  };
  try {
    for (const selector of selectors) {
      ctx.signal?.throwIfAborted();
      const result = await native("Runtime.callFunctionOn", {
        executionContextId: await world(),
        functionDeclaration: pageCommand.toString(),
        arguments: [{ value: {command:"frameOwner",selector} }],
        awaitPromise: true,
        returnByValue: false,
      });
      requireValue(
        !result.exceptionDetails &&
          result.result?.subtype === "node" &&
          typeof result.result.objectId === "string",
        result.result?.value === "element_not_unique" ? "AMBIGUOUS_TARGET" : result.result?.value === "invalid_selector" ? "INVALID_ARGUMENT" : "INVALID_TARGET",
        "The frame selector must resolve to one current native frame owner.",
      );
      const owner = { frameId, objectId: result.result.objectId };
      owners.push(owner);
      const node = await native("DOM.describeNode", {
        objectId: owner.objectId,
      });
      owner.backendNodeId = node.node?.backendNodeId;
      requireValue(
        typeof node.node?.frameId === "string" && node.node.frameId !== frameId,
        "STALE_REF",
        "The observed native node has no live child-frame identity.",
      );
      const geometry = await native("Runtime.callFunctionOn", {
        objectId: owner.objectId,
        functionDeclaration: pageCommand.toString(),
        arguments: [{value:{command:"frameGeometry"}}],
        awaitPromise: true,
        returnByValue: true,
      });
      requireValue(
        !geometry.exceptionDetails && geometry.result?.value?.ok,
        "INVALID_TARGET",
        "The current frame transform has no supported native coordinate mapping.",
      );
      owner.geometry = geometry.result.value.value;
      ctx.router.noteFrameParent(ctx, node.node.frameId, frameId);
      frameId = node.node.frameId;
    }
    // A frame may be replaced between hit-testing and arming the input
    // receipt. Never transfer the receipt to a different frame by selector.
    if (payload.expectedFrameId)
      requireValue(
        payload.expectedFrameId === frameId,
        "STALE_REF",
        "The input frame changed after its native target was observed.",
      );
    const input = {
      ...payload,
      framePath: [],
      ...(payload.locator
        ? { locator: { ...payload.locator, framePath: [] } }
        : {}),
      pageVersion: ctx.router.version(ctx.target.tabId),
      leaseId: ctx.router.referenceLease(ctx),
      referenceAction: ctx.referenceAction,
    };
    const executionContextId = await world();
    ctx.router.rememberReferenceWorld?.(ctx, input, { frameId, executionContextId });
    if (execute)
      return await execute({ input, native, frameId, executionContextId, ownerBackendNodeId: owners.at(-1)?.backendNodeId });
    const response = await native("Runtime.callFunctionOn", {
      executionContextId,
      functionDeclaration: pageCommand.toString(),
      arguments: [{ value: input }],
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    requireValue(
      !response.exceptionDetails && response.result?.value,
      "STALE_REF",
      "The actual frame execution context is no longer available.",
    );
    const result = response.result.value;
    if (!result.ok)
      throw ctx.router.pageError
        ? ctx.router.pageError(ctx, result.error, input.command)
        : new BrowserActionError(result.error.code, result.error.message, {
            reason: result.error.reason, dispatched: result.error.dispatched, effect: result.error.effect,
          });
    if (input.command === "resolve" && result.value?.rect) {
      const framePoint = { ...result.value.point };
      // scrollIntoView in the resolved descendant can scroll every native ancestor.
      // Coordinates read during traversal are no longer an observation of this input target.
      for (const owner of owners) {
        const ready = await ctx.router.frameSend(
          ctx,
          owner.frameId,
          "Runtime.callFunctionOn",
          {
            objectId: owner.objectId,
            functionDeclaration: frameOwnerReadyForInput.toString(),
            arguments: [{value:requireBudget(ctx)}, {value:ctx.background === true}],
            awaitPromise: true,
            returnByValue: true,
          },
        );
        ctx.signal?.throwIfAborted();
        requireValue(
          !ready.exceptionDetails && typeof ready.result?.value === "boolean",
          "STALE_REF",
          "The ancestor frame's current rendering state is unavailable.",
        );
        if (!ready.result.value) return null;
        const geometry = await ctx.router.frameSend(
          ctx,
          owner.frameId,
          "Runtime.callFunctionOn",
          {
            objectId: owner.objectId,
            functionDeclaration: pageCommand.toString(),
            arguments: [{value:{command:"frameGeometry"}}],
            awaitPromise: true,
            returnByValue: true,
          },
        );
        requireValue(
          !geometry.exceptionDetails && geometry.result?.value?.ok,
          "STALE_REF",
          "An ancestor frame moved or detached before native input.",
        );
        owner.geometry = geometry.result.value.value;
      }
      let point = result.value.point;
      for (const owner of [...owners].reverse()) {
        point = {
          x: owner.geometry.x + point.x * owner.geometry.scaleX,
          y: owner.geometry.y + point.y * owner.geometry.scaleY,
        };
        const hit = await ctx.router.frameSend(
          ctx,
          owner.frameId,
          "Runtime.callFunctionOn",
          {
            objectId: owner.objectId,
            functionDeclaration: pageCommand.toString(),
            arguments: [{value:{command:"frameHit",...point}}],
            awaitPromise: true,
            returnByValue: true,
          },
        );
        requireValue(
          !hit.exceptionDetails && hit.result?.value?.ok && typeof hit.result.value.value === "boolean",
          "STALE_REF",
          "The ancestor frame's native hit test is no longer available.",
        );
        if (!hit.result.value.value) return null;
      }
      result.value.point = point;
      result.value.rect = mappedRect(result.value.rect, owners);
      result.value.framePoint = framePoint;
      result.value.frameId = frameId;
    }
    if (input.command === "keyboardTarget" && result.value?.rect) {
      result.value.framePoint = { ...result.value.point };
      let point = result.value.point;
      let bounds = result.value.rect;
      for (const owner of [...owners].reverse()) {
        point = mappedPoint(point, [owner]);
        bounds = mappedRect(bounds, [owner]);
        const hit = await ctx.router.frameSend(ctx, owner.frameId, "Runtime.callFunctionOn", {
          objectId: owner.objectId,
          functionDeclaration: pageCommand.toString(),
          arguments: [{ value: { command: "frameHit", ...point } }],
          awaitPromise: true,
          returnByValue: true,
        });
        requireValue(!hit.exceptionDetails && hit.result?.value?.ok,
          "STALE_REF", "The ancestor frame's keyboard target is unavailable.");
        if (hit.result.value.value !== true) return null;
        if (input.requireFullBounds === true) {
          const insetX = Math.min(1, bounds.width / 4), insetY = Math.min(1, bounds.height / 4);
          const corners = [
            { x: bounds.x + insetX, y: bounds.y + insetY },
            { x: bounds.x + bounds.width - insetX, y: bounds.y + insetY },
            { x: bounds.x + insetX, y: bounds.y + bounds.height - insetY },
            { x: bounds.x + bounds.width - insetX, y: bounds.y + bounds.height - insetY },
          ];
          const cornerHits = await Promise.all(corners.map(corner => ctx.router.frameSend(ctx, owner.frameId, "Runtime.callFunctionOn", {
            objectId: owner.objectId,
            functionDeclaration: pageCommand.toString(),
            arguments: [{ value: { command: "frameHit", ...corner } }],
            awaitPromise: true,
            returnByValue: true,
          })));
          requireValue(cornerHits.every(corner => !corner.exceptionDetails && corner.result?.value?.ok), "STALE_REF", "The ancestor frame annotation geometry is unavailable.");
          if (!cornerHits.every(corner => corner.result.value.value === true)) return null;
        }
      }
      result.value.point = point;
      result.value.rect = mappedRect(result.value.rect, owners);
      result.value.frameId = frameId;
    }
    const focusedKeyboardTarget = input.command === "keyboardTarget" &&
      !(input.locator || input.query || input.ref || input.nodeId);
    if (["focus","assertFocus"].includes(input.command) || focusedKeyboardTarget) {
      for (const owner of owners) {
        const focus = await ctx.router.frameSend(ctx,owner.frameId,"Runtime.callFunctionOn",{
          objectId:owner.objectId,functionDeclaration:pageCommand.toString(),arguments:[{value:{command:"frameFocus"}}],awaitPromise:true,returnByValue:true,
        });
        requireValue(!focus.exceptionDetails && focus.result?.value?.ok,
          "STALE_REF","The original ancestor frame's keyboard focus is unavailable.");
        if (focusedKeyboardTarget && focus.result.value.value !== true) return null;
        requireValue(focus.result.value.value === true,
          "STALE_REF","The original ancestor frame no longer has keyboard focus.");
      }
      if (input.command === "focus") result.value.frameId = frameId;
    }
    if (input.command === "checked" && input.captureRef) result.value.frameId = frameId;
    if (input.command === "writeTarget") result.value.frameId = frameId;
    if (input.command === "elementInfo" && Array.isArray(result.value))
      for (const entry of result.value)
        if (entry.boundingBox)
          entry.boundingBox = mappedRect(entry.boundingBox, owners);
    return result.value;
  } finally {
    for (const owner of owners.reverse())
      await ctx.router.releaseFrameObject(ctx, owner.frameId, owner.objectId);
  }
}
