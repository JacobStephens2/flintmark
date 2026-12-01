import * as vscode from "vscode";

export const LIVE_PREVIEW_VIEW_TYPE = "ofm.livePreview";

export function isLivePreviewTab(input: unknown, uri: string): boolean {
  return input instanceof vscode.TabInputCustom &&
    input.viewType === LIVE_PREVIEW_VIEW_TYPE && input.uri.toString() === uri;
}
