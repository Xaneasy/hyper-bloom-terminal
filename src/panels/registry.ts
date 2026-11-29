import type { ComponentType } from "react";
import type { Capability, CapabilityStatus, DataRequest } from "../lib/types";

export type PanelCategory =
  "market" | "research" | "macro" | "quant" | "personal" | "plugin" | "system";

export interface PanelProps<P> {
  params: P;
  onParamsChange: (p: P) => void;
}

export interface PanelDef<P> {
  id: string;
  title: string;
  /** Command-line function codes, e.g. ["DES"]. Matched case-insensitively. */
  mnemonics: string[];
  category: PanelCategory;
  requiredCapabilities: Capability[];
  /** Shown instead of the panel when a required capability is unavailable. */
  emptyState: { purpose: string; needs: string };
  component: ComponentType<PanelProps<P>>;
  defaultParams: P;
  /**
   * Turns untrusted stored params (a saved layout, a pop-out's Rust state) into valid ones:
   * valid fields are kept, anything missing or malformed falls back to `defaultParams`.
   * Must not throw. Optional only so test doubles can omit it; every app panel defines it.
   */
  parseParams?: (raw: unknown) => P;
  /** Follows the link-group ticker (M2). */
  linkable: boolean;
  toRequest?: (p: P) => DataRequest | null;
  /** The equivalent SDK snippet, so every panel can be reproduced in Python. */
  toPython?: (p: P) => string;
}

/**
 * The registry holds panels with different param types side by side, so it
 * stores them type-erased. Callers that need typed params import the def directly.
 */
export type AnyPanelDef = PanelDef<unknown>;

export interface PanelRegistry {
  register<P>(def: PanelDef<P>): void;
  get(id: string): AnyPanelDef | undefined;
  byMnemonic(mnemonic: string): AnyPanelDef | undefined;
  list(): AnyPanelDef[];
}

export function createPanelRegistry(): PanelRegistry {
  const byId = new Map<string, AnyPanelDef>();
  const byCode = new Map<string, AnyPanelDef>();

  return {
    register<P>(def: PanelDef<P>) {
      if (byId.has(def.id)) throw new Error(`Panel id "${def.id}" is already registered`);
      const codes = def.mnemonics.map((m) => m.trim().toUpperCase());
      for (const code of codes) {
        if (!code) throw new Error(`Panel "${def.id}" has an empty mnemonic`);
        const owner = byCode.get(code);
        if (owner) throw new Error(`Mnemonic "${code}" is already claimed by panel "${owner.id}"`);
      }
      if (new Set(codes).size !== codes.length) {
        throw new Error(`Panel "${def.id}" lists the same mnemonic twice`);
      }
      // Validate everything before mutating so a failed register leaves no partial state.
      const erased = def as unknown as AnyPanelDef;
      byId.set(def.id, erased);
      for (const code of codes) byCode.set(code, erased);
    },
    get(id) {
      return byId.get(id);
    },
    byMnemonic(mnemonic) {
      return byCode.get(mnemonic.trim().toUpperCase());
    },
    list() {
      return [...byId.values()];
    },
  };
}

/**
 * Required capabilities the backend says it cannot serve. A capability missing
 * from the list counts as unavailable. With no statuses yet (loading or failed)
 * nothing is reported missing: the panel's own query will surface the real error.
 */
export function unavailableCapabilities(
  required: readonly Capability[],
  statuses: readonly CapabilityStatus[] | undefined,
): Capability[] {
  if (!statuses) return [];
  return required.filter((cap) => !statuses.some((s) => s.capability === cap && s.available));
}
