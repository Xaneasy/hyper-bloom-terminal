// Public surface of the workspace. Nothing here exposes dockview types.
export { Workspace } from "./Workspace";
export type { WorkspaceProps } from "./Workspace";
export { LayoutMenu } from "./LayoutMenu";
export type { LayoutMenuProps } from "./LayoutMenu";
export { buildDefaultLayout, resetToDefaultLayout } from "./defaultLayout";
export { LAYOUT_VERSION, migrateLayout } from "./layoutSchema";
export type { LayoutFile, PopoutEntry } from "./layoutSchema";
export {
  createAutosaver,
  createLayoutStore,
  createMemoryLayoutBackend,
  MAX_LAYOUT_NAME_LENGTH,
  normalizeLayoutName,
} from "./layoutStore";
export type { Autosaver, LayoutBackend, LayoutStore } from "./layoutStore";
export { createTauriLayoutBackend, LAYOUTS_FILE } from "./tauriLayoutBackend";
export { createPopoutSession } from "./popoutSession";
export type { PopoutSession, PopoutSessionDeps } from "./popoutSession";
export { isLinkGroup, LINK_GROUPS } from "./types";
export type {
  AddPanelOptions,
  LinkGroup,
  PanelDirection,
  PanelState,
  PopOutHandler,
  WorkspaceApi,
  WorkspacePanelParams,
} from "./types";
