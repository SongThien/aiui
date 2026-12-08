/* Browser adapter for canvas tools in local mode. */
import { canvasDocGet, canvasDocPut, canvasVerIndex } from './canvas-store.js';
import { canvasApplyDoc, canvasPinVersion, canvasRestoreVersion } from './canvas.js';
import { canvasToolsCall as invoke } from './canvas-tool-core.mjs';
export { canvasToolDefs, isCanvasTool } from './canvas-tool-core.mjs';

export function canvasToolsCall(name, args, ctx) {
  return invoke(name, args, { ...ctx, ops: { canvasDocGet, canvasDocPut, canvasVerIndex,
    canvasApplyDoc, canvasPinVersion, canvasRestoreVersion } });
}
