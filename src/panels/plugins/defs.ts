/**
 * The six plug-in panels. `purpose` and `needs` repeat `PluginKind::purpose()/needs()` in
 * src-tauri/src/plugins/mod.rs word for word, so the panel and the backend status say the same.
 */
export interface PluginPanelDef {
  id: string;
  /** Matches `PluginKind` on the Rust side (snake_case wire string). */
  kind: "chat" | "execution" | "depth" | "newswire" | "credit" | "esg";
  title: string;
  mnemonics: string[];
  purpose: string;
  needs: string;
}

export const PLUGIN_PANEL_DEFS: readonly PluginPanelDef[] = [
  {
    id: "plugin-chat",
    kind: "chat",
    title: "Chat",
    mnemonics: ["IB", "CHAT"],
    purpose: "Chat and instant messages with other market participants (IB)",
    needs: "Needs a chat service plug-in.",
  },
  {
    id: "plugin-execution",
    kind: "execution",
    title: "Execution",
    mnemonics: ["EMSX", "EXEC"],
    purpose: "Order entry and execution: accounts, positions and orders",
    needs: "Needs a broker execution plug-in.",
  },
  {
    id: "plugin-depth",
    kind: "depth",
    title: "Level 2",
    mnemonics: ["L2", "DEPTH"],
    purpose: "Level 2 order book",
    needs: "Needs a depth-data (Level 2) provider.",
  },
  {
    id: "plugin-newswire",
    kind: "newswire",
    title: "News wire",
    mnemonics: ["NEWSWIRE", "WIRE"],
    purpose: "Headlines and stories from paid news wires",
    needs: "Needs a paid news-wire provider.",
  },
  {
    id: "plugin-credit",
    kind: "credit",
    title: "Bonds and credit",
    mnemonics: ["BOND", "CRED"],
    purpose: "Bond lookup by ISIN or CUSIP, bond quotes and credit curves",
    needs: "Needs a bonds and credit data provider.",
  },
  {
    id: "plugin-esg",
    kind: "esg",
    title: "ESG",
    mnemonics: ["ESG"],
    purpose: "ESG scores for a security",
    needs: "Needs an ESG data provider.",
  },
];
