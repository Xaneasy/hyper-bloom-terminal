import { useContext, type ReactNode } from "react";
import { cx } from "./cx";
import { PanelMenu } from "./PanelMenu";
import { PanelMenuContext } from "./menuLogic";
import "./PanelHeader.css";

export interface PanelHeaderProps {
  title: string;
  /** Short function code, e.g. "DES". */
  mnemonic?: string;
  symbol?: string | null;
  /** Right-aligned slot for actions or a ProvenanceBadge. */
  actions?: ReactNode;
  className?: string;
}

export function PanelHeader({ title, mnemonic, symbol, actions, className }: PanelHeaderProps) {
  const menu = useContext(PanelMenuContext);
  return (
    <header className={cx("hbt-panel-header", className)}>
      {mnemonic && <span className="hbt-panel-header__mnemonic">{mnemonic}</span>}
      <h2 className="hbt-panel-header__title">{title}</h2>
      {symbol && <span className="hbt-panel-header__symbol">{symbol}</span>}
      {(actions != null || menu) && (
        <div className="hbt-panel-header__actions">
          {actions}
          {menu && <PanelMenu />}
        </div>
      )}
    </header>
  );
}
